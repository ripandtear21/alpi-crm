# Code story — crm-rates

Kind: epic · Epic: crm-rates · Language: ru

## Начало

У сделок ALPI суммы в EUR, UAH и USD. Колонка канбана показывала отдельную сумму по каждой валюте, а список сделок итогов не показывал совсем. Руководителю нужен один итог в гривнах по официальному курсу НБУ, как в Pipedrive. Эпик `crm-rates` (седьмой эпик реализации CRM: курсы НБУ и итоги сделок в гривнах) заменяет прежний эпик «Платежи WayForPay и курсы НБУ»: 2026-12-02 владелец решил, что WayForPay в CRM не делается. Сумма сделки по-прежнему хранится и показывается в своей валюте. За выходные и праздники берётся последний рабочий курс.

- Требование: [Эпик: курсы НБУ и итоги сделок в гривнах](spec.md#эпик-курсы-нбу-и-итоги-сделок-в-гривнах)

В эпике три тикета, по одному PR на тикет, и они шли тремя волнами по порядку номеров. Тикет 01 (PR #94) заводит таблицу курсов, загрузку из НБУ и фоновую задачу. Тикет 02 (PR #97) считает итоги в гривнах в канбане и списке сделок. Тикет 03 (PR #99) добавляет выдуманные курсы в `pnpm seed` и сквозной автотест сценария приёмки. Шаги взяты из историй PR, каждый читается по голове своего PR. Все три PR прошли проверку с вердиктом `VERIFIED` с первого раза. PR #99 на момент написания открыт: проверка пройдена, слияние ещё не выполнено.

## PR #94 · 01 — Курсы НБУ: таблица по датам и ежедневная загрузка фоновой задачей

### 1. Курс на дату: наибольший rate_date не позже даты

Code: `apps/api/src/rates/store.ts:53-64` · key lines: 54, 59, 60, 61
```ts
): Promise<RateOnDate | null> {
  if (currency === 'UAH') return { rate: 1, rateDate: date }
  const row = await db
    .selectFrom('exchange_rate')
    .select([sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('day'), 'rate'])
    .where('currency', '=', currency)
    .where('rate_date', '<=', date)
    .orderBy('rate_date', 'desc')
    .limit(1)
    .executeTakeFirst()
  return row ? { rate: Number(row.rate), rateDate: row.day } : null
}
```
- Что делает: берёт из таблицы `exchange_rate` последнюю строку валюты не позже даты. Суббота и воскресенье получают курс пятницы. UAH — всегда 1. Если строк нет — `null`.
- Почему здесь: правило «курс на дату D — строка с наибольшим `rate_date <= D`» записано в спецификации: выходные и праздники не требуют отдельного календаря. Дату «сегодня» функция не вычисляет — её передаёт вызывающий.
- Без него: в субботу и воскресенье курса бы не было, и итог в гривнах пропадал бы на выходных.
- Требование: [Done when](issues/01-nbu-rates-job.md#done-when), пункты 4 и 5
- Риски и пробелы test-ов: курс приходит числом JavaScript; шести знаков `numeric(18, 6)` для итогов хватает. Мутант `=` вместо `<=` ловят и тест выходных тикета 01, и шаг 4 приёмки тикета 03.

### 2. Окно догрузки: от отстающей валюты до завтра

Code: `apps/api/src/rates/load.ts:44-64` · key lines: 45, 47, 49, 53, 60
```ts
  const lastByCurrency = new Map(last.map((r) => [r.currency, r.day]))
  const starts = RATE_CURRENCIES.map((currency) => {
    const day = lastByCurrency.get(currency)
    return day === undefined ? addDays(options.today, -NBU_BACKFILL_DAYS) : addDays(day, 1)
  }).sort()
  const to = addDays(options.today, 1)

  const dates: IsoDate[] = []
  let saved = 0
  for (let date = starts[0] ?? to; date <= to; date = addDays(date, 1)) {
    const rates = await fetchNbuRates(date, {
      fetch: options.fetch,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    // Каждая дата — сразу в базу: повтор после сбоя продолжит с первой несохранённой.
    await saveRates(db, rates)
    dates.push(date)
    saved += rates.length
  }
  return { dates, saved }
```
- Что делает: начало окна — день после последней строки `nbu` той валюты, что отстаёт; если строк `nbu` у валюты нет — 30 дней назад. Конец — завтра. Каждая дата сохраняется сразу. Фоновая задача `rates-nbu` (очередь pg-boss) вызывает эту догрузку в 16:30 и в 09:00 по Киеву.
- Почему здесь: тикет задаёт окно «от последней строки `nbu` (или 30 дней назад) до завтра включительно». Строки `seed` в расчёт начала не входят, поэтому настоящая загрузка их перезаписывает. Выбор «отстающей валюты» в тикете не записан: так, если на завтра пришёл только EUR, следующий запуск запросит завтра снова.
- Без него: после сбоя повтор начинал бы с 30 дней назад или пропускал бы даты, а выдуманные курсы seed оставались бы вместо настоящих.
- Требование: [Done when](issues/01-nbu-rates-job.md#done-when), пункт 3
- Риски и пробелы test-ов: настоящий НБУ тесты не вызывают — ответ подменяется. Срабатывание по cron в тестах не проверяется. Если задача не работала долго, окно будет длинным: каждая дата — два запроса подряд, срок задачи — 30 минут.

## PR #97 · 02 — Итоги канбана и списка сделок в гривнах по курсу НБУ

### 3. Итог в гривнах: два курса и точное округление до копеек

Code: `apps/api/src/deals/board.ts:574-604` · key lines: 577, 578, 599, 600, 602, 603
```ts
async function uahRates(ctx: Pick<DealContext, 'db'>, today: IsoDate): Promise<UahRates | null> {
  const eur = await rateOn(ctx.db, 'EUR', today)
  const usd = await rateOn(ctx.db, 'USD', today)
  if (!eur || !usd) return null
  const rateDate = eur.rateDate.localeCompare(usd.rateDate) <= 0 ? eur.rateDate : usd.rateDate
  return { EUR: eur.rate, USD: usd.rate, rateDate }
}

/** Десятичная строка базы («1250.10», «-3.5») — целое в единицах 10^-scale. */
function scaled(value: string, scale: number): bigint {
  const negative = value.startsWith('-')
  const [whole = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.')
  const units = BigInt(whole + fraction.padEnd(scale, '0').slice(0, scale))
  return negative ? -units : units
}

/**
 * Итог в гривнах: Σ сумма валюты × курс, округление до копеек один раз в конце (половина
 * копейки — от нуля). Целые числа: копейки × миллионные доли курса (numeric(18,6)), без ошибок
 * двоичных дробей. `sums` — суммы по валютам строками базы.
 */
function uahTotal(sums: readonly (readonly [DealCurrency, string])[], rates: UahRates): number {
  const MICRO = 1_000_000n
  let total = 0n
  for (const [currency, sum] of sums) {
    const rate = currency === 'UAH' ? MICRO : BigInt(Math.round(rates[currency] * 1e6))
    total += scaled(sum, 2) * rate
  }
  const half = total < 0n ? -MICRO / 2n : MICRO / 2n
  return Number((total + half) / MICRO) / 100
}
```
- Что делает: берёт курсы EUR и USD на «сегодня» через `rateOn` из тикета 01. Если нет хотя бы одного курса, итог не считается. Суммы по валютам из базы перемножаются на курсы в целых числах (копейки × миллионные доли курса), результат округляется до копеек один раз, в конце.
- Почему здесь: спецификация задаёт формулу `Σ sums[валюта] × курс(валюта, сегодня)` с округлением в конце и запрещает подзапрос курса для каждой сделки. «Сегодня» считает обработчик маршрута в часовом поясе проекта (`projectToday`), а не база. Почему при одном недостающем курсе итога нет совсем и почему `rateDate` — более ранняя из двух дат, не записано: это решение тикета.
- Без него: в двоичных дробях 70183.165 округлилось бы до 70183.16, а не до 70183.17.
- Требование: [Done when](issues/02-uah-totals-kanban-list.md#done-when), пункты 1 и 2
- Риски и пробелы test-ов: тест «курс есть только у EUR» проверяет, что итога нет, а при разошедшихся датах `rateDate` — более ранняя. Тест подменяет только `Date`; около полуночи по Киеву итог идёт по курсу киевской даты.

### 4. Итог списка: тот же расчёт по фильтру и охвату выдачи

Code: `apps/api/src/deals/board.ts:673-703` · key lines: 678, 686, 687, 690, 697
```ts
export async function dealTotals(
  c: Ctx,
  ctx: DealContext,
  today: IsoDate,
): Promise<Result<DealTotals>> {
  const filters = await readFilters(c, ctx)
  if (!filters.ok) return filters
  // Тот же расчёт, что у колонки канбана: суммы по валютам в базе, курс — один на все сделки.
  const rows = await ctx.db
    .selectFrom('deal')
    .select('deal.currency')
    .select(sql<string>`count(*)`.as('count'))
    .select(sql<string>`sum(deal.amount)`.as('sum'))
    .where((eb) => dealsWhere(eb, ctx, filters.value, undefined))
    .groupBy('deal.currency')
    .orderBy('deal.currency')
    .execute()
  const rates = await uahRates(ctx, today)
  const totals: DealTotals = { count: 0, sums: {}, rateDate: rates?.rateDate ?? null }
  for (const row of rows) {
    totals.count += Number(row.count)
    totals.sums[row.currency as DealCurrency] = Number(row.sum)
  }
  if (rates) {
    totals.totalUah = uahTotal(
      rows.map((row) => [row.currency as DealCurrency, row.sum] as const),
      rates,
    )
  }
  return ok(totals)
}
```
- Что делает: `GET /v1/deals/totals` читает те же параметры, что выдача списка (`readFilters`), и отбирает сделки тем же `dealsWhere`: охват роли, корзина, слитые сделки, фильтр. Суммы считаются по всем сделкам фильтра, а не по загруженной странице. Колонки канбана получают `totalUah` тем же `uahTotal` в `pipelineAggregates`.
- Почему здесь: тикет просит отдельный запрос рядом со счётчиком списка с фильтром и охватом `GET /v1/deals`.
- Без него: итог списка нельзя было бы посчитать на клиенте: на экране только первая страница.
- Требование: [Done when](issues/02-uah-totals-kanban-list.md#done-when), пункты 4 и 5
- Риски и пробелы test-ов: мутант «охват `all` вместо охвата роли» в строке 686 роняет тест «менеджер "свои"». Маршрут работает только по сессии и в OpenAPI не описан. Список по умолчанию запрашивает сделки любого статуса, а колонка канбана — только открытые: итоги совпадают лишь при фильтре «Статус = Відкрита».

### 5. Экран: «≈ N ₴» с подсказкой или суммы по валютам с пометкой

Code: `apps/web/src/routes/deals/list/uah-total.tsx:24-50` · key lines: 29, 35, 39, 45, 47
```tsx
export function UahTotal({ sums, totalUah, rateDate }: UahTotalProps) {
  const { t, i18n } = useTranslation('deals')
  const bySum = Object.entries(sums).map(
    ([currency, amount]) => [currency, formatMoney(amount ?? 0, currency, i18n.language)] as const,
  )
  if (totalUah === undefined || rateDate === null) {
    return (
      <>
        {bySum.map(([currency, text]) => (
          <span key={currency}>{text}</span>
        ))}
        <span className="uah-total__no-rate">{t('totals.noRate')}</span>
      </>
    )
  }
  const hint = [
    ...bySum.map(([, text]) => text),
    t('totals.rate', { date: formatRateDate(rateDate) }),
  ].join(' · ')
  // Подсказка — title для мыши и тот же текст скрыто для скринридера (title он читает не всегда).
  return (
    <span className="uah-total" title={hint}>
      {t('totals.uah', { amount: formatMoney(totalUah, 'UAH', i18n.language) })}
      <span className="visually-hidden"> ({hint})</span>
    </span>
  )
}
```
- Что делает: один компонент для шапки колонки канбана и строки итогов списка. С курсом — «≈ N ₴» и подсказка: суммы по валютам и «курс НБУ на ДД.ММ.РРРР». Без курса — суммы по валютам, как раньше, и «курс НБУ недоступний».
- Почему здесь: тикет разрешает подсказку через `title` или всплывающее окно; отдельного компонента подсказки в `apps/web/src/ui` нет. Файл лежит в `list/`, потому что тикет называет `apps/web/src/routes/deals/list/**`.
- Без него: два экрана показывали бы итог по-разному.
- Требование: [Done when](issues/02-uah-totals-kanban-list.md#done-when), пункт 6
- Риски и пробелы test-ов: тесты проверяют текст и атрибут `title`. Как подсказка выглядит при наведении, автотест не проверяет.

## PR #99 · 03 — Приёмка: тестовые курсы в pnpm seed, итоги в гривнах в канбане и списке

### 6. Курсы seed не трогают строки nbu, сброс удаляет только seed

Code: `apps/api/src/seed/rates.ts:71-99` · key lines: 83, 86, 96
```ts
export async function writeSeedRates(
  db: Kysely<Database>,
  rates: readonly SeedRate[],
): Promise<number> {
  if (rates.length === 0) return 0
  const inserted = await db
    .insertInto('exchange_rate')
    .values(
      rates.map((r) => ({
        rate_date: r.rateDate,
        currency: r.currency,
        rate: r.rate,
        source: 'seed' as const,
      })),
    )
    .onConflict((oc) => oc.columns(['rate_date', 'currency']).doNothing())
    .returning('currency')
    .execute()
  return inserted.length
}

/** Удаляет все строки `source = 'seed'`; строки 'nbu' остаются. Возвращает число удалённых. */
export async function resetSeedRates(db: Kysely<Database>): Promise<number> {
  const result = await db
    .deleteFrom('exchange_rate')
    .where('source', '=', 'seed')
    .executeTakeFirst()
  return Number(result.numDeletedRows)
}
```
- Что делает: `pnpm seed` пишет выдуманные курсы EUR и USD на будни последних 30 дней с `source = 'seed'`, только там, где на ту же дату и валюту строки ещё нет. `--reset` удаляет только строки `seed`. Субботы и воскресенья пропущены, чтобы на стенде работало правило выходных.
- Почему здесь: тикет требует «только на даты, где курса ещё нет (строки `nbu` не трогает)» и «`--reset` удаляет строки `source = 'seed'`». Без курсов стенд показывал бы «курс НБУ недоступний», пока задача `rates-nbu` не сходит в НБУ.
- Без него: seed затёр бы настоящий курс НБУ выдуманным, а `--reset` удалил бы загруженные курсы.
- Требование: [Done when](issues/03-seed-and-acceptance.md#done-when), пункт 1
- Риски и пробелы test-ов: функции работают служебной ролью: у роли приложения нет права `delete` на `exchange_rate`. Праздники НБУ seed не пропускает — на стенде праздник получит выдуманный курс.

### 7. Приёмка: суббота на настоящем API

Code: `apps/api/src/acceptance/crm-rates.acceptance.test.ts:360-386` · key lines: 370, 373, 379, 380
```ts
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
      expect(stage.totalUah).toBe(uahOf(await stageDeals(), fridayRates))
      expect(totals.rateDate).toBe(friday)
      expect(totals.totalUah).toBe(stage.totalUah)
    } finally {
      vi.useRealTimers()
    }
  })
```
- Что делает: переводит часы процесса на полдень последней субботы и спрашивает настоящий API: агрегаты канбана и итог списка. Ожидаемый итог тест считает сам — сделки этапа из выдачи `GET /v1/deals`, курс пятницы из строки `exchange_rate`, гривны целыми копейками. Это шаг 4 из пяти шагов автотеста приёмки на данных `runSeed`.
- Почему здесь: тикет требует автотест сценария приёмки на настоящем API и embedded PostgreSQL, шаг 4 — «Дата «сегодня» — суббота: итог по курсу пятницы». «Сегодня» считает обработчик маршрута, поэтому подменяются часы, а не параметр.
- Без него: замена правила выходных на «курс ровно на дату» прошла бы незамеченной. Мутант это показал: шаг 4 красный (`expected null to be '2026-11-27'`), остальные шаги зелёные.
- Требование: [Done when](issues/03-seed-and-acceptance.md#done-when), пункты 2 и 4
- Риски и пробелы test-ов: сессия входа создана в «будущем» относительно поддельных часов; API её принимает, но отдельно это не проверялось. Проверка PR #99 отметила: «сегодня» теста и `runSeed` считаются двумя вызовами `new Date()`, и у полуночи по Киеву шаг 1 может не найти курс seed.

## 8. Стыки между Ticket-ами

Тикет 01 даёт остальным таблицу курсов и функцию «курс на дату». Тикет 02 строит на ней итоги и маршруты, тикет 03 — выдуманные курсы стенда и автотест сценария приёмки поверх маршрутов тикета 02. Одна передача не доделана: ручной шаг 2 сценария приёмки в `spec.md` не совпадает с тем, как считают итоги.

- 01 → 02: функция `rateOn` (последний курс не позже даты, UAH — 1) и `todayIn` (дата в часовом поясе) — итог в гривнах `uahRates`/`uahTotal` и «сегодня» обработчика маршрута · done: yes
- 01 → 03: таблица `exchange_rate` со столбцом `source` (`nbu`/`seed`) и загрузка, которая считает окно только по строкам `nbu` и перезаписывает строки `seed` — курсы `pnpm seed` и их сброс `--reset` · done: yes
- 01 → 03: задача `rates-nbu` с подставным `ratesFetch` — шаг 5 приёмки: после курсов по сегодня задача запрашивает только завтра · done: yes
- 02 → 03: `totalUah` и `rateDate` в `GET /v1/pipelines/:id/aggregates` и маршрут `GET /v1/deals/totals` — шаги 1–4 автотеста приёмки и прогон экранов `pnpm e2e` · done: yes
- 02 → 03: ручной шаг 2 «итог списка с фильтром «Етап = …» совпадает с колонкой канбана» · done: no — колонка считает только открытые сделки, а список по умолчанию берёт сделки любого статуса; нужен ещё фильтр «Статус = Відкрита». Автотест и e2e используют оба условия, `spec.md` не исправлен (его нет в списке файлов тикета 03), расхождение записано в «Результат» тикета 03

## Итог

Фоновая задача `rates-nbu` дважды в день догружает официальные курсы EUR и USD из НБУ в таблицу `exchange_rate` по датам. Колонка канбана и список сделок по текущему фильтру показывают «≈ N ₴» с подсказкой: суммы по валютам и дата курса. За выходные берётся курс пятницы. Без курса остаются суммы по валютам с пометкой «курс НБУ недоступний». `pnpm seed` кладёт выдуманные курсы на будни, и стенд показывает итоги сразу.

Главные решения: курс на дату — последняя строка не позже даты, без календаря праздников; все сделки считаются по курсу одной даты «сегодня» в часовом поясе проекта, без подзапроса на каждую сделку; итог считается целыми числами и округляется до копеек один раз; итог списка — по всем сделкам фильтра и охвату роли; таблица курсов общая для проектов, без `project_id` и RLS; курсы seed помечены `source = 'seed'` и уступают настоящим.

Остались долги: маршруты итогов не описаны в OpenAPI; праздники НБУ seed не пропускает; «сегодня» теста приёмки и `runSeed` считаются двумя вызовами часов; вид подсказки при наведении автотест не проверяет; шаг 2 ручной приёмки в `spec.md` требует уточнения фильтра статуса. Решено без владельца и ждёт подтверждения: курс на сегодня для всех сделок, в том числе закрытых в прошлом; только EUR и USD; расписание 16:30 и 09:00 по Киеву; курсы не отдаются через `/v1`.

## Проверка

Эпик целиком проверяет тикет 03. Автотест `apps/api/src/acceptance/crm-rates.acceptance.test.ts` проходит пять шагов сценария приёмки на настоящем API, embedded PostgreSQL и данных `runSeed`. `pnpm vitest run apps/api/src/seed/rates.test.ts apps/api/src/acceptance/crm-rates.acceptance.test.ts apps/api/src/cli/seed.test.ts` — exit 0, 30 тестов. `pnpm e2e e2e/crm-rates-acceptance.spec.ts` — exit 0, 2 теста. `pnpm verify` — exit 0, 1632 теста. Мутант «курс ровно на дату» в `apps/api/src/rates/store.ts:59` — exit 1, красный только шаг 4. Тикеты 01 и 02 проверены своими тестами и мутантами: `pnpm verify` — exit 0, 1609 тестов (тикет 01); `pnpm test` — exit 0, 1621 тест (тикет 02).

Каждый PR эпика прошёл проверку с вердиктом `VERIFIED`, глубина low. Проверяющие не запускали настоящий НБУ, срабатывание по cron, приёмку с подменённым «сегодня» (суббота, понедельник, смена месяца) и вид подсказки при наведении. Ручную приёмку владельцем на `pnpm seed` эта история не фиксирует: пункт тикета 03 не отмечен.

## Проверить себя

1. Почему в субботу итог в гривнах есть, хотя НБУ на субботу в seed курса не публикует?
   - Ответ: `rateOn` берёт строку с наибольшим `rate_date` не позже даты, то есть курс пятницы. Seed пишет курсы только на будни, поэтому шаг 4 приёмки проверяет именно это правило.
   - Строки: `apps/api/src/rates/store.ts:53-64`, `apps/api/src/acceptance/crm-rates.acceptance.test.ts:360-386`
2. Что будет со строкой `nbu`, если запустить `pnpm seed` после настоящей загрузки, а потом `pnpm seed --reset`?
   - Ответ: ничего. Запись seed — `on conflict do nothing` по дате и валюте, сброс удаляет только `source = 'seed'`. Обратное тоже верно: загрузка считает окно только по строкам `nbu` и перезаписывает строки seed.
   - Строки: `apps/api/src/seed/rates.ts:71-99`, `apps/api/src/rates/load.ts:44-49`
3. Почему итог считается целыми числами, и почему при отсутствии курса USD нет итога даже у колонки только с EUR-сделками?
   - Ответ: в двоичных дробях половина копейки может округлиться вниз; целые копейки × миллионные доли курса и одно округление в конце дают точный результат. `uahRates` возвращает `null` без любого из двух курсов, и тогда `totalUah` не получает ни один этап — у всех колонок одно правило.
   - Строки: `apps/api/src/deals/board.ts:574-604`
