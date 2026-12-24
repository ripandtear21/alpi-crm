import type { Database } from '@alpi/db'
import { APIError, type createAuthMiddleware } from 'better-auth/api'
import { TWO_FACTOR_ERROR_CODES } from 'better-auth/plugins'
import type { Kysely } from 'kysely'

// Начатые входы: пароль принят, код 2FA ещё не введён (тикет crm-build/23).
//
// Better Auth помнит такой вход до 10 минут строкой verification и о смене пароля не знает: верный
// код открыл бы сессию и со старым паролем. Поэтому у каждого начатого входа есть отметка — строка
// known_device с тем же номером. Известные браузеры и начатые входы отменяют одни и те же события:
// пароль сменён или выдан, запись заблокирована, участник отключён (триггеры миграции 0064), все
// сессии закрыты (attempt-limit.ts). Отметка пропала — вход отменён.
//
// Код и отмена могут идти одновременно, и порядок шагов не случаен: сессия сначала создаётся, потом
// снимается отметка. Отмена успела раньше — отметки нет, сессия удаляется здесь. Позже — сессия уже
// видна тому, кто закрывает сессии.

/** Значение known_device.account у начатого входа. У браузера там SHA-256, с ним не спутать. */
const PENDING = 'pending'
/** Срок начатого входа у плагина twoFactor (twoFactorCookieMaxAge по умолчанию), мс. */
const PENDING_MAX_AGE_MS = 10 * 60 * 1000

/** Имена плагина twoFactor: cookie второго шага и начало номера начатого входа в verification. */
const TWO_FACTOR_COOKIE = 'two_factor'
const isPendingSignIn = (identifier: string) => /^2fa-(?!attempts-)/.test(identifier)

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

export function pendingSignIns(db: Kysely<Database>) {
  const marks = () => db.deleteFrom('known_device').where('account', '=', PENDING)

  async function pendingId(ctx: HookContext): Promise<string | null> {
    const cookie = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE)
    return (await ctx.getSignedCookie(cookie.name, ctx.context.secret)) || null
  }

  /** Пароль принят, Better Auth запомнил начатый вход: поставить отметку. */
  async function started(
    { identifier, value: userId }: { identifier: string; value: string },
    ctx: HookContext | null,
  ): Promise<void> {
    if (!isPendingSignIn(identifier)) return
    await marks()
      .where('user_id', '=', userId)
      .where('seen_at', '<', String(Date.now() - PENDING_MAX_AGE_MS))
      .execute()
    // Пока проверялся пароль, его или email могли сменить. Чтение с блокировкой ждёт начатую смену, а
    // новая дождётся конца этой транзакции и увидит отметку. Сначала "user", потом account — как у
    // тех, кто меняет.
    const account = await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('known_device')
        .values({ id: identifier, user_id: userId, account: PENDING, seen_at: Date.now() })
        .execute()
      const user = await trx
        .selectFrom('user')
        .select('email')
        .where('id', '=', userId)
        .forShare()
        .executeTakeFirst()
      const credential = await trx
        .selectFrom('account')
        .select('password')
        .where('user_id', '=', userId)
        .where('provider_id', '=', 'credential')
        .forShare()
        .executeTakeFirst()
      return { email: user?.email, password: credential?.password }
    })
    const password: unknown = ctx?.body?.password
    const valid =
      typeof password === 'string' &&
      !!account.password &&
      account.email === String(ctx?.body?.email).toLowerCase() &&
      (await ctx?.context.password.verify({ hash: account.password, password }))
    if (!valid) await marks().where('id', '=', identifier).execute()
  }

  /**
   * До проверки кода: отменённый вход забывает и Better Auth. Дальше он отвечает сам, как на
   * истёкший, и ни резервный код, ни неверные коды записи на него не тратятся.
   */
  async function before(ctx: HookContext): Promise<void> {
    const id = await pendingId(ctx)
    if (!id) return
    const mark = await db
      .selectFrom('known_device')
      .select('id')
      .where('id', '=', id)
      .where('account', '=', PENDING)
      .executeTakeFirst()
    if (!mark) await ctx.context.internalAdapter.deleteVerificationByIdentifier(id)
  }

  /**
   * Код верен, сессия создана: снять отметку. Отметки уже нет — вход отменили, пока проверялся код:
   * сессия удаляется, а ответ для журнала, счётчика попыток и клиента становится отказом.
   */
  async function after(ctx: HookContext): Promise<void> {
    const created = ctx.context.newSession
    // Сессия до запроса есть — это не вход, а настройка 2FA.
    if (!created || ctx.context.session) return
    let valid = false
    try {
      const id = await pendingId(ctx)
      // Отмена, которая ещё идёт, держит строку: удаление её дождётся.
      const mark = id && (await marks().where('id', '=', id).returning('id').executeTakeFirst())
      valid = !!mark
    } finally {
      if (!valid) {
        await ctx.context.internalAdapter.deleteSession(created.session.token)
        ctx.context.setNewSession(null)
      }
    }
    if (valid) return
    const { INVALID_TWO_FACTOR_COOKIE } = TWO_FACTOR_ERROR_CODES
    ctx.context.returned = APIError.from('UNAUTHORIZED', INVALID_TWO_FACTOR_COOKIE)
  }

  return { started, before, after }
}
