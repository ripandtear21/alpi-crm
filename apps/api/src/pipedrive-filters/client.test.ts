import { inspect } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import {
  createPipedriveClient,
  createRateGate,
  DOWNLOAD_MAX_REDIRECTS,
  PIPEDRIVE_API_URL,
  PIPEDRIVE_MAX_ATTEMPTS,
  PIPEDRIVE_MIN_INTERVAL_MS,
  PIPEDRIVE_ORIGIN,
  PipedriveBlocked,
  PipedriveBudgetExceeded,
  PipedriveDailyLimit,
  PipedriveError,
  PipedriveRedirect,
  PipedriveTimeout,
  PipedriveUnavailable,
  requestWeight,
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

  it('символ с кодом 0 убирается из текста и ключей ответа, остальное — как пришло', async () => {
    const data = [{ id: 1, name: 'Оле\u0000на', 'k\u0000': [{ note: '\u0000' }], text: '\\u0000' }]
    const { fetch } = fakeFetch(() => json({ success: true, data }))
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    expect(await client.get('/persons')).toEqual([
      { id: 1, name: 'Олена', k: [{ note: '' }], text: '\\u0000' },
    ])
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
    const endlessError = await client.get('/users').catch((e: unknown) => e)
    expect((endlessError as Error).message).toMatch(/429/)
    // Лимит в секунду — не дневной: вызывающий может продолжить позже.
    expect(endlessError).not.toBeInstanceOf(PipedriveDailyLimit)
    expect(endless.calls).toHaveLength(PIPEDRIVE_MAX_ATTEMPTS)

    const daily = fakeFetch(() => json({}, 429, { 'retry-after': '7200' }))
    const dailyClient = createPipedriveClient({ token: TOKEN, fetch: daily.fetch, ...fakeClock() })
    const dailyError = await dailyClient.get('/users').catch((e: unknown) => e)
    // Отдельный класс: пробный прогон и синхронизация останавливаются по нему, не по тексту.
    expect(dailyError).toBeInstanceOf(PipedriveDailyLimit)
    expect(dailyError).toBeInstanceOf(PipedriveError)
    expect((dailyError as Error).message).toMatch(/дневной лимит/)
    expect(daily.calls).toHaveLength(1)
  })

  it('retryFailures: 5xx, сеть и не JSON повторяются с растущей паузой и входят в расход; без него — ошибка сразу', async () => {
    const failures: Array<() => Response> = [
      () => json({}, 503),
      () => new Response('<html>', { status: 200 }),
      () => {
        throw new TypeError('fetch failed')
      },
    ]
    const answer = (_url: URL, n: number) =>
      failures[n - 1]?.() ?? json({ success: true, data: [{ id: 1 }] })

    const clock = fakeClock()
    const patient = fakeFetch(answer)
    const client = createPipedriveClient({
      token: TOKEN,
      fetch: patient.fetch,
      ...clock,
      retryFailures: 3,
    })
    expect(await client.getAll('/notes')).toEqual([{ id: 1 }])
    expect(patient.calls).toHaveLength(4)
    expect(clock.waits.filter((ms) => ms >= 1000)).toEqual([2000, 4000, 8000])
    expect(client.budget().spent).toBe(80)

    // Загрузка, опрос и история работают без retryFailures: один запрос, прежняя ошибка.
    for (const fail of failures) {
      const once = fakeFetch(fail)
      const plain = createPipedriveClient({ token: TOKEN, fetch: once.fetch, ...fakeClock() })
      const error = await plain.getAll('/notes').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(PipedriveError)
      expect((error as Error).name).toMatch(/^Pipedrive(Error|Unavailable)$/)
      expect(once.calls).toHaveLength(1)
    }
  })

  it('retryFailures: 4xx и success: false не повторяются; повторы кончились — последняя ошибка', async () => {
    for (const [answer, calls] of [
      [() => json({}, 404), 1],
      [() => json({ success: false }), 1],
      [() => json({}, 500), 3],
    ] as Array<[() => Response, number]>) {
      const fake = fakeFetch(answer)
      const client = createPipedriveClient({
        token: TOKEN,
        fetch: fake.fetch,
        ...fakeClock(),
        retryFailures: 2,
      })
      await expect(client.get('/users')).rejects.toBeInstanceOf(PipedriveError)
      expect(fake.calls).toHaveLength(calls)
    }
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

  it('success: false, не JSON и сбой сети — ошибка без токена; только сбой сети — PipedriveUnavailable', async () => {
    const cases: Array<[() => Response, boolean]> = [
      [() => json({ success: false, error: TOKEN }), false],
      [() => new Response(`<html>${TOKEN}</html>`, { status: 200 }), false],
      [
        () => {
          throw new TypeError(`fetch failed ${TOKEN}`)
        },
        true,
      ],
    ]
    for (const [answer, unavailable] of cases) {
      const { fetch } = fakeFetch(answer)
      const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
      const error = await client.get('/users').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(PipedriveError)
      expect(error instanceof PipedriveUnavailable).toBe(unavailable)
      expect((error as Error).message).not.toContain(TOKEN)
    }
  })

  it('Pipedrive молчит дольше timeoutMs — PipedriveTimeout, не PipedriveUnavailable', async () => {
    const fetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })) as typeof globalThis.fetch
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock(), timeoutMs: 10 })
    const error = await client.get('/users').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PipedriveTimeout)
    expect(error).not.toBeInstanceOf(PipedriveUnavailable)
  })

  /**
   * Список v1 `ids`, страницы по `size`; `change` правит его перед ответом на запрос № n. Возвращает
   * прочитанные номера и `start` каждого запроса.
   */
  async function readChanging(
    ids: number[],
    size: number,
    change: (ids: number[], n: number) => void = () => {},
  ) {
    const { fetch, calls } = fakeFetch((url, n) => {
      change(ids, n)
      const start = Number(url.searchParams.get('start'))
      const next = start + size
      return json({
        success: true,
        data: ids.slice(start, next).map((id) => ({ id })),
        additional_data: {
          pagination: { more_items_in_collection: next < ids.length, next_start: next },
        },
      })
    })
    const client = createPipedriveClient({ token: TOKEN, fetch, maxPages: 50, ...fakeClock() })
    const items = (await client.getAll('/v1/notes')) as { id: number }[]
    const starts = calls.map((c) => Number(new URL(c.url).searchParams.get('start')))
    return { read: items.map((item) => item.id), starts, urls: calls.map((c) => c.url) }
  }
  /** Убрать из списка записи `gone` перед ответом на запрос № `at`. */
  const removing = (at: number, gone: number[]) => (ids: number[], n: number) => {
    if (n !== at) return
    for (const id of gone) ids.splice(ids.indexOf(id), 1)
  }

  it('getAll идёт по страницам start/limit до more_items_in_collection = false, каждая — с последней записи прошлой', async () => {
    const { read, urls } = await readChanging([1, 2, 3, 4], 2)
    expect(read).toEqual([1, 2, 3, 4])
    expect(urls).toEqual([
      `${PIPEDRIVE_ORIGIN}/v1/notes?start=0&limit=500`,
      `${PIPEDRIVE_ORIGIN}/v1/notes?start=1&limit=500`,
      `${PIPEDRIVE_ORIGIN}/v1/notes?start=2&limit=500`,
    ])
  })

  it('список в одну страницу — один запрос', async () => {
    expect(await readChanging([1, 2, 3], 3)).toMatchObject({ read: [1, 2, 3], starts: [0] })
    expect(await readChanging([], 3)).toMatchObject({ read: [], starts: [0] })
  })

  it.each([
    ['первую запись', [1]],
    ['последнюю прочитанную', [4]],
    ['три прочитанных', [1, 2, 3]],
    ['всю прочитанную страницу', [1, 2, 3, 4]],
    ['прочитанную и ещё не прочитанную', [2, 6]],
  ])('во время чтения удалили %s: остальные прочитаны все, по одному разу', async (_, gone) => {
    const all = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    const { read } = await readChanging([...all], 4, removing(2, gone))
    const left = all.filter((id) => !gone.includes(id) || id <= 4)
    expect(read).toEqual(left)
  })

  it('удалили столько, что список кончился раньше следующей страницы: хвост дочитан', async () => {
    // Осталось [3, 4, 5]: с третьего места, где ждали четвёртую запись, ответ пуст.
    const { read, starts } = await readChanging([1, 2, 3, 4, 5], 4, removing(2, [1, 2]))
    expect(read).toEqual([1, 2, 3, 4, 5])
    expect(starts).toEqual([0, 3, 0])
  })

  it('удаляют при каждом запросе: чтение кончается, живые записи прочитаны все', async () => {
    const all = Array.from({ length: 40 }, (_, i) => i + 1)
    const gone: number[] = []
    const { read } = await readChanging([...all], 5, (ids, n) => {
      if (n > 1 && ids.length > 20) gone.push(...ids.splice(0, 1))
    })
    expect(gone.length).toBeGreaterThan(5)
    expect(all.filter((id) => !gone.includes(id) && !read.includes(id))).toEqual([])
    expect(new Set(read).size).toBe(read.length)
  })

  it('записи добавили в начало списка: прочитаны и они, повторов нет', async () => {
    const { read } = await readChanging([1, 2, 3, 4, 5, 6, 7], 3, (ids, n) => {
      if (n === 2) ids.unshift(101, 102, 103)
    })
    expect(read).toEqual([1, 2, 3, 101, 102, 103, 4, 5, 6, 7])
  })

  it('Pipedrive двигает начало на одну запись при двух на странице: чтение не ходит по кругу', async () => {
    const { fetch } = fakeFetch((url) => {
      const start = Number(url.searchParams.get('start'))
      return json({
        success: true,
        data: [{ id: start + 1 }, { id: start + 2 }],
        additional_data: {
          pagination: { more_items_in_collection: start < 3, next_start: start + 1 },
        },
      })
    })
    const client = createPipedriveClient({ token: TOKEN, fetch, maxPages: 20, ...fakeClock() })
    const read = (await client.getAll('/v1/notes')) as { id: number }[]
    expect(read.map((item) => item.id)).toEqual([1, 2, 3, 4, 5])
  })

  it('длинный список: лишних запросов меньше процента', async () => {
    const ids = Array.from({ length: 100_000 }, (_, i) => i + 1)
    const { fetch, calls } = fakeFetch((url) => {
      const start = Number(url.searchParams.get('start'))
      return json({
        success: true,
        data: ids.slice(start, start + 500).map((id) => ({ id })),
        additional_data: { pagination: { more_items_in_collection: start + 500 < ids.length } },
      })
    })
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    expect(await client.getAll('/v1/notes')).toHaveLength(ids.length)
    expect(calls).toHaveLength(201)
  })

  it.each([
    ['каждую двадцатую', 20, 11],
    ['каждую вторую', 2, 10],
  ])('Pipedrive прячет %s запись: видимые все, запросов не вдвое', async (_, every, count) => {
    const all = Array.from({ length: 1000 }, (_, i) => i + 1)
    const visible = (id: number) => id % every !== 0
    const { fetch, calls } = fakeFetch((url) => {
      const start = Number(url.searchParams.get('start'))
      const next = start + 100
      const shown = all.slice(start, next).filter(visible)
      return json({
        success: true,
        data: shown.map((id) => ({ id })),
        additional_data: {
          pagination: { more_items_in_collection: next < all.length, next_start: next },
        },
      })
    })
    const client = createPipedriveClient({ token: TOKEN, fetch, maxPages: 50, ...fakeClock() })
    const read = (await client.getAll('/v1/notes')) as { id: number }[]
    expect(read.map((item) => item.id)).toEqual(all.filter(visible))
    expect(calls).toHaveLength(count)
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

  it('getAll: предел страниц — 1000 по умолчанию, maxPages меняет его; Infinity — без предела', async () => {
    // Каждая страница — одна запись, и записи не кончаются до страницы `last`.
    const pages = (last: number) =>
      fakeFetch((url) => {
        const start = Number(url.searchParams.get('start'))
        return json({
          success: true,
          data: [{ id: start + 1 }],
          additional_data: {
            pagination: { more_items_in_collection: start + 1 < last, next_start: start + 1 },
          },
        })
      })
    const capped = pages(3)
    await expect(
      createPipedriveClient({
        token: TOKEN,
        fetch: capped.fetch,
        maxPages: 2,
        ...fakeClock(),
      }).getAll('/v1/notes'),
    ).rejects.toThrow('Слишком много страниц: GET /v1/notes')
    expect(capped.calls).toHaveLength(2)

    const byDefault = pages(1001)
    await expect(
      createPipedriveClient({ token: TOKEN, fetch: byDefault.fetch, ...fakeClock() }).getAll(
        '/v1/notes',
      ),
    ).rejects.toThrow('Слишком много страниц')
    expect(byDefault.calls).toHaveLength(1000)

    const unlimited = pages(1001)
    const all = await createPipedriveClient({
      token: TOKEN,
      fetch: unlimited.fetch,
      maxPages: Number.POSITIVE_INFINITY,
      ...fakeClock(),
    }).getAll('/v1/notes')
    expect(all).toHaveLength(1001)

    expect(() => createPipedriveClient({ token: TOKEN, maxPages: 0 })).toThrow(PipedriveError)
  })

  it('пустой токен не принимается', () => {
    expect(() => createPipedriveClient({ token: '  ' })).toThrow(PipedriveError)
  })
})

