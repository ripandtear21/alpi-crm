import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Database } from '@alpi/db'
import {
  APIError,
  type createAuthMiddleware,
  getIP,
  getSessionFromCtx,
  isAPIError,
} from 'better-auth/api'
import { parseCookies } from 'better-auth/cookies'
import { type Kysely, sql } from 'kysely'

// Пределы неудачных попыток входа (тикет crm-build/22).
//
// Зачем свой счётчик, если ограничитель есть в Better Auth. Библиотека считает все запросы, и
// удачные тоже, по ключу «адрес|путь»; сменить ключ или вернуть попытку после удачи нельзя: ни
// customRules, ни customStorage не видят ни тела запроса, ни ответа. У сотрудников одного офиса
// адрес общий, и предел библиотеки у них один на всех. Поэтому:
// - здесь — неудачные попытки: по адресу (те же числа, что были у библиотеки), по учётной записи
//   и по браузеру;
// - у библиотеки на этих путях остаётся общий потолок запросов с адреса (auth.ts).
//
// Попытка занимает место до проверки пароля или кода: параллельные запросы не проходят сверх
// предела. Удача место возвращает, отказ оставляет занятым; любой другой выход (ранний отказ,
// исключение) — тоже отказ (`settle`).
//
// Пароль считается по учётной записи, но простая блокировка записи позволила бы любому, кто знает
// email, закрыть вход сотруднику. Поэтому браузер, в котором эта запись уже вошла с кодом 2FA,
// узнаётся по подписанной cookie и считается отдельно: чужие неудачи снаружи его не касаются.
// Номер браузера живёт в таблице known_device и выдаётся только за вход с кодом. Его забывают
// смена или выдача пароля, блокировка, отключение участника (триггеры миграции 0064) и отзыв всех
// сессий (`after`). У всех известных браузеров записи вместе — свой общий предел.
//
// Ответ не говорит, есть ли такая учётная запись: счётчик ведётся по хешу присланного email, есть
// он в системе или нет.

/** Не больше `max` неудач за любые `window` секунд подряд. */
export interface AttemptRule {
  window: number
  max: number
}

/** Неверные пароли с одного адреса — по всем учётным записям вместе. */
export const SIGN_IN_RATE_LIMIT = { window: 60, max: 5 } as const satisfies AttemptRule
/** Неверные пароли к одной учётной записи с одного адреса. */
export const SIGN_IN_ACCOUNT_IP_LIMIT = { window: 900, max: 10 } as const satisfies AttemptRule
/** Неверные пароли к одной учётной записи со всех адресов вместе. */
export const SIGN_IN_ACCOUNT_LIMIT = { window: 900, max: 50 } as const satisfies AttemptRule
/** Неверные пароли из браузера, где эта запись уже входила; плюс SIGN_IN_RATE_LIMIT. */
export const SIGN_IN_DEVICE_LIMIT = { window: 900, max: 10 } as const satisfies AttemptRule
/** Неверные пароли к одной учётной записи из всех её известных браузеров вместе. */
export const SIGN_IN_DEVICES_LIMIT = { window: 900, max: 50 } as const satisfies AttemptRule
/** Неверные коды 2FA и неверный пароль в сессии — с одного адреса, на каждый путь отдельно. */
export const CODE_RATE_LIMIT = { window: 10, max: 3 } as const satisfies AttemptRule
/**
 * Неверные коды того, кто уже вошёл с кодом, — на учётную запись со всех адресов. Этим кодом
 * подтверждают сброс чужого входа и смену чужого email (`confirmCode` в auth.ts, тикет crm-build/31):
 * без такого предела код подобрал бы тот, кто завладел чужой сессией. Числа — как у блокировки
 * второго фактора при входе в Better Auth. Настройку второго фактора не касается.
 */
export const SESSION_CODE_LIMIT = { window: 900, max: 10 } as const satisfies AttemptRule

const SIGN_IN_PATH = '/sign-in/email'
const TOTP_PATH = '/two-factor/verify-totp'
/** Пути, где адрес ограничен по неудачам, и сам предел. */
const ADDRESS_RULES = {
  [SIGN_IN_PATH]: SIGN_IN_RATE_LIMIT,
  [TOTP_PATH]: CODE_RATE_LIMIT,
  '/two-factor/verify-backup-code': CODE_RATE_LIMIT,
  '/two-factor/enable': CODE_RATE_LIMIT,
  '/change-password': CODE_RATE_LIMIT,
} as const satisfies Record<string, AttemptRule>
type LimitedPath = keyof typeof ADDRESS_RULES
const isLimited = (path: string): path is LimitedPath => Object.hasOwn(ADDRESS_RULES, path)
export const ATTEMPT_LIMITED_PATHS = Object.keys(ADDRESS_RULES)

