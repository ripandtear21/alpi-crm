import type { Database } from '@alpi/db'
import {
  can,
  closedWithout,
  FIELD_ENTITY_RESOURCE,
  isRequirableSystemField,
  type PipelineRequiredFields,
  type PipelinesErrorCode,
  REQUIRABLE_SYSTEM_FIELDS,
  type RequirableSystemField,
  type RolePermissions,
  type SystemFieldRule,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import { fail, type Outcome, ok, refuse } from '../contacts/http.ts'
import { fieldVisible } from '../fields/access.ts'
import { retryBusy } from '../http/busy-retry.ts'
import { routePipeline } from './access.ts'
import { type Ctx, invalid, readBody, UUID } from './directory.ts'
import { type OwnRequiredField, ownFieldOf, requiredRules } from './required-rules.ts'

// Поля, обязательные с этапа воронки, кроме своих полей сделки (тикеты crm-fields/11 и 12;
// .scratch/crm-mvp/spec.md, 13.0.5, пункты 14 и 33). `GET /v1/pipelines/:id/required-fields` — право
// «сделки: смотреть»; `PUT` `{ rules: [{ field, stageId }], custom?: [{ fieldId, stageId }] }` — право
// «воронки и этапы»: заменяет правила воронки целиком. `rules` — системные поля, `custom` — свои поля
// контакта и организации; `custom` не прислан — правила на них остаются. Воронка, закрытая роли, — 404
// (тикет crm-build/33).
// `stageId` — этап, с которого поле обязательно, null — только при выигрыше; поля без правила в списке
// нет, пустой список — всё как без настройки. Этап чужой воронки или удалённый — 400 INVALID_INPUT.
// Правила читает проверка этапа (deals/system-requirements.ts): сделки, которые уже стоят на этапе,
// сохранение не трогает. Правила своих полей сделки — отдельно, в самом поле (fields/fields.ts).
//
// Правило на поле, закрытом для роли, ответ не называет: от него только этап (`hiddenStages`). Сохранение
// такое правило не трогает и поставить его не даёт — ответ тот же, что на поле, которого нет. Правило на
// архивном поле не действует и не показывается, но остаётся: вернётся поле — вернётся и оно.

interface StoredRule {
  field: string
  stageId: string | null
  /** Своё поле контакта или организации; null — системное. */
  own: OwnRequiredField | null
}

/** Правила воронки: системные — в порядке полей, за ними свои — по записям, группам и полям. */
async function loadRules(db: Kysely<Database>, pipelineId: string): Promise<StoredRule[]> {
  const rows = await requiredRules(db, pipelineId).execute()
  const system: StoredRule[] = REQUIRABLE_SYSTEM_FIELDS.flatMap((field) => {
    const row = rows.find((r) => r.field === field)
    return row ? [{ field, stageId: row.stage_id, own: null }] : []
  })
  const own = rows.flatMap((row): StoredRule[] => {
    const field = ownFieldOf(row)
    return field ? [{ field: row.field, stageId: row.stage_id, own: field }] : []
  })
  return [...system, ...own]
}

/** Видит ли роль системное поле в настройке (closedWithout, packages/shared). */
function systemVisible(permissions: RolePermissions, field: RequirableSystemField): boolean {
  const resource = closedWithout(field)
  return resource === null || can(permissions, resource, 'view')
}

/** Видит ли роль своё поле контакта или организации: раздел и группу поля. */
const ownVisible = (
  permissions: RolePermissions,
  field: Pick<OwnRequiredField, 'entity' | 'groupId'>,
): boolean =>
  can(permissions, FIELD_ENTITY_RESOURCE[field.entity], 'view') && fieldVisible(permissions, field)

const ruleVisible = (permissions: RolePermissions, { field, own }: StoredRule): boolean =>
  own === null
    ? isRequirableSystemField(field) && systemVisible(permissions, field)
    : ownVisible(permissions, own)

/** Правила, какими их видит роль. */
function rulesView(
  permissions: RolePermissions,
  stored: readonly StoredRule[],
): PipelineRequiredFields {
  const live = stored.filter(({ own }) => own === null || own.live)
  const visible = live.filter((rule) => ruleVisible(permissions, rule))
  return {
    rules: visible.flatMap(({ field, stageId, own }) =>
      own === null && isRequirableSystemField(field) ? [{ field, stageId }] : [],
    ),
    custom: visible.flatMap(({ stageId, own }) => {
      if (own === null) return []
      const { fieldId, entity, code, nameUk, nameRu } = own
      return [{ fieldId, entity, code, nameUk, nameRu, stageId }]
    }),
    hiddenStages: live
      .filter((rule) => !ruleVisible(permissions, rule))
      .map(({ stageId }) => stageId),
  }
}

interface RulesInput {
  rules: SystemFieldRule[]
  /** undefined — не прислано: правила своих полей остаются. */
  custom: { fieldId: string; stageId: string | null }[] | undefined
}

/** Правила из списка `raw`: `key` — ключ, под которым названо поле; строка — путь к неверному. */
function readList<T extends string>(
  raw: unknown,
  name: string,
  key: string,
  readField: (value: unknown) => T | undefined,
): { field: T; stageId: string | null }[] | string {
  if (!Array.isArray(raw)) return name
  const rules = new Map<T, { field: T; stageId: string | null }>()
  for (const [index, item] of raw.entries()) {
    const path = `${name}.${index}`
    if (typeof item !== 'object' || item === null) return path
    const { [key]: value, stageId, ...extra } = item as Record<string, unknown>
    if (Object.keys(extra).length > 0) return path
    const field = readField(value)
    if (field === undefined || rules.has(field)) return `${path}.${key}`
    if (stageId !== null && (typeof stageId !== 'string' || !UUID.test(stageId))) {
      return `${path}.stageId`
    }
    rules.set(field, { field, stageId: stageId === null ? null : stageId.toLowerCase() })
  }
  return [...rules.values()]
}

/** Тело `PUT`; строка — путь к неверному. */
function readRules(
  body: Record<string, unknown> | null,
  permissions: RolePermissions,
): RulesInput | string {
  if (!body || Object.keys(body).some((key) => key !== 'rules' && key !== 'custom')) return 'rules'
  const rules = readList(body.rules, 'rules', 'field', (value) =>
    isRequirableSystemField(value) && systemVisible(permissions, value) ? value : undefined,
  )
  if (typeof rules === 'string') return rules
  if (body.custom === undefined) return { rules, custom: undefined }
  const custom = readList(body.custom, 'custom', 'fieldId', (value) =>
    typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined,
  )
  if (typeof custom === 'string') return custom
  return { rules, custom: custom.map(({ field, stageId }) => ({ fieldId: field, stageId })) }
}

/** Номер первого правила, чьё поле поставить нельзя: нет его, архивное, поле сделки или закрытое роли. */
async function unusableField(
  db: Kysely<Database>,
  permissions: RolePermissions,
  custom: readonly { fieldId: string }[],
): Promise<number | undefined> {
  if (custom.length === 0) return undefined
  const fields = await db
    .selectFrom('field_definition')
    .select(['id', 'entity', 'group_id'])
    .where(
      'id',
      'in',
      custom.map((rule) => rule.fieldId),
    )
    .where('archived_at', 'is', null)
    .where('purge_requested_at', 'is', null)
    // Поле не удалят и не уберут в архив, пока правило пишется.
    .forShare()
    .execute()
  const usable = new Set(
    fields.flatMap(({ id, entity, group_id }) =>
      (entity === 'contact' || entity === 'organization') &&
      ownVisible(permissions, { entity, groupId: group_id })
        ? [id]
        : [],
    ),
  )
  const index = custom.findIndex((rule) => !usable.has(rule.fieldId))
  return index < 0 ? undefined : index
}

/**
 * Удаление своих полей, на которых стоят правила воронки, ждёт конца запроса: сохранение пишет эти
 * правила заново. Поле уже удаляют (fields/purge.ts) — ждём мы, и его правила в списке уже нет.
 */
const holdRuleFields = (db: Kysely<Database>, pipelineId: string) =>
  db
    .selectFrom('field_definition as f')
    .innerJoin('system_field_required_stage as r', 'r.field_id', 'f.id')
    .select('f.id')
    .where('r.pipeline_id', '=', pipelineId)
    .orderBy('f.id')
    .forKeyShare('f')
    .execute()

/** Правила для журнала действий: своё поле — id, без названия. */
const audited = (rules: readonly StoredRule[]) =>
  rules.map(({ field, stageId, own }) =>
    own === null ? { field, stageId } : { fieldId: own.fieldId, stageId },
  )

export async function getRequiredFields(c: Ctx) {
  const pipeline = await routePipeline(c)
  if (!pipeline) return fail(c, refuse(404, 'NOT_FOUND'))
  const stored = await loadRules(c.get('db'), pipeline.id)
  return c.json<PipelineRequiredFields>(rulesView(c.get('access').permissions, stored))
}

export async function putRequiredFields(c: Ctx) {
  const input = readRules(await readBody(c), c.get('access').permissions)
  if (typeof input === 'string') return invalid(c, input)
  // Сохранение берёт поля по id, а перестановка полей (fields/fields.ts, reorderFields) — по месту в
  // группе: вместе они могут ждать друг друга. Всё сохранение — записи одной транзакции, повторить его можно.
  const saved = await retryBusy(c.get('db'), () => saveRules(c, input))
  return saved.ok ? c.json<PipelineRequiredFields>(saved.value) : fail(c, saved)
}

async function saveRules(
  c: Ctx,
  input: RulesInput,
): Promise<Outcome<PipelineRequiredFields, PipelinesErrorCode>> {
  const { permissions } = c.get('access')
  // Воронка под блокировкой: удаление этапа (pipelines.ts, deleteStage) берёт её же.
  const pipeline = await routePipeline(c, { lock: true })
  if (!pipeline) return refuse(404, 'NOT_FOUND')
  const db = c.get('db')
  const given = [...input.rules, ...(input.custom ?? [])]
  const stageIds = [...new Set(given.flatMap((rule) => rule.stageId ?? []))]
  if (stageIds.length > 0) {
    const stages = await db
      .selectFrom('stage')
      .select('id')
      .where('id', 'in', stageIds)
      .where('pipeline_id', '=', pipeline.id)
      .where('deleted_at', 'is', null)
      .execute()
    if (stages.length < stageIds.length) return refuse(400, 'INVALID_INPUT', { path: 'stageId' })
  }
  const wrong = await unusableField(db, permissions, input.custom ?? [])
  if (wrong !== undefined) {
    return refuse(400, 'INVALID_INPUT', { path: `custom.${wrong}.fieldId` })
  }

  await holdRuleFields(db, pipeline.id)
  const before = await loadRules(db, pipeline.id)
  // Правила, которых роль не видит или не прислала, остаются.
  const kept = before.filter(
    (rule) =>
      !ruleVisible(permissions, rule) ||
      (rule.own !== null && (input.custom === undefined || !rule.own.live)),
  )
  const next = [
    ...kept.map(({ field, stageId, own }) => ({
      field,
      stage_id: stageId,
      field_id: own?.fieldId ?? null,
    })),
    ...input.rules.map(({ field, stageId }) => ({
      field: field as string,
      stage_id: stageId,
      field_id: null,
    })),
    ...(input.custom ?? []).map(({ fieldId, stageId }) => ({
      field: `custom:${fieldId}`,
      stage_id: stageId,
      field_id: fieldId,
    })),
  ]
  const same =
    next.length === before.length &&
    next.every((rule) =>
      before.some((old) => old.field === rule.field && old.stageId === rule.stage_id),
    )
  if (same) return ok(rulesView(permissions, before))
  await db
    .deleteFrom('system_field_required_stage')
    .where('pipeline_id', '=', pipeline.id)
    .execute()
  if (next.length > 0) {
    await db
      .insertInto('system_field_required_stage')
      .values(
        next.map((rule) => ({
          project_id: c.get('projectId'),
          pipeline_id: pipeline.id,
          ...rule,
        })),
      )
      .execute()
  }
  await db
    .updateTable('pipeline')
    .set({ updated_at: sql`now()` })
    .where('id', '=', pipeline.id)
    .execute()
  const after = await loadRules(db, pipeline.id)
  await recordInRequest(c, {
    action: 'pipeline.updated',
    entity: { type: 'pipeline', id: pipeline.id },
    details: {
      name: pipeline.name,
      before: { requiredFields: audited(before) },
      after: { requiredFields: audited(after) },
    },
  })
  return ok(rulesView(permissions, after))
}
