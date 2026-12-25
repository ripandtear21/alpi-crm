// Поля, которые можно сделать обязательными с этапа воронки, кроме своих полей сделки (тикеты
// crm-fields/11 и 12; .scratch/crm-mvp/spec.md, 13.0.5, пункты 14 и 33): системные поля сделки, её
// метки и участники, поля основного контакта и организации. Правило лежит в настройке воронки
// (`/api/v1/pipelines/:id/required-fields`), проверяет его сервер
// (apps/api/src/deals/system-requirements.ts).

/**
 * Коды полей по порядку показа. Код — имя поля в API сделки; `contactPhone` и `contactEmail` — хотя бы
 * один телефон и email у основного контакта, прочие `contact…` и `organization…` — поле основного
 * контакта и организации сделки. Имени контакта и названия организации здесь нет: они заполнены всегда.
 * Снимок списка — в проверке таблицы system_field_required_stage
 * (packages/db/migrations/0095_more_required_fields.ts).
 */
export const REQUIRABLE_SYSTEM_FIELDS = [
  'amount',
  'expectedCloseDate',
  'organizationId',
  'primaryContactId',
  'participants',
  'ownerId',
  'labels',
  'products',
  'contactPhone',
  'contactEmail',
  'contactLastName',
  'contactJobTitle',
  'contactBirthday',
  'contactLanguage',
  'contactOrganizationId',
  'contactOwnerId',
  'organizationAddress',
  'organizationWebsite',
  'organizationOwnerId',
] as const
export type RequirableSystemField = (typeof REQUIRABLE_SYSTEM_FIELDS)[number]

export const isRequirableSystemField = (value: unknown): value is RequirableSystemField =>
  REQUIRABLE_SYSTEM_FIELDS.some((field) => field === value)

/** Запись сделки, чьё поле требует этап: основной контакт или организация. */
export type RequiredRecord = 'contact' | 'organization'

/** Поля основного контакта, которые заполняет окно перехода, → имя поля в API контакта. */
export const CONTACT_FILL_FIELDS = {
  contactLastName: 'lastName',
  contactJobTitle: 'jobTitle',
  contactBirthday: 'birthday',
  contactLanguage: 'language',
  contactOrganizationId: 'organizationId',
  contactOwnerId: 'ownerId',
} as const satisfies Partial<Record<RequirableSystemField, string>>
export type ContactFillField = keyof typeof CONTACT_FILL_FIELDS

/** То же у организации сделки → имя поля в API организации. */
export const ORGANIZATION_FILL_FIELDS = {
  organizationAddress: 'address',
  organizationWebsite: 'website',
  organizationOwnerId: 'ownerId',
} as const satisfies Partial<Record<RequirableSystemField, string>>
export type OrganizationFillField = keyof typeof ORGANIZATION_FILL_FIELDS

export const isContactFillField = (field: string): field is ContactFillField =>
  Object.hasOwn(CONTACT_FILL_FIELDS, field)
export const isOrganizationFillField = (field: string): field is OrganizationFillField =>
  Object.hasOwn(ORGANIZATION_FILL_FIELDS, field)

/**
 * Без права смотреть эти записи требование роли не называют — только считают (тикет crm-fields/12).
 * null — название требования не закрыто: это поле самой сделки или телефон и email (тикет 11).
 */
export function closedWithout(
  field: RequirableSystemField,
): 'contacts' | 'organizations' | null {
  if (field === 'participants' || isContactFillField(field)) return 'contacts'
  return isOrganizationFillField(field) ? 'organizations' : null
}

/**
 * Обязательные поля, которые массовый перенос заполняет одним значением на все сделки (тикет
 * crm-fields/12); остальные у каждой сделки свои.
 */
export const BULK_FILL_FIELDS = [
  'amount',
  'expectedCloseDate',
  'organizationId',
  'ownerId',
  'labels',
] as const satisfies readonly RequirableSystemField[]
export type BulkFillField = (typeof BULK_FILL_FIELDS)[number]
export const isBulkFillField = (field: RequirableSystemField): field is BulkFillField =>
  BULK_FILL_FIELDS.some((item) => item === field)

/** Правило воронки: поле обязательно с этапа `stageId`; null — только при выигрыше. */
export interface SystemFieldRule {
  field: RequirableSystemField
  stageId: string | null
}

/** Правило на своём поле контакта или организации (тикет crm-fields/12). */
export interface RecordFieldRule {
  fieldId: string
  entity: RequiredRecord
  code: string
  nameUk: string
  nameRu: string | null
  stageId: string | null
}

/**
 * Правила воронки: `GET` и ответ `PUT /api/v1/pipelines/:id/required-fields`. Поля без правила в списках
 * нет. Тело `PUT` — `{ rules, custom?: [{ fieldId, stageId }] }`.
 */
export interface PipelineRequiredFields {
  rules: SystemFieldRule[]
  custom: RecordFieldRule[]
  /** Этапы правил на полях, закрытых для роли: сами поля не названы. */
  hiddenStages: (string | null)[]
}

/** Незаполненное системное поле в отказе. */
export interface MissingSystemField {
  code: RequirableSystemField
  /**
   * Может ли тот, кто действует, заполнить поле сам: false — он не видит или не вправе менять то, что
   * нужно (организации, контакт вне охвата, передача сделок). Почему и у какой записи, ответ не говорит.
   */
  fillable: boolean
}

/** Незаполненное своё поле основного контакта или организации в отказе (тикет crm-fields/12). */
export interface MissingRecordField {
  entity: RequiredRecord
  code: string
  nameUk: string
  nameRu: string | null
  fillable: boolean
}