/** Дольше самого длинного окна строки не нужны. */
const KEEP_SECONDS = Math.max(
  ...[
    SIGN_IN_ACCOUNT_IP_LIMIT,
    SIGN_IN_ACCOUNT_LIMIT,
    SIGN_IN_DEVICE_LIMIT,
    SIGN_IN_DEVICES_LIMIT,
    SESSION_CODE_LIMIT,
  ].map((rule) => rule.window),
)

/**
 * Cookie известного браузера — своя у каждой учётной записи: на общем компьютере люди не стирают
 * признак друг друга. Better Auth добавит к имени свою приставку. Срок — в секундах, от последнего
 * входа с кодом. Больше DEVICE_COOKIES в одном браузере не храним: заголовок запроса не бесконечен.
 */
const deviceCookie = (account: string) => `known_device_${account.slice(0, 16)}`
const DEVICE_MAX_AGE = 180 * 24 * 60 * 60
export const DEVICE_COOKIES = 10

/** Человек закрывает все свои сессии (или все остальные). */
const REVOKE_OWN_PATHS = new Set(['/revoke-sessions', '/revoke-other-sessions'])
/** Владелец системы закрывает все сессии другого человека. */
const REVOKE_USER_PATH = '/admin/revoke-user-sessions'

/** Место занято попыткой, исход которой неизвестен: столько ждём, прежде чем отказать. */
const WAIT_STEP_MS = 100
const WAIT_STEPS = 50
/** Незаконченная попытка старше этого (процесс упал на проверке) — просто неудача. */
const PENDING_FRESH_MS = 10_000

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

interface Attempt {
  path: LimitedPath
  ip: string
  account: string | null
  device: string | null
}

interface User {
  id: string
  email: string
}

interface CountedRule {
  rule: AttemptRule
  /** Чьи строки считать: с тем же адресом, той же записью, тем же браузером. */
  by: readonly ('ip' | 'account' | 'device')[]
  /** Чьи неудачи: новых браузеров, известных или любых. */
  from: 'new' | 'known' | 'any'
}

type Blocked = { retryAt: number; mayFree: boolean }

const accountHash = (email: string) =>
  createHash('sha256').update(email.toLowerCase()).digest('hex')

