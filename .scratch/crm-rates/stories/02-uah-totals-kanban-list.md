# Code story — crm-rates 02: Итоги канбана и списка сделок в гривнах по курсу НБУ

Kind: pr · Epic: crm-rates · Ticket: 02 · PR: - · Language: ru

## 1. Что было не так

Колонка канбана показывала отдельную сумму по каждой валюте, а список сделок итогов не показывал совсем. Руководителю нужен один итог в гривнах по курсу НБУ. Курсы по датам уже сохраняет тикет 01: функции `rateOn` и `todayIn`. Тикет 02 добавляет итог в гривнах в агрегаты канбана, отдельный запрос итога списка и вывод «≈ N ₴» с подсказкой на обоих экранах.
- Требование: [Что сделать](../issues/02-uah-totals-kanban-list.md#что-сделать), [Итоги](../spec.md#итоги)

## 2. «Сегодня» — дата в часовом поясе проекта, её считает обработчик маршрута

Code: `apps/api/src/deals/deals.ts:1443-1452` · key lines: 1448, 1449
```ts
export function pipelineAggregatesRoutes() {
  return new Hono<PermissionsEnv>().get(
    '/:id/aggregates',
    requirePermission('deals', 'view'),
    async (c) => {
      const ctx = await dealContext(c)
      return respond(c, await dealAggregates(c, ctx, c.req.param('id'), await projectToday(ctx)))
    },
  )
}
```
- Что делает: обработчик читает `project.timezone` через `projectToday` (`apps/api/src/deals/board.ts:553-560`), получает дату по `todayIn` и передаёт её параметром в расчёт агрегатов. Так же устроен маршрут `GET /v1/deals/totals` в `apps/api/src/deals/list-routes.ts`.
- Почему здесь: спецификация и тикет требуют, чтобы «сегодня» считал обработчик маршрута в часовом поясе проекта, а не `current_date` базы. Так тест может подменить часы.
- Без него: около полуночи по Киеву итог брал бы курс соседнего дня по UTC.
- Требование: [Что сделать](../issues/02-uah-totals-kanban-list.md#что-сделать), абзац «Сегодня»
- Риски и пробелы test-ов: тест подменяет только `Date` (`vi.useFakeTimers({ toFake: ['Date'] })`). Воскресенье 23:30 по UTC уже понедельник по Киеву, и итог идёт по курсу понедельника. Чтение часового пояса — лишний запрос к `project` на каждый вызов агрегатов.

## 3. Итог в гривнах: два курса и точное округление до копеек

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
- Что делает: берёт курсы EUR и USD на «сегодня» через `rateOn` (последний курс не позже даты). Если нет хотя бы одного курса, итог не считается. Суммы по валютам из базы перемножаются на курсы в целых числах (копейки × миллионные доли курса), и результат округляется до копеек один раз, в конце.
- Почему здесь: спецификация задаёт формулу `Σ sums[валюта] × курс(валюта, сегодня)` с округлением до копеек в конце и запрещает подзапрос курса для каждой сделки. Почему при одном недостающем курсе итога нет совсем и почему `rateDate` — более ранняя из двух дат, не записано: это решение тикета, оно описано в комментарии `board.ts:569-573`.
- Без него: в двоичных дробях 70183.165 округлилось бы до 70183.16, а не до 70183.17. Тест «суббота» ловит это на курсе понедельника.
- Требование: [Done when](../issues/02-uah-totals-kanban-list.md#done-when), пункты 1 и 2
- Риски и пробелы test-ов: тест «курс есть только у EUR» проверяет, что итога нет, а при разошедшихся датах `rateDate` — более ранняя. Курс приходит из `rateOn` числом JavaScript; шести знаков `numeric(18,6)` хватает, чтобы `Math.round(rate * 1e6)` вернул точное целое.

## 4. Колонки канбана: totalUah этапа и общий rateDate

Code: `apps/api/src/deals/board.ts:627-644` · key lines: 627, 636, 638, 640, 643
```ts
  const rates = await uahRates(ctx, today)
  const stages = new Map<string, StageAggregate>()
  const exact = new Map<string, [DealCurrency, string][]>()
  for (const row of rows) {
    const currency = row.currency as DealCurrency
    const stage = stages.get(row.stage_id) ?? { stageId: row.stage_id, count: 0, sums: {} }
    stage.count += Number(row.count)
    stage.sums[currency] = Number(row.sum)
    stages.set(row.stage_id, stage)
    exact.set(row.stage_id, [...(exact.get(row.stage_id) ?? []), [currency, row.sum]])
  }
  if (rates) {
    for (const stage of stages.values()) {
      stage.totalUah = uahTotal(exact.get(stage.stageId) ?? [], rates)
    }
  }
  return { stages: [...stages.values()], rateDate: rates?.rateDate ?? null }
}
```
- Что делает: `sums` остаются числами, как раньше. Для расчёта в гривнах суммы этапа хранятся отдельно строками базы. Если курсы есть, каждый этап получает `totalUah`; `rateDate` один на весь ответ, `null` — курсов нет, и тогда `totalUah` нет ни у одного этапа.
- Почему здесь: тикет называет `pipelineAggregates` (`board.ts`) и требует, чтобы суммы по валютам считала база, а API только умножал их на два курса.
- Без него: экран не получил бы итог в гривнах и дату курса для подсказки.
- Требование: [Done when](../issues/02-uah-totals-kanban-list.md#done-when), пункты 1 и 3
- Риски и пробелы test-ов: прежние тесты агрегатов сравнивают только `count` и `sums` и не изменились; другие файлы, где сравнивается весь этап (`apps/api/src/merge/deal-merge.test.ts`), работают без курсов, и `totalUah` там нет.

## 5. Итог списка: тот же расчёт по фильтру и охвату выдачи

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
- Что делает: `GET /v1/deals/totals` читает те же параметры, что выдача и счётчик (`readFilters`), и отбирает сделки тем же `dealsWhere`: охват роли, корзина, слитые сделки, фильтр. Суммы считаются по всем сделкам фильтра, а не по загруженной странице.
- Почему здесь: тикет просит отдельный запрос рядом со счётчиком (`list-routes.ts`) с фильтром и охватом `GET /v1/deals`.
- Без него: итог списка нельзя было бы посчитать на клиенте: на экране только первая страница.
- Требование: [Done when](../issues/02-uah-totals-kanban-list.md#done-when), пункты 4 и 5
- Риски и пробелы test-ов: мутант «охват `all` вместо охвата роли» в строке 686 проверен один раз — падает тест «менеджер "свои"» (раздел «Результат» тикета). Маршрут работает только по сессии и в OpenAPI не описан, как и счётчик.

## 6. Экран: «≈ N ₴» с подсказкой или суммы по валютам с пометкой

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
- Что делает: один компонент для шапки колонки канбана (`kanban-page.tsx`) и строки итогов списка (`DealTotalsRow` в `deals-list-page.tsx`). С курсом — «≈ N ₴» и подсказка: суммы по валютам и «курс НБУ на ДД.ММ.РРРР». Без курса — суммы по валютам, как раньше, и «курс НБУ недоступний».
- Почему здесь: тикет разрешает подсказку через `title` или всплывающее окно; отдельного компонента подсказки в `apps/web/src/ui` нет. Файл лежит в `list/`, потому что тикет называет `apps/web/src/routes/deals/list/**`.
- Без него: два экрана показывали бы итог по-разному.
- Требование: [Done when](../issues/02-uah-totals-kanban-list.md#done-when), пункт 6
- Риски и пробелы test-ов: тесты проверяют текст и атрибут `title`. Как подсказка выглядит при наведении, автотест не проверяет.

## 7. Что сознательно не меняли

Схему OpenAPI не описывали. Маршруты агрегатов и итога списка работают только по сессии и в `/v1/openapi.json` не входят, а спецификация говорит: «Курсы не отдаются через /v1». Так решил оркестратор при раннем ревью. Подставной API канбана `apps/web/src/routes/deals/fake-deals-api.ts` лежит вне списка файлов тикета; правку тоже принял оркестратор.

## 8. Как проверено

`pnpm vitest run apps/api/src/deals/board.test.ts` — exit 0, 22 теста. `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/list/lists.test.tsx` — exit 0, 48 тестов. `pnpm test` — exit 0, 1621 тест; `gate fast` (lint и typecheck) — exit 0. Мутант охвата в `apps/api/src/deals/board.ts:686` — exit 1, красный тест «менеджер "свои"». Ещё восемь мутантов самопроверки (округление без половины копейки, обратные условия `if (rates)` в агрегатах и итоге списка, «сегодня» по UTC, итог при одном курсе, поздняя из двух дат курса, курс UAH, обратное условие в `UahTotal`) — каждый красит хотя бы один тест.

## Проверить себя

1. Почему итог считается в целых числах, а не умножением `Number` на курс?
   - Ответ: в двоичных дробях половина копейки (например, 70183.165) может округлиться вниз. Целые копейки × миллионные доли курса и округление один раз в конце дают точную половину и округляют её от нуля.
   - Строки: `apps/api/src/deals/board.ts:595-604`
2. Что делает итог списка, если у роли охват «свои», и где это задано?
   - Ответ: итог берёт тот же `dealsWhere`, что выдача списка, поэтому сделки вне охвата роли не входят ни в число, ни в суммы.
   - Строки: `apps/api/src/deals/board.ts:678-689`
3. Почему при отсутствии курса USD нет итога даже у этапа, где только EUR-сделки?
   - Ответ: `uahRates` возвращает `null`, если нет хотя бы одного курса. Тогда `rateDate` в ответе — `null`, и `totalUah` не получает ни один этап. На экране у всех колонок одно правило: суммы по валютам и пометка.
   - Строки: `apps/api/src/deals/board.ts:574-580`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] номера строк тестов в отчёте исполнителя смещены после e6ca6ef (board.test.ts: пункты 1–3 — 319, 334, 345; охват «свои» — 387), тесты совпадают; [low] apps/web/src/routes/deals/list/fake-lists-api.ts — подставной count держит pageSize = MAX_SAFE_INTEGER на время await, параллельный запрос страницы может получить «бесконечную» страницу (долг тестового двойника, не продукта); [low] fake-lists-api.ts — подставной итог округляет числами с плавающей точкой (раннее ревью).
> Не проверено: вид подсказки title при наведении; канбан с ненулевым итогом на данных сида (все открытые сделки по 0 €).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 92776
> Could not verify: вид подсказки title при наведении (Playwright её не снимает; текст атрибута прочитан). Could not verify: канбан с ненулевым итогом — открытые сделки сида по 0 €, в шапках «≈ 0 ₴».
