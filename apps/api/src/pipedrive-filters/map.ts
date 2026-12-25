// Сопоставление одного фильтра Pipedrive с языком фильтров CRM (тикет crm-filters/09;
// .scratch/crm-filters/spec.md, «Перенос фильтров из Pipedrive»). Чистая функция: выгрузка
// (source.ts) и справочники проекта (target.ts) — на входе, дерево условий или причины отказа —
// на выходе; базу не трогает.
//
// Порядок проверок: сущность → проект (по воронкам и этапам условий) → видимость и владелец →
// условия. Фильтр создаётся, только если сопоставлены все его условия и дерево принял parseFilter;
// иначе — причины, по одной на несопоставленное условие.
//
// Проект (ответы владельца 7 и 9): воронка Pipedrive принадлежит проекту, где есть воронка с тем же
// названием. Все воронки условий (и воронки их этапов) есть в проекте — фильтр его; ни одной —
// «другой проект» (фильтр перенесёт запуск для того проекта); часть — «воронки обоих проектов».
// Воронка, которой нет в справочнике проекта (архивная в CRM, удалённая, чужая или пустая копия
// прежней привязки — target.ts), считается чужой: такой фильтр — «другой проект» и в этом проекте
// не создаётся. Без условий по воронке и этапу: личный — в проект, где состоит владелец, общий — в
// любой.
//
// В пояснениях причин — названия полей и коды Pipedrive, но не значения условий: среди вариантов
// полей Pipedrive есть имена сотрудников.
//
// Ссылки синхронизации (тикет crm-pipedrive-sync/10; target.ts, `links`): пользовательское поле,
// вариант списка и пользователь ищутся сначала по ссылке `pipedrive` проекта, без ссылки (или
// если запись ссылки в справочнике проекта не найдена: архивная, удалена, не участник) — по
// прежним правилам: таблица codes.ts, название, email.

import {
  CUSTOM_FIELD_VIAS,
  type CustomFilterField,
  type FilterEntity,
  type FilterGroup,
  type FilterNode,
  type FilterOperator,
  type FilterValue,
  parseFilter,
  type RelativeDate,
} from '@alpi/shared'
import {
  BOOLEAN_LABELS,
  normalizeName,
  OWN_OBJECT,
  PD_CUSTOM_FIELD_CODES,
  PD_ENTITIES,
  PD_NAMED_SYSTEM_FIELDS,
  PD_OPERATORS,
  PD_SYSTEM_FIELDS,
  PD_VISIBILITY,
  type PdOperator,
  RELATED_PREFIX,
  readPdRelative,
  type SystemTarget,
} from './codes.ts'
import {
  isPdGroup,
  PD_OBJECTS,
  type PdCondition,
  type PdField,
  type PdFilter,
  type PdGroup,
  type PdObject,
  type PdSource,
} from './source.ts'
import type { TargetCatalog, TargetCustomField } from './target.ts'

/** Почему фильтр не перенесён (spec.md: «сколько нет и почему»). */
export const SKIP_REASONS = [
  /** Владелец фильтра или пользователь в условии — не участник проекта с тем же email. */
  'no_user',
  /** Поля нет в CRM-проекте (неизвестное, пользовательское не заведено, тип не совпадает). */
  'no_field',
  /** Варианта, воронки, этапа, причины, товара с таким названием в проекте нет. */
  'no_option',
  /** Код оператора или относительной даты, которого нет в таблице (codes.ts). */
  'unknown_operator',
  /** Поле есть в Pipedrive, но не в модели CRM (письма, метка, вероятность…). */
  'not_in_crm',
  /** Сущность фильтра не переносится (товары, лиды; задачи — до тикета 17). */
  'entity_not_migrated',
  /** Условия по воронкам обоих проектов. */
  'both_projects',
  /** Воронки и этапы условий — другого проекта: фильтр переносится туда. */
  'other_project',
  /** Больше 50 условий. */
  'too_many_conditions',
  /** Видимость Pipedrive, у которой нет пары в CRM. */
  'unknown_visibility',
  /** Значение условия не той формы (дата, число, пустой список). */
  'bad_value',
  /** Дерево не принял parseFilter. */
  'invalid_filter',
] as const
export type SkipReason = (typeof SKIP_REASONS)[number]

