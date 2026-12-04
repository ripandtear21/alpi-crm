# Найти сделку, контакт и организацию по id Pipedrive: pipedrive_id в /v1

Type: task
Status: open
Risk: high
Blocked by: 04, 05, 07
Source: решения владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — поиск по id Pipedrive; пункт 3 — столбец id Pipedrive принадлежит эпику `crm-pipedrive-sync`); .scratch/crm-integrations-api/spec.md («API по пробелам», 12–13); docs/research/integrations/catalogue.md (3.2 — внешние id; 5.1 риск 3 — числовые id во внешних хранилищах); после тикета `crm-pipedrive-sync`, который заводит id Pipedrive у сделок, контактов и организаций (номер неизвестен — эпика ещё нет в `main`; номер другого эпика в Blocked by не читается); после 04, 05 и 07 — общие `apps/api/src/deals/board.ts`, `openapi.ts`, `store.ts`

## Что сделать

1. Перед началом прочитать, где `crm-pipedrive-sync` хранит id Pipedrive (`external_link` с `source = 'pipedrive'` — таблица `packages/db/migrations/0001_project_isolation.ts:64`, — или столбец записи) и какой индекс есть для поиска. Этот тикет только читает id; таблицы и миграции не меняет. Нет индекса для поиска по id — остановиться и вернуть вопрос оркестратору.
2. `GET /v1/deals?pipedrive_id=<целое>` (`apps/api/src/deals/board.ts`, `openapi.ts`) — сделки с этим id в охвате чтения; вместе с другими параметрами — через «І».
3. `GET /v1/contacts?pipedrive_id=` (`apps/api/src/contacts/contacts.ts`, `searchContactsRoute` — `apps/api/src/contacts/openapi.ts:174`) — третий вариант поиска вместо `phone`, `email` или `filter_id` (вместе с ними — `400`); контакт вне охвата — `outOfScope`, как у поиска по телефону.
4. `GET /v1/organizations?pipedrive_id=` (`listOrganizationsRoute` — `apps/api/src/contacts/openapi.ts:249`, обработчик — `apps/api/src/organizations/organizations.ts`) — вместо `name` или `filter_id`.
5. Поле `pipedriveId` (число или `null`) — в ответе сделки (`apps/api/src/deals/store.ts`), контакта и организации.
6. Не целое или не больше нуля — `400 INVALID_INPUT` с `path`.

## Where in code

- `apps/api/src/deals/board.ts`, `openapi.ts`, `store.ts`
- `apps/api/src/contacts/**`
- `apps/api/src/organizations/**`
- `apps/api/src/integrations-api/pipedrive-id.test.ts` — новое; тест ключом — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест на embedded PostgreSQL: сделка, контакт и организация с id Pipedrive находятся по `pipedrive_id` сессией и ключом; в ответах — `pipedriveId`.
- [ ] Тест охвата: ключ с охватом сделок «свои» не находит сделку менеджера; ключ с охватом контактов «свои» получает `outOfScope` без данных контакта.
- [ ] Тест изоляции: id 123 в проекте A ключом проекта B не находится; запись проекта B с тем же id находится.
- [ ] `pipedrive_id` вместе с `phone` у `/v1/contacts` — `400`; `pipedrive_id=abc` — `400`.
- [ ] `GET /v1/openapi.json` описывает параметр у трёх маршрутов и поле `pipedriveId`.
- [ ] `pnpm verify` зелёный (CI).

Проверка: max-review и линза безопасности (`security`) — поиск не должен обходить охват сделок и контактов.

## Результат
