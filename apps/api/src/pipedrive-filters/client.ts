// Клиент API Pipedrive для выгрузки фильтров (тикет crm-filters/20; .scratch/crm-filters/spec.md,
// «Перенос фильтров из Pipedrive» — «Выгрузка») и для синхронизации (тикет crm-pipedrive-sync/01;
// .scratch/crm-pipedrive-sync/spec.md, «Лимиты API»). Только чтение: метод всегда GET, адрес
// постоянный и не берётся из ввода, путь — только из букв, цифр и «/». Filters API у Pipedrive есть
// только в v1 (docs/research/pipedrive.md:226); основные сущности с 2026-08-01 — только в v2
// (docs/research/pipedrive-sync.md, раздел 2). Один экземпляр ходит в обе версии: путь без префикса
// версии идёт от `baseUrl` (по умолчанию v1), путь с префиксом `/api/v2/`, `/api/v1/` или `/v1/` —
// от корня того же хоста.
//
// Токен — в заголовке `x-api-token`, не в адресе. Редиректы запрещены: fetch переносит свои
// заголовки на новый адрес, и токен ушёл бы чужому хосту. Исключение — скачивание файла
// (`download`, тикет crm-pipedrive-sync/20): перенаправление разбирает сам клиент, только https и
// только на хосты DOWNLOAD_HOSTS (pipedrive.com), не больше DOWNLOAD_MAX_REDIRECTS раз; токен
// уходит только на хост API, на другой разрешённый хост — без него. В тексте ошибок — метод, путь и код ответа, без
// тела ответа, без заголовков, без адреса перенаправления и без токена.
//
// Лимиты Pipedrive (docs/research/pipedrive-sync.md, раздел 3.1): окно в 2 секунды на токен и
// дневной бюджет в токенах. Между запросами — пауза 1000 / requestsPerSecond мс (по умолчанию
// 10 запросов в секунду); на `429` — пауза по `retry-after` или `x-ratelimit-reset` и повтор;
// `403` после `429` — блокировка Cloudflare: клиент останавливается до следующего запуска.
// Расход считается по весу запроса (`requestWeight`), предел — опция `maxTokens`.

import { parseJsonWithoutNul } from '@alpi/shared'

export const PIPEDRIVE_ORIGIN = 'https://api.pipedrive.com'
export const PIPEDRIVE_API_URL = `${PIPEDRIVE_ORIGIN}/v1`

/** Сайт самого Pipedrive: `pipedrive.com` и его поддомены; `pipedrive.com.example.org` — чужой. */
export const isPipedriveHost = (hostname: string): boolean =>
  /(^|\.)pipedrive\.com$/i.test(hostname)

/** Сколько ждать ответа на один запрос, мс. */
export const PIPEDRIVE_TIMEOUT_MS = 30_000
/** Всплеск по умолчанию: не больше 10 запросов в секунду (spec.md, «Лимиты API»). */
export const PIPEDRIVE_REQUESTS_PER_SECOND = 10
/** Наименьший промежуток между запросами при всплеске по умолчанию, мс. */
export const PIPEDRIVE_MIN_INTERVAL_MS = 1000 / PIPEDRIVE_REQUESTS_PER_SECOND
/** Сколько раз пробовать запрос, на который Pipedrive отвечает `429`. */
export const PIPEDRIVE_MAX_ATTEMPTS = 5
/** Дольше этого на `429` не ждём: значит, исчерпан дневной бюджет, повтор бесполезен. */
export const PIPEDRIVE_MAX_RETRY_WAIT_MS = 60_000
/** Пауза перед первым повтором после сбоя (`retryFailures`), мс; каждая следующая вдвое дольше. */
export const PIPEDRIVE_FAILURE_WAIT_MS = 2000
/** Размер страницы списков (максимум Pipedrive и для start/limit v1, и для курсора v2). */
const PAGE_LIMIT = 500
/** Предохранитель от бесконечной пагинации start/limit. */
const MAX_PAGES = 1000

/** Сколько перенаправлений скачивания файла пройти самое большее. */
export const DOWNLOAD_MAX_REDIRECTS = 3

