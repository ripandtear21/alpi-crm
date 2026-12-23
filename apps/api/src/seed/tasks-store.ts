import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { insertStarterTaskTypes } from '../task-types/starter.ts'
import type { ProjectPlan } from './plan.ts'
import { ensure, findSeedProject, seededIds } from './store.ts'
import type { PlannedTask } from './tasks-plan.ts'

// Запись задач pnpm seed (тикет crm-tasks/12) после людей, сделок, приёма и истории — прямой
// вставкой служебной ролью, как сделки (store.ts): без событий и строк истории, apps/api/src/tasks
// не участвует. Каждая задача помечена ссылкой external_link (`seed`, вид `task`, ключ плана):
// повторный запуск досоздаёт только недостающее, --reset удаляет только помеченные
// (store.ts, resetProjects).
//
// - Типы — стартовый набор проекта (task-types/starter.ts). Проект, созданный seed, набора не
//   получает (его даёт создание проекта через API), поэтому seed вставляет набор сам, если в
//   проекте нет ни одного типа — как миграция 0037_task_type_starter. Тип плана ищется по
//   названию среди неархивных; переименованный или архивный — первый неархивный по порядку.
// - Задача сделки, которой нет (база не приняла, удалили руками), не создаётся; контакт или
//   организация, которых нет, у задачи просто не указываются; ответственный, которого убрали из
//   проекта, — задача не создаётся.

const DAY = 86_400_000

export interface TaskCounts {
  open: number
  done: number
}

/** Пишет задачи плана проекта `plan` (проект, участники, сделки уже созданы). */
export async function writeTasks(
  serviceDb: Kysely<Database>,
  plan: ProjectPlan,
  userIds: ReadonlyMap<string, string>,
): Promise<TaskCounts> {
  return serviceDb.transaction().execute(async (db) => {
    const pid = await findSeedProject(db, plan.code)
    if (!pid) throw new Error(`нет проекта seed ${plan.code}`)

    const hasTypes = await db
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', pid)
      .executeTakeFirst()
    if (!hasTypes) await insertStarterTaskTypes(db, pid)
    const types = await db
      .selectFrom('task_type')
      .select(['id', 'name'])
      .where('project_id', '=', pid)
      .where('archived_at', 'is', null)
      .orderBy('sort')
      .orderBy('created_at')
      .execute()
    const typeByName = new Map(types.map((t) => [t.name, t.id]))
    const fallbackType = types[0]?.id
    if (!fallbackType) throw new Error(`в проекте ${plan.code} нет неархивных типов задач`)

    const deals = await seededIds(db, pid, 'deal')
    const contacts = await seededIds(db, pid, 'contact')
    const organizations = await seededIds(db, pid, 'organization')
    const members = new Set(
      (
        await db
          .selectFrom('project_member')
          .select('user_id')
          .where('project_id', '=', pid)
          .execute()
      ).map((m) => m.user_id),
    )
    const ownerOf = (task: PlannedTask) => {
      const id = userIds.get(task.ownerKey)
      return id && members.has(id) ? id : null
    }
    const writable = plan.tasks.tasks.filter(
      (task) => ownerOf(task) !== null && (task.dealKey === null || deals.has(task.dealKey)),
    )

    const counts: TaskCounts = { open: 0, done: 0 }
    await ensure(db, pid, 'task', writable, async (rows) => {
      const values = rows.map(({ id, item }) => {
        const owner = ownerOf(item) as string
        return {
          id,
          project_id: pid,
          type_id: typeByName.get(item.typeName) ?? fallbackType,
          subject: item.subject,
          start_date: item.startDate,
          start_time: item.startTime,
          end_date: item.endDate,
          end_time: item.endTime,
          priority: item.priority,
          busy: item.busy,
          note: item.note,
          owner_id: owner,
          deal_id: item.dealKey === null ? null : (deals.get(item.dealKey) ?? null),
          organization_id:
            item.organizationKey === null
              ? null
              : (organizations.get(item.organizationKey) ?? null),
          done_at: item.done?.at ?? null,
          done_by: item.done ? owner : null,
          result: item.done?.result ?? null,
          // Задачу «поставил» её ответственный — как из карточки сделки. Выполненная поставлена
          // за день до начала и с тех пор не менялась: в истории она не «новая».
          created_by: owner,
          ...(item.done
            ? {
                created_at: new Date(
                  (item.startDate === null
                    ? item.done.at.getTime()
                    : Date.parse(`${item.startDate}T06:00:00Z`)) - DAY,
                ),
                updated_at: item.done.at,
              }
            : {}),
        }
      })
      const inserted = await db.insertInto('task').values(values).returning('id').execute()
      const people = rows.flatMap(({ id, item }) =>
        item.contactKeys.flatMap((key) => {
          const contactId = contacts.get(key)
          return contactId ? [{ project_id: pid, task_id: id, contact_id: contactId }] : []
        }),
      )
      if (people.length > 0) await db.insertInto('task_contact').values(people).execute()
      for (const { item } of rows) counts[item.done ? 'done' : 'open']++
      return inserted.map((r) => r.id)
    })
    return counts
  })
}
