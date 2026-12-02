import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { NO_BULK_ACTIONS } from '../bulk/registry.ts'
import { runSeed } from '../cli/seed.ts'
import type {
  BoardDeal,
  CurrencySums,
  DealsPage,
  DealTotals,
  PipelineAggregates,
  StageAggregate,
} from '../deals/board.ts'
import { type Jobs, QUEUES, startJobs } from '../jobs/jobs.ts'
import { saveRates } from '../rates/store.ts'
import { readCredentials, type SeedCredential } from '../seed/users.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type RequestOptions,
  startApiHarness,
} from '../testing/api-harness.ts'
import { totp } from '../testing/totp.ts'
import { NO_TRASH_PURGERS } from '../trash/purge.ts'

// Приёмка эпика crm-rates (тикет crm-rates/03; .scratch/crm-rates/spec.md, «Приёмка
// владельцем»): сквозной сценарий на настоящем API поверх embedded PostgreSQL с данными
// `pnpm seed` (runSeed, 1/20 объёма — как стенд e2e) и его выдуманными курсами EUR и USD
// (`source = 'seed'`, только будни).
//
// Ожидаемые итоги тест считает сам, не кодом итогов API: сделки этапа — выдачей `GET /v1/deals`
// (все страницы), курс — строкой exchange_rate на последний будний день не позже «сегодня»
// (свой счёт дат, не rateOn), гривны — целыми копейками и миллионными долями курса, округление
// один раз в конце (половина копейки — от нуля, как требует spec.md, «Итоги»).
//
// Шаги идут по порядку на одних данных:
//   1. итог колонки канбана в гривнах — сумма сделок этапа по курсам seed; суммы по валютам и
//      дата курса на месте;
//   2. итог списка с фильтром «Етап = …» (и «Статус = Відкрита» — колонка канбана показывает
//      только открытые сделки) совпадает с колонкой;
//   3. смена суммы одной EUR-сделки меняет оба итога на `разница × курс EUR`;
//   4. «сегодня» — суббота (часы процесса подменены, только Date): итог по курсу пятницы;
//   5. задача rates-nbu с подменённым НБУ дописывает недостающий день (завтра), повтор ничего
//      не запрашивает и не дублирует; строки seed в окне заменены настоящими.
// Шаг spec 4 («Налаштування» ничего нового не показывают) — экранный, его проверяет владелец.

const SLOW = 180_000
/** Часовой пояс проекта ALPI seed (project.timezone по умолчанию). */
const KYIV = 'Europe/Kyiv'
/** На сколько евро шаг 3 увеличивает сумму EUR-сделки. */
const DELTA = 100

/** Клиент с сессией пользователя seed: запросы — к приложению этого теста. */
interface Session {
  id: string
  api(method: Method, path: string, options?: RequestOptions): Promise<Response>
}

/** Курсы EUR и USD строками базы (numeric(18,6)). */
interface Rates {
  EUR: string
  USD: string
}

// ---- Свой счёт дат и денег ------------------------------------------------------------------

