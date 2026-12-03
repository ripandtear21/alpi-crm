// Клиент API Pipedrive для выгрузки фильтров (тикет crm-filters/20; .scratch/crm-filters/spec.md,
// «Перенос фильтров из Pipedrive» — «Выгрузка»). Только чтение: метод всегда GET, адрес постоянный
// и не берётся из ввода, путь — только из букв, цифр и «/». Filters API у Pipedrive есть только в
// v1 (docs/research/pipedrive.md:226).
//
// Токен — в заголовке `x-api-token`, не в адресе. Редиректы запрещены: fetch переносит свои
// заголовки на новый адрес, и токен ушёл бы чужому хосту. В тексте ошибок — метод, путь и код
// ответа, без тела ответа и без токена.
//
// Лимиты Pipedrive (docs/research/pipedrive.md:231): окно в 2 секунды на токен (на Lite — 20
// запросов) и дневной бюджет. Между запросами — пауза не меньше PIPEDRIVE_MIN_INTERVAL_MS, это
// держит в окне даже Lite; на `429` — пауза по `retry-after` или `x-ratelimit-reset` и повтор.

export const PIPEDRIVE_API_URL = 'https://api.pipedrive.com/v1'

/** Сколько ждать ответа на один запрос, мс. */
export const PIPEDRIVE_TIMEOUT_MS = 30_000
/** Наименьший промежуток между запросами, мс: 20 запросов за 2 секунды — лимит тарифа Lite. */
export const PIPEDRIVE_MIN_INTERVAL_MS = 100
/** Сколько раз пробовать запрос, на который Pipedrive отвечает `429`. */
export const PIPEDRIVE_MAX_ATTEMPTS = 5
/** Дольше этого на `429` не ждём: значит, исчерпан дневной бюджет, повтор бесполезен. */
export const PIPEDRIVE_MAX_RETRY_WAIT_MS = 60_000
/** Размер страницы списков (максимум Pipedrive). */
const PAGE_LIMIT = 500
/** Предохранитель от бесконечной пагинации. */
const MAX_PAGES = 1000

/** Путь запроса: «/» и сегменты из букв и цифр — без «..», «//», «?», «#» и «@». */
const SAFE_PATH = /^(\/[A-Za-z0-9]+)+$/

export type Query = Record<string, string | number>

export interface PipedriveClient {
  /** Поле `data` ответа `GET <path>`. */
  get(path: string, query?: Query): Promise<unknown>
  /** Все страницы списка `GET <path>` (`start`/`limit`), склеенные в один массив. */
  getAll(path: string, query?: Query): Promise<unknown[]>
}

export interface PipedriveClientOptions {
  /** Токен API Pipedrive; берётся только из переменной окружения вызывающим кодом. */
  token: string
  /** Подменяется в тестах; сеть в тестах не ходит. */
  fetch?: typeof fetch
  /** Пауза; подменяется в тестах. */
  sleep?: (ms: number) => Promise<void>
  /** Текущее время, мс; подменяется в тестах. */
  now?: () => number
  timeoutMs?: number
}

