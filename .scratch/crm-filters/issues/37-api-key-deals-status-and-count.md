# Ключ API: `GET /v1/deals` без `status` — все сделки, кроме удалённых; `GET /v1/deals/count` открыт ключу

Type: task
Status: done 2026-12-05T18:05Z
PR: #201
Branch: crm-filters/37
Risk: high
Blocked by: None — can start immediately
Source: owner-check fail 2026-12-05 of crm-filters 11, item 6 — 30-rework-11-item-6.md (решения владельца «а» и «б»); .scratch/crm-filters/spec.md («API», «Статус по умолчанию» и «`filter_id`» — решения владельца 2026-12-05; «Приёмка владельцем», шаг 11)

## Что сделать

Приоритет: **мешает** (решения владельца по замечаниям проверки API, шаг 11).

Решения владельца (2026-12-05, дословно): «а) ключ API без status получает все сделки, кроме удалённых, как в API Pipedrive; б) /v1/deals/count открыть ключу». Они отменяют решение 2026-12-03 «для ключа без условия по статусу умолчание `open` прежнее — контракт `crm-api` не ломается».

Что видела проверка API: ключ без `status` по шести общим фильтрам без условия статуса получает только открытые (например, 5 вместо 7 и 109 вместо 146), а экран администратора — все; совпадает только с `status=any&archived=any`. `GET /v1/deals/count` ключу — `403 API_KEY_NOT_ALLOWED`.

Причины в коде:

- `apps/api/src/deals/board.ts:263-264` — `oneOf(STATUS_FILTERS, rawStatus, 'open')`: умолчание `open` для всех; снимается только условием по статусу в фильтре (`board.ts:285-290`). Ключ API в `readFilters` — `ctx.actorId === null` (`board.ts:274-276`). Описание — `board.ts:50-51` и OpenAPI `apps/api/src/deals/openapi.ts:250-253`.
- `apps/api/src/deals/list-routes.ts:25` — у `/count` нет отметки `apiKeyRoute` (`apps/api/src/middleware/api-key.ts:51`), поэтому ключу `403`; в OpenAPI маршрута нет.

1. **Статус по умолчанию у ключа (решение «а»).** Ключ API без параметра `status` — `status=any`: открытые, выигранные и проигранные; удалённые (корзина) — никогда, как сейчас. Явный `status=` ключа применяется как сейчас. Архивные — по-прежнему по `archived` (умолчание `false`): в API Pipedrive `GET /deals` архивные сделки не отдаёт, для них отдельный запрос (решено без владельца — подтвердить: владелец сказал «все, кроме удалённых», архив не назван). Сессия (экраны) — без изменений: канбан по умолчанию открытые, список шлёт `status=any` сам. Правило действует во всех маршрутах, которые читают `readFilters` ключом: `/v1/deals`, `/v1/deals/count`, агрегаты.
2. **`GET /v1/deals/count` ключу (решение «б»).** Маршрут отмечен `apiKeyRoute`, право — «сделки: смотреть», охват ключа применяется, параметры и ответ (`ListCount`) — те же, что у выдачи; `filter_id` — как в `/v1/deals`. Маршрут описан в OpenAPI (`GET /v1/openapi.json`) с примером.
3. **Совместимость.** Ключи, которые сейчас вызывают `GET /v1/deals` без `status` и ждут только открытые (сценарии n8n), начнут получать и закрытые сделки. В описании PR — предупреждение владельцу: передавать `status=open` там, где нужны только открытые. Поиск в репозитории вызовов `/v1/deals` без `status` (документы docs, примеры) — поправить примеры.
4. Описание `status` в OpenAPI и комментарий `board.ts:50-51` — по п. 1.

## Where in code

- `apps/api/src/deals/board.ts` (`readFilters`, комментарий параметров), `apps/api/src/deals/list-routes.ts`, `apps/api/src/deals/openapi.ts` (описание `status`, новый маршрут `/deals/count`)
- тесты `apps/api/src/deals/api-key.test.ts`, `filter-id.test.ts`, `board.test.ts`
- примеры вызова `/v1/deals` в документах docs — только если там есть вызов без `status`

## Done when

