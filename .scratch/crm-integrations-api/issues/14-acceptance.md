# Приёмка эпика «API для интеграций»: сценарий ключом API автотестом и руками владельца

Type: task
Status: claimed 2026-12-21T22:59Z
Branch: crm-integrations-api/14
Blocked by: 01, 02, 03, 04, 05, 12, 16
Source: .scratch/crm-integrations-api/spec.md («Приёмка владельцем», «Готово, когда»); образец — apps/api/src/acceptance/crm-api.acceptance.test.ts; поиск по id Pipedrive и сортировка по `updatedAt`/`wonAt` сюда не входят — их проверяют `crm-pipedrive-sync` и `crm-filters/24` (решение агента по возражению 2 критика, docs/product/critic/crm-integrations-api-2026-12-04.md; подтверждено владельцем 2026-12-04); пункты 6 и 7 сценария проверяют ключом готовый API другого эпика — после `crm-pipedrive-look/41`, `/42`, `/44` (метки, условие «Мітки»), `/02` (закрепление заметок) и `/45` (заметки с форматированием, очистка HTML); после эпика `crm-pipedrive-sync` (новый порядок эпиков, решение владельца 2026-12-04; номера другого эпика в Blocked by не читаются)

## Что сделать

1. Автотест `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` на embedded PostgreSQL проходит пункты 1–10 раздела «Приёмка владельцем» spec.md ключом API с ролью «все» (образец харнесса и ключа — `apps/api/src/acceptance/crm-api.acceptance.test.ts`, `apps/api/src/testing/api-key.ts`). Метку администратор заводит сессией (`POST /v1/deal-labels`). Метки, закрепление и форматирование заметок (пункты 6 и 7) сделал `crm-pipedrive-look`; здесь они проверяются ключом, без своей реализации.
2. Владелец проходит сценарий руками на `pnpm seed` (`curl` или n8n); ответ владельца — в «Результат».

## Where in code

- `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` — новое

## Done when

- [ ] Автотест приёмки проходит: `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts`.
- [ ] Автотест проверяет пункты 6 и 7 ключом поверх API `crm-pipedrive-look`: метка ставится и снимается по одной, чужая метка не пропадает; заметка с HTML сохраняет форматирование, `<script>` убран; закрепление чужой заметки ключом — `200`.
- [ ] Автотест проверяет пункт 2: бронь и пакет — строки товаров с `createdAt`.
- [ ] Автотест проверяет изоляцию: ключ второго проекта на каждом новом маршруте не видит записей первого (пункт 9).
- [ ] Автотест проверяет, что `GET /v1/openapi.json` описывает все новые маршруты эпика (пункт 10).
- [ ] Владелец прошёл сценарий руками; его ответ записан в «Результат».
- [ ] `pnpm verify` зелёный (CI).

## Результат
