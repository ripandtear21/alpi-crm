# filter_id в /v1/deals, /v1/contacts, /v1/organizations и статус по умолчанию по фильтру

Type: task
Status: claimed 2026-12-03T20:17Z
Branch: crm-filters/05
Risk: high
Blocked by: 04, 13
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункты 2, 4; решения спецификации подтверждены владельцем 2026-12-03); .scratch/crm-filters/spec.md («API», «Язык условий» — статус); после 13 — оба правят `apps/api/src/deals/board.ts`, `contacts/list.ts`, `organizations/list.ts`; .scratch/crm-api/issues/03-deal-requests-for-keys.md, 04-contacts-orgs-reference-for-keys.md

## Что сделать

1. Сделки — `apps/api/src/deals/board.ts` (`readFilters` 191-228): параметр `filter_id` (uuid). Загрузка — функцией тикета 04 (видим смотрящему, иначе `404 FILTER_NOT_FOUND`; другой сущности — `422 FILTER_TYPE_MISMATCH`); его условия и `filter=` — через «І»; охват роли — как сейчас. Работает в `GET /v1/deals`, `/v1/deals/count`, итогах, агрегатах канбана (`/v1/pipelines/:id/aggregates`) и выгрузке CSV. Ответ несёт `unavailableConditions`, если часть условий недоступна роли.
2. Статус по умолчанию (`board.ts:201`): если `status` не передан, а в `filter`/`filter_id` есть условие по `status` (`mentionsField`), умолчание — `any`; иначе `open`, как сейчас. Описание параметра — в `apps/api/src/deals/openapi.ts:206` и `ListQuerySchema` (201-215).
3. Контакты: `GET /v1/contacts?filter_id=` (`searchContactsRoute`, `apps/api/src/contacts/openapi.ts:159`): с `filter_id` параметры `phone`/`email` необязательны; ответ — страница курсора (`limit`, `cursor`, сортировка по `createdAt`), только контакты в охвате (`contactScopePredicate`), без «чужого клиента» в `data`. Тот же `filter_id` — в `GET /v1/contacts/list`, `/count` (`apps/api/src/contacts/list.ts`). Список контактов должен работать и у ключа: автор — `c.var.actor`, а не `session` (`list.ts:129`); «я» у ключа — `400`.
4. Организации: `GET /v1/organizations?filter_id=` (`listOrganizationsRoute`, `contacts/openapi.ts:233`) — `name` необязателен; `/v1/organizations/list`, `/count` (`apps/api/src/organizations/list.ts`, `session` — строка 237 — заменить на автора запроса).
5. OpenAPI: параметр `filter_id` у трёх списков, ошибки `FILTER_NOT_FOUND`, `FILTER_TYPE_MISMATCH`.

## Where in code

- `apps/api/src/deals/board.ts`, `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/deals.ts` (только подключение параметра в маршрутах списка, если нужно)
- `apps/api/src/contacts/list.ts`, `apps/api/src/contacts/openapi.ts`, `apps/api/src/contacts/contacts.ts`
- `apps/api/src/organizations/list.ts`
- тесты рядом; `apps/api/src/deals/api-key.test.ts` — образец
- `apps/api/src/saved-filters/**` — только импорт, не править

## Done when

- [ ] Тест ключом API: `GET /v1/deals?filter_id=<фильтр проекта>` отдаёт те же сделки, что сессия администратора с тем же фильтром; курсор проходит всю выдачу без потерь и повторов.
- [ ] Тест охвата: менеджер `own` с общим фильтром «Усі програні» получает только свои проигранные; ключ с охватом «команда» — только сделки команды; фильтр не расширяет охват.
- [ ] Тест видимости: чужой личный фильтр — `404 FILTER_NOT_FOUND`; фильтр контактов в `/v1/deals` — `422 FILTER_TYPE_MISMATCH`; неверный uuid — `400`.
- [ ] Тест статуса: фильтр «Статус = Програно» без параметра `status` отдаёт проигранные; без условия по статусу умолчание `open` прежнее (старый тест `crm-api` не меняется).
- [ ] Тест контактов и организаций ключом: `filter_id` без `phone`/`name` отдаёт страницу; контакт вне охвата в выдачу не попадает.
- [ ] Тест изоляции: `filter_id` фильтра проекта A в контексте B — `404`.
- [ ] Тест красный на мутанте: если загрузка фильтра не проверяет видимость, тест чужого личного фильтра падает (проверено один раз, результат в «Результат»).
- [ ] `GET /v1/openapi.json` описывает `filter_id`.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — охват сделок и контактов ключа, видимость фильтров.

## Результат