/** Путь запроса: «/» и сегменты из букв и цифр — без «..», «//», «?», «#» и «@». */
const SAFE_PATH = /^(\/[A-Za-z0-9]+)+$/
/** Путь с префиксом версии API — идёт от корня хоста, а не от `baseUrl`. */
const VERSIONED_PATH = /^\/(api\/v[12]|v1)\//

export type Query = Record<string, string | number>

export interface PipedriveClient {
  /** Поле `data` ответа `GET <path>`. */
  get(path: string, query?: Query): Promise<unknown>
  /** Все страницы списка `GET <path>` (`start`/`limit`), склеенные в один массив. */
  getAll(path: string, query?: Query): Promise<unknown[]>
}

/** Расход токенов этим клиентом и последний остаток, который сообщил Pipedrive. */
export interface PipedriveBudget {
  /** Израсходовано этим клиентом за всё время, токенов. */
  spent: number
  /** Израсходовано этим клиентом за текущие сутки (UTC), токенов. */
  spentToday: number
  /** Предел расхода этим клиентом (`maxTokens`); `null` — без предела. */
  maxTokens: number | null
  /** `x-ratelimit-limit` последнего ответа, где он был. */
  limit: number | null
  /** `x-ratelimit-remaining` последнего ответа, где он был. */
  remaining: number | null
  /** `x-ratelimit-reset`, секунды до сброса окна. */
  resetSeconds: number | null
  /** `x-daily-requests-left` — дневной остаток, если Pipedrive его прислал. */
  dailyRemaining: number | null
}

export interface PipedriveSyncClient extends PipedriveClient {
  /**
   * Страницы списка по курсору (`additional_data.next_cursor`, `limit` 500) — по одной, по мере
   * чтения: загрузка не держит весь список в памяти. Курсор в `query` — продолжение с него.
   */
  getAllCursor(path: string, query?: Query): AsyncIterable<unknown[]>
  /** Страницы списка v1 (`start`/`limit` 500) — по одной, по мере чтения; предел — как у `getAll`. */
  getAllPages(path: string, query?: Query): AsyncIterable<unknown[]>
  /**
   * Одна страница списка `GET <path>` (`start`/`limit` — в `query`): записи и `start` следующей
   * страницы; страниц больше нет — `nextStart` null. Фоновый проход продолжает с места остановки.
   */
  getPage(path: string, query?: Query): Promise<{ items: unknown[]; nextStart: number | null }>
  /**
   * Скачивание файла `GET <path>` (вес 20, повторы на `429`, как у остальных запросов): тело не
   * читается в память — его читает вызывающий по кускам.
   */
  download(path: string): Promise<PipedriveDownload>
  /** Израсходованные токены и последний известный остаток. */
  budget(): PipedriveBudget
}

/** Ответ скачивания файла: длина из заголовка и тело по кускам. */
export interface PipedriveDownload {
  /** `Content-Length`; нет или не число — null. */
  length: number | null
  /**
   * Тело по кускам. Кусок не пришёл за `timeoutMs` — PipedriveTimeout; ответ оборвался —
   * PipedriveError. Чтение, брошенное на середине, закрывает ответ.
   */
  body: AsyncIterable<Uint8Array>
  /** Закрыть ответ, не читая тела. */
  cancel(): Promise<void>
}

export interface PipedriveClientOptions {
  /** Токен API Pipedrive; берётся только из переменной окружения вызывающим кодом. */
  token: string
  /** Адрес API v1 для путей без префикса версии; только https. По умолчанию PIPEDRIVE_API_URL. */
  baseUrl?: string
  /** Сколько запросов в секунду самое большее; по умолчанию PIPEDRIVE_REQUESTS_PER_SECOND. */
  requestsPerSecond?: number
  /** Предел расхода этим клиентом, токенов; запрос сверх него не уходит. */
  maxTokens?: number
  /** Вес запроса в токенах; по умолчанию `requestWeight`. */
  weight?: (path: string, kind: RequestKind) => number
  /** Подменяется в тестах; сеть в тестах не ходит. */
  fetch?: typeof fetch
  /** Пауза; подменяется в тестах. */
  sleep?: (ms: number) => Promise<void>
  /** Текущее время, мс; подменяется в тестах. */
  now?: () => number
  timeoutMs?: number
  /**
   * Предел страниц `getAll` (`start`/`limit`); по умолчанию 1000 (500 000 записей). Первичной
   * загрузке (pipedrive-sync load) нужен весь список — она ставит предел выше (LOAD_MAX_PAGES);
   * `Infinity` — без предела.
   */
  maxPages?: number
  /**
   * Сколько раз повторить запрос, на который Pipedrive ответил 5xx, не ответил вовремя или ответ
   * оборвался (сеть, не JSON). Каждый повтор входит в расход. По умолчанию 0: загрузка, опрос и
   * история повторяют сами — следующим запуском. Скачивания файлов не касается.
   */
  retryFailures?: number
  /**
   * Общий порядок запросов нескольких клиентов одного токена (createRateGate): всплеск — на всех
   * вместе, признак «последний ответ — 429» — общий. Без него — свой у клиента.
   */
  gate?: PipedriveRateGate
}

