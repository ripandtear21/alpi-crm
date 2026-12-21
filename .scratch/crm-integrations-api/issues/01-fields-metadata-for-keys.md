# Метаданные полей ключу API: поля и группы сделок, контактов, организаций с кодами, типами и вариантами

Type: task
Status: done 2026-12-21T22:15Z
PR: #371
Branch: crm-integrations-api/01
Blocked by: —
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — метаданные полей); .scratch/crm-integrations-api/spec.md («API по пробелам», 01; «Покрытие интеграций» — support-form, pipedrive-database-upload, transcribe-*, webinar_auto_parser); docs/research/integrations/catalogue.md (3.2 — `GET /v1/dealFields`, 3.3 пункт 1); после эпика `crm-filters` (spec.md, первый абзац); после эпиков `crm-pipedrive-look` и `crm-pipedrive-sync` (новый порядок эпиков, решение владельца 2026-12-04: `crm-filters` → `crm-pipedrive-look` → `crm-pipedrive-sync` → этот эпик)

## Что сделать

1. Перевести чтение полей на `keyRoute` (`apps/api/src/openapi/openapi.ts:186`) и описать в OpenAPI (новый `apps/api/src/fields/openapi.ts`, образец — `apps/api/src/pipelines/openapi.ts:92`):
   - `GET /v1/fields?entity=deal|contact|organization[&includeArchived=true]` — массив `FieldDefinitionSummary` (`apps/api/src/fields/fields.ts:196-228`): код, названия uk/ru, тип, группа, воронки, обязательность, архив, варианты с uuid и подписями;
   - `GET /v1/fields/{id}` — одно поле; поле скрытой от роли группы — `404 FIELD_NOT_FOUND`, как несуществующее;
   - `GET /v1/field-groups?entity=` (`apps/api/src/fields/groups.ts:230`) — группы с тем же правилом видимости.
2. Права — как у сессии сейчас: «смотреть» свою сущность (`entityReader`), поля скрытых групп не отдаются (`fieldVisible`). Ключ без права «смотреть» сущность — `403 PERMISSION_DENIED`.
3. Маршруты изменения полей, групп и вариантов (`POST`, `PUT`, `DELETE`) остаются только для сессии: ключ получает `403 API_KEY_NOT_ALLOWED`.
4. `fieldsRoutes` становится `OpenAPIHono`, как `dealsRoutes`; подключение в `apps/api/src/app.ts` не меняется. Экран полей (`apps/web/src/routes/settings/fields/**`) получает тот же ответ.

## Where in code

- `apps/api/src/fields/fields.ts`, `apps/api/src/fields/groups.ts`
- `apps/api/src/fields/openapi.ts` — новое
- `apps/api/src/fields/api-key.test.ts` — новое, по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест ключом на embedded PostgreSQL: ключ с правом «сделки: смотреть» получает поля сделок с кодами, типами и вариантами; поля скрытой группы нет ни в списке, ни по `GET /v1/fields/{id}` (`404`); ключ без права — `403`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields` exit 0 · mac - · d7c276fe7a4b435a01f7d242cbf75786fd74d6b3
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields` exit 0 · mac - · f76907879532c5db8ddfb372919bb908eb2be1b0
  - evidence: review pass · PR #371 · - - · 8d643c3f9b24e38a17b5ad86060a1765512c319a
- [ ] Тест: `POST /v1/fields` и `POST /v1/fields/{id}/options` ключом — `403 API_KEY_NOT_ALLOWED`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields/api-key.test.ts` exit 0 · mac - · d7c276fe7a4b435a01f7d242cbf75786fd74d6b3
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields` exit 0 · mac - · f76907879532c5db8ddfb372919bb908eb2be1b0
  - evidence: review pass · PR #371 · - - · 8d643c3f9b24e38a17b5ad86060a1765512c319a
- [ ] Тест изоляции: поле проекта A по ключу проекта B — `404`, в списке его нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields/api-key.test.ts` exit 0 · mac - · d7c276fe7a4b435a01f7d242cbf75786fd74d6b3
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields` exit 0 · mac - · f76907879532c5db8ddfb372919bb908eb2be1b0
  - evidence: review pass · PR #371 · - - · 8d643c3f9b24e38a17b5ad86060a1765512c319a
- [ ] Прежние тесты полей (`apps/api/src/fields/fields.test.ts`, `access.test.ts`) проходят без изменений ожиданий.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields` exit 0 · mac - · d7c276fe7a4b435a01f7d242cbf75786fd74d6b3
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields` exit 0 · mac - · f76907879532c5db8ddfb372919bb908eb2be1b0
  - evidence: review pass · PR #371 · - - · 8d643c3f9b24e38a17b5ad86060a1765512c319a
- [ ] `GET /v1/openapi.json` описывает три маршрута.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields/api-key.test.ts` exit 0 · mac - · d7c276fe7a4b435a01f7d242cbf75786fd74d6b3
  - evidence: test-run pass · `pnpm vitest run apps/api/src/fields` exit 0 · mac - · f76907879532c5db8ddfb372919bb908eb2be1b0
  - evidence: review pass · PR #371 · - - · 8d643c3f9b24e38a17b5ad86060a1765512c319a
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50903351085 · ci - · 8d643c3f9b24e38a17b5ad86060a1765512c319a

Проверка: линза безопасности (`security`) — скрытые группы полей для роли ключа.

## Результат

- Ключ API читает `GET /v1/fields`, `GET /v1/fields/{id}` и `GET /v1/field-groups`: маршруты объявлены через `keyRoute` (`apps/api/src/fields/openapi.ts`) и есть в `/v1/openapi.json`. Ответ — тот же, что у сессии, кроме `indexError`: ключу он всегда `null`, потому что это текст внутренней ошибки базы; сам сбой ключ видит по `indexState` = `failed` (находка проверки PR). Маршрут `GET /v1/fields/{id}` уже был, только для сессии.
- Изменение полей, вариантов и групп — только сессией: все 13 изменяющих запросов ключом со всеми правами отвечают `403 API_KEY_NOT_ALLOWED`.
- Расхождение с тикетом: код отказа — `404 NOT_FOUND`, а не `FIELD_NOT_FOUND`. Такого кода в приложении нет, все маршруты полей отвечают `NOT_FOUND`, а спецификация эпика новых кодов не заводит (там он ошибочно назван прежним). Решено без владельца, подтвердить: оставить `NOT_FOUND`; шпаргалке по API (тикет 15) писать его же.
- Решено без владельца, подтвердить: поле скрытой группы по id отвечает `404` и тогда, когда роль не видит саму сущность. Раньше был `403`, и он выдавал, что поле есть. То же получает и сессия; на экран настроек полей это не влияет — скрытых полей он не запрашивает.
- `entity` или `includeArchived`, переданные в запросе дважды, — теперь `400`; раньше бралось первое значение.
