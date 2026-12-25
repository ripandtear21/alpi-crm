// Запросы входа к Better Auth на API (apps/api/src/auth). Снаружи он живёт по /api/auth:
// префикс /api срезают прокси Vite и Caddy. Сессия — в cookie HttpOnly, клиент её не видит
// и только читает через /get-session.

const AUTH_URL = '/api/auth'

export interface SessionUser {
  id: string
  email: string
  name: string
  twoFactorEnabled: boolean
  /**
   * Временный пароль (учётную запись создал администратор проекта): до смены пароля API
   * пускает только к смене пароля и выходу. Сначала пароль, потом 2FA.
   */
  mustChangePassword?: boolean
  /** Роли вне проектов через запятую; `admin` — владелец системы. */
  role?: string | null
}

export interface Session {
  /** Сессия прошла код 2FA. Без этого при включённой 2FA API отвечает 401. */
  session: { twoFactorVerified: boolean }
  user: SessionUser
}

/** Почему запрос не прошёл — для текста ошибки на экране. */
export type AuthError = 'invalid' | 'rate-limited' | 'banned' | 'failed'

export type AuthResult<T = object> = ({ ok: true } & T) | { ok: false; error: AuthError }

export interface TwoFactorSetup {
  /** otpauth://… для QR-кода. */
  totpURI: string
  /** Секрет из totpURI — для ручного ввода в приложение. */
  secret: string
  backupCodes: string[]
}

/** Сколько ждать ответа о сессии, мс: молчащий сервер — то же, что обрыв сети. */
export const SESSION_TIMEOUT_MS = 15_000

/** API не ответил на чтение сессии: вошёл человек или нет — неизвестно. */
export class SessionReadError extends Error {
  readonly status: number
  /** Сколько ждать до повтора, мс, если сервер это сказал. */
  readonly retryAfterMs: number | null

  constructor(res: Response) {
    super(`Сессия не прочитана: API ответил ${res.status}`)
    this.name = 'SessionReadError'
    this.status = res.status
    // X-Retry-After — у ограничителя Better Auth.
    const seconds = Number(res.headers.get('retry-after') ?? res.headers.get('x-retry-after'))
    this.retryAfterMs = seconds > 0 ? seconds * 1000 : null
  }
}

export interface AuthApi {
  /** null — не вошёл. Отказ API — SessionReadError, нет сети или ответа — ошибка fetch. */
  getSession(): Promise<Session | null>
  /** `twoFactor: true` — пароль принят, нужен код 2FA. */
  signIn(email: string, password: string): Promise<AuthResult<{ twoFactor: boolean }>>
  verifyTotp(code: string): Promise<AuthResult>
  verifyBackupCode(code: string): Promise<AuthResult>
  enableTwoFactor(password: string): Promise<AuthResult<TwoFactorSetup>>
  /** Смена пароля; остальные сессии пользователя закрываются. */
  changePassword(currentPassword: string, newPassword: string): Promise<AuthResult>
  /** Закрыть сессию. Отказ API (не 2xx) — ошибка: сессия на сервере не закрыта. */
  signOut(): Promise<void>
}

export function createAuthApi(fetchImpl: typeof fetch = (...args) => fetch(...args)): AuthApi {
  async function post(path: string, body: unknown): Promise<Response> {
    return fetchImpl(`${AUTH_URL}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    })
  }

  async function verify(path: string, code: string): Promise<AuthResult> {
    const res = await post(path, { code: code.trim() })
    return res.ok ? { ok: true } : { ok: false, error: await toError(res) }
  }

  return {
    async getSession() {
      const res = await fetchImpl(`${AUTH_URL}/get-session`, {
        credentials: 'same-origin',
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      })
      if (!res.ok) throw new SessionReadError(res)
      return (await res.json()) as Session | null
    },

    async signIn(email, password) {
      const res = await post('/sign-in/email', { email, password })
      if (!res.ok) return { ok: false, error: await toError(res) }
      const body = (await res.json()) as { twoFactorRedirect?: boolean }
      return { ok: true, twoFactor: body.twoFactorRedirect === true }
    },

    verifyTotp: (code) => verify('/two-factor/verify-totp', code),

    verifyBackupCode: (code) => verify('/two-factor/verify-backup-code', code),

    async enableTwoFactor(password) {
      const res = await post('/two-factor/enable', { password })
      if (!res.ok) return { ok: false, error: await toError(res) }
      const { totpURI, backupCodes } = (await res.json()) as {
        totpURI: string
        backupCodes: string[]
      }
      const secret = new URL(totpURI).searchParams.get('secret') ?? ''
      return { ok: true, totpURI, secret, backupCodes }
    },

    async changePassword(currentPassword, newPassword) {
      // Временный пароль видел тот, кто создал учётную запись: его сессии закрываются.
      const res = await post('/change-password', {
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      })
      return res.ok ? { ok: true } : { ok: false, error: await toError(res) }
    },

    async signOut() {
      const res = await post('/sign-out', {})
      if (!res.ok) throw new Error(`Выход не выполнен: API ответил ${res.status}`)
    },
  }
}

async function toError(res: Response): Promise<AuthError> {
  if (res.status === 429) return 'rate-limited'
  if (res.status === 400 || res.status === 401) return 'invalid'
  if (res.status === 403) {
    const body = (await res.json().catch(() => null)) as { code?: string } | null
    if (body?.code === 'BANNED_USER') return 'banned'
  }
  return 'failed'
}
