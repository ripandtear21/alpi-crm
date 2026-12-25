import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type FetchNbuRatesOptions,
  fetchLatestRate,
  fetchNbuRates,
  NBU_EXCHANGE_URL,
  NBU_TIMEOUT_MS,
  NbuUnreachableError,
  RATE_CURRENCIES,
} from './nbu.ts'

// Разбор ответа НБУ (тикет crm-rates/01). Сеть не ходит: fetch подменён, ответы — записанные
// образцы формата НБУ с выдуманными числами (fixtures/).

const sample = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const EUR_SAMPLE = sample('nbu-eur-2026-11-27.json')
const USD_SAMPLE = sample('nbu-usd-2026-11-27.json')

const json = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'application/json; charset=utf-8' } })

/** Подставной fetch: ответ по валюте из адреса; запоминает адреса запросов. */
function fakeFetch(answer: (valcode: string) => Response | Promise<Response>) {
  const urls: string[] = []
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    urls.push(url.href)
    return answer(url.searchParams.get('valcode') ?? '')
  }) as typeof globalThis.fetch
  return { fetch, urls }
}

/** Курсы EUR и USD на дату. */
const ratesOf = (date: string, options: FetchNbuRatesOptions) =>
  fetchNbuRates(date, options, RATE_CURRENCIES)

describe('fetchNbuRates', () => {
  it('образец ответа НБУ даёт курс и дату по каждой валюте; адрес — постоянный, дата — ГГГГММДД', async () => {
    const { fetch, urls } = fakeFetch((valcode) =>
      json(valcode === 'EUR' ? EUR_SAMPLE : USD_SAMPLE),
    )

    const rates = await ratesOf('2026-11-27', { fetch })

    expect(rates).toEqual([
      { currency: 'EUR', rateDate: '2026-11-27', rate: 47.1234 },
      { currency: 'USD', rateDate: '2026-11-27', rate: 41.5678 },
    ])
    expect(urls.sort()).toEqual([
      `${NBU_EXCHANGE_URL}?valcode=EUR&date=20261127&json`,
      `${NBU_EXCHANGE_URL}?valcode=USD&date=20261127&json`,
    ])
  })

  it('пустой массив — курса нет: валюты нет в результате, это не ошибка', async () => {
    const { fetch } = fakeFetch((valcode) => json(valcode === 'EUR' ? EUR_SAMPLE : '[]'))
    expect(await ratesOf('2026-11-27', { fetch })).toEqual([
      { currency: 'EUR', rateDate: '2026-11-27', rate: 47.1234 },
    ])

    const empty = fakeFetch(() => json('[]'))
    expect(await ratesOf('2026-11-28', { fetch: empty.fetch })).toEqual([])
  })

  it('ошибка HTTP — исключение с кодом ответа, без тела ответа', async () => {
    const { fetch } = fakeFetch(() => json('{"secret-body":"вигадане"}', 503))
    const error = await ratesOf('2026-11-27', { fetch }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(String((error as Error).message)).toMatch(/503/)
    expect(String((error as Error).message)).not.toMatch(/secret-body/)
  })

  /** fetch, который не отвечает, пока его не оборвут; `aborted` — оборван ли. */
  function silentFetch() {
    const state = { aborted: false }
    const fetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          state.aborted = true
          reject(init.signal?.reason)
        })
      })) as typeof globalThis.fetch
    return { fetch, state }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('таймаут — исключение: запрос, который не отвечает, обрывается', async () => {
    const { fetch, state } = silentFetch()
    await expect(ratesOf('2026-11-27', { fetch, timeoutMs: 50 })).rejects.toThrow(/НБУ не ответил/)
    expect(state.aborted).toBe(true)
  })

  it('таймаут по умолчанию — 10 с: в 9,999 с запрос ещё ждёт, в 10 с обрывается', async () => {
    expect(NBU_TIMEOUT_MS).toBe(10_000)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { fetch, state } = silentFetch()
    const result = ratesOf('2026-11-27', { fetch }).catch((e: unknown) => e)

    await vi.advanceTimersByTimeAsync(9_999)
    expect(state.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(state.aborted).toBe(true)
    expect(String(await result)).toMatch(/НБУ не ответил за 10 с: курс EUR на 2026-11-27/)
  })

  it('непонятный ответ — исключение: не JSON, чужая валюта, курс не больше нуля, дата не ДД.ММ.РРРР', async () => {
    const answers = [
      'не json',
      '{"rate": 47.1}',
      '[{"rate":47.1,"cc":"USD","exchangedate":"27.11.2026"}]',
      '[{"rate":0,"cc":"EUR","exchangedate":"27.11.2026"}]',
      '[{"rate":"47.1","cc":"EUR","exchangedate":"27.11.2026"}]',
      '[{"rate":47.1,"cc":"EUR","exchangedate":"2026-11-27"}]',
    ]
    for (const body of answers) {
      const { fetch } = fakeFetch((valcode) => json(valcode === 'EUR' ? body : USD_SAMPLE))
      await expect(ratesOf('2026-11-27', { fetch }), body).rejects.toThrow(/НБУ/)
    }
  })
})

