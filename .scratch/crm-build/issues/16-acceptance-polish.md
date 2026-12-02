# Полировка после ручной приёмки crm-intake, crm-api и crm-history

Type: task
Status: done 2026-12-02T14:21Z
PR: #80
Branch: crm-build/16
Blocked by: None — can start immediately
Source: замечания владельца при ручной приёмке 2026-12-02 (crm-intake/11, crm-api/08, crm-history/10, пункт 5); приёмку прошёл управляющий по поручению владельца, владелец подтвердил её в сессии 2026-12-02; решение владельца 2026-12-02 — полировку взять в работу

## Что сделать

Четыре мелких замечания владельца. Приёмку они не блокируют, поведение данных не меняется.

1. «Журнал змін» в карточке контакта показывает технические имена полей (`mergedContactId`, `phones`). Нужны подписи на языке интерфейса (uk/ru), как у остальных полей.
2. Отчёт отката называет записи короткими id («Угода 31f0a000»), а не названиями. Нужно название записи (сделки — название, контакта — имя), короткий id — только если названия нет (запись удалена).
3. Описание API: `amount` в `PATCH /v1/deals` принимается только числом, строка `"1500.00"` даёт `400`. Указать это в описании поля OpenAPI.
4. Описание API: `POST /v1/notes` ключом API отвечает `API_KEY_NOT_ALLOWED`; заметки ключом создаются через `POST /v1/deals/:id/notes`. Указать это в описании обоих маршрутов OpenAPI.

## Where in code

- `apps/web/src/components/timeline/timeline.tsx`, `apps/web/src/locales/uk/timeline.json`, `apps/web/src/locales/ru/timeline.json` — подписи полей журнала (пункт 1)
- `apps/web/src/routes/settings/history/undo-dialog.tsx`, `apps/web/src/locales/uk/history.json`, `apps/web/src/locales/ru/history.json`; отчёт отката в API — `apps/api/src/history/**` (пункт 2)
- `packages/shared/src/history/index.ts`, `apps/web/src/routes/settings/history/history-api.tsx`, `apps/web/src/routes/settings/history/fake-history-api.ts` — пункт 2: тип строки отчёта с названием
- `e2e/crm-history-acceptance.spec.ts` — пункт 2: только ожидания строк отчёта (название вместо начала id)
- `apps/api/src/openapi/**`, `apps/api/src/deals/**`, `apps/api/src/notes/**` — описания маршрутов (пункты 3–4)
- тесты рядом с изменёнными файлами

## Done when

- [ ] «Журнал змін» контакта не показывает технических имён полей; тест компонента это проверяет.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/timeline.test.tsx` exit 0 · mac - · 30a590ab3e72046dea1280b0bdc9467b188e9e8f
  - evidence: review pass · PR #80 · - - · 350ed0570155a2c20531e2c9ca05d35ba6541f19
- [ ] Отчёт отката показывает названия записей; тест проверяет название и запасной короткий id для удалённой записи.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/routes.test.ts apps/web/src/routes/settings/history/history-page.test.tsx` exit 0; `pnpm e2e e2e/crm-history-acceptance.spec.ts` exit 0 · mac - · 30a590ab3e72046dea1280b0bdc9467b188e9e8f
  - evidence: review pass · PR #80 · - - · 350ed0570155a2c20531e2c9ca05d35ba6541f19
- [ ] Описание OpenAPI говорит, что `amount` — число, и где создавать заметки ключом API.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/api-key.test.ts -t "описание OpenAPI"` exit 0 · mac - · 30a590ab3e72046dea1280b0bdc9467b188e9e8f
  - evidence: review pass · PR #80 · - - · 350ed0570155a2c20531e2c9ca05d35ba6541f19
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 30a590ab3e72046dea1280b0bdc9467b188e9e8f
  - evidence: review pass · PR #80 · - - · 350ed0570155a2c20531e2c9ca05d35ba6541f19

## Результат
