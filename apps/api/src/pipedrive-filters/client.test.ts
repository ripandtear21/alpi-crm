import { describe, expect, it } from 'vitest'
import {
  createPipedriveClient,
  PIPEDRIVE_API_URL,
  PIPEDRIVE_MAX_ATTEMPTS,
  PIPEDRIVE_MIN_INTERVAL_MS,
  PipedriveError,
} from './client.ts'

// Клиент API Pipedrive для выгрузки фильтров (тикет crm-filters/20). Сеть не ходит: fetch
// подменён, ответы Pipedrive выдуманы. Токен — выдуманная строка.

const TOKEN = 'vygadanyi-token-0123456789abcdef'

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

interface Call {
  url: string
  method: string | undefined
  headers: Headers
  redirect: RequestInit['redirect']
}

/** Подставной fetch: ответы по очереди или по адресу; запоминает каждый запрос. */
function fakeFetch(answer: (url: URL, n: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({
      url: url.href,
      method: init?.method,
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    })
    return answer(url, calls.length)
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

/** Поддельные часы и пауза: пауза двигает часы и запоминает, сколько ждали. */
function fakeClock() {
  let now = 1_000_000
  const waits: number[] = []
  return {
    now: () => now,
    sleep: async (ms: number) => {
      waits.push(ms)
      now += ms
    },
    waits,
  }
}

describe('createPipedriveClient', () => {
  it('только GET на постоянный адрес, токен — в заголовке x-api-token, не в адресе; редиректы запрещены', async () => {
    const { fetch, calls } = fakeFetch(() => json({ success: true, data: [{ id: 1 }] }))
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })

    expect(await client.get('/filters', { type: 'deals' })).toEqual([{ id: 1 }])
    await client.get('/filters/helpers')

    expect(calls.map((c) => c.url)).toEqual([
      `${PIPEDRIVE_API_URL}/filters?type=deals`,
      `${PIPEDRIVE_API_URL}/filters/helpers`,
    ])
    for (const call of calls) {
      expect(call.method).toBe('GET')
      expect(call.headers.get('x-api-token')).toBe(TOKEN)
      expect(call.url).not.toContain(TOKEN)
      // Pipedrive не перенаправляет API; переход на чужой адрес унёс бы заголовок с токеном.
      expect(call.redirect).toBe('error')
    }
  })

  it('путь — только из букв, цифр и «/»: чужой хост, «..», запрос в пути не принимаются', async () => {
    const { fetch, calls } = fakeFetch(() => json({ success: true, data: [] }))
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })

    for (const path of [
      '//evil.example/filters',
      '/../v2/filters',
      '/filters?type=deals',
      'filters',
      '@evil.example/x',
      '/filters/1#x',
    ]) {
      await expect(client.get(path)).rejects.toBeInstanceOf(PipedriveError)
    }
    expect(calls).toEqual([])
  })

  it('429 — пауза по x-ratelimit-reset и повтор; без заголовков — нарастающая пауза', async () => {
    const clock = fakeClock()
    const { fetch, calls } = fakeFetch((_url, n) => {
      if (n === 1) return json({ success: false }, 429, { 'x-ratelimit-reset': '2' })
      if (n === 2) return json({ success: false }, 429)
      return json({ success: true, data: { ok: 1 } })
    })
    const client = createPipedriveClient({ token: TOKEN, fetch, ...clock })

    expect(await client.get('/filters/helpers')).toEqual({ ok: 1 })
    expect(calls).toHaveLength(3)
    expect(calls.every((c) => c.method === 'GET')).toBe(true)
    // Первая пауза — 2 с из заголовка, вторая — по номеру попытки.
    expect(clock.waits.filter((ms) => ms >= 1000)).toEqual([2000, 4000])
  })

  it('429 с retry-after — пауза по нему', async () => {
    const clock = fakeClock()
    const { fetch } = fakeFetch((_url, n) =>
      n === 1
        ? json({}, 429, { 'retry-after': '5', 'x-ratelimit-reset': '1' })
        : json({ success: true, data: [] }),
    )
    const client = createPipedriveClient({ token: TOKEN, fetch, ...clock })
    await client.get('/users')
    expect(clock.waits.filter((ms) => ms >= 1000)).toEqual([5000])
  })

  it('429 без конца — ошибка после последней попытки; дневной лимит (ждать часы) — ошибка сразу', async () => {
    const endless = fakeFetch(() => json({}, 429, { 'x-ratelimit-reset': '1' }))
    const client = createPipedriveClient({ token: TOKEN, fetch: endless.fetch, ...fakeClock() })
    await expect(client.get('/users')).rejects.toThrow(/429/)
    expect(endless.calls).toHaveLength(PIPEDRIVE_MAX_ATTEMPTS)

    const daily = fakeFetch(() => json({}, 429, { 'retry-after': '7200' }))
    const dailyClient = createPipedriveClient({ token: TOKEN, fetch: daily.fetch, ...fakeClock() })
    await expect(dailyClient.get('/users')).rejects.toThrow(/лимит/)
    expect(daily.calls).toHaveLength(1)
  })

  it('между запросами — пауза не меньше минимального промежутка', async () => {
    const clock = fakeClock()
    const { fetch } = fakeFetch(() => json({ success: true, data: [] }))
    const client = createPipedriveClient({ token: TOKEN, fetch, ...clock })
    await client.get('/users')
    await client.get('/pipelines')
    await client.get('/stages')
    expect(clock.waits).toEqual([PIPEDRIVE_MIN_INTERVAL_MS, PIPEDRIVE_MIN_INTERVAL_MS])
  })

  it('401 — ошибка с кодом и подсказкой, без тела ответа и без токена', async () => {
    // Худший случай: Pipedrive повторил токен в теле ответа.
    const { fetch } = fakeFetch(() =>
      json({ success: false, error: `unauthorized ${TOKEN}`, errorCode: 401 }, 401),
    )
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    const error = await client.get('/filters', { type: 'deals' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PipedriveError)
    const message = (error as Error).message
    expect(message).toMatch(/401/)
    expect(message).toMatch(/PIPEDRIVE_API_TOKEN/)
    expect(message).not.toContain(TOKEN)
    expect(message).not.toMatch(/unauthorized/)
  })

  it('success: false, не JSON и сбой сети — ошибка без токена', async () => {
    const cases: Array<() => Response> = [
      () => json({ success: false, error: TOKEN }),
      () => new Response(`<html>${TOKEN}</html>`, { status: 200 }),
      () => {
        throw new TypeError(`fetch failed ${TOKEN}`)
      },
    ]
    for (const answer of cases) {
      const { fetch } = fakeFetch(answer)
      const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
      const error = await client.get('/users').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(PipedriveError)
      expect((error as Error).message).not.toContain(TOKEN)
    }
  })

  it('getAll идёт по страницам start/limit до more_items_in_collection = false', async () => {
    const { fetch, calls } = fakeFetch((url) => {
      const start = Number(url.searchParams.get('start'))
      return start === 0
        ? json({
            success: true,
            data: [{ id: 1 }, { id: 2 }],
            additional_data: { pagination: { more_items_in_collection: true, next_start: 2 } },
          })
        : json({
            success: true,
            data: [{ id: 3 }],
            additional_data: { pagination: { more_items_in_collection: false } },
          })
    })
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })

    expect(await client.getAll('/dealFields')).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
    expect(calls.map((c) => c.url)).toEqual([
      `${PIPEDRIVE_API_URL}/dealFields?start=0&limit=500`,
      `${PIPEDRIVE_API_URL}/dealFields?start=2&limit=500`,
    ])
  })

  it('getAll: data = null — пустой список; не массив — ошибка', async () => {
    const empty = fakeFetch(() => json({ success: true, data: null }))
    expect(
      await createPipedriveClient({ token: TOKEN, fetch: empty.fetch, ...fakeClock() }).getAll(
        '/products',
      ),
    ).toEqual([])

    const odd = fakeFetch(() => json({ success: true, data: { id: 1 } }))
    await expect(
      createPipedriveClient({ token: TOKEN, fetch: odd.fetch, ...fakeClock() }).getAll('/products'),
    ).rejects.toBeInstanceOf(PipedriveError)
  })

  it('пустой токен не принимается', () => {
    expect(() => createPipedriveClient({ token: '  ' })).toThrow(PipedriveError)
  })
})
