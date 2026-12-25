import { can, type FieldGroupAccess, type Resource, type RolePermissions } from '../permissions.ts'
import type { MissingRecordField, MissingSystemField } from './system.ts'
import { transliterateUk } from './transliterate.ts'

// Конструктор полей (эпик crm-fields, тикет 01; spec.md MVP, раздел 3.3): группы полей,
// описания пользовательских полей и варианты списков в ответах `/api/v1/field-groups` и
// `/api/v1/fields`. Здесь же правила кода поля — одни для клиента (подсказка в форме) и сервера
// (проверка запроса); база держит те же правила своими ограничениями
// (packages/db/migrations/0016_fields.ts — снимок списков отсюда).

export * from './system.ts'
export { transliterateUk } from './transliterate.ts'
export * from './values.ts'

/** Сущности, у которых есть пользовательские поля. */
export const FIELD_ENTITIES = ['deal', 'contact', 'organization'] as const
export type FieldEntity = (typeof FIELD_ENTITIES)[number]

/** Часть системы сущности: её права решают, кто читает описания и какой доступ к группе. */
export const FIELD_ENTITY_RESOURCE: Record<FieldEntity, Resource> = {
  deal: 'deals',
  contact: 'contacts',
  organization: 'organizations',
}

/**
 * Доступ роли к группе полей (тикет crm-fields/03) — одно правило для сервера и редактора
 * ролей. Запись роли о группе — как записано; группы без записи — по правам части системы её
 * сущности: «изменять», если роль может изменять сделки (контакты, организации), иначе
 * «только чтение». Администратор действует с fullPermissions() без записей — у него всегда
 * «изменять».
 */
export function fieldGroupAccess(
  permissions: RolePermissions,
  group: { id: string; entity: FieldEntity },
): FieldGroupAccess {
  const recorded = permissions.fieldGroups[group.id]
  if (recorded) return recorded
  return can(permissions, FIELD_ENTITY_RESOURCE[group.entity], 'edit') ? 'edit' : 'read'
}

/** 15 типов поля (раздел 3.3 спецификации MVP). */
export const FIELD_TYPES = [
  'text',
  'long_text',
  'number',
  'money',
  'date',
  'time',
  'date_range',
  'single_option',
  'multi_option',
  'boolean',
  'phone',
  'email',
  'url',
  'address',
  'user',
] as const
export type FieldType = (typeof FIELD_TYPES)[number]

/** Типы со списком вариантов: варианты есть только у них. */
export const OPTION_FIELD_TYPES = ['single_option', 'multi_option'] as const satisfies FieldType[]

export function hasOptions(type: FieldType): boolean {
  return OPTION_FIELD_TYPES.some((t) => t === type)
}

/** Наибольшая длина кода поля (имя идентификатора PostgreSQL — до 63 байт). */
export const FIELD_CODE_MAX_LENGTH = 63

/** Код поля: латиница в нижнем регистре, цифры и `_`, начинается с буквы, до 63 символов. */
export const FIELD_CODE = /^[a-z][a-z0-9_]{0,62}$/

/** Наибольшая длина названия группы, поля и варианта. */
export const FIELD_NAME_MAX_LENGTH = 100

/** Коды, занятые у всех сущностей: служебные столбцы записи и разделы карточки. */
const COMMON_SYSTEM_CODES = [
  'id',
  'project',
  'project_id',
  'custom',
  'created_at',
  'created_by',
  'updated_at',
  'deleted_at',
  'deleted_by',
  'archived',
  'archived_at',
  'notes',
  'files',
  'timeline',
  'history',
] as const

/**
 * Коды системных полей по сущностям (решено без владельца, подтвердить): системные поля
 * (сделка: название, воронка, этап, статус, сумма, валюта, ответственный, причина проигрыша,
 * архив, даты; контакт: имя, фамилия, телефоны, email, организация, язык; организация: название,
 * адрес, сайт) и служебные столбцы. Пользовательское поле с таким кодом спуталось бы с системным
 * в фильтрах, импорте и приёме регистраций.
 */
export const SYSTEM_FIELD_CODES: Record<FieldEntity, readonly string[]> = {
  deal: [
    ...COMMON_SYSTEM_CODES,
    'title',
    'pipeline',
    'pipeline_id',
    'stage',
    'stage_id',
    'status',
    'amount',
    'currency',
    'owner',
    'owner_id',
    'lost_reason',
    'lost_reason_id',
    // Свободная причина и комментарий проигрыша (тикет crm-pipedrive-look/47; в базе — миграция
    // 0054_deal_lost_field_codes).
    'lost_reason_text',
    'lost_comment',
    'contact',
    'primary_contact',
    'primary_contact_id',
    'organization',
    'organization_id',
    'participants',
    'products',
    'won_at',
    'lost_at',
    'stage_changed_at',
    'expected_close_date',
  ],
  contact: [
    ...COMMON_SYSTEM_CODES,
    'name',
    'first_name',
    'last_name',
    'phone',
    'phones',
    'email',
    'emails',
    'organization',
    'organization_id',
    'language',
    'owner',
    'possible_duplicate',
    'deals',
  ],
  organization: [
    ...COMMON_SYSTEM_CODES,
    'name',
    'address',
    'website',
    'owner',
    'contacts',
    'deals',
  ],
}

