# Code story — crm-pipedrive-look 59: Таблицы: шапка на одной оси, числа вправо, строки ниже, итог и действия на своих местах

Kind: pr · Epic: crm-pipedrive-look · Ticket: 59 · PR: - · Language: ru

## 1. Что было не так

Флажок в шапке списка сделок стоял на 4 px выше подписей. Заголовок «Вартість» стоял слева, а суммы под ним — справа. Суммы были набраны Martian Mono: жирно, моноширинно, с перечёркнутым нулём. Строка была 48 px, на экран помещалось 11 строк. В контактах числа сделок стояли слева. Итог «N угод ≈ N ₴» был в 6 px от таблицы. «Показати ще» стояла слева. В корзине кнопки действий были прижаты влево, справа оставалась пустота.
- Требование: [Что сделать](../issues/59-tables-numbers-row-height-totals.md#что-сделать)

## 2. Шапка на одной оси, числа вправо основным шрифтом

Code: `apps/web/src/ui/ui.css:676-733` · key lines: 677, 683, 693, 728, 729, 730, 731, 732
```css
.ui-table th {
  padding: var(--s-2) var(--s-3);
  border-bottom: 1px solid var(--line);
  text-align: left;
  font: 400 var(--fs-meta) / var(--lh-meta) var(--ff-text);
  color: var(--ink-3);
  white-space: nowrap;
  vertical-align: middle;
}
.ui-table tbody th {
  font: inherit;
  color: var(--ink);
  font-weight: 500;
  vertical-align: middle;
  white-space: normal;
}
.ui-table td {
  padding: 6px var(--s-3);
  border-bottom: 1px solid var(--line);
  vertical-align: middle;
}
/* Список в ячейке не сжимается уже содержимого: на узком экране таблица прокручивается
 * вбок, а не прячет выбранное значение за отступом под стрелку. */
.ui-table td .ui-select {
  width: auto;
  min-width: max-content;
}
.ui-table tr:last-child td,
.ui-table tr:last-child th {
  border-bottom: 0;
}
.ui-table thead tr:last-child th {
  border-bottom: 1px solid var(--line);
}
.ui-table tbody tr {
  position: relative;
  transition: background-color var(--dur-fast);
}
.ui-table tbody tr:hover {
  background: var(--hover);
}
.ui-table :is(td, th):first-child {
  padding-left: 18px;
}
.ui-table :is(td, th):last-child {
  padding-right: 18px;
}
/* Числа и деньги — по правому краю вместе с заголовком; основной шрифт обычной жирности, не
 * Martian Mono (--ff-meta): отступление от дизайн-системы, решение владельца 2026-12-06 (тикет
 * crm-pipedrive-look/59). Цифры — обычные: у Fixel Text цифры одной ширины (tabular-nums) —
 * моноширинный набор с перечёркнутым нулём, тот самый вид, от которого тикет уходит.
 * Селектор с th сильнее `.ui-table th { text-align: left }`. */
.ui-table :is(td, th).ui-table__num {
  text-align: right;
  font-family: var(--ff-text);
  font-weight: 400;
  font-variant-numeric: normal;
}
```
- Что делает: шапка выравнивает флажок и подписи по середине. Ячейка получает 6 px сверху и снизу, шапка 8 px. На стенде строка 34,7 px, шапка 34,7 px. Числовая колонка уходит вправо вместе с заголовком. Раньше `.ui-table__num` (один класс) проигрывал `.ui-table th { text-align: left }` (класс и тег), поэтому заголовок оставался слева. Цифры набраны Fixel Text обычной жирности.
- Почему здесь: `apps/web/src/ui/ui.css` (`.ui-table*`) назван в «Where in code». Правило общее для всех таблиц приложения.
- Без него: заголовок «Вартість» остаётся слева от своих сумм, строка — 48 px.
- Требование: [Что сделать, п. 1–4](../issues/59-tables-numbers-row-height-totals.md#что-сделать); [Решение владельца](../issues/59-tables-numbers-row-height-totals.md#решение-владельца)
- Риски и пробелы test-ов: тикет и решение владельца просят `tabular-nums`. Но у Fixel Text цифры одной ширины — моноширинный набор с перечёркнутым нулём и тяжелее на вид. На стенде сумма «0 €» с `tabular-nums` выглядела как «Ø €», то есть как раньше. Поэтому цифры обычные (`font-variant-numeric: normal`). Цена: разряды в колонке выравниваются по правому краю, но «1» уже других цифр. Это отступление от буквы решения, его стоит подтвердить у владельца. `table.test.tsx` проверяет правила файла: happy-dom стили не считает. Меньшие отступы задевают все таблицы с `.ui-table`. Задачи, пользователи и роли на стенде просмотрены глазами, автоматического сравнения снимков нет.

## 3. Строка списка: флажок по центру, правка в ячейке не растягивает строку

Code: `apps/web/src/routes/deals/list/lists.css:58-94` · key lines: 60, 61, 66, 73, 80, 85, 92, 93
```css
/* Флажок — по центру строки, на оси подписей шапки: без отступа сверху у поля из .ui-check. */
.list-table__check .ui-check {
  display: flex;
  align-items: center;
  margin: 0;
}

.list-table__check .ui-check input {
  margin: 0;
}

/* Строка списка — в одну линию, как в Pipedrive: на узком экране таблица прокручивается вбок
   (.ui-table-wrap), а не переносит значения и не растёт выше 36 px (тикет crm-pipedrive-look/59). */
.list-table td,
.trash-table td {
  white-space: nowrap;
}

/* Ячейка правки в строке таблицы (inline-cell.css) — не выше строки текста с рамкой: строка
   таблицы остаётся не выше 36 px (тикет crm-pipedrive-look/59). На сенсорном экране цель
   нажатия прежняя — 44 px. */
.list-table .list-cell {
  min-height: 28px;
}

@media (pointer: coarse) {
  .list-table .list-cell {
    min-height: var(--touch-min);
  }
}

/* «Показати ще» — по центру под таблицей. */
.list-page > .ui-button {
  display: flex;
  width: fit-content;
  margin: var(--s-3) auto 0;
}
```
- Что делает: у `.ui-check` поле стоит с отступом 3 px сверху и прижато к верху. В ячейке флажка оно теперь по центру. На стенде центр флажка шапки совпал с центром подписи (разница 0 px). Ячейка правки сделок (`.list-cell`) была не ниже 44 px. Она и давала строку 48 px; теперь она 28 px. Значения не переносятся. При 390 px строки контактов были 50 px, сделок — до 94 px. Теперь все 34,7 px, а таблица прокручивается вбок. «Показати ще» — блок по ширине содержимого с автоматическими полями по бокам.
- Почему здесь: `lists.css` назван в «Where in code». `inline-cell.css` в нём нет, поэтому высота ячейки правки переопределена селектором `.list-table .list-cell` отсюда. На сенсорном экране возвращено 44 px.
- Без него: строка списка сделок остаётся 48 px, а на телефоне значения переносятся и строка растёт.
- Требование: [Что сделать, п. 1, 3, 6](../issues/59-tables-numbers-row-height-totals.md#что-сделать)
- Риски и пробелы test-ов: `lists.test.tsx` проверяет правила `lists.css`. Высоты строк замерены на стенде Playwright-скриптом вне репозитория, в репозитории такого теста нет. Без переноса длинное название сделки расширяет колонку. Обрезки многоточием, как у Pipedrive, нет.

## 4. Итог под таблицей с отступом

Code: `apps/web/src/routes/deals/list/lists.css:24-34` · key lines: 30
```css
/* Итог «N угод ≈ N ₴» под таблицей — на виду, с отступом 12 px от неё (тикет crm-pipedrive-look/59,
   решение владельца 2026-12-06: в ⓘ у счётчика не прячется). */
.list-totals {
  display: flex;
  flex-wrap: wrap;
  column-gap: 10px;
  margin: var(--s-3) 0 0;
  color: var(--ink-2);
  font-size: var(--fs-small);
  font-variant-numeric: tabular-nums;
}
```
- Что делает: итог стоит в 12 px под таблицей (замер на стенде: 12 px при 1440 и 390 px). `uah-total.tsx` не менялся: итог в гривнах как был, на виду.
- Почему здесь: решение владельца 2026-12-06 — итог не прятать в ⓘ, только отступ 12–16 px.
- Без него: итог прилипает к таблице.
- Требование: [Что сделать, п. 5](../issues/59-tables-numbers-row-height-totals.md#что-сделать); [Решение владельца, п. 2](../issues/59-tables-numbers-row-height-totals.md#решение-владельца)
- Риски и пробелы test-ов: у итога осталось `tabular-nums`. Если в сумме будет ноль, он будет перечёркнут, как в ячейках раньше. Ячейки таблицы это не задевает.

## 5. Корзина: действия у правого края

Code: `apps/web/src/routes/settings/trash-page.tsx:201-218` · key lines: 202, 217, 218
```tsx
                {(canRestore || canPurge) && (
                  <th scope="col" className="trash-table__actions">
                    {t('trash.actions')}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr key={item.id}>
                  <td>{item.title}</td>
                  {attached && <td>{item.record && <RecordLink record={item.record} />}</td>}
                  <td>{format.formatDateTime(item.deletedAt)}</td>
                  <td>{item.deletedByName ?? ''}</td>
                  <td>{format.formatDate(item.purgeAt)}</td>
                  {(canRestore || canPurge) && (
                    <td className="trash-table__actions">
                      <div className="trash-actions">
```
- Что делает: раньше `display: flex` стоял на самой ячейке `td.trash-actions`. Теперь он на обёртке внутри ячейки, и ячейка остаётся ячейкой таблицы. Заголовок «Дії» и кнопки уходят вправо (`justify-content: flex-end` в `lists.css`). Кнопки компактные (3 px сверху и снизу), строка корзины на стенде — 35 px. «Показати ще» корзины — по центру (`justify-self: center`).
- Почему здесь: `trash-page.tsx` назван в «Where in code».
- Без него: кнопки прижаты влево, справа пустота.
- Требование: [Что сделать, п. 6, 7](../issues/59-tables-numbers-row-height-totals.md#что-сделать)
- Риски и пробелы test-ов: тест в `lists.test.tsx` проверяет классы ячейки и заголовка, правила `lists.css` и axe на таблице корзины. Компактная кнопка — 26 px, это не меньше 24 px из WCAG 2.5.8. На сенсорном экране `.ui-button` и так получает 44 px из `ui.css`.

## 6. Числа сделок в контактах — числовые колонки

Code: `apps/web/src/routes/contacts/contacts-list-page.tsx:146-148` · key lines: 147, 148
```tsx
    // Числа — по правому краю вместе с заголовком (тикет crm-pipedrive-look/59).
    closedDeals: { key: 'closedDeals', numeric: true, cell: (row) => count(row.closedDeals) },
    openDeals: { key: 'openDeals', numeric: true, cell: (row) => count(row.openDeals) },
```
- Что делает: «Закриті угоди» и «Відкриті угоди» получают класс `ui-table__num` в заголовке и в ячейках (`list-view.tsx` ставит его по `numeric`).
- Почему здесь: тикет называет страницы контактов и организаций для выравнивания числовых колонок. У организаций колонок со счётчиками сделок нет. Их числовые свои поля уже помечены `numeric` в `list-view.tsx`, поэтому `organizations-list-page.tsx` не менялся.
- Без него: числа сделок в контактах стоят слева.
- Требование: [Что сделать, п. 2](../issues/59-tables-numbers-row-height-totals.md#что-сделать)
- Риски и пробелы test-ов: `contacts-list-page.test.tsx` проверяет классы заголовков и всех ячеек строки.

## 7. Что сознательно не меняли

- `list-view.tsx` и `uah-total.tsx`: класс числовой колонки и итог уже были на месте, нужны были только правила CSS.
- `inline-cell.css`: его нет в «Where in code». Высота ячейки правки в таблице переопределена из `lists.css`.
- `tabular-nums` у счётчика списка (`.list-count`), итога, канбана и задач. Это не таблица, а на стенде счётчик задач показывает «Ø задач» — это отдельный вопрос.

## 8. Как проверено

- `pnpm vitest run apps/web/src/ui/table.test.tsx apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/organizations apps/web/src/routes/deals/list/inline-cell.test.tsx apps/web/src/routes/settings/history/history-page.test.tsx` — exit 0.
- gate fast (lint и typecheck) — exit 0.
- Восемь мутантов (выравнивание числа, `vertical-align` шапки, отступ ячейки, `numeric` у контактов, класс ячейки корзины, центр «Показати ще», отступ итога, `nowrap`) — все роняют тесты.
- Локальный стенд `e2e/support/stack-process.ts` и Playwright: список сделок, контакты, корзина, светлая и тёмная тема, 1440 и 390 px. Строки 34,7–35 px, шапка 34,7 px, флажок шапки на оси подписи, итог в 12 px, «Показати ще» по центру, кнопки корзины у правого края, страница без прокрутки вбок. axe по всей странице нашёл одно нарушение вне тикета: `label-content-name-mismatch` у кнопки «Профіль» в шапке приложения.

## Проверить себя

1. Почему до этого PR заголовок числовой колонки стоял слева, хотя у него был класс `ui-table__num`?
   - Ответ: `.ui-table th { text-align: left }` (класс и тег) сильнее `.ui-table__num` (один класс). Новый селектор `.ui-table :is(td, th).ui-table__num` сильнее.
   - Строки: `apps/web/src/ui/ui.css:676-684`, `apps/web/src/ui/ui.css:728-733`
2. Почему в ячейках цифры обычные, а не `tabular-nums`, как просит тикет?
   - Ответ: у Fixel Text цифры одной ширины — моноширинный набор с перечёркнутым нулём. С ним суммы выглядели бы так же, как жаловался отчёт.
   - Строки: `apps/web/src/ui/ui.css:723-733`
3. Что держало строку списка сделок на 48 px даже после уменьшения отступов ячейки, и почему на телефоне это ограничение возвращено?
   - Ответ: ячейка правки `.list-cell` с минимальной высотой 44 px. На сенсорном экране 44 px — цель нажатия, поэтому в `pointer: coarse` высота прежняя.
   - Строки: `apps/web/src/routes/deals/list/lists.css:79-87`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: Code story в шапке — `PR: -`, хотя PR #299 открыт; axe находит label-content-name-mismatch у кнопки «Профіль» в шапке приложения — вне тикета, PR шапку не трогает; цифры в ячейках — Fixel без tabular-nums (ui.css:732) вместо решения владельца 2026-12-06: с tabular-nums Fixel Text рисует перечёркнутый ноль (снимки zoom-normal/zoom-tabular проверяющего), ждёт подтверждения владельца
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 86737
> Could not verify: axe у кнопки «Профіль» на собранном main (выведено из диффа).
