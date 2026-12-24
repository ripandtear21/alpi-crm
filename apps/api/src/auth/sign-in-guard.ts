import type { Database } from '@alpi/db'
import { APIError, type createAuthMiddleware, getSessionFromCtx, isAPIError } from 'better-auth/api'
import { type Kysely, sql } from 'kysely'

// Сброс входа или смена email администратором (members/service.ts, тикет crm-build/31) посреди запроса
// самого человека: входа, смены пароля, настройки второго фактора.
//
// Better Auth делает такой запрос несколькими шагами: прочитал пароль и сессию, проверил, записал.
// Сброс между шагами остался бы без последствий: смена пароля записала бы свой пароль поверх
// временного, вход открыл бы сессию по прежнему паролю, настройка вернула бы второй фактор. Поэтому:
// - `before` запоминает хеш пароля и email, с которыми запрос начался;
// - `passwordChange` пишет новый пароль, только пока в базе тот самый хеш;
// - `after` под блокировкой учётной записи сверяет их ещё раз. Сброс уже был — сессия запроса
//   удаляется, ответ — отказ. Не был — он дождётся блокировки и удалит всё сам.
// Вход со вторым фактором закрывают отметки начатых входов (pending-sign-in.ts).

const SIGN_IN_PATH = '/sign-in/email'
const CHANGE_PASSWORD_PATH = '/change-password'
/** Шаги настройки 2FA: после сброса от них не должно остаться следа. */
const SETUP_PATHS = new Set(['/two-factor/enable', '/two-factor/verify-totp'])
const PATHS = new Set([
  SIGN_IN_PATH,
  CHANGE_PASSWORD_PATH,
  ...SETUP_PATHS,
  // Взамен сессии запроса открывает новую.
  '/two-factor/disable',
])

/** Смена пароля держит в своей транзакции сессии и ждёт строку пароля; дольше — ошибка, а не тупик. */
const LOCK_TIMEOUT = '5s'

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

/** С чем человек входит сейчас. */
interface Credential {
  userId: string
  email: string
  password: string | null
}

const refused = () =>
  new APIError('UNAUTHORIZED', { code: 'SIGN_IN_CHANGED', message: 'Sign in again.' })

export function signInGuard(db: Kysely<Database>) {
  const started = new WeakMap<Request, Credential>()

  const credentials = (trx: Kysely<Database>) =>
    trx
      .selectFrom('user as u')
      .leftJoin('account as a', (join) =>
        join.onRef('a.user_id', '=', 'u.id').on('a.provider_id', '=', 'credential'),
      )
      .select(['u.id as userId', 'u.email', 'a.password'])

  async function before(ctx: HookContext): Promise<void> {
    if (!ctx.request || !PATHS.has(ctx.path)) return
    let credential: Credential | undefined
    if (ctx.path === SIGN_IN_PATH) {
      if (typeof ctx.body?.email !== 'string') return
      const email = ctx.body.email.toLowerCase()
      credential = await credentials(db).where('u.email', '=', email).executeTakeFirst()
    } else {
      const session = await getSessionFromCtx(ctx, { disableRefresh: true })
      // Второй шаг входа: сессии ещё нет.
      if (!session) return
      // Одним запросом с сессией: Better Auth запомнил её на весь запрос, а её могли уже удалить.
      credential = await credentials(db)
        .innerJoin('session as s', 's.user_id', 'u.id')
        .where('s.token', '=', session.session.token)
        .executeTakeFirst()
      if (!credential) throw refused()
    }
    if (credential) started.set(ctx.request, credential)
  }

  /**
   * Перед записью нового пароля: пишет его сам, с условием «пароль всё ещё тот, что проверен», и
   * отменяет запись библиотеки (`false`) — своего условия ей не передать.
   */
  async function passwordChange(
    data: Record<string, unknown>,
    ctx: { path?: string | undefined; request?: Request | undefined } | null,
  ): Promise<false | undefined> {
    const credential =
      ctx?.path === CHANGE_PASSWORD_PATH && ctx.request ? started.get(ctx.request) : undefined
    const password = data.password
    if (!credential || typeof password !== 'string') return undefined
    const changed = await db.transaction().execute(async (trx) => {
      await sql`select set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`.execute(trx)
      return trx
        .updateTable('account')
        .set({ password, updated_at: sql`now()` })
        .where('user_id', '=', credential.userId)
        .where('provider_id', '=', 'credential')
        .where('password', '=', credential.password)
        .returning('id')
        .executeTakeFirst()
    })
    if (!changed) throw refused()
    credential.password = password
    return false
  }

  async function after(ctx: HookContext): Promise<void> {
    const credential = ctx.request && started.get(ctx.request)
    if (!credential) return
    const failed = isAPIError(ctx.context.returned)
    const setup = SETUP_PATHS.has(ctx.path)
    if (failed && !setup) return
    // Впереди код: такой вход закрывает его отметка (pending-sign-in.ts).
    if (ctx.path === SIGN_IN_PATH && ctx.context.newSession?.user.twoFactorEnabled) return
    const { userId } = credential
    const same = await db.transaction().execute(async (trx) => {
      await trx.selectFrom('user').select('id').where('id', '=', userId).forNoKeyUpdate().execute()
      const now = await credentials(trx).where('u.id', '=', userId).executeTakeFirst()
      const unchanged = now?.email === credential.email && now.password === credential.password
      if (unchanged && ctx.path === CHANGE_PASSWORD_PATH) {
        // Пароль сменён — временного пароля больше нет.
        await trx
          .updateTable('user')
          .set({ must_change_password: false, updated_at: sql`now()` })
          .where('id', '=', userId)
          .execute()
      }
      if (!unchanged && setup) {
        await trx
          .deleteFrom('two_factor')
          .where('user_id', '=', userId)
          .where('verified', 'is not', true)
          .execute()
        await trx
          .updateTable('user')
          .set({ two_factor_enabled: false })
          .where('id', '=', userId)
          .where(({ not, exists, selectFrom }) =>
            not(exists(selectFrom('two_factor').select('id').where('user_id', '=', userId))),
          )
          .execute()
      }
      return unchanged
    })
    if (same || failed) return
    const created = ctx.context.newSession
    if (created) {
      await ctx.context.internalAdapter.deleteSession(created.session.token)
      ctx.context.setNewSession(null)
    }
    ctx.context.returned = refused()
  }

  return { before, passwordChange, after }
}
