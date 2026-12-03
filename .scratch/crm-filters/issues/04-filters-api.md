# API /v1/filters: список, один фильтр, создание, изменение, удаление — сессией и ключом; «Обране» и закреплённые

Type: task
Status: done 2026-12-03T20:01Z
PR: #146
Branch: crm-filters/04
Risk: high
Blocked by: 01, 02, 25
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункты 1, 4; ответ на вопросы спецификации 5 — закреплённые фильтры; решения спецификации подтверждены владельцем 2026-12-03); .scratch/crm-filters/spec.md («API»); .scratch/crm-build/issues/03-automation-api-contract.md (общие правила /v1); .scratch/crm-deals/issues/12-lists-filters-bulk.md (видимость сохранённых фильтров)

## Что сделать

1. Перенести `apps/api/src/filters/saved.ts` в новый модуль `apps/api/src/saved-filters/` и описать маршруты OpenAPI (образец — `apps/api/src/deals/openapi.ts`: `listDealsRoute` 291, `getDealRoute` 311, `createDealRoute` 323, `patchDealRoute` 346):
   - `GET /v1/filters?type=deals|contacts|organizations&q=` — видимые фильтры (встроенные первыми, затем по названию), до 500; у каждого `id`, `type`, `name`, `visibility`, `teamId`, владелец (`ownerId` | `apiKeyId` | `builtin`), `conditions`, `unavailableConditions`, `canEdit`, `favorite` и `pinned` (у сессии), `createdAt`, `updatedAt`; `type=tasks` — `422`, пока его не добавит тикет 17;
   - `GET /v1/filters/:id`; `POST /v1/filters`; `PATCH /v1/filters/:id` (название, условия, видимость, команда); `DELETE /v1/filters/:id` — по правилам `spec.md` («API»): кто видит, кто меняет и удаляет, встроенный — `403 BUILTIN_FILTER_READONLY`, невидимый — `404 FILTER_NOT_FOUND`;
   - все — `apiKeyRoute` (`apps/api/src/middleware/api-key.ts:51`), `Idempotency-Key` у `POST`/`PATCH`; ошибки RFC 9457 с `code` (`spec.md`, «Ошибки»).
2. Ключ API: видит `project` и свои (`api_key_id`); создаёт `personal` — для себя, `project` — по `shared_filters` и охвату сделок «все» роли ключа; `team` — `422 NO_TEAM`. «Я» в условиях фильтра ключа — `400` (у ключа нет «я»).
3. «Обране» — только сессия: `PUT|DELETE /v1/filters/:id/favorite`, `PUT|DELETE /v1/filter-favorites/users/:userId`, `PUT|DELETE /v1/filter-favorites/teams/:teamId`, `GET /v1/filter-favorites?type=` (фильтры, люди, команды по порядку `sort`). Человек в «Обране» — только из тех, кого смотрящий видит во «Власники» (охват чтения сделок, `GET /v1/deals/owners`). Закреплённые (таблица `filter_pin` тикета 01) — тоже только сессия: `PUT|DELETE /v1/filters/:id/pin`, порядок — `PUT /v1/filter-pins/order?type=` (список id); закрепить можно только видимый фильтр.
4. Журнал: создание, изменение и удаление фильтра `team`/`project` и фильтра ключа — `recordInRequest` (`apps/api/src/audit/record.ts`) с автором. Событий нет (`spec.md`, «API»).
5. Подключить `/filters`, `/filter-favorites` и `/filter-pins` в `apps/api/src/app.ts` (рядом со строкой 173). `/v1/saved-filters` остаётся до тикета 08 и отвечает теми же обработчиками.
6. Экспортировать функцию «загрузить видимый фильтр по id для смотрящего (пользователь или ключ)» — ею пользуется тикет 05.

## Where in code

