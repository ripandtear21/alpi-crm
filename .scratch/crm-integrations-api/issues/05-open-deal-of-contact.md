# Найти открытую сделку контакта: параметр primary_contact в /v1/deals и рецепт в OpenAPI

Type: task
Status: done 2026-12-21T21:31Z
PR: #369
Branch: crm-integrations-api/05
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/http apps/api/src/export` exit 0 · mac - · 75f7368b76590c475727f7c868321b5032717601
  - evidence: review pass · PR #369 · - - · d4f33a8049cc73f12946cc3bbe26b2c5e9a0a950
- [ ] Тест ключом (образец — `apps/api/src/deals/api-key.test.ts`): ключ с охватом «все» на `POST /v1/deals` того же человека в той же воронке получает `409` с `details.dealId`, затем `PATCH` этой сделки — `200`; ключ с охватом «свои» получает только `details.managerName`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/http apps/api/src/export` exit 0 · mac - · 75f7368b76590c475727f7c868321b5032717601
  - evidence: review pass · PR #369 · - - · d4f33a8049cc73f12946cc3bbe26b2c5e9a0a950
- [ ] Тест изоляции: `primary_contact=<контакт проекта A>` ключом проекта B — пустая страница.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/http apps/api/src/export` exit 0 · mac - · 75f7368b76590c475727f7c868321b5032717601
  - evidence: review pass · PR #369 · - - · d4f33a8049cc73f12946cc3bbe26b2c5e9a0a950
- [ ] Неверный uuid в `primary_contact` — `400 INVALID_INPUT` с `path`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/http apps/api/src/export` exit 0; код ответа — INVALID_DEAL, как у остальных параметров сделок (см. «Результат») · mac - · 75f7368b76590c475727f7c868321b5032717601
  - evidence: review pass · PR #369 · - - · d4f33a8049cc73f12946cc3bbe26b2c5e9a0a950
- [ ] `GET /v1/openapi.json` описывает `primary_contact` и схему `details` у `409 OPEN_DEAL_EXISTS`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/http apps/api/src/export` exit 0 · mac - · 75f7368b76590c475727f7c868321b5032717601
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/open-deal.test.ts` exit 0 · mac - · edf49c93f602d3cea64a9863789409b9005ebbc1
  - evidence: review pass · PR #369 · - - · d4f33a8049cc73f12946cc3bbe26b2c5e9a0a950
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50902818672 · ci - · d4f33a8049cc73f12946cc3bbe26b2c5e9a0a950

Проверка: линза безопасности (`security`) — охват сделок при поиске по контакту.

## Результат

- `primary_contact=<uuid>` — только сделки, где человек основной контакт. Разбор — в общем `readFilters`, условие — в `dealsWhere` (`apps/api/src/deals/board.ts`), поэтому параметр действует у выдачи, счётчика, канбана, агрегатов, итогов и выгрузки. С `contact=` — оба условия; `contact=` не менялся.
- Охват роли ключа параметр не расширяет: сделка менеджера ключу с охватом «свои» не видна ни в выдаче, ни в счётчике. Пустая страница по рецепту поэтому не всегда значит, что открытой сделки нет: `POST /v1/deals` тогда ответит 409 с `details.managerName`. Это сказано в описании `GET /v1/deals`.
- OpenAPI: рецепт — в описании `GET /v1/deals`; ответ 409 у `POST /v1/deals`, `/reopen`, `/unarchive`, `/move` — схема `OpenDealExistsProblem` или общая `Problem` (409 бывает и с другим кодом, например `IDEMPOTENCY_IN_PROGRESS`). Сам ответ API не менялся.
- Тесты — `apps/api/src/deals/open-deal.test.ts`; ожидания прежних тестов не менялись.

Расхождения тикета с кодом:

- `GET /v1/deals/count` уже открыт ключу API (тикет `crm-filters/37`), а не только сессии. Доступ не менялся; `primary_contact` работает и описан и там.
- Неверный uuid отвечает `400 INVALID_DEAL` с `details.path` = `primary_contact`, а не `INVALID_INPUT`: так отвечают все параметры сделок (`dealInputHook`, `apps/api/src/deals/openapi.ts`), этот код читает `apps/web`.
- `details` у 409 может не быть совсем, если мешающую сделку закрыли во время запроса (`openDealExists`, `apps/api/src/deals/store.ts`); в схеме поле необязательное.
- Индекс `deal_one_open_per_contact` пересоздан миграцией `packages/db/migrations/0026_merge.ts`: слитые сделки он тоже не считает.
