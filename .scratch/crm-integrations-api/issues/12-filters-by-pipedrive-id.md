# Найти сохранённый фильтр по id Pipedrive: pipedrive_id в /v1/filters

Type: task
Status: claimed 2026-12-21T21:00Z
Branch: crm-integrations-api/12
Blocked by: —
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — поиск по id Pipedrive); решение агента по возражению 2 критика, подтверждено владельцем 2026-12-04: поиск записей по id Pipedrive — в `crm-pipedrive-sync`, здесь — только фильтр (spec.md, «Решения владельца», пункт 3); .scratch/crm-integrations-api/spec.md («API по пробелам», 12); docs/research/integrations/catalogue.md (3.2 — `GET /deals?filter_id=`, фильтры 735, 101073, 420, 253; 5.2 пункт 0); после `crm-filters/09` (перенос фильтров заполняет `saved_filter.source_pipedrive_id`) — номер другого эпика в Blocked by не читается; после эпиков `crm-pipedrive-look` и `crm-pipedrive-sync` (новый порядок эпиков, решение владельца 2026-12-04: `crm-filters` → `crm-pipedrive-look` → `crm-pipedrive-sync` → этот эпик)

## Что сделать

1. `GET /v1/filters` (`apps/api/src/saved-filters/routes.ts`, `openapi.ts`, `store.ts`): параметр `pipedrive_id=<целое>` — видимые смотрящему фильтры с этим `source_pipedrive_id` (`packages/db/src/schema.ts:709`). Вместе с `type` и `q` — через «І». Не целое или не больше нуля — `400 INVALID_INPUT` с `path`.
2. Нового поля в ответе нет: id уже отдаётся как `sourcePipedriveId` (`apps/api/src/saved-filters/openapi.ts:111`, заполняется в `service.ts:386`). Второе имя тому же значению не заводить (возражение 3 критика, docs/product/critic/crm-integrations-api-2026-12-04.md).
3. Видимость прежняя (`crm-filters/04`): ключ видит фильтры `project` и свои; чужой личный фильтр с этим id не находится.

## Where in code

- `apps/api/src/saved-filters/**`

## Done when

- [ ] Тест на embedded PostgreSQL: перенесённый фильтр с `source_pipedrive_id = 735` находится по `pipedrive_id=735` сессией и ключом; в ответе существующее `sourcePipedriveId: 735`; нового поля `pipedriveId` в ответе нет.
- [ ] Тест видимости: личный фильтр другого пользователя с этим id не находится (пустой список).
- [ ] Тест изоляции: фильтр проекта A с id 735 ключом проекта B не находится; у B свой фильтр с тем же id находится.
- [ ] `pipedrive_id=abc` — `400`.
- [ ] `GET /v1/openapi.json` описывает параметр `pipedrive_id`.
- [ ] `pnpm verify` зелёный (CI).

Проверка: линза безопасности (`security`) — видимость фильтров.

## Результат
