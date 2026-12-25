import {
  type FieldDefinitionSummary,
  type FieldValueProblem,
  fieldGroupAccess,
  isRequirableSystemField,
  type MissingRecordField,
  type MissingSystemField,
  type PipelineSummary,
  type RequiredFieldName,
  type RequiredFieldsMissing,
  type RolePermissions,
} from '@alpi/shared'
import { visibleInPipeline } from './custom-field-groups.tsx'
import type { CustomValues } from './custom-fields-api.tsx'
import { checkDraft, type FieldDraft, initialDraft, isEmptyFieldValue } from './field-values.ts'

// Обязательные пользовательские поля на экране (тикет crm-fields/04): какие поля показать в
// форме создания записи и как собрать значения формы заполнения в `custom` запроса. Решает
// сервер (apps/api/src/fields/requirements.ts): экран лишь заранее показывает те же поля, а на
// ответ 422 открывает форму со списком из ответа.

/** Отказ API о незаполненных обязательных полях: STAGE_REQUIREMENTS_MISSING, REQUIRED_FIELDS_MISSING. */
export const REQUIRED_FIELDS_CODES = ['STAGE_REQUIREMENTS_MISSING', 'REQUIRED_FIELDS_MISSING']

/** `details` ответа 422 об обязательных полях; не тот вид — null. */
export function readRequiredFieldsMissing(
  code: string,
  details: Record<string, unknown> | null | undefined,
): RequiredFieldsMissing | null {
  if (!REQUIRED_FIELDS_CODES.includes(code) || !details) return null
  const fields = Array.isArray(details.fields)
    ? details.fields.filter((f): f is string => typeof f === 'string')
    : []
  const names = Array.isArray(details.names)
    ? details.names.filter(
        (n): n is RequiredFieldName =>
          typeof n === 'object' && n !== null && typeof (n as RequiredFieldName).code === 'string',
      )
    : []
  const hiddenCount = typeof details.hiddenCount === 'number' ? details.hiddenCount : 0
  // Системные поля сделки (тикет crm-fields/11): код и может ли человек заполнить поле сам.
  const system = Array.isArray(details.system)
    ? details.system.filter(
        (f): f is MissingSystemField =>
          typeof f === 'object' &&
          f !== null &&
          isRequirableSystemField((f as MissingSystemField).code) &&
          typeof (f as MissingSystemField).fillable === 'boolean',
      )
    : []
  // Свои поля контакта и организации сделки (тикет crm-fields/12).
  const records = Array.isArray(details.records)
    ? details.records.filter(
        (f): f is MissingRecordField =>
          typeof f === 'object' &&
          f !== null &&
          ['contact', 'organization'].includes((f as MissingRecordField).entity) &&
          typeof (f as MissingRecordField).code === 'string' &&
          typeof (f as MissingRecordField).nameUk === 'string' &&
          typeof (f as MissingRecordField).fillable === 'boolean',
      )
    : []
  return {
    fields,
    names,
    hiddenCount,
    ...(system.length > 0 ? { system } : {}),
    ...(records.length > 0 ? { records } : {}),
  }
}

/**
 * Недостающие системные поля после нового отказа `next`: спрошенные раньше (`asked`) остаются.
 * Отказ ничего не записал, поэтому их значения нужны и следующей попытке, а в новом отказе этих
 * полей уже нет. Поле из нового отказа — как в нём; «заповнити не можна» из прежнего — уже не ответ.
 */
export const mergeSystemMissing = (
  asked: readonly MissingSystemField[],
  next: readonly MissingSystemField[],
): MissingSystemField[] => mergeFillable(asked, next, (a, b) => a.code === b.code)

/** То же для своих полей контакта и организации. */
export const mergeRecordsMissing = (
  asked: readonly MissingRecordField[],
  next: readonly MissingRecordField[],
): MissingRecordField[] =>
  mergeFillable(asked, next, (a, b) => a.code === b.code && a.entity === b.entity)

const mergeFillable = <T extends { fillable: boolean }>(
  asked: readonly T[],
  next: readonly T[],
  same: (a: T, b: T) => boolean,
): T[] => [
  ...asked.filter((field) => field.fillable && !next.some((item) => same(item, field))),
  ...next,
]

/**
 * То же для всего отказа: из своих полей остаются `editable` — те, что человек заполнял в форме.
 * Прежние поля — на своих местах, новые — после них.
 */
export function mergeMissing(
  asked: RequiredFieldsMissing,
  next: RequiredFieldsMissing,
  editable: readonly string[],
): RequiredFieldsMissing {
  const kept = asked.fields.filter((code) => editable.includes(code) || next.fields.includes(code))
  const named = asked.names.filter(
    (name) => kept.includes(name.code) && !next.names.some((item) => item.code === name.code),
  )
  const system = mergeSystemMissing(asked.system ?? [], next.system ?? [])
  const records = mergeRecordsMissing(asked.records ?? [], next.records ?? [])
  return {
    fields: [...kept, ...next.fields.filter((code) => !kept.includes(code))],
    names: [...named, ...next.names],
    hiddenCount: next.hiddenCount,
    ...(system.length > 0 ? { system } : {}),
    ...(records.length > 0 ? { records } : {}),
  }
}

/** Куда ставят сделку: на этап или в выигранные. */
export type RequiredTarget = { stageId: string } | { won: true }

/**
 * Действует ли в `to` правило «с этапа `from`»; null — «только при выигрыше». Выигрыш требует всего, что
 * требует воронка.
 */