/** Ошибка обращения к Pipedrive: метод, путь и код ответа — без тела ответа и без токена. */
export class PipedriveError extends Error {
  override name = 'PipedriveError'
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function createPipedriveClient(options: PipedriveClientOptions): PipedriveClient {
  const token = options.token.trim()
  if (!token) throw new PipedriveError('Пустой токен API Pipedrive')
  const doFetch = options.fetch ?? fetch
  const sleep = options.sleep ?? realSleep
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? PIPEDRIVE_TIMEOUT_MS
  let lastRequestAt: number | null = null

  /** Один запрос без повторов: ответ fetch, исключение — только PipedriveError. */
  async function send(url: URL, what: string): Promise<Response> {
    if (lastRequestAt !== null) {
      const wait = lastRequestAt + PIPEDRIVE_MIN_INTERVAL_MS - now()
      if (wait > 0) await sleep(wait)
    }
    lastRequestAt = now()
    // Таймер setTimeout, а не AbortSignal.timeout: его подменяют поддельные часы теста.
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), timeoutMs)
    try {
      return await doFetch(url, {
        method: 'GET',
        headers: { accept: 'application/json', 'x-api-token': token },
        redirect: 'error',
        signal: timeout.signal,
      })
    } catch {
      // Текст ошибки fetch не выводим: в нём может оказаться что угодно из запроса.
      if (timeout.signal.aborted) {
        throw new PipedriveError(`Pipedrive не ответил за ${timeoutMs / 1000} с: ${what}`)
      }
      throw new PipedriveError(`Pipedrive недоступен: ${what}`)
    } finally {
      clearTimeout(timer)
    }
  }

  /** Тело ответа `GET <path>` с повторами на `429`. */
  async function request(path: string, query: Query | undefined): Promise<Record<string, unknown>> {
    if (!SAFE_PATH.test(path)) throw new PipedriveError(`Недопустимый путь запроса к Pipedrive`)
    const url = new URL(PIPEDRIVE_API_URL + path)
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value))
    const what = `GET ${path}`

    for (let attempt = 1; ; attempt++) {
      const res = await send(url, what)
      if (res.status === 429) {
        await res.body?.cancel()
        const wait = retryWaitMs(res.headers, attempt)
        if (wait > PIPEDRIVE_MAX_RETRY_WAIT_MS) {
          throw new PipedriveError(
            `Pipedrive ответил 429 на ${what}: исчерпан дневной лимит запросов, повторите после его сброса`,
          )
        }
        if (attempt >= PIPEDRIVE_MAX_ATTEMPTS) {
          throw new PipedriveError(
            `Pipedrive ответил 429 на ${what} ${attempt} раз подряд: лимит запросов, повторите позже`,
          )
        }
        await sleep(wait)
        continue
      }
      if (!res.ok) {
        await res.body?.cancel()
        throw new PipedriveError(
          `Pipedrive ответил ${res.status} на ${what}${statusHint(res.status)}`,
        )
      }
      let body: unknown
      try {
        body = await res.json()
      } catch {
        throw new PipedriveError(`Pipedrive прислал не JSON: ${what}`)
      }
      if (
        typeof body !== 'object' ||
        body === null ||
        (body as { success?: unknown }).success !== true
      ) {
        throw new PipedriveError(`Pipedrive не подтвердил успех (success ≠ true): ${what}`)
      }
      return body as Record<string, unknown>
    }
  }

  return {
    async get(path, query) {
      return (await request(path, query)).data
    },

    async getAll(path, query) {
      const items: unknown[] = []
      let start = 0
      for (let page = 0; page < MAX_PAGES; page++) {
        const body = await request(path, { ...query, start, limit: PAGE_LIMIT })
        if (body.data === null || body.data === undefined) return items
        if (!Array.isArray(body.data)) {
          throw new PipedriveError(`Pipedrive прислал не список: GET ${path}`)
        }
        items.push(...body.data)
        const pagination = (body.additional_data as { pagination?: Record<string, unknown> } | null)
          ?.pagination
        if (pagination?.more_items_in_collection !== true) return items
        const next = pagination.next_start
        start = typeof next === 'number' && next > start ? next : start + body.data.length
        if (body.data.length === 0) return items
      }
      throw new PipedriveError(`Слишком много страниц: GET ${path}`)
    },
  }
}

/** Пауза перед повтором после `429`, мс: `retry-after`, иначе `x-ratelimit-reset`, иначе 2 с × попытка. */
function retryWaitMs(headers: Headers, attempt: number): number {
  for (const name of ['retry-after', 'x-ratelimit-reset']) {
    const seconds = Number(headers.get(name))
    if (headers.has(name) && Number.isFinite(seconds) && seconds > 0) {
      return Math.ceil(seconds * 1000)
    }
  }
  return 2000 * attempt
}

function statusHint(status: number): string {
  if (status === 401) return ': токен не принят — проверьте PIPEDRIVE_API_TOKEN'
  if (status === 403) return ': нет доступа у этого токена или запросы временно заблокированы'
  return ''
}
