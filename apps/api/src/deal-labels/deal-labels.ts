import type { Database } from '@alpi/db'
import {
  type DealLabelColor,
  type DealLabelDeleteResult,
  type DealLabelSummary,
  type DealLabelsErrorCode,
  dealLabelColor,
  MAX_DEAL_LABEL_NAME_LENGTH,
  MAX_DEAL_LABELS_PER_PROJECT,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, sql } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { type Ctx, readBody, readIds, UUID } from '../pipelines/directory.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import { listDealLabelsRoute } from './openapi.ts'

// Справочник меток сделок (тикет crm-pipedrive-look/41; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных» — метки): `/api/v1/deal-labels`.
//
// - Читает каждый с правом «угоди: бачити» — и сессией, и ключом API (метки видны на сделках);
//   меняет — только сессия с правом «воронки» (`pipelines`: создавать / изменять / удалять), как
//   типы задач и причины проигрыша. Ключу API изменение закрыто: 403 API_KEY_NOT_ALLOWED.
// - Удаление настоящее, не в архив: связи со сделками уходят каскадом (migrations/0050), ответ —
//   со скольких сделок метка снята.
// - Название уникально в проекте без учёта регистра (индекс deal_label_name_key) — повтор 409;
//   не больше MAX_DEAL_LABELS_PER_PROJECT меток в проекте — 422. Предел держит рекомендательная блокировка проекта на
//   время транзакции: два одновременных создания не проскочат сотую метку вдвоём.
// - Метка ищется по id и проекту запроса: чужая — 404 и в коде, и под политикой RLS.

interface Row {
  id: string
  name: string
  color: string
  position: number
}

const COLUMNS = ['id', 'name', 'color', 'position'] as const

const UNIQUE_VIOLATION = '23505'
const NAME_INDEX = 'deal_label_name_key'

function summary(row: Row): DealLabelSummary {
  return {
    id: row.id,
    name: row.name,
    color: row.color as DealLabelColor,
    position: row.position,
  }
}

/** Метки проекта по порядку. */
export async function listDealLabels(
  db: Kysely<Database>,
  projectId: string,
): Promise<DealLabelSummary[]> {
  const rows = await db
    .selectFrom('deal_label')
    .select(COLUMNS)
    .where('project_id', '=', projectId)
    .orderBy('position')
    .orderBy('created_at')
    .orderBy('id')
    .execute()
  return rows.map(summary)
}

function fail(c: Ctx, status: 400 | 404 | 409 | 422, code: DealLabelsErrorCode, path?: string) {
  return problem(c, status, code, path === undefined ? {} : { details: { path } })
}

/** Метка текущего проекта по id, заблокированная до конца транзакции; нет — undefined. */
async function lockLabel(c: Ctx, id: string): Promise<Row | undefined> {
  if (!UUID.test(id)) return undefined
  return c
    .get('db')
    .selectFrom('deal_label')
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
  return name.length > 0 && name.length <= MAX_DEAL_LABEL_NAME_LENGTH ? name : null
}

interface Change {
  name?: string
  color?: DealLabelColor
}

/** Изменение метки: название и/или цвет; строка — какое поле неверно ('' — тело пустое). */
function readChange(body: Record<string, unknown> | null): Change | string {
  if (!body) return ''
  const change: Change = {}
  if (body.name !== undefined) {
    const name = readName(body.name)
    if (!name) return 'name'
    change.name = name
  }
  if (body.color !== undefined) {
    const color = dealLabelColor(body.color)
    if (!color) return 'color'
    change.color = color
  }
  return Object.keys(change).length === 0 ? '' : change
}

/** Повтор названия в проекте (и при гонке двух запросов) — true; другие ошибки пробрасываются. */
function nameTaken(error: unknown): boolean {
  return (
    sqlState(error) === UNIQUE_VIOLATION &&
    (error as { constraint?: unknown }).constraint === NAME_INDEX
  )
}