/** Несопоставленное условие: причина и пояснение — без имён, email и значений условий. */
export interface Problem {
  reason: SkipReason
  detail: string
}

export type MapResult =
  | {
      ok: true
      entity: FilterEntity
      visibility: 'personal' | 'project'
      /** Владелец фильтра — id пользователя CRM. */
      ownerId: string
      filter: FilterGroup
      /** Условий, у которых поле, вариант или пользователь найдены по ссылке синхронизации. */
      linkedConditions: number
    }
  | {
      ok: false
      /** Владелец, если найден в проекте; иначе null. */
      ownerId: string | null
      problems: Problem[]
    }

/** Предел условий фильтра CRM (FILTER_LIMITS.conditions). */
const MAX_CONDITIONS = 50

/** Сопоставляет фильтр `filter` выгрузки `source` с проектом `target`. */
export function mapFilter(filter: PdFilter, source: PdSource, target: TargetCatalog): MapResult {
  const fail = (problems: Problem[], ownerId: string | null = null): MapResult => ({
    ok: false,
    ownerId,
    problems,
  })
  if (filter.type === 'activity') {
    return fail([
      {
        reason: 'entity_not_migrated',
        detail:
          'сущность не переносится: фильтры задач — тикет 17 (в языке фильтров CRM ещё нет задач)',
      },
    ])
  }
  const entity = PD_ENTITIES[filter.type]
  if (!entity) {
    return fail([
      {
        reason: 'entity_not_migrated',
        detail: `сущность Pipedrive «${clip(filter.type)}» не переносится`,
      },
    ])
  }
  const root = filter.conditions
  if (!isPdGroup(root)) {
    return fail([{ reason: 'invalid_filter', detail: 'у фильтра нет условий в форме Pipedrive' }])
  }
  if (countConditions(root) > MAX_CONDITIONS) {
    return fail([{ reason: 'too_many_conditions', detail: `больше ${MAX_CONDITIONS} условий` }])
  }

  const mapper = new Mapper(source, target, entity)
  const placement = mapper.placement(root)
  if (placement) return fail([placement])

  const problems: Problem[] = []
  const visibility = PD_VISIBILITY[String(filter.visible_to)]
  if (!visibility) {
    problems.push({
      reason: 'unknown_visibility',
      detail: `видимость Pipedrive «${clip(String(filter.visible_to))}» не переносится`,
    })
  }
  const ownerId = mapper.member(filter.user_id)
  if (!ownerId) {
    problems.push({
      reason: 'no_user',
      detail: 'владелец фильтра — не участник проекта с тем же email',
    })
  }
  const tree = mapper.root(root)
  problems.push(...mapper.problems)
  if (problems.length > 0 || !visibility || !ownerId) return fail(problems, ownerId)

  const parsed = parseFilter(entity, tree, mapper.catalog())
  if (!parsed.ok) {
    return fail(
      [
        {
          reason: 'invalid_filter',
          detail: `дерево не принято: ${parsed.error.path || 'корень'} — ${parsed.error.message}`,
        },
      ],
      ownerId,
    )
  }
  return {
    ok: true,
    entity,
    visibility,
    ownerId,
    filter: parsed.filter,
    linkedConditions: mapper.linkedConditions,
  }
}

function countConditions(group: PdGroup): number {
  let count = 0
  for (const node of Array.isArray(group.conditions) ? group.conditions : []) {
    count += isPdGroup(node) ? countConditions(node) : 1
  }
  return count
}

/** Строка из файла в пояснении — не длиннее 80 символов. */
function clip(text: string): string {
  return text.length > 80 ? `${text.slice(0, 79)}…` : text
}

/** Куда ведёт поле Pipedrive в CRM. */
type Resolved =
  | { system: Exclude<SystemTarget, { notInCrm: string }>; field: string }
  | { custom: TargetCustomField; field: string }

/** Значения условия: id и коды — по одному, строка с запятыми у списков — несколько. */
/**
 * id Pipedrive в ключе ссылки синхронизации: целое — десятичной записью без ведущих нулей (так
 * пишет ссылки тикет crm-pipedrive-sync/08), иначе — как есть.
 */
function pdIdKey(raw: unknown): string {
  const text = String(raw).trim()
  return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, '') : text
}

