import { randomBytes } from 'node:crypto'
import { createDb, type Database, ensureAppLoginRole, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { loadNbuRates } from './load.ts'
import { NBU_EXCHANGE_URL } from './nbu.ts'
import { type RateOnDate, ratesOn, saveRates } from './store.ts'

// Курсы НБУ в базе (тикеты crm-rates/01 и crm-build/40) на embedded PostgreSQL, ролью входа приложения:
// правило выходных в ratesOn, сохранение с заменой, окно догрузки задачи rates-nbu и валюты из списков
// проектов. НБУ подменён fetch-ом с выдуманными курсами; «сегодня» передаётся явно.

/** Среда, 2 декабря 2026 года: «сегодня» тестов догрузки. */
const TODAY = '2026-12-02'

/** Выдуманный курс на дату: разный по дням, чтобы видеть, какая строка взята. */
function fakeRate(currency: string, date: string): number {
  const day = Number(date.slice(8, 10))
  return (currency === 'EUR' ? 47 : 41) + day / 100
}

/** Курс одной валюты; нет — null. */
const rateOn = async (
  db: Kysely<Database>,
  currency: string,
  date: string,
): Promise<RateOnDate | null> => (await ratesOn(db, [currency], date)).get(currency) ?? null

/**
 * Подставной НБУ: курс на любую дату; запоминает даты (ГГГГ-ММ-ДД), запрошенные для EUR, и все запросы
 * («PLN 2026-12-02»). `missing` — валюты, которых НБУ не публикует, `broken` — на них («PLN») или на
 * один запрос («PLN 2026-12-02») он отвечает 502, `silent` — молчит, пока запрос не оборвут; `dayOff` — дни без курса.
 */
function fakeNbu({
  missing = [],
  broken = [],
  silent = [],
  dayOff = [],
}: {
  missing?: string[]
  broken?: string[]
  silent?: string[]
  dayOff?: string[]
} = {}) {
  const requested: string[] = []
  const all: string[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    expect(`${url.origin}${url.pathname}`).toBe(NBU_EXCHANGE_URL)
    const valcode = url.searchParams.get('valcode') ?? ''
    const raw = url.searchParams.get('date') ?? ''
    const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    if (valcode === 'EUR') requested.push(date)
    all.push(`${valcode} ${date}`)
    init?.signal?.throwIfAborted()
    if (silent.includes(valcode)) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('оборвано')))
      })
    }
    if (broken.includes(valcode) || broken.includes(`${valcode} ${date}`)) {
      return new Response('', { status: 502 })
    }
    if (missing.includes(valcode) || dayOff.includes(date)) {
      return new Response('[]', { status: 200 })
    }
    const body = [
      {
        r030: valcode === 'EUR' ? 978 : 840,
        txt: valcode,
        rate: fakeRate(valcode, date),
        cc: valcode,
        exchangedate: `${raw.slice(6, 8)}.${raw.slice(4, 6)}.${raw.slice(0, 4)}`,
      },
    ]
    return new Response(JSON.stringify(body), { status: 200 })
  }) as typeof globalThis.fetch
  return { fetch, requested, all }
}

/** Даты от `from` до `to` включительно — своим счётом, не через dates.ts. */
function datesBetween(from: string, to: string): string[] {
  const dates: string[] = []
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += 86_400_000
  ) {
    dates.push(new Date(t).toISOString().slice(0, 10))
  }
  return dates
}

