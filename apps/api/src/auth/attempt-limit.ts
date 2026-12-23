import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Database } from '@alpi/db'
import { APIError, type createAuthMiddleware, getIP, isAPIError } from 'better-auth/api'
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
// предела. Удача место возвращает, отказ оставляет занятым.
//
// Пароль считается по учётной записи, но простая блокировка записи позволила бы любому, кто знает
// email, закрыть вход сотруднику. Поэтому браузер, в котором эта запись уже вошла с кодом 2FA,
// узнаётся по подписанной cookie и считается отдельно: чужие неудачи его не касаются.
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
/** Неверные коды 2FA и неверный пароль в сессии — с одного адреса, на каждый путь отдельно. */
export const CODE_RATE_LIMIT = { window: 10, max: 3 } as const satisfies AttemptRule

const SIGN_IN_PATH = '/sign-in/email'
/** Пути, где адрес ограничен по неудачам, и сам предел. */
const ADDRESS_RULES: Record<string, AttemptRule> = {
  [SIGN_IN_PATH]: SIGN_IN_RATE_LIMIT,
  '/two-factor/verify-totp': CODE_RATE_LIMIT,
  '/two-factor/verify-backup-code': CODE_RATE_LIMIT,
  '/two-factor/enable': CODE_RATE_LIMIT,
  '/change-password': CODE_RATE_LIMIT,
}
export const ATTEMPT_LIMITED_PATHS = Object.keys(ADDRESS_RULES)

/** Дольше самого длинного окна строки не нужны. */
const KEEP_SECONDS = Math.max(
  ...[SIGN_IN_ACCOUNT_IP_LIMIT, SIGN_IN_ACCOUNT_LIMIT, SIGN_IN_DEVICE_LIMIT].map((r) => r.window),
)

/** Имя cookie известного браузера (Better Auth добавит свою приставку) и её срок, секунды. */
const DEVICE_COOKIE = 'known_device'
const DEVICE_MAX_AGE = 180 * 24 * 60 * 60

/** Место занято попыткой, исход которой неизвестен: столько ждём, прежде чем отказать. */
const WAIT_STEP_MS = 100
const WAIT_STEPS = 50
/** Незаконченная попытка старше этого (процесс упал на проверке) — просто неудача. */
const PENDING_FRESH_MS = 10_000

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

interface Attempt {
  path: string
  ip: string
  account: string | null
  device: string | null
}

/** Ответ /get-session; ошибка эндпоинта приходит без `session`. */
interface CurrentSession {
  session?: { twoFactorVerified?: boolean | null }
  user: { email: string }
}

interface CountedRule {
  rule: AttemptRule
  /** Чьи строки считать: с тем же адресом, той же записью, тем же браузером. */
  by: readonly ('ip' | 'account' | 'device')[]
  /** Считать и неудачи известных браузеров; обычно они — только у них самих. */
  everyone?: boolean
}

type Blocked = { retryAt: number; mayFree: boolean }

const accountHash = (email: string) =>
  createHash('sha256').update(email.toLowerCase()).digest('hex')

