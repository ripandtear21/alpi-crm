# Формат дат через модуль: настройки и остальное, тест-запрет прямых Intl вне модуля

Type: task
Status: open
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
- [ ] Тесты настроек, корзины, журнала, дублей и колокольчика проходят.
- [ ] Скриншот журнала и корзины с `us`/`12h`, светлая и тёмная тема, приложен к отчёту.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
