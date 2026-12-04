# Фильтры задач: условия по задаче, сделке, контакту и организации, filter_id в /v1/tasks, тип tasks в /v1/filters

Type: task
Status: done 2026-12-04T16:14Z
PR: #168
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
  - evidence: test-run pass · pnpm vitest run apps/api/src/filters/tasks.test.ts packages/shared/src/filters/tasks.test.ts exit 0 (10 и 6 passed) · mac - · d745a6b
  - evidence: review pass · PR #168 · - - · 3a04fea6b0253d3b970fbf146efd13115635a264
- [ ] Тест охвата: менеджер с охватом задач «свои» с общим фильтром задач получает только свои задачи; условие по сделке вне охвата сделок не раскрывает сделку (ни название, ни id в ответе).
  - evidence: test-run pass · pnpm vitest run apps/api/src/tasks/filter-id.test.ts apps/api/src/filters/tasks.test.ts exit 0 — «охват задач роли фильтр не расширяет», «сделка вне охвата сделок смотрящего» · mac - · d745a6b
  - evidence: review pass · PR #168 · - - · 3a04fea6b0253d3b970fbf146efd13115635a264
- [ ] Тест ключом API: `GET /v1/filters?type=tasks`, `POST /v1/filters` с `type=tasks`, `GET /v1/tasks?filter_id=` — те же задачи, что у сессии администратора; фильтр сделок в `/v1/tasks` — `422 FILTER_TYPE_MISMATCH`; чужой личный — `404`.
  - evidence: test-run pass · pnpm vitest run apps/api/src/tasks/filter-id.test.ts apps/api/src/saved-filters/api-key.test.ts exit 0 — «ключ API и сессия», «фильтр сделок в /v1/tasks — 422», «чужой личный фильтр — 404» · mac - · d745a6b
  - evidence: review pass · PR #168 · - - · 3a04fea6b0253d3b970fbf146efd13115635a264
- [ ] Тест изоляции: фильтр задач проекта A в контексте B — `404`; условие по сделке не видит сделок другого проекта.
  - evidence: test-run pass · pnpm vitest run apps/api/src/tasks/filter-id.test.ts apps/api/src/filters/tasks.test.ts exit 0 — «изоляция проектов» в обоих файлах · mac - · d745a6b
  - evidence: review pass · PR #168 · - - · 3a04fea6b0253d3b970fbf146efd13115635a264
- [ ] Тест красный на мутанте: если `GET /v1/tasks?filter_id=` не применяет охват задач, тест охвата падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · pnpm vitest run apps/api/src/tasks/filter-id.test.ts exit 1 на мутанте tasks/list.ts:117 (без taskReadPredicate при фильтре): expected [ …(4) ] to deeply equal [ …(2) ]; exit 0 после возврата · mac - · d745a6b
  - evidence: review pass · PR #168 · - - · 3a04fea6b0253d3b970fbf146efd13115635a264
- [ ] `GET /v1/openapi.json` описывает `filter`, `filter_id` у `/v1/tasks` и `type=tasks` у `/v1/filters`.
  - evidence: test-run pass · pnpm vitest run apps/api/src/tasks/filter-id.test.ts exit 0 — «описывает filter и filter_id у /tasks и type=tasks у /filters» · mac - · d745a6b
  - evidence: review pass · PR #168 · - - · 3a04fea6b0253d3b970fbf146efd13115635a264
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47371785943 · ci - · 3a04fea6b0253d3b970fbf146efd13115635a264

Проверка: max-review и линза безопасности (`security`) — охват задач и сделок, видимость фильтров.

## Результат

Решения по ранней проверке, 2026-12-04 (рецензент принял; (а) и (б) — решено без владельца, подтвердить):

