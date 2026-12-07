# Code story — crm-pipedrive-look 50: Панель над канбаном: три строки как в Pipedrive, одна высота контролов, края по доске

Kind: pr · Epic: crm-pipedrive-look · Ticket: 50 · PR: - · Language: ru

## 1. Что было не так

Панель над канбаном занимала около 200 px. Контролы одной строки стояли на разной высоте (38 и 33 px). Подпись «Воронка» сдвигала выбор воронки вниз, «+ Угода» была ниже остальных и лавандовой. Закреплённые фильтры выглядели как голые ссылки. Края ссылок не совпадали с краями доски. Общего компонента панели не было, поэтому списки (тикет 51) и задачи (тикет 52) не могли взять ту же раскладку.
- Требование: [Что сделать](../issues/50-kanban-toolbar-rows.md#что-сделать)

## 2. Общая панель: одна высота и один радиус, ссылки без отступа

Code: `apps/web/src/components/page-toolbar/page-toolbar.css:49-72` · key lines: 49, 50, 62, 63, 68
```css
.page-toolbar :is(.ui-button, .ui-select, .ui-input):not(.ui-popup *) {
  min-height: var(--control-h);
  border-radius: var(--r-control);
}

@media (pointer: coarse) {
  .page-toolbar :is(.ui-button, .ui-select, .ui-input):not(.ui-popup *) {
    min-height: var(--touch-min);
  }
}

/* Тихие кнопки — ссылки панели («Сортувати за», «Показати закриті угоди»): без горизонтального
   отступа, текст стоит ровно по краю строки. */
.page-toolbar .ui-button--quiet:not(.ui-button--icon):not(.ui-popup *) {
  padding-inline: 0;
}

/* Кнопка создания: зелёная, как в Pipedrive, без тени (решение владельца 2026-12-06). */
.page-toolbar__create {
  background: var(--create);
  color: var(--create-ink);
  font-weight: 600;
  box-shadow: none;
}
```
- Что делает: внутри `.page-toolbar` кнопки, выборы и поля получают высоту `--control-h` (36 px) и радиус `--r-control`. Пункты всплывающих меню (`.ui-popup`) это правило не трогает. Тихие кнопки (ссылки) теряют горизонтальный отступ, поэтому их текст стоит ровно по краю строки. `.page-toolbar__create` — зелёная кнопка создания без тени.
- Почему здесь: тикет называет новый каталог `components/page-toolbar/**` и требует один компонент для канбана, списков (51) и задач (52). `ui/ui.css` и `ui/button.tsx` правит тикет 49 той же волны, поэтому высоты переопределены в панели, а не в общих стилях кнопок.
- Без него: маленькие кнопки 28 px и выбор 33 px стоят рядом с кнопкой фильтра 36 px, а ссылки «Сортувати за» и «Показати закриті угоди» сдвинуты на 12 px внутрь от края доски.
- Требование: [Что сделать](../issues/50-kanban-toolbar-rows.md#что-сделать), п. 1, 4
- Риски и пробелы test-ов: happy-dom не считает раскладку. `page-toolbar-css.test.ts` проверяет только текст правил. Реальную высоту и края на 1440 и 390 px должны показать скриншоты (пункт 2 Done when), их в этом PR нет. При грубом указателе (`pointer: coarse`) высота 44 px, как во всём интерфейсе: на телефоне контролы будут выше 36 px.

## 3. Токены зелёной кнопки в обеих темах

Code: `apps/web/src/styles/tokens.css:188-192` · key lines: 190, 192
```css
  /* Кнопка создания («+ Угода» и т. п.) — зелёная, как в Pipedrive (решение владельца 2026-12-06):
     белый текст на заливке не ниже 4,5 : 1 (styles/tokens.test.ts). */
  --create: #218352;
  --create-hover: #1b6e45;
  --create-ink: #ffffff;
```
- Что делает: тёмная тема получает `--create`, `--create-hover`, `--create-ink`. В светлой теме те же токены со своими значениями (`#17804a`, `#136b3e`, белый текст). Новый тест в `tokens.test.ts` считает контраст белого текста на обеих заливках в обеих темах (не ниже 4,5 : 1) и проверяет, что заливка зелёная.
- Почему здесь: тикет, п. 6: «токен цвета (светлая и тёмная тема, контраст текста не ниже 4.5:1) в `apps/web/src/styles/tokens.css`». Решение владельца 2026-12-06 — зелёные кнопки создания вместо лавандовой главной.
- Без него: каждая панель (канбан, списки, задачи) выбрала бы свой зелёный.
- Требование: [Решение владельца](../issues/50-kanban-toolbar-rows.md#решение-владельца)
- Риски и пробелы test-ов: оттенок близок к Pipedrive, но не равен ему. Яркий зелёный Pipedrive с белым текстом не проходит 4,5 : 1.

## 4. Канбан: строка 1 по порядку §2.1, воронка без видимой подписи

Code: `apps/web/src/routes/deals/kanban-page.tsx:764-810` · key lines: 777, 779, 787, 794
```tsx
      <PageToolbar className="kanban-toolbar">
        <ToolbarRow
          start={
            <>
              {pipeline && (
                <ViewSwitcher
                  current="pipeline"
                  hrefs={{
                    pipeline: boardHref(projectCode, pipeline.id, searchOfView(view, sort)),
                    list: listHref(projectCode, pipeline.id, undefined, menu, closed),
                  }}
                />
              )}
              <h1>{t('kanban.title')}</h1>
              {pipeline && (
                <CreateButton onClick={() => setCreating(true)}>{t('kanban.newDeal')}</CreateButton>
              )}
            </>
          }
          end={
            pipeline && (
              <>
                {total !== undefined && (
                  <span className="kanban-count" role="status" aria-label={t('kanban.countLabel')}>
                    {t('count', { count: total })}
                  </span>
                )}
                {/* Без видимой подписи, как в Pipedrive: имя «Воронка» — для читалки. */}
                <Select
                  size="sm"
                  aria-label={t('kanban.pipeline')}
                  className="kanban-toolbar__pipeline"
                  value={pipeline.id}
                  onChange={(event) => {
                    storePipeline(projectId, event.target.value)
                    setChosenPipeline(event.target.value)
                    onSearchChange?.(
                      toRoute({ pipeline: event.target.value, ...searchOfView(view, sort) }),
                    )
                  }}
                >
                  {active.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
```
- Что делает: слева — переключатель видов и «+ Угода» (`CreateButton`), справа — счётчик, выбор воронки и меню «Фільтр». У выбора воронки вместо `Field` с видимой подписью — `aria-label` «Воронка». Видимый `<h1>` остаётся в первой строке.
- Почему здесь: тикет называет `kanban-page.tsx`. Порядок — `docs/research/pipedrive-screens.md` §2.1. Заголовок не тронут по п. 5 тикета: его прячет тикет 63.
- Без него: подпись «Воронка» давала выбору лишнюю высоту, а «+ Угода» стояла последней справа.
- Требование: [Что сделать](../issues/50-kanban-toolbar-rows.md#что-сделать), п. 2, 3, 6
- Риски и пробелы test-ов: кнопки «⋯» («Действия» Pipedrive) нет: в приложении ещё нет действий для неё (импорт, очистка, восстановление). Пока тикет 63 не спрятал `<h1>`, первая строка выше 36 px из-за заголовка 40 px.

## 5. Строка 3: «Показати закриті угоди» справа от «Додати умову»

Code: `apps/web/src/routes/deals/kanban-page.tsx:885-893` · key lines: 885, 889
```tsx
                  aside={
                    <Button
                      size="sm"
                      variant="quiet"
                      onClick={() => setView({ ...view, closed: !closed })}
                    >
                      {closed ? t('kanban.hideClosed') : t('kanban.showClosed')}
                    </Button>
                  }
```
- Что делает: кнопка закрытых сделок уходит в новый слот `aside` компонента `QuickConditions`. Слот стоит последним в строке его кнопок (`.quick-conditions__aside`). К правому краю панели его прижимает `margin-left: auto`, но только вместе с правилом шага 6: без него сдвигать некуда.
- Почему здесь: тикет называет `quick-conditions.tsx`. Черновики условий `QuickConditions` выводит над своими кнопками. Если поставить «Показати закриті угоди» в правый слот строки панели, то с открытыми условиями кнопка встала бы посередине по высоте, а не в строке «Додати умову».
- Без него: «Показати закриті угоди» стояла во второй строке рядом с сортировкой.
- Требование: [Что сделать](../issues/50-kanban-toolbar-rows.md#что-сделать), п. 2
- Риски и пробелы test-ов: слот необязательный. Списки и задачи, где `QuickConditions` тоже используется, не меняются.

## 6. Строка «Додати умову» на всю ширину панели

Code: `apps/web/src/components/page-toolbar/page-toolbar.css:28-37` · key lines: 35, 36
```css
.page-toolbar__start {
  flex: 1 1 auto;
}

/* Строка «Додати умову» заполняет «слева» целиком, иначе fieldset шириной в свои кнопки и
   слот `aside` («Показати закриті угоди», margin-left: auto в filter-menu.css) некуда сдвинуть
   вправо: кнопка стояла сразу за «Додати умову» (проверка PR #266). */
.page-toolbar__start > .quick-conditions {
  flex: 1 1 auto;
}
```
- Что делает: слот «слева» занимает остаток строки, а fieldset «Додати умову» внутри него растягивается на всю ширину слота. Строка его кнопок становится шириной во всю панель, и `margin-left: auto` слота `aside` уводит «Показати закриті угоди» к правому краю.
- Почему здесь: тикет называет `components/page-toolbar/**`. Проверка PR #266 нашла, что без этого правила кнопка стоит сразу за «Додати умову»: правый край кнопки 275 px при строке 1198 px. Правило в стилях панели, потому что fieldset растягивается только внутри её слота. Списки и задачи выводят `QuickConditions` вне панели, и правило их не задевает.
- Без него: fieldset — обычный flex-элемент шириной в свои кнопки, `margin-left: auto` ничего не сдвигает.
- Требование: [Что сделать](../issues/50-kanban-toolbar-rows.md#что-сделать), п. 2, строка 3
- Риски и пробелы test-ов: happy-dom не раскладывает страницу, поэтому `page-toolbar-css.test.ts` проверяет правила, а тест канбана — разметку, на которую они опираются. Положение кнопки замерено в headless Chromium с настоящими стилями (шаг «Как проверено»). Автотеста с раскладкой нет.

## 7. Закреплённые фильтры — чипы 30 px

Code: `apps/web/src/components/filter-menu/filter-menu.css:159-174` · key lines: 162, 164, 168
```css
.pinned-filters__item {
  display: inline-flex;
  align-items: center;
  height: 30px;
  margin: 0;
  padding: 0 var(--s-3);
  border: 0;
  border-radius: var(--r-control);
  background: var(--surface);
  box-shadow: 0 0 0 1px var(--line-2);
  color: var(--ink);
  font: inherit;
  font-size: var(--fs-small);
  line-height: 1.25;
  white-space: nowrap;
  cursor: grab;
```
- Что делает: кнопка закреплённого фильтра больше не тихая кнопка `ui-button--quiet`, а свой чип: 30 px, рамка, фон поверхности. У выбранного — фон и цвет текущего пункта `--nav-on*`, как у выбранного вида в переключателе. Класс `ui-button` у чипа убран, поэтому правило высоты 36 px панели его не задевает.
- Почему здесь: тикет называет `pinned-filters.tsx` и `filter-menu.css`; п. 2: «чипы 30 px (сейчас ссылки)».
- Без него: закреплённые фильтры выглядели как ссылки и были выше или ниже соседей.
- Требование: [Что сделать](../issues/50-kanban-toolbar-rows.md#что-сделать), п. 2
- Риски и пробелы test-ов: внутренний отступ чипа 12 px оставлен: п. 4 тикета («у чипов нет горизонтального padding») прочитан как «край первого чипа — край доски». Чип без внутреннего отступа выглядел бы как текст на фоне.

## 8. Что сознательно не меняли

- Видимый `<h1>` «Угоди» — его прячет тикет 63.
- `ui/button.tsx` и `ui/ui.css`: их правит тикет 49 той же волны. Вид кнопки создания — класс `page-toolbar__create` и токены, а не новый вариант `Button`.
- Списки и задачи на панели — тикеты 51 и 52.
- Кнопка «⋯» на канбане: для неё нет действий.

## 9. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/i18n/i18n.test.ts apps/web/src/components/page-toolbar apps/web/src/components/filter-menu/pinned-filters.test.tsx apps/web/src/components/filter-menu/quick-conditions.test.tsx` — exit 0 (100 тестов).
- `pnpm vitest run apps/web/src/styles/tokens.test.ts apps/web/src/components/view-switcher apps/web/src/components/filter-menu` — exit 0. Под нагрузкой машины часть тестов `filter-menu.test.tsx` и `record-picker.test.tsx` падала по лимиту 5 с. С `--testTimeout=30000` прошли.
- Мутанты (файл восстановлен из копии): `aria-label` выбора воронки снят; чипу вернули `ui-button--quiet`; `CreateButton` с `ui-button--primary`; стрелка сортировки после меню; `aside` без своего класса; светлый `--create` `#4caf50`; строка без `align-items: center`; пустой слот «справа» выводится. Каждый мутант ломает свой тест.
- `gate fast` (lint, typecheck) — exit 0.
- Доработка после проверки PR #266. `pnpm vitest run apps/web/src/components/page-toolbar/page-toolbar-css.test.ts` и `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` — exit 0. Мутанты: правило `.page-toolbar__start > .quick-conditions` убрано — красный `page-toolbar-css.test.ts`; содержимое «слева» обёрнуто лишним `div` в `ToolbarRow` — красный тест порядка панели канбана.
- Замер в headless Chromium с настоящими `tokens.css`, `ui.css`, `filter-menu.css` и `page-toolbar.css`: при строке 1200 px и 390 px, с черновиком условия и без него правый край «Показати закриті угоди» совпадает с правым краем строки. Без нового правила кнопка стоит на 246 px при любой ширине строки.

## Проверить себя

1. Почему чип закреплённого фильтра не использует класс `ui-button`?
   - Ответ: внутри `.page-toolbar` все `.ui-button` получают высоту 36 px, а чип по тикету 30 px.
   - Строки: `apps/web/src/components/page-toolbar/page-toolbar.css:49-52`
2. Почему «Показати закриті угоди» передана в `QuickConditions`, а не в правый слот третьей строки?
   - Ответ: черновики условий выводятся над кнопкой «Додати умову». В правом слоте строки кнопка встала бы по центру высоты всего блока, а не рядом с «Додати умову».
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:885-893`
3. Почему `margin-left: auto` у слота `aside` сам по себе не прижимал «Показати закриті угоди» к правому краю?
   - Ответ: fieldset «Додати умову» был шириной в свои кнопки, и сдвигать было некуда. Правило `.page-toolbar__start > .quick-conditions` растягивает его на весь слот «слева».
   - Строки: `apps/web/src/components/page-toolbar/page-toolbar.css:32-37`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] расхождение цифр замера без правила (246 px в Code story, 275 px в первом вердикте) — два разных замера, на вывод не влияет; скриншоты светлой и тёмной темы 1440/390 px (пункт 2) не сняты — нет браузерного профиля
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 44275