async function createLabel(c: Ctx) {
  const body = await readBody(c)
  const name = readName(body?.name)
  if (!name) return fail(c, 400, 'INVALID_INPUT', 'name')
  const color = dealLabelColor(body?.color)
  if (!color) return fail(c, 400, 'INVALID_INPUT', 'color')
  const db = c.get('db')
  const projectId = c.get('projectId')
  // До конца транзакции: следующее создание в проекте ждёт и считает метки уже с этой.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`deal_label:${projectId}`}, 0))`.execute(
    db,
  )
  const stats = await db
    .selectFrom('deal_label')
    .select((eb) => [eb.fn.countAll<string>().as('count'), eb.fn.max('position').as('max')])
    .where('project_id', '=', projectId)
    .executeTakeFirst()
  if (Number(stats?.count ?? 0) >= MAX_DEAL_LABELS_PER_PROJECT) {
    return fail(c, 422, 'LABEL_LIMIT_REACHED')
  }
  let row: Row
  try {
    row = await inSavepoint(db, () =>
      db
        .insertInto('deal_label')
        .values({
          project_id: projectId,
          name,
          color,
          position: Number(stats?.max ?? 0) + 1,
          created_by: c.get('session').user.id,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow(),
    )
  } catch (error) {
    if (nameTaken(error)) return fail(c, 409, 'LABEL_NAME_TAKEN')
    throw error
  }
  await recordInRequest(c, {
    action: 'deal_label.created',
    entity: { type: 'deal_label', id: row.id },
    details: { after: { name, color } },
  })
  return c.json<DealLabelSummary>(summary(row), 201)
}

async function updateLabel(c: Ctx) {
  const change = readChange(await readBody(c))
  if (typeof change === 'string') {
    return change === '' ? fail(c, 400, 'INVALID_INPUT') : fail(c, 400, 'INVALID_INPUT', change)
  }
  const label = await lockLabel(c, c.req.param('id') ?? '')
  if (!label) return fail(c, 404, 'LABEL_NOT_FOUND')

  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  const set: Change = {}
  if (change.name !== undefined && change.name !== label.name) {
    before.name = label.name
    after.name = change.name
    set.name = change.name
  }
  if (change.color !== undefined && change.color !== label.color) {
    before.color = label.color
    after.color = change.color
    set.color = change.color
  }
  if (Object.keys(set).length === 0) return c.json<DealLabelSummary>(summary(label))

  const db = c.get('db')
  let row: Row
  try {
    row = await inSavepoint(db, () =>
      db
        .updateTable('deal_label')
        .set({ ...set, updated_at: sql`now()` })
        .where('id', '=', label.id)
        .where('project_id', '=', c.get('projectId'))
        .returning(COLUMNS)
        .executeTakeFirstOrThrow(),
    )
  } catch (error) {
    if (nameTaken(error)) return fail(c, 409, 'LABEL_NAME_TAKEN')
    throw error
  }
  await recordInRequest(c, {
    action: 'deal_label.updated',
    entity: { type: 'deal_label', id: label.id },
    details: { name: row.name, before, after },
  })
  return c.json<DealLabelSummary>(summary(row))
}

/** Новый порядок всех меток проекта: ровно те же id, иначе 400. */
async function reorderLabels(c: Ctx) {
  const ids = readIds(await readBody(c))
  if (!ids) return fail(c, 400, 'INVALID_INPUT', 'ids')
  const db = c.get('db')
  const projectId = c.get('projectId')
  const current = await db
    .selectFrom('deal_label')
    .select('id')
    .where('project_id', '=', projectId)
    .forUpdate()
    .execute()
  const known = new Set(current.map((r) => r.id))
  if (ids.length !== known.size || !ids.every((id) => known.has(id))) {
    return fail(c, 400, 'INVALID_ORDER')
  }
  await sql`
    update deal_label as l
    set position = o.ord, updated_at = now()
    from unnest(${ids}::uuid[]) with ordinality as o (id, ord)
    where l.id = o.id and l.project_id = ${projectId}
  `.execute(db)
  await recordInRequest(c, { action: 'deal_label.reordered', details: { after: { ids } } })
  return c.json<DealLabelSummary[]>(await listDealLabels(db, projectId))
}

/** Удаление настоящее: связи со сделками уходят каскадом; ответ — со скольких сделок снята. */
async function deleteLabel(c: Ctx) {
  const label = await lockLabel(c, c.req.param('id') ?? '')
  if (!label) return fail(c, 404, 'LABEL_NOT_FOUND')
  const db = c.get('db')
  const projectId = c.get('projectId')
  // Метка заблокирована (FOR UPDATE): новая связь с ней ждёт конца транзакции, счёт точен.
  const links = await db
    .selectFrom('deal_label_link')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('label_id', '=', label.id)
    .where('project_id', '=', projectId)
    .executeTakeFirst()
  const dealCount = Number(links?.count ?? 0)
  await db
    .deleteFrom('deal_label')
    .where('id', '=', label.id)
    .where('project_id', '=', projectId)
    .execute()
  await recordInRequest(c, {
    action: 'deal_label.deleted',
    entity: { type: 'deal_label', id: label.id },
    details: { before: { name: label.name, color: label.color }, dealCount },
  })
  return c.json<DealLabelDeleteResult>({ dealCount })
}

/** Маршруты справочника меток: `/api/v1/deal-labels`. Ключу API открыт только список. */
export function dealLabelsRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(listDealLabelsRoute, async (c) =>
    c.json<DealLabelSummary[], 200>(await listDealLabels(c.get('db'), c.get('projectId')), 200),
  )
  return (
    app
      .post('/', requirePermission('pipelines', 'create'), createLabel)
      // …/order — до …/:id: иначе «order» читался бы как id метки.
      .put('/order', requirePermission('pipelines', 'edit'), reorderLabels)
      .patch('/:id', requirePermission('pipelines', 'edit'), updateLabel)
      .delete('/:id', requirePermission('pipelines', 'delete'), deleteLabel)
  )
}
