# Фильтры задач: условия по задаче, сделке, контакту и организации, filter_id в /v1/tasks, тип tasks в /v1/filters

Type: task
Status: claimed 2026-12-04T13:31Z
Branch: crm-filters/17
Risk: high
Blocked by: 03, 04, 15, 16
Source: решения владельца 2026-12-03 (ответ на вопросы спецификации 6 — у списка задач то же меню «Фільтр» с сохранёнными фильтрами задач); .scratch/crm-filters/spec.md («Язык условий» — «Фильтры задач», «API»); docs/research/pipedrive-filters.md («Задачи»); .scratch/crm-tasks/spec.md («Модель данных», «API и события», «Права»); после `crm-tasks/04` (API `/v1/tasks`, список ответственных) — номер другого эпика в Blocked by не читается, см. spec.md, первый абзац; после 15 — оба правят `packages/shared/src/filters/**` и `compile.ts`

## Что сделать

1. Язык условий `packages/shared/src/filters/**`: сущность `tasks` — `FILTER_FIELDS.tasks`: тип, тема, ответственный (с `in_team`), начало, конец, важность, занятость, выполнена, дата выполнения, результат, автор, создана, сделка, организация (`.scratch/crm-tasks/spec.md`, «Модель данных»); поля связанных записей `deal.<поле>` (все поля фильтра сделок, кроме условий по задачам), `contact.<поле>` (любой контакт задачи — `task_contact`), `organization.<поле>`. Операторы — тикета 02, относительные даты — тикета 13 (без `rotting` у полей задачи; у `deal.updatedAt` — можно).
2. Компилятор — `apps/api/src/filters/compile.ts` (или новый `apps/api/src/filters/tasks.ts`): условия по сделке, контакту и организации — подзапросами `exists`, переиспользуя компиляцию тикетов 03 и 16. Условие по сделке вне охвата сделок смотрящего отвечает только «да/нет» про задачу, сделку не раскрывает.
3. `GET /v1/tasks` (`apps/api/src/tasks/**`, `crm-tasks/04`): параметры `filter=` и `filter_id=`; вместе с прежними фильтрами списка (`from`, `to`, `owner`, `type`, …) — через «І»; охват задач роли (`apps/api/src/tasks/scope.ts`) применяется всегда; ответ несёт `unavailableConditions`. Ошибки — как у `filter_id` сделок (`FILTER_NOT_FOUND`, `FILTER_TYPE_MISMATCH`). OpenAPI — описание параметров.
4. `/v1/filters` (`apps/api/src/saved-filters/**`, тикет 04): `type=tasks`; нужное право — «смотреть» задачи; «Власники» вкладки задач — `GET /v1/tasks/owners?for=filter` (`crm-tasks/04`), человек во «Обране» для задач — из этого списка. `packages/shared/src/saved-filters/**` — тип `tasks`.

## Where in code

- `packages/shared/src/filters/**`
- `apps/api/src/filters/**` (`compile.ts`, `custom.ts`, новый `tasks.ts` при необходимости)
- `apps/api/src/tasks/**` — только список задач: `filter`, `filter_id`, OpenAPI
- `apps/api/src/saved-filters/**`, `packages/shared/src/saved-filters/**` — тип `tasks`
- тесты рядом; тест ключа — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест условий на embedded PostgreSQL: «Тип = Передзвонити І Угода: етап = …», «Контакт: мова = uk», «Організація: назва містить …», «Дата виконання — минулий тиждень» дают верные задачи.
- [ ] Тест охвата: менеджер с охватом задач «свои» с общим фильтром задач получает только свои задачи; условие по сделке вне охвата сделок не раскрывает сделку (ни название, ни id в ответе).
- [ ] Тест ключом API: `GET /v1/filters?type=tasks`, `POST /v1/filters` с `type=tasks`, `GET /v1/tasks?filter_id=` — те же задачи, что у сессии администратора; фильтр сделок в `/v1/tasks` — `422 FILTER_TYPE_MISMATCH`; чужой личный — `404`.
- [ ] Тест изоляции: фильтр задач проекта A в контексте B — `404`; условие по сделке не видит сделок другого проекта.
- [ ] Тест красный на мутанте: если `GET /v1/tasks?filter_id=` не применяет охват задач, тест охвата падает (проверено один раз, результат в «Результат»).
- [ ] `GET /v1/openapi.json` описывает `filter`, `filter_id` у `/v1/tasks` и `type=tasks` у `/v1/filters`.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — охват задач и сделок, видимость фильтров.

## Результат