function rawList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value === 'string' && value.includes(',')) {
    return value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
  }
  return value === null || value === undefined || value === '' ? [] : [value]
}

const DAY = /^(\d{4}-\d{2}-\d{2})$/
const DAY_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/

/** Смещение пояса `timezone` от UTC в момент `at` (мс). */
function zoneOffset(at: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(at))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  return (
    Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) -
    at
  )
}

/** Полночь дня `day` в поясе `timezone` — момент ISO. */
export function zonedMidnight(day: string, timezone: string): string {
  const utc = Date.parse(`${day}T00:00:00Z`)
  let at = utc - zoneOffset(utc, timezone)
  // Переход на летнее время между полночью UTC и местной — второе приближение.
  const second = zoneOffset(at, timezone)
  if (utc - second !== at) at = utc - second
  return new Date(at).toISOString()
}

/** Операторы, у которых нет значения. */
const VALUELESS: readonly PdOperator[] = ['empty', 'not_empty']

class Mapper {
  readonly problems: Problem[] = []
  /** Сопоставленных условий, где сработала ссылка синхронизации. */
  linkedConditions = 0
  /** Сопоставление текущего условия использовало ссылку синхронизации. */
  private usedLink = false
  private readonly source: PdSource
  private readonly target: TargetCatalog
  private readonly entity: FilterEntity

  constructor(source: PdSource, target: TargetCatalog, entity: FilterEntity) {
    this.source = source
    this.target = target
    this.entity = entity
  }

  /**
   * Каталог пользовательских полей для parseFilter: свои и связанных записей (CUSTOM_FIELD_VIAS:
   * у сделок — контакта и организации, у контактов — организации и сделок, у организаций —
   * людей и сделок).
   */
  catalog(): CustomFilterField[] {
    const own = OWN_ENTITY[this.entity]
    const vias: readonly string[] = CUSTOM_FIELD_VIAS[this.entity]
    return this.target.customFields.flatMap((f): CustomFilterField[] => {
      if (f.entity === own) return [{ id: f.id, code: f.code, type: f.type }]
      if (vias.includes(f.entity)) {
        return [{ id: f.id, code: f.code, type: f.type, via: f.entity }]
      }
      return []
    })
  }

  /**
   * Участник проекта для пользователя Pipedrive `pdUserId`: по ссылке `user`, без неё — с тем же
   * email; нет — null.
   */
  member(pdUserId: unknown): string | null {
    const linked = this.target.links.users.get(pdIdKey(pdUserId))
    if (linked !== undefined && this.target.members.some((m) => m.userId === linked)) {
      this.usedLink = true
      return linked
    }
    const id = Number(pdUserId)
    const email = this.source.users.find((u) => u.id === id)?.email
    if (!email) return null
    return this.target.members.find((m) => m.email === email)?.userId ?? null
  }

  /** Причина, по которой фильтр не для этого проекта (по воронкам условий); null — для этого. */
  placement(root: PdGroup): Problem | null {
    const pipelines = new Set<number>()
    const visit = (group: PdGroup) => {
      for (const node of Array.isArray(group.conditions) ? group.conditions : []) {
        if (isPdGroup(node)) {
          visit(node)
          continue
        }
        const condition = node as Partial<PdCondition>
        if (condition.object !== 'deal') continue
        const field = this.field('deal', condition.field_id)
        const kind = field && systemOf('deal', field)
        if (!kind || 'notInCrm' in kind) continue
        for (const raw of rawList(condition.value)) {
          const id = Number(raw)
          if (kind.kind === 'pipeline') pipelines.add(id)
          if (kind.kind === 'stage' || kind.kind === 'stage_entered') {
            const stage = this.source.stages.find((s) => s.id === id)
            if (stage) pipelines.add(stage.pipeline_id)
          }
        }
      }
    }
    visit(root)
    if (pipelines.size === 0) return null
    let here = 0
    for (const id of pipelines) if (this.pipelineOf(id)) here += 1
    if (here === pipelines.size) return null
    return here === 0
      ? {
          reason: 'other_project',
          detail: 'воронки условий — не воронки этого проекта: фильтр другого проекта',
        }
      : { reason: 'both_projects', detail: 'условия по воронкам разных проектов' }
  }

