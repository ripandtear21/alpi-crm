import type { Database } from '@alpi/db'
import {
  isStageRottingDays,
  PIPELINE_CODE,
  type PipelineAccess,
  type PipelineSummary,
  pipelineAllowed,
  type StageSummary,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, sql } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import { pipelineInAccess } from '../deals/scope.ts'
import { moveRulesOffStage } from '../fields/stage-rules.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { inSavepoint } from '../roles/roles.ts'
import { routePipeline } from './access.ts'
import { getCardFields, putCardFields } from './card-fields.ts'
import {
  type Ctx,
  fail,
  invalid,
  isoOrNull,
  readBody,
  readIds,
  readName,
  reorder,
  reorderVisible,
  UUID,
  uniqueRefusal,
} from './directory.ts'
import { listPipelinesRoute, listStagesRoute } from './openapi.ts'
import { getRequiredFields, putRequiredFields } from './required-fields.ts'
import type { StageDealsChecker } from './stage-deals.ts'

// Воронки и этапы проекта (тикет crm-deals/02): `/api/v1/pipelines`. Читает каждый с правом
// «сделки: смотреть» (канбан и карточка сделки показывают воронки и этапы); меняет — право
// «воронки и этапы». Охвата у воронок нет: это настройки проекта, а не записи с ответственным, — но
// роль видит только открытые ей (тикет crm-build/33): закрытой нет в списках, и по id она — 404.
// Код воронки уникален в проекте, «воронка допродаж» — не больше одной: это держит база
// (migrations/0008_pipelines.ts). Каждое изменение пишется в журнал проекта той же транзакцией.
// Ни один запрос не трогает сделки (ADR 0003): архив воронки и удаление этапа меняют только
// отметку; удаление этапа ещё переводит правила обязательности полей на следующий этап
// (fields/stage-rules.ts). Поля карточки канбана воронки — card-fields.ts (тикет crm-fields/07),
// обязательные системные поля сделки — required-fields.ts (тикет crm-fields/11).
// У этапа — срок неактивности «Неактивна (днів)» (тикет crm-filters/14): его читают фильтр
// «час неактивності» и отметка застоявшейся сделки на канбане (deals/board.ts).

interface PipelineRow {
  id: string
  code: string
  name: string
  position: number
  is_upsell: boolean
  archived_at: Date | string | null
}

interface StageRow {
  id: string
  pipeline_id: string
  name: string
  position: number
  rotting_days: number | null
}

/**
 * Этап в ответах воронок: вдобавок к StageSummary — срок неактивности «Неактивна (днів)»
 * (тикет crm-filters/14): через сколько дней без обновления открытая сделка этапа застоялась;
 * null — выключено.
 */
export interface StageView extends StageSummary {
  rottingDays: number | null
}

/** Воронка в ответах `/v1/pipelines`: этапы со сроком неактивности. */
export interface PipelineView extends Omit<PipelineSummary, 'stages'> {
  stages: StageView[]
}

function stageSummary(row: StageRow): StageView {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    name: row.name,
    position: row.position,
    rottingDays: row.rotting_days,
  }
}

/** Действующие (не удалённые) этапы воронок `pipelineIds` по порядку. */
async function liveStages(db: Kysely<Database>, pipelineIds: string[]): Promise<StageRow[]> {
  if (pipelineIds.length === 0) return []
  return db
    .selectFrom('stage')
    .select(['id', 'pipeline_id', 'name', 'position', 'rotting_days'])
    .where('pipeline_id', 'in', pipelineIds)
    .where('deleted_at', 'is', null)
    .orderBy('position')
    .orderBy('created_at')
    .orderBy('id')
    .execute()
}

/** Открытые `access` воронки проекта (или одна — `pipelineId`) с действующими этапами, по порядку. */
export async function listPipelines(
  db: Kysely<Database>,
  access: PipelineAccess,
  pipelineId?: string,
): Promise<PipelineView[]> {
  let query = db
    .selectFrom('pipeline')
    .select(['id', 'code', 'name', 'position', 'is_upsell', 'archived_at'])
    .where(pipelineInAccess(sql.ref('pipeline.id'), access))
    .orderBy('position')
    .orderBy('created_at')
    .orderBy('id')
  if (pipelineId !== undefined) query = query.where('id', '=', pipelineId)
  const pipelines: PipelineRow[] = await query.execute()
  const stages = await liveStages(
    db,
    pipelines.map((p) => p.id),
  )
  return pipelines.map((p) => ({
    id: p.id,
    code: p.code,
    name: p.name,
    position: p.position,
    isUpsell: p.is_upsell,
    archivedAt: isoOrNull(p.archived_at),
    stages: stages.filter((s) => s.pipeline_id === p.id).map(stageSummary),
  }))
}

