# Code story — crm-tasks 14: Ответственным задачи можно назначить любого действующего участника проекта

Kind: pr · Epic: crm-tasks · Ticket: 14 · PR: - · Language: ru

## 1. Что было не так

Ответственным задачи можно было поставить только пользователя в охвате записи задач роли. Менеджер с охватом «свои» поэтому назначал только себя: в форме задачи, в «Передати» и в `GET /v1/tasks/owners?for=write` он видел одного себя. Владелец на приёмке тикета 13 попросил как в Pipedrive: назначить можно любого действующего участника проекта, а охват решает только, какие задачи видны и меняются.
- Требование: [Что сделать](../issues/14-assign-any-member.md#что-сделать), [Права](../spec.md#права-тикет-03)

## 2. Правило назначения больше не смотрит на охват записи

Code: `apps/api/src/tasks/scope.ts:104-106` · key lines: 105
```ts
export function taskOwnerAllowed(ctx: TaskScopeRole): boolean {
  return can(ctx.permissions, 'tasks', 'view')
}
```
- Что делает: роль с правом «задачі: бачити» может назначить ответственным любого. Параметр `ownerId` убран, проверка `ownerCovered(…, scopes.tasks.write, …)` из правила ушла.
- Почему здесь: тикет называет `taskOwnerAllowed` в `scope.ts` (пункт 1 «Что сделать»): охват записи на выбор ответственного больше не влияет. Ключ API — то же правило (пункт 4, решение владельца 2026-12-03).
- Без него: менеджер «свои» получал `403 PERMISSION_DENIED` по `ownerId` на любого, кроме себя.
- Требование: [Что сделать](../issues/14-assign-any-member.md#что-сделать), пункты 1 и 4
- Риски и пробелы test-ов: функция теперь не знает, кого назначают. Если позже понадобится правило по самому ответственному, параметр вернётся вместе с вызывающими. Мутант «вернуть охват записи» тесты ловят (пункт 4 «Done when»).

## 3. Участие в проекте — единственная проверка нового ответственного

Code: `apps/api/src/tasks/store.ts:240-250` · key lines: 241, 247, 249
```ts
export async function checkTaskOwner(ctx: TaskContext, ownerId: string): Promise<Result<null>> {
  if (!taskOwnerAllowed(ctx)) return refuse(403, 'PERMISSION_DENIED', { path: 'ownerId' })
  const member = await ctx.db
    .selectFrom('project_member')
    .select('user_id')
    .where('project_id', '=', ctx.projectId)
    .where('user_id', '=', ownerId)
    .where('disabled_at', 'is', null)
    .executeTakeFirst()
  return member ? ok(null) : refuse(422, 'OWNER_NOT_MEMBER')
}
```
- Что делает: при создании, одиночной и массовой передаче новый ответственный должен быть действующим участником этого проекта. Отключённый участник и пользователь другого проекта — `422 OWNER_NOT_MEMBER`.
- Почему здесь: `checkTaskOwner` зовут `tasks.ts` (создание и PATCH) и `bulk.ts` («Передати»), поэтому правило одно для всех трёх путей. Сама передача по-прежнему требует права менять текущую задачу: `writableTask` и `taskWritePredicate` не менялись.
- Без него: внешний ключ `task_owner_fkey` пропустил бы отключённого участника.
- Требование: [Done when](../issues/14-assign-any-member.md#done-when), пункт 2
- Риски и пробелы test-ов: раньше менеджер «свои» получал на отключённого и чужого `403` (до проверки участия не доходил), теперь — `422`, как администратор. Ответ `422` выдаёт, участник ли пользователь, но список участников роль и так получает из `GET /v1/tasks/owners?for=write`.

## 4. Список «кого назначить» — все действующие участники

Code: `apps/api/src/tasks/list.ts:189-191` · key lines: 189, 191
```ts
  if (mode === 'write' && !taskOwnerAllowed(ctx)) return []
  if (mode === 'filter') query = query.where(taskReadPredicate(ctx, sql.ref('m.user_id')))
  return query.orderBy('u.name').orderBy('u.id').execute()
```
- Что делает: `for=write` отдаёт всех действующих участников проекта по имени. `for=filter` по-прежнему сужен охватом чтения задач.
- Почему здесь: пункт 2 «Что сделать». Список и проверка `checkTaskOwner` опираются на одно правило `taskOwnerAllowed`.
- Без него: форма и «Передати» на клиенте показывали бы прежний узкий список, хотя API уже принимал бы любого участника.
- Требование: [Что сделать](../issues/14-assign-any-member.md#что-сделать), пункт 2
- Риски и пробелы test-ов: календарь «Задачі» (`apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx`) берёт `for=write` как «чьи задачи можно менять» для перетаскивания. У шаблонных ролей охват чтения и записи задач совпадает, и поведение не меняется. У роли «видит всё, меняет своё» календарь начнёт предлагать перетащить чужую видимую задачу, а сервер ответит отказом. Это файлы тикета 15, здесь они не правились.

## 5. Приёмка: «Передати» делает сам менеджер «свои»

Code: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:688-701` · key lines: 689, 697, 700
```ts
    const transferred = await json<{ changed: string[] }>(
      await manager.api('POST', '/v1/tasks/bulk', {
        body: { action: 'assign', ids: transferredIds, ownerId: recipient.id },
      }),
    )
    expect([...transferred.changed].sort()).toEqual([...transferredIds].sort())
    const theirs = await tasks(recipient)
    for (const id of transferredIds) expect(theirs.map((t) => t.id)).toContain(id)
    // Переданные задачи ушли из охвата менеджера: в списке их нет, карточка — 404.
    const mine = (await tasks(manager, { done: 'all' })).map((t) => t.id)
    for (const id of transferredIds) {
      expect(mine).not.toContain(id)
      expect((await manager.api('GET', `/v1/tasks/${id}`)).status).toBe(404)
    }
```
- Что делает: массовую передачу двух задач делает сам менеджер с охватом «свои». После передачи их нет в его списке, карточка — `404`. Уведомление шага 8 теперь от менеджера; тимлид из сценария убран.
- Почему здесь: пункт 6 «Что сделать» — шаг 6 приёмки; шаг 10 не меняется.
- Без него: приёмка проверяла бы прежнее ограничение обходным путём через тимлида.
- Требование: [Что сделать](../issues/14-assign-any-member.md#что-сделать), пункт 6
- Риски и пробелы test-ов: экраны Playwright (`pnpm e2e`) в этой ветке не запускались.

## 6. Что сознательно не меняли

- Охват чтения и записи задач: `taskInScope`, `taskReadPredicate`, `taskWritePredicate`, `writableTask` — те же. Чужую задачу менеджер «свои» не видит (`404`) и не передаёт (`404`, массово — `403` со списком `details.ids`).
- Клиент (`apps/web`) — файлы соседнего тикета 15 волны.

## 7. Как проверено

- `pnpm vitest run apps/api/src/tasks/ apps/api/src/acceptance/crm-tasks.acceptance.test.ts` — exit 0, 7 файлов, 98 тестов.
- Мутант: проверка охвата записи возвращена в `taskOwnerAllowed` — exit 1, 3 теста красные (`403` по `ownerId` вместо `201`/`200`); мутант откачен.
- `gate fast` — exit 0 (lint, typecheck).

## Проверить себя

1. Менеджер «свои» передал свою задачу коллеге. Почему он не может сразу вернуть её себе?
   - Ответ: передача — это изменение задачи, а задача коллеги уже вне его охвата; `writableTask` отвечает `404` раньше, чем запрос дойдёт до `checkTaskOwner`.
   - Строки: `apps/api/src/tasks/store.ts:240-250`
2. Почему на отключённого участника менеджер «свои» теперь получает `422`, а не `403`?
   - Ответ: `taskOwnerAllowed` больше не отсекает по охвату, и запрос доходит до проверки участия в проекте, которая отвечает `OWNER_NOT_MEMBER`.
   - Строки: `apps/api/src/tasks/store.ts:241-249`
3. Что вернёт `GET /v1/tasks/owners?for=filter` менеджеру «свои» после этого тикета?
   - Ответ: только его самого: режим filter по-прежнему сужен охватом чтения задач, расширился только режим write.
   - Строки: `apps/api/src/tasks/list.ts:189-191`

## 8. Что нашёл review и что осталось

> VERIFIED
> .scratch/crm-tasks/issues/14-assign-any-member.md:31: [low] пункт «Done when» 2 (запрет назначить отключённого участника и чужого пользователя) требует «400/403, как сейчас», а код и тесты дают 422 OWNER_NOT_MEMBER (apps/api/src/tasks/store.ts:249); сценарий: менеджер «свои» назначает отключённого и получает 422, а не 403, как было раньше. Отступление описано в «Результате» и в spec.md («Права»), но решения владельца о коде ответа нет — поправить текст пункта или подтвердить у владельца.
> .scratch/crm-tasks/stories/14-assign-any-member.md (вопрос 1 «Проверить себя»): [low] ответ про 404 ссылается на `store.ts:240-250` (checkTaskOwner), хотя 404 даёт writableTask (`apps/api/src/tasks/store.ts:203-213`) — сменить ссылку.
> Утверждения 1–11 подтвердились: scope.ts:104-106 проверяет только право «задачі: бачити»; list.ts:189-191 сужает выборку только для for=filter; writableTask и taskWritePredicate не менялись (store.ts:203-213, bulk.ts:63-75); bulk проверяет охват задач раньше checkTaskOwner (bulk.ts:85-90); acceptance-тест :686-701 — «Передати» делает менеджер «свои».
> Безопасность: пути обхода охвата не нашёл. PATCH чужой задачи упирается в writableTask (404/403) раньше проверки ownerId. Схема «назначил, потом правлю» даёт 404. Bulk со смешанными id — 403 details.ids. Список for=write отбирает по project_id и disabled_at IS NULL (list.ts:186-187). На отключённого, на чужого и на несуществующий id ответ одинаковый — 422, участие в проекте он не выдаёт. Ключ «свои»/«команда» по-прежнему получает 404 на GET и PATCH (api-key.test.ts). 403/404/422 совпадают с новым разделом «Права» в spec.md.
> Запущено: git diff --name-only 844f296...HEAD — 14 файлов; gate fast — EXIT=0, «[gate] green (fast): lint typecheck»; pnpm vitest run apps/api/src/tasks/ и приёмочный тест — EXIT=0, 98/98; story-check --head 40987b7 — EXIT=0; merge-base --is-ancestor ff1e776 — 0; gh pr view 126 — headRefOid 40987b7…, mergeStateStatus UNSTABLE (все CI-проверки pass, ci-ok pass; в ожидании только проверка «review»).
> Мутант повторён в отдельном worktree в scratchpad: охват записи вернул в taskOwnerAllowed и checkTaskOwner. Результат — EXIT=1, 9 тестов красные (у исполнителя 3: он прогонял с фильтром -t). Worktree удалён.
> Could not verify: экраны Playwright (pnpm e2e) локально не запускал, они зелёные только в CI. Ответ 422 при PATCH и bulk у ролей кроме «свои» тестами не покрыт, но путь в коде один (checkTaskOwner).
> Больше ничего не найдено.

Code: `.scratch/crm-tasks/issues/14-assign-any-member.md:31-31` · key lines: 31

```md
- [ ] Тест: менеджер с охватом «свои» создаёт задачу с ответственным — другим менеджером проекта (`201`) и передаёт свою задачу коллеге одиночно и массово; после передачи задача ему не видна (`404`).
```

Code: `apps/api/src/tasks/store.ts:249-249` · key lines: 249

```ts
  return member ? ok(null) : refuse(422, 'OWNER_NOT_MEMBER')
```

Code: `apps/api/src/tasks/store.ts:203-213` · key lines: 203

```ts
export async function writableTask(
  ctx: TaskContext,
  id: string,
  trash: 'live' | 'any' = 'live',
): Promise<Result<TaskRow>> {
  const row = await findTask(ctx, id, { lock: true })
  if (!row || (trash === 'live' && row.deleted_at !== null) || !taskInScope(ctx, row, 'read')) {
    return refuse(404, 'TASK_NOT_FOUND')
  }
  if (!taskInScope(ctx, row, 'write')) return refuse(403, 'PERMISSION_DENIED')
  return ok(row)
```