// Тикет crm-pipedrive-sync/01: API v2, страницы курсором, учёт бюджета токенов.

/** Страница списка v2: данные и курсор следующей страницы. */
const v2Page = (data: unknown[], nextCursor: string | null, headers: Record<string, string> = {}) =>
  json({ success: true, data, additional_data: { next_cursor: nextCursor } }, 200, headers)

/** Страница списка v1 без продолжения. */
const v1Page = (data: unknown[]) =>
  json({
    success: true,
    data,
    additional_data: { pagination: { more_items_in_collection: false } },
  })

describe('createPipedriveClient: API v2 и курсор', () => {
  it('getAllCursor проходит три страницы по next_cursor и останавливается на пустом курсоре', async () => {
    const { fetch, calls } = fakeFetch((url) => {
      const cursor = url.searchParams.get('cursor')
      if (cursor === null) return v2Page([{ id: 1 }, { id: 2 }], 'c2')
      if (cursor === 'c2') return v2Page([{ id: 3 }], 'c3')
      if (cursor === 'c3') return v2Page([{ id: 4 }], null)
      throw new Error(`неожиданный курсор ${cursor}`)
    })
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })

    const seen: unknown[][] = []
    for await (const page of client.getAllCursor('/api/v2/deals', { status: 'open' })) {
      seen.push(page)
      // Итератор ленивый: следующая страница запрашивается, только когда её просят.
      expect(calls).toHaveLength(seen.length)
    }

    expect(seen).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }], [{ id: 4 }]])
    expect(calls.map((c) => c.url)).toEqual([
      `${PIPEDRIVE_ORIGIN}/api/v2/deals?status=open&limit=500`,
      `${PIPEDRIVE_ORIGIN}/api/v2/deals?status=open&limit=500&cursor=c2`,
      `${PIPEDRIVE_ORIGIN}/api/v2/deals?status=open&limit=500&cursor=c3`,
    ])
    for (const call of calls) {
      expect(call.method).toBe('GET')
      expect(call.headers.get('x-api-token')).toBe(TOKEN)
      expect(call.url).not.toContain(TOKEN)
    }
  })

  it('getAllCursor: пустая строка курсора и data = null — конец; не список и повтор курсора — ошибка', async () => {
    const empty = fakeFetch(() => v2Page([{ id: 1 }], ''))
    const pagesOfEmpty: unknown[][] = []
    const emptyClient = createPipedriveClient({ token: TOKEN, fetch: empty.fetch, ...fakeClock() })
    for await (const page of emptyClient.getAllCursor('/api/v2/persons')) pagesOfEmpty.push(page)
    expect(pagesOfEmpty).toEqual([[{ id: 1 }]])

    const nullData = fakeFetch(() => json({ success: true, data: null }))
    const nullPages: unknown[][] = []
    const nullClient = createPipedriveClient({
      token: TOKEN,
      fetch: nullData.fetch,
      ...fakeClock(),
    })
    for await (const page of nullClient.getAllCursor('/api/v2/persons')) nullPages.push(page)
    expect(nullPages).toEqual([])

    const odd = fakeFetch(() => json({ success: true, data: { id: 1 } }))
    const oddClient = createPipedriveClient({ token: TOKEN, fetch: odd.fetch, ...fakeClock() })
    await expect(collect(oddClient.getAllCursor('/api/v2/persons'))).rejects.toBeInstanceOf(
      PipedriveError,
    )

    const loop = fakeFetch(() => v2Page([{ id: 1 }], 'same'))
    const loopClient = createPipedriveClient({ token: TOKEN, fetch: loop.fetch, ...fakeClock() })
    await expect(collect(loopClient.getAllCursor('/api/v2/persons'))).rejects.toThrow(/курсор/)
    expect(loop.calls).toHaveLength(2)
  })

  it('один экземпляр ходит и в v1, и в v2: путь с префиксом версии — от корня API', async () => {
    const { fetch, calls } = fakeFetch(() => v1Page([]))
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    await client.get('/users')
    await client.get('/api/v2/deals/7')
    await client.get('/v1/deals/7/changelog')
    await client.get('/api/v1/notes')
    expect(calls.map((c) => c.url)).toEqual([
      `${PIPEDRIVE_API_URL}/users`,
      `${PIPEDRIVE_ORIGIN}/api/v2/deals/7`,
      `${PIPEDRIVE_ORIGIN}/v1/deals/7/changelog`,
      `${PIPEDRIVE_ORIGIN}/api/v1/notes`,
    ])
  })

  it('baseUrl: свой адрес v1 принимается; без https, с логином, запросом или фрагментом — нет', async () => {
    const { fetch, calls } = fakeFetch(() => v1Page([]))
    const client = createPipedriveClient({
      token: TOKEN,
      fetch,
      baseUrl: 'https://acme.pipedrive.com/api/v1',
      ...fakeClock(),
    })
    await client.get('/users')
    await client.get('/api/v2/stages')
    expect(calls.map((c) => c.url)).toEqual([
      'https://acme.pipedrive.com/api/v1/users',
      'https://acme.pipedrive.com/api/v2/stages',
    ])

    for (const baseUrl of [
      'http://api.pipedrive.com/v1',
      'https://user:pass@api.pipedrive.com/v1',
      'https://api.pipedrive.com/v1?x=1',
      'https://api.pipedrive.com/v1#x',
      'не адрес',
    ]) {
      expect(() => createPipedriveClient({ token: TOKEN, baseUrl })).toThrow(PipedriveError)
    }
  })
})