/** «Сегодня» в часовом поясе `timezone` на момент `now` — ГГГГ-ММ-ДД. */
function dateIn(timezone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

function shift(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

/** День недели: 0 — воскресенье, 6 — суббота. */
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay()

/** Последний будний день не позже `date`. */
function latestWeekday(date: string): string {
  let day = date
  while (weekday(day) === 0 || weekday(day) === 6) day = shift(day, -1)
  return day
}

/** Последняя суббота не позже `date`. */
function latestSaturday(date: string): string {
  let day = date
  while (weekday(day) !== 6) day = shift(day, -1)
  return day
}

/** Десятичная строка («1250.1», «47.123400») — целое в единицах 10^-scale. */
function units(value: string | number, scale: number): bigint {
  const text = typeof value === 'number' ? value.toFixed(scale) : value
  const negative = text.startsWith('-')
  const [whole = '0', fraction = ''] = (negative ? text.slice(1) : text).split('.')
  const result = BigInt(whole + fraction.padEnd(scale, '0').slice(0, scale))
  return negative ? -result : result
}

/** Итог сделок в гривнах по курсам `rates`: копейки × миллионные доли, округление в конце. */
function uahOf(deals: readonly Pick<BoardDeal, 'amount' | 'currency'>[], rates: Rates): number {
  let micro = 0n
  for (const deal of deals) {
    const rate = deal.currency === 'UAH' ? 1_000_000n : units(rates[deal.currency], 6)
    micro += units(deal.amount, 2) * rate
  }
  const half = micro < 0n ? -500_000n : 500_000n
  return Number((micro + half) / 1_000_000n) / 100
}

/** Суммы сделок по валютам — только валюты, где сделки есть. */
function sumsOf(deals: readonly Pick<BoardDeal, 'amount' | 'currency'>[]): CurrencySums {
  const cents = new Map<string, bigint>()
  for (const deal of deals) {
    cents.set(deal.currency, (cents.get(deal.currency) ?? 0n) + units(deal.amount, 2))
  }
  return Object.fromEntries([...cents].map(([currency, sum]) => [currency, Number(sum) / 100]))
}

describe('приёмка crm-rates: итоги канбана и списка в гривнах по курсам seed', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let jobs: Jobs | undefined
  let manager: Session
  let projectId: string
  let pipelineId: string
  /** «Сегодня» проекта ALPI по Киеву. */
  let today: string
  /** Этап сценария: в нём есть своя открытая EUR-сделка менеджера с суммой. */
  let stageId: string
  /** EUR-сделка шага 3. */
  let eurDeal: BoardDeal
  /** Колонка и итог списка после шага 3: от них считает шаг 4. */
  let stageDealsAfter: BoardDeal[]

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Вход пользователя seed паролем и кодом 2FA из файла учётных данных. */
  async function signIn(credential: SeedCredential): Promise<Session> {
    const browser = h.browser()
    const res = await browser.api('POST', '/auth/sign-in/email', {
      body: { email: credential.email, password: credential.password },
    })
    expect(await json(res)).toMatchObject({ twoFactorRedirect: true })
    await json(
      await browser.api('POST', '/auth/two-factor/verify-totp', {
        body: { code: totp(credential.totpSecret) },
      }),
    )
    const user = await h.owner
      .selectFrom('user')
      .select('id')
      .where('email', '=', credential.email)
      .executeTakeFirstOrThrow()
    return {
      id: user.id,
      api: (method, p, options) => browser.call(app, method, p, { project: projectId, ...options }),
    }
  }

  /** Все открытые неархивные сделки, которые видит менеджер, — по страницам выдачи. */
  async function openDeals(query: string): Promise<BoardDeal[]> {
    const deals: BoardDeal[] = []
    let cursor: string | null = null
    do {
      const next: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
      const page: DealsPage = await json(
        await manager.api('GET', `/v1/deals?pipeline=${pipelineId}&limit=200${query}${next}`),
      )
      deals.push(...page.data)
      cursor = page.next_cursor
    } while (cursor !== null)
    return deals
  }

  const stageDeals = () => openDeals(`&stage=${stageId}`)

  /** Колонка этапа сценария на канбане менеджера и дата курса канбана. */
  async function column(): Promise<{ stage: StageAggregate; rateDate: string | null }> {
    const aggregates = await json<PipelineAggregates>(
      await manager.api('GET', `/v1/pipelines/${pipelineId}/aggregates`),
    )
    const stage = aggregates.stages.find((s) => s.stageId === stageId)
    if (!stage) throw new Error('в агрегатах канбана нет этапа сценария')
    return { stage, rateDate: aggregates.rateDate }
  }

  /**
   * Итог списка с фильтром «Етап = этап сценария» и «Статус = Відкрита» — запрос экрана списка
   * (apps/web lists-api.ts: status=any, archived=any и дерево фильтра).
   */
  async function listTotals(): Promise<DealTotals> {
    const filter = {
      and: [
        { field: 'stage', op: 'eq', value: stageId },
        { field: 'status', op: 'eq', value: 'open' },
      ],
    }
    const query = new URLSearchParams({
      status: 'any',
      archived: 'any',
      filter: JSON.stringify(filter),
    })
    return json<DealTotals>(await manager.api('GET', `/v1/deals/totals?${query}`))
  }

  /** Курсы EUR и USD строки exchange_rate ровно на `date` с пометкой `source`. */
  async function ratesOn(date: string, source: 'seed' | 'nbu'): Promise<Rates> {
    const rows = await h.owner
      .selectFrom('exchange_rate')
      .select(['currency', 'source', sql<string>`rate::text`.as('rate')])
      .where(sql<string>`to_char(rate_date, 'YYYY-MM-DD')`, '=', date)
      .execute()
    const of = (currency: string) => {
      const row = rows.find((r) => r.currency === currency)
      expect(row, `нет курса ${currency} на ${date}`).toBeDefined()
      expect(row?.source).toBe(source)
      return row?.rate ?? ''
    }
    return { EUR: of('EUR'), USD: of('USD') }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_crm_rates_acceptance')
    const credentialsFile = path.join(
      await mkdtemp(path.join(tmpdir(), 'alpi-crm-rates-acceptance-')),
      'seed-credentials.json',
    )
    const silent = { log: () => {}, error: () => {} }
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
          out: silent,
        },
        ['--scale', '0.05'],
      ),
    ).toBe(0)
    app = createApp({ auth: h.auth, db: h.appDb })

    const project = await h.owner
      .selectFrom('project')
      .select(['id', 'timezone'])
      .where('code', '=', 'alpi')
      .executeTakeFirstOrThrow()
    projectId = project.id
    expect(project.timezone).toBe(KYIV)
    today = dateIn(KYIV, new Date())
    pipelineId = (
      await h.owner
        .selectFrom('pipeline')
        .select('id')
        .where('project_id', '=', projectId)
        .where('code', '=', 'alpi')
        .executeTakeFirstOrThrow()
    ).id

    const credentials = await readCredentials(credentialsFile)
    // Менеджер сценария — первый менеджер seed (роль «Менеджер», охват «свои»), у которого есть
    // своя открытая EUR-сделка с суммой: суммы в seed только у этапов счёта и брони, сделок на
    // менеджера при 1/20 объёма — десятки.
    let own: BoardDeal[] = []
    for (const credential of credentials.filter((c) => c.role === 'manager')) {
      manager = await signIn(credential)
      own = (await openDeals('&owner=me')).filter((d) => d.currency === 'EUR' && d.amount > 0)
      if (own.length > 0) break
    }
    expect(
      own.length,
      'ни у одного менеджера seed нет открытой EUR-сделки с суммой',
    ).toBeGreaterThan(0)

    // Этап сценария: тот, где у менеджера есть такая сделка, а валют в колонке больше всего —
    // итог складывает разные валюты.
    const aggregates = await json<PipelineAggregates>(
      await manager.api('GET', `/v1/pipelines/${pipelineId}/aggregates`),
    )
    const currencies = (stage: string) =>
      Object.keys(aggregates.stages.find((s) => s.stageId === stage)?.sums ?? {}).length
    const chosen = [...own].sort((a, b) => currencies(b.stageId) - currencies(a.stageId))[0]
    if (!chosen) throw new Error('нет EUR-сделки для сценария')
    stageId = chosen.stageId
    eurDeal = chosen
  }, SLOW)

  afterAll(async () => {
    vi.useRealTimers()
    await jobs?.stop()
    await h?.stop()
  })

  it('1. итог колонки канбана в гривнах — сумма сделок этапа по курсам seed; суммы по валютам и дата курса на месте', async () => {
    const deals = await stageDeals()
    const rateDate = latestWeekday(today)
    const rates = await ratesOn(rateDate, 'seed')
    const { stage, rateDate: shown } = await column()

    expect(shown).toBe(rateDate)
    expect(stage.count).toBe(deals.length)
    expect(stage.sums).toEqual(sumsOf(deals))
    expect(stage.sums.EUR).toBeGreaterThan(0)
    expect(stage.totalUah).toBe(uahOf(deals, rates))
  })

  it('2. итог списка с фильтром «Етап = …» совпадает с колонкой канбана', async () => {
    const { stage, rateDate } = await column()
    const totals = await listTotals()

    expect(totals.totalUah).toBeGreaterThan(0)
    expect(totals).toEqual({
      count: stage.count,
      sums: stage.sums,
      totalUah: stage.totalUah,
      rateDate,
    })
  })

  it(`3. сумма EUR-сделки +${DELTA} € — оба итога выросли на ${DELTA} × курс EUR`, async () => {
    const before = await column()
    const listBefore = await listTotals()
    const rates = await ratesOn(latestWeekday(today), 'seed')

    await json(
      await manager.api('PATCH', `/v1/deals/${eurDeal.id}`, {
        body: { amount: eurDeal.amount + DELTA },
      }),
    )

    const after = await column()
    const listAfter = await listTotals()
    const diff = uahOf([{ amount: DELTA, currency: 'EUR' }], rates)
    const cents = (n: number | undefined) => Math.round((n ?? Number.NaN) * 100)
    expect(cents(after.stage.totalUah) - cents(before.stage.totalUah)).toBe(cents(diff))
    expect(cents(listAfter.totalUah) - cents(listBefore.totalUah)).toBe(cents(diff))
    expect(listAfter.totalUah).toBe(after.stage.totalUah)
    stageDealsAfter = await stageDeals()
    expect(after.stage.totalUah).toBe(uahOf(stageDealsAfter, rates))
  })

  it('4. «сегодня» — суббота: итог канбана и списка по курсу пятницы', async () => {
    const saturday = latestSaturday(today)
    const friday = shift(saturday, -1)
    const fridayRates = await ratesOn(friday, 'seed')
    // Курса на саму субботу нет: правило «последний курс не позже даты» — единственный путь.
    const onSaturday = await h.owner
      .selectFrom('exchange_rate')
      .select('currency')
      .where(sql<string>`to_char(rate_date, 'YYYY-MM-DD')`, '=', saturday)
      .execute()
    expect(onSaturday).toEqual([])

    // Полдень субботы по Киеву: подменяется только Date, таймеры и сеть — настоящие.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${saturday}T10:00:00Z`) })
    try {
      expect(dateIn(KYIV, new Date())).toBe(saturday)
      const { stage, rateDate } = await column()
      const totals = await listTotals()

      expect(rateDate).toBe(friday)
      expect(stage.totalUah).toBe(uahOf(stageDealsAfter, fridayRates))
      expect(totals.rateDate).toBe(friday)
      expect(totals.totalUah).toBe(stage.totalUah)
    } finally {
      vi.useRealTimers()
    }
  })

  it(
    '5. задача rates-nbu с подменённым НБУ дописывает недостающий день; повтор ничего не дублирует',
    async () => {
      /** Выдуманный ответ НБУ: курс на любую дату, не равный курсам seed. */
      const nbuRate = (currency: string, date: string) =>
        (currency === 'EUR' ? 50 : 43) + Number(date.slice(8, 10)) / 100
      const requested: string[] = []
      const ratesFetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input))
        const valcode = url.searchParams.get('valcode') ?? ''
        const raw = url.searchParams.get('date') ?? ''
        const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
        requested.push(`${date} ${valcode}`)
        return new Response(
          JSON.stringify([
            {
              r030: valcode === 'EUR' ? 978 : 840,
              txt: valcode,
              rate: nbuRate(valcode, date),
              cc: valcode,
              exchangedate: `${raw.slice(6, 8)}.${raw.slice(4, 6)}.${raw.slice(0, 4)}`,
            },
          ]),
        )
      }) as typeof fetch

      // Прошлые загрузки уже сохранили курсы НБУ по сегодня включительно (вчерашняя в 16:30
      // принесла курс на сегодня) — они заменили строки seed. Недостающий день — завтра.
      const loaded = []
      for (let date = shift(today, -30); date <= today; date = shift(date, 1)) {
        for (const currency of ['EUR', 'USD'] as const) {
          loaded.push({ currency, rateDate: date, rate: nbuRate(currency, date) })
        }
      }
      await saveRates(h.appDb, loaded)
      const count = async () =>
        Number(
          (
            await h.owner
              .selectFrom('exchange_rate')
              .select(sql<string>`count(*)`.as('n'))
              .executeTakeFirstOrThrow()
          ).n,
        )
      const before = await count()

      jobs = await startJobs({
        connectionString: h.appUrl,
        db: h.appDb,
        bulkActions: NO_BULK_ACTIONS,
        trashPurgers: NO_TRASH_PURGERS,
        pollingIntervalSeconds: 0.5,
        schedule: false,
        ratesFetch,
      })
      const run = async () => {
        const id = await jobs?.boss.send(QUEUES.ratesNbu)
        if (!id) throw new Error('задача rates-nbu не поставлена')
        await vi.waitFor(
          async () =>
            expect((await jobs?.boss.getJobById(QUEUES.ratesNbu, id))?.state).toBe('completed'),
          { timeout: 30_000, interval: 250 },
        )
      }

      const tomorrow = shift(today, 1)
      await run()
      expect(requested.sort()).toEqual([`${tomorrow} EUR`, `${tomorrow} USD`])
      expect(await count()).toBe(before + 2)
      expect(await ratesOn(tomorrow, 'nbu')).toEqual({
        EUR: nbuRate('EUR', tomorrow).toFixed(6),
        USD: nbuRate('USD', tomorrow).toFixed(6),
      })

      requested.length = 0
      await run()
      expect(requested).toEqual([])
      expect(await count()).toBe(before + 2)

      // Строк seed в окне загрузки не осталось; итог канбана — по курсу НБУ на сегодня.
      const seedLeft = await h.owner
        .selectFrom('exchange_rate')
        .select('rate_date')
        .where('source', '=', 'seed')
        .where('rate_date', '>=', shift(today, -30))
        .execute()
      expect(seedLeft).toEqual([])
      const { stage, rateDate } = await column()
      expect(rateDate).toBe(today)
      expect(stage.totalUah).toBe(uahOf(stageDealsAfter, await ratesOn(today, 'nbu')))
    },
    SLOW,
  )
})
