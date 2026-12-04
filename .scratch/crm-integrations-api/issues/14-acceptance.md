# Приёмка эпика «API для интеграций»: сценарий ключом API автотестом и руками владельца

Type: task
Status: open
Blocked by: 01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13
Source: .scratch/crm-integrations-api/spec.md («Приёмка владельцем», «Готово, когда»); образец — apps/api/src/acceptance/crm-api.acceptance.test.ts; после `crm-filters/24` (сортировка по `updatedAt` и `wonAt`) и тикета `crm-pipedrive-sync` с id Pipedrive — номера другого эпика в Blocked by не читаются

## Что сделать

1. Автотест `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` на embedded PostgreSQL проходит пункты 1–12 раздела «Приёмка владельцем» spec.md ключом API с ролью «все» (образец харнесса и ключа — `apps/api/src/acceptance/crm-api.acceptance.test.ts`, `apps/api/src/testing/api-key.ts`). Пункты интерфейса (метка на карточке, блок «Закріплені») автотест проверяет запросом API; руками их проходит владелец.
2. Пункт 10 (сортировка `updatedAt:desc`, `wonAt:desc`): если `crm-filters/24` их не дал, тест падает, а в «Результат» — запись для оркестратора (пробел, а не исправление в этом тикете).
3. Пункт 9 (поиск по id Pipedrive): записи с id Pipedrive создаются тем способом, который завёл `crm-pipedrive-sync` (функцией или вставкой его таблицы в тесте).
4. Владелец проходит сценарий руками на `pnpm seed` (`curl` или n8n); ответ владельца — в «Результат».

## Where in code

- `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` — новое

## Done when

- [ ] Автотест приёмки проходит: `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts`.
- [ ] Автотест проверяет изоляцию: ключ второго проекта на каждом новом маршруте не видит записей первого (пункт 11).
- [ ] Автотест проверяет, что `GET /v1/openapi.json` описывает все новые маршруты эпика (пункт 12).
- [ ] Владелец прошёл сценарий руками; его ответ записан в «Результат».
- [ ] `pnpm verify` зелёный (CI).

## Результат
