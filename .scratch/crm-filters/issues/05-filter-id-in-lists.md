# filter_id в /v1/deals, /v1/contacts, /v1/organizations и статус по умолчанию по фильтру

Type: task
Status: done 2026-12-03T22:44Z
PR: #152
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
- `apps/api/src/organizations/organizations.ts` — только ветка `filter_id` в обработчике `GET /v1/organizations` (решение оркестратора на раннем обзоре 2026-12-03: обработчик живёт здесь, а не в `list.ts`)
- тесты рядом; `apps/api/src/deals/api-key.test.ts` — образец
- `apps/api/src/saved-filters/**` — только импорт, не править

## Done when

- [ ] Тест ключом API: `GET /v1/deals?filter_id=<фильтр проекта>` отдаёт те же сделки, что сессия администратора с тем же фильтром; курсор проходит всю выдачу без потерь и повторов.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` exit 0 · mac - · e3f330f62c91fffadecdc71a061b8061befaefd0
  - evidence: review pass · PR #152 · - - · ce1fb532a08d59e7521d935fc25099d3821b79ba
- [ ] Тест охвата: менеджер `own` с общим фильтром «Усі програні» получает только свои проигранные; ключ с охватом «команда» — только сделки команды; фильтр не расширяет охват.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` exit 0 · mac - · e3f330f62c91fffadecdc71a061b8061befaefd0
  - evidence: review pass · PR #152 · - - · ce1fb532a08d59e7521d935fc25099d3821b79ba
- [ ] Тест видимости: чужой личный фильтр — `404 FILTER_NOT_FOUND`; фильтр контактов в `/v1/deals` — `422 FILTER_TYPE_MISMATCH`; неверный uuid — `400`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` exit 0 · mac - · e3f330f62c91fffadecdc71a061b8061befaefd0
  - evidence: review pass · PR #152 · - - · ce1fb532a08d59e7521d935fc25099d3821b79ba
- [ ] Тест статуса: фильтр «Статус = Програно» без параметра `status` отдаёт проигранные; без условия по статусу умолчание `open` прежнее (старый тест `crm-api` не меняется).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` exit 0; старый `pnpm vitest run apps/api/src/deals/api-key.test.ts apps/api/src/deals/board.test.ts` без изменений exit 0 · mac - · e3f330f62c91fffadecdc71a061b8061befaefd0
  - evidence: review pass · PR #152 · - - · ce1fb532a08d59e7521d935fc25099d3821b79ba
- [ ] Тест контактов и организаций ключом: `filter_id` без `phone`/`name` отдаёт страницу; контакт вне охвата в выдачу не попадает.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` exit 0 · mac - · e3f330f62c91fffadecdc71a061b8061befaefd0
  - evidence: review pass · PR #152 · - - · ce1fb532a08d59e7521d935fc25099d3821b79ba
- [ ] Тест изоляции: `filter_id` фильтра проекта A в контексте B — `404`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` exit 0 · mac - · e3f330f62c91fffadecdc71a061b8061befaefd0
  - evidence: review pass · PR #152 · - - · ce1fb532a08d59e7521d935fc25099d3821b79ba
- [ ] Тест красный на мутанте: если загрузка фильтра не проверяет видимость, тест чужого личного фильтра падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · мутант без findVisibleFilter в readFilterId (contacts/list.ts:104): `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` exit 1, 5 тестов expected 200 to be 404 · mac - · e3f330f62c91fffadecdc71a061b8061befaefd0
  - evidence: review pass · PR #152 · - - · ce1fb532a08d59e7521d935fc25099d3821b79ba
- [ ] `GET /v1/openapi.json` описывает `filter_id`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` exit 0 · mac - · e3f330f62c91fffadecdc71a061b8061befaefd0
  - evidence: review pass · PR #152 · - - · ce1fb532a08d59e7521d935fc25099d3821b79ba
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47204182447 · ci - · ce1fb532a08d59e7521d935fc25099d3821b79ba

Проверка: max-review и линза безопасности (`security`) — охват сделок и контактов ключа, видимость фильтров.

## Результат

- Мутант пункта 7 (проверен один раз, 2026-12-03): в `readFilterId` (`apps/api/src/contacts/list.ts`) фильтр читался по id без `findVisibleFilter`, то есть без проверки видимости — падают 5 тестов чужого личного фильтра в `apps/api/src/deals/filter-id.test.ts` и `apps/api/src/contacts/filter-id.test.ts` (`expected 200 to be 404`): ключу, администратору и коллеге, личный фильтр другого ключа, счётчик, итоги, агрегаты и выгрузка, `/v1/contacts` и `/v1/contacts/list`. Тесты изоляции проектов при этом зелёные — проект ограничивает row-level security. Код восстановлен.
- Решено без владельца: `filter_id` вместе с `phone`/`email` (`GET /v1/contacts`) или `name` (`GET /v1/organizations`) — `400` с путём `filter_id`, а не пересечение условий.
- Решено без владельца, согласовано на раннем обзоре: `GET /v1/contacts?filter_id=` отдаёт контакты в форме карточки (как поиск по телефону), новые сверху (`createdAt` по убыванию), `outOfScope` — `null`; `unavailableConditions` в ответе есть только при `filter_id` (число, может быть 0); условие по статусу снимает умолчание `open` и для дерева в `filter=`, не только для `filter_id` (`spec.md`, «Статус»); «я» в сохранённом фильтре у ключа — `400`.
- Общий разбор `filter_id` — `readFilterId`, `savedListFilter`, `bothFilters` в `apps/api/src/contacts/list.ts`; сделки (`deals/board.ts`) и организации (`organizations/list.ts`) берут его оттуда.
- `/v1/deals/count`, `/totals` и `/export.csv` по-прежнему только для сессии (без отметки ключа): `filter_id` в них работает для пользователя.