/**
 * Воронка после записи — тому, кто её создал или изменил: и новая, закрытая роли со списком (тикет
 * crm-build/33), — её данные он только что прислал сам.
 */
async function pipelineSummary(db: Kysely<Database>, id: string): Promise<PipelineView> {
  const [pipeline] = await listPipelines(db, 'all', id)
  if (!pipeline) throw new Error('воронка пропала в той же транзакции')
  return pipeline
}

/** Воронки роли запроса: requirePermission маршрута уже загрузил её. */
const accessOf = (c: Ctx) => c.get('access').permissions.pipelines

/** Воронка `:id`, открытая роли, заблокированная до конца транзакции; undefined — нет такой. */
const lockPipeline = (c: Ctx) => routePipeline(c, { lock: true })

/** Действующий этап воронки, заблокированный до конца транзакции. */
async function lockStage(
  db: Kysely<Database>,
  pipelineId: string,
  stageId: string,
): Promise<StageRow | undefined> {
  if (!UUID.test(stageId)) return undefined
  return db
    .selectFrom('stage')
    .select(['id', 'pipeline_id', 'name', 'position', 'rotting_days'])
    .where('id', '=', stageId)
    .where('pipeline_id', '=', pipelineId)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .executeTakeFirst()
}

async function nextPosition(
  db: Kysely<Database>,
  table: 'pipeline' | 'stage',
  pipelineId?: string,
): Promise<number> {
  let query = db.selectFrom(table).select((eb) => eb.fn.max('position').as('max'))
  if (table === 'stage' && pipelineId !== undefined) {
    query = query.where('pipeline_id', '=', pipelineId)
  }
  const row = await query.executeTakeFirst()
  return Number(row?.max ?? 0) + 1
}

function readCode(value: unknown): string | null {
  return typeof value === 'string' && PIPELINE_CODE.test(value) ? value : null
}

interface PipelineChange {
  name?: string
  code?: string
  isUpsell?: boolean
  archived?: boolean
}

/** Изменение воронки из тела; строка — какое поле неверно. */
function readPipelineChange(body: Record<string, unknown>): PipelineChange | string {
  const change: PipelineChange = {}
  if (body.name !== undefined) {
    const name = readName(body.name)
    if (!name) return 'name'
    change.name = name
  }
  if (body.code !== undefined) {
    const code = readCode(body.code)
    if (!code) return 'code'
    change.code = code
  }
  if (body.isUpsell !== undefined) {
    if (typeof body.isUpsell !== 'boolean') return 'isUpsell'
    change.isUpsell = body.isUpsell
  }
  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') return 'archived'
    change.archived = body.archived
  }
  return Object.keys(change).length === 0 ? '' : change
}

