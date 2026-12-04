# Формат дат и денег через модуль: сделки, карточки записей и списки

Type: task
Status: open
Blocked by: 04
Source: решение владельца 2026-12-04 (пункт 3); отзыв критика 2026-12-04, возражение 3 (тикет разбит по областям: 05, 39, 40); .scratch/crm-pipedrive-look/spec.md («Личные настройки: формат дат и денег»); docs/research/pipedrive-parity.md (строка 0.3)

## Что сделать

Перевести на функции модуля тикета 04 все `Intl.DateTimeFormat`, `Intl.NumberFormat` и `toLocale*String` области сделок, карточек записей и списков: `components/deal-card/deal-card.tsx` (`formatMoney` уходит в модуль, импорты обновить), `components/deal-products/deal-products.tsx`, `components/custom-fields/field-editor.tsx`, `components/timeline/timeline.tsx`, `focus.tsx`, `routes/deals/$dealId/deal-sidebar.tsx`, `deal-changes.tsx`, `merge/merge-deal-dialog.tsx`, `registrations/registrations.tsx`, `routes/deals/list/list-view.tsx`, `deals-list-page.tsx`, `custom-values.ts`, `next-task-cell.tsx`, `uah-total.tsx`, `routes/contacts/contacts-list-page.tsx`, `routes/organizations/organizations-list-page.tsx` (точный список — `grep` по этим папкам на момент работы).

Нужной функции в модуле нет — не писать формат на месте, а вернуть тикет 04 на доработку (или добавить функцию в `format/` отдельным коммитом с тестом и отметить это в «Результате»).

Ожидания тестов экранов меняются там, где прежний формат отличался от `dmy`/`24h` модуля, — правка ожиданий входит в тикет, каждая такая правка названа в «Результате». Переводы не трогать: в этой волне тикет 08 правит `locales/ru`.

## Where in code

- файлы, перечисленные выше, и их тесты
- `apps/web/src/format/**` — только добавление недостающей функции с тестом

## Done when

- [ ] `grep` по перечисленным папкам не находит `Intl.DateTimeFormat`, `Intl.NumberFormat` и `toLocale*String`.
- [ ] Тесты канбана, списков, карточек сделки, контакта и организации проходят; с настройкой `us` и `12h` канбан и карточка сделки показывают `Dec 4, 2026`, `3:13 PM`, `€10,455`.
- [ ] Скриншоты канбана, списка сделок и карточки сделки с `dmy`/`24h` и `us`/`12h`, светлая и тёмная тема, приложены к отчёту.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