describe('createPipedriveClient: бюджет токенов', () => {
  it('вес запроса: v2-список 10, v1-список 20, changelog 20, скачивание файла 20, остальное 10', () => {
    expect(requestWeight('/api/v2/deals', 'list')).toBe(10)
    expect(requestWeight('/filters', 'list')).toBe(20)
    expect(requestWeight('/v1/notes', 'list')).toBe(20)
    expect(requestWeight('/v1/deals/7/changelog', 'list')).toBe(20)
    expect(requestWeight('/v1/files/7/download', 'one')).toBe(20)
    expect(requestWeight('/api/v2/deals/7', 'one')).toBe(10)
    expect(requestWeight('/filters/helpers', 'one')).toBe(10)
  })

  it('две страницы v2 и одна v1 — 40 токенов; maxTokens = 30 — третий запрос не уходит', async () => {
    const answer = (url: URL) =>
      url.pathname.startsWith('/api/v2/')
        ? v2Page([{ id: 1 }], url.searchParams.get('cursor') ? null : 'c2')
        : v1Page([{ id: 9 }])

    const free = fakeFetch(answer)
    const client = createPipedriveClient({ token: TOKEN, fetch: free.fetch, ...fakeClock() })
    await collect(client.getAllCursor('/api/v2/deals'))
    await client.getAll('/users')
    expect(free.calls).toHaveLength(3)
    expect(client.budget().spent).toBe(40)
    expect(client.budget().spentToday).toBe(40)
    expect(client.budget().maxTokens).toBeNull()

    const capped = fakeFetch(answer)
    const cappedClient = createPipedriveClient({
      token: TOKEN,
      fetch: capped.fetch,
      maxTokens: 30,
      ...fakeClock(),
    })
    await collect(cappedClient.getAllCursor('/api/v2/deals'))
    const error = await cappedClient.getAll('/users').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PipedriveBudgetExceeded)
    expect(error).toBeInstanceOf(PipedriveError)
    expect(capped.calls).toHaveLength(2)
    expect(cappedClient.budget()).toMatchObject({ spent: 20, maxTokens: 30 })
  })

  it('остаток из заголовков x-ratelimit-* и дневной остаток видны в budget()', async () => {
    const { fetch } = fakeFetch((_url, n) =>
      n === 1
        ? v2Page([], null, {
            'x-ratelimit-limit': '80',
            'x-ratelimit-remaining': '70',
            'x-ratelimit-reset': '2',
            'x-daily-requests-left': '2699990',
          })
        : v1Page([]),
    )
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    expect(client.budget()).toMatchObject({
      spent: 0,
      limit: null,
      remaining: null,
      resetSeconds: null,
      dailyRemaining: null,
    })

    await collect(client.getAllCursor('/api/v2/deals'))
    expect(client.budget()).toMatchObject({
      spent: 10,
      limit: 80,
      remaining: 70,
      resetSeconds: 2,
      dailyRemaining: 2_699_990,
    })

    // Ответ без заголовков лимита не стирает последний известный остаток.
    await client.get('/users')
    expect(client.budget()).toMatchObject({ spent: 20, remaining: 70, dailyRemaining: 2_699_990 })
  })

  it('счётчик за сутки обнуляется со сменой суток (UTC), общий расход — нет', async () => {
    const clock = fakeClock()
    let shift = 0
    const { fetch } = fakeFetch(() => v1Page([]))
    const client = createPipedriveClient({
      token: TOKEN,
      fetch,
      sleep: clock.sleep,
      now: () => Date.UTC(2026, 11, 12, 23, 59, 0) + shift,
    })
    await client.get('/users')
    expect(client.budget()).toMatchObject({ spent: 10, spentToday: 10 })
    shift = 2 * 60_000
    await client.get('/users')
    expect(client.budget()).toMatchObject({ spent: 20, spentToday: 10 })
  })

  it('maxTokens — только положительное число', () => {
    for (const maxTokens of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createPipedriveClient({ token: TOKEN, maxTokens })).toThrow(PipedriveError)
    }
  })
})

