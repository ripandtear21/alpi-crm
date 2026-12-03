import type { Database } from '@alpi/db'
import { MAX_TASK_TYPE_NAME_LENGTH, TASK_TYPE_ICONS, type TaskTypeIcon } from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, sql } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { type Ctx, isoOrNull, readBody, readIds, UUID } from '../pipelines/directory.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import { listTaskTypesRoute } from './openapi.ts'

// Справочник типов задач (тикет crm-tasks/02; .scratch/crm-tasks/spec.md): `/api/v1/task-types`.
// Читает каждый с правом «задачі: бачити» (тип выбирают в задаче) — и сессией, и ключом API;
// меняет — право «воронки и етапи», как причины проигрыша (lost-reasons/lost-reasons.ts):
// отдельной части системы для справочников в каталоге прав нет (решено без владельца —
// подтвердить). Ключу API изменение закрыто: 403 API_KEY_NOT_ALLOWED.
//
// Типы не удаляются, а уходят в архив: архивный не предлагается для новых задач, но остаётся у
// старых. Название уникально без учёта регистра среди неархивных типов проекта
// (migrations/0036_tasks.ts, индекс task_type_name_active) — повтор отвечает 409. Тип ищется
// по id и проекту запроса: чужой тип — 404 и в коде, и под политикой RLS.

/** Тип задачи в ответах API. */
export interface TaskTypeSummary {
  id: string
  name: string
  icon: TaskTypeIcon
  /** Порядок в списке: 1, 2, 3… */
  position: number
  archivedAt: string | null
}

/** Коды отказов API типов задач. */
export type TaskTypesErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_ORDER'
  | 'NOT_FOUND'
  | 'TASK_TYPE_NAME_TAKEN'

interface Row {
  id: string
  name: string
  icon: string
  sort: number
  archived_at: Date | string | null
}

const COLUMNS = ['id', 'name', 'icon', 'sort', 'archived_at'] as const

const UNIQUE_VIOLATION = '23505'
const NAME_INDEX = 'task_type_name_active'

function summary(row: Row): TaskTypeSummary {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon as TaskTypeIcon,
    position: row.sort,
    archivedAt: isoOrNull(row.archived_at),
  }
}

/** Типы задач проекта по порядку; архивные — только с `archived`. */
export async function listTaskTypes(
  db: Kysely<Database>,
  projectId: string,
  { archived = false }: { archived?: boolean } = {},
): Promise<TaskTypeSummary[]> {
  let query = db.selectFrom('task_type').select(COLUMNS).where('project_id', '=', projectId)
  if (!archived) query = query.where('archived_at', 'is', null)
  const rows = await query.orderBy('sort').orderBy('created_at').orderBy('id').execute()
  return rows.map(summary)
}

function fail(c: Ctx, status: 400 | 404 | 409, code: TaskTypesErrorCode, path?: string) {
  return problem(c, status, code, path === undefined ? {} : { details: { path } })
}

/** Тип текущего проекта по id, заблокированный до конца транзакции; нет — undefined. */
async function lockType(c: Ctx, id: string): Promise<Row | undefined> {
  if (!UUID.test(id)) return undefined
  return c
    .get('db')
    .selectFrom('task_type')
    .select(COLUMNS)
    .where('id', '=', id)
    .where('project_id', '=', c.get('projectId'))
    .forUpdate()
    .executeTakeFirst()
}

/** Название без пробелов по краям; null — не строка, пустое или длиннее предела. */
function readName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return name.length > 0 && name.length <= MAX_TASK_TYPE_NAME_LENGTH ? name : null
}

function readIcon(value: unknown): TaskTypeIcon | null {
  return TASK_TYPE_ICONS.find((icon) => icon === value) ?? null
}

interface Change {
  name?: string
  icon?: TaskTypeIcon
  archived?: boolean
}

/** Изменение типа: название, значок, архив; строка — какое поле неверно ('' — тело пустое). */
function readChange(body: Record<string, unknown> | null): Change | string {
  if (!body) return ''
  const change: Change = {}
  if (body.name !== undefined) {
    const name = readName(body.name)
    if (!name) return 'name'
    change.name = name
  }
  if (body.icon !== undefined) {
    const icon = readIcon(body.icon)
    if (!icon) return 'icon'
    change.icon = icon
  }
  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') return 'archived'
    change.archived = body.archived
  }
  return Object.keys(change).length === 0 ? '' : change
}

/** Повтор названия среди неархивных типов проекта — true; другие ошибки пробрасываются. */
function nameTaken(error: unknown): boolean {
  return (
    sqlState(error) === UNIQUE_VIOLATION &&
    (error as { constraint?: unknown }).constraint === NAME_INDEX
  )
}

