import type { Database } from '@alpi/db'
import {
  type DealLabelColor,
  type DealLabelDeleteResult,
  type DealLabelSummary,
  type DealLabelsErrorCode,
  dealLabelColor,
  MAX_DEAL_LABEL_NAME_LENGTH,
  MAX_DEAL_LABELS_PER_PROJECT,
  type PipelineAccess,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, sql } from 'kysely'
import { audit, recordInRequest } from '../audit/record.ts'
import {
  authorOf,
  createdByKey,
  type FieldChange,
  type RequestAuthor,
  recordChanges,
} from '../change-log/record.ts'
import { refusalHook, typed } from '../contacts/http.ts'
import { dealInClosedPipeline } from '../deals/scope.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { type Ctx, readBody, readIds, UUID } from '../pipelines/directory.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import { createDealLabelRoute, listDealLabelsRoute, updateDealLabelRoute } from './openapi.ts'

// Справочник меток сделок (тикет crm-pipedrive-look/41; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных» — метки): `/api/v1/deal-labels`.
//
// - Читает каждый с правом «угоди: бачити» — и сессией, и ключом API (метки видны на сделках);
//   меняет — право «воронки» (`pipelines`: создавать / изменять / удалять), как типы задач и причины
//   проигрыша. Ключу API открыты создание и правка (тикет crm-integrations-api/31); порядок и
//   удаление — только сессия, ключу 403 API_KEY_NOT_ALLOWED: удаление метки окончательное.
// - Правки названия и цвета пишутся и в историю (change_log) — для отмены изменений ключа
//   (history/key-undo/directories.ts).
// - Удаление настоящее, не в архив: связи со сделками уходят каскадом (migrations/0050), ответ —
//   со скольких сделок метка снята.
// - Название уникально в проекте без учёта регистра (индекс deal_label_name_key) — повтор 409;
//   не больше MAX_DEAL_LABELS_PER_PROJECT меток в проекте — 422. Предел держит рекомендательная блокировка проекта на
//   время транзакции: два одновременных создания не проскочат сотую метку вдвоём.
// - Метка ищется по id и проекту запроса: чужая — 404 и в коде, и под политикой RLS.

export interface DealLabelRow {
  id: string
  name: string
  color: string
  position: number
}

export const LABEL_COLUMNS = ['id', 'name', 'color', 'position'] as const

const UNIQUE_VIOLATION = '23505'
const NAME_INDEX = 'deal_label_name_key'