- `apps/api/src/saved-filters/**` — новое (сюда переезжает `apps/api/src/filters/saved.ts`, старый файл удаляется)
- `apps/api/src/app.ts`
- `apps/api/src/openapi/openapi.ts`
- `packages/shared/src/saved-filters/**` — типы ответа и ошибок
- `packages/shared/src/audit.ts`, `apps/web/src/routes/settings/audit-page.tsx`, `apps/web/src/routes/settings/audit-page.test.tsx`, `apps/web/src/locales/uk/audit.json`, `apps/web/src/locales/ru/audit.json` — коды журнала `saved_filter.created|updated|deleted` и их подписи (решение оркестратора на раннем обзоре: путь 1)
- тесты рядом; тест ключа — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест видимости сессией: менеджер видит свои, своей команды, проекта и встроенные; не видит личные чужие и фильтры чужой команды, `GET /:id` на них — `404`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/filters.test.ts` exit 0 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
- [ ] Тест прав изменения: автор меняет и удаляет свой личный; общий — автор с `shared_filters` или администратор; тимлид не сохраняет `project` (`403`); встроенный — `403 BUILTIN_FILTER_READONLY` на `PATCH` и `DELETE`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/legacy.test.ts` exit 0 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
- [ ] Тест ключом API: ключ видит `project` и свои, не видит `personal` и `team` пользователей; создаёт, меняет и удаляет свой; `project` — только с `shared_filters` и охватом «все»; условие с «я» — `400`; без права «смотреть» список сущности — `403`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/api-key.test.ts` exit 0 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
  - evidence: test-run pass · `pnpm vitest run --no-file-parallelism apps/api/src/saved-filters/` exit 0 (раунд 1: фильтр ключа и видимость team у администратора — 422 NO_TEAM) · mac - · 8230a753c0d8c71ae21c0896e27fe9ac2bc0d20b
- [ ] Тест «Обране»: звёздочка у фильтра, человека и команды; ключу — `403 API_KEY_NOT_ALLOWED`; человек вне охвата — `404`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/favorites.test.ts apps/api/src/saved-filters/api-key.test.ts` exit 0 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
- [ ] Тест закреплённых: закрепить, открепить, порядок; `pinned` в списке; чужой личный фильтр — `404`; ключу — `403 API_KEY_NOT_ALLOWED`; удалённый фильтр пропадает из закреплённых.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/favorites.test.ts apps/api/src/saved-filters/api-key.test.ts` exit 0 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
- [ ] Тест изоляции: фильтр и «Обране» проекта A из контекста B — `404`, в списке нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/favorites.test.ts` exit 0 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
- [ ] Тест журнала: изменение общего фильтра пишет запись с автором-ключом или пользователем.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/api-key.test.ts` exit 0 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
- [ ] Тест красный на мутанте: если `GET /v1/filters/:id` не проверяет видимость, тест чужого личного фильтра падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · мутант без visibleTo в findVisibleFilter (store.ts:124): `pnpm vitest run apps/api/src/saved-filters/filters.test.ts -t "менеджер видит"` exit 1, expected 200 to be 404 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
- [ ] `GET /v1/openapi.json` описывает маршруты фильтров.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/filters.test.ts apps/api/src/http/http.test.ts -t OpenAPI` exit 0 · mac - · 180cda72845ad71a93f67ca5970dac9089aa8b8a
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47188971374 · ci - · a9f783647c268a73ae2cb5d3af6680a3cb073ac8

Проверка: max-review и линза безопасности (`security`) — ключ API, видимость фильтров, права.

## Результат

- Мутант пункта 8 (проверен один раз, 2026-12-03): в `findVisibleFilter` (`apps/api/src/saved-filters/store.ts`) убрано условие видимости `visibleTo` — тест «менеджер видит свои, своей команды, проекта и встроенные…» в `apps/api/src/saved-filters/filters.test.ts` падает: `expected 200 to be 404` на `GET /v1/filters/:id` чужого личного фильтра. Код восстановлен.
- Отчёт администратора о личных фильтрах отозванного ключа (`spec.md`, «Ключ API и видимость») в этот тикет не вошёл — будет отдельным тикетом (решено без владельца, оркестратор на раннем обзоре 2026-12-03).
- Сверх тикета (принято на раннем обзоре): `GET /v1/filter-pins?type=` — закреплённые по порядку; коды `FILTER_TYPE_UNSUPPORTED` (422, `type=tasks`), `USER_NOT_FOUND` (404), `PIN_ORDER_MISMATCH` (422). Владелец фильтра в ответе — поля `ownerId`, `apiKeyId`, `builtin`.
- Старый путь `/v1/saved-filters` (до тикета 08) отвечает теми же функциями (`apps/api/src/saved-filters/service.ts`) в прежнем контракте; у фильтра ключа и встроенного `ownerId` — пустая строка.