  root(group: PdGroup): FilterGroup {
    const node = this.group(group)
    if (!node) return { and: [] }
    return 'and' in node || 'or' in node ? node : { and: [node] }
  }

  /** Группа Pipedrive → узел CRM: пустая — null, из одного условия — само условие. */
  private group(group: PdGroup): FilterNode | null {
    const glue = group.glue === 'or' ? 'or' : 'and'
    const items: FilterNode[] = []
    for (const child of Array.isArray(group.conditions) ? group.conditions : []) {
      const node = isPdGroup(child) ? this.group(child) : this.condition(child)
      if (!node) continue
      // Вложенная группа с той же связкой — её условия на уровень выше: смысл тот же.
      if (glue in node) items.push(...(node as Record<typeof glue, FilterNode[]>)[glue])
      else items.push(node)
    }
    if (items.length === 0) return null
    if (items.length === 1) return items[0] ?? null
    return glue === 'and' ? { and: items } : { or: items }
  }

  private problem(reason: SkipReason, detail: string): null {
    this.problems.push({ reason, detail })
    return null
  }

  private field(object: PdObject, fieldId: unknown): PdField | undefined {
    return this.source.fields[object].find((f) => String(f.id) === String(fieldId))
  }

  private pipelineOf(pdPipelineId: number) {
    const name = this.source.pipelines.find((p) => p.id === pdPipelineId)?.name
    if (name === undefined) return undefined
    return this.target.pipelines.find((p) => normalizeName(p.name) === normalizeName(name))
  }

  /** Условие Pipedrive → условие CRM; считает условия, сопоставленные по ссылке. */
  private condition(raw: unknown): FilterNode | null {
    this.usedLink = false
    const node = this.mapCondition(raw)
    if (node && this.usedLink) this.linkedConditions += 1
    return node
  }

  private mapCondition(raw: unknown): FilterNode | null {
    if (typeof raw !== 'object' || raw === null) {
      return this.problem('bad_value', 'условие не той формы')
    }
    const condition = raw as Partial<PdCondition>
    const object = PD_OBJECTS.find((o) => o === condition.object)
    if (!object) {
      return this.problem(
        'no_field',
        `условия по «${clip(String(condition.object))}» не переносятся`,
      )
    }
    const prefix = object === OWN_OBJECT[this.entity] ? '' : RELATED_PREFIX[this.entity][object]
    if (prefix === undefined) {
      return this.problem(
        'no_field',
        `условия по связанным записям (${object}) в фильтре ${this.entity} не переносятся`,
      )
    }
    const field = this.field(object, condition.field_id)
    if (!field) {
      return this.problem(
        'no_field',
        `поля ${object} ${clip(String(condition.field_id))} нет в справочнике выгрузки`,
      )
    }
    const label = `«${clip(field.name)}» (${object})`
    const resolved = this.resolve(object, field, prefix, label)
    if (!resolved) return null
    const op = PD_OPERATORS[String(condition.operator)]
    if (!op) {
      return this.problem(
        'unknown_operator',
        `код оператора «${clip(String(condition.operator))}» у поля ${label}`,
      )
    }
    if ('custom' in resolved) {
      return this.customCondition(resolved.custom, resolved.field, field, op, condition, label)
    }
    return this.systemCondition(resolved.system, resolved.field, field, op, condition, label)
  }

  /**
   * Поле CRM для поля Pipedrive: пользовательское по ссылке синхронизации; без неё — системное по
   * ключу, по названию или пользовательское по таблице.
   */
  private resolve(
    object: PdObject,
    field: PdField,
    prefix: string,
    label: string,
  ): Resolved | null {
    const entity = CUSTOM_ENTITY[object]
    const via = entity === OWN_ENTITY[this.entity] ? '' : `${entity}.`
    const linkedId = this.target.links.fields.get(field.key)
    const linked = this.target.customFields.find((f) => f.id === linkedId && f.entity === entity)
    if (linked) {
      this.usedLink = true
      return { custom: linked, field: `${via}custom.${linked.id}` }
    }
    const system = systemOf(object, field)
    if (system) {
      if ('notInCrm' in system) {
        return this.problem('not_in_crm', `поле ${label}: ${system.notInCrm} — нет в CRM`)
      }
      // Товар — связь со строками товаров (`product`) и у сделки, и у строки товара, и в
      // фильтрах контактов и организаций (товары их сделок), без префикса.
      if (system.kind === 'product') return { system, field: system.field }
      return { system, field: `${prefix}${system.field}` }
    }
    const name = normalizeName(field.name)
    const code = PD_CUSTOM_FIELD_CODES.find(
      (f) => f.object === object && normalizeName(f.name) === name,
    )?.code
    if (!code) return this.problem('no_field', `поле ${label} не сопоставлено с полем CRM`)
    const custom = this.target.customFields.find((f) => f.code === code && f.entity === entity)
    if (!custom) {
      return this.problem(
        'no_field',
        `пользовательское поле ${label} (${code}) не заведено в проекте`,
      )
    }
    return { custom, field: `${via}custom.${custom.id}` }
  }

