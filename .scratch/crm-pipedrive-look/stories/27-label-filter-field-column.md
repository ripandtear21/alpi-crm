# Code story — crm-pipedrive-look 27: Поле «Мітки» в редакторе фильтра и колонка «Мітки» в списке сделок

Kind: pr · Epic: crm-pipedrive-look · Ticket: 27 · PR: - · Language: ru

## 1. Что было не так

Тикет 44 добавил в язык условий поле `labels` типа `id_set`: восемь операторов, значение — список id меток. Редактор фильтра его уже показывал, потому что перебирает все поля `FILTER_FIELDS`, но без перевода и с общими подписями операторов. Значение выбиралось одиночным списком, и такое условие `parseFilter` отвергал: у `id_set` значение должно быть списком при любом операторе. В списке сделок колонки «Мітки» не было, хотя API уже отдаёт `labelIds` в строке.
- Требование: [Что сделать](../issues/27-label-filter-field-column.md#что-сделать)

## 2. Значение «Мітки» — флажки с чипами, удалённая метка — «видалена мітка»

Code: `apps/web/src/components/filter-menu/condition-row.tsx:527-563` · key lines: 529, 532, 537, 538, 551
```tsx
  function labelSetControl(choices: FilterOption[]) {
    const selected = Array.isArray(condition.value) ? condition.value.map(String) : []
    const gone = selected.filter((id) => !choices.some((choice) => choice.value === id))
    const items: FilterOption[] = [
      ...choices,
      ...gone.map((id) => ({ value: id, label: t('editor.deletedLabel') })),
    ]
    const toggle = (id: string, on: boolean) => {
      const next = items
        .map((item) => item.value)
        .filter((value) => (value === id ? on : selected.includes(value)))
      set(next.length === 0 ? undefined : next)
    }
    return (
      <fieldset className="ui-field condition-values__item deal-label-picker__list">
        <legend className="ui-field__label">{t('editor.value')}</legend>
        {items.length === 0 ? (
          <p className="deal-label-picker__empty">{t('editor.noLabels')}</p>
        ) : (
          items.map((item) => (
            <Checkbox
              key={item.value}
              label={
                item.color ? (
                  <LabelChip label={{ name: item.label, color: item.color }} variant="dot" />
                ) : (
                  item.label
                )
              }
              checked={selected.includes(item.value)}
              disabled={readOnly}
              onChange={(event) => toggle(item.value, event.currentTarget.checked)}
            />
          ))
        )}
      </fieldset>
    )
```
- Что делает: у поля типа `id_set` (строка 737) вместо одиночного списка — флажок на каждую метку справочника с чипом `LabelChip`. Выбранный id, которого нет в справочнике, остаётся отмеченным флажком «видалена мітка», id на экран не выходит. Значение — всегда список в порядке справочника. Сняли последний флажок — значения нет, и редактор просит «Заповніть значення».
- Почему здесь: тикет просит выбор меток через `LabelChip` и «видалена мітка». Ветки `id_set` в строке условия не было. Файл добавлен в «Where in code» по решению оркестратора после ранней проверки.
- Без него: условие «Мітки = A» уходило бы строкой, а не списком, и `parseFilter` его отвергал бы. Сохранённый фильтр с удалённой меткой показывал бы пустой выбор.
- Требование: [Done when](../issues/27-label-filter-field-column.md#done-when), п. 1 и 3
- Риски и пробелы test-ов: мутант «удалённые id не показываются» роняет `label-conditions.test.tsx`. Справочник без права на него или ещё не пришедший даёт «Міток немає» — тестом это не проверено.

## 3. Подписи операторов и сохранение выбора при смене оператора

Code: `apps/web/src/components/filter-menu/condition-row.tsx:207-212` · key lines: 210, 212
```tsx
    // У нескольких вариантов и набора меток значение — список при любом операторе.
    const multi =
      customFieldOf(next.field, context.customFields)?.field.type === 'multi_option' ||
      specOf(context.entity, next.field).type === 'id_set'
    const shapeChanged =
      (!multi && isList(current.op) !== isList(change.op)) ||
```
- Что делает: при смене оператора у `id_set`, как у пользовательского поля «несколько вариантов», выбранные метки остаются: форма значения не меняется. Подписи операторов берутся из `filters:opsByType.labels` (строки 463-464): «є», «не є», «є всі», «немає всіх», «є будь-яка з», «немає жодної з», «порожньо», «не порожньо».
- Почему здесь: подписи восьми операторов перечислены в тикете, «Что сделать». Почему выбор сохраняется при смене оператора — not recorded: так уже ведёт себя «несколько вариантов» в этом файле.
- Без него: переход «є будь-яка з» → «є» сбрасывал бы выбранные метки (`isList` у `in` и `eq` разный).
- Требование: [Что сделать](../issues/27-label-filter-field-column.md#что-сделать), п. 1
- Риски и пробелы test-ов: мутанты «подпись `labels` → общая» и «`id_set` не считается списком» роняют `label-conditions.test.tsx`.

## 4. Варианты меток: `labels` у сделок, `deal.labels` у контактов, организаций и задач

Code: `apps/web/src/routes/deals/list/filter-options.ts:122-125` · key lines: 124
```ts
    // «Мітки» (тикет crm-pipedrive-look/27): вариант с цветом — строка условия рисует чип метки.
    ...(labels
      ? { labels: labels.map((l) => ({ value: l.id, label: l.name, color: l.color })) }
      : {}),
```
- Что делает: метки справочника становятся вариантами поля с цветом (`FilterOption.color`). `relatedFilterOptions` переносит их в `deal.labels` (строка 162), `taskFilterOptions` берёт их оттуда. Справочник читает `useConditionDirectories` через `useDealLabels(projectId)`: тот же кэш, что у карточек канбана. Экраны сделок, контактов и организаций уже передают всё, что вернул `useConditionDirectories`. В `tasks-page.tsx` добавлена передача `labels`.
- Почему здесь: тикет называет `filter-options.ts` и просит `deal.labels` в фильтрах контактов, организаций и задач. Чтение через `useDealLabels` — находка ранней проверки.
- Без него: у поля не было бы ни одной метки, только «Міток немає».
- Требование: [Что сделать](../issues/27-label-filter-field-column.md#что-сделать), п. 1
- Риски и пробелы test-ов: мутант «без `labels` в списке `deal.*`» роняет `filter-options.test.ts`. Фильтр задач с метками проверен только этим модульным тестом, без теста экрана.

## 5. Колонка «Мітки»: чипы меток строки, без сортировки

Code: `packages/shared/src/filters/index.ts:861-867` · key lines: 862, 864
```ts
/** Колонки списка сделок без сортировки: «Мітки» — набор, а не одно значение (тикет 27). */
const DEAL_UNSORTED = ['labels'] as const
type DealUnsorted = (typeof DEAL_UNSORTED)[number]
const DEAL_SORTED_COLUMNS = LIST_COLUMNS.deals.filter(
  (column): column is Exclude<ListColumn<'deals'>, DealUnsorted> =>
    !(DEAL_UNSORTED as readonly string[]).includes(column),
)
```
- Что делает: `labels` есть в `LIST_COLUMNS.deals`, но не в `SORTABLE_COLUMNS.deals`. Поэтому `parseSort('deals', 'labels:asc')` возвращает null, заголовок колонки — не кнопка, а `DEAL_SORT_SPECS` сервера (`apps/api/src/deals/board.ts`) не требует для неё правила сортировки. Ячейка задана в `deals-list-page.tsx:446-462`: `labelsOf` из ленты меток канбана, чипы `LabelChip`. Метка, которой нет в справочнике, не видна.
- Почему здесь: «Сортировки по ней нет» — тикет, «Что сделать», п. 2. Почему набор не сортируется — not recorded, кроме фразы тикета.
- Без него: `SORTABLE_COLUMNS.deals` собирался из всех колонок списка, и колонка `labels` потребовала бы SQL-сортировки на сервере.
- Требование: [Done when](../issues/27-label-filter-field-column.md#done-when), п. 2
- Риски и пробелы test-ов: `sort.test.ts` и `lists.test.tsx` теперь пропускают `labels` в проверке «каждая колонка сортируется». CSV-выгрузка с `columns=labels` даёт пустую колонку с заголовком `labels`: файл `apps/api/src/export/deals.ts` принадлежит тикету 47, долг вынесен отдельно.

## 6. Что сознательно не меняли

- `apps/web/src/routes/deals/list/list-view.tsx`: правка там не понадобилась. Ячейки колонок задаёт страница, а `list-view.tsx` берёт сортировку из `SORTABLE_COLUMNS` и заголовок из `lists:column.deals.labels`.
- CSV-выгрузку (`apps/api/src/export/deals.ts`) — файл тикета 47.

## 7. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/list/label-conditions.test.tsx apps/web/src/routes/deals/list/filter-options.test.ts apps/web/src/i18n/i18n.test.ts packages/shared/src/filters/sort.test.ts` — 39 тестов, exit 0.
- Экраны, которые теперь читают справочник меток: тесты `routes/deals/list`, `routes/contacts`, `routes/organizations`, `routes/tasks`, `kanban-page.test.tsx`, `components/filter-menu`. Общий прогон 42 файлов дал 16 таймаутов под нагрузкой и одно настоящее падение (`lists.test.tsx`: заголовок «Мітки» не кнопка; тест поправлен). Повтор упавших файлов тремя группами — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (4) — все красные.

## Проверить себя

1. Почему у условия «Мітки = Гаряча» значение — список из одного id, а не строка?
   - Ответ: у поля типа `id_set` значение любого оператора со значением — список: набор меток сравнивается целиком. Поэтому `labelSetControl` всегда отдаёт список, а одиночный выбор `parseFilter` отверг бы.
   - Строки: `apps/web/src/components/filter-menu/condition-row.tsx:534-538`
2. Что увидит пользователь, если метку из сохранённого фильтра удалили?
   - Ответ: отмеченный флажок «видалена мітка» вместо id. Сняв его, пользователь уберёт id из условия.
   - Строки: `apps/web/src/components/filter-menu/condition-row.tsx:529-533`
3. Почему серверу не понадобилось правило сортировки для новой колонки?
   - Ответ: `labels` исключена из `SORTABLE_COLUMNS.deals` через `DEAL_UNSORTED`, а тип `SortableColumn<'deals'>` и `DEAL_SORT_SPECS` выводятся из этого списка.
   - Строки: `packages/shared/src/filters/index.ts:861-867`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: проверка сужена до rebase на 7d4d1946 (тикеты 12 и 48 в main): колонка меток в общем объекте колонок (deals-list-page.tsx:421, ячейка :490-506) не обходится переключателем видов; ключи переводов lists.json и filters.json не задвоены; tasks-page.tsx:318-327 целы; прежний вердикт VERIFIED на 0ec6d9fe остаётся в силе
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 34694
