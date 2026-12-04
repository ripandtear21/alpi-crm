# Code story — crm-filters 08: Меню «Фільтр» в списках сделок, контактов и организаций, выбор меню в адресе, переход на /v1/filters

Kind: pr · Epic: crm-filters · Ticket: 08 · PR: - · Language: ru

## 1. Что было не так

Список сделок фильтровался кнопкой «Фільтр» (редактор условий) и меню «Збережені фільтри», которое читало старый путь `/v1/saved-filters`. Меню «Фільтр» тикета 07 (вкладки «Обране», «Власники», «Фільтри», «+ Новий фільтр») к спискам подключено не было; в адресе жили только дерево условий и сортировка (тикет 12). «Все по фильтру» массовых операций брало только дерево условий, а счётчик «Знайдено: N» считал по нему же. В меню тикета 07 название фильтра не обрезалось многоточием, а на 320 px строка выходила за список.
- Требование: [Что сделать](../issues/08-deals-list-kanban-menu.md#что-сделать)

## 2. Выбор меню из адреса: в меню один пункт

Code: `apps/web/src/routes/deals/list/list-selection.ts:144-162` · key lines: 147, 148, 150, 151, 155
```ts
  // Один пункт меню; уступившие команда и владелец — быстрыми условиями впереди остальных.
  let selection: FilterSelection = { kind: 'all' }
  const demoted: FilterCondition[] = []
  if (filterId !== null) selection = { kind: 'filter', id: filterId }
  const taken = filterId !== null || !isEmpty(tree)
  if (team !== null) {
    if (taken) demoted.push({ field: OWNER_FIELD, op: 'in_team', value: team })
    else selection = { kind: 'team', teamId: team }
  }
  if (owner !== null) {
    if (taken || team !== null || owner === 'none') demoted.push(ownerQuick(owner))
    else selection = { kind: 'owner', userId: owner }
  }
  const pipeline =
    entity === 'deals' && search.pipeline !== undefined && UUID.test(search.pipeline)
      ? search.pipeline
      : null
  return { selection, quick: [...demoted, ...quick, ...stage], tree, pipeline }
}
```
- Что делает: читает `filter_id`, `filter` (незбережений фильтр тикета 12), `team`, `owner`, `pipeline`, `q` и `stage` в состояние `{selection, quick, tree, pipeline}`. Порядок старшинства: сохранённый фильтр, незбережений фильтр, команда, владелец. Уступившая команда становится быстрым условием «Відповідальний належить команді», владелец — «Відповідальний = …» (`none` — «не задан»). Незбережений фильтр рядом с `filter_id` отбрасывается (строка 135). Этап из ссылки колонки канбана — быстрое условие `stage eq`.
- Почему здесь: тикет называет каталог `apps/web/src/routes/deals/list/**`; spec.md («Меню «Фільтр»») требует, чтобы в меню был выбран либо фильтр, либо владелец. Правило «команда не пропадает молча» и «этап — быстрым условием» — из раннего ревью тикета.
- Без него: ссылка канбана с `filter_id` и `team` молча теряла бы команду, а состояние «фильтр плюс незбережений фильтр» дало бы в меню два пункта сразу.
- Требование: [Что сделать](../issues/08-deals-list-kanban-menu.md#что-сделать), пункт 2
- Риски и пробелы test-ов: `list-selection.test.ts` проверяет каждое правило; мутанты (удалить понижение команды, `owner === 'none'`, отбрасывание дерева при `filter_id`, этап) — красные. Владелец из старой закладки, если он ещё и не виден пользователю, станет быстрым условием, которое сервер отвергнет — проверено только сервером.

## 3. Параметры выдачи: незбережений фильтр — только при «Усі»

Code: `apps/web/src/routes/deals/list/list-selection.ts:177-202` · key lines: 184, 198, 202
```ts
/** Части выбора, которые не зависят от сохранённого фильтра: воронка и незбережений фильтр. */
function baseNodes(state: ListMenuState): FilterNode[] {
  const pipeline: FilterNode[] =
    state.pipeline !== null ? [{ field: 'pipeline', op: 'eq', value: state.pipeline }] : []
  // Корень «І» раскрывается в общую группу (не растёт вложенность), «АБО» — одной группой.
  const tree: FilterNode[] =
    state.selection.kind !== 'all' || isEmpty(state.tree)
      ? []
      : 'and' in state.tree
        ? state.tree.and
        : [state.tree]
  return [...pipeline, ...tree]
}

/**
 * Параметры выдачи списка, счётчика, итога и выгрузки: `filterId` выбранного фильтра и одно
 * дерево — воронка, незбережений фильтр, владелец или команда и быстрые условия через «І».
 */
export function listScope(state: ListMenuState, ownerField = OWNER_FIELD): ListScope {
  const { filterId, filter } = selectionQuery(
    { selection: state.selection, quick: state.quick },
    ownerField,
  )
  const items = [...baseNodes(state), ...(filter ? groupParts(filter).items : [])]
  return { ...(filterId !== null ? { filterId } : {}), filter: { and: items } }
}
```
- Что делает: собирает для списка, счётчика `/v1/deals/count`, итогов и выгрузки `filter_id` выбранного фильтра и одно дерево `filter=` — воронка, незбережений фильтр, владелец или команда и быстрые условия через «І». `selectionQuery` и `groupParts` — из меню тикета 07.
- Почему здесь: тикет, пункт 1: «Запросы — с `filter_id` и `filter=` (быстрые условия)». Почему дерево действует только при «Усі» — решение раннего ревью: состояния «filter_id + tree» не бывает.
- Без него: список и счётчик считали бы по разным деревьям, и число «N угод» не совпало бы с числом строк.
- Требование: [Что сделать](../issues/08-deals-list-kanban-menu.md#что-сделать), пункт 1
- Риски и пробелы test-ов: проверка `selection.kind !== 'all'` — защитная: экран такого состояния не собирает. Мутант без неё выжил в первом прогоне; тест «незбережений фильтр при выбранном пункте меню не действует» добавлен при самопроверке, теперь мутант красный.

## 4. «Все по фильтру» — весь выбор одним деревом

Code: `apps/web/src/routes/deals/list/list-selection.ts:204-228` · key lines: 220, 222, 225
```ts
/**
 * Весь выбор одним деревом для массовой операции «все по фильтру» (API массовых операций
 * принимает только `ids` или `filter`): воронка, незбережений фильтр, условия сохранённого
 * фильтра из `filters`, владелец или команда и быстрые условия. Пустых групп в дереве нет. null —
 * выбранного фильтра нет среди `filters` (удалён или стал невидим): операцию запускать не по чему.
 */
export function bulkFilter(
  state: ListMenuState,
  filters: readonly { id: string; conditions: FilterGroup }[],
  ownerField = OWNER_FIELD,
): FilterGroup | null {
  const chosen = selectionTree(
    { selection: state.selection, quick: state.quick },
    filters,
    ownerField,
  )
  if (!chosen) return null
  const base = baseNodes(state)
  if (base.length === 0) return chosen
  const rest = 'and' in chosen ? chosen.and : [chosen]
  const items = [...base, ...rest]
  // Один незбережений фильтр с корнем «АБО» — как есть, без лишней обёртки.
  const [only] = items
  return items.length === 1 && only && isFilterGroup(only) ? only : { and: items }
}
```
- Что делает: разворачивает сохранённый фильтр (его условия из списка `/v1/filters`), владельца или команду, воронку, незбережений фильтр и быстрые условия в одно дерево для `selection: { filter }`. Пустое быстрое условие не даёт пустой группы.
- Почему здесь: тикет, пункт 6: `parseSelection` в `apps/api/src/bulk/routes.ts` принимает только `ids` или `filter`, API массовых операций не меняется; число сделок операции равно счётчику списка.
- Без него: «все по фильтру» с выбранным «Усі програні» затронуло бы все сделки, а не только проигранные.
- Требование: [Что сделать](../issues/08-deals-list-kanban-menu.md#что-сделать), пункт 6
- Риски и пробелы test-ов: условия сохранённого фильтра берутся из списка фильтров на клиенте; если фильтр изменили в другой вкладке между загрузкой списка и операцией, дерево устарело. `list-menu.test.tsx` проверяет на фейковом API, что операция выбирает ровно сделки счётчика, включая открытую сделку коллеги, которая в выбор не попадает.

## 5. Один пункт меню на экране и сброс удалённого фильтра

Code: `apps/web/src/routes/deals/list/list-view.tsx:322-353` · key lines: 324, 329, 343, 352
```tsx
  // Удалённый или ставший невидимым фильтр (нет в списке фильтров или выдача ответила 404) —
  // «Усі» с сообщением; воронка и быстрые условия остаются.
  const lost = gone || (chosenId !== null && notFound)
  // biome-ignore lint/correctness/useExhaustiveDependencies: сброс — один раз на пропавший фильтр
  useEffect(() => {
    if (!lost) return
    setNotice({ kind: 'status', text: t('menu.gone', { all: tFilters(`menu.all.${entity}`) }) })
    changeMenu({ ...menu, selection: ALL_SELECTION })
  }, [lost])

  /** Пункт меню «Фільтр»; снимает незбережений фильтр — в меню выбран один пункт. */
  function select(selection: FilterSelection) {
    setNotice(null)
    const filter =
      selection.kind === 'filter' ? saved.data?.find((f) => f.id === selection.id) : undefined
    if (filter && filter.unavailableConditions > 0) {
      setNotice({
        kind: 'status',
        text: t('menu.unavailable', { name: filter.name, count: filter.unavailableConditions }),
      })
    }
    changeMenu({ ...menu, selection, tree: EMPTY_FILTER })
  }

  /**
   * «Застосувати» редактора — незбережений фильтр, меню переходит на «Усі»: и у нового фильтра,
   * и у отредактированного сохранённого (тогда это все его условия с правками).
   */
  function applyTree(tree: FilterGroup) {
    setEditor(null)
    changeMenu({ ...menu, selection: ALL_SELECTION, tree })
  }
```
- Что делает: выбранный фильтр, которого нет среди видимых или на который выдача ответила `404 FILTER_NOT_FOUND`, сбрасывается на «Усі угоди» с сообщением. Выбор пункта меню снимает незбережений фильтр. «Застосувати» в редакторе — и нового, и открытого карандашом сохранённого фильтра — переводит меню на «Усі», а дерево хранит все условия редактора.
- Почему здесь: тикет называет `list-view.tsx` (общий для сделок, контактов и организаций) и требует: «Фильтр, который стал невидим или удалён, — сброс на «Усі» с сообщением». Правило «один пункт меню» — из раннего ревью тикета.
- Без него: закладка с удалённым фильтром показала бы ошибку вместо списка; после «Застосувати» из карандаша в адресе остались бы `filter_id` и дерево сразу.
- Требование: [Что сделать](../issues/08-deals-list-kanban-menu.md#что-сделать), пункт 2
- Риски и пробелы test-ов: `list-menu.test.tsx` проверяет оба перехода и сброс вместе с очисткой `localStorage`; мутант `lost = false` — красный. Пока список фильтров не загружен, выдача с `filter_id` ждёт (`ready`), поэтому первая отрисовка без строк чуть дольше.

## 6. Ссылка «Канбан» переносит выбор списка

Code: `apps/web/src/routes/deals/list/deals-list-page.tsx:120-130` · key lines: 126, 127
```tsx
/**
 * Параметры канбана с выбором списка: тот же выбор меню, воронка и быстрые условия. Незбережений
 * фильтр передаётся и пустым (без сохранённого фильтра): иначе канбан до тикета crm-filters/19
 * подставил бы свой последний выбор вместо выбора списка.
 */
function kanbanSearch(menu: ListMenuState): KanbanMenuSearch {
  const search = menuSearchOf(menu)
  return search.filter_id === undefined && search.filter === undefined
    ? { ...search, filter: JSON.stringify(menu.tree) }
    : search
}
```
- Что делает: ссылка «Канбан» несёт те же `filter_id`, `team`, `owner`, `pipeline` и `q`, что адрес списка; без сохранённого фильтра — ещё и `filter`, даже пустой.
- Почему здесь: тикет, пункт 2: параметры адреса списка и канбана — `filter_id`, `team`, `q`, а для канбана ещё `sort` и `closed` (маршрут — `router.tsx`, `keptKanbanParams`). Сам канбан читает их только в тикете 19.
- Без него: Playwright-шаг «перейти в канбан — тот же фильтр в адресе» не выполнился бы.
- Требование: [Что сделать](../issues/08-deals-list-kanban-menu.md#что-сделать), пункт 2
- Риски и пробелы test-ов: канбан до тикета 19 эти параметры только хранит в адресе, но не применяет к колонкам. Шаг 6 `e2e/crm-rates-acceptance.spec.ts` идёт под администратором: команды проекта (`GET /v1/teams`) сессии видны по праву «Користувачі та ролі: перегляд», у роли «Менеджер» его нет, и у менеджера условие «належить команді» без вариантов (первый прогон CI упал на этом). Локально шаг не запускался — его проверяет CI.

## 7. Старый путь /v1/saved-filters снят

Code: `apps/api/src/app.ts:176-181` · key lines: 178, 179
```ts
      // Сохранённые фильтры (тикет crm-filters/04): /v1/filters — сессией и ключом API;
      // «Обране» (/v1/filter-favorites) и закреплённые (/v1/filter-pins) — только сессией.
      // Старый путь /v1/saved-filters снят тикетом crm-filters/08: экраны перешли на /v1/filters.
      .route('/filters', filtersRoutes())
      .route('/filter-favorites', filterFavoritesRoutes())
      .route('/filter-pins', filterPinsRoutes())
```
- Что делает: маршрута `/v1/saved-filters` больше нет (файлы `apps/api/src/saved-filters/legacy.ts` и `legacy.test.ts` удалены); экраны читают и сохраняют фильтры через `/v1/filters` (`api.menu` в `lists-api.ts`).
- Почему здесь: тикет, пункт 4, называет `apps/api/src/app.ts`.
- Без него: два пути к одним фильтрам с разной формой ответа (`filter`/`canDelete` против `conditions`/`canEdit`).
- Требование: [Что сделать](../issues/08-deals-list-kanban-menu.md#что-сделать), пункт 4
- Риски и пробелы test-ов: внешний клиент с ключом API, если он звал `/v1/saved-filters`, теперь получит 404 — так и требует тикет. `apps/api/src/filters/legacy-path.test.ts` проверяет 404 на GET, POST и DELETE.

## 8. Раскладка строки меню

Code: `apps/web/src/components/filter-menu/filter-menu.css:81-104` · key lines: 82, 83, 84, 97, 98
```css
.filter-menu__main {
  display: block;
  flex: 1 1 0;
  min-width: 7em;
  overflow: hidden;
  text-align: start;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.filter-menu__main[aria-checked="true"] {
  box-shadow: inset 2px 0 0 var(--accent-solid);
  font-weight: 600;
}

.filter-menu__meta {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--ink-3);
  font-size: var(--fs-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
}
```
- Что делает: название фильтра — блок, многоточие срабатывает; от названия остаётся не меньше 7em; метки сжимаются и тоже обрезаются.
- Почему здесь: тикет, пункт 7, называет файл и причину: `display: flex` от `.ui-popup__item` ломает многоточие, метки не сжимаются.
- Без него: на 375 px от названия оставался один символ, на 320 px строка выходила за список.
- Требование: [Что сделать](../issues/08-deals-list-kanban-menu.md#что-сделать), пункт 7
- Риски и пробелы test-ов: jsdom не считает раскладку — `filter-menu-css.test.ts` проверяет только правила CSS. Ширины 1280, 375 и 320 px проверяет шаг 7 `e2e/crm-rates-acceptance.spec.ts`, локально не запускался.

## 9. Что сознательно не меняли

- `filter-editor.tsx` и `filter-options.ts` — тикет исключает их из своих файлов.
- `playwright.config.ts` — путь проверки; шаги Playwright добавлены в существующий `e2e/crm-rates-acceptance.spec.ts`.
- Канбан не применяет `filter_id`, `team`, `q`, `sort` и `closed` — это тикет 19; маршрут только сохраняет их в адресе.
- «Зберегти як фільтр» у быстрых условий (компонент тикета 07) не включает воронку и незбережений фильтр.

## 10. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/list/list-menu.test.tsx apps/web/src/routes/deals/list/list-selection.test.ts apps/web/src/routes/deals/list/lists.test.tsx` — exit 0 (67 тестов).
- `pnpm vitest run apps/api/src/filters/legacy-path.test.ts apps/api/src/filters/lists.test.ts apps/api/src/filters/custom-fields.test.ts` — exit 0 (50 тестов).
- `gate fast` — exit 0, `[gate] green` (lint, typecheck).
- Восемь мутантов правил выбора (старшинство адреса, понижение команды и владельца, этап, дерево только при «Усі» в адресе и в выдаче, null у «все по фильтру», сброс удалённого фильтра) — все красные; два из них выжили в первом прогоне и убиты новым тестом.
- Playwright-шаги (`e2e/crm-rates-acceptance.spec.ts` шаги 3, 5, 6, 7, `e2e/acceptance.spec.ts`, `e2e/fields-acceptance.spec.ts`) локально не запускались по правилу владельца — их проверяет CI.

## Проверить себя

1. Адрес `?filter_id=<фильтр>&team=<команда>`: что покажет меню и куда денется команда?
   - Ответ: в меню — сохранённый фильтр; команда станет первым быстрым условием «Відповідальний належить команді», выборка не расширится.
   - Строки: `apps/web/src/routes/deals/list/list-selection.ts:147-152`
2. Почему «все по фильтру» не передаёт `filter_id`, как список?
   - Ответ: API массовых операций принимает только `ids` или `filter`; поэтому условия сохранённого фильтра разворачиваются в дерево на клиенте вместе с воронкой и быстрыми условиями.
   - Строки: `apps/web/src/routes/deals/list/list-selection.ts:215-228`
3. Пользователь открыл карандашом «Мої програні», поправил условие и нажал «Застосувати». Что будет в адресе?
   - Ответ: `filter=` со всеми условиями редактора и без `filter_id`: меню переходит на «Усі», сохранённый фильтр не меняется.
   - Строки: `apps/web/src/routes/deals/list/list-view.tsx:350-353`

## 11. Что нашёл review и что осталось

> VERIFIED
> Noted: .scratch/crm-filters/issues/08-deals-list-kanban-menu.md:23 — у пунктов 2 (Playwright) и 7 (pnpm verify) нет строки evidence; их даст ci-check на зелёном CI b355dc7 (low). .scratch/crm-filters/stories/08-deals-list-kanban-menu.md:193 — фраза «внешний клиент с ключом API теперь получит 404» неточна: старый путь принимал только сессию (low). packages/shared/src/filters/index.ts:860 — комментарий ссылается на GET /v1/saved-filters (low, вне диффа)
> could not verify: e2e-шаги 6 и 7 локально не запускались (в CI на b355dc7 зелёные); мутанты list-selection.ts:135,141,173,183,220 не повторялись; скриншоты списка организаций не снимались
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 122873

Code: `.scratch/crm-filters/issues/08-deals-list-kanban-menu.md:23-23` · key lines: 23

```md
- `apps/web/src/router.tsx`
```

Code: `.scratch/crm-filters/stories/08-deals-list-kanban-menu.md:193-193` · key lines: 193

```md
- Риски и пробелы test-ов: внешний клиент с ключом API, если он звал `/v1/saved-filters`, теперь получит 404 — так и требует тикет. `apps/api/src/filters/legacy-path.test.ts` проверяет 404 на GET, POST и DELETE.
```

Code: `packages/shared/src/filters/index.ts:860-860` · key lines: 860

```ts
/** Сохранённый фильтр в ответах API (`GET /v1/saved-filters`). */
```
