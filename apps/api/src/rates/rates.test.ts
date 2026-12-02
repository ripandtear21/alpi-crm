import { randomBytes } from 'node:crypto'
import { createDb, type Database, ensureAppLoginRole, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { loadNbuRates } from './load.ts'
import { NBU_EXCHANGE_URL } from './nbu.ts'
import { rateOn, saveRates } from './store.ts'

// Курсы НБУ в базе (тикет crm-rates/01) на embedded PostgreSQL, ролью входа приложения: правило
// выходных в rateOn, сохранение с заменой и окно догрузки задачи rates-nbu. НБУ подменён
// fetch-ом с выдуманными курсами; «сегодня» передаётся явно.

/** Среда, 2 декабря 2026 года: «сегодня» тестов догрузки. */
const TODAY = '2026-12-02'

/** Выдуманный курс на дату: разный по дням, чтобы видеть, какая строка взята. */
function fakeRate(currency: string, date: string): number {
  const day = Number(date.slice(8, 10))
  return (currency === 'EUR' ? 47 : 41) + day / 100
}

/** Подставной НБУ: курс на любую дату; запоминает запрошенные даты (ГГГГ-ММ-ДД) по порядку. */
function fakeNbu() {
  const requested: string[] = []
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    expect(`${url.origin}${url.pathname}`).toBe(NBU_EXCHANGE_URL)
    const valcode = url.searchParams.get('valcode') ?? ''
    const raw = url.searchParams.get('date') ?? ''
    const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    if (valcode === 'EUR') requested.push(date)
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
  return { fetch, requested }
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

  describe('rateOn — правило выходных', () => {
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
      const result = await loadNbuRates(app, { fetch: nbu.fetch, today: TODAY })

      expect(fullWindow).toHaveLength(32)
      expect(nbu.requested).toEqual(fullWindow)
      expect(result).toEqual({ dates: fullWindow, saved: fullWindow.length * 2 })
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
      const result = await loadNbuRates(app, { fetch: again.fetch, today: TODAY })
      expect(again.requested).toEqual([])
      expect(result).toEqual({ dates: [], saved: 0 })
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
})