export function attemptLimit(db: Kysely<Database>) {
  /** Занятые места текущих запросов: от before до after. */
  const reserved = new WeakMap<Request, string>()

  /** Условия, которым попытка должна удовлетворять: чьи строки считать и сколько их можно. */
  function rulesOf({ path, account, device }: Attempt): CountedRule[] {
    const byAddress = ADDRESS_RULES[path]
    if (account === null) return [{ rule: byAddress, by: ['ip'], from: 'new' }]
    if (path !== SIGN_IN_PATH) {
      return [
        { rule: byAddress, by: ['ip'], from: 'new' },
        { rule: SESSION_CODE_LIMIT, by: ['account'], from: 'any' },
      ]
    }
    // Вместе с неудачами известных браузеров: своя cookie не даёт к той же записи с того же адреса
    // больше попыток, чем было бы без неё.
    const together: CountedRule = { rule: byAddress, by: ['ip', 'account'], from: 'any' }
    if (device !== null) {
      return [
        together,
        { rule: byAddress, by: ['device'], from: 'known' },
        { rule: SIGN_IN_DEVICE_LIMIT, by: ['device'], from: 'known' },
        { rule: SIGN_IN_DEVICES_LIMIT, by: ['account'], from: 'known' },
      ]
    }
    return [
      together,
      { rule: byAddress, by: ['ip'], from: 'new' },
      { rule: SIGN_IN_ACCOUNT_IP_LIMIT, by: ['ip', 'account'], from: 'new' },
      { rule: SIGN_IN_ACCOUNT_LIMIT, by: ['account'], from: 'new' },
    ]
  }

  /** Занять место: id строки или отказ — когда место освободится. */
  function take(attempt: Attempt, now: number): Promise<string | Blocked> {
    return db.transaction().execute(async (trx) => {
      // Два запроса с общим счётчиком считают и пишут по очереди. Порядок замков один у всех.
      const { account, device } = attempt
      const locks = [
        ...(account === null ? [] : [`${device === null ? 'account' : 'devices'}:${account}`]),
        `ip:${attempt.path}:${attempt.ip}`,
      ]
      for (const key of locks) {
        await sql`select pg_advisory_xact_lock(hashtextextended(${`sign_in_attempt:${key}`}, 0))`.execute(
          trx,
        )
      }
      let blocked = null as Blocked | null
      for (const { rule, by, from } of rulesOf(attempt)) {
        let query = trx
          .selectFrom('sign_in_attempt')
          .select(['at', 'pending'])
          .where('path', '=', attempt.path)
          .where('at', '>', String(now - rule.window * 1000))
          .orderBy('at', 'desc')
          .limit(rule.max)
        for (const column of by) query = query.where(column, '=', attempt[column])
        if (from !== 'any') query = query.where('device', from === 'new' ? 'is' : 'is not', null)
        const rows = await query.execute()
        const oldest = rows.at(-1)
        if (rows.length < rule.max || oldest === undefined) continue
        const retryAt: number = Number(oldest.at) + rule.window * 1000
        const mayFree = rows.some((r) => r.pending && Number(r.at) > now - PENDING_FRESH_MS)
        blocked = {
          retryAt: Math.max(retryAt, blocked?.retryAt ?? 0),
          mayFree: mayFree && (blocked?.mayFree ?? true),
        }
      }
      if (blocked) return blocked
      const { id } = await trx
        .insertInto('sign_in_attempt')
        .values({ ...attempt, at: now })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    })
  }

  /** Номер браузера, известного этой учётной записи; чужой, забытый, поддельный — null. */
  async function readDevice(ctx: HookContext, account: string): Promise<string | null> {
    const cookie = ctx.context.createAuthCookie(deviceCookie(account))
    const id = await ctx.getSignedCookie(cookie.name, ctx.context.secret)
    if (!id) return null
    const known = await db
      .selectFrom('known_device')
      .select('id')
      .where('id', '=', id)
      .where('account', '=', account)
      .where('seen_at', '>', String(Date.now() - DEVICE_MAX_AGE * 1000))
      .executeTakeFirst()
    return known?.id ?? null
  }

  /** Email того, кто вводит код в сессии с уже включённым вторым фактором; иначе undefined. */
  async function sessionEmail(ctx: HookContext): Promise<string | undefined> {
    if (ctx.path !== TOTP_PATH) return undefined
    const session = await getSessionFromCtx(ctx, { disableRefresh: true })
    const user = session?.user as (User & { twoFactorEnabled?: boolean | null }) | undefined
    return user?.twoFactorEnabled ? user.email : undefined
  }

  /** До проверки пароля или кода: занять место или ответить 429. */
  async function before(ctx: HookContext): Promise<void> {
    // Вызов с сервера (auth.api без запроса) — не попытка из сети.
    const { path } = ctx
    if (!ctx.request || !isLimited(path)) return
    const email = path === SIGN_IN_PATH ? ctx.body?.email : await sessionEmail(ctx)
    const account = typeof email === 'string' ? accountHash(email) : null
    const attempt: Attempt = {
      path,
      ip: getIP(ctx.request, ctx.context.options) ?? 'unknown',
      account,
      device: account === null || path !== SIGN_IN_PATH ? null : await readDevice(ctx, account),
    }
    for (let step = 0; ; step++) {
      const taken = await take(attempt, Date.now())
      if (typeof taken === 'string') {
        reserved.set(ctx.request, taken)
        return
      }
      // Место может освободиться сейчас же: соседи по офису ещё проверяют свои пароли.
      if (taken.mayFree && step < WAIT_STEPS) {
        await sleep(WAIT_STEP_MS)
        continue
      }
      const seconds = taken.mayFree
        ? 1
        : Math.max(1, Math.ceil((taken.retryAt - Date.now()) / 1000))
      throw new APIError(
        'TOO_MANY_REQUESTS',
        { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Please try again later.' },
        { 'Retry-After': String(seconds) },
      )
    }
  }

  /** После ответа: удача возвращает место, вход с кодом 2FA делает браузер известным. */
  async function after(ctx: HookContext): Promise<void> {
    const failed = isAPIError(ctx.context.returned)
    if (!failed) await forgetRevoked(ctx)
    const id = ctx.request && reserved.get(ctx.request)
    // Отказ закрывает `settle`: он видит и те выходы, после которых этот хук не вызывается.
    if (!ctx.request || !id || failed) return
    await db.deleteFrom('sign_in_attempt').where('id', '=', id).execute()
    reserved.delete(ctx.request)
    const user = ctx.context.newSession?.user
    if (user && ctx.path.startsWith('/two-factor/verify-')) await rememberDevice(ctx, user)
  }

  /**
   * Обработать запрос входа; чем бы он ни кончился, попытка закрыта. Без этого место после раннего
   * отказа или исключения считалось бы занятым, и соседи по адресу ждали бы его исхода.
   */
  async function settle<T>(request: Request, handle: (request: Request) => Promise<T>): Promise<T> {
    try {
      return await handle(request)
    } finally {
      const id = reserved.get(request)
      // База не ответила — ответ не подменяем: через PENDING_FRESH_MS попытка и так неудача.
      if (id) await fail(id).catch(() => {})
    }
  }

  async function fail(id: string): Promise<void> {
    await db.updateTable('sign_in_attempt').set({ pending: false }).where('id', '=', id).execute()
    await db
      .deleteFrom('sign_in_attempt')
      .where('at', '<', String(Date.now() - KEEP_SECONDS * 1000))
      .execute()
  }

  /**
   * Все сессии человека закрыты — его известные браузеры забыты, этот тоже, а начатые входы
   * отменены (pending-sign-in.ts). Библиотека удаляет сессии раньше, и начатый вход мог успеть
   * закончиться между этими шагами: сессии закрываются ещё раз, кроме той, что остаётся человеку.
   */
  async function forgetRevoked(ctx: HookContext): Promise<void> {
    const { session, returned } = ctx.context
    let userId: string | undefined
    let kept: string | undefined
    if (ctx.path === REVOKE_USER_PATH) userId = String(ctx.body.userId)
    else if (REVOKE_OWN_PATHS.has(ctx.path)) {
      userId = session?.user.id
      if (ctx.path === '/revoke-other-sessions') kept = session?.session.token
    } else if (ctx.path === '/change-password') {
      // Токен новой сессии в ответе есть, только если остальные закрыты.
      kept = (returned as { token?: string | null } | undefined)?.token ?? undefined
      if (kept) userId = session?.user.id
    }
    if (!userId) return
    await db.deleteFrom('known_device').where('user_id', '=', userId).execute()
    let raced = db.deleteFrom('session').where('user_id', '=', userId)
    if (kept) raced = raced.where('token', '<>', kept)
    await raced.execute()
  }

  /** Сделать браузер известным: он вошёл этой учётной записью с кодом 2FA. */
  async function rememberDevice(ctx: HookContext, user: User): Promise<void> {
    const account = accountHash(user.email)
    const id = (await readDevice(ctx, account)) ?? randomUUID()
    const now = Date.now()
    await db
      .deleteFrom('known_device')
      .where('user_id', '=', user.id)
      .where('seen_at', '<', String(now - DEVICE_MAX_AGE * 1000))
      .execute()
    await db
      .insertInto('known_device')
      .values({ id, user_id: user.id, account, seen_at: now })
      .onConflict((conflict) => conflict.column('id').doUpdateSet({ seen_at: now }))
      .execute()
    const cookie = ctx.context.createAuthCookie(deviceCookie(account), { maxAge: DEVICE_MAX_AGE })
    // Браузер присылает cookie от старых к новым: лишние — первые.
    const prefix = ctx.context.createAuthCookie(deviceCookie('')).name
    const others = [...parseCookies(ctx.headers?.get('cookie') ?? '').keys()].filter(
      (name) => name.startsWith(prefix) && name !== cookie.name,
    )
    for (const name of others.slice(0, Math.max(0, others.length + 1 - DEVICE_COOKIES))) {
      ctx.setCookie(name, '', { ...cookie.attributes, maxAge: 0 })
    }
    await ctx.setSignedCookie(cookie.name, id, ctx.context.secret, cookie.attributes)
  }

  return { before, after, settle }
}
