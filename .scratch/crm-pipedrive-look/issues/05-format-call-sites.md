# Все даты, время и суммы интерфейса — через модуль формата

Type: task
Status: open
Blocked by: 04
Source: решение владельца 2026-12-04 (пункт 3); .scratch/crm-pipedrive-look/spec.md («Личные настройки: формат дат и денег»); docs/research/pipedrive-parity.md (строка 0.3)

## Что сделать

Механическая замена: каждый `Intl.DateTimeFormat`, `Intl.NumberFormat`, `toLocaleDateString`, `toLocaleTimeString`, `toLocaleString` в `apps/web/src` вне `apps/web/src/format/` — на функции модуля тикета 04. Сейчас это около 45 вызовов в 30 файлах (`grep -rn "Intl\.\(DateTimeFormat\|NumberFormat\)\|toLocale" apps/web/src`), в том числе `components/deal-card/deal-card.tsx` (`formatMoney` уходит в модуль), `routes/deals/list/uah-total.tsx`, `custom-values.ts`, `list-view.tsx`, `deal-sidebar.tsx`, `deal-changes.tsx`, `components/timeline/**`, `components/task-form/task-form.tsx`, `routes/tasks/**`, `routes/settings/**`, `layout/notifications-bell.tsx`.

Новый тест запрещает прямые `Intl.DateTimeFormat`, `Intl.NumberFormat` и `toLocale*String` в `apps/web/src` вне `format/` (поиск по исходникам, как другие тесты-правила проекта). Поведение экранов при настройках по умолчанию не меняется: существующие тесты экранов проходят без правки ожиданий, кроме мест, где формат был не `dmy`.

Переводы не трогать: в этой волне тикет 08 правит `locales/ru`.

## Where in code

- файлы `apps/web/src/**` с `Intl.*` и `toLocale*String` (список — выше; кроме `apps/web/src/format/**` и `apps/web/src/locales/**`)
- тест-правило рядом с `apps/web/src/format/`

## Done when

- [ ] Тест-правило: вне `apps/web/src/format/` прямых `Intl.*` и `toLocale*String` нет; намеренно добавленный вызов роняет тест (проверено и откачено).
- [ ] Тесты экранов канбана, списка, карточки сделки, задач, календаря проходят; тест канбана и карточки сделки с настройкой `us` и `12h` показывает `Dec 4, 2026`, `3:13 PM`, `€10,455`.
- [ ] Скриншоты канбана, списка сделок и карточки сделки с `dmy`/`24h` и `us`/`12h`, светлая и тёмная тема, приложены к отчёту.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
