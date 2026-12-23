# Code story — crm-pipedrive-look 85: При передаче сделки её открытые задачи переходят новому ответственному

Kind: pr · Epic: crm-pipedrive-look · Ticket: 85 · PR: - · Language: ru

## 1. Что было не так

Сделка уходила другому менеджеру, а её задачи оставались у прежнего. Новый не видел «Передзвонити» в «Фокусе». Прежний видел задачу с подписью «Немає доступу» вместо сделки, а в консоли были ответы 404.
- Требование: [Что сделать](../issues/85-transfer-moves-tasks.md#что-сделать)

## 2. Правило: какие задачи идут за сделкой

Code: `apps/api/src/tasks/deal-transfer.ts:52-71` · key lines: 58, 64, 65, 68
```ts
export async function moveDealTasks(
  author: ChangeAuthor,
  dealId: string,
  from: string | null,
  to: string | null,
): Promise<string[]> {
  if (from === null || to === null || from === to) return []
  const tasks = await author.db
    .selectFrom('task')
    .select(['id', 'deal_id', 'owner_id'])
    .where('project_id', '=', author.projectId)
    .where('deal_id', '=', dealId)
    .where('owner_id', '=', from)
    .where('done_at', 'is', null)
    .where('deleted_at', 'is', null)
    .orderBy('id')
    .forUpdate()
    .execute()
  return reassign(author, tasks, to)
}
```
- Что делает: берёт невыполненные задачи прежнего ответственного по этой сделке и отдаёт их новому. Общая очередь с любой стороны — ничего не меняется. Возвращает id перешедших: по ним считается уведомление.
- Почему здесь: правило одно для всех путей (пункт 2 тикета), поэтому отдельный модуль, а не копия в каждом из них. Права на задачи не проверяются: так сказано в том же пункте.
- Без него: без условия на ответственного новому ушли бы задачи коллег, без условия на `done_at` — чужая история выполненного.
- Требование: [Что сделать, п. 1–3](../issues/85-transfer-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: каждое условие проверено мутантом. Прав передающего здесь нет намеренно; тест проверяет, что сами задачи он по-прежнему не видит.

## 3. Передача одной сделки: одно уведомление

Code: `apps/api/src/deals/deals.ts:427-435` · key lines: 427, 431
```ts
  if (updated.owner_id !== null && updated.owner_id !== row.owner_id) {
    await notifyTaskAssignment(ctx.db, {
      projectId: ctx.projectId,
      recipientId: updated.owner_id,
      taskIds: await moveDealTasks(ctx, row.id, row.owner_id, updated.owner_id),
      actorId: ctx.actorId,
      actorApiKeyId: ctx.actorApiKeyId ?? null,
    })
  }
```
- Что делает: после записи сделки переносит задачи и пишет одно уведомление с их числом. Себе уведомления нет: это решает `notifyTaskAssignment`.
- Почему здесь: `applyChange` — общая запись для `PUT /v1/deals/:id` и `POST /v1/deals/:id/owner`; файл назван в тикете.
- Без него: карточка, список, канбан и ключ API передавали бы сделку без задач.
- Требование: [Что сделать, п. 2, 5 и 7](../issues/85-transfer-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: проверены оба маршрута, ключ, передача себе, отказ в передаче и правка без смены ответственного.

## 4. «Виконано»: сначала сделка, потом задача

Code: `apps/api/src/tasks/store.ts:229-247` · key lines: 241, 244, 245
```ts
export async function lockDealsOfTasks(ctx: TaskContext, ids: readonly string[]): Promise<void> {
  await ctx.db
    .selectFrom('deal')
    .select('id')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('task')
        .select('task.deal_id')
        .where('task.id', 'in', [...ids])
        .where('task.project_id', '=', ctx.projectId)
        .where('task.done_at', 'is', null)
        .where('task.deleted_at', 'is', null)
        .where(taskWritePredicate(ctx))
        .$narrowType<{ deal_id: string }>(),
    )
    .orderBy('id')
    .forNoKeyUpdate()
    .execute()
}
```
- Что делает: перед «виконано» блокирует сделки выбранных задач — только тех, которые человек вправе менять.
- Почему здесь: выполненная задача сдвигает «час оновлення» сделки триггером базы. Порядок получался «задача, потом сделка», обратный передаче.
- Без него: «виконано» и передача той же сделки ждали бы друг друга, и один запрос получал бы 500.
- Требование: [Что сделать, п. 7](../issues/85-transfer-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: первый вариант теста этого не ловил: одиночная передача повторяется и скрывает сбой. Теперь тест ведёт передачу порцией, без повтора. Остаток — в комментарии `shortcut`: задачу привязали к другой сделке, пока ждали прежнюю.

## 5. Один повтор вместо 500

Code: `apps/api/src/deals/deals.ts:463-470` · key lines: 465, 467, 468
```ts
async function retryDeadlock<T>(ctx: DealContext, change: () => Promise<T>): Promise<T> {
  try {
    return await inSavepoint(ctx.db, change)
  } catch (error) {
    if (sqlState(error) !== DEADLOCK_DETECTED) throw error
    return change()
  }
}
```
- Что делает: выполняет передачу в точке сохранения. База прервала её из-за взаимной блокировки — точка отпускает сделку, и передача идёт ещё раз.
- Почему здесь: перенос из Pipedrive меняет задачу раньше её сделки, а его код тикет менять не просит. Остальные пути держат общий порядок.
- Без него: передача сделки в момент переноса той же задачи отвечала бы 500.
- Требование: [Что сделать, п. 7](../issues/85-transfer-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: перенос в тесте заменяет служебная транзакция с тем же порядком. Второй сбой подряд дошёл бы до ответа 500.

## 6. Порция массовой передачи блокирует всё заранее

Code: `apps/api/src/tasks/deal-transfer.ts:79-95` · key lines: 85, 86, 93
```ts
export async function lockDealsWithTasks(
  trx: Transaction<Database>,
  dealIds: readonly string[],
  ownerId: string,
): Promise<void> {
  if (dealIds.length === 0) return
  await lockRows(trx, 'deal', dealIds)
  await lockActiveMember(trx, ownerId)
  await trx
    .selectFrom('task')
    .select('id')
    .where('deal_id', 'in', [...dealIds])
    .where('deleted_at', 'is', null)
    .orderBy('id')
    .forUpdate()
    .execute()
}
```
- Что делает: берёт все сделки порции, потом нового ответственного, потом все задачи сделок, по порядку id. Новый ответственный не участник — отказ даёт каждая сделка отдельно, а не эта функция.
- Почему здесь: порция меняет сделки одну за другой. К этой функции обращаются массовая смена ответственного и передача всех сделок участника; у отмены — такая же, `lockReturningTasks`, она берёт прежних ответственных.
- Без него: порция держала бы задачу первой сделки и ждала вторую, а массовое «передати» на экране «Задачі» — наоборот. Участника раньше брали после задач: транзакция, которая держит участника и пишет задачу, оставляла обе сделки порции с кодом `FAILED`.
- Требование: [Что сделать, п. 7](../issues/85-transfer-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: проверены все три вида порции против массового «передати» и против транзакции, которая держит участника; привязка задачи к другой сделке порции; повтор порции, которую база прервала на блокировках. Перенос из Pipedrive держит задачу и ждёт участника, поэтому может прервать порцию: тогда её повторяет очередь.

## 7. Отмена возвращает ровно то, что перешло

Code: `apps/api/src/tasks/deal-transfer.ts:180-201` · key lines: 188, 191, 193
```ts
export async function returnDealTasks(
  author: ChangeAuthor,
  undoId: string,
  dealId: string,
  to: string | null,
): Promise<void> {
  if (to === null) return
  const { rows } = await sql<TaskEventState>`
    select t.id, t.deal_id, t.owner_id from ${movedByUndone(undoId)}
    where c.entity_type = 'task' and c.field = 'ownerId'
      and c.before #>> '{}' = ${to} and c.after #>> '{}' = t.owner_id
      and t.done_at is null and t.deleted_at is null
      and ${dealAtMove} = ${dealId}
      and not exists (
        select 1 from change_log l
        where l.project_id = c.project_id and l.entity_type = 'task' and l.entity_id = c.entity_id
          and l.field = 'ownerId' and l.id <> c.id and ${at('l')} >= ${at('c')}
      )
    order by t.id for update of t
  `.execute(author.db)
  await reassign(author, rows, to)
}
```
- Что делает: находит задачи по строкам истории отменяемой операции и возвращает те, которые с тех пор не меняли ответственного, не выполнили и не убрали в корзину.
- Почему здесь: вызывается из возврата сделки, в той же транзакции. Сделка не вернулась (прежний отключён, её передали дальше) — задачи тоже остаются.
- Без него: искать пришлось бы по совпадению людей, и отмена забрала бы у нового ответственного его собственные задачи.
- Требование: [Что сделать, п. 4](../issues/85-transfer-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: задача, которую отдали другому и вернули, не трогается — «Решено без владельца, подтвердить».

## 8. Одно уведомление на операцию

Code: `apps/api/src/tasks/deal-transfer.ts:208-231` · key lines: 219, 220, 223
```ts
export async function notifyMovedTasks(db: Kysely<Database>, bulkJobId: string): Promise<void> {
  const { rows } = await sql<{
    project_id: string
    actor_id: string | null
    owner_id: string
    task_ids: string[]
  }>`
    select c.project_id, c.actor_id, c.after #>> '{}' as owner_id,
      array_agg(c.entity_id::text) as task_ids
    from history_operation o
    join change_log c on c.project_id = o.project_id and c.operation_id = o.id
    where o.bulk_job_id = ${bulkJobId} and c.entity_type = 'task' and c.field = 'ownerId'
    group by c.project_id, c.actor_id, c.after
  `.execute(db)
  for (const row of rows) {
    await notifyTaskAssignment(db, {
      projectId: row.project_id,
      recipientId: row.owner_id,
      taskIds: row.task_ids,
      actorId: row.actor_id,
      actorApiKeyId: null,
    })
  }
}
```
- Что делает: когда операция закончилась, считает по её истории, кому сколько задач перешло, и пишет каждому одно уведомление.
- Почему здесь: порций много, и порцию могут запустить повторно. Конец операции наступает один раз, в `bulk/runner.ts`; этого файла нет в списке тикета.
- Без него: уведомлений было бы по числу порций или задач.
- Требование: [Что сделать, п. 5 и 6](../issues/85-transfer-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: проверены несколько порций, остановка и новый запуск, остановка с ошибкой.

## 9. Экран забывает ушедшие задачи

Code: `apps/web/src/routes/deals/$dealId/handed-over.tsx:48-57` · key lines: 51, 54, 56
```tsx
export function dropMovedTasks(queryClient: QueryClient, projectId: string) {
  for (const queryKey of [
    tasksQueryKey(projectId),
    projectQueryKey(projectId, 'task-link-name'),
    projectQueryKey(projectId, 'timeline'),
  ]) {
    queryClient.removeQueries({ queryKey, type: 'inactive' })
  }
  void queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) })
}
```
- Что делает: убирает из кэша закрытые списки задач, ленты с «Фокусом» и подписи сделок. Открытый список перечитывается. Вызывают её передача из карточки, списка и массовой операции, «Передати угоди» на экране участников и окна отмены.
- Почему здесь: файл назван в тикете, рядом с ним очистка кэша переданной сделки.
- Без него: «Задачі» на миг показали бы ушедшую задачу, а подпись её сделки спросила бы сервер и получила 404.
- Требование: [Что сделать, п. 8](../issues/85-transfer-moves-tasks.md#что-сделать)
- Риски и пробелы test-ов: проверено тестами компонентов, в браузере не смотрели. Если сделку передал кто-то другой, открытый экран прежнего ответственного обновится при следующем чтении.

## 10. Что сознательно не меняли

- Перенос из Pipedrive: ответственный задачи приходит оттуда.
- Отмену изменений ключа: сделка возвращается прежнему, задачи остаются у нового. Так записано в спецификации задач.
- Права на сделку и на задачи. Новой миграции нет.

## 11. Как проверено

- До кода красные 22 теста из 27, после — все. Сейчас их 34, пять прогонов подряд: exit 0.
- Мутанты в копии дерева: 19. Три сначала выжили: оба «виконано» — сбой скрывал повтор передачи — и отмена без проверки сделки. Тест усилен, ещё один добавлен, теперь красные все.
- Прежние тесты сделок, задач, истории, уведомлений и участников: exit 0. Ожидание изменено в одном, `own-transfer.test.ts`: он проверял, что задача остаётся у прежнего.
- Доработка после первой проверки: три новых теста с участником красные до правки порядка блокировок; тесты двух экранов настроек красные без очистки кэша.
- `gate fast`: exit 0.

## Проверить себя

1. Почему «виконано» теперь начинает со сделки, хотя меняет задачу?
   - Ответ: выполненная задача обновляет и свою сделку. Передача берёт сделку, потом задачи; обратный порядок дал бы взаимную блокировку.
   - Строки: `apps/api/src/tasks/store.ts:229-247`
2. Почему отмена ищет задачи по истории операции, а не по паре «прежний — новый ответственный»?
   - Ответ: у нового могли быть свои задачи по этой сделке, а перешедшую могли потом отдать другому. История называет ровно перешедшие и поздние изменения.
   - Строки: `apps/api/src/tasks/deal-transfer.ts:180-201`
3. Что будет с уведомлением, если порцию массовой передачи выполнят повторно?
   - Ответ: оно останется одним: его пишут в конце операции по её истории, а не в порции.
   - Строки: `apps/api/src/tasks/deal-transfer.ts:208-231`

## 12. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-pipedrive-look/85, узкий круг, проверена голова 965fa1be (линза правильности). После неё в ветке только уточнение срока повтора в тикете и слияние main.
> - Строка о слиянии сделок верна, перенос задач при слиянии — тикет 88.
> - Порядок блокировок сделки → участник → задачи одинаков у передачи и отмены. Порция, прерванная взаимной блокировкой, повторяется очередью целиком: 2 из 2, одно уведомление, без лишней истории.
> - «Задачі» обновляются после передачи с экрана участников и отмены из истории.
>
> Проверено: transfer-tasks (34), members-page (17), history-page (11), пробы блокировок (9), story-check — 0.
>
> CI: прогон 51323179655 на 2ae11036 — зелёный.
>
> Could not verify: настоящий перенос из Pipedrive одновременно с передачей (имитирован отдельной транзакцией).
> Consider: none
> Noted: если закрыть окно передачи или отмены до её конца, «Задачі» на миг могут показать прежнего ответственного.
> Dismissed: неточный срок повтора в тикете — исправлен.
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 149693 (узкий круг)
