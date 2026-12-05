# Code story — crm-filters 23: «Зберегти вибрані стовпці з фільтром» и «Попередній перегляд» в редакторе фильтра

Kind: pr · Epic: crm-filters · Ticket: 23 · PR: - · Language: ru

## 1. Что было не так

В редакторе фильтра нашего Pipedrive есть галочка «Сохранить выбранные столбцы с фильтром» и кнопка «Предварительный просмотр». Владелец ответил 2026-12-03 «тоже сделать» (spec.md, ответ 12). У нас сохранённый фильтр хранил только условия: выбор фильтра не менял столбцы списка, а результат условий был виден только после «Застосувати», и при этом список за редактором менялся.
- Требование: [Что сделать](../issues/23-filter-columns-and-preview.md#что-сделать)

## 2. База: столбец `columns` и его форма

Code: `packages/db/migrations/0046_saved_filter_columns.ts:15-24` · key lines: 15, 19, 20, 21
```ts
  await sql`alter table saved_filter add column columns jsonb`.execute(db)
  await sql`
    alter table saved_filter add constraint saved_filter_columns_shape check (
      columns is null or (
        jsonb_typeof(columns) = 'array'
        and jsonb_array_length(columns) between 1 and 50
        and not jsonb_path_exists(columns, '$[*] ? (@.type() != "string")')
      )
    )
  `.execute(db)
```
- Что делает: добавляет к фильтру набор столбцов в их порядке. Пусто (`null`) значит, что фильтр столбцы не меняет: так у всех фильтров до миграции и у стартовых. Проверка базы пускает только массив строк длиной от 1 до 50.
- Почему здесь: тикет, п. 1, называет новую миграцию и ограничение «массив строк до 50 элементов» в базе. Почему ключи проверяет API, а не база: пользовательские поля появляются и уходят, их список проверкой базы не удержать (комментарий миграции).
- Без него: столбцы негде хранить; без проверки запись в обход API могла бы положить в столбец объект или 500 ключей.
- Требование: [Что сделать](../issues/23-filter-columns-and-preview.md#что-сделать), п. 1; [Done when](../issues/23-filter-columns-and-preview.md#done-when), п. 5
- Риски и пробелы test-ов: роль приложения получила права на всю таблицу ещё в 0014, поэтому отдельного `grant` нет. Тест изоляции `project-isolation.test.ts` знает новую миграцию; откат и повторное применение проверяет `packages/db/src/saved-filter-columns.test.ts`.

## 3. Какие ключи допустимы

Code: `packages/shared/src/saved-filters/columns.ts:79-98` · key lines: 84, 88, 89, 93, 96
```ts
  const known = filterColumnKeys(type)
  const columns: string[] = []
  for (const [index, column] of raw.entries()) {
    const path = `columns.${index}`
    if (typeof column !== 'string') return { ok: false, path, message: 'ожидается строка' }
    const ref = type === 'tasks' ? null : parseCustomRef(column)
    let key = column
    if (ref) {
      if (ref.part) return { ok: false, path, message: 'неизвестный столбец' }
      const found = findCustomField(custom, ref.key)
      if (!found) {
        return { ok: false, path, message: 'неизвестное поле', unknownCustomField: column }
      }
      key = customFieldKey(found.id)
    } else if (!known.includes(column)) {
      return { ok: false, path, message: 'неизвестный столбец' }
    }
    if (columns.includes(key)) return { ok: false, path, message: 'столбец повторяется' }
    columns.push(key)
  }
```
- Что делает: системный ключ должен быть столбцом списка своей сущности (`LIST_COLUMNS`, у задач — `TASK_COLUMNS`). `custom.<id|код>` ищется только среди своих полей сущности: `findCustomField` без `via` не находит поле связанной записи. Найденное поле сохраняется как `custom.<id>`. Повтор отклоняется с путём к элементу.
- Почему здесь: тикет, п. 2, требует функцию проверки в `packages/shared/src/saved-filters/` и перенос `TASK_COLUMNS` туда же, чтобы API проверял ключи задач.
- Без него: фильтр сделок мог бы сохранить столбец контактов `phone` или поле контакта, а выбор такого фильтра ставил бы в список столбец, которого у списка нет.
- Требование: [Что сделать](../issues/23-filter-columns-and-preview.md#что-сделать), п. 2–3
- Риски и пробелы test-ов: у задач своих пользовательских полей нет, поэтому `custom.…` у фильтра задач — просто незнакомый ключ (400, не 422). Мутанты проверок ключа, длины, повтора и поля не из каталога красные в `columns.test.ts`.

## 4. API: 400 с путём или 422, как у условий

Code: `apps/api/src/saved-filters/service.ts:127-138` · key lines: 132, 133, 136, 137
```ts
async function parseColumns(
  req: FilterRequest,
  entity: SavedFilterType,
  input: unknown,
): Promise<Result<string | null>> {
  const custom = input === null ? [] : await catalogOf(req, entity)
  const parsed = parseFilterColumns(entity, input, custom)
  if (parsed.ok) return ok(parsed.columns === null ? null : JSON.stringify(parsed.columns))
  return parsed.unknownCustomField === undefined
    ? invalid(parsed.path, parsed.message)
    : refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field: parsed.unknownCustomField })
}
```
- Что делает: каталог пользовательских полей — роли автора запроса, тот же, что для условий. Незнакомый или чужой ключ даёт `400 INVALID_FILTER` с `path`, поле не из каталога — `422 CUSTOM_FIELD_UNKNOWN`. Ключ API идёт тем же путём: столбцы — данные фильтра, прав они не добавляют.
- Почему здесь: тикет, п. 3, задаёт оба кода ответа; `service.ts` уже разбирает условия так же (`parseConditions`).
- Без него: столбцы проверялись бы только схемой — массив строк, без знания сущности.
- Требование: [Что сделать](../issues/23-filter-columns-and-preview.md#что-сделать), п. 3; [Done when](../issues/23-filter-columns-and-preview.md#done-when), п. 1
- Риски и пробелы test-ов: все проверки — до первой записи, как у остальных полей фильтра.

## 5. PATCH: null снимает, отсутствие не трогает

Code: `apps/api/src/saved-filters/service.ts:279-285` · key lines: 279, 282, 283
```ts
  if (input.columns !== undefined) {
    const columns = await parseColumns(req, entity, input.columns)
    if (!columns.ok) return columns
    if (columns.value !== (row.columns === null ? null : JSON.stringify(row.columns))) {
      set.columns = columns.value
    }
  }
```
- Что делает: `columns` в теле PATCH меняет набор, `null` снимает его. Без поля столбцы не меняются. Тот же набор ещё раз записи не вызывает. Журнал общего фильтра отмечает `columnsChanged`.
- Почему здесь: spec.md, «API», добавляет `columns` к PATCH; тикет, «Done when», п. 1: «`PATCH` с `null` снимает».
- Без него: снять столбцы с фильтра было бы нельзя.
- Требование: [Done when](../issues/23-filter-columns-and-preview.md#done-when), п. 1
- Риски и пробелы test-ов: ответ (`filterResponses`) отдаёт `columns` без столбцов полей, которых спрашивающий не видит (`availableFilterColumns`); тест — «столбец поля, убранного в архив, в ответе пропущен».

## 6. Редактор: галочка решает, что уйдёт в «Зберегти»

Code: `apps/web/src/routes/deals/list/filter-editor.tsx:269-277` · key lines: 274, 275, 276
```tsx
  /**
   * Столбцы запроса «Зберегти» по галочке: стоит — текущие столбцы списка; снята у изменяемого
   * фильтра со столбцами — null (снять); иначе столбцы не отправляются.
   */
  function columnsOf(saveColumns: boolean | undefined, id: string | null) {
    if (!columns || saveColumns === undefined) return {}
    if (saveColumns) return { columns: [...columns] }
    return id !== null && saved?.columns ? { columns: null } : {}
  }
```
- Что делает: галочка есть, только когда список передал редактору свои столбцы (`columns`); у канбана их нет, и галочки там нет. У фильтра со столбцами галочка уже стоит. Снятая галочка у такого фильтра снимает столбцы, у остальных `columns` не отправляется.
- Почему здесь: тикет, п. 4: «при изменении фильтра со столбцами галочка уже стоит». Снятие через `null` принял оркестратор волны на ранней проверке (тикет, «Результат»).
- Без него: галочка не отличала бы «не трогать» от «снять».
- Требование: [Что сделать](../issues/23-filter-columns-and-preview.md#что-сделать), п. 4; [Done when](../issues/23-filter-columns-and-preview.md#done-when), п. 2
- Риски и пробелы test-ов: «Зберегти як новий» у фильтра со столбцами тоже открывается с поставленной галочкой; отдельного теста на это нет.

## 7. Список: выбор фильтра ставит его столбцы

Code: `apps/web/src/routes/deals/list/list-view.tsx:347-359` · key lines: 351, 352, 353, 356, 357, 358
```tsx
    // Столбцы фильтра (тикет crm-filters/23) — вместо текущих и в память браузера, как ручной
    // выбор. Столбец поля, которого нет среди полей списка (удалено, скрыто от роли), не
    // показывается (shownColumns); пока поля не загрузились, `custom.<id>` остаётся.
    const known: readonly string[] = LIST_COLUMNS[entity]
    const columns = (filter?.columns ?? []).filter((key) =>
      fields.isSuccess
        ? allColumns[key] !== undefined
        : known.includes(key) || key.startsWith(CUSTOM_FIELD_PREFIX),
    )
    if (columns.length > 0) {
      setVisible(columns)
      storeColumns(userId, entity, columns)
    }
```
- Что делает: пункт меню «Фільтр» с сохранёнными столбцами ставит их вместо текущих, в их порядке, и запоминает в браузере, как окно «Колонки». Столбец удалённого или скрытого поля пропускается. Фильтр без столбцов и фильтр, у которого не осталось ни одного известного столбца, столбцы не меняют. Экран «Задачі» делает то же в `tasks-page.tsx` по `TASK_COLUMNS`.
- Почему здесь: тикет, п. 5, называет `list-view.tsx` и ручной выбор (`list-view.tsx:59-83`, теперь `readColumns`/`storeColumns`) как образец.
- Без него: сохранённые столбцы ни на что бы не влияли.
- Требование: [Что сделать](../issues/23-filter-columns-and-preview.md#что-сделать), п. 5; [Done when](../issues/23-filter-columns-and-preview.md#done-when), п. 3–4
- Риски и пробелы test-ов: столбцы ставит только выбор пункта меню. Открытие списка с фильтром из адреса или памяти браузера и сохранение фильтра столбцы не меняют. Мутант этого условия делает красными два теста `filter-columns.test.tsx` (тикет, «Результат»).

## 8. «Попередній перегляд» — мимо выдачи списка

Code: `apps/web/src/routes/deals/list/list-view.tsx:364-379` · key lines: 366, 367, 368
```tsx
  async function previewFilter(filter: FilterGroup): Promise<FilterPreview> {
    const keys = shownColumns.slice(0, 3)
    const [page, total] = await Promise.all([
      api.page(projectId, entity, { filter, sort: defaultSort, limit: PREVIEW_ROWS }),
      api.count(projectId, entity, { filter }),
    ])
    return {
      headers: keys.map(columnLabel),
      rows: page.items.map((row) => ({
        id: (row as { id: string }).id,
        cells: keys.map((key) => allColumns[key]?.cell(row)),
      })),
      count: total.count,
      approximate: total.approximate,
    }
  }
```
- Что делает: кнопка редактора просит существующий список сущности с `filter=` и `limit=10` и счётчик, прямо через API, а не через запросы списка. Поэтому список за редактором и выбор меню не меняются. Строка — первые три показанных столбца. Отказ сервера редактор показывает текстом под кнопкой; незаполненное условие — прежней подсказкой, без запроса.
- Почему здесь: тикет, п. 4: «запрос — существующий список сущности с `filter=` и `limit=10` плюс счётчик». Для этого в `lists-api.ts` появился необязательный `limit` (разрешено оркестратором).
- Без него: увидеть результат условий можно было бы только «Застосувати», которое меняет список.
- Требование: [Что сделать](../issues/23-filter-columns-and-preview.md#что-сделать), п. 4; [Done when](../issues/23-filter-columns-and-preview.md#done-when), п. 2
- Риски и пробелы test-ов: у API задач нет счётчика, поэтому экран «Задачі» берёт свой список целиком (до 1000 задач) и показывает его длину, с «≈» при обрезке. Это до пяти запросов на одно нажатие.

## 9. Что сознательно не меняли

- `apps/web/src/routes/deals/kanban-page.tsx` — файл тикета 19 той же волны. На канбане столбцы фильтра не применяются; галочки и перегляда там нет, пока канбан не передаст редактору `columns` и `preview`.
- `apps/web/src/routes/tasks/tasks-screen-api.ts` и API задач: счётчик задач вне тикета.
- `tasks-page-parts.tsx` по-прежнему берёт `TASK_COLUMNS` из `task-columns.ts`, который теперь повторно экспортирует список из `@alpi/shared`.

## 10. Как проверено

- `pnpm vitest run packages/shared/src/saved-filters/columns.test.ts` — exit 0.
- `pnpm vitest run packages/db/src/saved-filter-columns.test.ts`, `packages/db/src/saved-filters.test.ts`, `packages/db/src/project-isolation.test.ts` — exit 0.
- `pnpm vitest run apps/api/src/saved-filters/columns.test.ts` — exit 0; `filters.test.ts`, `api-key.test.ts`, `favorites.test.ts`, `starter.test.ts`, `apps/api/src/http/http.test.ts` — exit 0.
- Тесты apps/web — по одному файлу: `filter-editor.test.tsx`, `filter-columns.test.tsx`, `tasks-page.test.tsx`, `lists.test.tsx`, `custom-fields.test.tsx`, `list-menu.test.tsx`, `kanban-page.test.tsx`, тесты `components/filter-menu`, `i18n.test.ts` — exit 0.
- `gate fast` — exit 0, `[gate] green`. Девять мутантов правил тикета красные.

## Проверить себя

1. Почему поле контакта у фильтра сделок — 422, а столбец `phone` у того же фильтра — 400?
   - Ответ: `custom.…` ищется в каталоге роли среди своих полей сущности; не найдено — это «неизвестное поле» (`unknownCustomField`), API отвечает 422, как на условие. `phone` — системный ключ, которого нет среди столбцов сделок, это ошибка тела с путём, 400.
   - Строки: `packages/shared/src/saved-filters/columns.ts:88-95`
2. Почему «Попередній перегляд» не меняет список за редактором?
   - Ответ: он зовёт `api.page` и `api.count` напрямую, а не запросы списка с их ключами кэша, и не трогает выбор меню.
   - Строки: `apps/web/src/routes/deals/list/list-view.tsx:366-369`
3. Что происходит со столбцами, если снять галочку при изменении фильтра без столбцов?
   - Ответ: ничего: `columns` не отправляется, потому что у сохранённого фильтра `columns` пусто. `null` уходит только у фильтра, у которого столбцы были.
   - Строки: `apps/web/src/routes/deals/list/filter-editor.tsx:274-276`

## 11. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] filter-columns.test.tsx идут близко к таймауту Vitest 5 с — под нагрузкой возможен ложно-красный прогон.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 90377
> - could not verify: галочка в окне «Зберегти» экрана «Задачі» на скриншоте (за краем панели; покрыта tasks-page.test.tsx).
> - could not verify: галочка уже стоит у сохранённого фильтра со столбцами — только по filter-editor.test.tsx.
> - could not verify: пункт (manual), сверка с Pipedrive — за владельцем.
