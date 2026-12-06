# Формат дат через модуль: настройки и остальное, тест-запрет прямых Intl вне модуля

Type: task
Status: done 2026-12-06T05:37Z
PR: #231
Branch: crm-pipedrive-look/40
Blocked by: 05, 39
Source: решение владельца 2026-12-04 (пункт 3); отзыв критика 2026-12-04, возражение 3 (тест-запрет — в последнем из тикетов 05, 39, 40); .scratch/crm-pipedrive-look/spec.md («Личные настройки: формат дат и денег»); docs/research/pipedrive-parity.md (строка 0.3)

## Что сделать

1. Перевести на модуль тикета 04 оставшиеся вызовы: `routes/settings/webhooks/webhooks-page.tsx`, `trash-page.tsx`, `audit-page.tsx`, `intake-sources/intake-sources-format.ts`, `history/undo-dialog.tsx`, `fields/fields-data.ts`, `api-keys-page.tsx`, `routes/duplicates/duplicates-page.tsx`, `layout/notifications-bell.tsx`, `components/merge/undo-merge.tsx` и всё, что `grep` найдёт в `apps/web/src` вне `format/` на момент работы. Ожидания тестов меняются там, где прежний формат отличался, — каждая правка названа в «Результате».
2. Тест-запрет рядом с `apps/web/src/format/`: прямые `Intl.DateTimeFormat`, `Intl.NumberFormat`, `toLocaleDateString`, `toLocaleTimeString`, `toLocaleString` в `apps/web/src` вне `format/` роняют тест с именем файла и строкой (поиск по исходникам, как другие тесты-правила проекта; тесты `*.test.*` не исключать — пусть тоже идут через модуль или фиксированные строки).

## Where in code

- файлы, перечисленные выше, и их тесты
- тест-правило рядом с `apps/web/src/format/`

## Done when

- [ ] Тест-правило проходит; намеренно добавленный вызов `Intl.DateTimeFormat` в экран роняет его (проверено и откачено, вывод в отчёте).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/format/no-direct-intl.test.ts` exit 0 (2 tests); с вставленным new Intl.DateTimeFormat в trash-page.tsx — exit 1 «apps/web/src/routes/settings/trash-page.tsx:142: const probe = new Intl.DateTimeFormat(…)», вставка откачена · mac - · 45ef451
  - evidence: review pass · PR #231 · - - · 8af1c81d39059b3bd604c953ed6eb87f10a29f55
- [ ] Тесты настроек, корзины, журнала, дублей и колокольчика проходят.
  - evidence: test-run pass · `pnpm vitest run` audit-page.test.tsx, lists.test.tsx (корзина), notifications-bell.test.tsx, duplicates-page.test.tsx, history-page.test.tsx, api-keys-page.test.tsx, fields-page.test.tsx, intake-sources-page.test.tsx, webhooks-page.test.tsx exit 0; us/12h: «Nov 26, 2026, 3:13:07 PM», «Nov 20, 2026, 3:13 PM», «Dec 3, 2026, 3:13 PM» · mac - · 45ef451
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/webhooks/webhooks-page.test.tsx` exit 0 (22 tests, день подтверждения «наздогнати» — «ДД.ММ.РРРР») · mac - · 8c66eb8
  - evidence: review pass · PR #231 · - - · 8af1c81d39059b3bd604c953ed6eb87f10a29f55
- [ ] Скриншот журнала и корзины с `us`/`12h`, светлая и тёмная тема, приложен к отчёту.
  - evidence: screenshot pass · Playwright page.screenshot на собранном клиенте ветки (vite build + vite preview, API подменён), 1440x900: `../evidence/40-audit-us-12h-light.png` `../evidence/40-audit-us-12h-dark.png` `../evidence/40-trash-us-12h-light.png` `../evidence/40-trash-us-12h-dark.png` · mac dev · 45ef451 · scrub: 2026-12-06
  - evidence: review pass · PR #231 · - - · 8af1c81d39059b3bd604c953ed6eb87f10a29f55
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47612779400 · ci - · 8af1c81d39059b3bd604c953ed6eb87f10a29f55

## Результат

Даты и время в `apps/web/src` вне `format/` пишет только модуль формата (`useFormat()`; в тестах — `createFormat` или фиксированные строки). Тест-правило `apps/web/src/format/no-direct-intl.test.ts` обходит `apps/web/src` (тесты тоже) и роняет прямые `Intl.DateTimeFormat`, `Intl.NumberFormat`, `toLocaleDateString`, `toLocaleTimeString`, `toLocaleString` вне `format/` списком «путь:строка: текст». `grep` на базе 5adb318 нашёл ровно файлы тикета: новых мест тикет 41 не добавил. `apps/web/src/format/**` не правился, переводы не тронуты.

Где прежний вид отличался от модуля (язык `uk`, `dmy`/`24h`; с `us`/`12h` — вид модуля, например «Nov 20, 2026, 3:13 PM»):

- Колокольчик, время уведомления: «20.11.26, 15:13» → `formatDateTime` «20.11.2026 15:13».
- Список слияний на карточке контакта и сделки (`components/merge/undo-merge.tsx`): «20.11.26» → `formatDate` «20.11.2026».
- Корзина: «Видалено» «20.11.26, 15:13» → «20.11.2026 15:13»; «Остаточне видалення» «20.12.26» → «20.12.2026».
- Ключи API (создан, действует до, последнее использование, отозван): «20.11.26, 15:13» → «20.11.2026 15:13».
- Журнал действий: время записи «20.11.26, 15:13:07» → `formatDateTime(…, { seconds: true })` «20.11.2026 15:13:07»; дата «з …» в «Що змінилося» «20.11.26, 15:13» → «20.11.2026 15:13».
- «Джерела»: даты списка и окна «провести заново» «20.11.26, 15:13» → «20.11.2026 15:13»; журнал входящих — с секундами, «20.11.2026 15:13:07».
- Окно отката и страница истории (`useFormatWhen` в `history/undo-dialog.tsx`; им же — период отката ключа API): «20.11.26, 15:13» → «20.11.2026 15:13».
- Поля, архив: «20 лист. 2026 р.» → `formatDate` «20.11.2026».
- Вебхуки: даты карточки «20.11.26, 15:13» → «20.11.2026 15:13»; журнал доставок — с секундами; дата в подтверждении «наздогнати події з дати» «20 листопада 2026 р.» → `formatDate` «20.11.2026» (день из поля — календарный, без сдвига поясом).
- Окно слияния дублей, «створено …»: `toLocaleDateString` «20.11.2026» → `formatDate`, с `dmy` вид тот же.

Изменённые ожидания тестов: одно — `history-page.test.tsx`, «(Олена, …)» в окне отката считался через `Intl.DateTimeFormat('uk', short/short)` («20.11.26, 17:30»), теперь через `createFormat` с `dmy`/`24h` («20.11.2026 17:30»). Остальные тесты экранов дат не проверяли. Новые тесты `dmy`/`24h` и `us`/`12h`: `audit-page.test.tsx` (время с секундами и «з …»), `lists.test.tsx` (корзина), `notifications-bell.test.tsx`; секунды журнала входящих и доставок — `intake-sources-page.test.tsx`, `webhooks-page.test.tsx`; день в подтверждении «наздогнати» («ДД.ММ.РРРР») — `webhooks-page.test.tsx`.
