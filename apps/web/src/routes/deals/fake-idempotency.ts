// Только для тестов: `Idempotency-Key` подставного сервера — как apps/api/src/http/idempotency.ts.
// Тот же ключ и те же данные — сохранённый ответ; отказ приходит с `Idempotent-Replayed: true`
// (`replayed` ошибки). Другие данные — 422 IDEMPOTENCY_KEY_REUSED без заголовка. Успех после того,
// как прав стало меньше (`accessLost`), — 403 PERMISSION_DENIED без заголовка. Ответы 5xx не
// хранятся. Отказы до ключа (сессия, проект) сюда не доходят: их бросает тест.

interface Refusal extends Error {
  readonly status: number
  readonly code: string
}

type RefusalClass = new (
  status: number,
  code: string,
  // biome-ignore lint/suspicious/noExplicitAny: подробности у клиентов API разного типа.
  details?: any,
  replayed?: boolean,
) => Refusal

export interface FakeIdempotency {
  /** Следующий запрос сервер выполнит, а ответ не дойдёт: клиент получит обрыв, как от fetch. */
  loseNext: boolean
  /** Следующий новый запрос обработчик отклонит этим отказом. */
  refuseNext: { status: number; code: string } | null
  /** У автора меньше прав, чем при сохранённых запросах. */
  accessLost: boolean
  /** Ключи всех запросов по порядку. */
  keys: string[]
  run<T>(key: string, body: unknown, handle: () => Promise<T>): Promise<T>
}

type Answer =
  | { ok: true; value: unknown }
  | { ok: false; status: number; code: string; details: unknown }

export function fakeIdempotency(ApiError: RefusalClass): FakeIdempotency {
  const saved = new Map<string, { body: string; answer: Answer }>()

  /** Ответ обработчика; не отказ API (ошибка теста) — исключение. */
  async function handled(handle: () => Promise<unknown>): Promise<Answer> {
    const refusal = fake.refuseNext
    fake.refuseNext = null
    if (refusal) return { ok: false, ...refusal, details: undefined }
    try {
      return { ok: true, value: structuredClone(await handle()) }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      const { status, code } = error
      return { ok: false, status, code, details: 'details' in error ? error.details : undefined }
    }
  }

  async function respond(key: string, body: string, handle: () => Promise<unknown>) {
    const known = saved.get(key)
    if (!known) {
      const answer = await handled(handle)
      if (answer.ok || answer.status < 500) saved.set(key, { body, answer })
      return { answer, replayed: false }
    }
    const refuse = (status: number, code: string) => ({
      answer: { ok: false as const, status, code, details: undefined },
      replayed: false,
    })
    if (known.body !== body) return refuse(422, 'IDEMPOTENCY_KEY_REUSED')
    if (known.answer.ok && fake.accessLost) return refuse(403, 'PERMISSION_DENIED')
    return { answer: known.answer, replayed: true }
  }

  const fake: FakeIdempotency = {
    loseNext: false,
    refuseNext: null,
    accessLost: false,
    keys: [],
    async run<T>(key: string, body: unknown, handle: () => Promise<T>): Promise<T> {
      fake.keys.push(key)
      const lost = fake.loseNext
      fake.loseNext = false
      const { answer, replayed } = await respond(key, JSON.stringify(body), handle)
      if (lost) throw new TypeError('Failed to fetch')
      if (!answer.ok) throw new ApiError(answer.status, answer.code, answer.details, replayed)
      return structuredClone(answer.value) as T
    },
  }
  return fake
}
