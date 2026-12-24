# Справочники 1:1: маршрут воронок, воронки и этапы, причины проигрыша, типы задач, каталог товаров

Type: task
Status: done 2026-12-13T13:42Z
PR: #322
Blocked by: 01, 02
Source: решения владельца 2026-12-04 (переход без переобучения, всё как в Pipedrive; ADR 0008); .scratch/crm-mvp/issues/11-import-readiness.md («Воронки, этапы, причины»); .scratch/crm-pipedrive-sync/spec.md («Запись»; решение владельца 2026-12-04 по вопросу В1 — все воронки, пустые архивными, «Курс» и «Авторіа» — в ALPI)

## Что сделать

Решение владельца 2026-12-04 по вопросу В1 (`spec.md`): все воронки переносятся, пустые — архивными; «Курс» — отдельной воронкой ALPI, «Авторіа» — в ALPI. Маршрут — данные, а не код: воронка без маршрута по-прежнему — проблема `NO_ROUTE`.

1. `apps/api/src/pipedrive-sync/routes.ts` — чтение и запись `pipedrive_route`; подкоманда для CLI (подключает тикет 15) `route set <id воронки Pipedrive> <код проекта> [<код воронки>]` и `route list`.
2. `apps/api/src/pipedrive-sync/dictionaries.ts`:
   - воронки и этапы (`/api/v2/pipelines`, `/api/v2/stages`) — в проект маршрута: те же названия и порядок; срок неактивности этапа («гниение» Pipedrive) — в `stage.rotting_days` (столбец есть: `packages/db/migrations/0039_saved_filter_model.ts:169`, тикет `crm-filters/14`); удалённая в Pipedrive воронка или этап — архив/корзина CRM, если в них нет сделок, иначе проблема;
   - причины проигрыша: уникальные тексты `lost_reason` сделок воронок проекта (из архива или выборки) → группа и причина по префиксам («АІ 1…6», «Франч | группа | причина» — `crm-mvp/11`); причина «Без причини» в группе «Pipedrive» (`spec.md`, «Подтверждено владельцем 2026-12-04»; отменено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/35); ссылка `lost_reason` — по тексту причины;
   - типы задач (`/v1/activityTypes`, с отключёнными — архивными) — в каждый проект маршрута;
   - каталог товаров (`/api/v2/products`) — в каждый проект маршрута, где у сделок есть товары (по умолчанию — во все).
3. Повтор — обновление по ссылке; переименование в Pipedrive — переименование в CRM.

## Where in code

- `apps/api/src/pipedrive-sync/dictionaries.ts`, `apps/api/src/pipedrive-sync/routes.ts` (новое) и тесты
- читает: `links.ts`, `context.ts` (тикет 02), клиент (тикет 01)

## Done when

- [ ] Тест (поддельный Pipedrive): две воронки с маршрутами в ALPI и «Франч» — у каждого проекта своя воронка с этапами в порядке Pipedrive и сроком неактивности этапа.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/dictionaries.test.ts apps/api/src/pipedrive-sync/routes.test.ts` exit 0 · mac - · 12a4ea5b06e6bb90e6317d68943aeab0401a80c9
- [ ] Тест: причины «АІ 3 Дорого» и «Франч | Ціна | Дорого» разложены на группу и причину; «Без причини» есть в каждом проекте (отменено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/35).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/dictionaries.test.ts apps/api/src/pipedrive-sync/routes.test.ts` exit 0 · mac - · 12a4ea5b06e6bb90e6317d68943aeab0401a80c9
- [ ] Тест: типы задач с отключёнными — отключённые в архиве.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/dictionaries.test.ts apps/api/src/pipedrive-sync/routes.test.ts` exit 0 · mac - · 12a4ea5b06e6bb90e6317d68943aeab0401a80c9
- [ ] Тест: повтор — без дублей; переименование этапа в Pipedrive — переименован в CRM, сделки этапа на месте.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/dictionaries.test.ts apps/api/src/pipedrive-sync/routes.test.ts` exit 0 · mac - · 12a4ea5b06e6bb90e6317d68943aeab0401a80c9
- [ ] Тест: воронка без маршрута в CRM не создаётся, проблема `NO_ROUTE` не поднимается до появления её сделок.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/dictionaries.test.ts apps/api/src/pipedrive-sync/routes.test.ts` exit 0 · mac - · 12a4ea5b06e6bb90e6317d68943aeab0401a80c9
- [ ] Тест: исходящих событий CRM нет (`webhook_event` пуст).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/dictionaries.test.ts apps/api/src/pipedrive-sync/routes.test.ts` exit 0 · mac - · 12a4ea5b06e6bb90e6317d68943aeab0401a80c9
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49044467750 · ci - · 6fedd7fce8791e9cbf9f45284cdfde2f26f95351

## Результат
