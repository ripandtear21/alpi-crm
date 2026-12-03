# Code story — crm-filters 02: Язык условий: операторы по типам полей как в Pipedrive, «порожньо» у всех полей, «належить команді»

Kind: pr · Epic: crm-filters · Ticket: 02 · PR: - · Language: ru

## 1. Что было не так

У текста был только оператор «містить», у даты — только сравнения моментом, у пользовательских полей набор операторов отличался от системных: у «да/нет» и частей интервала дат не было «не порожньо». Не было «починається з», «належить команді», «на першому місці у воронці» и полей сделки «автор», «час оновлення», «очікувана дата закриття», «архів (дата)», «контакт». Владелец решил: операторы как в Pipedrive, одинаково у системных и пользовательских полей.
- Требование: [Что сделать](../issues/02-condition-language.md#что-сделать), [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22)

## 2. Текстовые операторы: ilike с экранированием

Code: `apps/api/src/filters/custom.ts:110-132` · key lines: 115, 120, 126
```ts
export function compileTextCondition(
  column: RawBuilder<unknown>,
  op: FilterOperator,
  value: string,
): RawBuilder<SqlBool> | null {
  const text = escapeLike(value)
  switch (op) {
    case 'eq':
      return sql<SqlBool>`(${column} ilike ${asText(text)})`
    case 'neq':
      return sql<SqlBool>`(${column} not ilike ${asText(text)})`
    case 'contains':
      return sql<SqlBool>`(${column} ilike ${asText(`%${text}%`)})`
    case 'not_contains':
      return sql<SqlBool>`(${column} not ilike ${asText(`%${text}%`)})`
    case 'starts_with':
      return sql<SqlBool>`(${column} ilike ${asText(`${text}%`)})`
    case 'not_starts_with':
      return sql<SqlBool>`(${column} not ilike ${asText(`${text}%`)})`
    default:
      return null
  }
}
```
- Что делает: один построитель для шести текстовых операторов системных и пользовательских полей: `ilike` без учёта регистра, значение — параметром, `%`, `_` и `\` экранируются (`escapeLike`). «Не …» — `not ilike`: у пустого значения результат NULL, и запись не попадает в выдачу.
- Почему здесь: тикет называет `apps/api/src/filters/custom.ts` среди своих файлов; правило «`%`, `_`, `\` — обычные символы» и ««Не …» пропускают пустые значения» — таблица spec.md и решение владельца 2026-12-03.
- Без него: `50%_` в «починається з» нашёл бы «50 відсотків» (проверено мутантом: тест красный); «не містить» вернул бы записи без значения.
- Требование: [Done when](../issues/02-condition-language.md#done-when), пункты 2 и 8
- Риски и пробелы test-ов: проверено на названии сделки, адресе организации и пользовательских текстовых полях; `ilike` не использует индекс копии «часто фильтруют» — у текста копия сужает выборку только для «дорівнює».

## 3. «Належить команді»: подзапрос по участникам проекта

Code: `apps/api/src/filters/custom.ts:138-148` · key lines: 145, 146
```ts
export function inTeamSql(
  table: RecordTable,
  user: RawBuilder<unknown>,
  team: unknown,
): RawBuilder<SqlBool> {
  return sql<SqlBool>`coalesce(${user} in (
    select pm.user_id from project_member pm
    where pm.project_id = ${sql.ref(`${table}.project_id`)}
      and pm.team_id = ${sql`cast(${team} as uuid)`}
  ), false)`
}
```
- Что делает: пользователь в строке подходит, если он участник того же проекта с `team_id` = id команды из параметра. Используется и системными полями (`owner`, `createdBy`), и пользовательским полем «пользователь».
- Почему здесь: тикет, пункт 3: «`in_team` — подзапрос по `project_member.team_id`». Условие `pm.project_id` поверх RLS — решение исполнителя: членство в команде другого проекта не учитывается даже без RLS.
- Без него: вкладке «Власники» нечем выбрать команду — отдельного поля `ownerTeam` по спецификации нет.
- Требование: [Done when](../issues/02-condition-language.md#done-when), пункт 5
- Риски и пробелы test-ов: тест проверяет команды своего проекта, охват тимлида и менеджера и команду чужого проекта; мутант «любая команда» красный. Условие на `pm.project_id` отдельно мутантом не проверено: RLS роли приложения закрывает тот же случай.

## 4. Дата «є» — сутки от присланного момента

Code: `apps/api/src/filters/compile.ts:177-182` · key lines: 180, 181
```ts
  if (spec?.type === 'date' && (condition.op === 'eq' || condition.op === 'neq')) {
    // «Є» — сутки от присланного момента (клиент шлёт полночь дня); периоды — тикет 13.
    const from = CAST.timestamptz(value)
    const inDay = sql<SqlBool>`(${column} >= ${from} and ${column} < ${from} + interval '1 day')`
    return condition.op === 'eq' ? inDay : sql<SqlBool>`(${column} is null or not ${inDay})`
  }
```
- Что делает: у системной даты `eq` — момент внутри суток `[значение, значение + 1 день)`, `neq` — вне их или пусто. Клиент присылает полночь нужного дня.
- Почему здесь: тикет, пункт 1: «дата: добавить `eq`, `neq` (в этот день — с точной датой; периоды — тикет 13)». Почему «не …» у даты включает пустые — так уже работают системные `neq` и `not_in`; ранняя проверка признала это соответствующим спецификации.
- Без него: `eq` сравнивал бы момент точно до миллисекунды — «створено 1 вересня» не нашло бы ничего.
- Требование: [Done when](../issues/02-condition-language.md#done-when), пункт 6
- Риски и пробелы test-ов: сутки — 24 часа в поясе сессии базы: в день перевода часов граница сдвигается на час. Дни в поясе проекта — тикет 13. Тест проверяет последний миг суток, начало следующих и полночь по Киеву.

## 5. Очікувана дата закриття — полночь в поясе проекта

Code: `apps/api/src/filters/compile.ts:82-89` · key lines: 85, 86
```ts
    // День без времени — момент полуночи в часовом поясе проекта: «після 10 травня» не включает
    // 10 мая, «є» — сутки от присланной полуночи.
    expectedCloseDate: {
      column: sql`(deal.expected_close_date::timestamp at time zone (
        select p.timezone from project p where p.id = deal.project_id
      ))`,
      cast: 'timestamptz',
    },
```
- Что делает: столбец `date` превращается в момент полуночи этого дня в `project.timezone`, дальше сравнивается как любая дата.
- Почему здесь: тикет, пункт 2 — новое поле `expectedCloseDate`; spec.md, «Общие правила»: «сегодня» — в часовом поясе проекта.
- Без него: приведение `date` к моменту по UTC сделало бы «після 10 травня» верным для самого 10 мая у клиента в Киеве (мутант красный).
- Требование: [Done when](../issues/02-condition-language.md#done-when), пункт 6
- Риски и пробелы test-ов: подзапрос к `project` на каждую строку; на больших выборках не измерялся.

## 6. Первый этап воронки

Code: `apps/api/src/filters/compile.ts:202-211` · key lines: 208, 209
```ts
    case 'first_in_pipeline':
      // Первый по позиции среди не удалённых этапов воронки сделки.
      return sql<SqlBool>`(${column} = (
        select s.id from stage s
        where s.project_id = ${sql.ref(`${table}.project_id`)}
          and s.pipeline_id = ${sql.ref(`${table}.pipeline_id`)}
          and s.deleted_at is null
        order by s.position, s.id
        limit 1
      ))`
```
- Что делает: этап сделки совпадает с этапом наименьшей позиции среди не удалённых этапов её воронки; значения у оператора нет.
- Почему здесь: тикет, пункт 3: «этап с наименьшей позицией среди не удалённых этапов воронки сделки». Порядок по `id` при равных позициях — решение исполнителя, причина не записана.
- Без него: сделки воронки, у которой удалили первый этап, не попали бы под условие (мутант без `deleted_at` красный).
- Требование: [Done when](../issues/02-condition-language.md#done-when), пункт 5
- Риски и пробелы test-ов: равные позиции этапов тестом не проверены.

## 7. «Несколько вариантов»: ровно этот набор и «містить»

Code: `apps/api/src/filters/custom.ts:194-198` · key lines: 197, 198
```ts
  } else if (field.type === 'multi_option' && !part) {
    // Набор вариантов: `@>` в обе стороны — ровно этот набор (порядок не важен).
    const set = asJsonArray(list)
    const has = sql<SqlBool>`coalesce(${value.json} @> ${set}, false)`
    const same = sql<SqlBool>`coalesce(${value.json} @> ${set} and ${set} @> ${value.json}, false)`
```
- Что делает: `eq` — набор совпадает в обе стороны (`@>` туда и обратно, порядок не важен), `contains` — значение содержит все указанные варианты; `neq` и `not_contains` — их отрицание, включая записи без значения.
- Почему здесь: таблица spec.md: «несколько вариантов — `eq` («є» — ровно этот набор), `contains` («містить» — все указанные)».
- Без него: только с `@>` в одну сторону «є [Б]» нашло бы и сделку с [А, Б] (мутант красный).
- Требование: [Done when](../issues/02-condition-language.md#done-when), пункт 3
- Риски и пробелы test-ов: с готовой копией «часто фильтруют» условие сначала сужается по любому из вариантов, затем проверяется по `custom`; тест таблицы операций гоняется и без копии, и с ней.

## 8. Что сознательно не меняли

Относительные даты и пояс проекта для дат-моментов — тикет 13; поля связанных записей — тикеты 03 и 16; «етап — був» — тикет 15; применение правила статуса по умолчанию — тикет 05 (здесь только комментарий формата). Редактор фильтра (`filter-editor.tsx`) не менялся: для `in_team` он пока показывает выбор пользователя (тикеты 07, 08). В вебе по разрешению оркестратора — только подписи `ops.*`, ветки подставного клиента и ожидаемый список операторов в тесте редактора.

## 9. Как проверено

`pnpm vitest run packages/shared/src/filters apps/api/src/filters/lists.test.ts apps/api/src/filters/custom-fields.test.ts` — exit 0, 62 теста. `pnpm verify` — exit 0, 1945 тестов. Мутант пункта 8 (экранирование «починається з») и восемь мутантов самопроверки («не …» с пустыми, удалённый первый этап, граница суток, полночь UTC у очікуваної дати, скрытие архивных при `archivedAt`, набор вариантов в одну сторону, край «включає», «любая команда») — каждый красит тест. `gate fast` — exit 0.

## Проверить себя

1. Почему «не містить» у текста не возвращает записи без значения, а «не дорівнює» у числа возвращает?
   - Ответ: у текста `not ilike` на NULL даёт NULL — запись отбрасывается, так решил владелец; у остальных типов «не …» сохраняет прежнее правило системного `neq` и `not_in` — пустые включаются.
   - Строки: `apps/api/src/filters/custom.ts:110-132`
2. Что сломается, если у `expectedCloseDate` убрать подзапрос часового пояса проекта?
   - Ответ: дата станет полуночью UTC, которая для Киева позже присланной полуночи того же дня: «після 10 травня» начнёт включать 10 мая.
   - Строки: `apps/api/src/filters/compile.ts:82-89`
3. Почему «є» у «несколько вариантов» проверяет `@>` в обе стороны?
   - Ответ: одно `@>` значит «содержит все указанные» — это уже `contains`; равенство набора без учёта порядка — включение в обе стороны.
   - Строки: `apps/api/src/filters/custom.ts:194-198`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/api/src/filters/custom.ts:251-254 — «одне з» у single_option сравнивает строку (= any) вместо jsonb ?|; во время смены типа single→multi (apps/api/src/fields/retype.ts:76-91) уже переписанные в массив записи не попадают ни в «одне з», ни в «не одне з»; [low] apps/api/src/filters/custom.ts:29-32,191 — «дорівнює» у текста теперь ilike, индекс копии (field_id, part, value_text) не используется: регресс скорости при верном результате; комментарий модуля и Code story это не отражают.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 96294
>
> Could not verify: web custom-fields.test.tsx локально — машина перегружена, падения нестабильны. На CI для 062183e задание «verify и build» прошло. Полный `pnpm verify` (1945 тестов) локально не запускал, опираюсь на CI.

Code: `apps/api/src/filters/custom.ts:251-254` · key lines: 251

```ts
      }
      case 'in':
        // Один вариант и пользователь — строка.
        main = sql<SqlBool>`(${value.text} = any(${asTextArray(list)}))`
```

Code: `apps/api/src/fields/retype.ts:76-91` · key lines: 76

```ts
      const ids = rows.map((r) => r.id)
      await sql`
        update ${sql.table(table)}
        set custom = jsonb_set(custom, array[${field.code}::text], ${value})
        where id = any(${ids}::uuid[]) and jsonb_typeof(custom -> ${field.code}::text) = ${kind}
      `.execute(trx)
      return ids[ids.length - 1] ?? null
    })
    if (last === null) break
    after = last
  }

  await withProject(db, projectId, async (trx) => {
    const done = await trx
      .updateTable('field_definition')
      .set({ type: sql`converting_to`, converting_to: null, updated_at: sql`now()` })
```

Code: `apps/api/src/filters/custom.ts:29-32` · key lines: 29

```ts
// migrations/0018_field_filters.ts), к условию добавляется отбор по копии значений
// custom_value: `id in (select record_id from custom_value where field_id = … and value_* …)`.
// Там только сравнения text, float8 и uuid — PostgreSQL помечает их LEAKPROOF и потому берёт
// индекс custom_value и под row-level security роли приложения. Условие по `custom` остаётся и
```
