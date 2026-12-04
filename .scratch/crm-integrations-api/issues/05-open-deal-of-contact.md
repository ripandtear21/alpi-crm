# Найти открытую сделку контакта: параметр primary_contact в /v1/deals и рецепт в OpenAPI

Type: task
Status: open
Blocked by: —
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 4 — «одна открытая сделка у контакта» остаётся, сервисы находят открытую сделку и обновляют её); .scratch/crm-integrations-api/spec.md («API по пробелам», 05); docs/research/integrations/catalogue.md (3.2 — `GET /persons/{id}/deals`, 5.1 риск 2); docs/research/integrations/payments.md, webhooks-leads.md (как сервисы выбирают сделку персоны); после эпика `crm-filters` (spec.md, первый абзац); после эпиков `crm-pipedrive-look` и `crm-pipedrive-sync` (новый порядок эпиков, решение владельца 2026-12-04: `crm-filters` → `crm-pipedrive-look` → `crm-pipedrive-sync` → этот эпик)

## Что сделать

1. `GET /v1/deals` и `GET /v1/deals/count` (счётчик — только для сессии: ключу он не открыт, `apps/api/src/deals/list-routes.ts:25` без `apiKeyRoute`, и этот тикет его не открывает; `apps/api/src/deals/board.ts`, `readFilters` около строки 255; OpenAPI — `ListQuerySchema`, `apps/api/src/deals/openapi.ts:245`): новый параметр `primary_contact=<uuid>` — только сделки, где человек основной контакт (`deal.primary_contact_id`). Прежний `contact=` не меняется: он ищет и участников (`board.ts:324-334`). Оба вместе — через «І».
2. Описание `listDealsRoute` (`openapi.ts:342`) — рецепт «открытая сделка контакта в воронке»: `GET /v1/contacts?phone=` → `GET /v1/deals?primary_contact=&pipeline=&status=open`, не больше одной строки (индекс `deal_one_open_per_contact`, `packages/db/migrations/0010_deals.ts:175`).
3. Схема ответа `409 OPEN_DEAL_EXISTS` в OpenAPI у `POST /v1/deals`, `/reopen`, `/unarchive`, `/move`: `details.dealId` (мешающая сделка видна) или `details.managerName` (не видна) — как делает `openDealExists` (`apps/api/src/deals/store.ts:461-482`).

## Where in code

- `apps/api/src/deals/board.ts`
- `apps/api/src/deals/openapi.ts`
- `apps/api/src/deals/open-deal.test.ts` — новое

## Done when

- [ ] Тест на embedded PostgreSQL: у человека открытая сделка в воронке A (основной контакт) и сделка в воронке B, где он участник; `primary_contact=&pipeline=A&status=open` — ровно одна сделка; `primary_contact=` без воронки — не отдаёт сделку, где он участник; `contact=` — отдаёт обе, как раньше.
- [ ] Тест ключом (образец — `apps/api/src/deals/api-key.test.ts`): ключ с охватом «все» на `POST /v1/deals` того же человека в той же воронке получает `409` с `details.dealId`, затем `PATCH` этой сделки — `200`; ключ с охватом «свои» получает только `details.managerName`.
- [ ] Тест изоляции: `primary_contact=<контакт проекта A>` ключом проекта B — пустая страница.
- [ ] Неверный uuid в `primary_contact` — `400 INVALID_INPUT` с `path`.
- [ ] `GET /v1/openapi.json` описывает `primary_contact` и схему `details` у `409 OPEN_DEAL_EXISTS`.
- [ ] `pnpm verify` зелёный (CI).

Проверка: линза безопасности (`security`) — охват сделок при поиске по контакту.

## Результат
