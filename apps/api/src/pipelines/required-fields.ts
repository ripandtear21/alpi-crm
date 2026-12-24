import type { Database } from '@alpi/db'
import {
  isRequirableSystemField,
  type PipelineRequiredFields,
  REQUIRABLE_SYSTEM_FIELDS,
  type SystemFieldRule,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import { routePipeline } from './access.ts'
import { type Ctx, fail, invalid, readBody, UUID } from './directory.ts'

// Обязательные системные поля сделки в воронке (тикет crm-fields/11; .scratch/crm-mvp/spec.md,
// 13.0.5, пункт 33). `GET /v1/pipelines/:id/required-fields` — право «сделки: смотреть»;
// `PUT` `{ rules: [{ field, stageId }] }` — право «воронки и этапы»: заменяет правила воронки целиком.
// Воронка, закрытая роли, — 404 (тикет crm-build/33).
// `stageId` — этап, с которого поле обязательно, null — только при выигрыше; поля без правила в списке
// нет, пустой список — всё как без настройки. Этап чужой воронки или удалённый — 400 INVALID_INPUT.
// Правила читает проверка этапа (deals/system-requirements.ts): сделки, которые уже стоят на этапе,
// сохранение не трогает. Правила своих полей — отдельно, в самом поле (fields/fields.ts).

/** Правила воронки в порядке полей. */
async function loadRules(db: Kysely<Database>, pipelineId: string): Promise<SystemFieldRule[]> {
  const rows = await db
    .selectFrom('system_field_required_stage')
    .select(['field', 'stage_id'])
    .where('pipeline_id', '=', pipelineId)
    .execute()
  return REQUIRABLE_SYSTEM_FIELDS.flatMap((field) => {
    const row = rows.find((r) => r.field === field)
    return row ? [{ field, stageId: row.stage_id }] : []
  })
}

/** Правила из тела в порядке полей; строка — путь к неверному. */
function readRules(body: Record<string, unknown> | null): SystemFieldRule[] | string {
  const raw = body?.rules
  if (!body || Object.keys(body).some((key) => key !== 'rules') || !Array.isArray(raw)) {
    return 'rules'
  }
  const rules = new Map<string, SystemFieldRule>()
  for (const [index, item] of raw.entries()) {
    const path = `rules.${index}`
    if (typeof item !== 'object' || item === null) return path
    const { field, stageId, ...extra } = item as Record<string, unknown>
    if (Object.keys(extra).length > 0) return path
    if (!isRequirableSystemField(field) || rules.has(field)) return `${path}.field`
    if (stageId !== null && (typeof stageId !== 'string' || !UUID.test(stageId))) {
      return `${path}.stageId`
    }
    rules.set(field, { field, stageId: stageId === null ? null : stageId.toLowerCase() })
  }
  return REQUIRABLE_SYSTEM_FIELDS.flatMap((field) => rules.get(field) ?? [])
}

export async function getRequiredFields(c: Ctx) {
  const pipeline = await routePipeline(c)
  if (!pipeline) return fail(c, 404, 'NOT_FOUND')
  return c.json<PipelineRequiredFields>({ rules: await loadRules(c.get('db'), pipeline.id) })
}

export async function putRequiredFields(c: Ctx) {
  const rules = readRules(await readBody(c))
  if (typeof rules === 'string') return invalid(c, rules)
  // Воронка под блокировкой: удаление этапа (pipelines.ts, deleteStage) берёт её же.
  const pipeline = await routePipeline(c, { lock: true })
  if (!pipeline) return fail(c, 404, 'NOT_FOUND')
  const db = c.get('db')
  const stageIds = [...new Set(rules.flatMap((rule) => rule.stageId ?? []))]
  if (stageIds.length > 0) {
    const stages = await db
      .selectFrom('stage')
      .select('id')
      .where('id', 'in', stageIds)
      .where('pipeline_id', '=', pipeline.id)
      .where('deleted_at', 'is', null)
      .execute()
    if (stages.length < stageIds.length) return invalid(c, 'stageId')
  }
  const before = await loadRules(db, pipeline.id)
  if (JSON.stringify(before) !== JSON.stringify(rules)) {
    await db
      .deleteFrom('system_field_required_stage')
      .where('pipeline_id', '=', pipeline.id)
      .execute()
    if (rules.length > 0) {
      await db
        .insertInto('system_field_required_stage')
        .values(
          rules.map(({ field, stageId }) => ({
            project_id: c.get('projectId'),
            pipeline_id: pipeline.id,
            field,
            stage_id: stageId,
          })),
        )
        .execute()
    }
    await db
      .updateTable('pipeline')
      .set({ updated_at: sql`now()` })
      .where('id', '=', pipeline.id)
      .execute()
    await recordInRequest(c, {
      action: 'pipeline.updated',
      entity: { type: 'pipeline', id: pipeline.id },
      details: {
        name: pipeline.name,
        before: { requiredFields: before },
        after: { requiredFields: rules },
      },
    })
  }
  return c.json<PipelineRequiredFields>({ rules })
}
