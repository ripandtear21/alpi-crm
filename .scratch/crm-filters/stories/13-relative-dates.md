# Code story — crm-filters 13: Относительные даты как в Pipedrive, часовой пояс проекта и «час неактивності»

Kind: pr · Epic: crm-filters · Ticket: 13 · PR: - · Language: ru

## 1. Что было не так

Значение условия по дате было только моментом ISO: клиент сам переводил день в полночь своего пояса. Сохранённый фильтр «створено сьогодні» завтра показывал вчерашние сделки, а ключ API не мог попросить «сегодня» вовсе. В построителе фильтра не было часового пояса проекта, и не было «часу неактивності» этапа для встроенного фильтра «Застояні». Владелец решил: все относительные даты Pipedrive, считаются в поясе проекта в момент запроса; формат — часть контракта `/v1`, поэтому записан в ADR 0007.
- Требование: [Что сделать](../issues/13-relative-dates.md#что-сделать), [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22)

## 2. Разбор: правило вместо момента у дат и частей интервала дат

Code: `packages/shared/src/filters/index.ts:345-352` · key lines: 347, 349
```ts
      const canonical = customFieldKey(found.id, ref.part)
      // Дата и начало или конец интервала дат принимают и относительную дату.
      const dated = found.type === 'date' || (found.type === 'date_range' && ref.part !== undefined)
      if (dated && RELATIVE_DATE_OPERATORS.includes(operator) && isPlainObject(value.value)) {
        const relative = readRelativeDate(entity, operator, value.value)
        if (!relative.ok) return fail(`${path}.value${relative.path}`, relative.message)
        return { field: canonical, op: operator, value: relative.value }
      }
```
- Что делает: у пользовательской даты и у начала или конца интервала дат объект-значение уходит в `readRelativeDate` (packages/shared/src/filters/relative.ts). Он проверяет форму, пределы N и правила «`rotting` только у сделок», «у момента нет `eq`/`neq`», а путь ошибки дописывает к пути значения. Такая же ветка стоит у системных дат (строка 391 того же файла).
- Почему здесь: тикет называет `packages/shared/src/filters/**` для значений и разбора; parseFilter — единственная проверка фильтра для сервера и клиента (начало файла).
- Без него: правило у даты не прошло бы разбор (`значение не той формы`), а неверное `n` прошло бы до SQL без ошибки с путём.
- Требование: [Done when](../issues/13-relative-dates.md#done-when), пункт 1
- Риски и пробелы test-ов: «між» и «включає» с правилом отклоняются через `readCustomValue` (проверено в `relative.test.ts`). Клиентский редактор правила ещё не строит — это тикеты интерфейса.

## 3. «N місяців тому»: тот же день, в коротком месяце — последний

Code: `packages/shared/src/filters/relative.ts:164-171` · key lines: 169, 170
```ts
function addMonths(day: IsoDay, months: number): IsoDay {
  const date = utc(day)
  const total = date.getUTCFullYear() * 12 + date.getUTCMonth() + months
  const year = Math.floor(total / 12)
  const month = total - year * 12
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return format(new Date(Date.UTC(year, month, Math.min(date.getUTCDate(), last))))
}
```
- Что делает: сдвигает дату на N месяцев. Если такого дня в целевом месяце нет, берёт его последний день (31 березня − 1 = 28 лютого, в 2028-м — 29-е). Все промежутки считаются целыми днями в полночь UTC, где сутки всегда 24 часа. Пояс проекта здесь не нужен: «сегодня» приходит уже датой в нём.
- Почему здесь: правило «тот же день месяца, 31-е в коротком месяце — последний день» записано в spec.md, «Относительные даты».
- Без него: `Date.setUTCMonth` перенёс бы 31 березня − 1 місяць на 3 березня.
- Требование: [Done when](../issues/13-relative-dates.md#done-when), пункт 2
- Риски и пробелы test-ов: юнит-тесты `relative.test.ts` и тест на PostgreSQL «31 марта» в `lists.test.ts`.

## 4. Промежуток дней → полночи пояса проекта

Code: `apps/api/src/filters/compile.ts:167-184` · key lines: 181, 182
```ts
function relativeDateCondition(
  entity: FilterEntity,
  column: RawBuilder<unknown>,
  op: FilterOperator,
  value: RelativeDate,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  const now = viewer.now ?? new Date()
  if (isRelativeMoment(value)) {
    if (value.relative === 'now') return pointCondition(column, op, instantSql(now))
    // parseFilter пропускает «час неактивності» только в фильтр сделок.
    if (entity !== 'deals') throw new Error(`«час неактивності» в фильтре ${entity}`)
    return pointCondition(column, op, rottingThresholdSql(now, viewer.timezone))
  }
  const { start, end } = relativeDayRange(value, todayIn(viewer.timezone, now))
  const midnight = (day: string | null) => (day === null ? null : dayStartSql(day, viewer.timezone))
  return rangeCondition(column, op, midnight(start), midnight(end))
}
```
- Что делает: «сегодня» берётся по поясу проекта (`todayIn`), промежуток дней — из `relativeDayRange`, края превращаются в полночи этих дней в том же поясе (`dayStartSql`: `cast(day as timestamp) at time zone tz`). «Зараз» — момент запроса, «час неактивності» — выражение этапа сделки (шаг 6). Момент берётся из `viewer.now`, если он задан, иначе из `new Date()` — тесты подменяют часы.
- Почему здесь: тикет, пункт 2, называет `compile.ts`; пояс — обязательное поле `FilterViewer` без умолчания (пункт 4).
- Без него: при границе в UTC сделка «4 груд. 00:10 по Киеву» в 00:30 не попадала бы в «сьогодні». Мутант с `'UTC'` в строках 181-182 роняет 4 теста.
- Требование: [Done when](../issues/13-relative-dates.md#done-when), пункты 2, 4 и 5
- Риски и пробелы test-ов: имена поясов сверяются в двух местах — Intl в Node и tzdata в PostgreSQL. Если версии tzdata разойдутся, границы у редких поясов могут не совпасть. Проверены Киев, Нью-Йорк и Калькутта (только параметры SQL).

## 5. Операторы промежутка и открытые края

Code: `apps/api/src/filters/custom.ts:367-395` · key lines: 383, 385, 387
```ts
export function rangeCondition(
  column: RawBuilder<unknown>,
  op: FilterOperator,
  start: RawBuilder<unknown> | null,
  end: RawBuilder<unknown> | null,
): RawBuilder<SqlBool> {
  const bounds: RawBuilder<SqlBool>[] = []
  if (start) bounds.push(sql<SqlBool>`${column} >= ${start}`)
  if (end) bounds.push(sql<SqlBool>`${column} < ${end}`)
  const inside = sql<SqlBool>`(${sql.join(bounds, sql` and `)})`
  const nothing = sql<SqlBool>`false`
  const present = sql<SqlBool>`(${column} is not null)`
  switch (op) {
    case 'eq':
      return inside
    case 'neq':
      return sql<SqlBool>`(${column} is null or not ${inside})`
    case 'lt':
      return start ? sql<SqlBool>`(${column} < ${start})` : nothing
    case 'lte':
      return end ? sql<SqlBool>`(${column} < ${end})` : present
    case 'gt':
      return end ? sql<SqlBool>`(${column} >= ${end})` : nothing
    case 'gte':
      return start ? sql<SqlBool>`(${column} >= ${start})` : present
    default:
      throw new Error(`оператор ${op} у относительной даты`)
  }
}
```
- Что делает: переводит операторы на промежуток `[начало, конец)` по spec.md. `neq` включает записи без значения. Открытый край (у «до сьогодні» нет начала) даёт `false` у «раньше начала» и «любое непустое» у «не раньше начала». Одна функция служит системным датам (моменты) и пользовательским (текст ГГГГ-ММ-ДД).
- Почему здесь: функция в `custom.ts`, потому что её вызывают и `compile.ts`, и `compileCustomCondition`, а `compile.ts` импортирует `custom.ts`. Правило «не … включает пустые» записано в начале `packages/shared/src/filters/index.ts` и в ADR 0007.
- Без него: «не сьогодні» терял бы сделки без даты закрытия. Мутант без `is null` роняет тест `expectedCloseDate`.
- Требование: [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22)
- Риски и пробелы test-ов: копия «часто фильтруют» сужает выборку только у `eq`/`lt`/`lte`/`gt`/`gte`. У `neq` и `rotting` её нет: у `neq` нужны записи без значения, а `rotting` у каждой сделки свой.

## 6. «Час неактивності»: N календарных дней в поясе проекта

Code: `apps/api/src/filters/custom.ts:330-359` · key lines: 332, 345, 355, 358
```ts
function daysBeforeNow(days: RawBuilder<unknown>, now: Date, timezone: string) {
  const tz = zone(timezone)
  return sql`(((${instant(now)} at time zone ${tz}) - make_interval(days => ${days})) at time zone ${tz})`
}

/** Этап `s` сделки строки `deal`. */
const STAGE_OF_DEAL = sql`from stage s where s.id = deal.stage_id and s.project_id = deal.project_id`

/**
 * «Час неактивності» сделки строки `deal` на момент `now`: сейчас минус срок неактивности её
 * этапа (`stage.rotting_days`) в поясе проекта; у этапа без срока — null, и сравнение с ним
 * ложно. Одно выражение на фильтр (`{ relative: 'rotting' }`) и отметку канбана
 * (dealRottenSinceSql).
 */
export function rottingThresholdSql(now: Date, timezone: string): RawBuilder<unknown> {
  return sql`(select ${daysBeforeNow(sql.ref('s.rotting_days'), now, timezone)} ${STAGE_OF_DEAL})`
}

/**
 * Момент, с которого сделка строки `deal` застоялась (тикет crm-filters/14, отметка канбана):
 * открытая, этап со сроком, «Час оновлення» раньше «часу неактивності» (то же выражение, что
 * rottingThresholdSql) — «Час оновлення» плюс срок в днях пояса проекта; иначе null.
 */
export function dealRottenSinceSql(now: Date, timezone: string): RawBuilder<unknown> {
  const tz = zone(timezone)
  return sql`(select ((deal.updated_at at time zone ${tz}) + make_interval(days => s.rotting_days)) at time zone ${tz}
    ${STAGE_OF_DEAL}
      and deal.status = ${sql`cast(${'open'} as text)`}
      and deal.updated_at < ${daysBeforeNow(sql.ref('s.rotting_days'), now, timezone)})`
}
```
- Что делает: порог — «сейчас минус `stage.rotting_days` календарных дней» в поясе проекта. У этапа без срока подзапрос даёт NULL, и сравнение ложно. `dealRottenSinceSql` — функция «сделка застоялась с …» для отметки канбана тикета 14. Она открытая, сравнивает тем же `daysBeforeNow` и отдаёт «Час оновлення» плюс срок.
- Почему здесь: тикет, пункт 3, требует одну функцию SQL на фильтр и отметку. Календарные дни вместо N × 24 часа решены без владельца (оркестратор волны, ADR 0007).
- Без него: у перехода на летнее время порог сдвигался бы на час. Тест на переход 8 марта в Нью-Йорке ловит мутант «N × 24 часа»; на Киеве в машине с поясом Киев не ловил, потому что PostgreSQL прибавляет дни в поясе сессии.
- Требование: [Срок неактивности этапа](../spec.md#срок-неактивности-этапа-тикеты-14-21-ответы-2-8), [Done when](../issues/13-relative-dates.md#done-when), пункт 3
- Риски и пробелы test-ов: на карточке канбана `dealRottenSinceSql` не вызывается — это тикет 14. Подзапрос этапа идёт на каждую сделку (по первичному ключу `stage`); план на 100 тыс. сделок не проверялся.

## 7. Пояс проекта передают все вызывающие

Code: `apps/api/src/deals/bulk.ts:59-65` · key lines: 62, 63
```ts
  // Пояс проекта операции (транзакция проекта, withProject): в нём фильтр считает относительные
  // даты (тикет crm-filters/13).
  const { timezone } = await trx
    .selectFrom('project')
    .select('timezone')
    .where('id', '=', sql<string>`nullif(current_setting('app.project_id', true), '')::uuid`)
    .executeTakeFirstOrThrow()
```
- Что делает: массовая операция по фильтру читает `project.timezone` текущего проекта своей транзакции (`app.project_id`, withProject) и кладёт его в `DealFilters.timezone`. Выдача сделок делает то же через `projectTimezone` (`deals/board.ts:223`), контакты и организации — в `readContactListQuery` и `readOrganizationListQuery`.
- Почему здесь: тикет называет три вызывающих. `bulk.ts` — четвёртый, он вызывает `dealsWhere`; оркестратор добавил его в «Where in code» (решено без владельца, строка в «Результат»).
- Без него: `bulk.ts` не прошёл бы проверку типов. Массовая операция по «Створено — сьогодні» не могла бы посчитать границы.
- Требование: [Что сделать](../issues/13-relative-dates.md#что-сделать), пункт 4
- Риски и пробелы test-ов: тест массовой операции в Киеве и Нью-Йорке (`custom-fields.test.ts`). Списки делают на один запрос по первичному ключу больше на каждый запрос.

## 8. Как проверено

- `pnpm vitest run packages/shared/src/filters/` — exit 0 (32 теста).
- `pnpm vitest run apps/api/src/filters/lists.test.ts` — exit 0 (22 теста), `pnpm vitest run apps/api/src/filters/custom-fields.test.ts` — exit 0 (27 тестов).
- `pnpm vitest run apps/api/src/deals/board.test.ts apps/api/src/deals/list-actions.test.ts apps/api/src/bulk/bulk.test.ts apps/api/src/contacts/api-key.test.ts apps/api/src/deals/api-key.test.ts` — 84 из 85. Тест на 1 000 записей в `bulk.test.ts` упал по таймауту при пяти файлах сразу. Отдельно `bulk.test.ts` — exit 0.
- Мутанты, каждый красный: граница в UTC (`compile.ts:181-182`), «N × 24 часа» (`custom.ts:332`), «сегодня» пользовательской даты в UTC (`custom.ts:435`), `neq` без пустых (`custom.ts:383`).
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему «сьогодні» у пользовательской даты сравнивается текстом, а у системной — моментом?
   - Ответ: пользовательская дата хранится как ГГГГ-ММ-ДД без времени. Края — те же дни, что у системного поля, но без перевода в полночь пояса. Тогда работает и сравнение по копии `value_text`.
   - Строки: `apps/api/src/filters/custom.ts:367-395`, `apps/api/src/filters/compile.ts:181-183`
2. Почему тест «часу неактивності» у перехода на летнее время проверяет ещё и Нью-Йорк, а не только Киев?
   - Ответ: PostgreSQL прибавляет дни к `timestamptz` в поясе сессии базы. Если сессия в Киеве, «N × 24 часа» на Киеве случайно даёт верный ответ, а второй пояс этого совпадения не даёт.
   - Строки: `apps/api/src/filters/custom.ts:330-333`
3. Что отметка канбана тикета 14 возьмёт из этого PR и почему она не разойдётся с фильтром «Застояні»?
   - Ответ: `dealRottenSinceSql`. Она сравнивает «Час оновлення» с тем же `daysBeforeNow`, что и `rottingThresholdSql` в фильтре.
   - Строки: `apps/api/src/filters/custom.ts:344-359`

## 9. Что нашёл review и что осталось

> VERIFIED; debt: ADR 0007:28 — отметка канбана (dealRottenSinceSql, apps/api/src/filters/custom.ts:417-420) совпадает с фильтром только вместе с условием status=open; уточнить фразу и пункт 30 тикета 14
> Consider: [low] docs/adr/0007-otnositelnye-daty-v-filtrakh.md:28 — «они не расходятся» без оговорки: фильтр «час неактивності» статус не проверяет, отметка требует открытую сделку (согласовано с проверяющим)
> Dismissed: [low] «32 теста в relative.test.ts» в отчёте исполнителя (в файле 10, 32 — вся папка packages/shared/src/filters/) — ошибка только в отчёте, тикет и Code story называют число верно (согласовано с проверяющим)
> Noted: нет
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 78520
> could not verify: мутанты custom.ts:383 (neq без пустых) и custom.ts:435 (UTC у пользовательской даты) не повторялись; план запроса подзапроса этапа на большом объёме не проверялся.

Code: `apps/api/src/filters/custom.ts:417-420` · key lines: 417

```ts

/**
 * Условие по дате-дню пользовательского поля (текст ГГГГ-ММ-ДД, сравнивается как текст) с
 * относительной датой `value`: для выражения значения в `custom` и для столбца копии. Момент
```

Code: `docs/adr/0007-otnositelnye-daty-v-filtrakh.md:28-28` · key lines: 28

```md
**«Час неактивності».** Момент «сейчас минус срок неактивности этапа сделки» (`stage.rotting_days`); есть только в фильтре сделок; у сделки на этапе без срока сравнение ложно. Срок — N календарных дней в поясе проекта, тем же сдвигом, что у «N днів тому», а не N × 24 часа: у перехода на летнее время порог остаётся тем же местным часом (решено без владельца 2026-12-03, оркестратором волны). Одно выражение SQL считает и фильтр, и отметку застоявшейся сделки на канбане (`dealRottenSinceSql`, тикет crm-filters/14), поэтому они не расходятся.
```
