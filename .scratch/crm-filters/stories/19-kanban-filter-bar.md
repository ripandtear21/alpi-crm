# Code story — crm-filters 19: Канбан как в Pipedrive: меню «Фільтр», строка закреплённых, «Сортувати за», «Додати умову», «Показати закриті угоди»

Kind: pr · Epic: crm-filters · Ticket: 19 · PR: - · Language: ru

## 1. Что было не так

На канбане ответственный выбирался отдельным списком «Відповідальний», а условия — своей кнопкой «Фільтр». Сохранённых фильтров, закреплённых, «Додати умову», сортировки и закрытых сделок не было: колонки всегда шли по смене этапа и показывали только открытые. API всё это уже умел (`filter_id`, `status`, `sort` — тикеты 05 и 24; `/v1/view-settings` — тикет 24), меню «Фільтр» и его строки были готовы (тикет 07).
- Требование: [Что сделать](../issues/19-kanban-filter-bar.md#что-сделать), [Меню «Фільтр»](../spec.md#меню-фільтр-тикеты-07-08-19-18-23)

## 2. Выбор канбана — те же параметры выдачи, что у списка, плюс «закрытые»

Code: `apps/web/src/routes/deals/kanban-page.tsx:263-271` · key lines: 265, 268, 269
```tsx
/** Выбор канбана → параметры выдачи колонок и агрегатов. */
function boardScope(view: KanbanView): BoardScope {
  const { filterId, filter } = listScope(view.menu)
  return {
    ...(filterId !== undefined ? { filterId } : {}),
    ...(groupParts(filter).items.length > 0 ? { filter } : {}),
    ...(view.closed ? { closed: true } : {}),
  }
}
```
- Что делает: пункт меню («Я», человек, команда, сохранённый фильтр), быстрые условия и незбережений фильтр переводит в `filter_id` и дерево `filter=` тем же `listScope`, что у списка сделок; «Показати закриті угоди» добавляет `closed`. Колонки и агрегаты получают один и тот же выбор, поэтому счётчик «N угод» (сумма агрегатов) равен сумме колонок.
- Почему здесь: тикет требует меню тикета 07 вместо «Відповідальний» и счётчик по сумме колонок (пункт 1). Переиспользовать `listScope` — решение этого PR; файл `list-selection.ts` — в зоне соседнего тикета волны, он не правился.
- Без него: колонки и шапки считали бы разные выборы; параметр `owner` выдачи больше не нужен — владелец уходит условием `owner eq` в `filter=`.
- Требование: [Что сделать, пункты 1, 4, 5](../issues/19-kanban-filter-bar.md#что-сделать)
- Риски и пробелы test-ов: подставной клиент считает условия своим `matchesFilter`; настоящий разбор условий проверяют тесты API тикетов 05 и 12.

## 3. «Показати закриті угоди» — `status=any`, без неё — умолчание API

Code: `apps/web/src/routes/deals/deals-api.ts:237-242` · key lines: 241
```ts
  /** Параметры выбора канбана; без «закрытых» `status` не шлётся — умолчание решает API. */
  const scopeParams = ({ filterId, filter, closed }: BoardScope) => ({
    filter_id: filterId,
    filter: filterParam(filter),
    status: closed ? 'any' : undefined,
  })
```
- Что делает: с «закрытыми» выдача и агрегаты просят `status=any`. Без неё `status` не шлётся: API показывает открытые, а с условием по статусу в фильтре — как велит условие (умолчание тикета 05).
- Почему здесь: пункт 5 тикета — «без неё и без условия по статусу — только открытые (правило умолчания — тикет 05)».
- Без него: экрану пришлось бы повторять правило «условие по статусу снимает умолчание», и оно разошлось бы с сервером.
- Требование: [Что сделать, пункт 5](../issues/19-kanban-filter-bar.md#что-сделать), [API](../spec.md#api-тикеты-04-05-17)
- Риски и пробелы test-ов: строку запроса настоящего клиента тест не проверяет — тесты экрана идут через подставной клиент, который повторяет то же правило (`fake-deals-api.ts`, `matcher`).

## 4. Сортировка: адрес или выбор на экране, иначе настройка пользователя

Code: `apps/web/src/routes/deals/kanban-page.tsx:415-427` · key lines: 422, 424, 427
```tsx
  // «Сортувати за» (тикет crm-filters/24): адрес или выбор на экране, иначе настройка
  // пользователя на сервере; пока её нет — колонки не грузятся (иначе порядок мигнёт).
  const settingsKey = projectQueryKey(projectId, 'view-settings')
  const settings = useQuery({
    queryKey: settingsKey,
    queryFn: () => api.viewSettings(projectId),
    retry: false,
    enabled: view.sort === null,
  })
  const sort: KanbanSort | null =
    view.sort ??
    settings.data?.dealKanbanSort ??
    (settings.isError ? (sortFromParam(stored.sort) ?? DEFAULT_KANBAN_SORT) : null)
```
- Что делает: порядок — `sort` из адреса или выбранный на экране; без него — настройка пользователя `GET /v1/view-settings` (по умолчанию «Створено», новые сверху). Память браузера — только запасной вариант, если сервер настройку не отдал. Пока сортировка неизвестна, колонки не грузятся.
- Почему здесь: пункты 3 и 6 тикета — выбор запоминается за пользователем на сервере, настройка главнее `localStorage`.
- Без него: после перезагрузки или в новом браузере сортировка возвращалась бы к умолчанию API (смена этапа).
- Требование: [Что сделать, пункты 3 и 6](../issues/19-kanban-filter-bar.md#что-сделать)
- Риски и пробелы test-ов: если `GET /v1/view-settings` отвечает долго, колонки показывают скелетон до ответа.

## 5. Выбор сортировки сохраняется за пользователем

Code: `apps/web/src/routes/deals/kanban-page.tsx:585-593` · key lines: 587, 590
```tsx
  /** «Сортувати за» и стрелка: выбор — сразу на экране и за пользователем на сервере. */
  function chooseSort(next: KanbanSort) {
    setView({ ...view, sort: next })
    const value: ViewSettings = { dealKanbanSort: next }
    queryClient.setQueryData(settingsKey, value)
    api.saveViewSettings(projectId, value).catch(() => {
      setNotice({ kind: 'alert', text: t('kanban.sort.saveFailed') })
    })
  }
```
- Что делает: новое поле или стрелка сразу меняют порядок и уходят `PUT /v1/view-settings`; отказ сервера — сообщение, выбор на экране остаётся до перезагрузки.
- Почему здесь: пункт 3 тикета — выбор запоминается за пользователем, не в `localStorage`.
- Без него: выбор жил бы только в адресе и памяти одного браузера.
- Требование: [Что сделать, пункт 3](../issues/19-kanban-filter-bar.md#что-сделать)
- Риски и пробелы test-ов: сообщение об отказе сохранения тестом не проверено.

## 6. Адрес: пустые части выбора — явным undefined

Code: `apps/web/src/routes/deals/kanban-page.tsx:150-159` · key lines: 151, 159
```tsx
/** Параметры адреса, которые пишет экран: пустые части выбора — явным undefined. */
type AddressSearch = { [K in keyof KanbanSearch]?: KanbanSearch[K] | undefined }

/**
 * Адрес для маршрута. Маршрут сохраняет прежние параметры выбора, которых нет в новом адресе
 * (router.tsx, keptKanbanParams); явный undefined их снимает — роутер не пишет undefined в
 * адрес. Тип адреса маршрута undefined не допускает (exactOptionalPropertyTypes), отсюда
 * приведение.
 */
const toRoute = (search: AddressSearch) => search as KanbanSearch
```
- Что делает: экран пишет в адрес все параметры выбора, отсутствующие — undefined. Маршрут, написанный тикетом 08, подмешивает прежние `filter_id`, `team`, `q`, `sort`, `closed`; undefined их перекрывает, а TanStack Router undefined в строку адреса не пишет.
- Почему здесь: `apps/web/src/router.tsx` бриф запрещает трогать; без явного undefined выбор «Власники → Я» оставлял бы в адресе прежний `filter_id`.
- Без него: адрес расходился бы с выбором, и экран заменял бы адрес бесконечно (мутант без undefined повесил тест).
- Требование: [Что сделать, пункт 6](../issues/19-kanban-filter-bar.md#что-сделать)
- Риски и пробелы test-ов: приведение типа прячет undefined от проверки типов маршрута; когда `keptKanbanParams` уберут из `router.tsx`, приведение станет не нужно.

## 7. Закрытые карточки — с отметкой, без перетаскивания

Code: `apps/web/src/routes/deals/kanban-page.tsx:1195-1221` · key lines: 1197, 1213, 1219, 1221
```tsx
          items.map((deal) => {
            // Выигранная и проигранная — с отметкой статуса, без перетаскивания и действий.
            const open = deal.status === 'open'
            return (
              <div
                key={deal.id}
                className={cx(
                  'kanban-card',
                  deal.rottenSince !== null && 'kanban-card--rotten',
                  !open && 'kanban-card--closed',
                )}
              >
                {deal.rottenSince !== null && <RottenMark updatedAt={deal.updatedAt} />}
                {!open && (
                  <Badge
                    tone={deal.status === 'won' ? 'win' : 'danger'}
                    className="kanban-card__status"
                  >
                    {deal.status === 'won' ? t('card.status.won') : t('card.status.lost')}
                  </Badge>
                )}
                <DealCard
                  deal={deal}
                  href={projectHref(projectCode, `/deals/${deal.id}`)}
                  draggable={!phone && open}
                  dragging={dragged?.id === deal.id}
                  {...(open ? { onDragStart: () => onDragStart(deal), onDragEnd } : {})}
```
- Что делает: выигранная и проигранная карточка получает отметку «Виграна угода» или «Програна угода», не перетаскивается и не начинает перетаскивание; меню действий у неё пустое, `moveDeal` её не двигает.
- Почему здесь: пункт 5 тикета и решение владельца 2026-12-03 (spec.md) — открыть заново только в карточке сделки.
- Без него: выигранную сделку можно было бы бросить в другую колонку, и API сменил бы этап закрытой сделки.
- Требование: [Что сделать, пункт 5](../issues/19-kanban-filter-bar.md#что-сделать)
- Риски и пробелы test-ов: `DealCard` рисует кнопку «⋯» и с пустым меню — у закрытой карточки она ничего не открывает.

## 8. Что сознательно не меняли

- `apps/web/src/router.tsx` (бриф): `keptKanbanParams` по-прежнему подмешивает прежние параметры — экран снимает их явным undefined (шаг 6).
- Компоненты меню тикета 07 (`components/filter-menu/**`) и `list-selection.ts` — импортированы как есть.
- Умолчание `GET /v1/deals` без `sort` (смена этапа) не менялось: «Створено» — умолчание настройки пользователя (тикет 24).
- Изменён тест канбана в `apps/web/src/routes/deals/list/lists.test.tsx`: он открывал редактор прежней кнопкой «Фільтр» канбана.

## 9. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/list/lists.test.tsx` — exit 0, 81 passed.
- `pnpm vitest run` тестов, которые рисуют канбан через подставной клиент (списки, поиск, карточки сделки и контакта, шапка) — по одному файлу зелёные; параллельный прогон под нагрузкой дал падения по таймауту в `search-bar` и `deal-card-page`, отдельный прогон — exit 0.
- gate fast — exit 0, `[gate] green (fast)` (lint и typecheck, в том числе e2e).
- Мутанты — красные: без `closed` в выдаче; закреплённый фильтр не выбирает; `sort` не уходит в выдачу; выбор не сохраняется на сервере; закрытая карточка перетаскивается; память браузера главнее настройки. Мутант «без явного undefined» повесил тест (бесконечная замена адреса) — прогон остановлен вручную.
- Playwright, шаг 8 `e2e/crm-rates-acceptance.spec.ts`: первый прогон CI PR упал — сохранённый фильтр «Сума > 0» не нашёл у менеджера стенда ни одной сделки, колонки пустые (экран и запросы с `filter_id` и `sort` в следе Playwright верные, ответы API — пустые списки). Условие фильтра шага — теперь воронка ALPI, и шаг до экрана проверяет через `GET /api/v1/deals/count?filter_id=`, что фильтр находит сделки. Локально `pnpm exec playwright test e2e/crm-rates-acceptance.spec.ts --project=crm-rates` — exit 0, 8 passed.
- Проверяющий нашёл горизонтальную прокрутку страницы после «Показати закриті угоди» на окне 1440 px (ширина 2318 px). Виновник — скрытая подпись суммы в шапке колонки за краем окна: `.visually-hidden` с `position: absolute` без позиционированного предка внутри доски считается от страницы, и `overflow-x: auto` доски её не обрезает. Опора — `position: relative` у `.kanban-col__sums`. Шаг 8 теперь нажимает «Показати закриті угоди» и ждёт `scrollWidth` страницы не больше ширины окна: без опоры он красный (878 px лишних), с ней — зелёный.

## Проверить себя

1. Почему экран не шлёт `status=open`, когда «Показати закриті угоди» выключена?
   - Ответ: тогда условие по статусу в фильтре не сработало бы: API снимает умолчание «только открытые», только если `status` в запросе не задан.
   - Строки: `apps/web/src/routes/deals/deals-api.ts:241`
2. Что покажет канбан в новом браузере, где пользователь раньше выбрал «Сума» по возрастанию, если открыть его без параметров адреса?
   - Ответ: «Сума» по возрастанию: без `sort` в адресе берётся настройка пользователя с сервера, память браузера пуста и не нужна.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:424-427`
3. Зачем экран пишет в адрес undefined, а не просто опускает параметр?
   - Ответ: маршрут подмешивает прежние параметры выбора; опущенный `filter_id` остался бы в адресе, undefined его снимает.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:151`, `apps/web/src/routes/deals/kanban-page.tsx:159`

## 10. Что нашёл review и что осталось

> VERIFIED; debt: у пункта 6 «Done when» («pnpm verify зелёный») нет строки evidence — закрывается строкой ci-check на зелёный CI при закрытии тикета
> Noted: [low] apps/web/src/routes/deals/list/lists.test.tsx:809-812 правлен вне «Where in code» (отмечено в «Результат»); [low] kanban-page.tsx 1344 строки (порог gate 1000); [low] apps/web/src/routes/deals/list/uah-total.tsx:45 — та же скрытая подпись с position: absolute без позиционированного предка (прокрутку не создаёт)
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 119234 + 49373 = 168607
> - could not verify: полные pnpm test и pnpm verify (правило проекта) — за CI.

Code: `apps/web/src/routes/deals/list/lists.test.tsx:809-812` · key lines: 809

```tsx
    // Канбан — с тем же меню «Фільтр», что у списка (тикет crm-filters/19).
    fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('button', { name: '+ Новий фільтр' }))
```

Code: `apps/web/src/routes/deals/list/uah-total.tsx:45-45` · key lines: 45

```tsx
    <span className="uah-total" title={hint}>
```