export function requiredAt(
  pipeline: PipelineSummary,
  from: string | null,
  to: RequiredTarget,
): boolean {
  if ('won' in to) return true
  const order = (id: string | null) => pipeline.stages.findIndex((stage) => stage.id === id)
  return order(from) !== -1 && order(from) <= order(to.stageId)
}

/**
 * Поля сделки, обязательные в воронке `pipeline`, чтобы поставить её на этап `stageId` («всегда» и
 * «с этапа X», где X не позже выбранного) или выиграть («всегда» и любое правило воронки) — как
 * StageTarget сервера (apps/api/src/deals/stage-requirements.ts). Только видимые в воронке и не
 * архивные.
 */
export function requiredFor(
  fields: readonly FieldDefinitionSummary[],
  pipeline: PipelineSummary,
  to: RequiredTarget,
): FieldDefinitionSummary[] {
  return fields.filter((field) => {
    if (field.archivedAt !== null || field.purgeRequestedAt !== null) return false
    if (!visibleInPipeline(field, pipeline.id)) return false
    if (field.required.mode === 'always') return true
    if (field.required.mode !== 'stages') return false
    const rule = field.required.stages.find((s) => s.pipelineId === pipeline.id)
    return rule !== undefined && requiredAt(pipeline, rule.stageId, to)
  })
}

/** Поля «всегда» контакта или организации: их форма создания показывает сразу. */
export function requiredAlways(
  fields: readonly FieldDefinitionSummary[],
): FieldDefinitionSummary[] {
  return fields.filter(
    (field) =>
      field.archivedAt === null &&
      field.purgeRequestedAt === null &&
      field.required.mode === 'always',
  )
}

/**
 * Поля, которые роль заполняет сама (группа «изменять»), и поля групп «только чтение»: их
 * значение сервер не примет (403 CUSTOM_FIELD_READ_ONLY), форма показывает их без правки и не
 * отправляет. `permissions` ещё не загружены (null) — все поля заполняемые: решит сервер.
 */
export function splitByAccess(
  fields: readonly FieldDefinitionSummary[],
  permissions: RolePermissions | null,
): { editable: FieldDefinitionSummary[]; readOnly: FieldDefinitionSummary[] } {
  if (permissions === null) return { editable: [...fields], readOnly: [] }
  const editable: FieldDefinitionSummary[] = []
  const readOnly: FieldDefinitionSummary[] = []
  for (const field of fields) {
    const access = fieldGroupAccess(permissions, { id: field.groupId, entity: field.entity })
    if (access === 'edit') editable.push(field)
    else readOnly.push(field)
  }
  return { editable, readOnly }
}

/**
 * Остальные поля формы создания (тикет crm-deals/31): не из `required`, действующие, видимые в
 * воронке и из групп, которые роль заполняет. Права ещё не загружены — пусто.
 */
export function optionalFields(
  fields: readonly FieldDefinitionSummary[],
  required: readonly FieldDefinitionSummary[],
  permissions: RolePermissions | null,
  pipelineId?: string,
): FieldDefinitionSummary[] {
  if (permissions === null) return []
  const rest = fields.filter(
    (field) =>
      field.archivedAt === null &&
      field.purgeRequestedAt === null &&
      visibleInPipeline(field, pipelineId) &&
      !required.includes(field),
  )
  return splitByAccess(rest, permissions).editable
}

/** Черновики полей формы: из значений записи (`values`) или пустые. */
export function requiredDrafts(
  fields: readonly FieldDefinitionSummary[],
  values: CustomValues = {},
): Record<string, FieldDraft> {
  return Object.fromEntries(fields.map((f) => [f.code, initialDraft(f.type, values[f.code])]))
}

/** Почему поле формы не годится: пусто или значение не по типу. */
export type RequiredFieldProblem = 'required' | FieldValueProblem

export type CollectedValues =
  | { ok: true; custom: CustomValues }
  | { ok: false; problems: Record<string, RequiredFieldProblem> }

/**
 * Значения формы для `custom` запроса: каждое поле заполнено и проходит ту же проверку, что на
 * сервере. `values` — значения записи (уже выбранные архивный вариант и отключённый участник
 * остаются допустимыми).
 */
export function collectRequired(
  fields: readonly FieldDefinitionSummary[],
  drafts: Readonly<Record<string, FieldDraft>>,
  values: CustomValues = {},
): CollectedValues {
  const custom: CustomValues = {}
  const problems: Record<string, RequiredFieldProblem> = {}
  for (const field of fields) {
    const draft = drafts[field.code] ?? initialDraft(field.type, undefined)
    const checked = checkDraft(field, draft, { previous: values[field.code] ?? null })
    if (!checked.ok) problems[field.code] = checked.problem
    else if (isEmptyFieldValue(checked.value)) problems[field.code] = 'required'
    else custom[field.code] = checked.value
  }
  return Object.keys(problems).length > 0 ? { ok: false, problems } : { ok: true, custom }
}

/**
 * Необязательные поля формы создания (тикет crm-deals/31): в `custom` идут только заполненные;
 * значение не по типу — ошибка у поля, как у обязательных.
 */
export function collectOptional(
  fields: readonly FieldDefinitionSummary[],
  drafts: Readonly<Record<string, FieldDraft>>,
): CollectedValues {
  const isEmpty = (field: FieldDefinitionSummary) => {
    const checked = checkDraft(field, drafts[field.code] ?? initialDraft(field.type, undefined))
    return checked.ok && isEmptyFieldValue(checked.value)
  }
  return collectRequired(
    fields.filter((field) => !isEmpty(field)),
    drafts,
  )
}
