import { type Insertable, type Kysely, type Selectable, sql, type Transaction } from 'kysely'
import type { Database, ProjectTable } from './schema.ts'

/**
 * Создаёт проект. `serviceDb` — подключение служебной ролью (владелец таблиц, под ним идут
 * миграции): роль приложения alpi_app таблицу project только читает, и под ней вставка
 * отказывает с `permission denied for table project`.
 */
export async function createProject(
  serviceDb: Kysely<Database>,
  values: Insertable<ProjectTable>,
): Promise<Selectable<ProjectTable>> {
  return serviceDb.insertInto('project').values(values).returningAll().executeTakeFirstOrThrow()
}

/**
 * Ставит (`on = true`) или снимает (`on = false`) зеркало Pipedrive у проекта (ADR 0008).
 * Снятие записывает `pipedrive_switched_at` — время выхода из зеркала, постановка его очищает.
 * `serviceDb` — подключение служебной ролью, как у `createProject`: роль приложения project только
 * читает. Вызывают команда `load` (crm-pipedrive-sync/15) и день перехода. Проекта нет — ошибка.
 */
export async function setPipedriveMirror(
  serviceDb: Kysely<Database>,
  projectId: string,
  on: boolean,
): Promise<Selectable<ProjectTable>> {
  const row = await serviceDb
    .updateTable('project')
    .set({
      pipedrive_mirror: on,
      pipedrive_switched_at: on ? null : sql`now()`,
      updated_at: sql`now()`,
    })
    .where('id', '=', projectId)
    .returningAll()
    .executeTakeFirst()
  if (!row) throw new Error(`проекта ${projectId} нет`)
  return row
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Действия вне базы (содержимое файлов), которые ждут исхода транзакции withProject: до фиксации их
 * не отменить, если транзакция откатится.
 */
interface Pending {
  /** Действия в самой транзакции, последними перед фиксацией (beforeCommit). */
  committing: (() => Promise<void>)[]
  committed: (() => Promise<void>)[]
  rolledBack: (() => Promise<void>)[]
}

const pendingOf = new WeakMap<object, Pending>()

function pending(trx: Kysely<Database>): Pending {
  const found = pendingOf.get(trx)
  if (!found) throw new Error('действие после транзакции: это не транзакция withProject')
  return found
}

/**
 * `action` — в самой транзакции withProject `trx`, последним перед фиксацией (события об изменении
 * записи, apps/api/src/events/record-events.ts): когда `fn` закончилась и видно всё, что она
 * записала. Сбой действия откатывает транзакцию, откатилась раньше — действие не выполняется.
 */
export function beforeCommit(trx: Kysely<Database>, action: () => Promise<void>): void {
  pending(trx).committing.push(action)
}

/** `action` — после фиксации транзакции withProject `trx`; откатилась — не выполняется. */
export function afterCommit(trx: Kysely<Database>, action: () => Promise<void>): void {
  pending(trx).committed.push(action)
}

/** `action` — если транзакция withProject `trx` откатилась. */
export function afterRollback(trx: Kysely<Database>, action: () => Promise<void>): void {
  pending(trx).rolledBack.push(action)
}

/** Исход транзакции уже решён, поэтому сбой действия — только в журнал процесса. */
async function runPending(actions: Pending['committed']): Promise<void> {
  for (const action of actions) {
    try {
      await action()
    } catch (error) {
      console.error('действие после транзакции проекта не выполнено', error)
    }
  }
}

/**
 * Выполняет `fn` в транзакции в контексте одного проекта: выставляет `app.project_id`
 * локально для транзакции, и политики row-level security показывают только строки этого
 * проекта. После транзакции значение сбрасывается, соединение возвращается в пул без проекта.
 *
 * Изолирует только при подключении ролью приложения (член alpi_app); на владельца таблиц
 * политики не действуют.
 *
 * После `fn`, до фиксации, идут действия beforeCommit; после исхода транзакции, до возврата, —
 * действия afterCommit или afterRollback.
 */
export async function withProject<T>(
  db: Kysely<Database>,
  projectId: string,
  fn: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  if (!UUID.test(projectId)) {
    throw new Error(`id проекта должен быть uuid, получено: ${JSON.stringify(projectId)}`)
  }
  const actions: Pending = { committing: [], committed: [], rolledBack: [] }
  let committing = false
  let result: T
  try {
    result = await db.transaction().execute(async (trx) => {
      pendingOf.set(trx, actions)
      await sql`select set_config('app.project_id', ${projectId}, true)`.execute(trx)
      const value = await fn(trx)
      // Действие может добавить следующее: обход дойдёт и до него.
      for (const action of actions.committing) await action()
      committing = true
      return value
    })
  } catch (error) {
    // Оборвалась сама фиксация — база могла успеть записать: действия отката стёрли бы нужное.
    if (!committing) await runPending(actions.rolledBack)
    throw error
  }
  await runPending(actions.committed)
  return result
}
