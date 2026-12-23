// Только для тестов: `Idempotency-Key` подставного сервера (apps/api/src/http/idempotency.ts).
// Тот же ключ и те же данные — прежний ответ, другие данные — 422 IDEMPOTENCY_KEY_REUSED; отказ
// 4xx хранится у ключа, 5xx — нет. `loseNext` — следующий запрос сервер выполнит, а ответ не
// дойдёт: клиент получит обрыв, как от fetch.

export interface FakeIdempotency {
  loseNext: boolean
  /** Ключи всех запросов по порядку. */
  keys: string[]
  run<T>(key: string, body: unknown, handle: () => Promise<T>): Promise<T>
}

type Saved = { body: string; answer: { value: unknown } | { refusal: unknown } }

export function fakeIdempotency(
  refuse: (status: number, code: string) => Error,
  statusOf: (error: unknown) => number | null,
): FakeIdempotency {
  const saved = new Map<string, Saved>()
  const fake: FakeIdempotency = {
    loseNext: false,
    keys: [],
    async run<T>(key: string, body: unknown, handle: () => Promise<T>): Promise<T> {
      fake.keys.push(key)
      const lost = fake.loseNext
      fake.loseNext = false
      const text = JSON.stringify(body)
      let known = saved.get(key)
      if (known && known.body !== text) throw refuse(422, 'IDEMPOTENCY_KEY_REUSED')
      if (!known) {
        try {
          known = { body: text, answer: { value: structuredClone(await handle()) } }
        } catch (error) {
          const status = statusOf(error)
          if (status === null || status >= 500) throw error
          known = { body: text, answer: { refusal: error } }
        }
        saved.set(key, known)
      }
      if (lost) throw new TypeError('Failed to fetch')
      if ('refusal' in known.answer) throw known.answer.refusal
      return structuredClone(known.answer.value) as T
    },
  }
  return fake
}
