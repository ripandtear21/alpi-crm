import type { Database } from '@alpi/db'
import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from 'better-auth/api'
import { admin, twoFactor } from 'better-auth/plugins'
import type { Kysely } from 'kysely'
import { authAuditHooks } from '../audit/auth-events.ts'
import { acceptedCodes } from './accepted-codes.ts'
import { ATTEMPT_LIMITED_PATHS, attemptLimit } from './attempt-limit.ts'
import { pendingSignIns } from './pending-sign-in.ts'
import { signInGuard } from './sign-in-guard.ts'

export { SIGN_IN_RATE_LIMIT } from './attempt-limit.ts'

// Вход: Better Auth (email и пароль, плагины twoFactor и admin). Таблицы — глобальные, вне
// проектов (docs/adr/0001-izolyatsiya-proektov.md), создаёт их наша миграция
// packages/db/migrations/0002_auth.ts, а не CLI Better Auth.

/** Путь Better Auth внутри API. Снаружи — /api/auth: префикс /api срезают Caddy и прокси Vite. */
export const AUTH_BASE_PATH = '/auth'

/**
 * Потолок всех запросов с одного адреса на путь, где неудачи считает attempt-limit.ts: общее
 * умолчание Better Auth вместо его чисел для входа и 2FA, которые считают и удачные входы. У
 * сотрудников одного офиса адрес общий.
 */
export const ADDRESS_REQUEST_LIMIT = { window: 10, max: 100 } as const

/** Минимальная длина пароля. */
export const MIN_PASSWORD_LENGTH = 12

export interface AuthConfig {
  /** Подключение к базе: та же роль приложения, что и у остального API. */
  db: Kysely<Database>
  /** Ключ подписи cookie и шифрования секретов 2FA (BETTER_AUTH_SECRET). */
  secret: string
  /** Публичный адрес сайта (origin), с которого клиент шлёт запросы (BETTER_AUTH_URL). */
  baseURL: string
  /** Флаг Secure у cookie: везде, кроме разработки. */
  secureCookies: boolean
  /**
   * Адреса и подсети (CIDR) прокси перед API, которым верим в X-Forwarded-For (TRUSTED_PROXIES).
   * Пусто — верим только заголовку из одного адреса: так его выставляет Caddy.
   */
  trustedProxies?: string[]
}

/**
 * Пути, на которых Better Auth создаёт сессию только после проверки кода 2FA: завершение
 * входа и завершение настройки 2FA.
 */
const SECOND_FACTOR_PATHS = new Set(['/two-factor/verify-totp', '/two-factor/verify-backup-code'])

/** Сессия запроса, как её кладёт Better Auth в контекст (с нашим полем twoFactorVerified). */
interface SessionOfRequest {
  user: { id: string; twoFactorEnabled?: boolean | null }
  session: { twoFactorVerified?: boolean | null }
}

/**
 * В базе имена в snake_case, у Better Auth — camelCase: перечисленные поля модели получают
 * имена столбцов в snake_case.
 */
function snakeFields<const K extends string>(...names: K[]): Record<K, string> {
  return Object.fromEntries(
    names.map((name) => [name, name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)]),
  ) as Record<K, string>
}

/**
 * Выключенные эндпоинты библиотеки, почти все — плагина admin (решения владельца): отвечают 404,
 * даже владельцу системы:
 * - вход под чужой учётной записью: владелец получает в проекте только права своей роли;
 * - удаление пользователя: пользователей не удаляют, а банят, и автор записи в журнале всегда
 *   остаётся ссылкой на учётную запись;
 * - изменение учётной записи и задание пароля другому пользователю (тикет crm-foundation/06):
 *   журнал их не пишет, а нужны они не были — пользователей заводят и меняют через API
 *   участников проекта (apps/api/src/members), пароль владельцу задают только команды
 *   на сервере: create-owner и reset-owner-sign-in.
 *   Там же — сброс входа, имя и email (тикет crm-build/31): с проверкой прав, кодом второго фактора
 *   и записью в журнал;
 * - изменение своей учётной записи (`/update-user`, маршрут самой библиотеки; тикет crm-build/37,
 *   решение без владельца): им любой сотрудник менял себе имя без записи в журнал. Своё имя
 *   меняют администратор и владелец системы — `PATCH /members/me`.
 */
export const DISABLED_AUTH_PATHS = [
  '/admin/impersonate-user',
  '/admin/stop-impersonating',
  '/admin/remove-user',
  '/admin/update-user',
  '/admin/set-user-password',
  '/update-user',
]