  /** Относительная дата из `extra_value` (или из значения); undefined — нет, null — не знаем. */
  private relative(condition: Partial<PdCondition>): RelativeDate | null | undefined {
    const extra = condition.extra_value
    if (extra !== null && extra !== undefined && extra !== '') return readPdRelative(extra)
    const value = condition.value
    if (typeof value === 'string' && !DAY.test(value) && !DAY_TIME.test(value)) {
      return readPdRelative(value) ?? undefined
    }
    return undefined
  }

  /** Значение даты: относительное, момент (системные поля) или день (пользовательские). */
  private dateValue(
    condition: Partial<PdCondition>,
    label: string,
    asDay: boolean,
  ): FilterValue | null {
    const relative = this.relative(condition)
    if (relative === null) {
      return this.problem(
        'unknown_operator',
        `код относительной даты «${clip(String(condition.extra_value))}» у поля ${label}`,
      )
    }
    if (relative) return relative
    const value = typeof condition.value === 'string' ? condition.value.trim() : ''
    const day = DAY.exec(value)?.[1]
    const dayTime = DAY_TIME.exec(value)
    if (day) return asDay ? day : zonedMidnight(day, this.target.timezone)
    if (dayTime?.[1] && dayTime[2]) {
      // Время Pipedrive API v1 — UTC без пояса.
      if (asDay) return dayTime[1]
      const at = Date.parse(`${dayTime[1]}T${dayTime[2]}Z`)
      if (!Number.isNaN(at)) return new Date(at).toISOString()
    }
    return this.problem('bad_value', `значение даты у поля ${label} не той формы`)
  }

  /** Оператор CRM для одного или нескольких значений: «=» по списку — «любой из». */
  private listOp(op: PdOperator, count: number): FilterOperator | null {
    if (op === 'eq' || op === 'in') return count > 1 || op === 'in' ? 'in' : 'eq'
    if (op === 'neq' || op === 'not_in') return count > 1 || op === 'not_in' ? 'not_in' : 'neq'
    return null
  }