async function createType(c: Ctx) {
  const body = await readBody(c)
  const name = readName(body?.name)
  if (!name) return fail(c, 400, 'INVALID_INPUT', 'name')
  // Без значка — «задача»: значок можно сменить потом.
  const icon = body?.icon === undefined ? 'task' : readIcon(body.icon)
  if (!icon) return fail(c, 400, 'INVALID_INPUT', 'icon')
  const db = c.get('db')
  const projectId = c.get('projectId')
  let row: Row
  try {
    row = await inSavepoint(db, async () => {
      const last = await db
        .selectFrom('task_type')
        .select((eb) => eb.fn.max('sort').as('max'))
        .where('project_id', '=', projectId)
        .executeTakeFirst()
      return db
        .insertInto('task_type')
        .values({ project_id: projectId, name, icon, sort: Number(last?.max ?? 0) + 1 })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow()
    })
  } catch (error) {
    if (nameTaken(error)) return fail(c, 409, 'TASK_TYPE_NAME_TAKEN')
    throw error
  }
  await recordInRequest(c, {
    action: 'task_type.created',
    entity: { type: 'task_type', id: row.id },
    details: { after: { name, icon } },
  })
  return c.json<TaskTypeSummary>(summary(row), 201)
}

async function updateType(c: Ctx) {
  const change = readChange(await readBody(c))
  if (typeof change === 'string') {
    return change === '' ? fail(c, 400, 'INVALID_INPUT') : fail(c, 400, 'INVALID_INPUT', change)
  }
  const type = await lockType(c, c.req.param('id') ?? '')
  if (!type) return fail(c, 404, 'NOT_FOUND')

  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  const set: { name?: string; icon?: string; archived_at?: ReturnType<typeof sql<Date>> | null } =
    {}
  if (change.name !== undefined && change.name !== type.name) {
    before.name = type.name
    after.name = change.name
    set.name = change.name
  }
  if (change.icon !== undefined && change.icon !== type.icon) {
    before.icon = type.icon
    after.icon = change.icon
    set.icon = change.icon
  }
  if (change.archived !== undefined && change.archived !== (type.archived_at !== null)) {
    before.archived = type.archived_at !== null
    after.archived = change.archived
    set.archived_at = change.archived ? sql<Date>`now()` : null
  }
  if (Object.keys(set).length === 0) return c.json<TaskTypeSummary>(summary(type))

  const db = c.get('db')
  let row: Row
  try {
    row = await inSavepoint(db, () =>
      db
        .updateTable('task_type')
        .set(set)
        .where('id', '=', type.id)
        .where('project_id', '=', c.get('projectId'))
        .returning(COLUMNS)
        .executeTakeFirstOrThrow(),
    )
  } catch (error) {
    if (nameTaken(error)) return fail(c, 409, 'TASK_TYPE_NAME_TAKEN')
    throw error
  }
  await recordInRequest(c, {
    action: 'task_type.updated',
    entity: { type: 'task_type', id: type.id },
    details: { name: change.name ?? type.name, before, after },
  })
  return c.json<TaskTypeSummary>(summary(row))
}

/** Новый порядок всех типов проекта, вместе с архивными: ровно те же id, иначе 400. */
async function reorderTypes(c: Ctx) {
  const ids = readIds(await readBody(c))
  if (!ids) return fail(c, 400, 'INVALID_INPUT', 'ids')
  const db = c.get('db')
  const projectId = c.get('projectId')
  const current = await db
    .selectFrom('task_type')
    .select('id')
    .where('project_id', '=', projectId)
    .forUpdate()
    .execute()
  const known = new Set(current.map((r) => r.id))
  if (ids.length !== known.size || !ids.every((id) => known.has(id))) {
    return fail(c, 400, 'INVALID_ORDER')
  }
  await sql`
    update task_type as t
    set sort = o.ord
    from unnest(${ids}::uuid[]) with ordinality as o (id, ord)
    where t.id = o.id and t.project_id = ${projectId}
  `.execute(db)
  await recordInRequest(c, { action: 'task_type.reordered', details: { after: { ids } } })
  return c.json<TaskTypeSummary[]>(await listTaskTypes(db, projectId, { archived: true }))
}

/** Маршруты справочника типов задач: `/api/v1/task-types`. Ключу API открыт только список. */
export function taskTypesRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(listTaskTypesRoute, async (c) => {
    const { archived } = c.req.valid('query')
    return c.json<TaskTypeSummary[], 200>(
      await listTaskTypes(c.get('db'), c.get('projectId'), { archived: archived === 'true' }),
      200,
    )
  })
  return (
    app
      .post('/', requirePermission('pipelines', 'create'), createType)
      // /order — до /:id по смыслу: перестановка — не изменение типа с id «order».
      .put('/order', requirePermission('pipelines', 'edit'), reorderTypes)
      .patch('/:id', requirePermission('pipelines', 'edit'), updateType)
  )
}
