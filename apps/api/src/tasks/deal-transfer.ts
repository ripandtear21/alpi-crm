import type { Database } from '@alpi/db'
import { type Kysely, type RawBuilder, sql, type Transaction } from 'kysely'
import { type ChangeAuthor, CREATED_FIELD, recordChanges } from '../change-log/record.ts'
import { lockDeals } from '../deals/store.ts'
import { emitTaskEvent, type TaskEventState } from '../events/task-events.ts'
import { lockActiveMember } from '../members/active-member.ts'
import { notifyTaskAssignment } from '../notifications/notifications.ts'

// Открытые задачи идут за сделкой (тикет crm-pipedrive-look/85): ответственный сделки сменился —
// её невыполненные задачи прежнего ответственного переходят новому, той же транзакцией. Правило
// одно для всех путей: карточка, список, канбан и ключ API (deals/deals.ts), массовая смена
// ответственного (deals/bulk.ts), передача всех сделок участника (deals/transfer.ts); отмена
// массовой передачи возвращает перешедшие с ней тем, у кого они были
// (history/bulk-undo/deal-fields.ts).
//
// - Не переходят задачи других людей, выполненные и лежащие в корзине. Сделка ушла в общую
//   очередь или взята из неё — задачи остаются у своих ответственных.
// - Права передающего на задачи не проверяются: он передаёт сделку, задачи идут с ней. Вызывающий
//   ничего о них не отвечает — только меняет.
// - Перенос из Pipedrive сюда не заходит: там ответственный задачи приходит из Pipedrive.
//
// Порядок блокировок — сделки, участник, задачи (несколько строк — по id). Его же держат действия
// с задачами, которым нужна и сделка: «виконано» и привязка (tasks/tasks.ts, tasks/bulk.ts),
// поэтому передача с ними не сцепляется.

/** Задачи `tasks` (заблокированы вызывающим) — ответственному `ownerId`: запись, история, событие. */
export async function reassign(
  author: ChangeAuthor,
  tasks: readonly TaskEventState[],
  ownerId: string,
): Promise<string[]> {
  const ids = tasks.map((task) => task.id)
  if (ids.length === 0) return ids
  await author.db
    .updateTable('task')
    .set({ owner_id: ownerId, updated_at: sql`now()` })
    .where('id', 'in', ids)
    .where('project_id', '=', author.projectId)
    .execute()
  for (const task of tasks) {
    await recordChanges(author, { type: 'task', id: task.id }, [
      { field: 'ownerId', before: task.owner_id, after: ownerId },
    ])
    await emitTaskEvent(author, 'updated', { ...task, owner_id: ownerId })
  }
  return ids
}

/**
 * Ответственный сделки `dealId` сменился с `from` на `to` (null — общая очередь): её открытые
 * задачи `from` переходят `to`. Строку сделки держит вызывающий. Отдаёт id перешедших; уведомляет
 * вызывающий — одним уведомлением на передачу.
 */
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

/**
 * Блокирует до первой записи сделки порции `dealIds`, их нового ответственного `ownerId` и потом
 * задачи сделок (строки — по id): порция меняет сделки одну за другой, и без этого, держа задачу
 * первой сделки, ждала бы вторую или участника, а другой — наоборот. Новый ответственный не
 * участник — здесь не отказ: его даёт `apply` на каждой записи.
 */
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

async function lockRows(
  trx: Transaction<Database>,
  table: 'deal' | 'task',
  ids: readonly string[],
): Promise<void> {
  await trx
    .selectFrom(table)
    .select('id')
    .where('id', 'in', [...ids])
    .orderBy('id')
    .forUpdate()
    .execute()
}

// ---- Отмена массовой передачи -----------------------------------------------------------------

/**
 * Строки истории `c` «ответственный задачи» массовых операций, которые отменяет `undoId`: какие
 * задачи перешли, известно точно, а не по совпадению людей. Отмена изменений ключа API задачи не
 * возвращает (.scratch/crm-tasks/spec.md) — её операции другого вида.
 */
const movedByUndone = (undoId: string): RawBuilder<unknown> => sql`
  change_log c
  join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
    and o.undone_by = ${undoId} and o.kind = 'bulk'
  join task t on t.project_id = c.project_id and t.id = c.entity_id`

/** Время вставки строки истории — как в движке отката (history/undo/engine.ts). */
const at = (alias: 'c' | 'l') =>
  sql.raw(`coalesce(${alias}.recorded_at, ${alias}.occurred_at)`) as RawBuilder<Date>