/** Что не так с кодом: формат или код системного поля; null — код допустим. */
export type FieldCodeProblem = 'format' | 'system'

export function fieldCodeProblem(entity: FieldEntity, code: string): FieldCodeProblem | null {
  if (!FIELD_CODE.test(code)) return 'format'
  return SYSTEM_FIELD_CODES[entity].includes(code) ? 'system' : null
}

/**
 * Код по умолчанию из украинского названия: транслитерация, всё, кроме латиницы и цифр, — `_`.
 * Не начинается с цифры и не пустой. Занятость кода (системный, уже есть в проекте) проверяет
 * вызывающий: сервер подбирает суффикс `_2`, `_3`…
 */
export function fieldCodeFromName(name: string): string {
  let code = transliterateUk(name)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (code === '') code = 'field'
  if (!/^[a-z]/.test(code)) code = `f_${code}`
  return code.slice(0, FIELD_CODE_MAX_LENGTH).replace(/_+$/, '')
}

/** Код с суффиксом `_n`, обрезанный так, чтобы влезть в 63 символа. */
export function fieldCodeWithSuffix(code: string, n: number): string {
  const suffix = `_${n}`
  return `${code.slice(0, FIELD_CODE_MAX_LENGTH - suffix.length).replace(/_+$/, '')}${suffix}`
}

/** Название на украинском (обязательно) и русском (необязательно: нет — показывается украинское). */
export interface FieldNames {
  nameUk: string
  nameRu: string | null
}

/** Название на языке интерфейса: русского нет — украинское. */
export function fieldName(names: FieldNames, locale: 'uk' | 'ru'): string {
  return locale === 'ru' && names.nameRu !== null ? names.nameRu : names.nameUk
}

/** Группа полей одной сущности. */
export interface FieldGroupSummary extends FieldNames {
  id: string
  entity: FieldEntity
  /** Порядок групп сущности: 1, 2, 3… */
  position: number
}

/** Вариант списка: id стабилен, значения поля хранят его. */
export interface FieldOptionSummary extends FieldNames {
  id: string
  position: number
  /** Время архивации в ISO 8601; архивный вариант не предлагается для новых значений. */
  archivedAt: string | null
}

/** Правило «обязательно с этапа»: `stageId` null — только при выигрыше. */
export interface FieldRequiredStage {
  pipelineId: string
  stageId: string | null
}

/**
 * Обязательность: нет; «всегда»; с этапа X в перечисленных воронках (только у полей сделки, по
 * одному правилу на воронку, воронка — из тех, где поле видно).
 */
export type FieldRequirement =
  | { mode: 'none' }
  | { mode: 'always' }
  | { mode: 'stages'; stages: FieldRequiredStage[] }

/** Видимость поля сделки: во всех воронках проекта или в перечисленных. */
export type FieldPipelines = 'all' | string[]

/** Описание пользовательского поля. */
export interface FieldDefinitionSummary extends FieldNames {
  id: string
  entity: FieldEntity
  groupId: string
  /** Стабильный код: ключ значения в `custom`, имя поля в API, фильтрах и импорте. */
  code: string
  type: FieldType
  /** Порядок в группе: 1, 2, 3… */
  position: number
  /** У полей контакта и организации — всегда 'all'. */
  pipelines: FieldPipelines
  required: FieldRequirement
  isImportant: boolean
  /** «Часто фильтруют»: по коду строится индекс, код не меняется. */
  isFrequentlyFiltered: boolean
  /** Время первого значения; пока null — код и тип меняются свободно. */
  firstValueAt: string | null
  /**
   * Идёт безопасная смена типа поля с данными (тикет 02): фоновая задача переписывает значения
   * в этот тип, поле только для чтения (запись — 409). null — смены нет.
   */
  convertingTo: FieldType | null
  archivedAt: string | null
  /** Окончательное удаление запрошено: фоновая задача убирает значения, потом описание. */
  purgeRequestedAt: string | null
  /** Варианты по порядку, вместе с архивными (только у типов со списком). */
  options: FieldOptionSummary[]
  /**
   * Ускорение «часто фильтруют» (тикет 07): building — строится фоновой задачей, ready — готово,
   * failed — ошибка (текст в indexError); null — поле не отмечено. API отдаёт всегда.
   */
  indexState?: FieldIndexState | null
  /** Текст ошибки построения при indexState 'failed'. */
  indexError?: string | null
}

/** Состояние ускорения «часто фильтруют» у поля. */
export type FieldIndexState = 'building' | 'ready' | 'failed'

/** Варианты, которые предлагаются для нового значения: без архивных. */
export function offeredOptions(field: Pick<FieldDefinitionSummary, 'options'>) {
  return field.options.filter((option) => option.archivedAt === null)
}

/** Код поля можно менять: значений ещё не было и поле не отмечено «часто фильтруют». */
export function fieldCodeEditable(
  field: Pick<FieldDefinitionSummary, 'firstValueAt' | 'isFrequentlyFiltered'>,
): boolean {
  return field.firstValueAt === null && !field.isFrequentlyFiltered
}

