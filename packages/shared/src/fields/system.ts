// Системные поля сделки, которые можно сделать обязательными с этапа (тикет crm-fields/11;
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 33). Правило лежит в настройке воронки
// (`/api/v1/pipelines/:id/required-fields`), проверяет его сервер
// (apps/api/src/deals/system-requirements.ts).

/**
 * Коды полей по порядку показа. Код — имя поля в API сделки; `contactPhone` и `contactEmail` — хотя бы
 * один телефон и email у основного контакта. Снимок списка — в проверке таблицы
 * system_field_required_stage (packages/db/migrations/0089_required_system_fields.ts).
 */
export const REQUIRABLE_SYSTEM_FIELDS = [
  'amount',
  'expectedCloseDate',
  'organizationId',
  'primaryContactId',
  'ownerId',
  'products',
  'contactPhone',
  'contactEmail',
] as const
export type RequirableSystemField = (typeof REQUIRABLE_SYSTEM_FIELDS)[number]

export const isRequirableSystemField = (value: unknown): value is RequirableSystemField =>
  REQUIRABLE_SYSTEM_FIELDS.some((field) => field === value)

/** Правило воронки: поле обязательно с этапа `stageId`; null — только при выигрыше. */
export interface SystemFieldRule {
  field: RequirableSystemField
  stageId: string | null
}

/** Правила воронки: `GET` и `PUT /api/v1/pipelines/:id/required-fields`. Поля без правила в списке нет. */
export interface PipelineRequiredFields {
  rules: SystemFieldRule[]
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