/**
 * Общие для клиентов одного токена в процессе (задачи синхронизации, тикет crm-pipedrive-sync/19)
 * всплеск и признак `429`: окно лимита Pipedrive — на токен, а не на клиента. `403` после `429`,
 * полученного любым из клиентов, — блокировка Cloudflare и для остальных.
 */
export interface PipedriveRateGate {
  /** Дождаться очереди на запрос: не чаще `requestsPerSecond` всех клиентов вместе. */
  slot(sleep: (ms: number) => Promise<void>, now: () => number): Promise<void>
  /** Последний ответ (любому клиенту) был `429` — до первого успешного. */
  rateLimited: boolean
}

export function createRateGate(
  requestsPerSecond = PIPEDRIVE_REQUESTS_PER_SECOND,
): PipedriveRateGate {
  if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
    throw new PipedriveError('requestsPerSecond — положительное число')
  }
  const interval = 1000 / requestsPerSecond
  let last: number | null = null
  // Очередь ожидающих: каждый следующий ждёт предыдущего, поэтому два клиента не выходят разом.
  let tail: Promise<void> = Promise.resolve()
  return {
    rateLimited: false,
    slot(sleep, now) {
      const mine = tail.then(async () => {
        if (last !== null) {
          const wait = last + interval - now()
          if (wait > 0) await sleep(wait)
        }
        last = now()
      })
      tail = mine.catch(() => undefined)
      return mine
    },
  }
}

/** Ошибка обращения к Pipedrive: метод, путь и код ответа — без тела ответа и без токена. */
export class PipedriveError extends Error {
  override name = 'PipedriveError'
}

/**
 * Запрос не дошёл до Pipedrive (сеть, DNS, соединение сброшено): отказ не по записи, а всего
 * прохода. Таймаут ответа — `PipedriveTimeout`.
 */
export class PipedriveUnavailable extends PipedriveError {
  override name = 'PipedriveUnavailable'
}

/** Pipedrive не ответил за `timeoutMs`: запрос ушёл, ответа нет. */
export class PipedriveTimeout extends PipedriveError {
  override name = 'PipedriveTimeout'
}

/**
 * Ответ 5xx или не JSON: такой же запрос чуть позже может пройти. `name` — прежнее: его пишут в журнал
 * опрос и история.
 */
class PipedriveBrokenAnswer extends PipedriveError {}

/** `429` на PIPEDRIVE_MAX_ATTEMPTS попыток подряд с короткими паузами. `name` — прежнее. */
export class PipedriveRateLimited extends PipedriveError {}

/** Запрос превысил бы предел `maxTokens` — он не отправлен. */
export class PipedriveBudgetExceeded extends PipedriveError {
  override name = 'PipedriveBudgetExceeded'
}

/** `403` после `429`: Cloudflare блокирует запросы, клиент больше ничего не шлёт. */
export class PipedriveBlocked extends PipedriveError {
  override name = 'PipedriveBlocked'
}

/** `429` с ожиданием дольше `PIPEDRIVE_MAX_RETRY_WAIT_MS`: исчерпан дневной лимит, ждать часы. */
export class PipedriveDailyLimit extends PipedriveError {
  override name = 'PipedriveDailyLimit'
}

/**
 * Скачивание перенаправлено не на https-адрес из DOWNLOAD_HOSTS (или перенаправлений больше
 * DOWNLOAD_MAX_REDIRECTS): запрос туда не ушёл. Общий отказ, не одного файла: перенос файлов
 * останавливается (files.ts). `host` — только имя хоста перенаправления (без пути и подписи
 * адреса); адреса нет или он не разбирается — null.
 */