/** Через сколько дней после архивирования поле с данными можно удалить окончательно. */
export const FIELD_PURGE_AFTER_DAYS = 30

/** Коды ошибок API конструктора полей (вдобавок к PERMISSION_DENIED). */
export type FieldsErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  /** Новый порядок — не ровно те же записи. */
  | 'INVALID_ORDER'
  /** Код не по формату. */
  | 'FIELD_CODE_INVALID'
  /** Код системного поля сущности. */
  | 'FIELD_CODE_RESERVED'
  /** Код уже занят полем той же сущности (живым или архивным). */
  | 'FIELD_CODE_TAKEN'
  /** Код не меняется: у поля были значения или оно отмечено «часто фильтруют». */
  | 'FIELD_CODE_LOCKED'
  /**
   * Тип не меняется: у поля были значения, а смена не из безопасных (typeChangeWithValues) —
   * «создайте новое поле».
   */
  | 'FIELD_TYPE_LOCKED'
  /** Идёт смена типа поля с данными: тип и удаление ждут её конца. */
  | 'FIELD_CONVERTING'
  /** Группа не найдена или другой сущности. */
  | 'FIELD_GROUP_NOT_FOUND'
  /** В группе есть поля (в том числе архивные): удалить нельзя. */
  | 'FIELD_GROUP_NOT_EMPTY'
  /** Видимость по воронкам или правило «с этапа» — только у полей сделки. */
  | 'FIELD_DEAL_ONLY'
  /** Воронка не найдена в проекте. */
  | 'FIELD_PIPELINE_NOT_FOUND'
  /** Этап не найден в этой воронке (или удалён). */
  | 'FIELD_STAGE_NOT_FOUND'
  /** Правило «с этапа» для воронки, в которой поле не видно. */
  | 'FIELD_PIPELINE_HIDDEN'
  /** Варианты есть только у типов «один вариант» и «несколько вариантов». */
  | 'FIELD_OPTIONS_NOT_ALLOWED'
  /** У поля есть варианты: тип без вариантов поставить нельзя. */
  | 'FIELD_HAS_OPTIONS'
  /** Окончательное удаление раньше 30 дней после архивирования. */
  | 'FIELD_PURGE_TOO_EARLY'
  /** Окончательное удаление уже идёт: поле не меняется и не возвращается из архива. */
  | 'FIELD_PURGE_PENDING'
  /**
   * Создание поля в группе или перенос поля между группами, когда у роли на исходную или
   * целевую группу не «изменять» (403, тикет crm-fields/03) — тот же код, что у отказа ролей
   * при выдаче прав сверх своих.
   */
  | 'EXCEEDS_OWN_PERMISSIONS'

/**
 * Коды ошибок записи значений (`custom`) в запросах сделок, контактов и организаций;
 * `details.field` — код поля.
 */
export type CustomFieldErrorCode =
  /** Поля с таким кодом у сущности нет или оно в архиве (422). */
  | 'CUSTOM_FIELD_UNKNOWN'
  /** Значение не по типу поля (422): `details.reason` — FieldValueProblem. */
  | 'CUSTOM_FIELD_INVALID'
  /** Идёт смена типа поля: поле только для чтения (409). */
  | 'CUSTOM_FIELD_CONVERTING'
  /** Группа поля у роли «только чтение» (403). Поле скрытой группы — CUSTOM_FIELD_UNKNOWN. */
  | 'CUSTOM_FIELD_READ_ONLY'
  /**
   * Запись создаётся без поля «всегда» или запрос очищает такое поле (422, тикет crm-fields/04):
   * `details` — RequiredFieldsMissing.
   */
  | 'REQUIRED_FIELDS_MISSING'

/** Незаполненное обязательное поле, которое роль видит: код и названия (тикет crm-fields/04). */
export interface RequiredFieldName extends FieldNames {
  code: string
}

/**
 * `details` ответа 422 о незаполненных обязательных полях (тикет crm-fields/04):
 * STAGE_REQUIREMENTS_MISSING — сделку ставят на этап (создание, смена этапа, перенос) или
 * выигрывают; REQUIRED_FIELDS_MISSING — контакт или организация создаются без поля «всегда»,
 * или запрос очищает поле «всегда». Поля групп, скрытых от роли, — только числом.
 */
export interface RequiredFieldsMissing {
  /** Коды незаполненных полей, которые роль видит, по порядку групп и полей. */
  fields: string[]
  /** Те же поля с названиями. */
  names: RequiredFieldName[]
  /** Сколько ещё незаполненных полей, закрытых для роли: их названий здесь нет. */
  hiddenCount: number
  /**
   * Незаполненные системные поля сделки (тикет crm-fields/11), только у STAGE_REQUIREMENTS_MISSING; нет
   * таких — ключа нет. Значений и записей здесь нет.
   */
  system?: MissingSystemField[]
  /** То же — свои поля основного контакта и организации сделки (тикет crm-fields/12). */
  records?: MissingRecordField[]
}
