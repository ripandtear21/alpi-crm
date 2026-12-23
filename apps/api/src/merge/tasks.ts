import { can } from '@alpi/shared'
import { sql } from 'kysely'
import { type ChangeAuthor, recordChanges } from '../change-log/record.ts'
import { emitTaskEvent } from '../events/task-events.ts'
import { taskReadPredicate } from '../tasks/scope.ts'
import {
  type MergeActor,
  type MergeRegistryRow,
  MergeRetry,
  type MovedItem,
  moved,
  skipped,
  type UndoSkip,
} from './registry.ts'

// Задачи при слиянии (тикет crm-pipedrive-look/88; ADR 0005, «Consequences»).
//
// - Сделки (DEAL_TASKS, вид `task`): к оставшейся переходят все задачи слитой — открытые,
//   выполненные, чужие и лежащие в корзине. Меняется только привязка: ответственный, срок и
//   состояние прежние, поэтому уведомлений нет.
// - Контакты (CONTACT_TASKS, вид `task_contact`, `itemId` — задача): связь задачи со слитым
//   становится связью с оставшимся; `shared` — задача уже была связана с обоими, тогда связь со
//   слитым только снимается.
// - Каждая перешедшая задача — запись в истории и событие `task.updated`, как при обычной правке
//   (tasks/tasks.ts); о задаче в корзине события нет: внешним системам она уже «удалена». По
//   истории привязки отмена массовой передачи узнаёт, с какой сделкой задача перешла
//   (tasks/deal-transfer.ts, dealAtMove).
// - Откат — как у заметок: возвращается то, что ещё у оставшейся записи; задача в корзине
//   возвращается в корзине. Привязанная к другой записи или отвязанная — `changed`, стёртая —
//   `gone`. shortcut: задачу после слияния отвязали и снова привязали к оставшейся — откат вернёт
//   её как перешедшую; различать по истории привязки, если это помешает.
//
// Блокировки. Свои пути держат порядок «сделка, участник, задача» (tasks/deal-transfer.ts), а
// перенос из Pipedrive и правка людей задачи — наоборот: держат задачу и потом берут сделку или
// контакт. Поэтому слияние задач не ждёт никогда (lockTasks, NOWAIT): занятая задача откатывает
// попытку целиком, отпускает записи и повторяет её (merge/store.ts, deadlockRefusal). А всё, чего
// может ждать другой путь, держащий сделку, слияние берёт до задач: сделки блокируются заранее
// (merge/contacts.ts, mergeContacts), и строка задач в реестре контактов — первая (откат идёт в
// обратном порядке).

/** Связь задачи со слитым контактом: была ли задача связана и с оставшимся. */
interface MovedTaskContact {
  shared: boolean
}

interface LockedTask {
  id: string
  deal_id: string | null
  owner_id: string
  deleted_at: Date | string | null
}

const taskIds = (items: readonly MovedItem[]) => items.map((item) => item.itemId ?? '')

/** Задачи `ids` под блокировкой, по id; занятая другим — ошибка 55P03, а не ожидание. */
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

const emitUpdated = async (actor: ChangeAuthor, task: LockedTask) => {
  if (task.deleted_at === null) await emitTaskEvent(actor, 'updated', task)
}

// ---- Сделки ----------------------------------------------------------------------------------

/** Задачи `tasks` (заблокированы) — к сделке `dealId`: запись, история, события. */
async function relink(actor: MergeActor, tasks: readonly LockedTask[], dealId: string) {
  if (tasks.length === 0) return
  await actor.db
    .updateTable('task')
    .set({ deal_id: dealId, updated_at: sql`now()` })
    .where(
      'id',
      'in',
      tasks.map((task) => task.id),
    )
    .where('project_id', '=', actor.projectId)
    .execute()
  for (const task of tasks) {
    await recordChanges(actor, { type: 'task', id: task.id }, [
      { field: 'dealId', before: task.deal_id, after: dealId },
    ])
    await emitUpdated(actor, { ...task, deal_id: dealId })
  }
}

export const DEAL_TASKS: MergeRegistryRow = {
  kinds: ['task'],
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
  async apply(actor, pair, items) {
    if (items.length === 0) return
    const tasks = await lockTasks(actor, taskIds(items))
    // Задачу отвязали или стёрли после плана: записанное должно быть ровно перешедшим.
    if (tasks.length < items.length || tasks.some((task) => task.deal_id !== pair.mergedId)) {
      throw new MergeRetry()
    }
    await relink(actor, tasks, pair.survivorId)
  },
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
}

// ---- Контакты --------------------------------------------------------------------------------

/** Люди задач `ids` по id контакта — как их пишет история (tasks/store.ts, contact_ids). */
async function peopleOf(actor: MergeActor, ids: readonly string[]): Promise<Map<string, string[]>> {
  const rows = await actor.db
    .selectFrom('task_contact')
    .select(['task_id', 'contact_id'])
    .where('task_id', 'in', [...ids])
    .where('project_id', '=', actor.projectId)
    .orderBy('contact_id')
    .execute()
  const people = new Map<string, string[]>(ids.map((id) => [id, []]))
  for (const row of rows) people.get(row.task_id)?.push(row.contact_id)
  return people
}

/**
 * Люди задачи `task` (заблокирована): `remove` снимается, `add` ставится — запись, история,
 * событие.
 */