describe('курсы НБУ в базе', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    await migrateToLatest(owner)
    const user = 'alpi_rates_app'
    const password = randomBytes(12).toString('hex')
    await ensureAppLoginRole(owner, { user, password })
    const url = new URL(testDb.connectionString)
    url.username = user
    url.password = password
    app = createDb(url.href)
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  beforeEach(async () => {
    // Служебной ролью: у роли приложения нет DELETE на exchange_rate.
    await sql`delete from exchange_rate`.execute(owner)
  })

  async function rows() {
    return owner
      .selectFrom('exchange_rate')
      .select([
        sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('date'),
        'currency',
        'rate',
        'source',
      ])
      .orderBy('rate_date')
      .orderBy('currency')
      .execute()
  }

  describe('ratesOn — правило выходных', () => {
    it('курсы на пятницу, нет на субботу и воскресенье: суббота и воскресенье получают пятничный', async () => {
      await saveRates(app, [
        { currency: 'EUR', rateDate: '2026-11-26', rate: 47.0011 },
        { currency: 'USD', rateDate: '2026-11-26', rate: 41.0011 },
        { currency: 'EUR', rateDate: '2026-11-27', rate: 47.1234 },
        { currency: 'USD', rateDate: '2026-11-27', rate: 41.5678 },
        { currency: 'EUR', rateDate: '2026-11-30', rate: 47.3 },
      ])
      const friday = { rate: 47.1234, rateDate: '2026-11-27' }

      expect(await rateOn(app, 'EUR', '2026-11-27')).toEqual(friday)
      expect(await rateOn(app, 'EUR', '2026-11-28')).toEqual(friday)
      expect(await rateOn(app, 'EUR', '2026-11-29')).toEqual(friday)
      expect(await rateOn(app, 'USD', '2026-11-29')).toEqual({
        rate: 41.5678,
        rateDate: '2026-11-27',
      })
      // Понедельник — свой курс; у USD на понедельник строки нет — пятничный.
      expect(await rateOn(app, 'EUR', '2026-11-30')).toEqual({ rate: 47.3, rateDate: '2026-11-30' })
      expect(await rateOn(app, 'USD', '2026-11-30')).toEqual({
        rate: 41.5678,
        rateDate: '2026-11-27',
      })
      // Раньше первой строки — курса нет.
      expect(await rateOn(app, 'EUR', '2026-11-25')).toBeNull()
    })

    it('UAH — 1 на саму дату, даже при пустой таблице', async () => {
      expect(await rateOn(app, 'UAH', '2026-11-28')).toEqual({ rate: 1, rateDate: '2026-11-28' })
    })

    it('пустая таблица — null', async () => {
      expect(await rateOn(app, 'EUR', TODAY)).toBeNull()
      expect(await rateOn(app, 'USD', TODAY)).toBeNull()
    })

    it('несколько валют разом: у каждой своя дата, валюты без курса в ответе нет', async () => {
      await saveRates(app, [
        { currency: 'EUR', rateDate: '2026-12-01', rate: 47 },
        { currency: 'PLN', rateDate: '2026-11-20', rate: 11.2 },
        { currency: 'PLN', rateDate: '2026-12-05', rate: 11.9 },
      ])
      const rates = await ratesOn(app, ['EUR', 'PLN', 'UAH', 'XTS', 'PLN'], TODAY)
      expect(Object.fromEntries(rates)).toEqual({
        EUR: { rate: 47, rateDate: '2026-12-01' },
        PLN: { rate: 11.2, rateDate: '2026-11-20' },
        UAH: { rate: 1, rateDate: TODAY },
      })
    })
  })

  describe('saveRates', () => {
    it('повторное сохранение уточняет курс; строка seed заменяется строкой nbu', async () => {
      await owner
        .insertInto('exchange_rate')
        .values({ rate_date: '2026-11-27', currency: 'USD', rate: 40, source: 'seed' })
        .execute()
      await saveRates(app, [{ currency: 'EUR', rateDate: '2026-11-27', rate: 47.1 }])
      await saveRates(app, [
        { currency: 'EUR', rateDate: '2026-11-27', rate: 47.1234 },
        { currency: 'USD', rateDate: '2026-11-27', rate: 41.5678 },
      ])
      expect(await rows()).toEqual([
        { date: '2026-11-27', currency: 'EUR', rate: '47.123400', source: 'nbu' },
        { date: '2026-11-27', currency: 'USD', rate: '41.567800', source: 'nbu' },
      ])
    })

    it('пустой список — ничего не делает', async () => {
      await saveRates(app, [])
      expect(await rows()).toEqual([])
    })
  })

  describe('loadNbuRates — окно догрузки', () => {
    /** 30 дней до «сегодня» (2 декабря) и завтра: 2 ноября … 3 декабря, 32 даты. */
    const fullWindow = datesBetween('2026-11-02', '2026-12-03')

    it('пустая таблица — от 30 дней назад до завтра включительно, обе валюты', async () => {
      const nbu = fakeNbu()
      await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })

      expect(fullWindow).toHaveLength(32)
      expect(nbu.requested).toEqual(fullWindow)
      const saved = await rows()
      expect(saved).toHaveLength(fullWindow.length * 2)
      expect(saved.every((r) => r.source === 'nbu')).toBe(true)
      expect(await rateOn(app, 'EUR', '2026-12-03')).toEqual({
        rate: fakeRate('EUR', '2026-12-03'),
        rateDate: '2026-12-03',
      })
    })

    it('после сохранённого вчера — только недостающие даты: сегодня и завтра', async () => {
      await saveRates(app, [
        { currency: 'EUR', rateDate: '2026-12-01', rate: 47.01 },
        { currency: 'USD', rateDate: '2026-12-01', rate: 41.01 },
      ])
      const nbu = fakeNbu()
      await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })
      expect(nbu.requested).toEqual(['2026-12-02', '2026-12-03'])
    })

    it('отстающая валюта задаёт начало окна: у USD нет вчера — окно с вчера', async () => {
      await saveRates(app, [
        { currency: 'EUR', rateDate: '2026-12-01', rate: 47.01 },
        { currency: 'USD', rateDate: '2026-11-30', rate: 41.3 },
      ])
      const nbu = fakeNbu()
      await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })
      expect(nbu.requested).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    })

    it('повторный запуск ничего не запрашивает и не дублирует', async () => {
      await loadNbuRates(app, { fetch: fakeNbu().fetch, today: TODAY })
      const before = await rows()

      const again = fakeNbu()
      await loadNbuRates(app, { fetch: again.fetch, today: TODAY })
      expect(again.all).toEqual([])
      expect(await rows()).toEqual(before)
    })

    it('выдуманные строки seed за весь период: задача загружает 30 дней и заменяет их строками nbu', async () => {
      await owner
        .insertInto('exchange_rate')
        .values(
          fullWindow.flatMap((date) => [
            { rate_date: date, currency: 'EUR', rate: 50, source: 'seed' as const },
            { rate_date: date, currency: 'USD', rate: 45, source: 'seed' as const },
          ]),
        )
        .execute()

      const nbu = fakeNbu()
      await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })

      expect(nbu.requested).toEqual(fullWindow)
      const saved = await rows()
      expect(saved).toHaveLength(fullWindow.length * 2)
      expect(saved.filter((r) => r.source !== 'nbu')).toEqual([])
      expect(saved.find((r) => r.date === '2026-11-27' && r.currency === 'EUR')?.rate).toBe(
        fakeRate('EUR', '2026-11-27').toFixed(6),
      )
    })

    it('сбой НБУ посреди окна — ошибка; даты до сбоя сохранены, повтор продолжает с первой несохранённой', async () => {
      await saveRates(app, [
        { currency: 'EUR', rateDate: '2026-11-29', rate: 47.29 },
        { currency: 'USD', rateDate: '2026-11-29', rate: 41.29 },
      ])
      const good = fakeNbu()
      const failing = (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes('date=20261201')) return new Response('', { status: 502 })
        return good.fetch(input, init)
      }) as typeof globalThis.fetch

      await expect(loadNbuRates(app, { fetch: failing, today: TODAY })).rejects.toThrow(/502/)
      expect((await rows()).map((r) => r.date)).toEqual([
        '2026-11-29',
        '2026-11-29',
        '2026-11-30',
        '2026-11-30',
      ])

      const retry = fakeNbu()
      await loadNbuRates(app, { fetch: retry.fetch, today: TODAY })
      expect(retry.requested).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    })
  })

  describe('loadNbuRates — валюты из списков проектов (тикет crm-build/40)', () => {
    /** Проекты с валютами сверх начальных; `archived` — эти валюты в архиве. */
    async function projects(...lists: { codes: string[]; archived?: boolean }[]) {
      for (const [index, { codes, archived = false }] of lists.entries()) {
        const { id } = await owner
          .insertInto('project')
          .values({ code: `r${randomBytes(4).toString('hex')}`, name: `Курси ${index}` })
          .returning('id')
          .executeTakeFirstOrThrow()
        for (const [at, code] of codes.entries()) {
          await owner
            .insertInto('project_currency')
            .values({
              project_id: id,
              code,
              position: at + 4,
              archived_at: archived ? new Date() : null,
            })
            .execute()
        }
      }
    }
    /** EUR и USD загружены по завтра: у НБУ спрашивают только остальные. */
    const upToDate = () =>
      saveRates(app, [
        { currency: 'EUR', rateDate: '2026-12-03', rate: 47 },
        { currency: 'USD', rateDate: '2026-12-03', rate: 41 },
      ])
    const requestsOf = (nbu: { all: string[] }, code: string) =>
      nbu.all.filter((line) => line.startsWith(code)).map((line) => line.slice(4))
    const saved = async (code: string) =>
      (await rows()).filter((row) => row.currency === code).map((row) => row.date)

    beforeEach(async () => {
      await sql`
        delete from project_currency where code not in ('EUR', 'UAH', 'USD')
      `.execute(owner)
    })

    it('все валюты всех проектов, и архивные, по одному разу; UAH не спрашивают', async () => {
      await projects(
        { codes: ['PLN', 'CHF'] },
        { codes: ['PLN'] },
        { codes: ['GBP'], archived: true },
      )
      const nbu = fakeNbu()
      await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })
      const full = datesBetween('2026-11-02', '2026-12-03')
      for (const code of ['EUR', 'USD']) {
        expect(requestsOf(nbu, code), code).toEqual(full)
        expect(await saved(code), code).toEqual(full)
      }
      // Остальным история не нужна: последний курс и тот, что до него.
      for (const code of ['PLN', 'CHF', 'GBP']) {
        expect(requestsOf(nbu, code), code).toEqual(['2026-12-02', '2026-12-01'])
        expect(await saved(code), code).toEqual(['2026-12-01', '2026-12-02'])
      }
      expect(nbu.all).toHaveLength(full.length * 2 + 3 * 2)
      // Второй запуск спрашивает у них только завтра, третий — ничего.
      const second = fakeNbu()
      await loadNbuRates(app, { fetch: second.fetch, today: TODAY })
      expect(second.all).toEqual(['CHF 2026-12-03', 'GBP 2026-12-03', 'PLN 2026-12-03'])
      const third = fakeNbu()
      await loadNbuRates(app, { fetch: third.fetch, today: TODAY })
      expect(third.all).toEqual([])
    })

    it('валюта, которой у НБУ нет: курса не появляется, окно остальных от неё не меняется', async () => {
      await projects({ codes: ['PLN', 'XTS'] })
      await upToDate()
      await saveRates(app, [{ currency: 'PLN', rateDate: '2026-12-01', rate: 11 }])
      const before = (await rows()).filter((row) => ['EUR', 'USD'].includes(row.currency))
      const nbu = fakeNbu({ missing: ['XTS'] })
      await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })
      expect(requestsOf(nbu, 'PLN')).toEqual(['2026-12-03', '2026-12-02'])
      expect(requestsOf(nbu, 'XTS')).toHaveLength(11)
      expect(await saved('XTS')).toEqual([])
      expect(requestsOf(nbu, 'EUR')).toEqual([])
      expect((await rows()).filter((row) => ['EUR', 'USD'].includes(row.currency))).toEqual(before)
    })

    it('первыми — валюты, чей курс уже был: коды без курса срок задачи у них не отнимут', async () => {
      await projects({ codes: ['AAA', 'BBB', 'ZAR'] })
      await upToDate()
      await saveRates(app, [{ currency: 'ZAR', rateDate: '2026-12-02', rate: 2 }])
      const nbu = fakeNbu({ missing: ['AAA', 'BBB'] })
      await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })
      expect(nbu.all[0]).toBe('ZAR 2026-12-03')
      expect(nbu.all).toHaveLength(1 + 2 * 11)
    })

    it('давно не загружалась — завтрашний и сегодняшний курс, а не весь перерыв: итог не по старому', async () => {
      await projects({ codes: ['PLN'] })
      await upToDate()
      await saveRates(app, [{ currency: 'PLN', rateDate: '2026-06-01', rate: 11 }])
      const nbu = fakeNbu()
      await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })
      expect(requestsOf(nbu, 'PLN')).toEqual(['2026-12-03', '2026-12-02'])
      expect(await saved('PLN')).toEqual(['2026-06-01', '2026-12-02', '2026-12-03'])
      expect(await rateOn(app, 'PLN', TODAY)).toMatchObject({ rateDate: TODAY })
    })

    it('отказ на втором из двух курсов — не сохранён ни один, и повтор загрузит оба', async () => {
      await projects({ codes: ['PLN'] })
      await upToDate()
      await saveRates(app, [{ currency: 'PLN', rateDate: '2026-06-01', rate: 11 }])
      const nbu = fakeNbu({ broken: ['PLN 2026-12-02'] })
      await expect(loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })).rejects.toThrow(
        /502.*PLN/,
      )
      expect(await saved('PLN')).toEqual(['2026-06-01'])
      await loadNbuRates(app, { fetch: fakeNbu().fetch, today: TODAY })
      expect(await saved('PLN')).toEqual(['2026-06-01', '2026-12-02', '2026-12-03'])
    })

    it('первый курс — вместе с прежним: проекту, где ещё вчера, валюта не «без курсу»', async () => {
      await projects({ codes: ['PLN'] })
      await upToDate()
      // Понедельник; на выходные НБУ курса не дал.
      const nbu = fakeNbu({ dayOff: ['2026-11-28', '2026-11-29'] })
      await loadNbuRates(app, { fetch: nbu.fetch, today: '2026-11-30' })
      expect(await saved('PLN')).toEqual(['2026-11-27', '2026-11-30'])
      expect(await rateOn(app, 'PLN', '2026-11-29')).toMatchObject({ rateDate: '2026-11-27' })
    })

    it('отказ по одной валюте не мешает другим, а задача падает и повторится', async () => {
      await projects({ codes: ['CHF', 'PLN'] })
      const nbu = fakeNbu({ broken: ['CHF'] })
      await expect(loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })).rejects.toThrow(
        /502.*CHF/,
      )
      expect(await saved('EUR')).toHaveLength(32)
      expect(await saved('PLN')).toEqual(['2026-12-01', '2026-12-02'])
      expect(await saved('CHF')).toEqual([])
      expect(requestsOf(nbu, 'CHF')).toHaveLength(1)
    })

    it('отказ по EUR — ошибка о EUR, а валюты проектов загружены', async () => {
      await projects({ codes: ['CHF', 'PLN'] })
      const nbu = fakeNbu({ broken: ['EUR', 'CHF'] })
      await expect(loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })).rejects.toThrow(
        /502.*EUR/,
      )
      expect(await saved('EUR')).toEqual([])
      expect(await saved('PLN')).toHaveLength(2)
    })

    it('НБУ не отвечает — следующие валюты не ждут по таймауту каждая; полученное сохранено', async () => {
      await projects({ codes: ['BGN', 'CHF', 'PLN'] })
      await upToDate()
      const nbu = fakeNbu({ silent: ['CHF'] })
      await expect(
        loadNbuRates(app, { fetch: nbu.fetch, today: TODAY, timeoutMs: 50 }),
      ).rejects.toThrow(/не ответил.*CHF/)
      expect(await saved('BGN')).toEqual(['2026-12-01', '2026-12-02'])
      expect(requestsOf(nbu, 'CHF')).toHaveLength(1)
      expect(requestsOf(nbu, 'PLN')).toEqual([])
    })

    it('задачу остановили — дальше ничего не спрашивают', async () => {
      await projects({ codes: ['CHF', 'PLN'] })
      const stop = new AbortController()
      stop.abort()
      const nbu = fakeNbu()
      await expect(
        loadNbuRates(app, { fetch: nbu.fetch, today: TODAY, signal: stop.signal }),
      ).rejects.toThrow(/недоступен/)
      expect(nbu.all).toHaveLength(1)
    })
  })
})
