# Клиент Pipedrive: API v2, страницы курсором, учёт бюджета токенов

Type: task
Status: done 2026-12-12T23:31Z
PR: #316
Risk: high
Blocked by: —
Source: решения владельца 2026-12-04 (ADR 0008, полный перенос); .scratch/crm-pipedrive-sync/spec.md («Лимиты API»); docs/research/pipedrive-sync.md (разделы 2, 3); после слияния тикетов `crm-filters/09`, `22`, `29` (общий каталог `apps/api/src/pipedrive-filters/`)

## Что сделать

Сейчас клиент `apps/api/src/pipedrive-filters/client.ts` ходит только в v1 (`PIPEDRIVE_API_URL`, строка 14), листает `start/limit` (`getAll`) и держит паузу 100 мс. Основные сущности Pipedrive с 2026-08-01 — только в v2 (исследование, раздел 2).

1. Опция `baseUrl` (по умолчанию — прежний v1) и путь v2: клиент умеет запрашивать `https://api.pipedrive.com/api/v2/...` и `/v1/...` одним экземпляром (путь с префиксом версии).
2. `getAllCursor(path, query)` — обход страниц v2 по `additional_data.next_cursor`, `limit` до 500; асинхронный итератор страниц, чтобы загрузка не держала всё в памяти.
3. Учёт расхода: у каждого запроса — вес в токенах (таблица в коде по исследованию: v2-список — 10, v1-список — 20, changelog — 20, скачивание файла — 20, остальное — 10); счётчик за сутки и остаток из заголовков ответа (`x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`, и дневной остаток, если Pipedrive его отдаёт). Метод `budget()` отдаёт израсходованное и последний известный остаток.
4. Опция `maxTokens` — предел расхода этим клиентом; превышение — ошибка `PipedriveBudgetExceeded`, без запроса.
5. Всплеск: опция `requestsPerSecond` (по умолчанию 10) вместо фиксированных 100 мс.
6. `403` после `429` (Cloudflare) — немедленная ошибка `PipedriveBlocked`, без повторов.
7. Токен не попадает ни в одно сообщение ошибки, ни в `toString` клиента, ни в URL, который клиент возвращает или логирует (сейчас токен — параметр `api_token`; перейти на заголовок `x-api-token`, если Pipedrive его принимает в v1 и v2, иначе вырезать из URL в ошибках).
8. Прежнее поведение для `crm-filters` (`export.ts`, CLI `pipedrive-filters`) не меняется.

## Where in code

- `apps/api/src/pipedrive-filters/client.ts`
- `apps/api/src/pipedrive-filters/client.test.ts`

## Done when

- [ ] Тест (поддельный `fetch`): `getAllCursor` проходит три страницы v2 по `next_cursor` и останавливается на пустом курсоре; запросы идут на `/api/v2/...`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/pipedrive-filters/export.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 995d680c7b422ca1ee1fc3fa9121eb9d0fe2844c
  - evidence: review pass · PR #316 · - - · 147186473998836164aa87fbaca22e8027bc2108
- [ ] Тест: счётчик расхода после двух страниц v2 и одной v1 — 40; `maxTokens = 30` — третий запрос не уходит, ошибка `PipedriveBudgetExceeded`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/pipedrive-filters/export.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 995d680c7b422ca1ee1fc3fa9121eb9d0fe2844c
  - evidence: review pass · PR #316 · - - · 147186473998836164aa87fbaca22e8027bc2108
- [ ] Тест: остаток из заголовков `x-ratelimit-*` виден в `budget()`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/pipedrive-filters/export.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 995d680c7b422ca1ee1fc3fa9121eb9d0fe2844c
  - evidence: review pass · PR #316 · - - · 147186473998836164aa87fbaca22e8027bc2108
- [ ] Тест: `429`, затем `403` — `PipedriveBlocked` без новых запросов.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/pipedrive-filters/export.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 995d680c7b422ca1ee1fc3fa9121eb9d0fe2844c
  - evidence: review pass · PR #316 · - - · 147186473998836164aa87fbaca22e8027bc2108
- [ ] Тест: в тексте всех ошибок клиента (сеть, `401`, `429`, `403`, неверный JSON) нет строки токена.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/pipedrive-filters/export.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 995d680c7b422ca1ee1fc3fa9121eb9d0fe2844c
  - evidence: review pass · PR #316 · - - · 147186473998836164aa87fbaca22e8027bc2108
- [ ] Тест: прежние тесты `client.test.ts` и `export.test.ts` проходят без правок.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/pipedrive-filters/export.test.ts apps/api/src/cli/pipedrive-filters.test.ts` exit 0 · mac - · 995d680c7b422ca1ee1fc3fa9121eb9d0fe2844c
  - evidence: review pass · PR #316 · - - · 147186473998836164aa87fbaca22e8027bc2108
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49023959585 · ci - · 147186473998836164aa87fbaca22e8027bc2108

Проверка: max-review и линза безопасности (`security`) — токен в ошибках и запросах.

## Результат
