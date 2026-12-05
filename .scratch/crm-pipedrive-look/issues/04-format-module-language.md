# Модуль формата дат и денег и язык из личных настроек

Type: task
Status: done 2026-12-05T22:04Z
PR: #213
Branch: crm-pipedrive-look/04
Blocked by: 03
Source: решение владельца 2026-12-04 (пункт 3); .scratch/crm-pipedrive-look/spec.md («Личные настройки: формат дат и денег»); docs/research/pipedrive-parity.md (строки 0.1, 0.3); docs/research/pipedrive-screens.md (§0)

## Что сделать

1. `apps/web/src/format/` (новое): `formatDate`, `formatDateTime`, `formatTime`, `formatMoney(amount, currency)`, `formatNumber`, `formatRelativeDays` по настройкам `dateFormat` и `timeFormat`. Календарные форматы (отзыв критика, возражение 3) — чтобы тикеты 05, 39 и 40 не расширяли модуль на ходу: `formatWeekday(date, 'short' | 'long')` («чт» / «четвер», `us` — «Thu» / «Thursday»), `formatMonth(date, 'long' | 'short')` (месяц словом, в именительном падеже для заголовка), `formatMonthYear` («грудень 2026» / «December 2026»), `formatDayMonth` («4 груд.» / «Dec 4»), `formatDateLong` («четвер, 4 грудня 2026» / «Thursday, December 4, 2026»; с временем — `formatDateTimeLong`), `formatDateRange` («29 лист. – 5 груд. 2026» / «Nov 29 – Dec 5, 2026»). Перед работой исполнитель проходит все вызовы `Intl.*` и `toLocale*String` в `apps/web/src` (около 45) и сверяет, что каждый покрыт функцией модуля; непокрытый — добавить сюда, список соответствия «вызов → функция» — в «Результат». `dmy` — `04.12.2026`, `10 455 €`, `0,50 €`; `us` — `Dec 4, 2026`, `€10,455`, `€0.50`; `24h` — `15:13`, `12h` — `3:13 PM`. Целые суммы — без дробной части, знак валюты узкий (`€`, `₴`, `$`), как сейчас в `formatMoney` карточки. Часовой пояс — проекта, как сейчас.
2. Поставщик настроек: `GET /api/me/preferences` при входе в каркас (`AppShell` в `router.tsx`), хук `useFormat()`. Пока настройки грузятся — значения по умолчанию, без мигания.
3. Язык: `apps/web/src/i18n/index.ts` берёт язык из настроек; `localStorage` — только до ответа сервера. Переключатель языка (`layout/language-switcher.tsx`) пишет `PUT /api/me/preferences`. Перенос переключателей в профиль — тикет 06.
4. Вызовы в экранах не переводятся: это тикет 05. `formatMoney` из `deal-card.tsx` пока остаётся и вызывает новый модуль.

## Where in code

- `apps/web/src/format/**` (новое)
- `apps/web/src/i18n/index.ts`
- `apps/web/src/layout/language-switcher.tsx`
- `apps/web/src/main.tsx`, `apps/web/src/router.tsx` (только поставщик в `AppShell`)
- тесты рядом

## Done when

- [ ] Тесты модуля: каждая функция для `dmy`/`us` × `24h`/`12h` × `uk`/`ru`, суммы целые и дробные, три валюты, полночь и полдень в 12-часовом формате; календарные форматы — день недели, месяц словом, «месяц год», длинная дата и диапазон через границу месяца и года.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/format/format.test.ts` exit 0 · mac - · 320af40b6895c76d426bff521c3e34e98227f006
  - evidence: review pass · PR #213 · - - · ba531da06339477b6310a70a627ddadc37f6d42a
- [ ] Список соответствия «вызов в экране → функция модуля» в «Результате»: ни один из существующих вызовов не остаётся без функции.
  - evidence: commit pass · crm-pipedrive-look/04: модуль формата дат и денег, личные настройки в каркасе, язык с сервера · - - · 1dd8758
  - evidence: review pass · PR #213 · - - · ba531da06339477b6310a70a627ddadc37f6d42a
- [ ] Тест: язык из настроек сервера главнее `localStorage`; смена языка уходит `PUT` и переживает перезагрузку в новом браузерном контексте.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/format/format-provider.test.tsx` exit 0 · mac - · 320af40b6895c76d426bff521c3e34e98227f006
  - evidence: review pass · PR #213 · - - · ba531da06339477b6310a70a627ddadc37f6d42a