export class PipedriveRedirect extends PipedriveError {
  override name = 'PipedriveRedirect'
  readonly host: string | null
  constructor(message: string, host: string | null) {
    super(message)
    this.host = host
  }
}

/**
 * Хосты, на которые клиент проходит перенаправление скачивания файла: сам хост и его поддомены
 * (`pipedrive.com.example.org` — чужой). Только https и без логина в адресе. Куда перенаправляет
 * настоящий `/v1/files/{id}/download`, не проверено без настоящего токена: хост хранилища
 * Pipedrive (например, S3) дописывается сюда после пробного запуска (проблема FILES_REDIRECT
 * называет его). Любой хост не разрешается: сервер CRM не должен ходить по адресу из ответа.
 */
export const DOWNLOAD_HOSTS: readonly string[] = ['pipedrive.com']

/** Хост из DOWNLOAD_HOSTS или его поддомен. */
function downloadHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return DOWNLOAD_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** Вид запроса для веса: страница списка или один объект. */
export type RequestKind = 'list' | 'one'

/**
 * Вес запроса в токенах (docs/research/pipedrive-sync.md, раздел 2): страница списка v2 — 10,
 * страница списка v1 — 20, changelog — 20, скачивание файла — 20, остальное — 10.
 */
export function requestWeight(path: string, kind: RequestKind): number {
  if (/\/(changelog|download)$/.test(path)) return 20
  if (kind === 'list') return path.startsWith('/api/v2/') ? 10 : 20
  return 10
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function createPipedriveClient(options: PipedriveClientOptions): PipedriveSyncClient {
  const token = options.token.trim()
  if (!token) throw new PipedriveError('Пустой токен API Pipedrive')
  const base = parseBaseUrl(options.baseUrl ?? PIPEDRIVE_API_URL)
  const requestsPerSecond = options.requestsPerSecond ?? PIPEDRIVE_REQUESTS_PER_SECOND
  if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
    throw new PipedriveError('requestsPerSecond — положительное число')
  }
  const minIntervalMs = 1000 / requestsPerSecond
  const maxTokens = options.maxTokens ?? null
  if (maxTokens !== null && (!Number.isFinite(maxTokens) || maxTokens <= 0)) {
    throw new PipedriveError('maxTokens — положительное число')
  }
  const doFetch = options.fetch ?? fetch
  const sleep = options.sleep ?? realSleep
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? PIPEDRIVE_TIMEOUT_MS
  const maxPages = options.maxPages ?? MAX_PAGES
  if (Number.isNaN(maxPages) || maxPages < 1) {
    throw new PipedriveError('maxPages — число страниц от 1')
  }
  let lastRequestAt: number | null = null

  let spent = 0
  let spentToday = 0
  let today = utcDay(now())
  const seen = {
    limit: null as number | null,
    remaining: null as number | null,
    resetSeconds: null as number | null,
    dailyRemaining: null as number | null,
  }
  /**
   * Последний ответ был `429` (до первого успешного): `403` после него — блокировка. С общим
   * `gate` — признак общий для клиентов токена.
   */
  const gate: Pick<PipedriveRateGate, 'rateLimited'> & Partial<PipedriveRateGate> =
    options.gate ?? { rateLimited: false }
  let blocked = false

  /** Учесть вес запроса перед отправкой; сверх `maxTokens` — ошибка, запрос не уходит. */
  function charge(weight: number, what: string): void {
    if (blocked) throw blockedError()
    if (maxTokens !== null && spent + weight > maxTokens) {
      throw new PipedriveBudgetExceeded(
        `Бюджет токенов Pipedrive исчерпан: израсходовано ${spent} из ${maxTokens}, ${what} стоит ${weight}`,
      )
    }
    const day = utcDay(now())
    if (day !== today) {
      today = day
      spentToday = 0
    }
    spent += weight
    spentToday += weight
  }

  /** Запомнить остаток из заголовков ответа; отсутствующий заголовок не стирает прежний. */
  function remember(headers: Headers): void {
    seen.limit = headerNumber(headers, 'x-ratelimit-limit') ?? seen.limit
    seen.remaining = headerNumber(headers, 'x-ratelimit-remaining') ?? seen.remaining
    seen.resetSeconds = headerNumber(headers, 'x-ratelimit-reset') ?? seen.resetSeconds
    seen.dailyRemaining = headerNumber(headers, 'x-daily-requests-left') ?? seen.dailyRemaining
  }

  /**
   * Один запрос без повторов: ответ fetch, исключение — только PipedriveError. `file` — скачивание:
   * перенаправление возвращается ответом (его разбирает `follow`), а не ошибкой; токен — только
   * хосту API (`base.origin`).
   */
  async function send(url: URL, what: string, file = false): Promise<Response> {
    if (lastRequestAt !== null) {
      const wait = lastRequestAt + minIntervalMs - now()
      if (wait > 0) await sleep(wait)
    }
    if (gate.slot) await gate.slot(sleep, now)
    lastRequestAt = now()
    // Таймер setTimeout, а не AbortSignal.timeout: его подменяют поддельные часы теста.
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), timeoutMs)
    const headers: Record<string, string> = { accept: file ? '*/*' : 'application/json' }
    if (url.origin === base.origin) headers['x-api-token'] = token
    try {
      return await doFetch(url, {
        method: 'GET',
        headers,
        redirect: file ? 'manual' : 'error',
        signal: timeout.signal,
      })
    } catch {
      // Текст ошибки fetch не выводим: в нём может оказаться что угодно из запроса.
      if (timeout.signal.aborted) {
        throw new PipedriveTimeout(`Pipedrive не ответил за ${timeoutMs / 1000} с: ${what}`)
      }
      throw new PipedriveUnavailable(`Pipedrive недоступен: ${what}`)
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Перенаправления скачивания: только https на хост из DOWNLOAD_HOSTS, не больше
   * DOWNLOAD_MAX_REDIRECTS; токен — только хосту API (`send`). Другой адрес — PipedriveRedirect
   * с именем его хоста, запрос туда не уходит.
   */
  async function follow(first: Response, from: URL, what: string): Promise<Response> {
    let res = first
    let url = from
    for (let hop = 0; REDIRECT_STATUSES.has(res.status); hop++) {
      const location = res.headers.get('location')
      await res.body?.cancel()
      let next: URL | null = null
      try {
        next = location ? new URL(location, url) : null
      } catch {
        next = null
      }
      if (
        hop >= DOWNLOAD_MAX_REDIRECTS ||
        next === null ||
        next.protocol !== 'https:' ||
        next.username !== '' ||
        next.password !== '' ||
        !downloadHost(next.hostname)
      ) {
        throw new PipedriveRedirect(
          `Pipedrive перенаправил скачивание не на разрешённый адрес (${res.status}): ${what}`,
          next === null || next.hostname === '' ? null : next.hostname,
        )
      }
      url = next
      res = await send(url, what, true)
    }
    return res
  }

  /** Ответ `GET <path>` с кодом 2xx, с повторами на `429`; `file` — скачивание. */
  async function respond(
    path: string,
    query: Query | undefined,
    kind: RequestKind,
    file = false,
  ): Promise<Response> {
    if (!SAFE_PATH.test(path)) throw new PipedriveError(`Недопустимый путь запроса к Pipedrive`)
    const url = new URL((VERSIONED_PATH.test(path) ? base.origin : base.href) + path)
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value))
    const what = `GET ${path}`
    const weight = (options.weight ?? requestWeight)(path, kind)

    for (let attempt = 1; ; attempt++) {
      charge(weight, what)
      const sent = await send(url, what, file)
      const res = file ? await follow(sent, url, what) : sent
      remember(res.headers)
      if (res.status === 429) {
        gate.rateLimited = true
        await res.body?.cancel()
        const wait = retryWaitMs(res.headers, attempt)
        if (wait > PIPEDRIVE_MAX_RETRY_WAIT_MS) {
          throw new PipedriveDailyLimit(
            `Pipedrive ответил 429 на ${what}: исчерпан дневной лимит запросов, повторите после его сброса`,
          )
        }
        if (attempt >= PIPEDRIVE_MAX_ATTEMPTS) {
          throw new PipedriveRateLimited(
            `Pipedrive ответил 429 на ${what} ${attempt} раз подряд: лимит запросов, повторите позже`,
          )
        }
        await sleep(wait)
        continue
      }
      if (res.status === 403 && gate.rateLimited) {
        await res.body?.cancel()
        blocked = true
        throw blockedError()
      }
      if (!res.ok) {
        await res.body?.cancel()
        const Failure = res.status >= 500 ? PipedriveBrokenAnswer : PipedriveError
        throw new Failure(`Pipedrive ответил ${res.status} на ${what}${statusHint(res.status)}`)
      }
      gate.rateLimited = false
      return res
    }
  }

  /** Тело ответа `GET <path>` с повторами на `429` и, если задано `retryFailures`, после сбоя. */
  async function request(
    path: string,
    query: Query | undefined,
    kind: RequestKind,
  ): Promise<Record<string, unknown>> {
    for (let failures = 0; ; failures++) {
      try {
        return await requestOnce(path, query, kind)
      } catch (error) {
        const passing =
          error instanceof PipedriveBrokenAnswer ||
          error instanceof PipedriveUnavailable ||
          error instanceof PipedriveTimeout
        if (!passing || failures >= (options.retryFailures ?? 0)) throw error
        await sleep(PIPEDRIVE_FAILURE_WAIT_MS * 2 ** failures)
      }
    }
  }

  async function requestOnce(
    path: string,
    query: Query | undefined,
    kind: RequestKind,
  ): Promise<Record<string, unknown>> {
    const res = await respond(path, query, kind)
    const what = `GET ${path}`
    let body: unknown
    try {
      // Символ с кодом 0 база не хранит, и запись с ним не попала бы в CRM: он убирается здесь,
      // одним местом для загрузки, опроса, сверки, истории, файлов и фильтров (тикет crm-build/43).
      body = parseJsonWithoutNul(await res.text())
    } catch {
      throw new PipedriveBrokenAnswer(`Pipedrive прислал не JSON: ${what}`)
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

  /** Страница списка: записи и `start` следующей (null — страниц больше нет). */
  function page(
    path: string,
    body: Record<string, unknown>,
    start: number,
  ): { items: unknown[]; nextStart: number | null } {
    if (body.data === null || body.data === undefined) return { items: [], nextStart: null }
    if (!Array.isArray(body.data)) {
      throw new PipedriveError(`Pipedrive прислал не список: GET ${path}`)
    }
    const items = body.data
    const pagination = (body.additional_data as { pagination?: Record<string, unknown> } | null)
      ?.pagination
    if (pagination?.more_items_in_collection !== true || items.length === 0) {
      return { items, nextStart: null }
    }
    const next = pagination.next_start
    return {
      items,
      nextStart: typeof next === 'number' && next > start ? next : start + items.length,
    }
  }

  /**
   * Весь список v1 по страницам. Запись, которую удалили на уже прочитанной странице, сдвигает
   * остальные, и следующая страница пропустила бы живую (тикет crm-pipedrive-sync/49). Поэтому
   * страница начинается с последней прочитанной записи: её там нет — список сдвинулся, и чтение
   * отступает на страницу назад. Повторы не отдаются. Список в одну страницу — один запрос.
   * Записей меньше, чем мест до `next_start` (часть Pipedrive не показал), — отступ больше на
   * столько же: последняя прочитанная могла стоять раньше. Скрытых больше десятой части — без
   * проверки: отступы удвоили бы число запросов.
   */
  async function* allPages(path: string, query?: Query): AsyncGenerator<unknown[]> {
    const seen = new Set<string | number>()
    let start = 0
    /** На сколько отступить, если страница началась не с прочитанной записи; 0 — не проверять. */
    let back = 0
    for (let n = 0; n < maxPages; n++) {
      const body = await request(path, { ...query, start, limit: PAGE_LIMIT }, 'list')
      const { items, nextStart } = page(path, body, start)
      const first = recordKey(items[0])
      if (back > 0 && start > 0 && (first === null || !seen.has(first))) {
        start = Math.max(0, start - back)
        continue
      }
      const fresh = items.filter((item) => {
        const key = recordKey(item)
        return key === null || !seen.has(key)
      })
      for (const item of fresh) {
        const key = recordKey(item)
        if (key !== null) seen.add(key)
      }
      yield fresh
      if (nextStart === null) return
      const hidden = Math.max(0, nextStart - start - items.length)
      // Страница без новых записей — дальше без перекрытия: иначе чтение могло бы ходить по кругу.
      const overlaps =
        fresh.length > 0 && recordKey(items.at(-1)) !== null && hidden * 10 <= items.length
      back = overlaps ? items.length - 1 : 0
      start = back > 0 ? nextStart - 1 - hidden : nextStart
    }
    throw new PipedriveError(`Слишком много страниц: GET ${path}`)
  }

  return {
    async get(path, query) {
      return (await request(path, query, 'one')).data
    },

    async getAll(path, query) {
      const items: unknown[] = []
      for await (const chunk of allPages(path, query)) items.push(...chunk)
      return items
    },

    getAllPages: allPages,

    async getPage(path, query) {
      const start = typeof query?.start === 'number' ? query.start : 0
      return page(path, await request(path, query, 'list'), start)
    },

    async download(path) {
      const res = await respond(path, undefined, 'one', true)
      const body = res.body
      return {
        length: headerNumber(res.headers, 'content-length'),
        body: readBody(body, timeoutMs, `GET ${path}`),
        cancel: async () => {
          await body?.cancel().catch(() => undefined)
        },
      }
    },

    async *getAllCursor(path, query) {
      let cursor: string | null = null
      for (;;) {
        const pageQuery: Query = { ...query, limit: PAGE_LIMIT }
        if (cursor !== null) pageQuery.cursor = cursor
        const body = await request(path, pageQuery, 'list')
        if (body.data === null || body.data === undefined) return
        if (!Array.isArray(body.data)) {
          throw new PipedriveError(`Pipedrive прислал не список: GET ${path}`)
        }
        yield body.data
        const next = (body.additional_data as { next_cursor?: unknown } | null | undefined)
          ?.next_cursor
        if (typeof next !== 'string' || next === '') return
        // Тот же курсор ещё раз — бесконечный обход; число страниц не ограничено, а это — да.
        if (next === cursor) throw new PipedriveError(`Pipedrive вернул тот же курсор: GET ${path}`)
        cursor = next
      }
    },

    budget() {
      return { spent, spentToday, maxTokens, ...seen }
    },
  }
}

/** Номер записи списка; без номера — null. */
export function recordKey(item: unknown): string | number | null {
  const id = (item as { id?: unknown } | null | undefined)?.id
  return typeof id === 'number' || typeof id === 'string' ? id : null
}

/** Адрес API для путей без версии: только https, без логина, запроса и фрагмента. */
function parseBaseUrl(raw: string): { origin: string; href: string } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new PipedriveError('Адрес API Pipedrive (baseUrl) не разобран')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new PipedriveError(
      'Адрес API Pipedrive (baseUrl) — только https, без логина, запроса и фрагмента',
    )
  }
  return { origin: url.origin, href: url.origin + url.pathname.replace(/\/+$/, '') }
}