describe('fetchLatestRate (тикет crm-build/40)', () => {
  /** НБУ с курсом PLN на `days` (ГГГГ-ММ-ДД); на остальные — пустой массив. */
  function plnOn(days: string[], broken: string[] = []) {
    const asked: string[] = []
    const fetch = (async (input: string | URL | Request) => {
      const raw = new URL(String(input)).searchParams.get('date') ?? ''
      const day = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`
      asked.push(day)
      if (broken.includes(day)) return json('', 502)
      if (!days.includes(day)) return json('[]')
      const exchangedate = `${raw.slice(6)}.${raw.slice(4, 6)}.${raw.slice(0, 4)}`
      return json(JSON.stringify([{ rate: 11 + days.indexOf(day), cc: 'PLN', exchangedate }]))
    }) as typeof globalThis.fetch
    return { fetch, asked }
  }

  it('курс на сегодня — один запрос', async () => {
    const { fetch, asked } = plnOn(['2026-12-02', '2026-12-01'])
    expect(await fetchLatestRate('PLN', '2026-12-02', { fetch })).toEqual({
      currency: 'PLN',
      rateDate: '2026-12-02',
      rate: 11,
    })
    expect(asked).toEqual(['2026-12-02'])
  })

  it('сегодня выходной — ближайший прежний день, а не любой', async () => {
    const { fetch } = plnOn(['2026-11-25', '2026-11-27'])
    expect(await fetchLatestRate('PLN', '2026-11-29', { fetch })).toEqual({
      currency: 'PLN',
      rateDate: '2026-11-27',
      rate: 12,
    })
  })

  it('пусто на все дни — null; ошибка хотя бы на один — исключение, а не «курса нет»', async () => {
    const none = plnOn([])
    expect(await fetchLatestRate('PLN', '2026-12-02', { fetch: none.fetch })).toBeNull()
    expect(none.asked).toHaveLength(11)
    const { fetch } = plnOn([], ['2026-11-28'])
    await expect(fetchLatestRate('PLN', '2026-12-02', { fetch })).rejects.toThrow(/502/)
  })

  it('курс уже есть — спрашивают только дни позже него', async () => {
    const { fetch, asked } = plnOn(['2026-11-30'])
    expect(await fetchLatestRate('PLN', '2026-12-02', { fetch }, '2026-11-30')).toBeNull()
    expect(asked).toEqual(['2026-12-02', '2026-12-01'])
  })

  it('отказ и «не ответил» различаются: после второго следующую валюту не спрашивают', async () => {
    const caught = (fetch: typeof globalThis.fetch) =>
      fetchLatestRate('PLN', '2026-12-02', { fetch }).catch((error: unknown) => error)
    expect(await caught(plnOn([], ['2026-12-02']).fetch)).not.toBeInstanceOf(NbuUnreachableError)
    const noNetwork = () => Promise.reject(new TypeError('fetch failed'))
    expect(await caught(noNetwork)).toBeInstanceOf(NbuUnreachableError)
  })
})