export function createAuth(config: AuthConfig) {
  // Журнал входов и 2FA (тикет crm-foundation/07).
  const auditHooks = authAuditHooks(config.db)
  // Пределы неудачных попыток (тикет crm-build/22).
  const attempts = attemptLimit(config.db)
  // Начатые входы, которые отменяет смена пароля (тикет crm-build/23).
  const pending = pendingSignIns(config.db)
  // Вход, смена пароля и настройка 2FA во время сброса входа (тикет crm-build/31).
  const guard = signInGuard(config.db)
  // Одним кодом второго фактора подтверждают одно действие (тикет crm-build/31).
  const codes = acceptedCodes(config.db, config.secret)
  /** Есть ли у запроса действующая сессия: проверка по базе, срок сессии не продлевает. */
  async function hasSession(request: Request): Promise<boolean> {
    const { headers } = request
    return (await auth.api.getSession({ headers, query: { disableRefresh: true } })) !== null
  }
  const auth = betterAuth({
    appName: 'Alpi CRM',
    secret: config.secret,
    baseURL: config.baseURL,
    basePath: AUTH_BASE_PATH,
    database: { db: config.db, type: 'postgres', transaction: true },
    telemetry: { enabled: false },
    disabledPaths: DISABLED_AUTH_PATHS,
    // Открытой регистрации нет: учётные записи заводит администратор (плагин admin) или CLI.
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
    },
    user: {
      fields: snakeFields('emailVerified', 'createdAt', 'updatedAt'),
      additionalFields: {
        // Временный пароль (учётную запись создал администратор проекта): до смены пароля API
        // пускает только к смене пароля и выходу (access-guard.ts). Ставит флаг API
        // (apps/api/src/members/service.ts), снимает смена пароля (sign-in-guard.ts).
        mustChangePassword: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
          fieldName: 'must_change_password',
        },
      },
    },
    session: {
      fields: snakeFields(
        'expiresAt',
        'createdAt',
        'updatedAt',
        'ipAddress',
        'userAgent',
        'userId',
      ),
      // Прошла ли сессия второй фактор. Доступ к API с включённой 2FA — только у таких
      // (access-guard.ts): сессия, открытая по одному паролю до включения 2FA, его не получает.
      additionalFields: {
        twoFactorVerified: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
          fieldName: 'two_factor_verified',
        },
      },
    },
    databaseHooks: {
      session: {
        create: {
          // Отметку ставит только код 2FA; сессия, созданная взамен проверенной сессии того же
          // пользователя (например, при смене пароля), отметку наследует.
          before: async (session, ctx) => {
            const current = ctx?.context.session as SessionOfRequest | null | undefined
            const verified =
              (ctx?.path !== undefined && SECOND_FACTOR_PATHS.has(ctx.path)) ||
              (current?.user.id === session.userId && current.session.twoFactorVerified === true)
            return { data: { ...session, twoFactorVerified: verified } }
          },
        },
      },
      user: {
        update: {
          // 2FA только что включена (в сессии запроса она ещё выключена): все сессии
          // пользователя, открытые по одному паролю, удаляются. Новую сессию, прошедшую код,
          // Better Auth создаёт уже после этого обновления.
          after: async (user, ctx) => {
            const current = ctx?.context.session as SessionOfRequest | null | undefined
            if (
              ctx &&
              user.twoFactorEnabled === true &&
              current?.user.id === user.id &&
              current.user.twoFactorEnabled !== true
            ) {
              await ctx.context.internalAdapter.deleteUserSessions(user.id)
            }
          },
        },
      },
      account: { update: { before: guard.passwordChange } },
      verification: { create: { after: pending.started } },
    },
    // «Запомнить устройство» (вход без кода с этого браузера) не поддерживаем: такой вход
    // создаёт сессию без второго фактора.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // Раньше всего: попытка сверх предела не проверяет пароль и не пишется в журнал.
        await attempts.before(ctx)
        // Журнал: выход пишется до удаления сессии (audit/auth-events.ts).
        await auditHooks.before(ctx)
        await guard.before(ctx)
        if (SECOND_FACTOR_PATHS.has(ctx.path)) {
          await pending.before(ctx)
          if (ctx.body?.trustDevice !== undefined) {
            return { context: { body: { ...ctx.body, trustDevice: false } } }
          }
        }
        if (ctx.path === '/change-password') {
          // Новый пароль, совпадающий с текущим, — не смена: иначе флаг временного пароля
          // снимался бы без смены.
          if (
            typeof ctx.body?.newPassword === 'string' &&
            ctx.body.newPassword === ctx.body.currentPassword
          ) {
            throw new APIError('BAD_REQUEST', {
              code: 'PASSWORD_UNCHANGED',
              message: 'новый пароль совпадает с текущим',
            })
          }
          // Временный пароль видел тот, кто создал учётную запись: при его смене все другие
          // сессии закрываются, что бы ни прислал клиент.
          const session = (await getSessionFromCtx(ctx)) as
            | (SessionOfRequest & { user: { mustChangePassword?: boolean | null } })
            | null
          if (session?.user.mustChangePassword === true) {
            return { context: { body: { ...ctx.body, revokeOtherSessions: true } } }
          }
        }
      }),
      // Сначала отменённый вход: журнал и счётчик должны увидеть отказ, а не удачу.
      // Журнал (audit/auth-events.ts), затем счётчик попыток: вход и отзыв сессий уже состоялись, и
      // отказ счётчика не должен оставить их без записи. А отказ журнала — удачу без возврата места
      // и закрытые сессии с известным браузером, поэтому finally.
      after: createAuthMiddleware(async (ctx) => {
        if (SECOND_FACTOR_PATHS.has(ctx.path)) await pending.after(ctx)
        await guard.after(ctx)
        try {
          // Хук журнала ничего не возвращает (только пишет или бросает ошибку); его ответ не
          // передаём дальше — он подменил бы ответ эндпоинта.
          await auditHooks.after(ctx)
        } finally {
          await attempts.after(ctx)
        }
        await codes.after(ctx)
      }),
    },
    account: {
      fields: snakeFields(
        'accountId',
        'providerId',
        'userId',
        'accessToken',
        'refreshToken',
        'idToken',
        'accessTokenExpiresAt',
        'refreshTokenExpiresAt',
        'createdAt',
        'updatedAt',
      ),
    },
    verification: { fields: snakeFields('expiresAt', 'createdAt', 'updatedAt') },
    // Счётчики в базе: переживают перезапуск API и общие для всех его процессов. Считаются все
    // запросы с адреса; неудачные попытки входа — отдельно и строже (attempt-limit.ts).
    rateLimit: {
      enabled: true,
      storage: 'database',
      modelName: 'rate_limit',
      fields: snakeFields('lastRequest'),
      customRules: {
        ...Object.fromEntries(ATTEMPT_LIMITED_PATHS.map((path) => [path, ADDRESS_REQUEST_LIMIT])),
        // Клиент читает сессию на каждом переходе. С действующей сессией предела нет, как и у
        // остального API; без неё — общее умолчание на адрес.
        '/get-session': async (request, rule) => ((await hasSession(request)) ? false : rule),
      },
    },
    advanced: {
      useSecureCookies: config.secureCookies,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', secure: config.secureCookies },
      // Адрес клиента для пределов — из X-Forwarded-For. Наш Caddy ставит в него ровно один, уже
      // проверенный адрес, даже за чужим прокси (apps/web/Caddyfile). Без Caddy адреса прокси — в
      // trustedProxies: цепочка разбирается справа налево до первого недоверенного. Несколько
      // адресов без этого списка — клиент не определён, счётчик общий, в журнале предупреждение
      // (client-address.ts).
      ipAddress: {
        ipAddressHeaders: ['x-forwarded-for'],
        ...(config.trustedProxies?.length ? { trustedProxies: config.trustedProxies } : {}),
      },
    },
    plugins: [
      twoFactor({
        issuer: 'Alpi CRM',
        schema: {
          user: { fields: snakeFields('twoFactorEnabled') },
          twoFactor: {
            modelName: 'two_factor',
            fields: snakeFields('backupCodes', 'userId', 'failedVerificationCount', 'lockedUntil'),
          },
        },
      }),
      admin({
        schema: {
          user: { fields: snakeFields('banReason', 'banExpires') },
          session: { fields: snakeFields('impersonatedBy') },
        },
      }),
    ],
  })
  const { handler } = auth

  /**
   * Верен ли код второго фактора пользователя этой сессии (тикет crm-build/31): подтверждение опасного
   * действия. Проверяет эндпоинт Better Auth `/two-factor/verify-totp`, для вошедшего он ничего не
   * меняет; вместе с ним работают и пределы неверных кодов. `used` — код верен, но его уже приняли: при
   * входе или для другого действия.
   */
  async function confirmCode(
    request: Request,
    userId: string,
    code: string,
  ): Promise<'ok' | 'invalid' | 'used' | { retryAfter: string }> {
    try {
      const { user } = await attempts.settle(request, () =>
        auth.api.verifyTOTP({
          request,
          headers: request.headers,
          body: { code },
          asResponse: false,
        }),
      )
      // Сессию закрыли, пока шёл запрос: тогда код мог относиться к начатому входу другого человека.
      if (user.id !== userId) return 'invalid'
      return codes.isFirst(request) ? 'ok' : 'used'
    } catch (error) {
      if (!isAPIError(error)) throw error
      if (error.statusCode !== 429) return 'invalid'
      return { retryAfter: new Headers(error.headers).get('Retry-After') ?? '1' }
    }
  }

  // Попытка входа закрывается на любом выходе, и там, где Better Auth не зовёт хук after.
  return {
    ...auth,
    confirmCode,
    handler: (request: Request) => attempts.settle(request, handler),
  }
}

export type Auth = ReturnType<typeof createAuth>