- [ ] Тест: ключ API `GET /v1/deals` без `status` получает открытые, выигранные и проигранные сделки своего охвата, без удалённых и без архивных; с `status=open` — только открытые; с `filter_id` общего фильтра без условия статуса — те же id, что у администратора-сессии с `status=any&archived=false`; сессия без `status` — по-прежнему только открытые.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/api-key.test.ts apps/api/src/deals/filter-id.test.ts` exit 0 · mac - · 66454e927d09a1618740cd0872fb2c70eef2f761
  - evidence: review pass · PR #201 · - - · a666c4ad82e4827bc91a43dbae2aa9c6536c7b17
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47545730943 · ci - · a666c4ad82e4827bc91a43dbae2aa9c6536c7b17
- [ ] Тест: ключ API `GET /v1/deals/count` (с `filter_id` и без) → `200`, число равно числу сделок той же выдачи `GET /v1/deals`; ключ с охватом «свои» — только свои; ключ без права «сделки: смотреть» — `403`; ключ проекта A не считает сделки проекта B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/api-key.test.ts apps/api/src/deals/filter-id.test.ts` exit 0; `pnpm vitest run apps/api/src/api-keys/api-keys.test.ts` exit 0 · mac - · 66454e927d09a1618740cd0872fb2c70eef2f761
  - evidence: review pass · PR #201 · - - · a666c4ad82e4827bc91a43dbae2aa9c6536c7b17
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47545730943 · ci - · a666c4ad82e4827bc91a43dbae2aa9c6536c7b17
- [ ] `GET /v1/openapi.json` содержит `/deals/count`, описание `status` говорит об умолчании для ключа.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/api-key.test.ts apps/api/src/deals/filter-id.test.ts` exit 0 · mac - · 66454e927d09a1618740cd0872fb2c70eef2f761
  - evidence: review pass · PR #201 · - - · a666c4ad82e4827bc91a43dbae2aa9c6536c7b17
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47545730943 · ci - · a666c4ad82e4827bc91a43dbae2aa9c6536c7b17
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47545730943 · ci - · a666c4ad82e4827bc91a43dbae2aa9c6536c7b17

Проверка: линза безопасности (`security`) — новый маршрут ключа не расширяет охват.

## Результат

- Ключ API без `status` получает `status=any`: открытые, выигранные и проигранные сделки своего охвата; удалённые — никогда (`apps/api/src/deals/board.ts:266`, `readFilters`). Правило общее для `GET /v1/deals`, `GET /v1/deals/count` и агрегатов (агрегаты канбана ключу по-прежнему закрыты, `403 API_KEY_NOT_ALLOWED`). Явный `status=` ключа применяется как раньше. Сессия (экраны) — без изменений: без `status` — `open`, с условием по статусу в фильтре — `any`.
- **Архивные ключ без `archived` по-прежнему не получает** (умолчание `archived=false`, как `GET /deals` Pipedrive, у которого архивные — отдельным запросом). Владелец сказал «все, кроме удалённых», архив не назвал — решение принято без владельца, ждёт его подтверждения. Архивные — `archived=any` или `archived=true`.
- `GET /v1/deals/count` открыт ключу: `keyRoute` в `apps/api/src/deals/openapi.ts` (`countDealsRoute`), обработчик — `apps/api/src/deals/list-routes.ts`. Право — «сделки: смотреть», охват роли ключа — тот же `dealsWhere`, что у выдачи; `filter_id` — с теми же правилами видимости (`404 FILTER_NOT_FOUND`, `422 FILTER_TYPE_MISMATCH`). Параметры — те же, что у выдачи, без `limit` и `cursor`; ответ — `{ count, approximate, unavailableConditions? }`. Маршрут в `GET /v1/openapi.json` с примером; описание `status` у `/deals` и `/deals/count` говорит об умолчании ключа.
- Совместимость: сценарии n8n, которые вызывают `GET /v1/deals` ключом без `status` и ждут только открытые, начнут получать и закрытые сделки — им нужно передавать `status=open`. В документах `docs/` примеров вызова нашего `/v1/deals` без `status` нет (в `docs/research/integrations/catalogue.md` — вызовы Pipedrive и таблица соответствия с `status=any` или `filter_id`), документы не менялись.
