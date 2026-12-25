import {
  can,
  type FieldType,
  type IntakeDealTarget,
  type IntakeFieldIssue,
  type IntakeFieldRef,
  type IntakeSourceField,
  type RolePermissions,
  seesIntakeTarget,
} from '@alpi/shared'
import { type FieldViewer, groupVisible } from '../fields/access.ts'
import { mappingProblem, type StoredFieldIssue, type selectMappings } from './deal-fields.ts'

// Поля сделки в настройке источника и в журнале входящих (тикет crm-intake/16) — глазами роли. Поле
// из группы, скрытой от роли, не называется: виден только ключ заявки, который и так есть в теле
// запроса. Причина тоже скрыта: «варианта нет» выдала бы, что это за поле. Так же поле самой сделки,
// которого роль не видит (тикет crm-intake/18): организация — без права смотреть организации.

/** Описания полей сделки читает тот, кто видит сделки (как `GET /v1/fields`). */
export const seesDealFields = (permissions: RolePermissions) => can(permissions, 'deals', 'view')

interface FieldRow {
  id: string
  group_id: string
  name_uk: string
  name_ru: string | null
  type: string
}

/** Поле, как его видит роль; null — группа скрыта. */
function fieldRef(permissions: RolePermissions, field: FieldRow): IntakeFieldRef | null {
  const group = { id: field.group_id, entity: 'deal' } as const
  if (!seesDealFields(permissions) || !groupVisible(permissions, group)) return null
  return {
    id: field.id,
    nameUk: field.name_uk,
    nameRu: field.name_ru,
    type: field.type as FieldType,
  }
}

type Mapping = Awaited<ReturnType<typeof selectMappings>>[number]

/** Соответствие источника для ответа API. */
export function mappingView(permissions: RolePermissions, mapping: Mapping): IntakeSourceField {
  const { id, key, field_id, group_id, name_uk, name_ru, type } = mapping
  if (mapping.target !== null) {
    const target = mapping.target as IntakeDealTarget
    if (!seesIntakeTarget(permissions, target)) {
      return { id, key, field: null, hidden: true, problem: null }
    }
    const money = mapping.currency === null ? {} : { currency: mapping.currency }
    return { id, key, field: null, target, ...money, hidden: false, problem: null }
  }
  if (field_id === null || group_id === null || name_uk === null || type === null) {
    return { id, key, field: null, hidden: false, problem: 'field_deleted' }
  }
  const field = fieldRef(permissions, { id: field_id, group_id, name_uk, name_ru, type })
  if (field === null) return { id, key, field, hidden: true, problem: null }
  // У скрытого и удалённого поля валюты в ответе нет: она сказала бы, что поле денежное. У поля, которое
  // стало другого типа, она ничего не значит.
  const money = type === 'money' && mapping.currency !== null ? { currency: mapping.currency } : {}
  return { id, key, field, ...money, hidden: false, problem: mappingProblem(mapping) }
}

/** Значения, не попавшие в поля, для строк журнала `rows` — одним запросом описаний. */
export async function fieldIssuesFor(
  { db, permissions }: FieldViewer,
  rows: readonly (readonly StoredFieldIssue[])[],
): Promise<IntakeFieldIssue[][]> {
  const ids = [...new Set(rows.flat().flatMap((issue) => issue.fieldId ?? []))]
  const fields =
    ids.length === 0
      ? []
      : await db
          .selectFrom('field_definition')
          .select(['id', 'group_id', 'name_uk', 'name_ru', 'type'])
          .where('id', 'in', ids)
          .execute()
  const byId = new Map(fields.map((field) => [field.id, field]))
  return rows.map((issues) =>
    issues.map(({ key, fieldId, target, reason }) => {
      if (target !== undefined) {
        return seesIntakeTarget(permissions, target)
          ? { key, field: null, target, reason }
          : { key, field: null, reason: null }
      }
      const field = fieldId === null ? undefined : byId.get(fieldId)
      // Поля больше нет: в какой группе оно было, не узнать, поэтому прежняя причина не отдаётся.
      if (!field) return { key, field: null, reason: 'field_deleted' }
      const ref = fieldRef(permissions, field)
      return { key, field: ref, reason: ref && reason }
    }),
  )
}
