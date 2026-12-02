# Code story — crm-rates 03: Приёмка: тестовые курсы в pnpm seed, итоги в гривнах в канбане и списке

Kind: pr · Epic: crm-rates · Ticket: 03 · PR: - · Language: ru

## 1. Что было не так

Тикеты 01 и 02 добавили курсы НБУ и итоги в гривнах. Но на стенде `pnpm seed` курсов не было, пока фоновая задача не сходит в НБУ. Поэтому канбан и список показывали только суммы по валютам с пометкой «курс НБУ недоступний», и владелец не мог пройти приёмку. Сквозного автотеста сценария приёмки эпика тоже не было.
- Требование: [Что сделать](../issues/03-seed-and-acceptance.md#что-сделать), [Приёмка владельцем](../spec.md#приёмка-владельцем)

## 2. План курсов seed: только будни, курс зависит только от даты

Code: `apps/api/src/seed/rates.ts:38-65` · key lines: 42, 59, 61
```ts
function seedRate(currency: RateCurrency, date: IsoDate): number {
  const { base, spread, step } = SEED_BASE[currency]
  const day = Date.parse(`${date}T00:00:00Z`) / 86_400_000
  // Целое в десятитысячных, деление одно: без хвоста двоичной дроби (48.598, не 48.598000…01).
  return (base * 10_000 + ((day * step) % spread)) / 10_000
}

/** Суббота или воскресенье (полночь UTC: день недели календарной даты). */
function isWeekend(date: IsoDate): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  return day === 0 || day === 6
}

/**
 * Курсы seed на будние дни последних SEED_RATE_DAYS дней до `today` включительно — для EUR и
 * USD. Детерминированы: та же дата — тот же курс; соседние будни — разные курсы.
 */
export function planSeedRates(today: IsoDate): SeedRate[] {
  const rates: SeedRate[] = []
  for (let back = SEED_RATE_DAYS - 1; back >= 0; back--) {
    const rateDate = addDays(today, -back)
    if (isWeekend(rateDate)) continue
    for (const currency of RATE_CURRENCIES) {
      rates.push({ rateDate, currency, rate: seedRate(currency, rateDate) })
    }
  }
  return rates
}
```
- Что делает: строит курсы EUR и USD на будние дни последних 30 календарных дней до «сегодня» включительно. Курс — около 48 для EUR и около 41 для USD, с четырьмя знаками; он зависит только от даты, поэтому у соседних будней курсы разные.
- Почему здесь: тикет требует курсы «без субботы и воскресенья — чтобы на стенде работало правило выходных»; папка `apps/api/src/seed/` названа в списке файлов тикета. Почему курс зависит только от даты, а не от случайного зерна seed, не записано: это решение тикета — повторный seed через день не меняет курсы старых дат.
- Без него: при курсах на каждый день правило «последний курс не позже даты» на стенде ничего бы не проверяло — суббота получала бы свой курс.
- Требование: [Что сделать](../issues/03-seed-and-acceptance.md#что-сделать), пункт 1
- Риски и пробелы test-ов: праздники НБУ seed не пропускает — на стенде праздник получит выдуманный курс. Тест плана проверяет одну дату «сегодня» (среда 2 декабря 2026).

## 3. Запись не трогает строки nbu, сброс удаляет только seed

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
- Что делает: пишет строки с `source = 'seed'` только там, где на ту же дату и валюту строки ещё нет, и возвращает число новых строк. Сброс удаляет только строки `seed`.
- Почему здесь: тикет требует «только на даты, где курса ещё нет (строки `nbu` не трогает)» и «`--reset` удаляет строки `source = 'seed'`» — договор «удалить только созданное этой командой» из `apps/api/src/cli/seed.ts`.
- Без него: seed затёр бы настоящий курс НБУ выдуманным, а `--reset` удалил бы загруженные курсы.
- Требование: [Done when](../issues/03-seed-and-acceptance.md#done-when), пункт 1
- Риски и пробелы test-ов: функции работают служебной ролью (владелец таблиц): у роли приложения нет права `delete` на `exchange_rate`. Строка `seed`, которую seed записал раньше, повторным запуском не обновляется — у неё тот же курс, потому что курс зависит только от даты.

## 4. runSeed пишет курсы по «сегодня» Киева

Code: `apps/api/src/cli/seed.ts:254-259` · key lines: 255, 257
```ts
  // Курсы — по «сегодня» Киева (часовой пояс проектов seed): итоги в гривнах работают сразу.
  const rates = await writeSeedRates(
    deps.serviceDb,
    planSeedRates(todayIn('Europe/Kyiv', deps.now ?? new Date())),
  )
  out.log(`Тестовые курсы НБУ (EUR, USD): создано ${rates}`)
```
- Что делает: после проверки «чужой проект с тем же кодом», до пользователей и проектов, записывает курсы seed на «сегодня» по Киеву. Часы берутся из `deps.now`, как у плана seed. Ветка `--reset` вызывает `resetSeedRates` и печатает число удалённых (`apps/api/src/cli/seed.ts:219-221`).
- Почему здесь: тикет называет `apps/api/src/cli/seed.ts` среди своих файлов; почему курсы пишутся до проектов, не записано.
- Без него: стенд e2e и ручная приёмка не видят итогов в гривнах, пока задача `rates-nbu` не сходит в НБУ.
- Требование: [Что сделать](../issues/03-seed-and-acceptance.md#что-сделать), пункт 1
- Риски и пробелы test-ов: часовой пояс `Europe/Kyiv` задан строкой, а не взят из `project.timezone`: проекты seed используют его по умолчанию, приёмка это проверяет (`expect(project.timezone).toBe(KYIV)`).

## 5. Приёмка: суббота на настоящем API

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
- Что делает: переводит часы процесса на полдень последней субботы и спрашивает настоящий API: агрегаты канбана и итог списка. Ожидаемый итог тест считает сам — сделки этапа из выдачи `GET /v1/deals`, курс пятницы из строки `exchange_rate`, гривны целыми копейками.
- Почему здесь: тикет требует автотест пяти шагов «на настоящем API и embedded PostgreSQL с данными `runSeed`», шаг 4 — «Дата «сегодня» — суббота: итог по курсу пятницы». Спецификация требует, чтобы «сегодня» считал API в часовом поясе проекта, — поэтому подменяются часы, а не параметр.
- Без него: замена правила выходных на «курс ровно на дату» прошла бы незамеченной. Мутант это показал: шаг 4 красный (`expected null to be '2026-11-27'`), остальные шаги зелёные.
- Требование: [Done when](../issues/03-seed-and-acceptance.md#done-when), пункты 2 и 4
- Риски и пробелы test-ов: суббота — прошедшая, сделки — текущие; это не влияет на итог, который считается по одному курсу для всех сделок. Сессия входа создана в «будущем» относительно поддельных часов; API её принимает (шаг зелёный), но отдельно это не проверялось — если проверку сессии ужесточат, шаг 4 упадёт на входе, а не на итоге.

## 6. Что сознательно не меняли

`.scratch/crm-rates/spec.md` не правили: его нет в списке файлов тикета. Расхождение шага 2 ручной приёмки (нужен ещё фильтр «Статус = Відкрита») записано в «Результат» тикета. Стенд e2e (`e2e/support/stack.ts`) не меняли: он уже вызывает `runSeed`, и курсы приходят вместе с остальными данными.

## 7. Как проверено

`pnpm vitest run apps/api/src/seed/rates.test.ts apps/api/src/acceptance/crm-rates.acceptance.test.ts apps/api/src/cli/seed.test.ts` — exit 0, 30 тестов. `pnpm e2e e2e/crm-rates-acceptance.spec.ts` — exit 0, 2 теста. `gate fast` (lint и typecheck) — exit 0. Мутант «курс ровно на дату» в `apps/api/src/rates/store.ts:59` — exit 1, красный только шаг 4.

## Проверить себя

1. Почему seed пишет курсы только на будни?
   - Ответ: иначе у субботы был бы свой курс, и правило «последний курс не позже даты» на стенде и в шаге 4 приёмки ничего бы не проверяло.
   - Строки: `apps/api/src/seed/rates.ts:55-65`
2. Что будет со строкой `nbu`, если seed запустить после настоящей загрузки, и что с ней сделает `--reset`?
   - Ответ: ничего в обоих случаях. Запись — `on conflict do nothing` по дате и валюте, сброс удаляет только `source = 'seed'`.
   - Строки: `apps/api/src/seed/rates.ts:86-96`
3. Почему шаг 4 подменяет часы процесса, а не передаёт дату в функцию итогов?
   - Ответ: «сегодня» считает сам обработчик маршрута в часовом поясе проекта. Чтобы проверить настоящий API, тест подменяет `Date`, и только его: таймеры и сеть остаются настоящими.
   - Строки: `apps/api/src/acceptance/crm-rates.acceptance.test.ts:372-385`

## 8. Что нашёл review и что осталось

> VERIFIED
> Consider: apps/api/src/acceptance/crm-rates.acceptance.test.ts:269 [low] — «сегодня» теста и runSeed считаются двумя вызовами new Date(): у полуночи по Киеву (воскресенье → понедельник) шаг 1 может не найти курс seed; исправление — один today, переданный в seed через deps.now.
> Noted: none
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 72053
> Could not verify: приёмка с подменённым «сегодня» (суббота, понедельник, смена месяца) не прогонялась; устойчивость к дате выведена из чтения кода.

Code: `apps/api/src/acceptance/crm-rates.acceptance.test.ts:269-269` · key lines: 269

```ts
    today = dateIn(KYIV, new Date())
```