/**
 * Тело скачивания по кускам: кусок не пришёл за `timeoutMs` — PipedriveTimeout, ответ оборвался
 * — PipedriveError (текст ошибки fetch не выводится). Чтение, брошенное раньше конца, закрывает
 * ответ.
 */
async function* readBody(
  body: ReadableStream<Uint8Array> | null,
  timeoutMs: number,
  what: string,
): AsyncGenerator<Uint8Array, void, undefined> {
  if (body === null) return
  const reader = body.getReader()
  let finished = false
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new PipedriveTimeout(`Pipedrive не прислал данных за ${timeoutMs / 1000} с: ${what}`),
            ),
          timeoutMs,
        )
      })
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await Promise.race([reader.read(), late])
      } catch (error) {
        if (error instanceof PipedriveTimeout) throw error
        throw new PipedriveError(`Ответ Pipedrive оборвался: ${what}`)
      } finally {
        clearTimeout(timer)
      }
      if (chunk.done) {
        finished = true
        return
      }
      yield chunk.value
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined)
  }
}

function blockedError(): PipedriveBlocked {
  return new PipedriveBlocked(
    'Pipedrive заблокировал запросы (403 после 429): остановка до следующего запуска',
  )
}

/** Сутки UTC, к которым относится момент `ms`: «2026-12-12». */
function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** Неотрицательное число из заголовка; нет заголовка или не число — `null`. */
function headerNumber(headers: Headers, name: string): number | null {
  const raw = headers.get(name)
  if (raw === null || raw.trim() === '') return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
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