/**
 * Сделка, с которой задача перешла: сейчас она может быть привязана уже к другой — тогда это
 * «было» первой смены привязки после операции. Ту сделку потом слили — берётся оставшаяся, по всей
 * цепочке: слитая скрыта и сама не возвращается, а её задачи уже у оставшейся (тикет
 * crm-pipedrive-look/88).
 */
const dealAtMove = sql<string | null>`(
  with recursive moved_with (id, next) as (
    select d.id, d.merged_into_id from deal d
      where d.project_id = c.project_id and d.id = coalesce(
        (select (l.before #>> '{}')::uuid from change_log l
          where l.project_id = c.project_id and l.entity_type = 'task' and l.entity_id = c.entity_id
            and l.field = 'dealId' and ${at('l')} > ${at('c')}
          order by ${at('l')}, l.id limit 1),
        t.deal_id)
    union all
    select d.id, d.merged_into_id from moved_with
      join deal d on d.project_id = c.project_id and d.id = moved_with.next
  )
  select id::text from moved_with where next is null)`

/**
 * Задачи, которые могли перейти со сделками `dealIds`: привязанные сейчас к ним или к слитым в них
 * сделкам и отвязанные от таких сделок потом (индекс change_log_task_deal_idx). Точный ответ даёт
 * dealAtMove; без этого отбора отмена проходила бы историю всех задач операции на каждую сделку, и
 * 20 тыс. сделок возвращались бы сутками (тикет crm-build/28).
 */
export const maybeMovedWith = (dealIds: readonly string[]): RawBuilder<unknown> => sql`
  c.entity_id = any(array(
    with recursive kept as (
      select d.project_id, d.id from deal d
        where d.id = any(${[...dealIds]}::uuid[]) and d.merged_into_id is null
      union all
      select d.project_id, d.id from kept
        join deal d on d.project_id = kept.project_id and d.merged_into_id = kept.id
    )
    select t.id from kept join task t on t.project_id = kept.project_id and t.deal_id = kept.id
      where t.deleted_at is null
    union
    select l.entity_id from kept join change_log l on l.project_id = kept.project_id
      and l.task_deal_before = kept.id
  ))`

/**
 * Перед порцией отмены `undoId`: сделки `dealIds`, прежние ответственные — их и задач, перешедших
 * с ними, — и потом сами эти задачи, в том же порядке, что у самой передачи (lockDealsWithTasks).
 * `own` — остальные записи порции: их прежние ответственные и отдельные задачи (crm-build/28).
 * Задачи с операциями не переходили — только сделки (тикет crm-build/25). Основные контакты сделок
 * — до них (deals/store.ts, lockDeals): возврат сделки из корзины блокирует и контакт.
 */
export async function lockReturningTasks(
  trx: Transaction<Database>,
  undoId: string,
  dealIds: readonly string[],
  own: { owners: readonly string[]; tasks: readonly string[] },
): Promise<void> {
  if (dealIds.length > 0) await lockDeals(trx, dealIds)
  const { rows } = await sql<{ id: string; previous: string }>`
    select distinct t.id, c.before #>> '{}' as previous from ${movedByUndone(undoId)}
    where c.entity_type = 'task' and c.field = 'ownerId' and ${maybeMovedWith(dealIds)}
      and ${dealAtMove} = any(${[...dealIds]})
  `.execute(trx)
  // Кому вернутся сделки и задачи — «было» ответственного в отменяемых операциях (у сделок,
  // которые потом слили, люди могли быть разные); не участник — отказ записи
  // (history/bulk-undo/deal-fields.ts).
  const ofDeals = await sql<{ id: string }>`
    select distinct c.before #>> '{}' as id
    from change_log c
    join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
      and o.undone_by = ${undoId} and o.kind = 'bulk'
    where c.entity_type = 'deal' and c.field = 'ownerId' and c.entity_id = any(${[...dealIds]})
      and c.before #>> '{}' is not null
  `.execute(trx)
  const previous = new Set([
    ...own.owners,
    ...ofDeals.rows.map((row) => row.id),
    ...rows.map((row) => row.previous),
  ])
  for (const id of [...previous].sort()) await lockActiveMember(trx, id, { allowDisabled: true })
  const tasks = new Set([...own.tasks, ...rows.map((row) => row.id)])
  if (tasks.size > 0) await lockRows(trx, 'task', [...tasks])
}

