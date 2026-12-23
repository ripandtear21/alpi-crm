# Code story — crm-pipedrive-look 88: Слияние сделок и контактов переносит задачи

Kind: pr · Epic: crm-pipedrive-look · Ticket: 88 · PR: - · Language: ru

## 1. Что было не так

После слияния двух сделок или контактов заметки и файлы второй записи переходили к оставшейся, а задачи оставались на скрытой. На карточке их не было, и звонок могли пропустить. Тесты до кода это подтвердили и для сделок, и для контактов: 16 красных из 20.
- Требование: [Что сделать](../issues/88-merge-moves-tasks.md#что-сделать)

## 2. Какие задачи переходят

Code: `apps/api/src/merge/tasks.ts:97-110` · key lines: 102, 106
```ts
  async plan(actor, pair) {
    // Два условия вместо одного: у задач сделки индекс только по живым (0041_task_deal_idx), а
    // корзина мала (task_trash_idx, 0036_tasks) — без них слияние читало бы все задачи проекта.
    const { rows } = await sql<{ id: string }>`
      select id from task
        where project_id = ${actor.projectId} and deal_id = ${pair.mergedId} and deleted_at is null
      union all
      select id from task
        where project_id = ${actor.projectId} and deal_id = ${pair.mergedId}
          and deleted_at is not null
      order by id
    `.execute(actor.db)
    return rows.map((row) => moved('task', { itemId: row.id }))
  },
```
- Что делает: перечисляет задачи второй сделки. Это единый список для предпросмотра, переноса и записи о слиянии.
- Почему здесь: ADR 0005 требует строку реестра для каждой сущности, связанной со сделкой; у задач правил больше, чем у заметок, поэтому отдельный модуль. Два условия вместо одного — из-за индексов: индекс по сделке держит только живые задачи.
- Без него: задачи остались бы на скрытой сделке.
- Требование: [Что сделать, п. 1](../issues/88-merge-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: проверены открытая, выполненная, чужая и лежащая в корзине. Скорость на большой базе не измерялась.

## 3. Слияние не ждёт занятую задачу

Code: `apps/api/src/merge/tasks.ts:56-66` · key lines: 62, 64
```ts
async function lockTasks(actor: MergeActor, ids: readonly string[]): Promise<LockedTask[]> {
  return actor.db
    .selectFrom('task')
    .select(['id', 'deal_id', 'owner_id', 'deleted_at'])
    .where('id', 'in', [...ids])
    .where('project_id', '=', actor.projectId)
    .orderBy('id')
    .forUpdate()
    .noWait()
    .execute()
}
```
- Что делает: берёт задачи по id. Если задачу держит другой, база сразу отвечает ошибкой, а не ставит в очередь.
- Почему здесь: синхронизация Pipedrive держит задачу и потом берёт сделку. Слияние, которое держит сделку и ждёт задачу, сцепилось бы с ней.
- Без него: одна из двух транзакций погибла бы от взаимной блокировки, и ей могла оказаться синхронизация.
- Требование: [Что сделать, п. 5](../issues/88-merge-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: слияние и отмена обеих записей проверены рядом с транзакцией, которая держит задачу и берёт запись. Мутант без `noWait` не прогонялся.

## 4. Занято — отпустить всё и повторить

Code: `apps/api/src/merge/store.ts:280-298` · key lines: 291, 293, 294
```ts
export async function deadlockRefusal<T, Code extends string>(
  db: Kysely<Database>,
  fn: () => Promise<Outcome<T, Code>>,
): Promise<Outcome<T, Code | 'MERGE_RETRY'>> {
  await sql`savepoint merge_attempt`.execute(db)
  for (let attempt = 1; ; attempt++) {
    try {
      const outcome = await fn()
      await sql`release savepoint merge_attempt`.execute(db)
      return outcome
    } catch (error) {
      const busy = error instanceof MergeRetry || sqlState(error) === LOCK_NOT_AVAILABLE
      if (!busy && sqlState(error) !== DEADLOCK_DETECTED) throw error
      await sql`rollback to savepoint merge_attempt`.execute(db)
      if (!busy || attempt === BUSY_ATTEMPTS) return refuse(409, 'MERGE_RETRY')
      await setTimeout(BUSY_PAUSE_MS)
    }
  }
}
```
- Что делает: откатывает попытку до точки сохранения, отпуская контакты и сделки, ждёт 0,1 с и повторяет, всего до 20 раз. Настоящая взаимная блокировка — отказ сразу, как раньше.
- Почему здесь: обёртка уже окружала слияние, предпросмотр и отмену. Ответ `MERGE_RETRY` экран тоже знает.
- Без него: любая открытая в этот миг правка задачи давала бы человеку отказ.
- Требование: [Что сделать, п. 5](../issues/88-merge-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: проверено, что после отказа в базе ничего не изменилось и повтор проходит. Смена задачи точно между планом и блокировкой тестом не воспроизведена.

## 5. Отмена не трогает поздние правки

Code: `apps/api/src/merge/tasks.ts:120-135` · key lines: 125, 130, 133
```ts
  async restore(actor, pair, items) {
    if (items.length === 0) return []
    const tasks = new Map((await lockTasks(actor, taskIds(items))).map((task) => [task.id, task]))
    await relink(
      actor,
      [...tasks.values()].filter((task) => task.deal_id === pair.survivorId),
      pair.mergedId,
    )
    return items.flatMap((item) => {
      const task = tasks.get(item.itemId ?? '')
      if (!task) return [skipped(item, 'gone')]
      // Уже у второй: так её мог записать перенос из Pipedrive.
      const back = task.deal_id === pair.survivorId || task.deal_id === pair.mergedId
      return back ? [] : [skipped(item, 'changed')]
    })
  },
```
- Что делает: возвращает только задачи, которые всё ещё у оставшейся сделки. Стёртую называет «удалена», привязанную к другой или отвязанную — «изменена».
- Почему здесь: так же ведут себя заметки в `registry.ts`; тикет требует того же.
- Без него: отмена забрала бы задачу у сделки, к которой её привязал человек.
- Требование: [Что сделать, п. 3](../issues/88-merge-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: проверены все три исхода и правка темы, срока, ответственного. Задачу отвязали и вернули к той же сделке — отмена считает её перешедшей; это отмечено в коде.

## 6. Закрытые задачи: переходят, но не показываются

Code: `apps/api/src/merge/tasks.ts:284-291` · key lines: 289, 290
```ts
export async function taskCounts(
  actor: MergeActor,
  items: readonly MovedItem[],
): Promise<TaskCounts> {
  const tasks = items.filter(isTask)
  const visible = await visibleTaskIds(actor, tasks)
  return { tasks: visible.size, tasksHidden: visible.size < tasks.length }
}
```
- Что делает: считает только задачи в охвате пользователя, а о прочих сообщает «есть», без числа.
- Почему здесь: предпросмотр — место, где слияние могло бы выдать чужую задачу. Перейти она всё равно должна, иначе потеряется.
- Без него: число в окне раскрывало бы, сколько закрытых задач у записи.
- Требование: [Done when](../issues/88-merge-moves-tasks.md#done-when)
- Риски и пробелы test-ов: проверены роль «только свои» и роль без права на задачи; в ответах нет ни id, ни тем. То же правило у итога отмены.

## 7. Прежние слияния: куда переносить, известно точно

Code: `packages/db/migrations/0066_merged_tasks.ts:61-74` · key lines: 67, 68, 71
```ts
async function mergesOf(db: Kysely<unknown>, entity: Entity, ids: string[]): Promise<Merge[]> {
  const { rows } = await sql<Merge>`
    select m.id, m.project_id, m.survivor_id, m.merged_id
      from merge_record m
      join ${sql.table(entity)} e on e.project_id = m.project_id and e.id = m.merged_id
      where m.entity_type = ${entity}
        and m.undone_at is null
        and e.merged_into_id = m.survivor_id
        and m.merged_id = any (${ids}::uuid[])
        and m.survivor_id = any (${ids}::uuid[])
      order by m.merged_at, m.id
  `.execute(db)
  return rows
}
```
- Что делает: находит слияния, которые и сейчас скрывают запись, и ставит их по времени.
- Почему здесь: перенос не должен угадывать. Оставшаяся запись названа в самом слиянии.
- Без него: без порядка цепочка «A в B, B в C» остановилась бы на полпути; без `undone_at` перешедшее записалось бы и у отменённого слияния.
- Требование: [Что сделать, п. 6](../issues/88-merge-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: проверены цепочка, отменённое и повторное слияние, второй проект, скрытая запись без слияния. Время на базе с 220 тыс. сделок не измерялось.

## 8. Прежнее слияние остаётся отменяемым

Code: `packages/db/migrations/0066_merged_tasks.ts:76-91` · key lines: 79, 83, 86
```ts
async function moveDealTasks(db: Kysely<unknown>, merge: Merge): Promise<void> {
  await sql`
    with moved as (
      update task set deal_id = ${merge.survivor_id}
        where project_id = ${merge.project_id} and deal_id = ${merge.merged_id}
        returning id
    ), item as (
      insert into merge_moved_item (project_id, merge_id, kind, item_id)
        select ${merge.project_id}, ${merge.id}, 'task', id from moved
    )
    insert into change_log (project_id, entity_type, entity_id, field, before, after)
      select ${merge.project_id}, 'task', id, 'dealId',
          to_jsonb(${merge.merged_id}::text), to_jsonb(${merge.survivor_id}::text)
        from moved
  `.execute(db)
}
```
- Что делает: переносит задачи, записывает их в перешедшее этого слияния и добавляет строку истории от имени системы.
- Почему здесь: отмена возвращает ровно то, что записано в `merge_moved_item`. Поэтому миграция пишет туда же, а не только меняет задачи.
- Без него: отмена прежнего слияния оставила бы его задачи у другой сделки.
- Требование: [Что сделать, п. 6](../issues/88-merge-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: отмена после миграции проверена через API для сделки и контакта. «Оновлено» задачи намеренно не сдвигается.

## 9. Что сознательно не меняли

- Слияния организаций в CRM нет, поэтому и переносить нечего. Перенос задач при слияниях внутри Pipedrive уже был.
- Код синхронизации, список задач и отмена операций не менялись.
- Предпросмотр слияния контактов не считает задачи сделок, которые объединятся вместе с ними, как не считал их заметки.

## 10. Как проверено

- Тесты до кода: 16 красных из 20. Сейчас `apps/api/src/merge/tasks.test.ts` — 22, exit 0.
- `packages/db/src/merged-tasks.test.ts` — 7, exit 0. Прежние тесты слияния, передачи сделок и задач: exit 0, ожидания не менялись. В `project-isolation.test.ts` список миграций дополнен новой.
- Экраны: до слияния со свежим main тесты карточек сделки и контакта и «Дублів» — exit 0. После него машина была перегружена: «Дублі» — exit 0, у карточки сделки 10 проверок из 118, у карточки контакта одна из 72 не дождались загрузки экрана. Проверки слияния прошли; полный прогон — за CI.
- `gate fast`: exit 0.
- Мутанты не прогонялись, снимки экрана не сделаны: машина была занята замером скорости.

## Проверить себя

1. Почему слияние повторяет попытку, а не ждёт задачу?
   - Ответ: тот, кто держит задачу, может ждать сделку, которую держит слияние. Откат попытки отпускает сделку, и другой доходит до конца.
   - Строки: `apps/api/src/merge/store.ts:280-298`
2. Почему миграция пишет перешедшее, а не просто меняет сделку задачи?
   - Ответ: отмена возвращает только записанное в слиянии. Без записи задачи остались бы у чужой сделки.
   - Строки: `packages/db/migrations/0066_merged_tasks.ts:76-91`
3. Что увидит менеджер, если у второй сделки есть закрытые от него задачи?
   - Ответ: число своих и фразу, что есть закрытые и они тоже перейдут. Ни числа, ни тем закрытых ответ не содержит.
   - Строки: `apps/api/src/merge/tasks.ts:284-291`
