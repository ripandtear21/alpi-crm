# Найти сохранённый фильтр по id Pipedrive: pipedrive_id в /v1/filters

Type: task
Status: done 2026-12-21T22:58Z
PR: #370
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters` exit 0 · mac - · 44a9347a56c5f5f99fdd7ba5bee0df41c887aa8e
  - evidence: review pass · PR #370 · - - · 5a15d9f8183cd1346382d77e6fc19ebe41a2aa38
- [ ] Тест видимости: личный фильтр другого пользователя с этим id не находится (пустой список).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters` exit 0 · mac - · 44a9347a56c5f5f99fdd7ba5bee0df41c887aa8e
  - evidence: review pass · PR #370 · - - · 5a15d9f8183cd1346382d77e6fc19ebe41a2aa38
- [ ] Тест изоляции: фильтр проекта A с id 735 ключом проекта B не находится; у B свой фильтр с тем же id находится.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters` exit 0 · mac - · 44a9347a56c5f5f99fdd7ba5bee0df41c887aa8e
  - evidence: review pass · PR #370 · - - · 5a15d9f8183cd1346382d77e6fc19ebe41a2aa38
- [ ] `pipedrive_id=abc` — `400`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters` exit 0 · mac - · 44a9347a56c5f5f99fdd7ba5bee0df41c887aa8e
  - evidence: review pass · PR #370 · - - · 5a15d9f8183cd1346382d77e6fc19ebe41a2aa38
- [ ] `GET /v1/openapi.json` описывает параметр `pipedrive_id`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters` exit 0 · mac - · 44a9347a56c5f5f99fdd7ba5bee0df41c887aa8e
  - evidence: review pass · PR #370 · - - · 5a15d9f8183cd1346382d77e6fc19ebe41a2aa38
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50916579851 · ci - · 5a15d9f8183cd1346382d77e6fc19ebe41a2aa38

Проверка: линза безопасности (`security`) — видимость фильтров.

## Результат

- `GET /v1/filters?type=…&pipedrive_id=…` отдаёт 0 или 1 видимый смотрящему фильтр с этим `source_pipedrive_id` (уникальный индекс `saved_filter_pipedrive_once` — по проекту, сущности и id). Отбор добавлен к прежнему запросу `listVisibleFilters` (`apps/api/src/saved-filters/store.ts`), условие видимости не менялось. `type` по-прежнему обязателен; тот же id у фильтра другой сущности под чужим `type` не находится.
- Значение разбирает готовая `readPipedriveId` (`apps/api/src/contacts/contacts.ts`). Граница сверху своя — 2^31 − 1 (`SOURCE_PIPEDRIVE_ID_MAX`): столбец `source_pipedrive_id` — `integer`, а у сделок, контактов и организаций id хранится текстом и допускается до 2^53 − 1. Большее число — `400`, а не ошибка базы.
- Нового поля в ответе нет: `sourcePipedriveId` уже описан в `openapi.ts` и заполняется в `service.ts` (номера строк в пункте 2 устарели).
- Тесты — `apps/api/src/saved-filters/pipedrive-id.test.ts`; прежние тесты модуля не менялись.
- Решено без владельца, подтвердить: код отказа — `400 INVALID_FILTER` с `path: pipedrive_id`, а не `INVALID_INPUT`, как в пункте 1. Этим кодом `/v1/filters` уже отвечает на неверные `type` и `q`; второй код у одного маршрута усложнил бы разбор ошибок клиенту. У сделок, контактов и организаций отказ `pipedrive_id` тоже идёт кодом своего маршрута.
