import type { CurrencyCode } from '../currencies.ts'
import type { FieldNames, FieldType, FieldValueProblem } from '../fields/index.ts'
import { can, type RolePermissions } from '../permissions.ts'
import { REGISTRATION_BODY_FIELDS } from './registration.ts'

// Соответствия «ключ заявки → поле сделки» источника (тикет crm-intake/16): общие типы API
// `/api/v1/intake-sources`, журнала входящих и экрана «Налаштування → Джерела».

/** Постоянные ключи заявки; остальные — ключи `extra`. */
export const INTAKE_FIELD_KEYS: readonly string[] = REGISTRATION_BODY_FIELDS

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

/**
 * Поля самой сделки, куда можно направить значение заявки (тикет crm-intake/18); имена — как в API
 * сделок. Сумма — вместе с валютой: названной в значении или выбранной в соответствии.
 */
export const INTAKE_DEAL_TARGETS = [
  'amount',
  'expectedCloseDate',
  'labelIds',
  'organizationId',
] as const
export type IntakeDealTarget = (typeof INTAKE_DEAL_TARGETS)[number]

export function isIntakeDealTarget(value: unknown): value is IntakeDealTarget {
  return INTAKE_DEAL_TARGETS.some((target) => target === value)
}

/** Видит ли роль это поле сделки; организацию — только с правом смотреть организации. */
export const seesIntakeTarget = (permissions: RolePermissions, target: IntakeDealTarget) =>
  can(permissions, 'deals', 'view') &&
  (target !== 'organizationId' || can(permissions, 'organizations', 'view'))

/**
 * Может ли роль направить значение в это поле сделки: только туда, куда пишет и руками. Организацию,
 * которой нет, приём создаёт — нужно и право создавать организации.
 */
export const mapsIntakeTarget = (permissions: RolePermissions, target: IntakeDealTarget) =>
  seesIntakeTarget(permissions, target) &&
  can(permissions, 'deals', 'edit') &&
  (target !== 'organizationId' || can(permissions, 'organizations', 'create'))

/**
 * Почему значение заявки не попало в поле: само соответствие, значение не по типу поля; метки с
 * таким названием в проекте нет, меток у сделки уже предел, организаций с этим названием несколько.
 */
export type IntakeFieldIssueReason =
  | IntakeFieldProblem
  | FieldValueProblem
  | 'unknown_label'
  | 'label_limit'
  | 'several_organizations'

/** Поле сделки в соответствии. */
export interface IntakeFieldRef extends FieldNames {
  id: string
  type: FieldType
}

/** Соответствие источника. Поле из группы, скрытой от роли, — `field: null` и `hidden: true`. */
export interface IntakeSourceField {
  id: string
  key: string
  /** null — поле удалили, роль его не видит (`hidden`) или это поле самой сделки (`target`). */
  field: IntakeFieldRef | null
  /** Поле самой сделки; у соответствия с пользовательским полем и у скрытого его нет. */
  target?: IntakeDealTarget
  /**
   * Валюта числа, в котором она не названа: у `target: 'amount'` — всегда, у своего денежного поля —
   * если её выбрали.
   */
  currency?: CurrencyCode
  hidden: boolean
  /** null — работает; у скрытого поля — всегда null. */
  problem: IntakeFieldProblem | null
}

/**
 * Соответствие в теле `PATCH /api/v1/intake-sources/:id`: `id` — оставить прежнее как есть (так
 * сохраняются и скрытые от роли), `key` и `fieldId` или `target` — новое. `currency` у суммы
 * обязательна, у своего денежного поля — по желанию; остальные поля её не принимают.
 */
export type IntakeSourceFieldInput =
  | { id: string }
  | { key: string; fieldId: string; currency?: CurrencyCode }
  | { key: string; target: 'amount'; currency: CurrencyCode }
  | { key: string; target: Exclude<IntakeDealTarget, 'amount'> }

/**
 * Значение заявки, которое не попало в поле сделки, в журнале входящих. Поля, скрытого от роли,
 * журнал не называет: `field` и `reason` — null.
 */
export interface IntakeFieldIssue {
  key: string
  field: IntakeFieldRef | null
  /** Поле самой сделки; у пользовательского поля и у скрытого его нет. */
  target?: IntakeDealTarget
  reason: IntakeFieldIssueReason | null
}
