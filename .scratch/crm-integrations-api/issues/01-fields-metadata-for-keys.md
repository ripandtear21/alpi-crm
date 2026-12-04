# Метаданные полей ключу API: поля и группы сделок, контактов, организаций с кодами, типами и вариантами

Type: task
Status: open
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
- [ ] Тест: `POST /v1/fields` и `POST /v1/fields/{id}/options` ключом — `403 API_KEY_NOT_ALLOWED`.
- [ ] Тест изоляции: поле проекта A по ключу проекта B — `404`, в списке его нет.
- [ ] Прежние тесты полей (`apps/api/src/fields/fields.test.ts`, `access.test.ts`) проходят без изменений ожиданий.
- [ ] `GET /v1/openapi.json` описывает три маршрута.
- [ ] `pnpm verify` зелёный (CI).

Проверка: линза безопасности (`security`) — скрытые группы полей для роли ключа.

## Результат