  private systemCondition(
    target: Exclude<SystemTarget, { notInCrm: string }>,
    fieldRef: string,
    pdField: PdField,
    op: PdOperator,
    condition: Partial<PdCondition>,
    label: string,
  ): FilterNode | null {
    const node = (crmOp: FilterOperator, value?: FilterValue): FilterNode =>
      value === undefined ? { field: fieldRef, op: crmOp } : { field: fieldRef, op: crmOp, value }
    if (VALUELESS.includes(op)) return node(op as FilterOperator)
    const raws = rawList(condition.value)
    switch (target.kind) {
      case 'date': {
        const value = this.dateValue(condition, label, false)
        return value === null ? null : node(op as FilterOperator, value)
      }
      case 'number': {
        const value = Number(condition.value)
        if (condition.value === null || condition.value === '' || !Number.isFinite(value)) {
          return this.problem('bad_value', `число у поля ${label} не той формы`)
        }
        return node(op as FilterOperator, value)
      }
      case 'text': {
        const value = typeof condition.value === 'string' ? condition.value.trim() : ''
        if (!value) return this.problem('bad_value', `текст у поля ${label} пуст`)
        return node(op as FilterOperator, value)
      }
      case 'boolean': {
        const value = readBoolean(condition.value)
        if (value === null) return this.problem('bad_value', `значение «да/нет» у поля ${label}`)
        if (op === 'neq') return node('eq', !value)
        return node(op as FilterOperator, value)
      }
      case 'link':
        return this.problem(
          'no_option',
          `поле ${label}: связь с записью Pipedrive не переносится (записей нет в CRM), только «пусто»`,
        )
      case 'label':
        return this.labelCondition(node, pdField, op, condition, label)
      case 'stage_entered': {
        const stage = this.stageId(raws[0], label)
        if (!stage) return null
        const extra = condition.extra_value
        if (extra === null || extra === undefined || extra === '') {
          return node(op as FilterOperator, { stage })
        }
        const at = this.relative(condition)
        if (at === null || at === undefined) {
          return this.problem(
            'unknown_operator',
            `код времени входа на этап «${clip(String(extra))}» у поля ${label}`,
          )
        }
        return node(op as FilterOperator, { stage, at })
      }
      default:
        break
    }
    // Значения-справочники: id CRM по каждому значению Pipedrive.
    if (raws.length === 0) return this.problem('bad_value', `у поля ${label} нет значения`)
    const ids: string[] = []
    for (const raw of raws) {
      const id = this.systemValue(target, pdField, raw, label)
      if (id === null) return null
      ids.push(id)
    }
    if (op === 'was') {
      if (target.kind !== 'stage') {
        return this.problem('unknown_operator', `оператор «был» у поля ${label}`)
      }
      return node('was', ids.length === 1 ? ids[0] : ids)
    }
    const crmOp = this.listOp(op, ids.length)
    if (!crmOp) {
      return this.problem(
        'unknown_operator',
        `код оператора «${clip(String(condition.operator))}» у поля ${label}`,
      )
    }
    return node(crmOp, crmOp === 'in' || crmOp === 'not_in' ? ids : ids[0])
  }

  /** Одно значение справочного поля Pipedrive → id (или значение) CRM; null — проблема записана. */
  private systemValue(
    target: Exclude<SystemTarget, { notInCrm: string }>,
    pdField: PdField,
    raw: unknown,
    label: string,
  ): string | null {
    const missing = () => this.problem('no_option', `значения поля ${label} нет в проекте`)
    const byName = (list: ReadonlyArray<{ id: string; name: string }>, name: string | undefined) =>
      name === undefined
        ? undefined
        : list.find((item) => normalizeName(item.name) === normalizeName(name))?.id
    const optionLabel = () =>
      pdField.options.find((o) => String(o.id) === String(raw))?.label ??
      (typeof raw === 'string' ? raw : undefined)
    switch (target.kind) {
      case 'user': {
        const id = this.member(raw)
        return (
          id ??
          this.problem(
            'no_user',
            `пользователь Pipedrive ${clip(String(raw))} в поле ${label} — не участник проекта`,
          )
        )
      }
      case 'pipeline':
        return this.pipelineOf(Number(raw))?.id ?? missing()
      case 'stage':
        return this.stageId(raw, label)
      case 'lost_reason':
        return byName(this.target.lostReasons, optionLabel()) ?? missing()
      case 'product': {
        const name =
          pdField.options.length > 0
            ? optionLabel()
            : this.source.products.find((p) => String(p.id) === String(raw))?.name
        return byName(this.target.products, name) ?? missing()
      }
      case 'task_type': {
        const type = this.source.activityTypes.find(
          (t) => t.key_string === raw || String(t.id) === String(raw),
        )
        return byName(this.target.taskTypes, type?.name) ?? missing()
      }
      case 'currency':
        return this.target.currencies.find((code) => code === raw) ?? missing()
      case 'enum': {
        const value = target.values?.[String(raw)]
        return value ?? missing()
      }
      default:
        return missing()
    }
  }