describe('createPipedriveClient: всплеск и блокировка', () => {
  it('requestsPerSecond задаёт промежуток между запросами; по умолчанию — 10 в секунду', async () => {
    expect(PIPEDRIVE_MIN_INTERVAL_MS).toBe(100)
    const clock = fakeClock()
    const { fetch } = fakeFetch(() => v1Page([]))
    const client = createPipedriveClient({ token: TOKEN, fetch, requestsPerSecond: 4, ...clock })
    await client.get('/users')
    await client.get('/users')
    await client.get('/users')
    expect(clock.waits).toEqual([250, 250])

    for (const requestsPerSecond of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createPipedriveClient({ token: TOKEN, requestsPerSecond })).toThrow(
        PipedriveError,
      )
    }
  })

  it('429, затем 403 — PipedriveBlocked без повторов, и дальше клиент запросов не шлёт', async () => {
    const { fetch, calls } = fakeFetch((_url, n) =>
      n === 1 ? json({}, 429, { 'x-ratelimit-reset': '1' }) : json({}, 403),
    )
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })

    const error = await client.get('/api/v2/deals').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PipedriveBlocked)
    expect(error).toBeInstanceOf(PipedriveError)
    expect(calls).toHaveLength(2)

    await expect(client.get('/users')).rejects.toBeInstanceOf(PipedriveBlocked)
    await expect(collect(client.getAllCursor('/api/v2/deals'))).rejects.toBeInstanceOf(
      PipedriveBlocked,
    )
    expect(calls).toHaveLength(2)
  })

  it('общий gate: два клиента одного токена вместе не чаще заданного всплеска; 429 одного, 403 другого — блокировка', async () => {
    // Поддельные таймеры vitest — одни часы для sleep, now и времени запроса; время идёт, только
    // когда все ждут таймера (у fakeClock sleep сдвигает часы сразу, и для соседнего клиента время
    // прыгает раньше, чем он проснулся). У каждого клиента свой всплеск выше общего (1000 в
    // секунду), общий — 10 в секунду (промежуток 100 мс); запросы двух клиентов идут вперемешку.
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const at: number[] = []
      const { fetch } = fakeFetch(() => {
        at.push(Date.now())
        return v1Page([])
      })
      const gate = createRateGate(10)
      const clock = {
        sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
      }
      const a = createPipedriveClient({
        token: TOKEN,
        fetch,
        gate,
        requestsPerSecond: 1000,
        ...clock,
      })
      const b = createPipedriveClient({
        token: TOKEN,
        fetch,
        gate,
        requestsPerSecond: 1000,
        ...clock,
      })
      const run = Promise.all(
        [a, b].map(async (client) => {
          for (let i = 0; i < 4; i++) await client.get('/users')
        }),
      )
      await vi.runAllTimersAsync()
      await run
      // Без общего gate промежутки были бы 0–1 мс (свой всплеск клиента).
      expect(at.slice(1).map((t, i) => t - (at[i] ?? 0))).toEqual(Array(7).fill(100))
    } finally {
      vi.useRealTimers()
    }
    expect(() => createRateGate(0)).toThrow(PipedriveError)

    const shared = createRateGate()
    const first = fakeFetch(() => json({}, 429, { 'x-ratelimit-reset': '1' }))
    const limited = createPipedriveClient({
      token: TOKEN,
      fetch: first.fetch,
      gate: shared,
      ...fakeClock(),
    })
    await expect(limited.get('/users')).rejects.toThrow(/429/)
    const second = fakeFetch(() => json({}, 403))
    const other = createPipedriveClient({
      token: TOKEN,
      fetch: second.fetch,
      gate: shared,
      ...fakeClock(),
    })
    await expect(other.get('/users')).rejects.toBeInstanceOf(PipedriveBlocked)
    // Без общего gate тот же 403 — обычный отказ доступа.
    const alone = createPipedriveClient({ token: TOKEN, fetch: second.fetch, ...fakeClock() })
    await expect(alone.get('/users')).rejects.not.toBeInstanceOf(PipedriveBlocked)
  })

  it('403 без предшествующего 429 — обычная ошибка доступа, не блокировка', async () => {
    const { fetch, calls } = fakeFetch(() => json({}, 403))
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    const error = await client.get('/users').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PipedriveError)
    expect(error).not.toBeInstanceOf(PipedriveBlocked)
    await expect(client.get('/users')).rejects.toThrow(/403/)
    expect(calls).toHaveLength(2)
  })
})

