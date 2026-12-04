# Приёмка эпика «API для интеграций»: сценарий ключом API автотестом и руками владельца

Type: task
Status: open
Blocked by: 01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 12
Source: .scratch/crm-integrations-api/spec.md («Приёмка владельцем», «Готово, когда»); образец — apps/api/src/acceptance/crm-api.acceptance.test.ts; поиск по id Pipedrive и сортировка по `updatedAt`/`wonAt` сюда не входят — их проверяют `crm-pipedrive-sync` и `crm-filters/24` (возражение 2 критика, docs/product/critic/crm-integrations-api-2026-12-04.md)

## Что сделать

1. Автотест `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` на embedded PostgreSQL проходит пункты 1–10 раздела «Приёмка владельцем» spec.md ключом API с ролью «все» (образец харнесса и ключа — `apps/api/src/acceptance/crm-api.acceptance.test.ts`, `apps/api/src/testing/api-key.ts`). Метку администратор заводит сессией (`POST /v1/deal-labels`).
2. Владелец проходит сценарий руками на `pnpm seed` (`curl` или n8n); ответ владельца — в «Результат».

## Where in code

- `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` — новое

## Done when

- [ ] Автотест приёмки проходит: `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts`.
- [ ] Автотест проверяет изоляцию: ключ второго проекта на каждом новом маршруте не видит записей первого (пункт 9).
- [ ] Автотест проверяет, что `GET /v1/openapi.json` описывает все новые маршруты эпика (пункт 10).
- [ ] Владелец прошёл сценарий руками; его ответ записан в «Результат».
- [ ] `pnpm verify` зелёный (CI).

## Результат
