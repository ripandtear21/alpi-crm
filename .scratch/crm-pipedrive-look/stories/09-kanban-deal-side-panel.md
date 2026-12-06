# Code story — crm-pipedrive-look 09: Боковая панель сделки на канбане со стрелками «предыдущая / следующая»

Kind: pr · Epic: crm-pipedrive-look · Ticket: 09 · PR: - · Language: ru

## 1. Что было не так

Нажатие на карточку канбана уводило на страницу `/deals/<id>`: канбан пропадал, к соседней сделке колонки можно было вернуться только через «назад» и новое нажатие. В Pipedrive карточка открывается в боковой панели поверх канбана, со стрелками по колонке. Экран сделки жил только внутри маршрута страницы, и показать его в другом месте было нельзя.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), [Канбан и боковая панель](../spec.md#канбан-и-боковая-панель-тикеты-09-10-11-13-опись-2123-31)

## 2. Обычное нажатие открывает панель, остальные — как у ссылки

Code: `apps/web/src/components/deal-card/deal-card.tsx:17-22` · key lines: 18, 22
```tsx
/** Кнопки, ссылки и меню внутри карточки: их нажатие панель не открывает. */
const INTERACTIVE = 'a, button, input, select, textarea, [role="menu"], [role="menuitem"]'

/** Обычное нажатие: левая кнопка без Ctrl/⌘, Shift и Alt. */
const plainClick = (event: MouseEvent) =>
  event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey
```
- Что делает: `plainClick` — левая кнопка без Ctrl/⌘, Shift и Alt. Только такое нажатие карточка перехватывает. `INTERACTIVE` — элементы внутри карточки, у которых своё действие («Взяти в роботу», «⋯», пункты меню): нажатие на них панель не открывает.
- Почему здесь: тикет называет `components/deal-card/deal-card.tsx` и требует, чтобы заголовок остался ссылкой (пункт 5). Исключение кнопок внутри карточки — замечание раннего ревью тикета.
- Без него: Ctrl-нажатие открывало бы панель вместо новой вкладки, а «Взяти в роботу» и «⋯» открывали бы панель вместе со своим действием.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункт 5; [Done when](../issues/09-kanban-deal-side-panel.md#done-when), пункт 2
- Риски и пробелы test-ов: мутанты «без проверки Ctrl» и «без исключения кнопок» красные в `deal-panel.test.tsx`. Alt-нажатие отдельным тестом не проверено.

## 3. Нажатие на свободное место карточки

Code: `apps/web/src/components/deal-card/deal-card.tsx:77-81` · key lines: 78, 79
```tsx
      onClick={(event: MouseEvent) => {
        if (!onOpen || event.defaultPrevented || !plainClick(event)) return
        if (event.target instanceof Element && event.target.closest(INTERACTIVE)) return
        onOpen()
      }}
```
- Что делает: нажатие на свободное место карточки тоже открывает панель. Нажатие на заголовок уже обработала ссылка (`preventDefault`), поэтому статья его пропускает, и панель не открывается дважды.
- Почему здесь: пункт 1 тикета — «нажатие на карточку открывает панель». С клавиатуры сделку открывает заголовок-ссылка, поэтому у статьи нет обработчика клавиш (`biome-ignore` с этой причиной).
- Без него: открыть панель можно было бы только попаданием в текст заголовка.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункт 1
- Риски и пробелы test-ов: тест «нажатие на свободное место карточки тоже открывает панель».

## 4. Сделка панели — в адресе: открытие добавляет запись истории, стрелки её заменяют

Code: `apps/web/src/router.tsx:424-434` · key lines: 425, 426, 432
```tsx
        onOpenDeal={(dealId, how) => {
          if (how === 'back') {
            router.history.back()
            return
          }
          void navigate({
            search: ({ deal: _, ...prev }) =>
              dealId === undefined ? prev : { ...prev, deal: dealId },
            replace: how === 'replace',
          })
        }}
```
- Что делает: канбан сообщает маршруту, что сделать с параметром `deal`: `push` при открытии, `replace` у стрелок и при смене сделки в открытой панели, `back` при закрытии панели, открытой нажатием в этой вкладке.
- Почему здесь: тикет называет `router.tsx` (параметр `deal`) и требует, чтобы «назад» браузера закрывал панель (пункт 4). Закрытие через `back` предложило раннее ревью: иначе после открытия и «×» в истории оставались две одинаковые записи канбана.
- Без него: «назад» после трёх нажатий «⌄» листал бы сделки обратно, а не закрывал панель.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункт 4; [Done when](../issues/09-kanban-deal-side-panel.md#done-when), пункт 4
- Риски и пробелы test-ов: мутант «стрелки с `push`» красный в двух тестах `deal-panel.test.tsx`. Прогон Playwright проходит три сделки стрелкой и нажимает «назад».

## 5. Параметр `deal` переживает запись адреса канбаном

Code: `apps/web/src/router.tsx:374-377` · key lines: 376
```tsx
function keptKanbanParams(search: KanbanSearch): KanbanSearch {
  const { filter_id, team, q, sort, closed, deal } = search
  return {
    ...(deal === undefined ? {} : { deal }),
```
- Что делает: канбан сам переписывает адрес (воронка, фильтр, сортировка) с `replace`. Параметр `deal` переживает эту запись.
- Почему здесь: ссылка `?deal=<id>` без воронки сразу получает воронку от канбана; без этой строки сделка выпадала бы из адреса в тот же момент.
- Без него: ссылка с `?deal=<id>` открывала бы канбан без панели.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункт 4
- Риски и пробелы test-ов: тест «ссылка с ?deal=<id> открывает канбан с панелью…».

## 6. Стрелки идут по колонке, откуда сделку открыли

Code: `apps/web/src/routes/deals/kanban-page.tsx:793-828` · key lines: 793, 798, 806, 807
```tsx
  const openDealId = panel ? search.deal : undefined
  const [anchor, setAnchor] = useState<PanelAnchor | null>(null)
  const [focusTitle, setFocusTitle] = useState(false)
  const [openedHere, setOpenedHere] = useState(false)
  const [returnFocus, setReturnFocus] = useState<string | null>(null)
  const linked = useQuery({
    queryKey: projectQueryKey(projectId, 'deal', openDealId),
    queryFn: () => (panel ? panel.api.deal(projectId, openDealId ?? '') : Promise.reject()),
    enabled: openDealId !== undefined && anchor === null,
    retry: false,
  })
  const linkedStage =
    linked.data && linked.data.pipelineId === pipeline?.id ? linked.data.stageId : undefined
  const anchorStage = openDealId === undefined ? undefined : (anchor?.stageId ?? linkedStage)
  const panelColumn = useInfiniteQuery({
    ...columnQuery({
      api,
      projectId,
      pipelineId: pipeline?.id ?? '',
      stageId: anchorStage ?? '',
      scope,
      sort,
    }),
    enabled: anchorStage !== undefined && pipeline !== undefined && sort !== null && ready,
  })
  const panelItems = panelColumn.data?.pages.flatMap((page) => page.items) ?? []
  const at = panelItems.findIndex((deal) => deal.id === openDealId)
  useEffect(() => {
    if (
      anchorStage !== undefined &&
      at >= 0 &&
      (anchor?.index !== at || anchor.stageId !== anchorStage)
    ) {
      setAnchor({ stageId: anchorStage, index: at })
    }
  }, [anchor, anchorStage, at])
```
- Что делает: `anchor` — колонка и место открытой сделки. Карточку открыли нажатием — колонку знает канбан. Открыли ссылкой — колонка берётся по этапу сделки из того же запроса, что у экрана сделки (один ключ кэша). Страницы колонки читаются тем же запросом, что у самой колонки (`columnQuery`), поэтому подгрузка из панели видна и на канбане.
- Почему здесь: тикет называет `kanban-page.tsx`; колонки и их страницы живут в канбане.
- Без него: после смены этапа в панели соседи считались бы по новой колонке, вопреки пункту 6.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункты 2, 4 и 6
- Риски и пробелы test-ов: открытие ссылкой на сделку из другой воронки стрелок не даёт (колонки нет на экране); отдельным тестом не проверено.

## 7. Соседи сделки, которая ушла из колонки, и подгрузка

Code: `apps/web/src/routes/deals/kanban-page.tsx:871-888` · key lines: 872, 873, 881, 884
```tsx
  // Место сделки в колонке: где она сейчас или, если ушла, где была.
  const place = at >= 0 ? at : (anchor?.index ?? -1)
  const nextPlace = at >= 0 ? place + 1 : place
  const previousDeal = place > 0 ? panelItems[place - 1] : undefined
  const nextDeal = place >= 0 ? panelItems[nextPlace] : undefined
  const moreInColumn = panelColumn.hasNextPage && panelItems.length < COLUMN_LIMIT
  const { fetchNextPage: fetchPanelPage } = panelColumn
  const onPrevious = previousDeal ? () => stepTo(previousDeal, place - 1) : null
  const onNext = nextDeal
    ? () => stepTo(nextDeal, nextPlace)
    : place >= 0 && moreInColumn
      ? async () => {
          // На краю загруженной части — следующая страница колонки.
          const loaded = await fetchPanelPage()
          const following = loaded.data?.pages.flatMap((page) => page.items)[nextPlace]
          if (following) stepTo(following, nextPlace)
        }
      : null
```
- Что делает: сделка есть в колонке — соседи рядом с ней. Сделка ушла (выиграна, на другом этапе) — на её прежнем месте уже стоит следующая, поэтому «⌄» берёт её, а «⌃» — ту, что выше. На краю загруженной части «⌄» подгружает страницу колонки; на последней сделке колонки кнопка недоступна (`null`).
- Почему здесь: пункты 2 и 6 тикета.
- Без него: после выигрыша «⌄» перескакивала бы через одну сделку, а в конце загруженной части останавливалась бы, хотя колонка не кончилась.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункты 2 и 6; [Done when](../issues/09-kanban-deal-side-panel.md#done-when), пункт 1
- Риски и пробелы test-ов: мутанты «`nextPlace` всегда +1» и «без подгрузки» красные в `deal-panel.test.tsx`. Предел колонки `COLUMN_LIMIT` (500) стрелками не проверен.

## 8. Открытие, шаг и закрытие; фокус возвращается на карточку

Code: `apps/web/src/routes/deals/kanban-page.tsx:829-869` · key lines: 836, 846, 855, 868
```tsx
  // Панель закрыта (×, Escape, «назад», удаление сделки): колонки перечитываются, фокус — на
  // карточку сделки, которая была открыта.
  const wasOpen = useRef(openDealId)
  useEffect(() => {
    if (wasOpen.current !== undefined && openDealId === undefined) {
      setAnchor(null)
      setOpenedHere(false)
      void queryClient.invalidateQueries({ queryKey: boardKey(projectId) })
    }
    wasOpen.current = openDealId
  }, [openDealId, queryClient, projectId])
  useEffect(() => {
    if (openDealId !== undefined || returnFocus === null) return
    setReturnFocus(null)
    const card = [...document.querySelectorAll<HTMLElement>('.kanban-card')].find(
      (node) => node.dataset.dealId === returnFocus,
    )
    card?.querySelector<HTMLElement>('.deal-card__title')?.focus()
  }, [openDealId, returnFocus])

  /** Нажатие на карточку: панель с этой сделкой; соседи — по колонке `stageId`. */
  function openDeal(deal: BoardDeal, stageId: string, index: number) {
    setAnchor({ stageId, index })
    setFocusTitle(true)
    if (openDealId === undefined) setOpenedHere(true)
    // Панель уже открыта — заменить сделку, иначе «назад» пришлось бы нажимать дважды.
    onOpenDeal?.(deal.id, openDealId === undefined ? 'push' : 'replace')
  }

  function stepTo(deal: BoardDeal, index: number) {
    if (anchorStage === undefined) return
    setAnchor({ stageId: anchorStage, index })
    setFocusTitle(false)
    onOpenDeal?.(deal.id, 'replace')
  }

  function closePanel() {
    if (openDealId === undefined) return
    setReturnFocus(openDealId)
    onOpenDeal?.(undefined, openedHere ? 'back' : 'replace')
  }
```
- Что делает: закрытие панели любым путём («×», Escape, «назад», удаление сделки в панели) перечитывает колонки и ставит фокус на заголовок карточки той сделки, что была открыта. Открытие нажатием ставит фокус на заголовок в панели (`focusTitle`), стрелки — нет: фокус остаётся на стрелке, чтобы листать дальше.
- Почему здесь: пункт 3 тикета. Перечитывание при закрытии — решение исполнителя: удаление сделки в панели идёт мимо `act` экрана сделки и переходит на `/deals` без `deal`.
- Без него: фокус терялся бы на `body`, а удалённая в панели сделка оставалась бы на канбане до обновления.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункт 3; [Done when](../issues/09-kanban-deal-side-panel.md#done-when), пункт 1
- Риски и пробелы test-ов: мутант «без возврата фокуса» красный в двух тестах. Удаление сделки в панели тестом не проверено.

## 9. Escape закрывает панель, если его никто не обработал

Code: `apps/web/src/routes/deals/deal-panel.tsx:55-59` · key lines: 56, 57
```tsx
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]')) return
      close.current()
    }
```
- Что делает: Escape слушается на документе: фокус может быть и в панели, и на канбане рядом. Escape, который уже обработали диалог, меню или поле названия (`preventDefault`), или при открытом `<dialog>` панель не закрывает.
- Почему здесь: пункт 2 тикета — «если не открыт диалог внутри неё». Проверку `defaultPrevented` попросило раннее ревью: поле названия в `deal-header.tsx` отменяет правку по Escape.
- Без него: Escape в поле названия закрывал бы всю панель вместо отмены правки.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункт 2
- Риски и пробелы test-ов: мутант «без `defaultPrevented`» красный в тесте «Escape в поле названия сделки…».

## 10. Экран сделки вынесен из страницы: DealCardScreen

Code: `apps/web/src/routes/deals/$dealId/deal-card-page.tsx:135-146` · key lines: 141, 144, 145
```tsx
  const article = useRef<HTMLElement>(null)
  const focused = useRef(false)
  // Фокус на заголовок, когда карточка показана (панель канбана): один раз. Заголовок — h1 шапки
  // (deal-header.tsx); фокус программный, поэтому tabIndex -1, в порядок Tab он не попадает.
  useEffect(() => {
    if (!focusTitle || focused.current) return
    const heading = article.current?.querySelector('h1')
    if (!heading) return
    focused.current = true
    heading.tabIndex = -1
    heading.focus()
  })
```
- Что делает: `DealCardScreen` экспортирован и показан и на странице, и в панели. В панели он после загрузки ставит фокус на заголовок h1. Это h1 шапки сделки: `tabIndex = -1` ставится здесь, потому что `deal-header.tsx` принадлежит тикету 34 той же волны.
- Почему здесь: пункт 1 тикета требует вынести экран без маршрута; запрет на правку `deal-header.tsx` — из брифа оркестратора.
- Без него: фокус при открытии оставался бы на карточке канбана.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункты 1 и 3
- Риски и пробелы test-ов: страница `/deals/<id>` не передаёт `focusTitle` и `onChange` и ведёт себя как раньше: 94 теста `deal-card-page.test.tsx` и `kanban-page.test.tsx` зелёные.

## 11. Изменения в панели перечитывают колонки

Code: `apps/web/src/routes/deals/$dealId/deal-card-page.tsx:185-189` · key lines: 188
```tsx
    onSuccess: (changed) => {
      if (changed) queryClient.setQueryData(dealKey, changed)
      else queryClient.invalidateQueries({ queryKey: dealKey })
      onChange?.()
    },
```
- Что делает: после каждого действия со сделкой (этап, выигрыш, проигрыш, сумма, поля) экран зовёт `onChange`. Панель по нему перечитывает колонки канбана. Так же — в `replace` и `refresh` экрана.
- Почему здесь: пункт 6 тикета.
- Без него: карточка оставалась бы в старой колонке, пока панель открыта.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункт 6; [Done when](../issues/09-kanban-deal-side-panel.md#done-when), пункт 3
- Риски и пробелы test-ов: мутант «без `onChange` после действия» красный в тестах смены этапа и выигрыша.

## 12. Стили карточки канбана — только внутри `.kanban-card` (раунд 1)

Code: `apps/web/src/components/deal-card/deal-card.css:5-16` · key lines: 5
```css
.kanban-card > .deal-card {
  position: relative;
  display: grid;
  gap: var(--s-2);
  padding: 11px 12px;
  border-radius: var(--r-chip);
  background: var(--raised);
  box-shadow: 0 0 0 1px var(--line);
  transition:
    box-shadow var(--dur-fast),
    background-color var(--dur-fast);
}
```
- Что делает: все правила `components/deal-card/deal-card.css` теперь начинаются с обёртки канбана `.kanban-card`. Классы `.deal-card`, `.deal-card__title` и `.deal-card__row` есть и у экрана сделки, и раньше отступ, фон, рамка и `display: grid` карточки канбана ложились на статью экрана сделки: на странице сделки и в панели (на 390 px экран был шире окна).
- Почему здесь: замечание оркестратора в раунде 1: чинить на стороне карточки канбана, `routes/deals/$dealId/deal-card.css` принадлежит тикету 34.
- Без него: экран сделки в панели и на странице получал оформление карточки канбана.
- Требование: [Что сделать](../issues/09-kanban-deal-side-panel.md#что-сделать), пункты 1 и 7
- Риски и пробелы test-ов: тест «стили карточки канбана не ложатся на экран сделки в панели» подключает файл стилей в happy-dom; мутант «правила без обёртки» красный. Правила экрана сделки по-прежнему ложатся на карточку канбана там, где она свои свойства не задаёт.

## 13. Что сознательно не меняли

- `deal-header.tsx` и `deal-sidebar.tsx` не трогали: первый принадлежит тикету 34 волны, второй правит открытый PR #224. Второй h1 в панели (заголовок сделки рядом с «Угоди») остался: это разметка шапки сделки.
- Классы `.deal-card` и `.deal-card__title` не переименованы: на них опираются e2e и `kanban.css`; стили карточки канбана ограничены обёрткой (шаг 12).
- Три e2e-сценария нажимали на заголовок карточки, чтобы попасть на страницу сделки. Теперь `acceptance.spec.ts` и `fields-acceptance.spec.ts` переходят по `href` ссылки, а `crm-rates-acceptance.spec.ts` открывает сделку в панели и закрывает её кнопкой «назад».

## 14. Как проверено

- `pnpm vitest run` по `deal-panel.test.tsx`, `kanban-page.test.tsx`, `deal-card-page.test.tsx`, `i18n.test.ts` — exit 0, 129 тестов.
- Девять мутантов (восемь правил панели и стили без обёртки) — каждый даёт exit 1 в `deal-panel.test.tsx`.
- `gate fast` — exit 0 (lint, typecheck).
- `pnpm exec playwright test --project desktop -g "Боковая панель сделки"` — exit 0 на собранном клиенте и данных `pnpm seed`. Снимки 1440 и 390 px, светлая и тёмная тема, — вложения прогона. На 390 px сценарий открывает вкладку той же колонки, что на 1440 px: в шарде CI после основного сценария «Новий лід» пуст (раунд 1).

## Проверить себя

1. Почему после выигрыша сделки в панели «⌄» берёт элемент с тем же индексом, а не следующий?
   - Ответ: выигранная сделка ушла из колонки, и на её прежнее место сдвинулась следующая. Шаг на +1 перескочил бы через неё.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:872-875`
2. Почему закрытие панели иногда идёт шагом назад по истории, а не заменой адреса?
   - Ответ: открытие нажатием добавило запись истории. Шаг назад её снимает, иначе в истории стояли бы две одинаковые записи канбана. Панель, открытую ссылкой, закрывает замена адреса: шаг назад увёл бы со страницы.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:865-869`
3. Почему нажатие на «Взяти в роботу» не открывает панель, хотя обработчик стоит на всей карточке?
   - Ответ: обработчик карточки пропускает нажатия, цель которых внутри кнопки, ссылки или меню (`INTERACTIVE`), а нажатие на заголовок уже отменено ссылкой (`defaultPrevented`).
   - Строки: `apps/web/src/components/deal-card/deal-card.tsx:77-81`

## 15. Что нашёл review и что осталось

> VERIFIED
> Noted: вне диффа — routes/deals/$dealId/deal-card.css:37 глобальные .deal-card могут ложиться на карточку канбана (обратная утечка, файл тикета 34); второй h1 в панели; app-layout.css:270 перебивает .deal-card__title; не покрыты тестами Alt-нажатие, удаление сделки из панели, ?deal= другой воронки, COLUMN_LIMIT при подгрузке стрелкой
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 79622 + 84807 = 164429
> Не смог проверить (could not verify): e2e acceptance.spec.ts:382 локально не запускался — только зелёный CI на голове; мутанты deal-panel.tsx:56, kanban-page.tsx:846, :862, :873, :881, deal-card-page.tsx:183 не повторялись; Alt-нажатие, удаление сделки из панели, ?deal= сделки другой воронки и COLUMN_LIMIT при подгрузке стрелкой тестами не покрыты.