describe('createPipedriveClient: токен нигде не виден', () => {
  it('в тексте всех ошибок клиента (сеть, 401, 429, 403, не JSON, бюджет, блокировка) нет токена', async () => {
    const leaky = { 'x-echo': TOKEN }
    const scenarios: Array<{
      name: string
      answer: (url: URL, n: number) => Response
      options?: { maxTokens?: number }
      run?: (c: ReturnType<typeof createPipedriveClient>) => Promise<unknown>
    }> = [
      {
        name: 'сеть',
        answer: () => {
          throw new TypeError(`fetch failed ${TOKEN}`)
        },
      },
      { name: '401', answer: () => json({ error: TOKEN }, 401, leaky) },
      { name: '429 подряд', answer: () => json({ error: TOKEN }, 429, leaky) },
      {
        name: '429 дневной',
        answer: () => json({ error: TOKEN }, 429, { ...leaky, 'retry-after': '7200' }),
      },
      { name: '403', answer: () => json({ error: TOKEN }, 403, leaky) },
      {
        name: '429 и 403',
        answer: (_url, n) => (n === 1 ? json({}, 429) : json({ error: TOKEN }, 403, leaky)),
      },
      { name: 'не JSON', answer: () => new Response(`<html>${TOKEN}</html>`, { status: 200 }) },
      {
        name: 'курсор не список',
        answer: () => json({ success: true, data: TOKEN }),
        run: (c) => collect(c.getAllCursor('/api/v2/deals')),
      },
      {
        name: 'бюджет',
        answer: () => v1Page([]),
        options: { maxTokens: 5 },
      },
    ]
    for (const scenario of scenarios) {
      const { fetch } = fakeFetch(scenario.answer)
      const client = createPipedriveClient({
        token: TOKEN,
        fetch,
        ...scenario.options,
        ...fakeClock(),
      })
      const error = await (scenario.run ?? ((c) => c.get('/users')))(client).catch(
        (e: unknown) => e,
      )
      expect(error, scenario.name).toBeInstanceOf(PipedriveError)
      const err = error as Error
      for (const text of [err.message, String(err), err.stack ?? '', inspect(err)]) {
        expect(text, scenario.name).not.toContain(TOKEN)
      }
    }
  })

  it('токена нет ни в строке клиента, ни в его JSON, ни в budget()', async () => {
    const { fetch } = fakeFetch(() => v2Page([], null, { 'x-ratelimit-remaining': '1' }))
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    await collect(client.getAllCursor('/api/v2/deals'))
    for (const text of [
      String(client),
      JSON.stringify(client),
      inspect(client, { depth: 5, showHidden: true }),
      JSON.stringify(client.budget()),
    ]) {
      expect(text).not.toContain(TOKEN)
    }
  })
})

