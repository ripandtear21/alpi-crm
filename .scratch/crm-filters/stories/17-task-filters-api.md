# Code story — crm-filters 17: Фильтры задач: условия по задаче, сделке, контакту и организации, filter_id в /v1/tasks, тип tasks в /v1/filters

Kind: pr · Epic: crm-filters · Ticket: 17 · PR: - · Language: ru

## 1. Что было не так

Список задач (`GET /v1/tasks`) умел только прежние фильтры списка: период, ответственный, тип, сделка, контакт, организация. Язык условий фильтров знал три сущности — сделки, контакты и организации. `/v1/filters` с `type=tasks` отвечал `422 FILTER_TYPE_UNSUPPORTED`. Поэтому сохранить фильтр задач вида «Тип = Передзвонити І Угода: етап = …» было нельзя. Применить такое условие к списку задач — тоже.
- Требование: [Что сделать](../issues/17-task-filters-api.md#что-сделать), [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22), [API](../spec.md#api-тикеты-04-05-17)

## 2. Поля фильтра задач — свои поля и три префикса связанных записей

Code: `packages/shared/src/filters/index.ts:358-367` · key lines: 359, 362, 364, 365
```ts
  tasks: {
    ...TASK_RECORD_FIELDS,
    // Поля сделки задачи: верно, если сделка задачи в охвате чтения сделок того, кто смотрит, и
    // подходит под условие; сделка вне охвата — как сделки нет (apps/api/src/filters/compile.ts).
    ...prefixed('deal', { ...DEAL_RECORD_FIELDS, product: DEAL_PRODUCT_FIELD }),
    // Любой контакт задачи (`task_contact`) и организация задачи — поля их списков.
    ...prefixed('contact', CONTACT_FILTER_FIELDS),
    ...prefixed('organization', ORGANIZATION_FILTER_FIELDS),
  },
} as const satisfies Record<ConditionEntity, Record<string, FilterFieldSpec>>
```
- Что делает: фильтр задач принимает поля самой задачи (тип, тема, ответственный, начало, конец, важность, занятость, выполнена, дата выполнения, результат, автор, создана, сделка, организация, контакт), поля её сделки под `deal.`, любого её контакта под `contact.` и её организации под `organization.`. Списки полей сделки, контакта и организации те же, что у их собственных фильтров. Новых операторов нет. У `deal.` нет условий по задачам сделки (`nextTask`, счётчики задач) и вложенных префиксов: в `DEAL_RECORD_FIELDS` их нет.
- Почему здесь: тикет называет `packages/shared/src/filters/**` и перечисляет поля (пункт 1). Исключение условий по задачам у `deal.` — тоже из тикета («все поля фильтра сделок, кроме условий по задачам»). Почему нет вложенных префиксов (`deal.contact.*`) — не записано; решение (г) раннего обзора.
- Без него: `parseFilter('tasks', …)` нечем проверить, и фильтр задач нельзя ни сохранить, ни применить.
- Требование: [Что сделать, пункт 1](../issues/17-task-filters-api.md#что-сделать)
- Риски и пробелы test-ов: своих пользовательских полей у задачи нет — `custom.x` в фильтре задач даёт 400 «неизвестное поле», а не 422 (решение (з)). Если у задач появятся пользовательские поля, `CUSTOM_FIELD_VIAS.tasks` и этот список придётся расширить.

## 3. Строки связанной записи задачи — подзапрос `exists`

Code: `apps/api/src/filters/compile.ts:550-567` · key lines: 553, 557, 558, 564
```ts
const RECORD_ROWS: { [E in RecordOwner]: Partial<Record<FieldEntity, RawBuilder<unknown>>> } = {
  deals: { contact: RELATED_ROWS.contact, organization: RELATED_ROWS.organization },
  tasks: {
    // Сделка задачи не в корзине и не слита — под именем своей таблицы.
    deal: sql`from deal
      where deal.project_id = task.project_id and deal.id = task.deal_id
        and deal.deleted_at is null and deal.merged_into_id is null`,
    // Люди задачи (task_contact) не в корзине — под именем таблицы контактов.
    contact: sql`from task_contact tc
      join contact on contact.project_id = tc.project_id and contact.id = tc.contact_id
      where tc.project_id = task.project_id and tc.task_id = task.id
        and contact.deleted_at is null`,
    organization: sql`from organization
      where organization.project_id = task.project_id and organization.id = task.organization_id
        and organization.deleted_at is null`,
  },
}

```
- Что делает: для каждого префикса задаёт, откуда брать строки связанной записи: сделка задачи (не в корзине и не слита), люди задачи через `task_contact` (контакт не в корзине) и организация задачи. Условие по полю связанной записи компилируется как условие её собственного списка внутри `exists (select 1 <строки> and …)`.
- Почему здесь: тикет требует подзапросы `exists` с переиспользованием компиляции тикетов 03 и 16 (пункт 2); `RELATED_ROWS` сделки (тикет 16) остался как был.
- Без него: условие по сделке, контакту или организации задачи пришлось бы писать вторым компилятором.
- Требование: [Что сделать, пункт 2](../issues/17-task-filters-api.md#что-сделать)
- Риски и пробелы test-ов: «Контакт» — любой из людей задачи. Задача с двумя контактами подходит под «Контакт: мова = uk», если uk хотя бы у одного. Тест «Контакт: мова = uk» в `apps/api/src/filters/tasks.test.ts` проверяет такой случай.

## 4. Сделка и контакт вне охвата — как их нет

Code: `apps/api/src/filters/compile.ts:633-648` · key lines: 634, 635, 636, 642, 643, 648
```ts
  // Контакт и сделка вне охвата не отвечают ни одним оператором, и «порожньо» тоже.
  if (via === 'contact' || via === 'deal') {
    const scope = via === 'contact' ? contactScopeSql(viewer) : dealScopeSql(viewer)
    return exists(sql<SqlBool>`(${scope} and ${inner(condition.op)})`)
  }
  // Организация: охвата нет, но без права смотреть организации — ни одной сделки при любом
  // операторе, и «порожньо» тоже: иначе перебор по счётчику восстановил бы адрес или поле
  // организации, которую роль не видит. Прав не передано — так же (закрыто по умолчанию).
  const role = viewer.tasks
  const visible =
    role && relatedRecordVisible(role.permissions, via) ? sql<SqlBool>`true` : sql<SqlBool>`false`
  const own =
    condition.op === 'empty'
      ? sql<SqlBool>`(not ${exists(inner('not_empty'))})`
      : exists(inner(condition.op))
  return sql<SqlBool>`(${visible} and ${own})`
```
- Что делает: условия `deal.*` и `contact.*` смотрят только сделки и контакты в охвате чтения того, кто смотрит, и только при праве смотреть эту сущность. Охват проверяется внутри `exists`, поэтому сделка вне охвата не подходит ни под один оператор, даже под «не …» и «порожньо». Организация охвата не имеет. Без права смотреть организации условие `organization.*` ложно при любом операторе.
- Почему здесь: тикет требует, чтобы условие по сделке вне охвата отвечало только «да/нет» про задачу и не раскрывало сделку (пункт 2). Правило для контакта и организации — правило тикета 16, его указал рецензент ранней проверки. Что сделка вне охвата не подходит и под «не …» — решение (а), решено без владельца, подтвердить.
- Без него: менеджер с охватом сделок «свои» перебором условий `deal.title contains …` по чужим сделкам узнал бы их названия и этапы — по тому, какие задачи находятся.
- Требование: [Что сделать, пункт 2](../issues/17-task-filters-api.md#что-сделать), [Done when, тест охвата](../issues/17-task-filters-api.md#done-when)
- Риски и пробелы test-ов: охват сделки считает `dealInScope` по владельцу сделки (`deal.owner_id`). Если у охвата сделок появится второе основание (например, участники сделки), это место надо обновить вместе с `apps/api/src/deals/scope.ts`. Мутанты, каждый красный: охват сделки — всегда «да»; охват контакта — всегда «да»; право на организации не проверяется.

## 5. Охват задач роли стоит всегда, фильтр добавляется через «І»

Code: `apps/api/src/tasks/list.ts:114-118` · key lines: 118
```ts
  let rows = selectTasks(ctx.db)
    .select(START_KEY.text.as('sort_key'))
    .where('task.project_id', '=', ctx.projectId)
    .where('task.deleted_at', 'is', null)
    .where(taskReadPredicate(ctx))
```
- Что делает: запрос списка задач всегда ограничен охватом чтения задач роли (`taskReadPredicate`). Фильтр из `filter=` и `filter_id` добавляется ниже (`apps/api/src/tasks/list.ts:172`) ещё одним `where`, то есть через «І», как и прежние параметры списка. С `filter_id` нет умолчания «только открытые» (`done=false`, `apps/api/src/tasks/list.ts:150`): сохранённый фильтр работает как сохранён, явный `done` применяется и с ним (решение владельца 2026-12-04 по max-review PR #168).
- Почему здесь: тикет называет `apps/api/src/tasks/**` и требует, чтобы охват задач роли применялся всегда (пункт 3).
- Без него: общий фильтр проекта («Передзвонити») отдал бы менеджеру с охватом «свои» и чужие задачи.
- Требование: [Что сделать, пункт 3](../issues/17-task-filters-api.md#что-сделать), [Done when, мутант](../issues/17-task-filters-api.md#done-when)
- Риски и пробелы test-ов: мутант, проверенный один раз, — `.where(filter ? sql\`true\` : taskReadPredicate(ctx))`; тест «менеджер с охватом задач «свои» и общим фильтром «Передзвонити» — только свои задачи» падает: `expected [ …(4) ] to deeply equal [ …(2) ]`. Умолчание `done`: тест «с filter_id умолчания «только открытые» нет…» красный на четырёх мутантах — умолчание всегда, умолчание по `filter=` вместо `filter_id`, явный `done` не применяется с `filter_id`, умолчания нет вовсе.

## 6. `filter=` и `filter_id` — общий разбор списков

Code: `apps/api/src/filters/tasks.ts:51-69` · key lines: 52, 60, 61, 67, 69
```ts
  const raw = c.req.query('filter')
  const saved = await readFilterId(c, 'tasks', invalid)
  if (!saved.ok) return saved
  if (raw === undefined && saved.value === undefined) return ok(undefined)
  const db = c.get('db')
  const custom = mentionsCustom(raw, saved.value && JSON.stringify(saved.value.filter))
    ? await loadConditionCatalog(db, c.get('access').permissions, 'tasks')
    : []
  // У ключа API «я» нет — ни в filter=, ни в сохранённом фильтре.
  const me = requestAuthor(c.get('actor')).actorId !== null
  const param = readFilterParam('tasks', raw, custom, { me })
  if (!param.ok) {
    return param.unknownCustomField === undefined
      ? invalid(param.path, param.message)
      : refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field: param.unknownCustomField })
  }
  const applied = saved.value && savedListFilter('tasks', saved.value, custom, me, invalid)
  if (applied && !applied.ok) return applied
  const filter = bothFilters(param.filter, applied?.value.filter)
```
- Что делает: читает `filter_id` тем же `readFilterId`, что у контактов и организаций: не UUID — 400, чужой личный или другой проект — 404 `FILTER_NOT_FOUND`, фильтр другой сущности — 422 `FILTER_TYPE_MISMATCH`. Пользовательские поля сделки, контакта и организации загружаются, только если фильтр их упоминает. «Я» доступно пользователю и запрещено ключу API (400). Сохранённый фильтр теряет условия по недоступным роли полям, их число уходит в `unavailableConditions`. Оба фильтра соединяются через «І».
- Почему здесь: рецензент ранней проверки разрешил расширить `readFilterId` и `savedListFilter` в `apps/api/src/contacts/list.ts` до `ConditionEntity` и переиспользовать их вместо копии.
- Без него: ошибки `filter_id` у задач расходились бы с ошибками у сделок, а тикет требует те же коды (пункт 3).
- Требование: [Что сделать, пункт 3](../issues/17-task-filters-api.md#что-сделать)
- Риски и пробелы test-ов: мутант «я» у ключа разрешено — красный (тест ««я» в сохранённом фильтре: у ключа — 400…»).

## 7. «Обране» задач — люди из «Власники» задач

Code: `apps/api/src/saved-filters/routes.ts:237-245` · key lines: 242, 243
```ts
async function ownersOf(
  req: FilterRequest,
  c: Ctx,
  type: SavedFilterType = 'deals',
): Promise<FavoriteTarget[]> {
  if (type === 'tasks') return taskOwners(await taskContext(c), 'filter')
  if (!can(req.access.permissions, 'deals', 'view')) return []
  return dealOwners(await dealContext(c))
}
```
- Что делает: для `type=tasks` список людей, которых можно добавить в «Обране» и отдать в нём, — `GET /v1/tasks/owners?for=filter`: участники, чьи задачи роль видит. Для остальных типов — ответственные сделок, как прежде. `PUT /v1/filter-favorites/users/:id` принимает необязательный `?type=tasks`; без него — сделки.
- Почему здесь: тикет называет этот источник (пункт 4). Необязательный `?type` у `PUT` — решение (б), решено без владельца, подтвердить.
- Без него: в «Обране» задач можно было бы положить человека, чьих задач роль не видит, — или нельзя было бы положить того, кого видно только в задачах.
- Требование: [Что сделать, пункт 4](../issues/17-task-filters-api.md#что-сделать)
- Риски и пробелы test-ов: мутант (`type === 'tasks'` никогда не верно) — красный в `apps/api/src/saved-filters/favorites.test.ts`.

## 8. Что сознательно не меняли

- Экран «Задачі» и меню «Фільтр» для задач — интерфейс не трогали; это другие тикеты эпика.
- ADR 0007 (относительные даты) не дополнен описанием префикса `deal.` у фильтра задач — ADR ведёт оркестратор.
- Миграций нет: подзапросы идут по существующим таблицам `deal`, `task_contact`, `contact`, `organization`.

## 9. Как проверено

- `pnpm vitest run apps/api/src/filters/tasks.test.ts` — exit 0, 10 passed; `pnpm vitest run packages/shared/src/filters packages/shared/src/saved-filters` — exit 0.
- `pnpm vitest run apps/api/src/tasks apps/api/src/saved-filters …` — 199 из 200; единственный упавший — таймаут 30 с в `apps/api/src/tasks/bulk.test.ts` под нагрузкой, отдельно — exit 0, 14 passed.
- `pnpm vitest run apps/api/src/filters apps/api/src/deals/filter-id.test.ts` — exit 0, 115 passed; `pnpm vitest run apps/api/src/contacts` — exit 0, 50 passed.
- `pnpm lint`, `pnpm typecheck` — exit 0; gate fast — exit 0, `[gate] green (fast)`.
- Шесть мутантов — все красные (шаги 4–7).

## Проверить себя

1. Менеджер видит только свои сделки. Найдёт ли условие «Угода: назва — порожньо» его задачу, привязанную к чужой сделке?
   - Ответ: нет. Охват сделки проверяется внутри `exists`, и сделка вне охвата для условия — как её нет при любом операторе.
   - Строки: `apps/api/src/filters/compile.ts:634-637`
2. Почему сохранённый фильтр проекта не может отдать менеджеру чужие задачи, даже если в нём нет условия по ответственному?
   - Ответ: охват чтения задач роли стоит в запросе списка всегда, а фильтр добавляется к нему через «І» — он только сужает список.
   - Строки: `apps/api/src/tasks/list.ts:118`, `apps/api/src/tasks/list.ts:172`
3. Откуда берётся человек во «Обране» вкладки задач и что будет, если клиент не передаст `type` в `PUT`?
   - Ответ: из участников, чьи задачи роль видит (`taskOwners(…, 'filter')`); без `type` — как раньше, из ответственных сделок.
   - Строки: `apps/api/src/saved-filters/routes.ts:242-244`, `apps/api/src/saved-filters/routes.ts:251-253`

## 10. Что нашёл review и что осталось

> NARROW: VERIFIED — находка max-review исправлена: apps/api/src/tasks/list.ts:150 — с filter_id умолчание done=false не добавляется, явный done применяется всегда, без filter_id поведение прежнее; один путь для ключа и сессии (tasks.ts:483); openapi.ts:176 и spec.md:186 описывают это. Тест filter-id.test.ts:366-410 (ключ и сессия) краснеет на обоих мутантах строки 150; 14/14, lint и typecheck — код 0. Веб-клиент не затронут (tasks-screen-api.ts:86).
> Review depth: narrow — решение владельца 2026-12-04
> Review tokens: 45644
> Не проверено: мутанты compile.ts:643, tasks.ts:60, routes.ts:242, contactScopeSql → true не повторялись; apps/api/src/tasks/bulk.test.ts (таймаут при общем прогоне у исполнителя) не запускался.

Code: `apps/api/src/tasks/list.ts:150-150` · key lines: 150

```ts
  const done = query.done ?? (query.filter_id === undefined ? 'false' : 'all')
```