- [ ] Тест: до ответа сервера — значения по умолчанию, после ответа — настройки пользователя без перезагрузки.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/format/format-provider.test.tsx` exit 0 · mac - · 320af40b6895c76d426bff521c3e34e98227f006
  - evidence: review pass · PR #213 · - - · ba531da06339477b6310a70a627ddadc37f6d42a
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47573976799 · ci - · ba531da06339477b6310a70a627ddadc37f6d42a

## Результат

Модуль — `apps/web/src/format/format.ts` (`createFormat(settings)`), хук `useFormat()` и поставщик `FormatProvider` — `apps/web/src/format/format-provider.tsx`, клиент `GET`/`PUT /api/me/preferences` — `apps/web/src/format/preferences-api.ts`. Строка `YYYY-MM-DD` — календарный день без сдвига пояса (как `timeZone: 'UTC'` в экранах сейчас), `HH:MM` в `formatTime` — время на часах, остальное — момент в поясе браузера (как сейчас). `12h` пишет AM/PM латиницей при любом языке (ICU для `uk` дал бы «пп»). `formatRelativeDays` — на языке интерфейса и при `us`. Подписи `us` (день недели, месяц) — по-английски, как в Pipedrive «English (US)».

Смена вида сумм (решение оркестратора, раунд 1): `formatMoney` из `deal-card.tsx` (канбан, список сделок, окно слияния, итог «≈ N ₴») раньше писал по `ru-UA`/`uk-UA`, теперь — через модуль по `ru`/`uk`. В русском интерфейсе суммы от 1 000 до 9 999 получили разделитель тысяч: было `1200 €`, `9999 ₴`, стало `1 200 €`, `9 999 ₴` — как в украинском и как суммы от 10 000. Остальные суммы не изменились. Закреплено тестом `formatMoney: четырёхзначные суммы` в `apps/web/src/format/format.test.ts`.

Кэш настроек — по проекту (язык того, кто свой не выбирал, — язык проекта). Выбор пользователя в окне главнее любого ответа `GET`; ответ `PUT` переписывает в кэше всех проектов пользователя переданные поля, `GET`, разминувшийся с `PUT`, отбрасывается; снятый выбор языка (`language: null`) сбрасывает кэш других проектов.

Соответствие «вызов в экране → функция модуля» (все 46 вызовов `Intl.*` и `toLocale*String` в `apps/web/src` на базе `fa91a04`; переводят тикеты 05, 39, 40):

| Вызов | Что пишет сейчас | Функция модуля |
|---|---|---|
| `layout/notifications-bell.tsx:218` | дата и время, `short` | `formatDateTime` |
| `components/merge/undo-merge.tsx:194` | дата, `short` | `formatDate` |
| `components/deal-products/deal-products.tsx:17` | деньги | `formatMoney` |
| `components/deal-card/deal-card.tsx:18` | деньги | `formatMoney` (уже вызывает модуль) |
| `components/task-calendar/task-move.ts:55` (`formatDay`; вызовы в `month-grid.tsx:54,64`, `tasks-calendar-page.tsx:223,236,346,350,361,368`) | день недели, «вівторок, 8 грудня», «грудень 2026», «пт, 4» | `formatWeekday`, `formatDateLong`, `formatMonthYear`, `formatWeekday` + `formatDayMonth` |
| `components/custom-fields/field-editor.tsx:69` | календарный день, `medium` | `formatDate` |
| `components/custom-fields/field-editor.tsx:81` | число | `formatNumber` |
| `components/custom-fields/field-editor.tsx:84` | деньги | `formatMoney` |
| `components/next-task/next-task-badge.tsx:199` | календарный день, `medium` | `formatDate` |
| `components/task-form/task-form.tsx:483` | «4 грудня» | `formatDayMonth` |
| `components/timeline/focus.tsx:183` | календарный день, `medium` | `formatDate` |
| `components/timeline/timeline.tsx:320`, `:465` | дата и время, `short` | `formatDateTime` |
| `components/timeline/timeline.tsx:598` | размер файла, 1 знак | `formatNumber(value, { maximumFractionDigits: 1 })` |
| `routes/settings/trash-page.tsx:151` / `:152` | дата и время / дата | `formatDateTime` / `formatDate` |
| `routes/organizations/organizations-list-page.tsx:100` | дата | `formatDate` |
| `routes/settings/intake-sources/intake-sources-format.ts:9` | дата и время, `short` или с секундами | `formatDateTime(value, { seconds })` |
| `routes/settings/audit-page.tsx:101` | дата и время | `formatDateTime` |
| `routes/settings/audit-page.tsx:329` | дата и время с секундами | `formatDateTime(value, { seconds: true })` |
| `routes/settings/api-keys-page.tsx:217` | дата и время | `formatDateTime` |
| `routes/settings/history/undo-dialog.tsx:112` | дата и время | `formatDateTime` |
| `routes/settings/fields/fields-data.ts:84` | дата, `medium` | `formatDate` |
| `routes/tasks/tasks-page.tsx:505` / `:506` | календарный день / дата и время | `formatDate` / `formatDateTime` |
| `routes/settings/webhooks/webhooks-page.tsx:101` | дата и время, `short` или с секундами | `formatDateTime(value, { seconds })` |
| `routes/settings/webhooks/webhooks-page.tsx:749` | день, `long` | `formatDateLong` |
| `routes/tasks/calendar/tasks-calendar-page.tsx:230` | диапазон недели | `formatDateRange` |
| `routes/contacts/contacts-list-page.tsx:101` | дата | `formatDate` |
| `routes/deals/$dealId/deal-changes.tsx:58` / `:62` | дата и время / календарный день | `formatDateTime` / `formatDate` |
| `routes/deals/$dealId/deal-changes.tsx:79` | сумма, 2 знака | `formatNumber(value, { maximumFractionDigits: 2 })` |
| `routes/deals/$dealId/deal-sidebar.tsx:244` / `:369` | календарный день / дата, `medium` | `formatDate` |
| `routes/deals/$dealId/merge/merge-deal-dialog.tsx:27` | сумма и код валюты | `formatMoney` |
| `routes/deals/$dealId/merge/merge-deal-dialog.tsx:33` | календарный день | `formatDate` |
| `routes/deals/$dealId/registrations/registrations.tsx:69` | дата и время | `formatDateTime` |
| `routes/deals/list/custom-values.ts:83` / `:101` | дата / число | `formatDate` / `formatNumber` |
| `routes/deals/list/deals-list-page.tsx:304` | дата | `formatDate` |
| `routes/duplicates/duplicates-page.tsx:483` (`toLocaleDateString`) | дата | `formatDate` |
| `routes/deals/list/next-task-cell.tsx:26` | «4 груд.» и время задачи строкой | `formatDayMonth` + `formatTime('HH:MM')` |
| `routes/deals/list/list-view.tsx:312` | число | `formatNumber` |
| `ui/table.tsx:29`, `components/filter-menu/filter-menu.tsx:64`, `routes/tasks/tasks-page.tsx:462` (`Intl.Collator`) | сортировка по алфавиту, не запись | `createCollator(options)` |

«Через N днів» (`formatRelativeDays`) сейчас в экранах не пишет ни один вызов `Intl`: функция — для тикетов 05 и 39.