/** Все страницы асинхронного итератора — в массив. */
async function collect<T>(pages: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const page of pages) out.push(page)
  return out
}

describe('createPipedriveClient: страница списка и скачивание файла (тикет crm-pipedrive-sync/20)', () => {
  const bytes = (n: number) => new Uint8Array(n).fill(7)

  async function readAll(body: AsyncIterable<Uint8Array>): Promise<number> {
    let size = 0
    for await (const chunk of body) size += chunk.byteLength
    return size
  }

  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })

  it('getPage: одна страница и start следующей; последняя — nextStart null', async () => {
    const { fetch, calls } = fakeFetch((url) =>
      url.searchParams.get('start') === '0'
        ? json({
            success: true,
            data: [{ id: 1 }, { id: 2 }],
            additional_data: { pagination: { more_items_in_collection: true, next_start: 2 } },
          })
        : v1Page([{ id: 3 }]),
    )
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    expect(await client.getPage('/v1/files', { start: 0, limit: 2 })).toEqual({
      items: [{ id: 1 }, { id: 2 }],
      nextStart: 2,
    })
    expect(await client.getPage('/v1/files', { start: 2, limit: 2 })).toEqual({
      items: [{ id: 3 }],
      nextStart: null,
    })
    expect(calls.map((c) => new URL(c.url).searchParams.get('start'))).toEqual(['0', '2'])
    // Страница списка v1 — 20 токенов.
    expect(client.budget().spent).toBe(40)
  })

  it('download: тело по кускам, Content-Length, токен в заголовке, вес 20', async () => {
    const { fetch, calls } = fakeFetch(
      () => new Response(bytes(10), { status: 200, headers: { 'content-length': '10' } }),
    )
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    const file = await client.download('/v1/files/7/download')
    expect(file.length).toBe(10)
    expect(await readAll(file.body)).toBe(10)
    expect(calls[0]?.headers.get('x-api-token')).toBe(TOKEN)
    expect(calls[0]?.url).toBe(`${PIPEDRIVE_ORIGIN}/v1/files/7/download`)
    expect(calls[0]?.redirect).toBe('manual')
    expect(client.budget().spent).toBe(20)
  })

  it('download: перенаправление на другой хост Pipedrive — без токена', async () => {
    const { fetch, calls } = fakeFetch((url) =>
      url.hostname === 'api.pipedrive.com'
        ? redirect('https://files.pipedrive.com/s3/vygadanyi?sig=1')
        : new Response(bytes(5), { status: 200 }),
    )
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    expect(await readAll((await client.download('/v1/files/7/download')).body)).toBe(5)
    expect(calls.map((c) => [new URL(c.url).hostname, c.headers.get('x-api-token')])).toEqual([
      ['api.pipedrive.com', TOKEN],
      ['files.pipedrive.com', null],
    ])
  })

  it('download: перенаправление на чужой хост, не https, с логином или больше трёх раз — отказ, запроса туда нет', async () => {
    for (const [location, host] of [
      ['https://evil.example/steal?X-Amz-Signature=abc', 'evil.example'],
      ['https://pipedrive.com.evil.example/x', 'pipedrive.com.evil.example'],
      ['http://files.pipedrive.com/x', 'files.pipedrive.com'],
      ['https://user:pass@files.pipedrive.com/x', 'files.pipedrive.com'],
      ['javascript:alert(1)', null],
      ['', null],
    ] as const) {
      const { fetch, calls } = fakeFetch(() => redirect(location))
      const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
      const error = await client.download('/v1/files/7/download').catch((e: unknown) => e)
      expect(error, location).toBeInstanceOf(PipedriveRedirect)
      // Только имя хоста — без пути и подписи адреса.
      expect((error as PipedriveRedirect).host, location).toBe(host)
      expect(String(error), location).not.toContain('Signature')
      expect(String(error), location).not.toContain(TOKEN)
      expect(String(error), location).not.toContain('evil')
      expect(
        calls.map((c) => new URL(c.url).hostname),
        location,
      ).toEqual(['api.pipedrive.com'])
    }

    let hops = 0
    const { fetch, calls } = fakeFetch(() => redirect(`https://files.pipedrive.com/hop${++hops}`))
    const client = createPipedriveClient({ token: TOKEN, fetch, ...fakeClock() })
    await expect(client.download('/v1/files/7/download')).rejects.toBeInstanceOf(PipedriveRedirect)
    expect(calls).toHaveLength(1 + DOWNLOAD_MAX_REDIRECTS)
  })

  it('download: кусок не пришёл за timeoutMs — PipedriveTimeout, ответ закрыт (поддельные таймеры)', async () => {
    vi.useFakeTimers()
    try {
      let cancelled = false
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes(3))
        },
        cancel() {
          cancelled = true
        },
      })
      const { fetch } = fakeFetch(() => new Response(stalled, { status: 200 }))
      const client = createPipedriveClient({
        token: TOKEN,
        fetch,
        timeoutMs: 5_000,
        ...fakeClock(),
      })
      const file = await client.download('/v1/files/7/download')
      const read = readAll(file.body).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(cancelled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await read).toBeInstanceOf(PipedriveTimeout)
      expect(cancelled).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
