import type { FieldNames, FieldType, FieldValueProblem } from '../fields/index.ts'
import { REGISTRATION_BODY_FIELDS } from './registration.ts'

// Соответствия «ключ заявки → поле сделки» источника (тикет crm-intake/16): общие типы API
// `/api/v1/intake-sources`, журнала входящих и экрана «Налаштування → Джерела».

/** Постоянные ключи заявки, которые можно записать в поле; остальные — ключи `extra`. */
export const INTAKE_FIELD_KEYS: readonly string[] = REGISTRATION_BODY_FIELDS.filter(
  (key) => key !== 'event_id',
)

/** Наибольшая длина ключа в соответствии. */
export const MAX_INTAKE_FIELD_KEY_LENGTH = 200

/** Сколько соответствий у источника. */
export const MAX_INTAKE_SOURCE_FIELDS = 200

/**
 * Почему соответствие не работает: поле удалили, оно в архиве (или удаляется), у него другой тип,
 * чем при настройке, или тип меняется прямо сейчас.
 */
export type IntakeFieldProblem =
  | 'field_deleted'
  | 'field_archived'
  | 'field_type_changed'
  | 'field_converting'

/** Почему значение заявки не попало в поле: само соответствие или значение не по типу поля. */
export type IntakeFieldIssueReason = IntakeFieldProblem | FieldValueProblem

/** Поле сделки в соответствии. */
export interface IntakeFieldRef extends FieldNames {
  id: string
  type: FieldType
}

/** Соответствие источника. Поле из группы, скрытой от роли, — `field: null` и `hidden: true`. */
export interface IntakeSourceField {
  id: string
  key: string
  /** null — поле удалили или роль его не видит (`hidden`). */
  field: IntakeFieldRef | null
  hidden: boolean
  /** null — работает; у скрытого поля — всегда null. */
  problem: IntakeFieldProblem | null
}

/**
 * Соответствие в теле `PATCH /api/v1/intake-sources/:id`: `id` — оставить прежнее как есть (так
 * сохраняются и скрытые от роли), `key` и `fieldId` — новое.
 */
export type IntakeSourceFieldInput = { id: string } | { key: string; fieldId: string }

/**
 * Значение заявки, которое не попало в поле сделки, в журнале входящих. Поля, скрытого от роли,
 * журнал не называет: `field` и `reason` — null.
 */
export interface IntakeFieldIssue {
  key: string
  field: IntakeFieldRef | null
  reason: IntakeFieldIssueReason | null
}
