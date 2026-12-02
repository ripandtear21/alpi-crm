import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runSeed } from '../cli/seed.ts'
import { saveRates } from '../rates/store.ts'
import { type ApiHarness, ORIGIN, startApiHarness } from '../testing/api-harness.ts'
import { planSeedRates, resetSeedRates, SEED_RATE_DAYS, writeSeedRates } from './rates.ts'

// Курсы pnpm seed (тикет crm-rates/03): только будни последних 30 дней, пометка 'seed', строки
// 'nbu' не трогаются ни записью, ни `--reset`. Даты и курсы — выдуманные; «сегодня» — явно.

/** Среда, 2 декабря 2026 года. */
const TODAY = '2026-12-02'

/** День недели даты ГГГГ-ММ-ДД: 0 — воскресенье, 6 — суббота (своим счётом, не через dates.ts). */
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay()

/** Будни от `from` до `to` включительно. */
function weekdaysBetween(from: string, to: string): string[] {
  const dates: string[] = []
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += 86_400_000
  ) {
    const date = new Date(t).toISOString().slice(0, 10)
    if (weekday(date) !== 0 && weekday(date) !== 6) dates.push(date)
  }
  return dates
}

describe('курсы pnpm seed: план', () => {
  it('будни последних 30 дней до «сегодня» включительно, EUR и USD на каждый; суббот и воскресений нет', () => {
    const rates = planSeedRates(TODAY)
    // 30 календарных дней до 2 декабря включительно — с 3 ноября.
    expect(SEED_RATE_DAYS).toBe(30)
    const expected = weekdaysBetween('2026-11-03', TODAY)
    expect([...new Set(rates.map((r) => r.rateDate))].sort()).toEqual(expected)
    for (const date of expected) {
      expect(
        rates
          .filter((r) => r.rateDate === date)
          .map((r) => r.currency)
          .sort(),
      ).toEqual(['EUR', 'USD'])
    }
    expect(rates.filter((r) => [0, 6].includes(weekday(r.rateDate)))).toEqual([])
  })

  it('курсы правдоподобные и детерминированные; у соседних будней — разные', () => {
    const rates = planSeedRates(TODAY)
    expect(planSeedRates(TODAY)).toEqual(rates)
    for (const r of rates) {
      expect(r.rate).toBeGreaterThan(30)
      expect(r.rate).toBeLessThan(60)
      // Не точнее, чем публикует НБУ: четыре знака после запятой.
      expect(Math.round(r.rate * 10_000) / 10_000).toBe(r.rate)
    }
    const eur = (date: string) => rates.find((r) => r.rateDate === date && r.currency === 'EUR')
    // Пятница 27 ноября и четверг 26-го: правило выходных должно быть видно по курсу.
    expect(eur('2026-11-27')?.rate).not.toBe(eur('2026-11-26')?.rate)
    // Курс на дату не зависит от «сегодня»: повторный seed через день не меняет старые даты.
    expect(planSeedRates('2026-12-03').find((r) => r.rateDate === '2026-11-27')).toEqual(
      eur('2026-11-27'),
    )
  })
})

describe('курсы pnpm seed в базе', () => {
  let h: ApiHarness

  const rows = () =>
    h.owner
      .selectFrom('exchange_rate')
      .select([
        sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('date'),
        'currency',
        sql<string>`rate::text`.as('rate'),
        'source',
      ])
      .orderBy('rate_date')
      .orderBy('currency')
      .execute()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_seed_rates')
  })

  afterAll(async () => {
    await h?.stop()
  })

  beforeEach(async () => {
    await h.owner.deleteFrom('exchange_rate').execute()
  })

  it('пишет строки seed только на даты без курса: строки nbu не меняются, повтор ничего не дублирует', async () => {
    // Настоящий курс НБУ на пятницу 27 ноября — выдуманный, но с пометкой 'nbu'.
    await saveRates(h.appDb, [
      { currency: 'EUR', rateDate: '2026-11-27', rate: 47.1111 },
      { currency: 'USD', rateDate: '2026-11-27', rate: 41.2222 },
    ])
    const plan = planSeedRates(TODAY)

    expect(await writeSeedRates(h.owner, plan)).toBe(plan.length - 2)
    const saved = await rows()
    expect(saved).toHaveLength(plan.length)
    expect(saved.filter((r) => r.date === '2026-11-27')).toEqual([
      { date: '2026-11-27', currency: 'EUR', rate: '47.111100', source: 'nbu' },
      { date: '2026-11-27', currency: 'USD', rate: '41.222200', source: 'nbu' },
    ])
    expect(saved.filter((r) => r.date !== '2026-11-27').map((r) => r.source)).toEqual(
      Array(plan.length - 2).fill('seed'),
    )

    expect(await writeSeedRates(h.owner, plan)).toBe(0)
    expect(await rows()).toEqual(saved)
  })

  it('resetSeedRates удаляет только строки seed', async () => {
    await saveRates(h.appDb, [{ currency: 'EUR', rateDate: '2026-11-27', rate: 47.1111 }])
    const plan = planSeedRates(TODAY)
    await writeSeedRates(h.owner, plan)

    expect(await resetSeedRates(h.owner)).toBe(plan.length - 1)
    expect(await rows()).toEqual([
      { date: '2026-11-27', currency: 'EUR', rate: '47.111100', source: 'nbu' },
    ])
  })

  it('pnpm seed --reset удаляет строки seed, строки nbu остаются', async () => {
    await saveRates(h.appDb, [
      { currency: 'EUR', rateDate: '2026-11-27', rate: 47.1111 },
      { currency: 'USD', rateDate: '2026-11-27', rate: 41.2222 },
    ])
    await writeSeedRates(h.owner, planSeedRates(TODAY))
    const credentialsFile = path.join(
      await mkdtemp(path.join(tmpdir(), 'alpi-seed-rates-')),
      'seed-credentials.json',
    )
    const logs: string[] = []

    expect(
      await runSeed(
        {
          serviceDb: h.owner,
          databaseUrl: h.appUrl,
          appDatabaseUrl: h.appUrl,
          auth: h.auth,
          authUrl: ORIGIN,
          env: { NODE_ENV: 'test' },
          credentialsFile,
          out: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
        },
        ['--reset'],
      ),
    ).toBe(0)

    expect((await rows()).map((r) => [r.date, r.currency, r.source])).toEqual([
      ['2026-11-27', 'EUR', 'nbu'],
      ['2026-11-27', 'USD', 'nbu'],
    ])
    expect(logs.join('\n')).toMatch(/курс/i)
  })
})
