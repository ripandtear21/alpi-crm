# Code story — crm-pipedrive-look 57: Выпадающие списки и глобальный поиск не обрезаются; плашки статуса одного вида

Kind: pr · Epic: crm-pipedrive-look · Ticket: 57 · PR: #297 · Language: ru

## 1. Что было не так

Меню «Фільтр» обрезалось посередине подписи «ЛЮДИ». Высоту резала сама панель `.ui-popup` (320 px), а внутри прокручивался ещё и список. Что ниже есть строки, видно не было. У выбранного пункта была только полоска слева. Панель поиска обрезалась сразу после заголовка «Контакти»: десять сделок выдачи занимали всю высоту. Плашки «Програна» и «Архів» выглядели по-разному: у нейтральной была рамка, у цветной — заливка. Ещё одно: в e2e-тесте `e2e/crm-rates-acceptance.spec.ts` (п. 7) панель меню «Фільтр» однажды вышла на 1300 px при экране 1280. Кнопка меню стоит у правого края панели раздела, а панель 380 px открывалась от её левого края.
- Требование: [Что сделать](../issues/57-dropdowns-search-status-badges.md#что-сделать)

## 2. Панель: высота кратна строке, своя прокрутка, тень снизу

Code: `apps/web/src/ui/ui.css:415-446` · key lines: 416, 422, 423, 438, 439, 440, 444
```css
.ui-popup {
  --popup-row: 36px;
  position: absolute;
  top: calc(100% + var(--s-2));
  left: 0;
  z-index: var(--z-dialog);
  min-width: var(--popup-min-w);
  max-height: calc(var(--popup-row) * 8 + 12px);
  overflow-y: auto;
  overscroll-behavior: contain;
  margin: 0;
  padding: 6px;
  list-style: none;
  border-radius: var(--r-block);
  box-shadow:
    0 0 0 1px var(--line-2),
    var(--shadow-drop);
  animation: palette-in 160ms var(--ease) both;
  transform-origin: top left;
}
.ui-popup,
.ui-scroll-shadow {
  background:
    linear-gradient(transparent, var(--surface) 50%) 0 100% / 100% 28px no-repeat local,
    linear-gradient(to top, var(--line-2), transparent) 0 100% / 100% 14px no-repeat scroll,
    var(--surface);
}
@media (pointer: coarse) {
  .ui-popup {
    --popup-row: var(--touch-min);
  }
}
```
- Что делает: панель не выше восьми строк. Строка `.ui-popup__item` теперь ровно `--popup-row` (36 px, при касании 44 px). Фон из трёх слоёв. Нижний слой — сплошной цвет панели. Средний — полоса тени у нижнего края окна прокрутки (`scroll`). Верхний — заглушка цвета панели в конце содержимого (`local`). Пока ниже есть строки, тень видна. Долистали до конца — заглушка её закрывает. Тот же фон получает список внутри панели через класс `.ui-scroll-shadow`.
- Почему здесь: `.ui-popup` назван в «Where in code». Его используют меню, подсказки поля выбора, меню «Фільтр» и поиск: правило одно на всех. Приём фона выбран в этом PR, причина в тикете не записана.
- Без него: панель обрезала бы строку посередине, и нельзя было бы понять, что ниже есть ещё.
- Требование: [Что сделать, п. 1](../issues/57-dropdowns-search-status-badges.md#что-сделать); [Done when, п. 3](../issues/57-dropdowns-search-status-badges.md#done-when)
- Риски и пробелы test-ов: happy-dom стили не считает. Поэтому `ui/menu.test.tsx` проверяет правила файла: высоту, прокрутку, слои фона. Что тень видна на экране, тест не проверяет. Это видно на скриншотах локального стенда (Playwright, светлая и тёмная тема, 1440 и 390 px). Строка под мышью или выбранная закрашивает тень под собой.

## 3. Меню «Фільтр»: прокручивается список, не вся панель

Code: `apps/web/src/components/filter-menu/filter-menu.css:34-55` · key lines: 42, 43, 52, 53
```css
.filter-menu__popup {
  display: grid;
  /* Колонка не шире панели: длинная строка обрезает название, а не раздвигает сетку. */
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-2);
  width: min(380px, calc(100vw - 2 * var(--gutter)));
  /* Прокручивается только список, а не вся панель: поиск, вкладки и «+ Новий фільтр» на месте
     (тикет crm-pipedrive-look/57: панель обрезала список посередине подписи «ЛЮДИ»). */
  max-height: none;
  overflow: visible;
  padding: var(--s-2);
}

.filter-menu__list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  /* Восемь строк меню (строка и промежуток 2 px), тень снизу — от .ui-scroll-shadow (ui.css). */
  max-height: calc((var(--popup-row) + 2px) * 8);
  overflow-y: auto;
  overscroll-behavior: contain;
}
```
- Что делает: панель меню больше не режет высоту. Поиск, вкладки и «+ Новий фільтр» всегда видны. Прокручивается только список: восемь строк, тень снизу. На экране ниже 640 px — пять строк. Строка выбранного пункта залита целиком, вместе со звёздочкой и булавкой (правило `:has` ниже в том же файле). Цвет — `--nav-on`, как у выбранного закреплённого фильтра.
- Почему здесь: `filter-menu.css` назван в «Where in code». Высота кратна строке не точно: заголовки разделов («КОМАНДИ», «ЛЮДИ») ниже строки.
- Без него: две прокрутки одна в другой, и внешняя обрезала список.
- Требование: [Что сделать, п. 1](../issues/57-dropdowns-search-status-badges.md#что-сделать); [Done when, п. 2](../issues/57-dropdowns-search-status-badges.md#done-when)
- Риски и пробелы test-ов: `filter-menu-css.test.ts` проверяет правила. `filter-menu.test.tsx` проверяет, что выбранный пункт помечен `aria-checked` и что у списка класс `ui-scroll-shadow`. `:has` нужен Chrome 105, Safari 15.4 или Firefox 121. В старом браузере заливки строки не будет, но пункт залит правилом `.ui-popup__item[aria-checked="true"]`.

## 4. Панель держится в пределах экрана

Code: `apps/web/src/ui/menu.tsx:20-50` · key lines: 21, 22, 23, 39, 41, 42, 43, 46
```tsx
export function popupShift(left: number, width: number, viewport: number): number {
  const margin = Math.max(0, Math.min(16, (viewport - width) / 2))
  if (left + width > viewport - margin) return Math.max(viewport - margin - width, 0) - left
  if (left < margin) return margin - left
  return 0
}

/**
 * Держит открытую панель (.ui-popup) в пределах экрана: при открытии и при смене ширины окна
 * сдвигает её свойством `translate` (тикет crm-pipedrive-look/57). Кнопка меню «Фільтр» стоит и
 * у правого края панели раздела, и панель 380 px от её левого края уходила за экран
 * (e2e/crm-rates-acceptance, п. 7); панель поиска шириной 760 px — тоже. Место считается по
 * offsetLeft и offsetWidth — без масштаба анимации появления, который меняет
 * getBoundingClientRect.
 */
export function usePopupInViewport(open: boolean, popupRef: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const popup = popupRef.current
    if (!open || !popup) return
    const place = () => {
      const parent = popup.offsetParent
      if (!parent) return
      const left = parent.getBoundingClientRect().left + popup.offsetLeft
      const shift = popupShift(left, popup.offsetWidth, document.documentElement.clientWidth)
      popup.style.translate = shift === 0 ? '' : `${shift}px 0`
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [open, popupRef])
}
```
- Что делает: до показа панели и при смене ширины окна считает её место без сдвига. Если панель выходит за правый край, сдвигает её влево, оставляя поле до 16 px. Если за левый — вправо. Сдвиг идёт свойством `translate`: оно не спорит с `transform` анимации появления. Хук подключён в `Menu`, в меню «Фільтр» и в панели поиска.
- Почему здесь: `ui/menu.tsx` назван в «Where in code», и это модуль всплывающих панелей ui. Требование «панель в пределах экрана на 1280, 375 и 320 px» — e2e-тест `e2e/crm-rates-acceptance.spec.ts`, п. 7. Ширина экрана берётся как `clientWidth`, без полосы прокрутки: так меряет и этот e2e-тест.
- Без него: меню «Фільтр» у правого края выходило за экран, если справа от кнопки было мало места. Панель поиска шириной 760 px на экране около 1000 px тоже вышла бы за край.
- Требование: [Что сделать, п. 2](../issues/57-dropdowns-search-status-badges.md#что-сделать)
- Риски и пробелы test-ов: `menu.test.tsx` проверяет `popupShift` на шести случаях и хук на `Menu` с подставленной раскладкой, включая смену ширины окна. В happy-dom нет `offsetParent`, поэтому в других тестах хук ничего не делает. На локальном стенде панель меню на 1280 px легла в 884–1264 px. Панель на 375 и 320 px тоже уместилась.

## 5. Поиск: шесть строк группы и «ще N»

Code: `apps/web/src/components/search-bar/search-bar.tsx:43-56` · key lines: 43, 50, 52, 53
```tsx
type Entry = { hit: Hit; more?: never } | { hit?: never; more: { kind: Kind; count: number } }

/** Варианты по группам: в свёрнутой группе — первые SEARCH_GROUP_ROWS и «ще N». */
function entriesOf(hits: Hit[], expanded: ReadonlySet<Kind>) {
  return KINDS.flatMap((kind) => {
    const all = hits.filter((hit) => hit.kind === kind)
    if (all.length === 0) return []
    const shown = expanded.has(kind) ? all : all.slice(0, SEARCH_GROUP_ROWS)
    const entries: Entry[] = shown.map((hit) => ({ hit }))
    if (shown.length < all.length)
      entries.push({ more: { kind, count: all.length - shown.length } })
    return [{ kind, entries }]
  })
}
```
- Что делает: в каждой группе («Угоди», «Контакти», «Організації») видно шесть результатов. Под ними вариант «ще N». Это `role="option"` того же списка, поэтому стрелки доходят до него. Enter или щелчок разворачивают группу, выделение переходит на седьмой результат. Новый текст в поле сворачивает группы. Панель шириной около 760 px, не уже поля и не ниже края экрана (`search-bar.css`).
- Почему здесь: `search-bar.tsx` и «ще N» в `locales/{uk,ru}/layout.json` названы в «Where in code». Тикет просит «ще N» для группы сделок. Шесть строк для всех трёх групп — решение этого PR: десять контактов так же закрывали бы организации.
- Без него: десять сделок закрывали контакты и организации ниже.
- Требование: [Что сделать, п. 2](../issues/57-dropdowns-search-status-badges.md#что-сделать); [Done when, п. 1](../issues/57-dropdowns-search-status-badges.md#done-when)
- Риски и пробелы test-ов: два теста на десять сделок: щелчок по «ще 4» и Enter на «ще 4», плюс axe на списке. Мутанты «без ограничения шести», «ще N не разворачивает» и «новый текст не сворачивает» роняют тесты. Подпись «Показано перші результати — уточніть запит» (сервер вернул больше 10) осталась.

## 6. Плашки: одна высота и один вид

Code: `apps/web/src/ui/ui.css:373-385` · key lines: 377, 378, 380, 384
```css
.ui-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  height: 20px;
  padding: 0 var(--s-2);
  border-radius: var(--r-tag);
  font: 500 var(--fs-chip) / 20px var(--ff-meta);
  letter-spacing: var(--tr-num);
  white-space: nowrap;
  color: var(--ink-2);
  background: color-mix(in srgb, var(--ink) 7%, transparent);
}
```
- Что делает: каждая плашка 20 px высотой, с заливкой и без рамки. Тоны (`--accent`, `--win`, `--danger`, `--ask`) меняют только цвет текста и заливки. Нейтральная плашка («Архів») залита прозрачным цветом текста. Поэтому она видна и в светлой, и в тёмной теме, и на строке под мышью.
- Почему здесь: `.ui-badge*` назван в «Where in code». Строка 20 px держит текст по центру и у плашки с `display: block` в карточке канбана (`deal-card.css`).
- Без него: «Архів» с рамкой выглядела выше и иначе, чем «Програна».
- Требование: [Что сделать, п. 3](../issues/57-dropdowns-search-status-badges.md#что-сделать)
- Риски и пробелы test-ов: `menu.test.tsx` проверяет правила `.ui-badge` и тонов. На стенде «Програно» и «Архів» в поиске — обе по 20 px. Контраст нейтральной плашки отдельным тестом не проверен. axe в браузере на панели поиска нарушений не нашёл, правило контраста было включено.

## 7. Что сознательно не меняли

- Меню сортировки канбана (`kanban-page.tsx`) не помечает текущее поле как выбранное. Файла нет в «Where in code»: правило `.ui-popup__item[aria-checked="true"]` готово, но меню его не использует.
- `--popup-max-h` в `styles/tokens.css` осталась: её используют колокольчик и метки сделки.

## 8. Как проверено

- `pnpm vitest run apps/web/src/components/search-bar/search-bar.test.tsx` — exit 0.
- `pnpm vitest run apps/web/src/ui/menu.test.tsx apps/web/src/components/filter-menu/` — exit 0.
- `pnpm vitest run apps/web/src/i18n/i18n.test.ts` — exit 0.
- gate fast (lint и typecheck) — exit 0.
- Восемь мутантов (ограничение шести строк, «ще N», сворачивание, оба сдвига, заливка выбранного, рамка плашки, заливка строки меню) — все роняют тесты.
- Локальный стенд `e2e/support/stack.ts` и Playwright: меню «Фільтр» на списке и канбане, панель поиска, светлая и тёмная тема, 1440 и 390 px. Низ панели — сама панель (`elementFromPoint`), фон непрозрачный, axe без нарушений.

## Проверить себя

1. Почему тень прокрутки исчезает, когда список долистан до конца, хотя JavaScript не следит за прокруткой?
   - Ответ: заглушка цвета панели прикреплена к концу содержимого (`local`), а тень — к краю окна прокрутки (`scroll`). В самом конце заглушка ложится на тень и закрывает её.
   - Строки: `apps/web/src/ui/ui.css:438-440`
2. Почему сдвиг панели считается по `offsetLeft` и `offsetWidth`, а не по `getBoundingClientRect` самой панели?
   - Ответ: анимация появления масштабирует панель от 0,96. Её прямоугольник в первый момент уже настоящего, и сдвиг вышел бы меньше нужного.
   - Строки: `apps/web/src/ui/menu.tsx:41-43`
3. Что произойдёт, если нажать Enter на «ще 4»?
   - Ответ: группа развернётся, вариант «ще 4» исчезнет. Выделение останется на том же месте списка, то есть на седьмом результате.
   - Строки: `apps/web/src/components/search-bar/search-bar.tsx:50-53`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] docs/design/actum-design-system.md:25,75 — дизайн-система требует статус текстом с цветной точкой, тикет просит плашки (apps/web/src/ui/ui.css:373-405) — решение владельца по тикету
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 107413

Code: `docs/design/actum-design-system.md:25-25` · key lines: 25

```md
   - статус показывайте текстом и маленькой цветной точкой, а не плашкой;
```

Code: `apps/web/src/ui/ui.css:373-405` · key lines: 373

```css
.ui-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  height: 20px;
  padding: 0 var(--s-2);
  border-radius: var(--r-tag);
  font: 500 var(--fs-chip) / 20px var(--ff-meta);
  letter-spacing: var(--tr-num);
  white-space: nowrap;
  color: var(--ink-2);
  background: color-mix(in srgb, var(--ink) 7%, transparent);
}
.ui-badge--accent {
  color: var(--accent-text);
  background: var(--accent-wash);
}
.ui-badge--win {
  color: var(--win);
  background: var(--win-wash);
}
.ui-badge--danger {
  color: var(--danger);
  background: var(--danger-wash);
}
.ui-badge--ask {
  color: var(--ask);
  background: var(--ask-wash);
}

/* ---------- всплывающее меню и подсказки поиска ---------- */
.ui-menu {
  position: relative;
```