  /**
   * Метки сделки (тикет crm-pipedrive-look/44): метка Pipedrive → метка CRM по названию; нет
   * метки с таким названием — причина в отчёт.
   */
  private labelCondition(
    node: (crmOp: FilterOperator, value?: FilterValue) => FilterNode,
    pdField: PdField,
    op: PdOperator,
    condition: Partial<PdCondition>,
    label: string,
  ): FilterNode | null {
    // Операторы — как у пользовательского поля «несколько вариантов» (customCondition): «=» — ровно
    // этот набор; «пусто» и «не пусто» разобраны раньше (systemCondition).
    const crmOp = LABEL_OPERATORS[op]
    if (!crmOp) return this.unknownOp(condition, label)
    const ids: string[] = []
    for (const raw of rawList(condition.value)) {
      const name =
        pdField.options.find((o) => String(o.id) === String(raw))?.label ??
        (pdField.options.length === 0 && typeof raw === 'string' ? raw : undefined)
      const found =
        name === undefined
          ? undefined
          : this.target.labels.find((l) => normalizeName(l.name) === normalizeName(name))
      // Название метки в пояснение не идёт: в пояснениях — только поля и коды (начало файла).
      if (!found) return this.problem('no_option', `метки из условия поля ${label} нет в проекте`)
      ids.push(found.id)
    }
    if (ids.length === 0) return this.problem('bad_value', `у поля ${label} нет значения`)
    return node(crmOp, [...new Set(ids)])
  }

  /** Этап CRM для этапа Pipedrive: та же воронка по названию, этап в ней по названию. */
  private stageId(raw: unknown, label: string): string | null {
    const stage = this.source.stages.find((s) => s.id === Number(raw))
    const pipeline = stage && this.pipelineOf(stage.pipeline_id)
    const found =
      stage && pipeline?.stages.find((s) => normalizeName(s.name) === normalizeName(stage.name))
    return found?.id ?? this.problem('no_option', `этапа из условия поля ${label} нет в проекте`)
  }

  private customCondition(
    custom: TargetCustomField,
    fieldRef: string,
    pdField: PdField,
    op: PdOperator,
    condition: Partial<PdCondition>,
    label: string,
  ): FilterNode | null {
    const node = (crmOp: FilterOperator, value?: FilterValue): FilterNode =>
      value === undefined ? { field: fieldRef, op: crmOp } : { field: fieldRef, op: crmOp, value }
    if (VALUELESS.includes(op)) return node(op as FilterOperator)
    const labels = () =>
      rawList(condition.value).map(
        (raw) =>
          pdField.options.find((o) => String(o.id) === String(raw))?.label ??
          (pdField.options.length === 0 && typeof raw === 'string' ? raw : undefined),
      )
    switch (custom.type) {
      case 'single_option':
      case 'multi_option': {
        const ids: string[] = []
        const names = labels()
        for (const [index, raw] of rawList(condition.value).entries()) {
          const id =
            this.linkedOption(custom, pdField, raw) ?? this.optionByName(custom, names[index])
          if (!id) return this.problem('no_option', `варианта поля ${label} нет в проекте`)
          ids.push(id)
        }
        if (ids.length === 0) return this.problem('bad_value', `у поля ${label} нет значения`)
        if (custom.type === 'multi_option') {
          const multi: Partial<Record<PdOperator, FilterOperator>> = {
            eq: 'eq',
            neq: 'neq',
            in: 'in',
            not_in: 'not_in',
            contains: 'contains',
            not_contains: 'not_contains',
          }
          const crmOp = multi[op]
          return crmOp ? node(crmOp, ids) : this.unknownOp(condition, label)
        }
        const single = op === 'contains' ? 'in' : op === 'not_contains' ? 'not_in' : op
        const crmOp = this.listOp(single, ids.length)
        if (!crmOp) return this.unknownOp(condition, label)
        return node(crmOp, crmOp === 'in' || crmOp === 'not_in' ? ids : ids[0])
      }
      case 'boolean': {
        const [name] = labels()
        const value =
          name !== undefined && normalizeName(name) in BOOLEAN_LABELS
            ? BOOLEAN_LABELS[normalizeName(name)]
            : readBoolean(condition.value)
        if (value === null || value === undefined) {
          return this.problem('no_option', `варианта «да/нет» поля ${label} нет`)
        }
        if (op !== 'eq' && op !== 'neq') return this.unknownOp(condition, label)
        return node(op, value)
      }
      case 'number':
      case 'money': {
        const raws = rawList(condition.value)
        if (raws.length !== 1) return this.problem('bad_value', `у поля ${label} не одно число`)
        const [name] = labels()
        const text = pdField.options.length > 0 ? name : String(raws[0])
        const match = text === undefined ? null : /-?\d+(?:[.,]\d+)?/.exec(text)
        const value = match ? Number(match[0].replace(',', '.')) : Number.NaN
        if (!Number.isFinite(value)) {
          return this.problem(
            pdField.options.length > 0 ? 'no_option' : 'bad_value',
            `число у поля ${label}`,
          )
        }
        return node(op as FilterOperator, value)
      }
      case 'date': {
        const value = this.dateValue(condition, label, true)
        return value === null ? null : node(op as FilterOperator, value)
      }
      case 'user': {
        if (pdField.options.length > 0) {
          return this.problem(
            'no_option',
            `поле ${label}: варианты Pipedrive не переносятся в поле «пользователь»`,
          )
        }
        const ids: string[] = []
        for (const raw of rawList(condition.value)) {
          const id = this.member(raw)
          if (!id)
            return this.problem('no_user', `пользователь в поле ${label} — не участник проекта`)
          ids.push(id)
        }
        const crmOp = this.listOp(op, ids.length)
        if (!crmOp || ids.length === 0) return this.unknownOp(condition, label)
        return node(crmOp, crmOp === 'in' || crmOp === 'not_in' ? ids : ids[0])
      }
      default: {
        if (TEXT_TYPES.includes(custom.type)) {
          const value = typeof condition.value === 'string' ? condition.value.trim() : ''
          if (!value) return this.problem('bad_value', `текст у поля ${label} пуст`)
          return node(op as FilterOperator, value)
        }
        return this.problem(
          'unknown_operator',
          `поле ${label} типа ${custom.type}: переносится только «пусто / не пусто»`,
        )
      }
    }
  }

