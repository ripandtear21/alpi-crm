// Файл выгрузки Pipedrive (тикет crm-filters/20, export.ts) глазами переноса (тикет
// crm-filters/09): фильтры с условиями и справочники для сопоставления. Формат условий — ответ
// `GET /v1/filters/:id` Pipedrive: верхняя группа `{ glue: 'and', conditions: [...] }`, внутри —
// группы «И» и «ИЛИ» (docs/research/pipedrive.md:62), в них — условия
// `{ object, field_id, operator, value, extra_value }`. `field_id` — id поля из справочника полей
// своего объекта (`/dealFields`, `/personFields`…).
//
// В файле есть имена и email сотрудников: отсюда их берёт только поиск пользователя CRM по email,
// в отчёт они не попадают.

import type { PipedriveFiltersExport } from './export.ts'

/** Объекты, по чьим полям Pipedrive ставит условия. */
export const PD_OBJECTS = ['deal', 'person', 'organization', 'product', 'activity'] as const
export type PdObject = (typeof PD_OBJECTS)[number]

export interface PdCondition {
  object: string
  field_id: number | string
  operator: string
  value: unknown
  extra_value: unknown
}

export interface PdGroup {
  glue: 'and' | 'or'
  conditions: PdNode[]
}

export type PdNode = PdCondition | PdGroup

/** Фильтр Pipedrive: `conditions` проверяет сопоставление (map.ts), а не чтение файла. */
export interface PdFilter {
  id: number
  name: string
  /** `deals`, `people`, `org`, `activity`, …. */
  type: string
  /** Владелец фильтра — id пользователя Pipedrive. */
  user_id: number | null
  /** «1» — владелец и последователи, «3» — вся компания. */
  visible_to: string | number | null
  conditions: unknown
}

export interface PdOption {
  id: number | string
  label: string
}

/** Поле из справочника полей объекта: `key` — системный ключ или хэш пользовательского поля. */
export interface PdField {
  id: number
  key: string
  name: string
  field_type: string
  options: PdOption[]
}

export interface PdUser {
  id: number
  email: string | null
}

export interface PdPipeline {
  id: number
  name: string
}

export interface PdStage {
  id: number
  name: string
  pipeline_id: number
}

/** Справочник с id и названием (товары; у типов задач ещё `key_string`). */
export interface PdNamed {
  id: number
  name: string
  key_string?: string
}

/** Прочитанная выгрузка: только то, что нужно сопоставлению и отчёту. */
export interface PdSource {
  exportedAt: string
  selection: PipedriveFiltersExport['selection']
  /** Сколько фильтров каждой сущности выбрано при выгрузке (правило дней или `--only`). */
  selectedByType: Record<string, number>
  filters: PdFilter[]
  users: PdUser[]
  pipelines: PdPipeline[]
  stages: PdStage[]
  fields: Record<PdObject, PdField[]>
  activityTypes: PdNamed[]
  products: PdNamed[]
}

/**
 * Проверяет файл выгрузки (`format`, `version`, списки) и берёт из него нужное переносу. Ошибка —
 * текст без значений из файла: в нём могли бы оказаться имена и email.
 */
export function readSource(raw: unknown): PdSource {
  const file = record(raw)
  if (file.format !== 'alpi-crm/pipedrive-filters-export' || file.version !== 1) {
    throw new Error('это не файл выгрузки pipedrive-filters export (format, version)')
  }
  const dictionaries = record(file.dictionaries)
  const summary = record(file.summary)
  const selectedByType: Record<string, number> = {}
  for (const [type, value] of Object.entries(summary)) {
    const selected = record(value).selected
    if (typeof selected === 'number') selectedByType[type] = selected
  }
  return {
    exportedAt: typeof file.exportedAt === 'string' ? file.exportedAt : '',
    selection: file.selection as PdSource['selection'],
    selectedByType,
    filters: list(file.filters, 'filters').map(readFilter),
    users: list(dictionaries.users, 'users').map((item) => {
      const user = record(item)
      return {
        id: id(user.id, 'users'),
        email: typeof user.email === 'string' ? user.email.trim().toLowerCase() : null,
      }
    }),
    pipelines: list(dictionaries.pipelines, 'pipelines').map((item) => {
      const pipeline = record(item)
      return { id: id(pipeline.id, 'pipelines'), name: text(pipeline.name) }
    }),
    stages: list(dictionaries.stages, 'stages').map((item) => {
      const stage = record(item)
      return {
        id: id(stage.id, 'stages'),
        name: text(stage.name),
        pipeline_id: id(stage.pipeline_id, 'stages'),
      }
    }),
    fields: {
      deal: list(dictionaries.dealFields, 'dealFields').map(readField),
      person: list(dictionaries.personFields, 'personFields').map(readField),
      organization: list(dictionaries.organizationFields, 'organizationFields').map(readField),
      product: list(dictionaries.productFields, 'productFields').map(readField),
      activity: list(dictionaries.activityFields, 'activityFields').map(readField),
    },
    activityTypes: list(dictionaries.activityTypes, 'activityTypes').map((item) => {
      const type = record(item)
      return {
        id: id(type.id, 'activityTypes'),
        name: text(type.name),
        ...(typeof type.key_string === 'string' ? { key_string: type.key_string } : {}),
      }
    }),
    products: list(dictionaries.products, 'products').map((item) => {
      const product = record(item)
      return { id: id(product.id, 'products'), name: text(product.name) }
    }),
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function list(value: unknown, what: string): unknown[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`в файле выгрузки «${what}» — не список`)
  return value
}

function id(value: unknown, what: string): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`в файле выгрузки у записи «${what}» нет целого id`)
  }
  return n
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

function readFilter(item: unknown): PdFilter {
  const filter = record(item)
  const userId = filter.user_id
  const visibleTo = filter.visible_to
  return {
    id: id(filter.id, 'filters'),
    name: text(filter.name),
    type: text(filter.type),
    user_id: typeof userId === 'number' && Number.isSafeInteger(userId) ? userId : null,
    visible_to: typeof visibleTo === 'string' || typeof visibleTo === 'number' ? visibleTo : null,
    conditions: filter.conditions,
  }
}

function readField(item: unknown): PdField {
  const field = record(item)
  const options = Array.isArray(field.options) ? field.options : []
  return {
    id: id(field.id, 'fields'),
    key: text(field.key),
    name: text(field.name),
    field_type: text(field.field_type),
    options: options.flatMap((option) => {
      const { id: optionId, label } = record(option)
      return (typeof optionId === 'number' || typeof optionId === 'string') &&
        typeof label === 'string'
        ? [{ id: optionId, label }]
        : []
    }),
  }
}

export function isPdGroup(node: unknown): node is PdGroup {
  return typeof node === 'object' && node !== null && 'glue' in node && 'conditions' in node
}
