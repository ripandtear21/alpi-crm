# Code story — crm-pipedrive-look 05: Формат дат и денег через модуль: сделки, карточки записей и списки

Kind: pr · Epic: crm-pipedrive-look · Ticket: 05 · PR: - · Language: ru

## 1. Что было не так

Тикет 04 сделал модуль формата `apps/web/src/format/` и личные настройки `dmy`/`us` и `24h`/`12h`. Но экраны сделок, карточек записей и списков писали даты, время и деньги сами: через `Intl.DateTimeFormat`, `Intl.NumberFormat` и свой `formatMoney` по языку интерфейса. Поэтому настройки на них не действовали. Часть времени (`HH:MM` задачи и поля «час») и срок закрытия в «Деталі» показывались строкой как есть, и `12h` их тоже не задевал.
- Требование: [Что сделать](../issues/05-format-deals-records-lists.md#что-сделать)

## 2. Сумма на карточке канбана — из модуля

Code: `apps/web/src/components/deal-card/deal-card.tsx:74-75` · key lines: 75
```tsx
      <div className="deal-card__row">
        <span className="deal-card__amount">{format.formatMoney(deal.amount, deal.currency)}</span>
```
- Что делает: карточка берёт `format` из `useFormat()` и пишет сумму через `formatMoney` модуля. Экспорт `formatMoney(amount, currency, language)` из `deal-card.tsx` удалён. Его вызовы в `custom-values.ts`, `deals-list-page.tsx`, `uah-total.tsx` и `routes/contacts/merge/merge-dialog.tsx` тоже перешли на `useFormat().formatMoney`. Так же убран свой `formatMoney` из `deal-products.tsx`, которым пользовалась `deal-sidebar.tsx`.
- Почему здесь: тикет называет `deal-card.tsx` и пишет «`formatMoney` уходит в модуль, импорты обновить».
- Без него: сумма на канбане осталась бы в виде `dmy` при любой настройке.
- Требование: [Что сделать](../issues/05-format-deals-records-lists.md#что-сделать)
- Риски и пробелы test-ов: вид суммы при `us` проверяет `kanban-page.test.tsx` («€10,455»). Окно слияния контактов отдельным тестом с `us` не проверено.

## 3. Значения полей в списке и на канбане получают `Format`

Code: `apps/web/src/routes/deals/list/custom-values.ts:109-114` · key lines: 111, 114
```ts
    case 'date':
      return formatDate(value, formatter)
    case 'time':
      // Время на часах `HH:MM` — по настройке 24h/12h; другое (не должно приходить) — как есть.
      if (typeof value !== 'string') return ''
      return /^\d{2}:\d{2}$/.test(value) ? formatter.formatTime(value) : value
```
- Что делает: `formatCustomValue` — общая функция ячейки списка и карточки канбана. В `CustomFormat` добавлено поле `formatter: Format`. Число, деньги, дата, интервал дат и время пишет модуль. Время раньше шло в ветку `default` и показывалось строкой как есть.
- Почему здесь: тикет называет `custom-values.ts`. `CustomFormat` собирают `list-view.tsx` и `kanban-page.tsx`. Поэтому в `kanban-page.tsx` (его нет в перечне тикета, но он в `routes/deals`) добавлены `useFormat()` и поле `formatter`.
- Без него: дата-поле на канбане писалось бы `04.12.26` по языку, а `12h` не менял бы время поля.
- Требование: [Done when](../issues/05-format-deals-records-lists.md#done-when), п. 2
- Риски и пробелы test-ов: значение «час» не в виде `HH:MM` показывается как есть. Сервер такое не пропускает (`packages/shared/src/fields/values.ts`, `TIME`), отдельного теста нет.

## 4. Срок закрытия в «Деталі» — тоже дата

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:735-741` · key lines: 738
```tsx
        <EditableValue
          editor={editors.expectedCloseDate}
          shown={
            deal.expectedCloseDate ? format.formatDate(deal.expectedCloseDate) : t('summary.empty')
          }
          canEdit={rights.edit}
        />
```
- Что делает: поле «Дата закриття» в блоке «Деталі» показывало `2026-12-04` как есть. Теперь оно идёт через `formatDate`, как та же дата в сводке. Сводка, «Створено» и суммы в `deal-sidebar.tsx` тоже перешли с `Intl` на модуль.
- Почему здесь: тикет называет `deal-sidebar.tsx`. Бриф волны разрешает в этом файле только вызовы формата: `PrimaryContact` правит тикет 31.
- Без него: при `us` сводка показала бы «Dec 4, 2026», а «Деталі» рядом — «2026-12-04».
- Требование: [Done when](../issues/05-format-deals-records-lists.md#done-when), п. 2
- Риски и пробелы test-ов: тест `deal-card-page.test.tsx` ждёт «Dec 4, 2026» ровно дважды (сводка и «Деталі»). Редактор даты по-прежнему работает со строкой `YYYY-MM-DD`.

## 5. Время задачи в колонке «Наступна задача»

Code: `apps/web/src/routes/deals/list/next-task-cell.tsx:25-27` · key lines: 26, 27
```tsx
          {/* Дата — календарный день проекта, время — на часах: модуль не сдвигает их поясом. */}
          {format.formatDayMonth(startDate)}
          {startTime ? `, ${format.formatTime(startTime)}` : ''}
```
- Что делает: дата задачи — `formatDayMonth` («1 груд.» / «Dec 1»), время — `formatTime` («09:30» / «9:30 AM»). Раньше дату писал `Intl` по полудню UTC, а время шло строкой. Так же переведено время задачи в «Фокусі» (`focus.tsx`).
- Почему здесь: тикет называет `next-task-cell.tsx`. Модуль сам читает `YYYY-MM-DD` как календарный день и `HH:MM` как время на часах, без сдвига пояса (тикет 04, «Результат»).
- Без него: `12h` не менял бы время задачи в списке.
- Требование: [Что сделать](../issues/05-format-deals-records-lists.md#что-сделать)
- Риски и пробелы test-ов: «Фокус» с `12h` отдельным тестом не проверен: при `24h` запись та же, что раньше.

## 6. Сумма в окне слияния сделок

Code: `apps/web/src/routes/deals/$dealId/merge/merge-deal-dialog.tsx:27-34` · key lines: 31, 32, 33
```tsx
    if (field === 'amount') {
      const { amount, currency } = (value ?? {}) as { amount?: number; currency?: string }
      const sum = Number(amount ?? 0)
      // Без валюты — одно число: Intl не пишет деньги без кода валюты (было «N» без кода).
      const shown = currency
        ? format.formatMoney(sum, currency)
        : format.formatNumber(sum, { maximumFractionDigits: 2 })
      return `${t('fields.amount')}: ${shown}`
```
- Что делает: «Заповниться: Сума: 300 EUR» стало «Сума: 300 €» по настройке. Без валюты пишется одно число: `Intl.NumberFormat` с `style: 'currency'` без кода валюты бросает ошибку.
- Почему здесь: тикет называет `merge/merge-deal-dialog.tsx`; список соответствия тикета 04 ставит сюда `formatMoney`.
- Без него: окно писало бы сумму по языку, без учёта `us`.
- Требование: [Что сделать](../issues/05-format-deals-records-lists.md#что-сделать)
- Риски и пробелы test-ов: ветка без валюты тестом не покрыта. Может ли сервер прислать сумму без валюты — не записано.

## 7. Что сознательно не меняли

- `apps/web/src/format/**`: новых функций не понадобилось, список соответствия тикета 04 покрыл все вызовы.
- `router.tsx` (тикет 06 в этой волне): тесты передают `preferences` в `createAppRouter` как `...(preferences ? { preferences } : {})`, тип опции не трогали.
- `components/next-task/next-task-badge.tsx`, экраны задач и настроек — их вызовы переводят тикеты 39 и 40.

## 8. Как проверено

- `pnpm vitest run --maxWorkers=2` по 23 тестовым файлам `components/{custom-fields,timeline}` и `routes/{deals,contacts,organizations}` — exit 0, 372 теста. Отдельно `record-fields.test.tsx` и `duplicates-page.test.tsx` — exit 0.
- `grep` по папкам тикета на `Intl.DateTimeFormat`, `Intl.NumberFormat`, `toLocale*String` — совпадений нет (exit 1).
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты: время поля в `custom-values.ts`, дата в «Деталі» `deal-sidebar.tsx`, ветка валюты в `merge-deal-dialog.tsx`, время в `next-task-cell.tsx` — каждый роняет хотя бы один тест.
- Скриншоты Playwright на собранном клиенте: канбан, список сделок и карточка сделки × `dmy`/`24h` и `us`/`12h` × светлая и тёмная тема.

## Проверить себя

1. Почему значение поля «час» нельзя было оставить в ветке `default`, раз оно и так строка `HH:MM`?
   - Ответ: строка как есть не зависит от настройки. При `12h` поле показывало бы «15:13», а не «3:13 PM».
   - Строки: `apps/web/src/routes/deals/list/custom-values.ts:109-114`
2. Почему в окне слияния сделок сумма без валюты пишется через `formatNumber`, а не через `formatMoney`?
   - Ответ: `formatMoney` строит `Intl.NumberFormat` со `style: 'currency'`, а без кода валюты он бросает ошибку, и окно упало бы.
   - Строки: `apps/web/src/routes/deals/$dealId/merge/merge-deal-dialog.tsx:27-34`
3. Почему дата задачи в списке больше не строится от полудня UTC?
   - Ответ: модуль сам читает строку `YYYY-MM-DD` как календарный день без сдвига пояса, так что обход с полуднем не нужен.
   - Строки: `apps/web/src/routes/deals/list/next-task-cell.tsx:25-27`

## 9. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/web/src/components/timeline/focus.tsx:218 — «Фокус» при us пишет «Nov 28, 2026 6:00 PM» без запятой, лента — «Dec 4, 2026, 8:44 AM»; звать formatDateTime.
> Noted: [low] снимки исполнителя с нулевыми суммами — формат денег на них не виден, проверен тестами и снимками проверяющего с суммой 10 455,50; [low] вне диффа: deal-changes.tsx показывает изменение товаров как «[object Object]», сумма в ленте «10 455,5» — было до тикета.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 149394
>
> could not verify: «Фокус» при 12h и окно слияния контактов при us — тестов нет, окно слияния контактов не открывалось.

Code: `apps/web/src/components/timeline/focus.tsx:218-218` · key lines: 218

```tsx
            {date} {task.startTime === null ? t('focus.allDay') : format.formatTime(task.startTime)}
```
