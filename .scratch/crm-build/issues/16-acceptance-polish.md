# Полировка после ручной приёмки crm-intake, crm-api и crm-history

Type: task
Status: blocked 2026-12-02T11:50Z
Blocked reason: бэклог: запуск — по решению владельца (заведён без запуска)
Waits: owner
Blocked by: None — can start immediately
Source: замечания владельца при ручной приёмке 2026-12-02 (crm-intake/11, crm-api/08, crm-history/10, пункт 5); приёмку прошёл управляющий по поручению владельца, владелец подтвердил её в сессии 2026-12-02

## Что сделать

Четыре мелких замечания владельца. Приёмку они не блокируют, поведение данных не меняется.

1. «Журнал змін» в карточке контакта показывает технические имена полей (`mergedContactId`, `phones`). Нужны подписи на языке интерфейса (uk/ru), как у остальных полей.
2. Отчёт отката называет записи короткими id («Угода 31f0a000»), а не названиями. Нужно название записи (сделки — название, контакта — имя), короткий id — только если названия нет (запись удалена).
3. Описание API: `amount` в `PATCH /v1/deals` принимается только числом, строка `"1500.00"` даёт `400`. Указать это в описании поля OpenAPI.
4. Описание API: `POST /v1/notes` ключом API отвечает `API_KEY_NOT_ALLOWED`; заметки ключом создаются через `POST /v1/deals/:id/notes`. Указать это в описании обоих маршрутов OpenAPI.

## Where in code

- `apps/web/src/components/timeline/timeline.tsx`, `apps/web/src/locales/uk/timeline.json`, `apps/web/src/locales/ru/timeline.json` — подписи полей журнала (пункт 1)
- `apps/web/src/routes/settings/history/undo-dialog.tsx`, `apps/web/src/locales/uk/history.json`, `apps/web/src/locales/ru/history.json`; отчёт отката в API — `apps/api/src/history/**` (пункт 2)
- `apps/api/src/openapi/**`, `apps/api/src/deals/**`, `apps/api/src/notes/**` — описания маршрутов (пункты 3–4)
- тесты рядом с изменёнными файлами

## Done when

- [ ] «Журнал змін» контакта не показывает технических имён полей; тест компонента это проверяет.
- [ ] Отчёт отката показывает названия записей; тест проверяет название и запасной короткий id для удалённой записи.
- [ ] Описание OpenAPI говорит, что `amount` — число, и где создавать заметки ключом API.
- [ ] `pnpm verify` зелёный.

## Результат