- (а) Условия `deal.*` видят сделку задачи только в охвате чтения сделок того, кто смотрит, и только с правом смотреть сделки (`apps/api/src/filters/compile.ts`, `dealScopeSql`). Сделка вне охвата для условия — как её нет при любом операторе, «не …» и «порожньо» тоже; ответ отдаёт задачи, сделку не раскрывает. Тесты — `apps/api/src/filters/tasks.test.ts`, «сделка вне охвата сделок смотрящего», и `apps/api/src/tasks/filter-id.test.ts`, «условие по сделке вне охвата сделок не раскрывает сделку…». Решено без владельца — подтвердить.
- (б) Человек во «Обране» для задач — из `GET /v1/tasks/owners?for=filter` (охват чтения задач роли). `PUT /v1/filter-favorites/users/:id` принимает необязательный `?type=tasks`; без него — ответственные сделок, как прежде. Тест — `apps/api/src/saved-filters/favorites.test.ts`, «человек во «Обране» задач…». Решено без владельца — подтвердить.
- (в) Поле «Контакт» задачи — люди задачи (`task_contact`), как связь сделки с продуктом, без проверки охвата контактов: `contactIds` и так есть в ответе `/v1/tasks`.
- (г) `deal.<поле>` — собственные поля сделки и `deal.product`; условий по задачам сделки (`nextTask`, `nextTaskDate`, `lastTaskDate`, счётчики задач) и вложенных префиксов нет.
- (д) Без права «задачи: смотреть» `/v1/filters?type=tasks` — 403.
- (е) `contact.*` проверяет только людей задачи в охвате чтения контактов того, кто смотрит; `organization.*` без права смотреть организации ложно при любом операторе — правило тикета 16. Тесты — `apps/api/src/filters/tasks.test.ts`, «контакт и организация вне охвата смотрящего».
- (ж) «Час неактивності» (`rotting`) в фильтре задач — только у дат сделки (`deal.<дата>`, `deal.custom.<дата>`); у полей задачи — 400.
- (з) Своих пользовательских полей у задач нет: `custom.x` в фильтре задач — 400 «неизвестное поле».
- Код ошибки `FILTER_TYPE_UNSUPPORTED` больше не нужен: убран из `packages/shared/src/saved-filters/index.ts`, `type=tasks` в `/v1/filters` работает.

Мутант (проверено один раз, 2026-12-04): в `apps/api/src/tasks/list.ts` охват чтения задач не ставится, если есть фильтр (`.where(filter ? sql\`true\` : taskReadPredicate(ctx))`). Тест `apps/api/src/tasks/filter-id.test.ts`, «менеджер с охватом задач «свои» и общим фильтром «Передзвонити» — только свои задачи», падает: `expected [ …(4) ] to deeply equal [ …(2) ]` — менеджер получил и чужие задачи. После возврата кода тест зелёный. Другие мутанты, каждый красный: охват сделок в `deal.*` всегда «да»; охват контактов в `contact.*` всегда «да»; проверка права у `organization.*` убрана; «я» у ключа API разрешено; «Обране» задач берёт ответственных сделок.

Возможно, нужно дополнение ADR 0007 — префикс `deal.` и поля задачи в фильтре задач (ADR ведёт оркестратор).

- max-review (PR #168) — REJECTED, Act on: [med] `apps/api/src/tasks/list.ts:147-148` — умолчание `done=false` действует и при `filter_id`; фильтр по выполненным задачам без `done=all` возвращает пустой список. У сделок умолчание снимается условием статуса в фильтре (crm-filters/05); для задач решения нет.
- Вопрос владельцу: (а) как у сделок — снять умолчание при условии по done/doneAt/result, узкий раунд с тестом через /v1/tasks (рекомендация); (б) оставить и задокументировать «нужен done=all»; (в) слить как есть, находка в долг.
- Решение владельца 2026-12-04: с сохранённым фильтром (filter_id) умолчание «только невыполненные» (done=false) не добавлять — фильтр работает как сохранён, как у сделок со статусом; с тестом. Узкий раунд разрешён.
- Узкий раунд, 2026-12-04: `apps/api/src/tasks/list.ts:150` — `done` по умолчанию `false` только без `filter_id`; с `filter_id` умолчания нет, явный `done` применяется. Тест через `GET /v1/tasks` — `apps/api/src/tasks/filter-id.test.ts`, «с filter_id умолчания «только открытые» нет; без filter_id и с явным done=false — есть» (ключом и сессией администратора). Мутанты, каждый красный: умолчание всегда (`expected [] to deeply equal [ Array(1) ]`); умолчание по `filter=` вместо `filter_id`; явный `done` не применяется с `filter_id`; умолчания нет вовсе. OpenAPI (`done`) и `spec.md` («Выполненные задачи» в разделе API) обновлены. Веб-клиент (`apps/web/src/routes/tasks/tasks-screen-api.ts:86`) всегда передаёт `done` явно и не передаёт `filter_id` — не затронут.