function summary(row: DealLabelRow): DealLabelSummary {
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
    .select(LABEL_COLUMNS)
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
async function lockLabel(c: Ctx, id: string): Promise<DealLabelRow | undefined> {
  if (!UUID.test(id)) return undefined
  return c
    .get('db')
    .selectFrom('deal_label')
    .select(LABEL_COLUMNS)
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

export interface DealLabelChange {
  name?: string
  color?: DealLabelColor
}

/** Изменение метки: название и/или цвет; строка — какое поле неверно ('' — тело пустое). */
function readChange(body: Record<string, unknown> | null): DealLabelChange | string {
  if (!body) return ''
  const change: DealLabelChange = {}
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

/** Поле метки в истории → столбец; по ним же отмена возвращает прежнее (history/key-undo). */
export const LABEL_FIELDS = { name: 'name', color: 'color' } as const

/**
 * Меняет название и цвет заблокированной метки `label`, с журналом и историей. Название занято
 * другой меткой — null, ничего не изменилось.
 */
export async function changeDealLabel(
  author: RequestAuthor,
  label: DealLabelRow,
  change: DealLabelChange,
): Promise<DealLabelRow | null> {
  const changes: FieldChange[] = []
  for (const key of Object.values(LABEL_FIELDS)) {
    const after = change[key]
    if (after !== undefined && after !== label[key]) {
      changes.push({ field: key, before: label[key], after })
    }
  }
  if (changes.length === 0) return label
  const { db, projectId } = author
  let row: DealLabelRow
  try {
    row = await inSavepoint(db, () =>
      db
        .updateTable('deal_label')
        .set({ ...change, updated_at: sql`now()` })
        .where('id', '=', label.id)
        .where('project_id', '=', projectId)
        .returning(LABEL_COLUMNS)
        .executeTakeFirstOrThrow(),
    )
  } catch (error) {
    if (nameTaken(error)) return null
    throw error
  }
  const valuesOf = (side: 'before' | 'after') =>
    Object.fromEntries(changes.map((item) => [item.field, item[side]]))
  await audit.record(db, projectId, {
    action: 'deal_label.updated',
    actorId: author.actorId,
    actorApiKeyId: author.actorApiKeyId ?? null,
    ip: author.ip ?? null,
    entity: { type: 'deal_label', id: label.id },
    details: { name: row.name, before: valuesOf('before'), after: valuesOf('after') },
  })
  await recordChanges(author, { type: 'deal_label', id: label.id }, changes)
  return row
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
  const author = authorOf(c)
  let row: DealLabelRow
  try {
    row = await inSavepoint(db, () =>
      db
        .insertInto('deal_label')
        .values({
          project_id: projectId,
          name,
          color,
          position: Number(stats?.max ?? 0) + 1,
          created_by: author.actorId,
        })
        .returning(LABEL_COLUMNS)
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
  await recordChanges(author, { type: 'deal_label', id: row.id }, createdByKey(author))
  return c.json<DealLabelSummary>(summary(row), 201)
}

async function updateLabel(c: Ctx) {
  const change = readChange(await readBody(c))
  if (typeof change === 'string') {
    return change === '' ? fail(c, 400, 'INVALID_INPUT') : fail(c, 400, 'INVALID_INPUT', change)
  }
  const label = await lockLabel(c, c.req.param('id') ?? '')
  if (!label) return fail(c, 404, 'LABEL_NOT_FOUND')
  const row = await changeDealLabel(authorOf(c), label, change)
  return row ? c.json<DealLabelSummary>(summary(row)) : fail(c, 409, 'LABEL_NAME_TAKEN')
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

/**
 * Удаляет заблокированную метку `label` насовсем, с журналом: связи со сделками уходят каскадом;
 * ответ — со скольких сделок снята.
 */
export async function removeDealLabel(author: RequestAuthor, label: DealLabelRow): Promise<number> {
  const { db, projectId } = author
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
  await audit.record(db, projectId, {
    action: 'deal_label.deleted',
    actorId: author.actorId,
    actorApiKeyId: author.actorApiKeyId ?? null,
    ip: author.ip ?? null,
    entity: { type: 'deal_label', id: label.id },
    details: { before: { name: label.name, color: label.color }, dealCount },
  })
  return dealCount
}

/** Сколько сделок с меткой `labelId` стоят в воронках, закрытых роли. */
async function closedDealsLabelled(
  db: Kysely<Database>,
  pipelines: PipelineAccess,
  labelId: string,
): Promise<number> {
  if (pipelines === 'all') return 0
  const row = await db
    .selectFrom('deal_label_link')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('label_id', '=', labelId)
    .where(dealInClosedPipeline(sql.ref('deal_label_link.deal_id'), pipelines))
    .executeTakeFirst()
  return Number(row?.count ?? 0)
}

async function deleteLabel(c: Ctx) {
  const label = await lockLabel(c, c.req.param('id') ?? '')
  if (!label) return fail(c, 404, 'LABEL_NOT_FOUND')
  // Сделки воронок, закрытых роли, ответ не считает (тикет crm-build/33).
  const { pipelines } = c.get('access').permissions
  const closed = await closedDealsLabelled(c.get('db'), pipelines, label.id)
  const removed = await removeDealLabel(authorOf(c), label)
  return c.json<DealLabelDeleteResult>({ dealCount: removed - closed })
}

/** Маршруты справочника меток: `/api/v1/deal-labels`. Ключу API открыты список, создание и правка. */
export function dealLabelsRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>({ defaultHook: refusalHook('INVALID_INPUT') })
  app.openapi(listDealLabelsRoute, async (c) =>
    c.json<DealLabelSummary[], 200>(await listDealLabels(c.get('db'), c.get('projectId')), 200),
  )
  app.openapi(createDealLabelRoute, async (c) => typed(await createLabel(c)))
  app.openapi(updateDealLabelRoute, async (c) => typed(await updateLabel(c)))
  return app
    .put('/order', requirePermission('pipelines', 'edit'), reorderLabels)
    .delete('/:id', requirePermission('pipelines', 'delete'), deleteLabel)
}
