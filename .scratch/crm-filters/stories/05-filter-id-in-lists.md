# Code story — crm-filters 05: filter_id в /v1/deals, /v1/contacts, /v1/organizations и статус по умолчанию по фильтру

Kind: pr · Epic: crm-filters · Ticket: 05 · PR: - · Language: ru

## 1. Что было не так

Списки `/v1/deals`, `/v1/contacts/list` и `/v1/organizations/list` принимали только дерево условий в `filter=`. Сохранённый фильтр (тикет 04, `/v1/filters`) внешняя автоматизация применить не могла, хотя в Pipedrive делала это через `GET /v1/deals?filter_id=`. `GET /v1/contacts` у ключа требовал `phone` или `email`, `GET /v1/organizations` — `name`. Список контактов и организаций брал автора из сессии (`c.get('session')`), поэтому у ключа он не работал бы. Статус по умолчанию был `open` всегда, даже когда фильтр сам выбирал «Програно».
- Требование: [Что сделать](../issues/05-filter-id-in-lists.md#что-сделать), [API](../spec.md#api-тикеты-04-05-17)

## 2. Загрузка фильтра: только видимый тому, кто спрашивает, и только своей сущности

Code: `apps/api/src/contacts/list.ts:95-108` · key lines: 102, 104, 105, 106
```ts
export async function readFilterId<C extends string>(
  c: Ctx,
  entity: FilterEntity,
  invalid: (path: string, message?: string) => Refusal<C>,
): Promise<Outcome<SavedFilterRow | undefined, C | FilterIdErrorCode>> {
  const raw = c.req.query('filter_id')
  if (raw === undefined) return ok(undefined)
  if (!UUID.test(raw)) return invalid('filter_id')
  const db = c.get('db')
  const row = await findVisibleFilter(db, await savedFilterViewer(db, c.get('actor')), raw)
  if (!row) return refuse(404, 'FILTER_NOT_FOUND')
  if (row.entity !== entity) return refuse(422, 'FILTER_TYPE_MISMATCH')
  return ok(row)
}
```
- Что делает: читает `filter_id` для сделок, контактов и организаций. Не UUID — 400 своего списка с путём `filter_id`. Фильтр ищет `findVisibleFilter` тикета 04 по смотрящему из `c.get('actor')`: пользователь видит фильтры проекта, свои и своей команды, ключ — фильтры проекта и свои. Невидимый и несуществующий отвечают одинаково — `404 FILTER_NOT_FOUND`. Фильтр другой сущности — `422 FILTER_TYPE_MISMATCH`.
- Почему здесь: тикет требует загрузку «функцией тикета 04» (пункт 1), а `apps/api/src/saved-filters/**` — только импорт. Тикет называет `apps/api/src/contacts/list.ts` среди своих файлов; общий разбор для трёх списков лежит в нём, потому что сделки и организации и так берут отсюда помощники (`contacts/http.ts`). Отдельный файл был бы вне списка тикета.
- Без него: ключ применял бы личный фильтр пользователя, а значит узнавал бы его условия по выдаче.
- Требование: [Done when](../issues/05-filter-id-in-lists.md#done-when), пункты 3, 6, 7
- Риски и пробелы test-ов: мутант «фильтр читается по id без `findVisibleFilter`» даёт 5 красных тестов чужого личного фильтра (пункт 7). Изоляцию проектов держит row-level security, поэтому тесты изоляции под этим мутантом зелёные.

## 3. Условия фильтра для этого смотрящего: скрытые поля не применяются, «я» у ключа — 400

Code: `apps/api/src/contacts/list.ts:114-137` · key lines: 121, 123, 125, 136
```ts
export function savedListFilter<C extends string>(
  entity: FilterEntity,
  row: Pick<SavedFilterRow, 'filter'>,
  custom: readonly CatalogField[],
  me: boolean,
  invalid: (path: string, message?: string) => Refusal<C>,
): Outcome<SavedListFilter, C> {
  const applied = withoutUnavailable(row.filter as FilterGroup, custom)
  // Фильтр проверен при сохранении, но поля и их варианты с тех пор могли измениться.
  const parsed = parseFilter(entity, applied.filter, custom)
  if (!parsed.ok) return invalid('filter_id', parsed.error.message)
  if (!me && pathOfMe(entity, parsed.filter, custom) !== null) {
    return invalid('filter_id', 'значения «я» у ключа API нет')
  }
  return ok({ filter: parsed.filter, unavailableConditions: applied.removed })
}

/** Фильтр `filter=` и сохранённый фильтр через «І»; нет ни одного — undefined. */
export function bothFilters(
  param: FilterGroup | undefined,
  saved: FilterGroup | undefined,
): FilterGroup | undefined {
  return param && saved ? { and: [saved, param] } : (param ?? saved)
}
```
- Что делает: убирает условия по пользовательским полям вне каталога смотрящего (скрыто от роли, в архиве, удалено) и считает их — это `unavailableConditions` ответа. Остаток заново проходит `parseFilter`. «Я» у ключа — 400. `bothFilters` соединяет сохранённый фильтр и `filter=` через «І».
- Почему здесь: spec.md, «API»: условие по полю, недоступному роли, не применяется, ответ несёт `unavailableConditions`, как у экрана (`withoutUnavailable`); условия с «я» у ключа — 400; `filter_id` и `filter=` — через «І». Почему фильтр проверяется заново — не записано в тикете: так решено в коде (комментарий строки 122).
- Без него: ключ без доступа к группе полей получил бы `422 CUSTOM_FIELD_UNKNOWN` на чужом общем фильтре. Или фильтр по скрытому полю отбирал бы записи по значению, которого ключ не видит.
- Требование: [API](../spec.md#api-тикеты-04-05-17), [Done when](../issues/05-filter-id-in-lists.md#done-when), пункт 1
- Риски и пробелы test-ов: мутанты «без `withoutUnavailable`», «без проверки „я“» и «`filter=` отброшен» красные. Пустая после удаления группа `or` в базе — «истина»: такой фильтр отдаёт всё в охвате роли, как и на экране. Отдельного теста на это нет.

## 4. Сделки: сохранённый фильтр в общем разборе, статус по умолчанию — по фильтру

Code: `apps/api/src/deals/board.ts:243-267` · key lines: 244, 246, 257, 260, 261, 262, 263
```ts
  // Сохранённый фильтр (тикет crm-filters/05): видимый автору запроса, фильтр сделок.
  const saved = await readFilterId(c, 'deals', invalid)
  if (!saved.ok) return saved
  const custom = await dealCatalog(c, ctx, saved.value && JSON.stringify(saved.value.filter))
  // У ключа API (actorId null) «я» нет — ни в owner=, ни в filter=, ни в сохранённом фильтре
  // (тикет crm-api/03).
  const me = ctx.actorId !== null
  const filter = readFilterParam('deals', c.req.query('filter'), custom, { me })
  if (!filter.ok) {
    if (filter.unknownCustomField !== undefined) return unknownField(filter.unknownCustomField)
    return invalid(filter.path, filter.message)
  }
  const applied = saved.value && savedListFilter('deals', saved.value, custom, me, invalid)
  if (applied && !applied.ok) return applied
  const combined = bothFilters(filter.filter, applied?.value.filter)
  // Условие по статусу в фильтре снимает умолчание open (spec.md, «Статус»); status= в
  // запросе сильнее фильтра.
  const status =
    rawStatus !== undefined || combined === undefined || !mentionsField(combined, 'status')
      ? explicitStatus
      : 'any'
  const timezone = await projectTimezone(ctx.db, ctx.projectId)
  const filters: DealFilters = { status, archived, custom, timezone }
  if (combined !== undefined) filters.filter = combined
  if (applied) filters.unavailableConditions = applied.value.unavailableConditions
```
- Что делает: `readFilters` — один разбор для выдачи, счётчика, итогов, агрегатов канбана и выгрузки CSV. Каталог пользовательских полей читается и тогда, когда их упоминает только сохранённый фильтр. Если `status` не передан, а в общем фильтре есть условие по статусу, умолчание — `any`, иначе прежнее `open`. Охват остаётся в `dealsWhere` (`dealInScope`), фильтр его не трогает.
- Почему здесь: тикет называет `readFilters` в `board.ts` и строку умолчания статуса (пункты 1, 2). Условие по статусу снимает умолчание и для `filter=`: так написано в spec.md, «Статус».
- Без него: «Усі програні» без `status=any` отдавали бы пустой список. Счётчик и колонки канбана не совпадали бы с выдачей.
- Требование: [Done when](../issues/05-filter-id-in-lists.md#done-when), пункты 1, 2, 4
- Риски и пробелы test-ов: мутант «умолчание всегда open» даёт 10 красных тестов. Старые тесты `crm-api` (`deals/api-key.test.ts`, `deals/board.test.ts`) зелёные без изменений. Экран списка шлёт `status=any` сам, так что для него ничего не меняется. Канбан с условием по статусу теперь показывает выигранные и проигранные — так требует spec.md.

## 5. Контакты ключом: страница списка в форме карточки, только в охвате

Code: `apps/api/src/contacts/contacts.ts:935-948` · key lines: 939, 941, 944
```ts
async function contactsByFilter(
  ctx: ContactContext,
  c: Ctx,
): Promise<Result<ContactSearchPage & { unavailableConditions?: number }>> {
  const query = await readContactListQuery(c)
  if (!query.ok) return query
  const page = await contactListRows({ ...ctx, scope: ctx.scope.read }, query.value)
  return ok(
    withUnavailable(
      { data: await contactViews(ctx, page.rows), next_cursor: page.next_cursor, outOfScope: null },
      query.value,
    ),
  )
}
```
- Что делает: `GET /v1/contacts?filter_id=` идёт тем же разбором и запросом, что `/v1/contacts/list`: охват чтения `contactScopePredicate`, курсор, новые сверху. Строки отдаются в форме карточки контакта, как у поиска по телефону. «Чужого клиента» нет: контакт вне охвата просто не попадает в запрос, `outOfScope` — null.
- Почему здесь: тикет называет `searchContactsRoute` и `contacts.ts` (пункт 3). Форма карточки и `outOfScope: null` решены без владельца и приняты на раннем обзоре.
- Без него: ключу пришлось бы перебирать контакты по телефону.
- Требование: [Done when](../issues/05-filter-id-in-lists.md#done-when), пункт 5
- Риски и пробелы test-ов: `filter_id` вместе с `phone`/`email` — 400 (решено без владельца, записано в «Результат»). Мутант без этой проверки красный.

## 6. Автор списка — участник или ключ, а не сессия

Code: `apps/api/src/contacts/list.ts:211-222` · key lines: 213, 217, 219
```ts
export async function contactListContext(c: Ctx): Promise<ContactListContext> {
  const db = c.get('db')
  const actor = c.get('actor')
  return {
    db,
    projectId: c.get('projectId'),
    actorId: requestAuthor(actor).actorId,
    scope: c.get('access').permissions.scopes.contacts.read,
    viewer: await requestViewer(db, actor),
    permissions: c.get('access').permissions,
  }
}
```
- Что делает: смотрящий списка контактов — из `c.get('actor')`. У ключа `actorId` — null («я» нет), охват — `apiKeyViewer`: «свои» контакты ключа — созданные им. Для организаций то же делает `actorOf` (`organizations/list.ts:98`).
- Почему здесь: тикет прямо требует заменить `session` на автора запроса в `list.ts` контактов и организаций (пункты 3, 4).
- Без него: запрос ключа упал бы на `c.get('session')` — у запроса по ключу сессии нет.
- Требование: [Что сделать](../issues/05-filter-id-in-lists.md#что-сделать), пункты 3, 4
- Риски и пробелы test-ов: тест «контакт вне охвата роли ключа в выдачу не попадает» (`contacts/filter-id.test.ts`) — ключ с охватом «свои» видит только свой контакт.

## 7. Что сознательно не меняли

- `/v1/deals/count`, `/totals` и `/export.csv` по-прежнему только для сессии: `filter_id` в них работает для пользователя. Открыть их ключу тикет не просит.
- Обработчик `GET /v1/organizations` лежит в `apps/api/src/organizations/organizations.ts`, а не в `list.ts`. Ветку `filter_id` (около 10 строк) туда добавили по решению оркестратора на раннем обзоре, файл дописан в «Where in code».
- `apps/api/src/saved-filters/**`, `apps/api/src/filters/compile.ts` и `custom.ts` не трогали: первое — только импорт, остальное — файлы тикета 03 той же волны.

## 8. Как проверено

- `pnpm vitest run apps/api/src/deals/filter-id.test.ts apps/api/src/contacts/filter-id.test.ts` — exit 0, 27 тестов.
- `pnpm vitest run apps/api/src/contacts/api-key.test.ts apps/api/src/contacts/contacts.test.ts apps/api/src/deals/api-key.test.ts apps/api/src/deals/board.test.ts apps/api/src/deals/list-actions.test.ts` — exit 0, 94 теста.
- `pnpm vitest run apps/api/src/deals/deals.test.ts apps/api/src/deals/next-task.test.ts apps/api/src/filters/lists.test.ts apps/api/src/acceptance/crm-rates.acceptance.test.ts` — exit 0, 78 тестов.
- Восемь мутантов (видимость; сущность; скрытые поля; «я» у ключа; `filter=` отброшен; умолчание статуса; `filter_id` с `phone`/`email`; `filter_id` с `name`) — каждый даёт exit 1.
- `gate fast` — exit 0 (lint, typecheck).

## Проверить себя

1. Менеджер с охватом «свои» применяет общий фильтр «Усі програні». Почему он не увидит проигранные сделки коллеги, хотя фильтр их выбирает?
   - Ответ: условия фильтра только добавляются в `filters.filter`; охват `dealInScope` в `dealsWhere` применяется всегда, отдельно от фильтра.
   - Строки: `apps/api/src/deals/board.ts:264-266`
2. Ключ передал `filter_id` фильтра «Статус = Програно» и `status=open`. Что он получит и почему?
   - Ответ: пустую выдачу. Умолчание `any` включается, только когда `status` не передан; явный `status=open` сильнее фильтра, и условия складываются через «І».
   - Строки: `apps/api/src/deals/board.ts:260-263`
3. Почему личный фильтр пользователя отвечает ключу 404, а не 403?
   - Ответ: `findVisibleFilter` не находит невидимый фильтр так же, как несуществующий. Поэтому по коду ответа нельзя узнать, что такой фильтр есть.
   - Строки: `apps/api/src/contacts/list.ts:104-105`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] apps/api/src/deals/filter-id.test.ts:393 — нет теста на порядок проверок 404 раньше 422 (невидимый фильтр другой сущности должен давать 404, а не 422); [low] пустая группа «ИЛИ» после удаления скрытых полей (означает «все в охвате») без теста.
> Не проверено локально: contacts/contacts.test.ts и filters/lists.test.ts — таймаут beforeAll 120 с из-за нагрузки машины (на голове ce1fb53 зелёные по CI, запуск 47204182447); deals/list-actions, deals/deals, deals/next-task, crm-rates acceptance — только CI.
> Review depth: low — default: the profile has no review.depth.wave (плюс линза security по требованию тикета)
> Review tokens: 68261 + 78217 = 146478
>
> Не проверено локально: contacts/contacts.test.ts и filters/lists.test.ts — таймаут beforeAll 120 с из-за нагрузки машины (на голове ce1fb53 зелёные по CI, запуск 47204182447); deals/list-actions, deals/deals, deals/next-task, crm-rates acceptance — только CI.

Code: `apps/api/src/deals/filter-id.test.ts:393-393` · key lines: 393

```ts
    it('фильтр контактов в /v1/deals — 422 FILTER_TYPE_MISMATCH', async () => {
```