  /** Вариант CRM по ссылке `<ключ>:<id варианта>`; нет ссылки или варианта в поле — undefined. */
  private linkedOption(
    custom: TargetCustomField,
    pdField: PdField,
    raw: unknown,
  ): string | undefined {
    const linked = this.target.links.options.get(`${pdField.key}:${pdIdKey(raw)}`)
    if (linked === undefined || !custom.options.some((o) => o.id === linked)) return undefined
    this.usedLink = true
    return linked
  }

  /** Вариант CRM с тем же названием (uk или ru); нет — undefined. */
  private optionByName(custom: TargetCustomField, name: string | undefined): string | undefined {
    if (name === undefined) return undefined
    return custom.options.find(
      (o) =>
        normalizeName(o.nameUk) === normalizeName(name) ||
        (o.nameRu !== null && normalizeName(o.nameRu) === normalizeName(name)),
    )?.id
  }

  private unknownOp(condition: Partial<PdCondition>, label: string): null {
    return this.problem(
      'unknown_operator',
      `код оператора «${clip(String(condition.operator))}» у поля ${label}`,
    )
  }
}

const TEXT_TYPES: readonly string[] = ['text', 'long_text', 'phone', 'email', 'url', 'address']

/** Оператор Pipedrive у меток сделки → оператор поля `labels` (тикет crm-pipedrive-look/44). */
const LABEL_OPERATORS: Partial<Record<PdOperator, FilterOperator>> = {
  eq: 'eq',
  neq: 'neq',
  in: 'in',
  not_in: 'not_in',
  contains: 'contains',
  not_contains: 'not_contains',
}

/** Сущность пользовательских полей CRM по объекту условия Pipedrive. */
const CUSTOM_ENTITY: Readonly<Record<PdObject, string>> = {
  deal: 'deal',
  person: 'contact',
  organization: 'organization',
  product: 'product',
  activity: 'activity',
}

/** Сущность пользовательских полей самого списка. */
const OWN_ENTITY: Readonly<Record<FilterEntity, TargetCustomField['entity']>> = {
  deals: 'deal',
  contacts: 'contact',
  organizations: 'organization',
}

/** Системное поле CRM для поля Pipedrive: по ключу или (у сделки) по названию. */
function systemOf(object: PdObject, field: PdField): SystemTarget | undefined {
  return (
    PD_SYSTEM_FIELDS[object][field.key] ??
    (object === 'deal' ? PD_NAMED_SYSTEM_FIELDS[normalizeName(field.name)] : undefined)
  )
}

function readBoolean(value: unknown): boolean | null {
  if (value === true || value === 1 || value === '1' || value === 'true') return true
  if (value === false || value === 0 || value === '0' || value === 'false') return false
  return null
}