export function attemptLimit(db: Kysely<Database>) {
  /** Занятые места текущих запросов: от before до after. */
  const reserved = new WeakMap<Request, string>()

  /** Условия, которым попытка должна удовлетворять: чьи строки считать и сколько их можно. */
  function rulesOf({ path, account, device }: Attempt): CountedRule[] {
    const byAddress = ADDRESS_RULES[path] ?? CODE_RATE_LIMIT
    if (account === null) return [{ rule: byAddress, by: ['ip'] as const }]
    // Вместе с неудачами известных браузеров: своя cookie не даёт к той же записи с того же адреса
    // больше попыток, чем было бы без неё.
    const together = { rule: byAddress, by: ['ip', 'account'] as const, everyone: true }
    if (device !== null) {
      return [
        together,
        { rule: byAddress, by: ['device'] as const },
        { rule: SIGN_IN_DEVICE_LIMIT, by: ['device'] as const },
      ]
    }
    return [
      together,
      { rule: byAddress, by: ['ip'] as const },
      { rule: SIGN_IN_ACCOUNT_IP_LIMIT, by: ['ip', 'account'] as const },
      { rule: SIGN_IN_ACCOUNT_LIMIT, by: ['account'] as const },
    ]
  }

  /** Занять место: id строки или отказ — когда место освободится. */
  function take(attempt: Attempt, now: number): Promise<string | Blocked> {
    return db.transaction().execute(async (trx) => {
      // Два запроса с общим счётчиком считают и пишут по очереди. Порядок замков один у всех.
      const { account, device } = attempt
      const locks = [
        ...(device !== null
          ? [`device:${device}`]
          : account !== null
            ? [`account:${account}`]
            : []),
        `ip:${attempt.path}:${attempt.ip}`,
      ]
      for (const key of locks) {
        await sql`select pg_advisory_xact_lock(hashtextextended(${`sign_in_attempt:${key}`}, 0))`.execute(
          trx,
        )
      }
      let blocked = null as Blocked | null
      for (const { rule, by, everyone } of rulesOf(attempt)) {
        let query = trx
          .selectFrom('sign_in_attempt')
          .select(['at', 'pending'])
          .where('path', '=', attempt.path)
          .where('at', '>', String(now - rule.window * 1000))
          .orderBy('at', 'desc')
          .limit(rule.max)
        for (const column of by) query = query.where(column, '=', attempt[column])
        if (device === null && !everyone) query = query.where('device', 'is', null)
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

  /** Cookie известного браузера: чья учётная запись и номер браузера; подделка — null. */
  async function readDevice(ctx: HookContext) {
    const cookie = ctx.context.createAuthCookie(DEVICE_COOKIE)
    const value = await ctx.getSignedCookie(cookie.name, ctx.context.secret)
    const [account, device] = value ? value.split('.') : []
    return account && device ? { account, device } : null
  }

  /** До проверки пароля или кода: занять место или ответить 429. */
  async function before(ctx: HookContext): Promise<void> {
    // Вызов с сервера (auth.api без запроса) — не попытка из сети.
    if (!ctx.request || !Object.hasOwn(ADDRESS_RULES, ctx.path)) return
    const email = ctx.path === SIGN_IN_PATH ? ctx.body?.email : undefined
    const account = typeof email === 'string' ? accountHash(email) : null
    const known = account === null ? null : await readDevice(ctx)
    const attempt: Attempt = {
      path: ctx.path,
      ip: getIP(ctx.request, ctx.context.options) ?? 'unknown',
      account,
      device: known?.account === account ? (known?.device ?? null) : null,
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
        // X-Retry-After — как у ограничителя Better Auth.
        { 'Retry-After': String(seconds), 'X-Retry-After': String(seconds) },
      )
    }
  }

  /** После ответа: удача возвращает место, вход с кодом 2FA делает браузер известным. */
  async function after(ctx: HookContext): Promise<void> {
    if (!ctx.request) return
    // Кто вошёл раньше, чем появилась эта cookie, или дольше её срока не выходил, получает её при
    // чтении сессии.
    if (ctx.path === '/get-session') {
      const current = ctx.context.returned as CurrentSession | null | undefined
      if (current?.session?.twoFactorVerified) await rememberDevice(ctx, current.user.email)
      return
    }
    const id = reserved.get(ctx.request)
    if (!id) return
    if (isAPIError(ctx.context.returned)) {
      await db.updateTable('sign_in_attempt').set({ pending: false }).where('id', '=', id).execute()
      await db
        .deleteFrom('sign_in_attempt')
        .where('at', '<', String(Date.now() - KEEP_SECONDS * 1000))
        .execute()
      return
    }
    await db.deleteFrom('sign_in_attempt').where('id', '=', id).execute()
    const email = ctx.context.newSession?.user.email
    if (email && ctx.path.startsWith('/two-factor/verify-')) await rememberDevice(ctx, email)
  }

  /** Сделать браузер известным: он вошёл этой учётной записью с кодом 2FA. */
  async function rememberDevice(ctx: HookContext, email: string): Promise<void> {
    const account = accountHash(email)
    const known = await readDevice(ctx)
    if (known?.account === account) return
    const cookie = ctx.context.createAuthCookie(DEVICE_COOKIE, { maxAge: DEVICE_MAX_AGE })
    await ctx.setSignedCookie(
      cookie.name,
      `${account}.${randomUUID()}`,
      ctx.context.secret,
      cookie.attributes,
    )
  }

  return { before, after }
}
