# Code story — crm-pipedrive-look 44: Условие «Мітки» в фильтрах сделок и перенос его из Pipedrive

Kind: pr · Epic: crm-pipedrive-look · Ticket: 44 · PR: - · Language: ru

## 1. Что было не так

Метки сделок появились в модели (тикет 41: `deal_label`, `deal_label_link`), но фильтровать по ним было нельзя. В языке условий не было поля, компилятор не знал таблицу связей. Перенос фильтров Pipedrive отправлял условие по метке в отчёт как «метка — нет в CRM». Lead-distributor владельца пропускает сделки с меткой, поэтому без условия такой фильтр не перенести.
- Требование: [Что сделать](../issues/44-label-filter-condition.md#что-сделать)

## 2. Поле `labels` в языке условий: список uuid у всех операторов набора

Code: `packages/shared/src/filters/index.ts:740-754` · key lines: 742, 744, 749, 753
```ts
    // Список значений: «є серед» / «немає серед» и все операторы набора (id_set — метки сделки:
    // eq / neq — ровно этот набор, contains / not_contains — все указанные).
    if (operator === 'in' || operator === 'not_in' || spec.type === 'id_set') {
      const list = value.value
      if (!Array.isArray(list) || list.length === 0 || list.length > FILTER_LIMITS.listValues) {
        return fail(`${path}.value`, 'ожидается непустой список значений')
      }
      const read: string[] = []
      for (const item of list) {
        const scalar = readScalar(spec, item)
        if (typeof scalar !== 'string') return fail(`${path}.value`, 'значение не той формы')
        read.push(scalar)
      }
      return { field, op: operator, value: [...new Set(read)] }
    }
```
- Что делает: у поля типа `id_set` (`labels: { type: 'id_set', nullable: true }` в `DEAL_RECORD_FIELDS`) значение любого оператора, кроме «порожньо» и «не порожньо», — непустой список, не длиннее 200 элементов. Каждый элемент `readScalar` проверяет как uuid и приводит к нижнему регистру, повторы убираются. Оператор не из восьми отклоняется раньше, с путём `.op`.
- Почему здесь: тикет называет `packages/shared/src/filters/**`. Операторы — те же, что у пользовательского поля «несколько вариантов» (`customOperators`, `custom.ts`), как требует пункт 1 «Что сделать».
- Без него: одиночное значение или строка не-uuid не получили бы ответа `400 INVALID_FILTER` с путём `.value` и дошли бы до компилятора.
- Требование: [Done when](../issues/44-label-filter-condition.md#done-when), п. 3
- Риски и пробелы test-ов: мутанты «id_set не читается списком» и «id_set без проверки uuid» роняют `packages/shared/src/filters/index.test.ts`. Поле попало в `DEAL_RECORD_FIELDS`, поэтому `deal.labels` есть у контактов, организаций и задач без отдельного кода.

## 3. Компилятор: подзапросы `exists` по `deal_label_link`, id меток — параметром

Code: `apps/api/src/filters/compile.ts:363-406` · key lines: 364, 374, 378, 380, 381, 384, 386, 387
```ts
const DEAL_LABEL_ROWS = sql`from deal_label_link dl
  where dl.project_id = deal.project_id and dl.deal_id = deal.id`

/**
 * «Мітки» (`labels`): «є» — ровно этот набор, «не є» — другой (и без меток), «є всі» — все
 * указанные (другие не мешают), «немає всіх» — нет хотя бы одной, «є будь-яка з» / «немає
 * жодної з», «порожньо» — без меток. Каждое — подзапрос `exists` по строкам сделки; список id
 * меток — один параметр `uuid[]` (значения в текст SQL не попадают).
 */
function labelsCondition(condition: FilterCondition): RawBuilder<SqlBool> {
  const listed = Array.isArray(condition.value) ? condition.value : []
  const labels = () => CAST_ARRAY.uuid(listed)
  const rows = (and: RawBuilder<SqlBool>) =>
    sql<SqlBool>`exists (select 1 ${DEAL_LABEL_ROWS} and ${and})`
  const anyLabel = rows(sql<SqlBool>`true`)
  const anyOf = () => rows(sql<SqlBool>`dl.label_id = any(${labels()})`)
  // «Є всі»: нет такой метки из списка, которой нет на сделке.
  const allOf = () => sql<SqlBool>`not exists (select 1 from unnest(${labels()}) as wanted(id)
    where not exists (select 1 ${DEAL_LABEL_ROWS} and dl.label_id = wanted.id))`
  // «Ровно этот набор»: все из списка и ни одной другой.
  const same = () =>
    sql<SqlBool>`(${allOf()} and not ${rows(sql<SqlBool>`dl.label_id <> all(${labels()})`)})`
  switch (condition.op) {
    case 'eq':
      return same()
    case 'neq':
      return sql<SqlBool>`(not ${same()})`
    case 'contains':
      return sql<SqlBool>`(${allOf()})`
    case 'not_contains':
      return sql<SqlBool>`(not ${allOf()})`
    case 'in':
      return anyOf()
    case 'not_in':
      return sql<SqlBool>`(not ${anyOf()})`
    case 'empty':
      return sql<SqlBool>`(not ${anyLabel})`
    case 'not_empty':
      return anyLabel
    default:
      // parseFilter пропускает у id_set только операторы выше.
      throw new Error(`оператор ${condition.op} у меток сделки`)
  }
}
```
- Что делает: каждый оператор — подзапрос по строкам связи этой сделки. «Є всі» — нет метки из списка, которой не было бы на сделке. «Є» — «є всі» и ни одной метки вне списка. «Не …» — отрицание. Список id идёт параметром `cast($n as uuid[])`, справочник меток не читается. Поле подключено строкой `labels: { lines: labelsCondition }` в `FIELD_SQL.deals`. У контактов, организаций и задач `deal.labels` проходит через `relatedRecordCondition`: только сделки в охвате того, кто смотрит.
- Почему здесь: тикет, пункт 2 «Что сделать», требует `exists` с параметрами и без подстановки значений. Первичный ключ `(deal_id, label_id)` из `0050_deal_labels.ts` исключает повторы, поэтому сравнение наборов не считает строки.
- Без него: метка, удалённая после сохранения фильтра, сломала бы запрос, если бы компилятор искал её в справочнике. Сейчас её строки ушли каскадом: «є», «є всі», «є будь-яка з» с ней просто не совпадают, «немає жодної з» совпадает со всеми.
- Требование: [Done when](../issues/44-label-filter-condition.md#done-when), п. 1 и 2
- Риски и пробелы test-ов: мутанты «eq без „ни одной другой“», «внутренний `not exists` → `exists`», «`not_in` → `anyOf`», «`empty` → `anyLabel`» роняют `apps/api/src/filters/labels.test.ts`. Мутант «без равенства `dl.project_id = deal.project_id`» тесты не ловят. Чужую связь отсекают RLS (`project_isolation` на `deal_label_link`) и составные внешние ключи `0050`. Связь сделки A с меткой B в базе не создать, поэтому тест на это равенство покраснеть не может; ранняя проверка такой тест убрала.

## 4. Перенос из Pipedrive: метка CRM по названию

Code: `apps/api/src/pipedrive-filters/map.ts:623-649` · key lines: 632, 633, 642, 644, 648
```ts
  private labelCondition(
    node: (crmOp: FilterOperator, value?: FilterValue) => FilterNode,
    pdField: PdField,
    op: PdOperator,
    condition: Partial<PdCondition>,
    label: string,
  ): FilterNode | null {
    // Операторы — как у пользовательского поля «несколько вариантов» (customCondition): «=» — ровно
    // этот набор; «пусто» и «не пусто» разобраны раньше (systemCondition).
    const crmOp = LABEL_OPERATORS[op]
    if (!crmOp) return this.unknownOp(condition, label)
    const ids: string[] = []
    for (const raw of rawList(condition.value)) {
      const name =
        pdField.options.find((o) => String(o.id) === String(raw))?.label ??
        (pdField.options.length === 0 && typeof raw === 'string' ? raw : undefined)
      const found =
        name === undefined
          ? undefined
          : this.target.labels.find((l) => normalizeName(l.name) === normalizeName(name))
      // Название метки в пояснение не идёт: в пояснениях — только поля и коды (начало файла).
      if (!found) return this.problem('no_option', `метки из условия поля ${label} нет в проекте`)
      ids.push(found.id)
    }
    if (ids.length === 0) return this.problem('bad_value', `у поля ${label} нет значения`)
    return node(crmOp, [...new Set(ids)])
  }
```
- Что делает: поля сделки Pipedrive `label` и `label_ids` (`codes.ts`, `{ field: 'labels', kind: 'label' }`) переносятся в `labels`. Вариант Pipedrive даёт название, `normalizeName` сравнивает его с метками CRM без учёта регистра. Хотя бы одной метки нет — строка отчёта `no_option`. Справочник меток проекта читает `loadTarget` (`target.ts`) с условием `project_id`.
- Почему здесь: тикет, пункт 3 «Что сделать»: таблица сопоставления — тикет `crm-filters/09`. Что пояснение не несёт значений условия, записано в начале `map.ts`.
- Без него: условие по метке по-прежнему уходило бы в отчёт как «нет в CRM», и фильтр владельца с ним не переносился бы.
- Требование: [Done when](../issues/44-label-filter-condition.md#done-when), п. 4
- Риски и пробелы test-ов: мутант «метка без пары пропускается» роняет `map.test.ts`. Чтение меток из базы проверяет `import.test.ts`: метка в базе ALPI переносится, у «Франча» её нет — `no_option`. Метка «Франча» добавлена и в тест справочников без RLS. Коды операторов Pipedrive у меток с настоящей выгрузкой не сверены: в `codes.ts` то же предупреждение для всех кодов.

## 5. Что сознательно не меняли

- Интерфейса нет (пункт 4 тикета): подписи, выбор меток и «видалена мітка» в редакторе делает тикет 27. До него поле `labels` уже видно в редакторе (`condition-row.tsx` перебирает все поля `FILTER_FIELDS`) — без перевода и с текстовым вводом. Это записано в «Результате» тикета для тикета 27.
- Колонка «Мітки» в `LIST_COLUMNS` — тоже тикет 27.
- Метки людей и организаций Pipedrive остаются «нет в CRM»: в CRM метки есть только у сделок.

## 6. Как проверено

- `pnpm vitest run packages/shared/src/filters/ apps/api/src/filters/labels.test.ts apps/api/src/pipedrive-filters/ apps/api/src/filters/lists.test.ts` — 14 файлов, 192 теста, exit 0.
- Остальные файлы `apps/api/src/filters/` и web-тесты `filter-editor.test.tsx`, `record-picker.test.tsx`: общий прогон дал 5 таймаутов под нагрузкой; повтор каждого упавшего файла отдельно — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): 7 красные, «без равенства project_id связи» выжил (причина — в шаге 3).

## Проверить себя

1. Почему «є Гаряча, Назначена встреча» не совпадает со сделкой, у которой эти две метки и ещё «VIP»?
   - Ответ: `eq` — ровно этот набор: к «є всі» добавлено «нет ни одной метки вне списка» (`dl.label_id <> all(...)`). Сделку с лишней меткой находит `contains`.
   - Строки: `apps/api/src/filters/compile.ts:383-387`
2. Что происходит с сохранённым фильтром, если метку из него удалили?
   - Ответ: строки связи ушли каскадом, справочник компилятор не читает. Подзапросы просто не находят строк: «є» и «є будь-яка з» с ней не совпадают, ошибки нет.
   - Строки: `apps/api/src/filters/compile.ts:363-381`
3. Почему у поля `labels` значение `eq` — список, а у поля `stage` — одно id?
   - Ответ: у типа `id_set` все операторы со значением читаются списком: набор меток сравнивается целиком. У `id` списком читаются только `in` и `not_in`.
   - Строки: `packages/shared/src/filters/index.ts:740-754`

## 7. Что нашёл review и что осталось

> VERIFIED
> Noted: выживший мутант compile.ts:364 (равенство dl.project_id = deal.project_id) эквивалентен — составной FK 0050_deal_labels.ts:72-75 и RLS; оставлен второй защитой.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 65046
> could not verify: полные pnpm test и pnpm e2e локально не запускались (rules.md); пункт «pnpm verify зелёный» закрыт зелёным ci-ok на 819fc9e.
