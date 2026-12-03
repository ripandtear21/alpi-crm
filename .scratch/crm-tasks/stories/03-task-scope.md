# Code story — crm-tasks 03: Охват задач по ролям: свои, команды, все

Kind: pr · Epic: crm-tasks · Ticket: 03 · PR: - · Language: ru

## 1. Что было не так

Таблица `task` есть (тикет 01), но правила «кто какую задачу видит и меняет» не было. API задач (04), метка следующей задачи (07), список и календарь (09, 10) и уведомления (11) должны брать охват из одного места, иначе каждый тикет напишет своё условие.
- Требование: [Что сделать](../issues/03-task-scope.md#что-сделать), [Права (тикет 03)](../spec.md#права-тикет-03)

## 2. Ответственный в охвате — без общей очереди

Code: `apps/api/src/tasks/scope.ts:39-48` · key lines: 44, 46
```ts
function ownerCovered(ownerId: string, scope: Scope, viewer: Viewer): boolean {
  switch (scope) {
    case 'all':
      return true
    case 'own':
      return viewer.userId !== null && ownerId === viewer.userId
    case 'team':
      return teamScopeIds(viewer).includes(ownerId)
  }
}
```
- Что делает: проверка по уже прочитанной строке: «все» — любой ответственный, «свои» — только сам пользователь, «команда» — сам пользователь и его команда (`teamScopeIds`). У ключа API `userId` null и команды нет — «свои» и «команда» не дают ничего.
- Почему здесь: тикет называет образцы — `deals/scope.ts` (`ownerAllowed`) и `roles/scope.ts` (`teamScopeIds`). `ownerAllowed` сделок пропускает строку без ответственного (общая очередь); у задачи ответственный обязателен (`task.owner_id not null`), поэтому для задач — своя функция без этого исключения.
- Без него: пришлось бы вызывать `ownerAllowed` сделок и полагаться на то, что `owner_id` задачи никогда не null.
- Требование: [Права (тикет 03)](../spec.md#права-тикет-03)
- Риски и пробелы test-ов: каждая ветка проверена тестами `taskInScope` и `taskOwnerAllowed` на пользователях из базы (команда — из `project_member.team_id`).

## 3. Чтение списком: taskReadPredicate

Code: `apps/api/src/tasks/scope.ts:56-62` · key lines: 60, 61
```ts
export function taskReadPredicate(
  ctx: TaskScopeRole,
  owner: RawBuilder<unknown> = sql.ref('task.owner_id'),
): RawBuilder<SqlBool> {
  if (!can(ctx.permissions, 'tasks', 'view')) return sql<SqlBool>`false`
  return ownerInScope(owner, ctx.permissions.scopes.tasks.read, ctx.viewer)
}
```
- Что делает: условие WHERE «ответственный в охвате чтения `tasks`» — тот же `ownerInScope`, что у сделок; id пользователей уходят параметрами запроса. Без права «задачи: смотреть» — `false`, ни одной задачи.
- Почему здесь: тикет, пункт 1. Проверка права внутри модуля — решение исполнителя, записанное в «Результат»: охватом задач будут пользоваться метка на сделке (тикет 07) и уведомления (тикет 11), где `requirePermission('tasks', 'view')` не стоит.
- Без него: роль без права на задачи увидела бы их в метке сделки при охвате «все».
- Требование: [Done when](../issues/03-task-scope.md#done-when), пункты 1 и 4
- Риски и пробелы test-ов: мутант «для `own` — всё» красит 4 теста. Корзину условие не трогает: фильтр `deleted_at` — дело вызывающего.

## 4. Одна задача: чтение и запись отдельно

Code: `apps/api/src/tasks/scope.ts:69-78` · key lines: 74, 76, 77
```ts
export function taskInScope(
  ctx: TaskScopeRole,
  task: { owner_id: string },
  access: TaskAccess,
): boolean {
  if (!can(ctx.permissions, 'tasks', 'view')) return false
  const { read, write } = ctx.permissions.scopes.tasks
  if (!ownerCovered(task.owner_id, read, ctx.viewer)) return false
  return access === 'read' || ownerCovered(task.owner_id, write, ctx.viewer)
}
```
- Что делает: `read` — ответственный в охвате чтения; `write` — в охвате чтения и в охвате записи.
- Почему здесь: спецификация, «Права»: охват отдельно для чтения и записи, как у сделок. Порядок «сначала чтение, потом запись» — как в `merge/deal-core.ts`; то, что запись требует и чтения, — решение исполнителя, записанное в «Результат».
- Без него: роль «читать свои, менять все» могла бы менять задачу, которую не видит.
- Требование: [Done when](../issues/03-task-scope.md#done-when), пункт 1
- Риски и пробелы test-ов: мутанты «без проверки чтения» и «запись без охвата записи» красят тесты. Какой код ответа (404 или 403) — решает тикет 04.

## 5. Кого можно назначить ответственным

Code: `apps/api/src/tasks/scope.ts:85-88` · key lines: 87
```ts
export function taskOwnerAllowed(ctx: TaskScopeRole, ownerId: string): boolean {
  if (!can(ctx.permissions, 'tasks', 'view')) return false
  return ownerCovered(ownerId, ctx.permissions.scopes.tasks.write, ctx.viewer)
}
```
- Что делает: ответственным можно назначить только пользователя в охвате записи задач.
- Почему здесь: спецификация, «Права»: «ответственным можно назначить только пользователя в моём охвате записи задач».
- Без него: менеджер «свои» мог бы отдать задачу коллеге из другой команды.
- Требование: [Done when](../issues/03-task-scope.md#done-when), пункт 2
- Риски и пробелы test-ов: участник ли ответственный и не отключён ли он, функция не проверяет — это валидация тикета 04; база отклонит только не участника (`task_owner_fkey`).

## 6. Привязка к сделке — по охвату сделок

Code: `apps/api/src/tasks/scope.ts:101-116` · key lines: 102, 109, 110, 111, 112, 113
```ts
export async function taskDealLinkAllowed(ctx: TaskScopeContext, dealId: string): Promise<boolean> {
  if (!UUID.test(dealId) || !can(ctx.permissions, 'deals', 'view')) return false
  const { read, write } = ctx.permissions.scopes.deals
  const owner = sql.ref('deal.owner_id')
  const row = await ctx.db
    .selectFrom('deal')
    .select('deal.id')
    .where('deal.id', '=', dealId)
    .where('deal.deleted_at', 'is', null)
    .where('deal.merged_into_id', 'is', null)
    .where(dealInScope(owner, read, ctx.viewer))
    .where(dealInScope(owner, write, ctx.viewer))
    .forShare()
    .executeTakeFirst()
  return row !== undefined
}
```
- Что делает: привязка разрешена, если у роли есть «сделки: смотреть», сделка проекта не в корзине и не слита и она в охвате сделок чтения и записи (сделка общей очереди проходит). Строка блокируется `FOR SHARE`. Чужая, несуществующая и не-uuid сделка дают один ответ — `false`.
- Почему здесь: спецификация, «Права»: «привязать задачу к сделке можно, только если сделка в моём охвате сделок». Охват записи и `FOR SHARE` — по образцу привязки контакта к сделке (`deals/deals.ts`, `liveContact`); решение записано в «Результат».
- Без него: менеджер «свои» повесил бы задачу на чужую сделку и узнал бы по ответу, что она существует.
- Требование: [Done when](../issues/03-task-scope.md#done-when), пункт 2
- Риски и пробелы test-ов: тесты на сделку коллеги, другой команды, общей очереди, в корзине, слитую, несуществующую, не-uuid и другого проекта; мутанты без права на сделки, без `deleted_at` и без охвата записи красят тесты. Гонку с удалением сделки тест не воспроизводит.

## 7. Ключ API — тот же путь, что сессия

Code: `apps/api/src/tasks/scope.test.ts:512-517` · key lines: 514, 516
```ts
    it('ключ с охватом «свои» или «команда» не видит ни одной задачи: у ключа нет своих задач и команды', async () => {
      const own = await keyWith(MANAGER)
      expect(await subjects(await own.call(app, 'GET', '/tasks'))).toEqual([])
      const team = await keyWith(withScopes({ read: 'team', write: 'team' }))
      expect(await subjects(await team.call(app, 'GET', '/tasks'))).toEqual([])
    })
```
- Что делает: маршрут-проба собран как `/v1` в `app.ts` (`apiKeyAuth` → `projectContext` → `requirePermission` → `requestViewer`): сессия менеджера видит свою задачу, тимлида — задачи команды; ключ с ролью «свои» или «команда» — ни одной, ключ «все» — все задачи проекта.
- Почему здесь: тикет, пункт 3: ключ получает охват своей роли, отдельной логики нет, но тест обязателен. У ключа нет пользователя (`apiKeyViewer`), поэтому своих задач у него нет — как сделок (тикет crm-api/01).
- Без него: изменение `apiKeyViewer` или `requestViewer` могло бы открыть ключу с ролью менеджера чужие задачи незаметно.
- Требование: [Done when](../issues/03-task-scope.md#done-when), пункт 3
- Риски и пробелы test-ов: пункт 3 тикета говорит «видит задачи только своего пользователя роли» — у ключа такого пользователя нет; тест закрепляет «ни одной», решение — за владельцем («Результат» тикета).

## 8. Что сознательно не меняли

`packages/shared/src/permissions.ts` не менялся: `scoped()` задаёт один охват всем `SCOPED_RESOURCES`, так что охват задач каждого шаблона равен охвату сделок; это проверяет тест «шаблоны ролей». Маршрутов, кодов ответа и проверки активного участника нет — это тикет 04.

## 9. Как проверено

`pnpm vitest run apps/api/src/tasks/scope.test.ts` — exit 0, 32 теста. Мутант «`taskReadPredicate` для `own` — всё» — exit 1, 4 красных теста. Ещё семь мутантов самопроверки — каждый красит хотя бы один тест. `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему в условии чтения задач взят `ownerInScope`, а не `dealInScope` сделок?
   - Ответ: `dealInScope` пропускает строки без ответственного (общую очередь); охват задач смотрит только на ответственного, который у задачи обязателен.
   - Строки: `apps/api/src/tasks/scope.ts:56-62`
2. Роль «читать свои, менять все» — может ли менеджер изменить задачу коллеги?
   - Ответ: нет: `write` сначала требует охват чтения, а задача коллеги вне его.
   - Строки: `apps/api/src/tasks/scope.ts:69-78`
3. Почему `taskDealLinkAllowed` отвечает одинаково на чужую и на несуществующую сделку?
   - Ответ: запрос ищет сделку сразу с условием охвата и отвечает только «есть строка или нет», поэтому по ответу нельзя узнать, есть ли сделка вне охвата.
   - Строки: `apps/api/src/tasks/scope.ts:101-116`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/api/src/tasks/scope.ts:111 — тест не закрепляет проверку охвата чтения сделок при привязке задачи к сделке (мутант без dealInScope(…, read, …) оставляет 32/32 зелёными); добавить случай { read: 'own', write: 'all' } в scope.test.ts. Долг — в «Результат» тикета.
> Noted: [low] для тикетов 04, 07, 11 (линза security): taskReadPredicate не отсекает задачи в корзине (deleted_at); передача задачи требует taskInScope(…, 'write') и taskOwnerAllowed; назначение отключённого участника (disabled_at) должно отказывать — task_owner_fkey его пропускает.
> Noted: пункт 3 «Done when» принят в прочтении «ключ own/team видит 0 задач, all — все», как у сделок (crm-api/01); решено без владельца, подтвердить.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 55532 + 51393 = 106925
>
> Could not verify: полный `pnpm verify` локально не запускался (ci-ok зелёный на 91ebf4c, сам CI верификатор не смотрел).
> Could not verify: из девяти мутантов отчёта повторён только «own возвращает всё».
> Could not verify: гонка привязки задачи к сделке с удалением сделки (FOR SHARE) тестом не воспроизводится.

Code: `apps/api/src/tasks/scope.ts:111-111` · key lines: 111

```ts
    .where(dealInScope(owner, read, ctx.viewer))
```
