# Code story — crm-filters 12: Фильтр списка и канбана сделок не сбрасывается после перехода в карточку сделки

Kind: pr · Epic: crm-filters · Ticket: 12 · PR: - · Language: ru

## 1. Что было не так

Владелец при приёмке crm-rates заметил: фильтр списка сделок сбрасывается после перехода в карточку сделки и обратно. Фильтр списка жил только в `useState` экрана, фильтр и ответственный канбана — тоже; после возврата экран открывался заново с пустым фильтром. Ссылка «Канбан» из списка вела на канбан без фильтра.
- Требование: [Что сделать](../issues/12-keep-filter-after-deal-card.md#что-сделать)

## 2. Список сообщает о смене фильтра и сортировки

Code: `apps/web/src/routes/deals/list/list-view.tsx:230-243` · key lines: 235, 242
```tsx
  function changeFilter(next: FilterGroup) {
    setFilter(next)
    setSelected(new Set())
    setAllByFilter(false)
    setFilterOpen(false)
    onViewChange?.({ filter: next, sort })
  }

  function toggleSort(column: string) {
    const direction = sortColumn === column && sortDirection === 'asc' ? 'desc' : 'asc'
    const next = `${column}:${direction}`
    setSort(next)
    onViewChange?.({ filter, sort: next })
  }
```
- Что делает: каждое изменение фильтра (панель «Фільтр», сохранённый фильтр из «Збережені фільтри») и сортировки отдаётся наверх через необязательное свойство `onViewChange`. Сам фильтр по-прежнему живёт в состоянии `ListView`; начальные значения приходят свойствами `initialFilter` и `initialSort`.
- Почему здесь: тикет называет `list-view.tsx` и требует, чтобы запись в адрес шла через необязательное свойство: `ListView` общий со списками контактов и организаций, они свойство не передают и ведут себя как раньше.
- Без него: экран списка сделок не узнаёт о новом фильтре и не может записать его в адрес.
- Требование: [Что сделать](../issues/12-keep-filter-after-deal-card.md#что-сделать), пункт 1
- Риски и пробелы test-ов: свойство названо `onViewChange`, а не `onFilterChange` из тикета — одно свойство несёт и фильтр, и сортировку, которые тикет тоже просит писать в адрес.

## 3. Экран списка сделок пишет вид в адрес и в память браузера

Code: `apps/web/src/routes/deals/list/deals-list-page.tsx:186-199` · key lines: 187, 190, 195, 196
```tsx
  // Показанный фильтр — для ссылки «Канбан»; сам фильтр живёт в ListView.
  const [shownFilter, setShownFilter] = useState(() => initialFilter(search, userId, projectId))
  const [opened] = useState(() => ({ filter: shownFilter, sort: sortFromSearch(search.sort) }))

  useEffect(() => storeFilter(userId, projectId, shownFilter), [userId, projectId, shownFilter])

  function changeView(view: { filter: FilterGroup; sort: string }) {
    setShownFilter(view.filter)
    // Воронка и этап ссылки канбана уже стали условиями фильтра — в адресе остаётся он один.
    onSearchChange?.({
      ...(conditionCount(view.filter) > 0 ? { filter: JSON.stringify(view.filter) } : {}),
      ...(view.sort !== DEFAULT_SORT ? { sort: view.sort } : {}),
    })
  }
```
- Что делает: при открытии берёт фильтр из адреса (`pipeline`, `stage`, `filter`), а без них — последний фильтр из `localStorage` по пользователю и проекту; сортировка — из параметра `sort`, негодная — по умолчанию. При изменении пишет в адрес только `filter` и `sort`: воронка и этап из ссылки канбана уже стали условиями фильтра, и без этого они добавились бы ещё раз при следующем открытии. Маршрут (`router.tsx`) меняет адрес с `replace: true` — без новой записи истории.
- Почему здесь: тикет называет `deals-list-page.tsx` и параметры адреса `dealsListRoute` в `router.tsx`. Почему адрес, а не только память: возврат «назад» браузера и закладка должны открыть тот же вид — так записано в тикете и в spec.md («выбор сохраняется в адресе и `localStorage`»).
- Без него: возврат из карточки сделки снова открывает список без фильтра.
- Требование: [Что сделать](../issues/12-keep-filter-after-deal-card.md#что-сделать), пункты 1, 3, 5; [Done when](../issues/12-keep-filter-after-deal-card.md#done-when), пункт 1
- Риски и пробелы test-ов: роутер TanStack хранит строку с JSON в адресе в кавычках (`filter=%22%7B…`) — адрес длиннее, но читается обратно той же строкой. Последний фильтр из памяти подставляется только при адресе без `pipeline`, `stage` и `filter`.

## 4. Ссылка «Канбан» переносит фильтр и воронку

Code: `apps/web/src/routes/deals/list/deals-list-page.tsx:98-114` · key lines: 100, 107, 109, 112
```tsx
function kanbanSearch(filter: FilterGroup): KanbanSearch {
  if (!('and' in filter)) return { filter: JSON.stringify(filter) }
  const pipeline = filter.and.find(
    (node): node is FilterCondition & { value: string } =>
      'field' in node &&
      node.field === 'pipeline' &&
      node.op === 'eq' &&
      typeof node.value === 'string',
  )
  const rest = filter.and.filter((node) => node !== pipeline)
  const [only] = rest
  const kanbanFilter = rest.length === 1 && only && 'and' in only ? only : { and: rest }
  return {
    ...(pipeline ? { pipeline: pipeline.value } : {}),
    filter: JSON.stringify(kanbanFilter),
  }
}
```
- Что делает: условие «воронка = …» верхнего уровня становится параметром `pipeline` канбана, остальное — его фильтром; единственная вложенная группа «І» разворачивается. Фильтр передаётся и пустым, чтобы канбан не подставил свой последний выбор вместо выбора списка.
- Почему здесь: ссылка канбана «Список» (`listHref`) добавляет воронку условием фильтра; без обратного шага каждый круг список → канбан → список добавлял бы ещё одно условие воронки и ещё один уровень вложенности.
- Без него: канбан открывался без фильтра списка.
- Требование: [Что сделать](../issues/12-keep-filter-after-deal-card.md#что-сделать), пункт 4
- Риски и пробелы test-ов: условие ответственного, которое ссылка «Список» дописывает в фильтр, обратно в выбор «Відповідальний» не превращается — на канбане оно остаётся условием фильтра (сделки те же, выбор показывает «Усі»).

## 5. Канбан: фильтр и ответственный — из адреса или из памяти

Code: `apps/web/src/routes/deals/kanban-page.tsx:143-157` · key lines: 148, 152, 153
```tsx
/**
 * Начальный вид: фильтр или ответственный в адресе важнее; без них — последний выбор этого
 * пользователя в проекте (переход по «Угоди» из меню), как воронка.
 */
function initialView(search: KanbanSearch, userId: string, projectId: string): KanbanView {
  if (search.filter !== undefined || search.owner !== undefined) return viewFromSearch(search)
  try {
    const raw = window.localStorage.getItem(`${VIEW_STORAGE_KEY}.${userId}.${projectId}`)
    const stored: unknown = raw ? JSON.parse(raw) : null
    if (typeof stored === 'object' && stored !== null) return viewFromSearch(stored)
  } catch {
    // Испорченная запись — без фильтра.
  }
  return { filter: EMPTY_FILTER, owner: undefined }
}
```
- Что делает: выбирает начальный фильтр и ответственного: параметры адреса важнее памяти браузера, без них — последний выбор. И адрес, и память проходят одну проверку `viewFromSearch`: негодный фильтр (старая закладка) молча отбрасывается через `dealFilterFromSearch`, ответственный — только «me», «none» или id.
- Почему здесь: тикет называет `kanban-page.tsx` и требует хранить выбор «как воронку» — воронка уже хранится в `localStorage` этого файла.
- Без него: переход по «Угоди» из меню открывает канбан без последнего фильтра.
- Требование: [Что сделать](../issues/12-keep-filter-after-deal-card.md#что-сделать), пункты 2, 3, 5; [Done when](../issues/12-keep-filter-after-deal-card.md#done-when), пункт 2
- Риски и пробелы test-ов: адрес с одной воронкой (`?pipeline=…`) считается адресом без выбора — к нему подставляется последний фильтр из памяти.

## 6. Канбан: показанный вид — в адресе с заменой записи

Code: `apps/web/src/routes/deals/kanban-page.tsx:308-320` · key lines: 313, 314, 316, 320
```tsx
    active[0]
  // В адресе — показанный вид: воронка (и когда её там не было, и когда там чужая или архивная),
  // фильтр и ответственный; запись заменяется, а не добавляется.
  const shownPipelineId = pipeline?.id
  const shown = searchOfView(view)
  const inAddress = JSON.stringify([search.pipeline, search.filter, search.owner])
  const wanted = JSON.stringify([shownPipelineId, shown.filter, shown.owner])
  useEffect(() => {
    if (shownPipelineId !== undefined && wanted !== inAddress) {
      onSearchChange?.({ pipeline: shownPipelineId, ...searchOfView(view) })
    }
  }, [shownPipelineId, view, wanted, inAddress, onSearchChange])
  useEffect(() => storeView(userId, projectId, view), [userId, projectId, view])
```
- Что делает: прежний эффект, который писал в адрес только воронку (тикет crm-deals/15), теперь сравнивает с адресом всю тройку «воронка, фильтр, ответственный» и заменяет адрес, когда они расходятся; второй эффект запоминает фильтр и ответственного в `localStorage`. Маршрут `dealsRoute` (`router.tsx`) меняет адрес с `replace: true`.
- Почему здесь: тикет называет параметры адреса `dealsRoute` рядом с `pipeline`; запись через сравнение со строкой, а не на каждый рендер, не даёт эффекту зациклиться.
- Без него: возврат «назад» из карточки сделки открывает канбан без фильтра и ответственного.
- Требование: [Что сделать](../issues/12-keep-filter-after-deal-card.md#что-сделать), пункт 2; [Done when](../issues/12-keep-filter-after-deal-card.md#done-when), пункт 2
- Риски и пробелы test-ов: пока канбан открыт, адрес без параметров (щелчок по «Угоди» в меню) не сбрасывает вид — эффект возвращает в адрес показанный выбор.

## 7. Что сознательно не меняли

- `filter-options.ts` (`dealFilterFromSearch`) — вне списка файлов тикета; проверка негодного фильтра используется как есть.
- `playwright.config.ts` — путь проверки, которого нет в списке файлов тикета; поэтому шаги Playwright добавлены в существующий сценарий `e2e/crm-rates-acceptance.spec.ts` (там уже есть фильтр «Етап = …» и «Статус = Відкрита» из тикета), а не новым файлом с новым проектом.
- Сортировка не запоминается в `localStorage`: выбор сортировки за пользователем — тикет 24 эпика.

## 8. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/contacts apps/web/src/routes/organizations` — exit 0 (5 файлов, 103 теста).
- `pnpm e2e e2e/crm-rates-acceptance.spec.ts` — exit 0 (5 тестов, шаги 3–5 — этот тикет); снимки списка и канбана после возврата в светлой и тёмной теме — вложения отчёта Playwright.
- `gate fast` — exit 0, `[gate] green`.
- Восемь мутантов (запись фильтра из `ListView`, `replace` маршрута списка, приоритет адреса на канбане, эффект записи адреса канбана, запоминание вида канбана, подстановка фильтра из памяти в списке, перенос воронки в ссылку «Канбан», проверка сортировки) — все красные.

## Проверить себя

1. Почему список при изменении фильтра пишет в адрес только `filter` и `sort`, а `pipeline` и `stage` из ссылки канбана убирает?
   - Ответ: они уже вошли в фильтр условиями при открытии; если оставить их в адресе, при следующем открытии `dealFilterFromSearch` добавит те же условия второй раз.
   - Строки: `apps/web/src/routes/deals/list/deals-list-page.tsx:193`
2. Зачем ссылка «Канбан» передаёт фильтр даже пустым?
   - Ответ: канбан подставляет последний выбор из памяти, только когда в адресе нет ни `filter`, ни `owner`; пустой фильтр в адресе показывает, что выбор списка — «без фильтра».
   - Строки: `apps/web/src/routes/deals/list/deals-list-page.tsx:112`, `apps/web/src/routes/deals/kanban-page.tsx:148`
3. Что откроет канбан по закладке со сломанным JSON в `filter` и `owner=me`?
   - Ответ: канбан без фильтра и с «Мої»: адрес важнее памяти, негодный фильтр молча отбрасывается, ответственный проходит проверку.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:148`
