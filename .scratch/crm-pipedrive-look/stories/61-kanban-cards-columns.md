# Code story — crm-pipedrive-look 61: Канбан: карточки без владельца той же высоты, колонки до низа доски, шаг иконок боковой панели

Kind: pr · Epic: crm-pipedrive-look · Ticket: 61 · PR: - · Language: ru

## 1. Что было не так

У карточки без ответственного нижняя строка переносилась: плашка «без відповідального», под ней «Взяти в роботу», под ней метка задачи и «⋯». Такая карточка была на 65 px выше остальных (229 против 164 px на стенде 1440 px). Колонки кончались вместе со своими карточками, у каждой была рамка, и низ доски был рваным. Пустой этап показывал блок с рамкой и итог «0 ₴» без «≈», хотя у соседних этапов «≈ N ₴». Кнопки «×», «↗», «⌃», «⌄» на левом краю боковой панели шли с неровным шагом.
- Требование: [Что сделать](../issues/61-kanban-cards-columns.md#что-сделать)

## 2. Карточка: плашка — в строке суммы, «Взяти в роботу» — на месте круга

Code: `apps/web/src/components/deal-card/deal-card.tsx:158-176` · key lines: 161, 163, 164, 169, 172
```tsx
      {/* Строка суммы есть у каждой карточки: у сделки без ответственного справа в ней плашка
          «без відповідального» (тикет crm-pipedrive-look/61) — карточка не выше остальных. Вид —
          как у Badge tone="ask"; у Badge нет подсказки, а обрезанной «…» плашке она нужна. */}
      <div className="deal-card__money">
        <span className="deal-card__amount">{format.formatMoney(deal.amount, deal.currency)}</span>
        {deal.ownerId === null && (
          <span className="ui-badge ui-badge--ask" title={t('card.noOwner')}>
            {t('card.noOwner')}
          </span>
        )}
      </div>
      <div className="deal-card__row">
        {deal.ownerId === null ? (
          onTake && (
            <Button size="sm" variant="secondary" className="deal-card__take" onClick={onTake}>
              {t('card.take')}
            </Button>
          )
        ) : (
```
- Что делает: сумма теперь в строке `.deal-card__money`, она есть у каждой карточки. У сделки без ответственного справа от суммы стоит плашка «без відповідального» с подсказкой. В нижней строке «Взяти в роботу» стоит первой, на месте круга с инициалами. Обёртка `.deal-card__queue` убрана. У карточек с ответственным и без него одинаковые строки сетки.
- Почему здесь: тикет называет `deal-card.tsx`, п. 1 и 3. Решение владельца 2026-12-06 оставляет плашку. В нижнюю строку она не помещается: на 152 px ширины плашке нужно около 126 px, кнопке около 93 px, метке задачи и «⋯» по 24 px. Перенос вернул бы лишнюю строку. Поэтому плашка стоит в строке суммы. Это отступление от п. 3, оно записано в «Результате» тикета.
- Без него: карточка без ответственного выше на две строки, а «Взяти в роботу» стоит отдельной строкой.
- Требование: [Что сделать](../issues/61-kanban-cards-columns.md#что-сделать), п. 1, 3; [Решение владельца](../issues/61-kanban-cards-columns.md#решение-владельца)
- Риски и пробелы test-ов: `deal-card.test.tsx` сравнивает строки сетки двух карточек и порядок в нижней строке. Реальную высоту он не меряет, её показали замеры на стенде (164 px у обеих). У длинной суммы плашка обрезается «…»: полный текст есть в подсказке и для читалки. В нижней строке нет `.deal-card__meta`, поэтому e2e (`acceptance.spec.ts`) не принимает карточку без ответственного за чужую.

## 3. Нижняя строка не переносится, кнопка 24 px сжимается с «…»

Code: `apps/web/src/components/deal-card/deal-card.css:86-110` · key lines: 88, 99, 100, 103, 105, 109
```css
.kanban-card .deal-card__row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-1);
  min-width: 0;
  min-height: 24px;
}

/* «Взяти в роботу» на месте круга ответственного: высотой 24 px, как круг. block, а не flex
   .ui-button: в flex текст — анонимный элемент, и «…» к нему не применяется. */
.kanban-card .deal-card__take {
  display: block;
  height: 24px;
  min-height: 0;
  min-width: 0;
  padding: 0 5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* 12 px, как итог в шапке колонки: «Взяти в роботу» целиком помещается в 96 px строки. */
  font-size: 12px;
  line-height: 24px;
}
```
- Что делает: нижняя строка всегда одна. «Взяти в роботу» высотой 24 px, шрифт 12 px. Если места не хватает, кнопка сжимается, и текст обрезается «…». Ниже в том же файле метка задачи и «⋯» сужены до 24 px (`.deal-card__task > .next-task`, `.deal-card__end .ui-menu > .ui-button`). Так на кнопку остаётся 96 px, а ей нужно около 93 px.
- Почему здесь: тикет называет `deal-card.css`, п. 1: «кнопка высотой 24 px слева, метка задачи и «⋯» справа». Почему 12 px, а не размер плашки, — не записано. Это ширина, при которой надпись помещается целиком, по замеру на стенде.
- Без него: при `flex-wrap: wrap` строка снова уходит в две. Если оставить `display: flex` у `.ui-button`, обрезанный текст режется без «…».
- Требование: [Что сделать](../issues/61-kanban-cards-columns.md#что-сделать), п. 1
- Риски и пробелы test-ов: `deal-card-css.test.ts` проверяет текст правил, раскладку happy-dom не считает. Запас по ширине около 3 px. В другом шрифте или на другой ОС надпись может обрезаться «…». Строка от этого не растёт.

## 4. Итог пустого этапа «≈ 0 ₴»

Code: `apps/web/src/routes/deals/kanban-page.tsx:1522-1537` · key lines: 1523, 1526, 1527
```tsx
        <p className="kanban-col__sums">
          {Object.keys(aggregate?.sums ?? {}).length === 0 ? (
            // Пустой этап — тот же вид «≈ N ₴», что у остальных (тикет crm-pipedrive-look/61,
            // решение владельца по итогу): ноль в любой валюте — ноль, подсказка не нужна.
            <span className="uah-total">
              {t('totals.uah', { amount: format.formatMoney(0, 'UAH') })}
            </span>
          ) : (
            <UahTotal
              sums={aggregate?.sums ?? {}}
              totalUah={aggregate?.totalUah}
              rateDate={rateDate}
              compact
            />
          )}
          {' · '}
```
- Что делает: у этапа без сумм шапка показывает «≈ 0 ₴» тем же ключом `totals.uah`, что и `UahTotal`. Подсказки нет. Курс НБУ не нужен, поэтому так же и без курса.
- Почему здесь: тикет, «Where in code»: `uah-total.tsx` правит тикет 59, формат пустого итога — в `kanban-page.tsx`. Формат «≈ 0 ₴ · 0 угод» — решение владельца (`spec.md:311`), на которое ссылается п. 6.
- Без него: `UahTotal` с `compact` и без сумм рисует «0 ₴» без «≈», и текст пустого этапа сдвинут относительно соседних.
- Требование: [Что сделать](../issues/61-kanban-cards-columns.md#что-сделать), п. 6
- Риски и пробелы test-ов: ветка `compact` без сумм в `uah-total.tsx` с канбана больше не вызывается. Убрать её — дело тикета 59.

## 5. Колонки до низа доски, без рамки

Code: `apps/web/src/routes/deals/kanban.css:100-117` · key lines: 104, 105, 108, 109, 113
```css
.kanban-col__cards {
  display: grid;
  /* Колонка сетки не шире колонки канбана: широкая карточка не раздвигает её и не даёт прокрутки. */
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  flex: 1;
  gap: var(--s-2);
  padding: var(--s-1);
  min-height: calc(100vh - 290px);
  max-height: calc(100vh - 290px);
  overflow-y: auto;
  scrollbar-width: thin;
  border-radius: var(--r-chip);
  background: color-mix(in srgb, var(--surface) 70%, transparent);
  transition:
    box-shadow var(--dur-fast),
    background-color var(--dur-fast);
}
```
- Что делает: доска тянет колонки (`align-items: stretch`), колонка стала flex-столбцом, и область карточек занимает остаток колонки (`flex: 1`). Нижняя граница высоты равна пределу прокрутки, поэтому у всех колонок, и пустых, и полных, низ на одной линии. Рамки (`box-shadow`) у области больше нет, фон один у всех колонок. Подсветка цели перетаскивания осталась. «Угод немає.» — бледная подпись без своего блока.
- Почему здесь: тикет называет `kanban.css`, п. 4 и 5. Вместо `min-height: 100%` из тикета взят тот же `calc`, что у предела прокрутки: у доски нет заданной высоты, и проценты считать не от чего.
- Без него: колонка кончается вместе с карточками, а пустая — блоком 78 px с рамкой.
- Требование: [Что сделать](../issues/61-kanban-cards-columns.md#что-сделать), п. 4, 5
- Риски и пробелы test-ов: 290 px — прежняя прикидка высоты шапки и панели над доской. Если панель переносится в несколько строк, низ колонок уходит под край окна, как и раньше уходил предел прокрутки. Подпись «Угод немає.» оставлена, потому что по ней ждёт e2e (`e2e/acceptance.spec.ts:284`).

## 6. Кнопки боковой панели с шагом 32 px

Code: `apps/web/src/routes/deals/kanban.css:379-394` · key lines: 383, 390, 391, 392
```css
.deal-panel__rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0;
  padding: var(--s-3) var(--s-1);
  border-right: 1px solid var(--line);
  background: var(--surface);
}

.deal-panel__rail .ui-button {
  width: 32px;
  height: 32px;
  padding: 0;
  font-size: 18px;
}
```
- Что делает: «×», «↗», «⌃», «⌄» стали квадратами 32 × 32 вплотную друг к другу, поэтому шаг ровно 32 px (замер: 12, 44, 76, 108). Ссылка «↗» тоже получает класс `ui-button` через `buttonClass`, правило действует и на неё.
- Почему здесь: тикет называет `.deal-panel__rail` в `kanban.css`, п. 7.
- Без него: тихие кнопки высотой 23 px с зазором 4 px.
- Требование: [Что сделать](../issues/61-kanban-cards-columns.md#что-сделать), п. 7
- Риски и пробелы test-ов: на сенсорном экране `min-height` 44 px из `ui/ui.css` главнее `height`, поэтому шаг там 44 px. `deal-panel.tsx` не менялся.

## 7. Что сознательно не меняли

- `apps/web/src/routes/deals/list/uah-total.tsx` — его правит тикет 59.
- Переводы: новых ключей нет, `deals.json` не тронут.
- Плашка «без відповідального» не убрана (решение владельца 2026-12-06).
- `deal-panel.tsx`: шаг задаёт CSS.

## 8. Как проверено

- До правки новые тесты были красными: 10 падений в `deal-card.test.tsx`, `deal-card-css.test.ts`, `kanban-css.test.ts`, `kanban-page.test.tsx`.
- `pnpm vitest run apps/web/src/components/deal-card/deal-card.test.tsx apps/web/src/components/deal-card/deal-card-css.test.ts apps/web/src/routes/deals/kanban-css.test.ts apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/deal-panel.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0 (125 тестов, в том числе axe).
- Мутанты (файл восстановлен из копии): плашка не в строке суммы; перед кнопкой лишний элемент; условие пустого итога снято; `flex-wrap: wrap`; у кнопки нет `display: block`; `align-items: flex-start` у доски; рамка у колонки; зазор у кнопок панели. Каждый ломает свой тест.
- `gate fast` (lint, typecheck) — exit 0.
- Замеры и скриншоты: Playwright на стенде Vite с фейками тестов, 1440 и 390 px, обе темы. Карточки без ответственного 164 px, как с ответственным. Низ всех колонок на одной высоте. Шаг кнопок панели 32 px.

## Проверить себя

1. Почему плашка «без відповідального» стоит в строке суммы, а не в нижней строке с кнопкой?
   - Ответ: в 152 px нижней строки помещаются только кнопка (около 93 px), метка задачи и «⋯» по 24 px. С плашкой строка перенеслась бы, и карточка снова стала бы выше.
   - Строки: `apps/web/src/components/deal-card/deal-card.tsx:158-168`
2. Почему у кнопки «Взяти в роботу» `display: block`, хотя `.ui-button` — flex?
   - Ответ: в flex-контейнере текст — анонимный flex-элемент, и `text-overflow: ellipsis` к нему не применяется. Обрезка без «…» выглядела бы как поломка.
   - Строки: `apps/web/src/components/deal-card/deal-card.css:96-110`
3. Почему низ колонок задан через `min-height: calc(100vh - 290px)`, а не `min-height: 100%`?
   - Ответ: у доски нет заданной высоты, проценты считать не от чего. Нижняя граница высоты, равная пределу прокрутки, ставит низ всех колонок на одну линию.
   - Строки: `apps/web/src/routes/deals/kanban.css:100-109`

## 9. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] `apps/web/src/routes/deals/kanban.css:108` — на телефоне `min-height: calc(100vh - 290px)` уводит пустой низ колонки на 167 px ниже экрана; сбросить в `@media (max-width: 768px)` (`kanban.css:216`).
> Noted: плашка «без відповідального» стоит в строке суммы, а не в нижней строке с «Взяти в роботу» (в 152 px не помещаются); решение владельца «плашку оставить» соблюдено — отступление от п. 3 ждёт подтверждения владельца.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 76836
> Could not verify: axe отдельно не запускался (есть в трёх зелёных тестовых файлах); закрытая сделка без владельца на стенде не видна — покрыта только тестом; проверки глазами в браузере нет; CI на head проверен оркестратором (ci-ok зелёный, run 47736582281).

Code: `apps/web/src/routes/deals/kanban.css:108-108` · key lines: 108

```css
  min-height: calc(100vh - 290px);
```