/**
 * Поздняя строка истории `l` ответственного задачи — операции, которую потом отменили вместе с этой
 * задачей, или самой той отмены (тикет crm-history/17): новой отмене она не мешает. Своей строки
 * отчёта у задачи сделки нет, её заменяет строка истории, которую отмена пишет вместе с возвратом.
 * `is not distinct from` — чтобы база искала строки по задаче, а не среди всех строк большой отмены.
 */
const returnedSince = sql<boolean>`exists (
  select 1 from history_operation lo
  join history_operation u on u.project_id = lo.project_id and u.id = coalesce(lo.undone_by, lo.id)
    and u.kind = 'undo'
  join change_log r on r.project_id = lo.project_id and r.entity_type = 'task'
    and r.entity_id = l.entity_id and r.field = 'ownerId'
    and r.operation_id is not distinct from u.id
  where lo.project_id = l.project_id and lo.id = l.operation_id)`

/**
 * Отмена `undoId` вернула сделку `dealId` прежнему ответственному: задачи, которые перешли с ней
 * той же операцией, возвращаются каждая к тому, у кого была, — по истории операции. В сделку могли
 * потом слить другую сделку операции, и у задач той прежний ответственный свой (тикет
 * crm-pipedrive-look/86). Кому вернуть нельзя (`mayReturn`), задачи того остаются у нового. Поздние
 * изменения человека остаются: выполненная, убранная в корзину и переданная потом кому-либо (даже
 * если её вернули) задача не трогается. Передача операцией, которую саму отменили, не считается.
 */
export async function returnDealTasks(
  author: ChangeAuthor,
  undoId: string,
  dealId: string,
  mayReturn: (ownerId: string) => Promise<boolean>,
): Promise<void> {
  const { rows } = await sql<TaskEventState & { previous: string }>`
    select t.id, t.deal_id, t.owner_id, c.before #>> '{}' as previous from ${movedByUndone(undoId)}
    where c.entity_type = 'task' and c.field = 'ownerId'
      and c.after #>> '{}' = t.owner_id
      and t.done_at is null and t.deleted_at is null
      and ${maybeMovedWith([dealId])}
      and ${dealAtMove} = ${dealId}
      and not exists (
        select 1 from change_log l
        where l.project_id = c.project_id and l.entity_type = 'task' and l.entity_id = c.entity_id
          and l.field = 'ownerId' and l.id <> c.id and ${at('l')} >= ${at('c')}
          and not ${returnedSince}
      )
    order by t.id for update of t
  `.execute(author.db)
  for (const previous of new Set(rows.map((row) => row.previous))) {
    if (!(await mayReturn(previous))) continue
    const tasks = rows.filter((row) => row.previous === previous)
    await reassign(author, tasks, previous)
  }
}

/**
 * Массовая операция `bulkJobId` закончилась (передача, её отмена или создание задач сделкам, тикет
 * crm-deals/29; передача самих задач, crm-tasks/17): каждому, кому перешли или созданы задачи, — одно уведомление на операцию с их
 * числом; себе — нет. Кому и сколько — по истории операции: порций и повторов порций может быть много.
 *
 * Передача записей участника с выполненными задачами (`closedKinds`, тикет crm-build/36) и её отмена
 * о них не говорят: в числе только невыполненные, а нет их — нет и уведомления.
 */
export async function notifyMovedTasks(db: Kysely<Database>, bulkJobId: string): Promise<void> {
  const { rows } = await sql<{
    project_id: string
    actor_id: string | null
    owner_id: string
    task_ids: string[]
  }>`
    select c.project_id, c.actor_id,
      coalesce(case when c.field = ${CREATED_FIELD} then t.owner_id end, c.after #>> '{}') as owner_id,
      array_agg(c.entity_id::text) as task_ids
    from history_operation o
    cross join lateral (
      select exists (
        select 1 from history_operation s
        join bulk_job j on j.project_id = s.project_id and j.id = s.bulk_job_id
        where s.project_id = o.project_id and (s.id = o.id or s.undone_by = o.id)
          and j.params -> 'closedKinds' ? 'tasks'
      ) as with_done
    ) w
    join change_log c on c.project_id = o.project_id and c.operation_id = o.id
    left join task t on t.project_id = c.project_id and t.id = c.entity_id
    where o.bulk_job_id = ${bulkJobId} and c.entity_type = 'task'
      and c.field in ('ownerId', ${CREATED_FIELD})
      and not (w.with_done and t.done_at is not null)
    group by 1, 2, 3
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
