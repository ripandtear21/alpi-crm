# Code story — crm-pipedrive-look 88: Слияние сделок и контактов переносит задачи

Kind: pr · Epic: crm-pipedrive-look · Ticket: 88 · PR: - · Language: ru

## 1. Что было не так

После слияния двух сделок или контактов заметки и файлы второй записи переходили к оставшейся, а задачи оставались на скрытой. На карточке их не было, и звонок могли пропустить. Тесты до кода это подтвердили и для сделок, и для контактов: 16 красных из 20.
- Требование: [Что сделать](../issues/88-merge-moves-tasks.md#что-сделать)

## 2. Какие задачи переходят

Code: `apps/api/src/merge/tasks.ts:98-111` · key lines: 103, 107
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

Code: `apps/api/src/merge/tasks.ts:57-67` · key lines: 63, 65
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

## 5. Правка, которая ждала слияние

Code: `apps/api/src/tasks/store.ts:205-214` · key lines: 209, 213
```ts
export async function withCurrentPeople(
  ctx: TaskContext,
  rows: readonly TaskRow[],
): Promise<TaskRow[]> {
  const people = await taskPeople(
    ctx,
    rows.map((row) => row.id),
  )
  return rows.map((row) => ({ ...row, contact_ids: people.get(row.id) ?? [] }))
}
```
- Что делает: после блокировки задачи читает её людей ещё раз и подставляет их вместо прочитанных раньше.
- Почему здесь: запрос с `FOR UPDATE`, дождавшись строки, перечитывает её столбцы, но не вложенный запрос людей. Через эту функцию идут и правка одной задачи, и массовые действия.
- Без него: правка считала бы задачу связанной со слитым контактом. Связь с оставшимся стёрлась бы, а в историю попала бы смена людей, которой не было.
- Требование: [Что сделать, п. 5](../issues/88-merge-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: пять проверок гонки, все были красными до кода: список людей, тема, массовые «виконано» и «передати», сделка с организацией. Чтения с блокировкой стало на один короткий запрос больше.

## 6. Отмена не трогает поздние правки

Code: `apps/api/src/merge/tasks.ts:121-136` · key lines: 126, 131, 134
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

## 7. Закрытые задачи: переходят, но не показываются

Code: `apps/api/src/merge/tasks.ts:271-278` · key lines: 276, 277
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

## 8. Прежние слияния: куда переносить, известно точно

Code: `packages/db/migrations/0066_merged_tasks.ts:73-86` · key lines: 79, 80, 83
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

## 9. Прежнее слияние остаётся отменяемым

Code: `packages/db/migrations/0066_merged_tasks.ts:88-111` · key lines: 91, 103, 106
```ts
async function moveDealTasks(db: Kysely<unknown>, merge: Merge): Promise<void> {
  await sql`
    with moved as (
      update task set deal_id = ${merge.survivor_id}
        where id in (
          select id from task
            where project_id = ${merge.project_id} and deal_id = ${merge.merged_id}
              and deleted_at is null
          union all
          select id from task
            where project_id = ${merge.project_id} and deal_id = ${merge.merged_id}
              and deleted_at is not null
        )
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

## 10. Что сознательно не меняли

- Слияния организаций в CRM нет, поэтому и переносить нечего. Перенос задач при слияниях внутри Pipedrive уже был.
- Код синхронизации, список задач и общий механизм отмены (`history/undo`) не менялись. Отмена массовой передачи лишь ищет задачи и у сделки, с которой прежнюю потом слили.
- Предпросмотр слияния контактов не считает задачи сделок, которые объединятся вместе с ними, как не считал их заметки.

## 11. Как проверено

- Тесты до кода: 16 красных из 20. Сейчас `apps/api/src/merge/tasks.test.ts` — 27, exit 0; пять новых (правка ждала слияние) до исправления были красными.
- `packages/db/src/merged-tasks.test.ts` — 8, exit 0; новый проверяет, что миграция не читает таблицу задач целиком. Отмена массовой передачи после слияния — `apps/api/src/deals/transfer-tasks.test.ts`, 36, exit 0. Прежние тесты слияния, передачи сделок и задач: exit 0, ожидания не менялись. В `project-isolation.test.ts` список миграций дополнен новой.
- Экраны: тесты карточек сделки и контакта и «Дублів» в CI зелёные на прошлой голове; с тех пор web не менялся. Окно слияния и итог отмены сняты на стенде, uk и ru.
- `gate fast`: exit 0.
- Мутанты не прогонялись: машина была перегружена.

## Проверить себя

1. Почему слияние повторяет попытку, а не ждёт задачу?
   - Ответ: тот, кто держит задачу, может ждать сделку, которую держит слияние. Откат попытки отпускает сделку, и другой доходит до конца.
   - Строки: `apps/api/src/merge/store.ts:280-298`
2. Почему миграция пишет перешедшее, а не просто меняет сделку задачи?
   - Ответ: отмена возвращает только записанное в слиянии. Без записи задачи остались бы у чужой сделки.
   - Строки: `packages/db/migrations/0066_merged_tasks.ts:88-111`
3. Что увидит менеджер, если у второй сделки есть закрытые от него задачи?
   - Ответ: число своих и фразу, что есть закрытые и они тоже перейдут. Ни числа, ни тем закрытых ответ не содержит.
   - Строки: `apps/api/src/merge/tasks.ts:271-278`

## 12. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-pipedrive-look/88, узкий круг, проверена голова c7e54600 (линза правильности). CI зелёный.
> - Правка людей задачи во время слияния контактов: слитый контакт — 404, связь с оставшимся цела; проба повторена.
> - Миграция 0066 не читает таблицу задач целиком, набор перенесённого прежний, прежние слияния отменяются.
> - Отмена массовой передачи после слияния возвращает задачи обеих сделок, когда прежний ответственный у них один; поздняя правка цела.
> - Снимки окна слияния и отчёта отмены, uk и ru, верны.
>
> Проверено: merged-tasks (8), проба гонки, story-check — 0.
>
> CI: прогон 51348401471 на c7e54600 — зелёный.
>
> Could not verify: время миграции на 220 тыс. сделок (проверен план запроса), тёмная тема.
> Consider: `.scratch/crm-pipedrive-look/issues/88-merge-moves-tasks.md:69` [low] — если у слитых сделок до передачи были разные ответственные, задачи второй после отмены остаются у нового; отступ под фразой о скрытых задачах. Оба — в тикет 86.
> Noted: миграция PR #437 получает номер больше 0066.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 83313 (узкий круг)

Code: `.scratch/crm-pipedrive-look/issues/88-merge-moves-tasks.md:69-69` · key lines: 69

```md
Сделки А и Б массово передали с задачами, потом А слили в Б, потом передачу отменили. Задачи обеих возвращаются к прежнему ответственному вместе с Б (`dealAtMove` в `apps/api/src/tasks/deal-transfer.ts` идёт по цепочке слияний). Остаток: если А слили в сделку, которой в передаче не было, задачи остаются у нового ответственного. Сама А скрыта и отменой не возвращается.
```