async function changePeople(
  actor: MergeActor,
  task: LockedTask,
  people: readonly string[],
  { remove, add }: { remove: string | null; add: string | null },
) {
  if (remove !== null) {
    await actor.db
      .deleteFrom('task_contact')
      .where('task_id', '=', task.id)
      .where('contact_id', '=', remove)
      .execute()
  }
  if (add !== null) {
    await actor.db
      .insertInto('task_contact')
      .values({ project_id: actor.projectId, task_id: task.id, contact_id: add })
      .execute()
  }
  await actor.db
    .updateTable('task')
    .set({ updated_at: sql`now()` })
    .where('id', '=', task.id)
    .execute()
  const after = people.filter((id) => id !== remove).concat(add === null ? [] : [add])
  await recordChanges(actor, { type: 'task', id: task.id }, [
    { field: 'contactIds', before: people, after: after.sort() },
  ])
  await emitUpdated(actor, task)
}

export const CONTACT_TASKS: MergeRegistryRow = {
  kinds: ['task_contact'],
  async plan(actor, pair) {
    const rows = await actor.db
      .selectFrom('task_contact as tc')
      .select('tc.task_id')
      .select(
        sql<boolean>`exists (
          select 1 from task_contact s
          where s.task_id = tc.task_id and s.contact_id = ${pair.survivorId}
        )`.as('shared'),
      )
      .where('tc.contact_id', '=', pair.mergedId)
      .where('tc.project_id', '=', actor.projectId)
      .orderBy('tc.task_id')
      .execute()
    return rows.map((row) =>
      moved('task_contact', {
        itemId: row.task_id,
        value: { shared: row.shared } satisfies MovedTaskContact,
      }),
    )
  },
  async apply(actor, pair, items) {
    if (items.length === 0) return
    const tasks = new Map((await lockTasks(actor, taskIds(items))).map((task) => [task.id, task]))
    const people = await peopleOf(actor, taskIds(items))
    for (const item of items) {
      const task = tasks.get(item.itemId ?? '')
      const now = people.get(item.itemId ?? '') ?? []
      const { shared } = item.value as MovedTaskContact
      // Людей задачи сменили после плана: записанное должно быть ровно перешедшим.
      if (!task || !now.includes(pair.mergedId) || now.includes(pair.survivorId) !== shared) {
        throw new MergeRetry()
      }
      await changePeople(actor, task, now, {
        remove: pair.mergedId,
        add: shared ? null : pair.survivorId,
      })
    }
  },
  async restore(actor, pair, items) {
    if (items.length === 0) return []
    const tasks = new Map((await lockTasks(actor, taskIds(items))).map((task) => [task.id, task]))
    const people = await peopleOf(actor, taskIds(items))
    const skips: UndoSkip[] = []
    for (const item of items) {
      const task = tasks.get(item.itemId ?? '')
      const now = people.get(item.itemId ?? '') ?? []
      if (!task) skips.push(skipped(item, 'gone'))
      // Уже у второго: так его мог записать перенос из Pipedrive.
      else if (now.includes(pair.mergedId)) continue
      // Оставшегося убрали из людей задачи: второго за него не ставим.
      else if (!now.includes(pair.survivorId)) skips.push(skipped(item, 'changed'))
      else {
        await changePeople(actor, task, now, {
          remove: (item.value as MovedTaskContact).shared ? null : pair.survivorId,
          add: pair.mergedId,
        })
      }
    }
    return skips
  },
}

// ---- Что видит тот, кто сливает --------------------------------------------------------------

const TASK_KINDS: readonly string[] = ['task', 'task_contact']

const isTask = (item: MovedItem) => TASK_KINDS.includes(item.kind)

/** Какие из задач `items` в охвате чтения задач автора; стёртых здесь нет. */
async function visibleTaskIds(
  actor: MergeActor,
  items: readonly MovedItem[],
): Promise<Set<string>> {
  if (items.length === 0) return new Set()
  const rows = await actor.db
    .selectFrom('task')
    .select('id')
    .where('id', 'in', taskIds(items))
    .where('project_id', '=', actor.projectId)
    .where(taskReadPredicate(actor))
    .execute()
  return new Set(rows.map((row) => row.id))
}

/** Задачи в предпросмотре. */
export interface TaskCounts {
  /** Сколько перейдёт из тех, которые пользователь видит. */
  tasks: number
  /** Перейдут и закрытые от него; сколько их, ответ не говорит. */
  tasksHidden: boolean
}

export async function taskCounts(
  actor: MergeActor,
  items: readonly MovedItem[],
): Promise<TaskCounts> {
  const tasks = items.filter(isTask)
  const visible = await visibleTaskIds(actor, tasks)
  return { tasks: visible.size, tasksHidden: visible.size < tasks.length }
}

/** Строка итога отката вместо задач, закрытых от роли: без id и числа. */
export const HIDDEN_TASK = skipped(moved('hidden_task', {}), 'changed')

/**
 * Невернувшиеся задачи для ответа отката: закрытые от роли — одной строкой `hidden_task`. У
 * стёртой задачи ответственного уже не узнать: её называют только тому, кто видит все.
 */
export async function visibleTaskSkips(
  actor: MergeActor,
  skips: readonly UndoSkip[],
): Promise<UndoSkip[]> {
  const tasks = skips.filter(isTask)
  if (tasks.length === 0) return [...skips]
  const ids = await visibleTaskIds(actor, tasks)
  const seesAll =
    can(actor.permissions, 'tasks', 'view') && actor.permissions.scopes.tasks.read === 'all'
  const visible = skips.filter(
    (skip) => !isTask(skip) || ids.has(skip.itemId ?? '') || (seesAll && skip.reason === 'gone'),
  )
  return visible.length === skips.length ? visible : [...visible, HIDDEN_TASK]
}