async function createPipeline(c: Ctx) {
  const body = await readBody(c)
  const name = readName(body?.name)
  if (!name) return invalid(c, 'name')
  const code = readCode(body?.code)
  if (!code) return invalid(c, 'code')
  if (body?.isUpsell !== undefined && typeof body.isUpsell !== 'boolean') {
    return invalid(c, 'isUpsell')
  }
  const isUpsell = body?.isUpsell === true
  const db = c.get('db')
  let id: string
  try {
    id = await inSavepoint(db, async () => {
      const row = await db
        .insertInto('pipeline')
        .values({
          project_id: c.get('projectId'),
          code,
          name,
          is_upsell: isUpsell,
          position: await nextPosition(db, 'pipeline'),
          created_by: c.get('session').user.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return row.id
    })
  } catch (error) {
    const code = uniqueRefusal(error)
    if (code) return fail(c, 409, code)
    throw error
  }
  await recordInRequest(c, {
    action: 'pipeline.created',
    entity: { type: 'pipeline', id },
    details: { after: { name, code, isUpsell } },
  })
  return c.json<PipelineView>(await pipelineSummary(db, id), 201)
}

async function updatePipeline(c: Ctx) {
  const body = await readBody(c)
  if (!body) return invalid(c, '')
  const change = readPipelineChange(body)
  if (typeof change === 'string') return invalid(c, change)
  const db = c.get('db')
  const pipeline = await lockPipeline(c)
  if (!pipeline) return fail(c, 404, 'NOT_FOUND')

  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  const set: Record<string, unknown> = {}
  if (change.name !== undefined && change.name !== pipeline.name) {
    before.name = pipeline.name
    after.name = change.name
    set.name = change.name
  }
  if (change.code !== undefined && change.code !== pipeline.code) {
    before.code = pipeline.code
    after.code = change.code
    set.code = change.code
  }
  if (change.isUpsell !== undefined && change.isUpsell !== pipeline.is_upsell) {
    before.isUpsell = pipeline.is_upsell
    after.isUpsell = change.isUpsell
    set.is_upsell = change.isUpsell
  }
  if (change.archived !== undefined && change.archived !== (pipeline.archived_at !== null)) {
    before.archived = pipeline.archived_at !== null
    after.archived = change.archived
    set.archived_at = change.archived ? sql`now()` : null
  }
  if (Object.keys(set).length > 0) {
    try {
      await inSavepoint(db, () =>
        db
          .updateTable('pipeline')
          .set({ ...set, updated_at: sql`now()` })
          .where('id', '=', pipeline.id)
          .execute(),
      )
    } catch (error) {
      const code = uniqueRefusal(error)
      if (code) return fail(c, 409, code)
      throw error
    }
    await recordInRequest(c, {
      action: 'pipeline.updated',
      entity: { type: 'pipeline', id: pipeline.id },
      details: { name: change.name ?? pipeline.name, before, after },
    })
  }
  return c.json<PipelineView>(await pipelineSummary(db, pipeline.id))
}

async function reorderPipelines(c: Ctx) {
  const ids = readIds(await readBody(c))
  if (!ids) return invalid(c, 'ids')
  const db = c.get('db')
  const current = await db
    .selectFrom('pipeline')
    .select('id')
    .orderBy('position')
    .forUpdate()
    .execute()
  // Роль со списком переставляет открытые ей воронки, закрытые остаются на своих местах.
  const all = current.map((r) => r.id)
  const visible = new Set(all.filter((id) => pipelineAllowed(accessOf(c), id)))
  if (!(await reorderVisible(db, 'pipeline', all, visible, ids))) {
    return fail(c, 400, 'INVALID_ORDER')
  }
  await recordInRequest(c, { action: 'pipeline.reordered', details: { after: { ids } } })
  return c.json<PipelineView[]>(await listPipelines(db, accessOf(c)))
}

async function listStages(c: Ctx) {
  const db = c.get('db')
  const pipeline = await routePipeline(c)
  if (!pipeline) return fail(c, 404, 'NOT_FOUND')
  return c.json<StageView[]>((await liveStages(db, [pipeline.id])).map(stageSummary))
}

async function createStage(c: Ctx) {
  const name = readName((await readBody(c))?.name)
  if (!name) return invalid(c, 'name')
  const db = c.get('db')
  const pipeline = await lockPipeline(c)
  if (!pipeline) return fail(c, 404, 'NOT_FOUND')
  const row = await db
    .insertInto('stage')
    .values({
      project_id: c.get('projectId'),
      pipeline_id: pipeline.id,
      name,
      position: await nextPosition(db, 'stage', pipeline.id),
      created_by: c.get('session').user.id,
    })
    .returning(['id', 'pipeline_id', 'name', 'position', 'rotting_days'])
    .executeTakeFirstOrThrow()
  await recordInRequest(c, {
    action: 'stage.created',
    entity: { type: 'stage', id: row.id },
    details: { pipeline: pipeline.name, after: { name } },
  })
  return c.json<StageView>(stageSummary(row), 201)
}

/**
 * Изменение этапа: название и (или) срок неактивности «Неактивна (днів)» (тикет crm-filters/14)
 * — целое 1…3650 или null (выключено). Поле, которого нет в теле, не меняется; пустое тело — 400.
 * В журнал — только изменившиеся поля.
 */
async function updateStage(c: Ctx) {
  const body = await readBody(c)
  const change: { name?: string; rotting_days?: number | null } = {}
  if (body && 'name' in body) {
    const name = readName(body.name)
    if (!name) return invalid(c, 'name')
    change.name = name
  }
  if (body && 'rottingDays' in body) {
    const days = body.rottingDays
    if (days !== null && !isStageRottingDays(days)) return invalid(c, 'rottingDays')
    change.rotting_days = days
  }
  if (change.name === undefined && change.rotting_days === undefined) return invalid(c, 'name')
  const db = c.get('db')
  const pipeline = await lockPipeline(c)
  const stage = pipeline && (await lockStage(db, pipeline.id, c.req.param('stageId') ?? ''))
  if (!pipeline || !stage) return fail(c, 404, 'NOT_FOUND')
  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  if (change.name !== undefined && change.name !== stage.name) {
    before.name = stage.name
    after.name = change.name
  }
  if (change.rotting_days !== undefined && change.rotting_days !== stage.rotting_days) {
    before.rottingDays = stage.rotting_days
    after.rottingDays = change.rotting_days
  }
  const updated = { ...stage, ...change }
  if (Object.keys(after).length > 0) {
    await db
      .updateTable('stage')
      .set({ name: updated.name, rotting_days: updated.rotting_days, updated_at: sql`now()` })
      .where('id', '=', stage.id)
      .execute()
    await recordInRequest(c, {
      action: 'stage.updated',
      entity: { type: 'stage', id: stage.id },
      details: { pipeline: pipeline.name, before, after },
    })
  }
  return c.json<StageView>(stageSummary(updated))
}

async function reorderStages(c: Ctx) {
  const ids = readIds(await readBody(c))
  if (!ids) return invalid(c, 'ids')
  const db = c.get('db')
  const pipeline = await lockPipeline(c)
  if (!pipeline) return fail(c, 404, 'NOT_FOUND')
  const current = await db
    .selectFrom('stage')
    .select('id')
    .where('pipeline_id', '=', pipeline.id)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .execute()
  if (
    !(await reorder(
      db,
      'stage',
      current.map((r) => r.id),
      ids,
    ))
  ) {
    return fail(c, 400, 'INVALID_ORDER')
  }
  await recordInRequest(c, {
    action: 'stage.reordered',
    entity: { type: 'pipeline', id: pipeline.id },
    details: { pipeline: pipeline.name, after: { ids } },
  })
  return c.json<StageView[]>((await liveStages(db, [pipeline.id])).map(stageSummary))
}

async function deleteStage(c: Ctx, stageDeals: StageDealsChecker) {
  const db = c.get('db')
  const pipeline = await lockPipeline(c)
  const stage = pipeline && (await lockStage(db, pipeline.id, c.req.param('stageId') ?? ''))
  if (!pipeline || !stage) return fail(c, 404, 'NOT_FOUND')
  if (await stageDeals.hasOpenDeals(db, stage.id)) return fail(c, 409, 'STAGE_HAS_OPEN_DEALS')
  // Правила «обязательно с этапа» — на следующий этап до отметки: база не даёт удалить этап, на
  // который ссылается правило (crm-fields/01).
  const movedFieldRules = await moveRulesOffStage(db, pipeline.id, stage.id)
  // Мягкое удаление: закрытые сделки на этапе остаются, в канбане и списках этапа нет.
  await db
    .updateTable('stage')
    .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
    .where('id', '=', stage.id)
    .execute()
  await recordInRequest(c, {
    action: 'stage.deleted',
    entity: { type: 'stage', id: stage.id },
    details: {
      pipeline: pipeline.name,
      before: { name: stage.name },
      ...(movedFieldRules > 0 ? { movedFieldRules } : {}),
    },
  })
  return c.body(null, 204)
}

/**
 * Маршруты воронок и этапов: `/api/v1/pipelines`. Ключу API открыто только чтение — список
 * воронок и этапы воронки (тикет crm-api/04, pipelines/openapi.ts).
 */
export function pipelinesRoutes({ stageDeals }: { stageDeals: StageDealsChecker }) {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(listPipelinesRoute, async (c) =>
    c.json<PipelineView[], 200>(await listPipelines(c.get('db'), accessOf(c)), 200),
  )
  app.openapi(listStagesRoute, (c) => listStages(c) as never)
  return (
    app
      .post('/', requirePermission('pipelines', 'create'), createPipeline)
      // /order — до /:id: иначе «order» читался бы как id воронки.
      .put('/order', requirePermission('pipelines', 'edit'), reorderPipelines)
      .put('/:id', requirePermission('pipelines', 'edit'), updatePipeline)
      .get('/:id/card-fields', requirePermission('deals', 'view'), getCardFields)
      .put('/:id/card-fields', requirePermission('pipelines', 'edit'), putCardFields)
      .get('/:id/required-fields', requirePermission('deals', 'view'), getRequiredFields)
      .put('/:id/required-fields', requirePermission('pipelines', 'edit'), putRequiredFields)
      .post('/:id/stages', requirePermission('pipelines', 'create'), createStage)
      .put('/:id/stages/order', requirePermission('pipelines', 'edit'), reorderStages)
      .put('/:id/stages/:stageId', requirePermission('pipelines', 'edit'), updateStage)
      .delete('/:id/stages/:stageId', requirePermission('pipelines', 'delete'), (c) =>
        deleteStage(c, stageDeals),
      )
  )
}
