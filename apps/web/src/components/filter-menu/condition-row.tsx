import {
  type ConditionEntity,
  calendarDayProblem,
  customFieldKey,
  customOperators,
  type DateRangePart,
  type DealLabelColor,
  dayStart,
  FILTER_FIELDS,
  type FieldDefinitionSummary,
  type FieldEntity,
  type FilterCondition,
  type FilterFieldSpec,
  type FilterOperator,
  type FilterValue,
  fieldName,
  filterMomentProblem,
  findCustomField,
  isOwnDealField,
  isRelativeDate,
  operatorsOf,
  parseAnyCustomRef,
  phoneSearchDigits,
  RELATIVE_DATE_OPERATORS,
  RELATIVE_PERIODS,
  type RelativeDate,
  type RelativeOffset,
  STARTER_CURRENCIES,
  STARTER_VALUES,
  type StageEntryValue,
  todayIn,
  VALUELESS_OPERATORS,
} from '@alpi/shared'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useZones } from '../../format/format-provider.tsx'
import { useZoneHint } from '../../format/zone-mark.tsx'
import { typedInstant } from '../../format/zones.ts'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'
import { DateInput, UNFINISHED, useDateProblem } from '../date-input/date-input.tsx'
import { LabelChip } from '../deal-labels/label-chip.tsx'
import { useLabelSearch } from '../deal-labels/label-search.ts'
import './filter-menu.css'
import { ObjectIcon, TrashIcon } from './filter-menu-icons.tsx'
import { RecordPicker, recordKindOf, ValueChips } from './record-picker.tsx'

// Строка условия «поле — оператор — значение» (тикет crm-filters/07): общая у редактора условий
// (routes/deals/list/filter-editor.tsx) и строки «Додати умову». Поля и операторы — те же белые
// списки, что проверяет сервер (packages/shared/src/filters), подписи операторов — по таблице
// spec.md «Операторы по типам полей», поля сгруппированы по записям: сделка, контакт,
// организация, товар, задача, регистрация (тикеты 03, 16), «Етап — був» и «Увійшов на етап»
// (тикет 15). Значение даты — точная дата или относительная (тикет 13): весь список Pipedrive
// (docs/research/pipedrive-filters.md, «Относительные даты») и «N днів тому / вперед». Поле-ссылка
// (`type: 'id'`) — никогда не ввод id текстом (тикет crm-filters/32): справочник списком, запись
// (организация, контакт, сделка) — поиском по названию; id, которого нет в справочнике, —
// «запис недоступний». Пользовательские поля связанных записей (тикет crm-filters/34) — в группе
// своей записи («Угода: …», «Організація: …», «Контакт: …» / «Людина: …») с ключом
// `<запись>.custom.<id>`; свои — в группе «Додаткові поля» с ключом `custom.<id>`. «Мітки» (поле
// типа `id_set`, тикет crm-pipedrive-look/27) — флажки с чипами меток, значение — всегда список;
// метка, которой уже нет в справочнике, — «видалена мітка».

/** Вариант значения поля-справочника (воронка, этап, ответственный…). */
export interface FilterOption {
  value: string
  label: string
  /** Цвет метки сделки (поле «Мітки», тикет crm-pipedrive-look/27): вариант — чип метки. */
  color?: DealLabelColor
}

/**
 * Варианты значений по полям; поле без вариантов — ввод текстом (поле-ссылка — поиск записи или
 * пустой список). Ключ TEAMS_OPTION_KEY —
 * команды проекта: значение оператора «належить команді» у полей-пользователей.
 */
export type FilterOptions = Partial<Record<string, FilterOption[]>>

/** Ключ команд проекта в FilterOptions. */
export const TEAMS_OPTION_KEY = '@teams'

/** Условие, которое редактируют: значение может быть ещё не заполнено. */
export interface ConditionDraft {
  field: string
  op: FilterOperator
  value: FilterValue | undefined
}

/**
 * Пользовательское поле в условии: своё или связанной записи (`via` — сделка, контакт или
 * организация; тикет crm-filters/34), как в каталоге фильтра сервера.
 */
export type ConditionField = FieldDefinitionSummary & { via?: FieldEntity }

/** Что строке нужно знать о списке: сущность, варианты значений, пользовательские поля. */
export interface ConditionContext {
  entity: ConditionEntity
  options: FilterOptions
  /** Пользовательские поля, видимые пользователю (не в архиве): свои и связанных записей. */
  customFields: readonly ConditionField[]
  /** Подписи системных полей сверх переводов `filters:fields.*`. */
  fieldLabels?: Partial<Record<string, string>>
}

// ---- Поля и операторы ---------------------------------------------------------------------------

type Group = 'deal' | 'contact' | 'person' | 'organization' | 'product' | 'task' | 'registration'

/**
 * Группы полей и их порядок по спискам. У контактов и организаций (тикет crm-filters/22) — как в
 * Pipedrive: поля самого контакта и людей организации — «Людина». У задач (тикет crm-filters/18) —
 * поля задачи, затем её сделки, контакта и организации.
 */
const GROUPS: Record<ConditionEntity, readonly Group[]> = {
  deals: ['deal', 'contact', 'organization', 'product', 'task', 'registration'],
  contacts: ['person', 'organization', 'deal', 'task', 'product'],
  organizations: ['organization', 'person', 'deal', 'task', 'product'],
  tasks: ['task', 'deal', 'contact', 'organization'],
}

/** Группа собственных полей списка. */
const OWN_GROUP: Record<ConditionEntity, Group> = {
  deals: 'deal',
  contacts: 'person',
  organizations: 'organization',
  tasks: 'task',
}

/**
 * Ключ подписей собственных полей списка в `filters:fields`: у задач — `task`, те же подписи,
 * что у условий по задачам сделки.
 */
const OWN_LABELS: Record<ConditionEntity, string> = {
  deals: 'deals',
  contacts: 'contacts',
  organizations: 'organizations',
  tasks: 'task',
}

/** Запись, к которой относится системное поле условия. */
function groupOf(entity: ConditionEntity, field: string): Group {
  const prefix = field.includes('.') ? (field.split('.')[0] ?? field) : null
  if (prefix === null) return field === 'product' ? 'product' : OWN_GROUP[entity]
  const people = entity === 'contacts' || entity === 'organizations'
  return prefix === 'contact' && people ? 'person' : (prefix as Group)
}

/**
 * Объект условия — первый выбор строки, как в Pipedrive (тикет crm-pipedrive-look/65): запись,
 * к полям которой относится условие. Пользовательские поля — в объекте своей записи.
 */
export type ConditionObject = Group

/** Объекты условий списка по порядку: только те, чьи поля есть у сущности фильтра. */
export function objectsOf(entity: ConditionEntity): readonly ConditionObject[] {
  return GROUPS[entity]
}

/**
 * Объект поля условия: системного — по префиксу, пользовательского — по его записи (свои поля
 * `custom.<id>` — объект самого списка, `<запись>.custom.<id>` — объект этой записи).
 */
export function objectOf(entity: ConditionEntity, field: string): ConditionObject {
  const ref = parseAnyCustomRef(field)
  if (!ref) return groupOf(entity, field)
  return ref.via ? groupOf(entity, `${ref.via}.custom`) : OWN_GROUP[entity]
}

function specOf(entity: ConditionEntity, field: string): FilterFieldSpec {
  return (FILTER_FIELDS[entity] as Record<string, FilterFieldSpec>)[field] ?? { type: 'text' }
}

const locale = (language: string): 'uk' | 'ru' => (language === 'ru' ? 'ru' : 'uk')

/**
 * Пользовательское поле условия `[<запись>.]custom.<id|код>[.start|.end]` и часть периода; не
 * оно — null. Поле связанной записи — только по ключу с её префиксом, своё — только без префикса.
 */
export function customFieldOf(
  key: string,
  fields: readonly ConditionField[],
): { field: ConditionField; part?: DateRangePart } | null {
  const ref = parseAnyCustomRef(key)
  if (!ref) return null
  const field = findCustomField(fields, ref.key, ref.via)
  if (!field) return null
  return ref.part === undefined ? { field } : { field, part: ref.part }
}

/** Ключи условий по пользовательским полям: у периода «з — по» — ещё начало и конец. */
function customConditionKeys(fields: readonly ConditionField[]): string[] {
  return fields.flatMap((field) => {
    const key = customFieldKey(field.id, undefined, field.via)
    return field.type === 'date_range'
      ? [
          key,
          customFieldKey(field.id, 'start', field.via),
          customFieldKey(field.id, 'end', field.via),
        ]
      : [key]
  })
}

/** Операторы поля условия: системного — по описанию, пользовательского — по типу. */
export function operatorsFor(
  entity: ConditionEntity,
  field: string,
  customFields: readonly ConditionField[],
): readonly FilterOperator[] {
  const custom = customFieldOf(field, customFields)
  return custom
    ? customOperators(custom.field.type, custom.part)
    : operatorsOf(specOf(entity, field))
}

/** Новое условие: первое поле списка и его первый оператор. */
export function firstCondition(entity: ConditionEntity): ConditionDraft {
  const field = Object.keys(FILTER_FIELDS[entity])[0] ?? ''
  return { field, op: operatorsOf(specOf(entity, field))[0] ?? 'eq', value: undefined }
}

const isList = (op: FilterOperator) => op === 'in' || op === 'not_in' || op === 'was'
const isMoment = (value: FilterValue | undefined) =>
  isRelativeDate(value) && (value.relative === 'now' || value.relative === 'rotting')

/**
 * Изменение условия: новое поле — его первый оператор и пустое значение; новый оператор с
 * другой формой значения (список, пара «між», без значения, момент у «є») — пустое значение.
 */
export function changeCondition(
  context: ConditionContext,
  current: ConditionDraft,
  change: Partial<ConditionDraft>,
): ConditionDraft {
  const next = { ...current, ...change }
  if (change.field !== undefined && change.field !== current.field) {
    next.op = operatorsFor(context.entity, change.field, context.customFields)[0] ?? 'eq'
    next.value = undefined
  }
  if (change.op !== undefined && change.op !== current.op) {
    // У нескольких вариантов и набора меток значение — список при любом операторе.
    const multi =
      customFieldOf(next.field, context.customFields)?.field.type === 'multi_option' ||
      specOf(context.entity, next.field).type === 'id_set'
    const shapeChanged =
      (!multi && isList(current.op) !== isList(change.op)) ||
      (current.op === 'between') !== (change.op === 'between') ||
      (current.op === 'in_team') !== (change.op === 'in_team') ||
      (current.op === 'includes') !== (change.op === 'includes')
    const momentLost = (change.op === 'eq' || change.op === 'neq') && isMoment(next.value)
    if (shapeChanged || momentLost || VALUELESS_OPERATORS.includes(change.op)) {
      next.value = undefined
    }
    // «Увійшов на етап»: этап остаётся, «будь-коли» у сравнений по времени не бывает.
    if (specOf(context.entity, next.field).type === 'stage_entry' && isStageEntry(current.value)) {
      next.value = { stage: current.value.stage }
    }
  }
  return next
}

function isStageEntry(value: FilterValue | undefined): value is StageEntryValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'stage' in value
}

/** Условие для дерева фильтра: у оператора без значения значения нет. */
export function conditionOf(draft: ConditionDraft): FilterCondition {
  if (VALUELESS_OPERATORS.includes(draft.op)) return { field: draft.field, op: draft.op }
  return draft.value === undefined
    ? { field: draft.field, op: draft.op }
    : { field: draft.field, op: draft.op, value: draft.value }
}

// ---- Даты ---------------------------------------------------------------------------------------

/** Предложенные дни в прошлом и будущем — как в Pipedrive. */
const OFFSET_PRESETS: readonly [RelativeOffset, readonly number[]][] = [
  ['months_ago', [12, 9, 6, 5, 4, 3, 2, 1]],
  ['weeks_ago', [3, 2, 1]],
  ['days_ago', [5, 4, 3]],
  ['weeks_ahead', [1, 2, 3]],
  ['months_ahead', [1, 2, 3, 4, 5, 6]],
]
const MAX_CUSTOM_DAYS = 3650
/** Режимы даты, которые отсчитывают от «сегодня». */
const DAY_RULES = ['period', 'offset', 'custom']

/** Режим выбора даты по значению; `pending` — режим, выбранный до ввода значения. */
function modeOf(value: unknown, pending: string | null, fallback: string): string {
  if (value === undefined) return pending ?? fallback
  if (!isRelativeDate(value)) return 'exact'
  if ('n' in value) {
    const custom = `custom:${value.relative}`
    if (pending === custom) return custom
    const preset = OFFSET_PRESETS.find(([rule]) => rule === value.relative)
    return preset?.[1].includes(value.n) ? `offset:${value.relative}:${value.n}` : custom
  }
  return (RELATIVE_PERIODS as readonly string[]).includes(value.relative)
    ? `period:${value.relative}`
    : `moment:${value.relative}`
}

/** Введённая в поле даты строка, которая моментом не стала: недописана или год вне границ. */
const isBadDay = (value: unknown) => value === UNFINISHED || calendarDayProblem(value) === 'year'

/**
 * В условии недописанная дата или год вне границ (тикет crm-pipedrive-look/87). Смотреть лишь у
 * условия, которое parseFilter не принял: у текста такое значение — обычный текст.
 */
export function hasBadDate(value: FilterValue | undefined): boolean {
  if (Array.isArray(value)) return value.some(isBadDay)
  return isBadDay(isStageEntry(value) ? value.at : value)
}

/**
 * Дата ISO → значение поля type="date" в поясе проекта: точная дата в отборе — день проекта, у всех
 * один (тикет crm-build/35). Дата, которую база не примет
 * (30 февраля в сохранённом раньше фильтре), — пустое поле: Date показал бы другой день.
 */
function toDateInput(value: unknown, project: string): string {
  if (typeof value === 'string' && isBadDay(value)) return value
  if (typeof value !== 'string' || filterMomentProblem(value) === 'format') return ''
  return todayIn(project, new Date(value))
}

/**
 * Значение поля type="date" → полночь этого дня в поясе проекта, ISO 8601. Негодное
 * остаётся как введено: parseFilter его не примет, поле покажет ошибку.
 */
function fromDateInput(value: string, project: string): string | undefined {
  if (value === '') return undefined
  return calendarDayProblem(value) === null ? dayStart(value, project).toISOString() : value
}

/** В условии по телефону текст без единой цифры: parseFilter его не примет (тикет crm-filters/43). */
export const hasBadPhone = (entity: ConditionEntity, { field, value }: ConditionDraft): boolean =>
  specOf(entity, field).type === 'phone' &&
  typeof value === 'string' &&
  phoneSearchDigits(value) === ''

/** Номер или его часть. Ошибка — у поля, но не раньше, чем из него ушли: номер начинают и с «+». */
function PhoneField({
  label,
  value,
  bad,
  disabled,
  onValue,
}: {
  label: string
  value: string
  bad: boolean
  disabled: boolean
  onValue: (value: string) => void
}) {
  const { t } = useTranslation('filters')
  const [typing, setTyping] = useState(false)
  return (
    <Field
      label={label}
      className="condition-values__item"
      error={bad && !typing ? t('editor.phoneNoDigits') : undefined}
    >
      <Input
        size="sm"
        // С цифровой клавиатурой на телефоне.
        type="tel"
        disabled={disabled}
        value={value}
        onChange={(event) => {
          setTyping(true)
          onValue(event.target.value)
        }}
        onBlur={() => setTyping(false)}
      />
    </Field>
  )
}

/** Поле даты или времени условия. Ошибка — у поля, но не раньше, чем из него ушли. */
function DateField({
  label,
  type,
  value,
  hint,
  disabled,
  onValue,
}: {
  label: string
  type: 'date' | 'time'
  hint?: string | undefined
  value: string
  disabled: boolean
  onValue: (value: string) => void
}) {
  const dateProblem = useDateProblem()
  const [typing, setTyping] = useState(false)
  const problem = typing ? null : dateProblem(type, value)
  return (
    <Field
      label={label}
      className="condition-values__item"
      hint={hint}
      error={problem ?? undefined}
    >
      <DateInput
        size="sm"
        type={type}
        disabled={disabled}
        value={value}
        onValue={(next) => {
          setTyping(true)
          onValue(next)
        }}
        onBlur={() => setTyping(false)}
      />
    </Field>
  )
}

/**
 * Значение даты: «Період» — точная дата, период, день N назад/вперёд, момент; у «Увійшов на
 * етап» с «є» / «не є» — ещё «Будь-коли» (без времени входа). Точная дата системного поля —
 * момент ISO (полночь дня в поясе проекта), пользовательского — день ГГГГ-ММ-ДД. Относительную
 * дату («сьогодні») сервер считает по дню того, кто смотрит: у кого часы не как у проекта, видит
 * подсказку об этом.
 */
function DateControl({
  value,
  op,
  rotting,
  any,
  day,
  disabled,
  onChange,
}: {
  value: unknown
  op: FilterOperator
  /** Предлагать «час неактивності». */
  rotting: boolean
  /** Предлагать «Будь-коли». */
  any: boolean
  /** Точная дата — день ГГГГ-ММ-ДД, а не момент. */
  day: boolean
  disabled: boolean
  onChange: (value: string | RelativeDate | undefined) => void
}) {
  const { t } = useTranslation('filters')
  const { project } = useZones()
  const zoneHint = useZoneHint()
  const [pending, setPending] = useState<string | null>(null)
  const mode = modeOf(value, pending, any ? 'any' : 'exact')
  const offsets = OFFSET_PRESETS.flatMap(([rule, counts]) =>
    counts.map((n) => ({
      value: `offset:${rule}:${n}`,
      label: t(`date.offsets.${rule}` as 'date.offsets.days_ago', { count: n }),
    })),
  )
  const moments = RELATIVE_DATE_OPERATORS.includes(op) && op !== 'eq' && op !== 'neq'
  const modes = [
    ...(any ? [{ value: 'any', label: t('date.any') }] : []),
    { value: 'exact', label: t('date.exact') },
    ...RELATIVE_PERIODS.map((p) => ({ value: `period:${p}`, label: t(`date.periods.${p}`) })),
    ...offsets,
    { value: 'custom:days_ago', label: t('date.customDaysAgo') },
    { value: 'custom:days_ahead', label: t('date.customDaysAhead') },
    ...(moments ? [{ value: 'moment:now', label: t('date.moments.now') }] : []),
    ...(moments && rotting ? [{ value: 'moment:rotting', label: t('date.moments.rotting') }] : []),
  ]

  function choose(next: string) {
    setPending(next)
    const [kind, rule, n] = next.split(':')
    if (kind === 'period' || kind === 'moment') onChange({ relative: rule } as RelativeDate)
    else if (kind === 'offset') onChange({ relative: rule, n: Number(n) } as RelativeDate)
    else onChange(undefined)
  }

  const [kind = '', rule] = mode.split(':')
  const text = typeof value === 'string' ? value : ''
  const date = day ? text : toDateInput(value, project)
  return (
    <>
      <Field
        label={t('date.mode')}
        className="condition-values__item"
        hint={DAY_RULES.includes(kind) && zoneHint('viewer') ? t('date.viewerDay') : undefined}
      >
        <Select
          size="sm"
          value={mode}
          disabled={disabled}
          onChange={(event) => choose(event.target.value)}
        >
          {modes.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </Select>
      </Field>
      {kind === 'exact' && (
        <DateField
          label={t('editor.value')}
          type="date"
          disabled={disabled}
          value={date}
          // У своего поля и дня рождения — просто дата, без пояса.
          hint={day ? undefined : zoneHint('project', typedInstant(date, project))}
          onValue={(next) => onChange(day ? next || undefined : fromDateInput(next, project))}
        />
      )}
      {kind === 'custom' && (
        <Field label={t('date.days')} className="condition-values__item">
          <Input
            size="sm"
            type="number"
            min={1}
            max={MAX_CUSTOM_DAYS}
            step={1}
            disabled={disabled}
            value={isRelativeDate(value) && 'n' in value ? String(value.n) : ''}
            onChange={(event) =>
              onChange(
                event.target.value === ''
                  ? undefined
                  : ({ relative: rule, n: Number(event.target.value) } as RelativeDate),
              )
            }
          />
        </Field>
      )}
    </>
  )
}

const choiceLabel = (choice: FilterOption) => choice.label

/**
 * Набор меток («Мітки»): флажок с чипом на каждую метку справочника в его порядке; выбранный id,
 * которого в справочнике нет (метку удалили после сохранения фильтра), — «видалена мітка». У
 * длинного справочника (до 1000 меток, тикет crm-fields/10) над флажками — поиск по названию.
 */
function LabelSetControl({
  choices,
  value,
  readOnly,
  onChange,
}: {
  choices: readonly FilterOption[]
  value: FilterValue | undefined
  readOnly: boolean
  onChange: (value: FilterValue | undefined) => void
}) {
  const { t } = useTranslation('filters')
  const { t: tl } = useTranslation('deal-labels')
  const selected = new Set(Array.isArray(value) ? value.map(String) : [])
  const known = new Set(choices.map((choice) => choice.value))
  const items: FilterOption[] = [
    ...choices,
    ...[...selected]
      .filter((id) => !known.has(id))
      .map((id) => ({ value: id, label: t('editor.deletedLabel') })),
  ]
  const { query, setQuery, found, offered } = useLabelSearch(items, choiceLabel)
  const toggle = (id: string, on: boolean) => {
    const next = items
      .map((item) => item.value)
      .filter((other) => (other === id ? on : selected.has(other)))
    onChange(next.length === 0 ? undefined : next)
  }
  return (
    <fieldset className="ui-field condition-values__item deal-label-picker__list">
      <legend className="ui-field__label">{t('editor.value')}</legend>
      {offered && (
        <Input
          type="search"
          size="sm"
          className="deal-label-picker__search"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          aria-label={tl('picker.search')}
          placeholder={tl('picker.search')}
        />
      )}
      {items.length === 0 ? (
        <p className="deal-label-picker__empty">{t('editor.noLabels')}</p>
      ) : found.length === 0 ? (
        <p className="deal-label-picker__empty">{tl('picker.nothingFound')}</p>
      ) : (
        found.map((item) => (
          <Checkbox
            key={item.value}
            label={
              item.color ? (
                <LabelChip label={{ name: item.label, color: item.color }} variant="dot" />
              ) : (
                item.label
              )
            }
            checked={selected.has(item.value)}
            disabled={readOnly}
            onChange={(event) => toggle(item.value, event.currentTarget.checked)}
          />
        ))
      )}
    </fieldset>
  )
}

// ---- Строка -------------------------------------------------------------------------------------

export function ConditionRow({
  entity,
  options,
  customFields,
  fieldLabels = {},
  condition,
  readOnly = false,
  onChange,
  onRemove,
}: ConditionContext & {
  condition: ConditionDraft
  /** Только чтение: фильтр без права менять (`canEdit`). */
  readOnly?: boolean
  onChange: (next: ConditionDraft) => void
  onRemove: () => void
}) {
  const { t, i18n } = useTranslation('filters')
  const tx = t as unknown as (key: string, options?: Record<string, unknown>) => string
  const context: ConditionContext = { entity, options, customFields, fieldLabels }
  const edit = (change: Partial<ConditionDraft>) =>
    onChange(changeCondition(context, condition, change))
  const set = (value: FilterValue | undefined) => edit({ value })
  const custom = customFieldOf(condition.field, customFields)

  /**
   * Подпись системного поля. `short` — без записи впереди («Етап», а не «Угода: Етап»): в выборе
   * поля запись уже выбрана объектом.
   */
  function systemLabel(field: string, of: ConditionEntity = entity, short = false): string {
    const group = groupOf(of, field)
    const fallback = fieldLabels[field] ?? field
    if (!field.includes('.')) {
      return tx(`fields.${OWN_LABELS[of]}.${field}`, { defaultValue: fallback })
    }
    const [prefix, ...rest] = field.split('.')
    const name = rest.join('.')
    const withGroup = (label: string) => (short ? label : `${t(`groups.${group}`)}: ${label}`)
    // Поля контакта, организации и сделки — подписи их собственных списков.
    const list: Partial<Record<string, ConditionEntity>> = {
      contact: 'contacts',
      organization: 'organizations',
      deal: 'deals',
    }
    const inner = list[prefix ?? '']
    // Регистрации сделок контакта и организации (тикет crm-filters/34): «Угода: Реєстрація: …» —
    // подпись поля в фильтре сделок с префиксом записи.
    if (inner && rest.length > 1) return withGroup(systemLabel(name, inner))
    const own = `fields.${inner ?? prefix}.${name}`
    return withGroup(tx(own, { defaultValue: fallback }))
  }

  function fieldLabel(field: string, short = false): string {
    const found = customFieldOf(field, customFields)
    if (!found) return systemLabel(field, entity, short)
    const name = fieldName(found.field, locale(i18n.language))
    const label = found.part === undefined ? name : t(`editor.range.${found.part}`, { name })
    // Поле связанной записи — с её группой: «Угода: Канал».
    const { via } = found.field
    return via && !short ? `${t(`groups.${groupOf(entity, `${via}.custom`)}`)}: ${label}` : label
  }

  /**
   * Подпись оператора: у дат, «увійшов на етап», нескольких вариантов, меток, телефона и email —
   * своя.
   */
  function opLabel(op: FilterOperator): string {
    const generic = tx(`ops.${op}`)
    const type = custom ? custom.field.type : specOf(entity, condition.field).type
    if (custom?.part && (op === 'eq' || op === 'neq')) {
      return tx(`opsByType.${custom.part}.${op}`, { defaultValue: generic })
    }
    const kind =
      type === 'date' || type === 'day' || custom?.part
        ? 'date'
        : type === 'stage_entry'
          ? 'stageEntered'
          : type === 'multi_option'
            ? 'multi'
            : type === 'id_set'
              ? 'labels'
              : type === 'phone' || type === 'email'
                ? custom
                  ? null
                  : type
                : null
    return kind ? tx(`opsByType.${kind}.${op}`, { defaultValue: generic }) : generic
  }

  function choiceControl(choices: FilterOption[], multiple: boolean) {
    if (multiple) {
      // Несколько значений — чипы с × и выбор ещё одного (тикет crm-pipedrive-look/65); id,
      // которого нет в справочнике, — «запис недоступний».
      const selected = Array.isArray(condition.value) ? condition.value.map(String) : []
      const labelOf = (value: string) =>
        choices.find((choice) => choice.value === value)?.label ?? t('record.unavailable')
      const remove = (value: string) => {
        const rest = selected.filter((other) => other !== value)
        set(rest.length === 0 ? undefined : rest)
      }
      return (
        <div className="condition-values__item condition-chips">
          {!readOnly && (
            <Field label={t('editor.value')}>
              <Select
                size="sm"
                value=""
                onChange={(event) => {
                  if (event.target.value !== '') set([...selected, event.target.value])
                }}
              >
                <option value="">{t('editor.choose')}</option>
                {choices
                  .filter((choice) => !selected.includes(choice.value))
                  .map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
              </Select>
            </Field>
          )}
          <ValueChips
            items={selected.map((value) => ({ value, label: labelOf(value) }))}
            label={t('editor.chosen')}
            disabled={readOnly}
            onRemove={remove}
          />
        </div>
      )
    }
    return (
      <Field label={t('editor.value')} className="condition-values__item">
        <Select
          size="sm"
          disabled={readOnly}
          value={typeof condition.value === 'string' ? condition.value : ''}
          onChange={(event) => set(event.target.value === '' ? undefined : event.target.value)}
        >
          <option value="">{t('editor.choose')}</option>
          {choices.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </Select>
      </Field>
    )
  }

  /** Справочник и выбранные id, которых в нём нет (удалены, не видны): «запис недоступний». */
  function withUnknown(choices: FilterOption[]): FilterOption[] {
    const chosen = Array.isArray(condition.value)
      ? condition.value.map(String)
      : typeof condition.value === 'string' && condition.value !== ''
        ? [condition.value]
        : []
    const unknown = chosen.filter((id) => !choices.some((choice) => choice.value === id))
    return [...choices, ...unknown.map((id) => ({ value: id, label: t('record.unavailable') }))]
  }

  function booleanControl() {
    return (
      <Field label={t('editor.value')} className="condition-values__item">
        <Select
          size="sm"
          disabled={readOnly}
          value={condition.value === undefined ? '' : String(condition.value)}
          onChange={(event) =>
            set(event.target.value === '' ? undefined : event.target.value === 'true')
          }
        >
          <option value="">{t('editor.choose')}</option>
          <option value="true">{t('editor.yes')}</option>
          <option value="false">{t('editor.no')}</option>
        </Select>
      </Field>
    )
  }

  function input(
    label: string,
    type: string,
    value: unknown,
    onInput: (raw: string) => void,
    numeric = false,
  ) {
    const shown =
      typeof value === 'number'
        ? Number.isNaN(value)
          ? ''
          : String(value)
        : typeof value === 'string'
          ? value
          : ''
    if (type === 'date' || type === 'time') {
      return (
        <DateField label={label} type={type} value={shown} disabled={readOnly} onValue={onInput} />
      )
    }
    return (
      <Field label={label} className="condition-values__item">
        <Input
          size="sm"
          type={type}
          disabled={readOnly}
          {...(numeric ? { step: 'any' } : {})}
          value={shown}
          onChange={(event) => onInput(event.target.value)}
        />
      </Field>
    )
  }

  const teams = options[TEAMS_OPTION_KEY] ?? []
  const people = (field: string) => [
    { value: 'me', label: t('editor.me') },
    ...(options[field] ?? options.owner ?? []),
  ]

  /**
   * «Між» — два поля, «від» и «до». Незаполненная граница: у числа — NaN, у остальных — пустая
   * строка; такой фильтр не проходит parseFilter, и редактор показывает «заповніть значення».
   */
  function betweenControl(inputType: string) {
    const numeric = inputType === 'number'
    const blank = numeric ? Number.NaN : ''
    const pair = Array.isArray(condition.value) ? condition.value : []
    const setPart = (index: 0 | 1, raw: string) => {
      const next = [pair[0] ?? blank, pair[1] ?? blank]
      next[index] = raw === '' ? blank : numeric ? Number(raw) : raw
      set(next as string[] | number[])
    }
    return (
      <>
        {input(t('editor.from'), inputType, pair[0], (raw) => setPart(0, raw), numeric)}
        {input(t('editor.to'), inputType, pair[1], (raw) => setPart(1, raw), numeric)}
      </>
    )
  }

  /** День без времени: точная дата или относительная. */
  function dayControl(rotting: boolean) {
    return (
      <DateControl
        key={condition.field}
        value={condition.value}
        op={condition.op}
        rotting={rotting}
        any={false}
        day
        disabled={readOnly}
        onChange={set}
      />
    )
  }

  /** Значение условия по пользовательскому полю. */
  function customValueControl(field: FieldDefinitionSummary, part: DateRangePart | undefined) {
    const numeric = field.type === 'number' || field.type === 'money'
    const dated = field.type === 'date' || (field.type === 'date_range' && part !== undefined)
    const inputType =
      field.type === 'date' || field.type === 'date_range'
        ? 'date'
        : field.type === 'time'
          ? 'time'
          : numeric
            ? 'number'
            : 'text'
    if (condition.op === 'between') return betweenControl(inputType)
    if (condition.op === 'in_team') return choiceControl(teams, false)
    if (field.type === 'boolean') return booleanControl()
    if (field.type === 'single_option' || field.type === 'multi_option') {
      return choiceControl(
        field.options
          .filter((o) => o.archivedAt === null || condition.value === o.id)
          .map((o) => ({ value: o.id, label: fieldName(o, locale(i18n.language)) })),
        field.type === 'multi_option' || isList(condition.op),
      )
    }
    if (field.type === 'user') return choiceControl(people('owner'), isList(condition.op))
    if (dated && RELATIVE_DATE_OPERATORS.includes(condition.op)) {
      return dayControl(entity === 'deals')
    }
    return input(
      t('editor.value'),
      inputType,
      condition.value,
      (raw) => set(raw === '' ? undefined : numeric ? Number(raw) : raw),
      numeric,
    )
  }

  /** «Увійшов на етап»: этап и время последнего входа (у «є» / «не є» — можно «будь-коли»). */
  function stageEntryControl() {
    const value = isStageEntry(condition.value) ? condition.value : undefined
    const stage = value?.stage ?? ''
    const withAt = (at: string | RelativeDate | undefined): StageEntryValue =>
      at === undefined ? { stage } : { stage, at }
    return (
      <>
        <Field label={t('editor.stage')} className="condition-values__item">
          <Select
            size="sm"
            disabled={readOnly}
            value={stage}
            onChange={(event) =>
              set(
                event.target.value === '' && value?.at === undefined
                  ? undefined
                  : {
                      stage: event.target.value,
                      ...(value?.at === undefined ? {} : { at: value.at }),
                    },
              )
            }
          >
            <option value="">{t('editor.choose')}</option>
            {(options.stageEntered ?? options.stage ?? []).map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </Select>
        </Field>
        <DateControl
          key={`${condition.field}:${condition.op === 'eq' || condition.op === 'neq'}`}
          value={value?.at}
          op={condition.op}
          rotting={false}
          any={condition.op === 'eq' || condition.op === 'neq'}
          day={false}
          disabled={readOnly}
          onChange={(at) => set(withAt(at))}
        />
      </>
    )
  }

  function valueControl() {
    if (VALUELESS_OPERATORS.includes(condition.op)) return null
    if (custom) return customValueControl(custom.field, custom.part)
    const { field, op } = condition
    const spec = specOf(entity, field)
    if (spec.type === 'stage_entry') return stageEntryControl()
    if (spec.type === 'id_set') {
      return (
        <LabelSetControl
          choices={options[field] ?? []}
          value={condition.value}
          readOnly={readOnly}
          onChange={set}
        />
      )
    }
    if (op === 'in_team') return choiceControl(teams, false)
    if (op === 'was') return choiceControl(options.stage ?? [], true)
    if (spec.type === 'boolean') return booleanControl()
    if (spec.type === 'user') return choiceControl(people(field), isList(op))
    if (spec.type === 'enum' && spec.list) {
      // Справочник проекта (тикет crm-tasks/19) или его валюты: варианты передаёт экран; без них —
      // начальные.
      const starters =
        spec.list === 'currencies'
          ? STARTER_CURRENCIES.map((code) => ({ value: code, label: code }))
          : STARTER_VALUES[spec.list].map((value) => ({
              value: value.code,
              label: fieldName(value, locale(i18n.language)),
            }))
      const choices = options[field] ?? starters
      return choiceControl(withUnknown(choices), isList(op))
    }
    if (spec.type === 'enum') {
      // Подписи значений — из переводов `filters:values.<поле>`; поле связанной записи — по
      // своему имени (task.priority → values.priority).
      const key = field.split('.').at(-1) ?? field
      const choices =
        options[field] ??
        (spec.values ?? []).map((v) => ({
          value: v,
          label: tx(`values.${key}.${v}`, { defaultValue: v }),
        }))
      return choiceControl(choices, isList(op))
    }
    if (spec.type === 'id') {
      const kind = options[field] ? null : recordKindOf(field)
      if (kind) {
        return (
          <RecordPicker
            key={field}
            kind={kind}
            value={condition.value}
            multiple={isList(op)}
            disabled={readOnly}
            onChange={set}
          />
        )
      }
      // Справочник ещё не пришёл или недоступен по правам — пустой список, но не ввод id.
      return choiceControl(withUnknown(options[field] ?? []), isList(op))
    }
    const choices = options[field]
    if (choices) return choiceControl(choices, isList(op))
    // День рождения (тикет crm-deals/23) — тот же ввод, что у своего поля «дата».
    if (spec.type === 'day') {
      return op === 'between' ? betweenControl('date') : dayControl(false)
    }
    if (spec.type === 'date') {
      return (
        <DateControl
          key={field}
          value={condition.value}
          op={op}
          rotting={isOwnDealField(entity, field)}
          any={false}
          day={false}
          disabled={readOnly}
          onChange={set}
        />
      )
    }
    if (spec.type === 'number') {
      return input(
        t('editor.value'),
        'number',
        condition.value,
        (raw) => set(raw === '' ? undefined : Number(raw)),
        true,
      )
    }
    if (spec.type === 'phone') {
      return (
        <PhoneField
          key={field}
          label={t('editor.value')}
          value={typeof condition.value === 'string' ? condition.value : ''}
          bad={hasBadPhone(entity, condition)}
          disabled={readOnly}
          onValue={(raw) => set(raw === '' ? undefined : raw)}
        />
      )
    }
    return input(t('editor.value'), 'text', condition.value, (raw) =>
      set(raw === '' ? undefined : raw),
    )
  }

  const control = valueControl()
  // Объект строки (тикет crm-pipedrive-look/65): в выборе поля — только поля этой записи,
  // системные, затем пользовательские («Додаткові поля»).
  const object = objectOf(entity, condition.field)
  const fieldsOf = (of: ConditionObject) => ({
    system: Object.keys(FILTER_FIELDS[entity]).filter((field) => groupOf(entity, field) === of),
    custom: customConditionKeys(customFields).filter((field) => objectOf(entity, field) === of),
  })
  const { system, custom: customKeys } = fieldsOf(object)
  const known = system.includes(condition.field) || customKeys.includes(condition.field)

  function chooseObject(next: ConditionObject) {
    const fields = fieldsOf(next)
    const first = fields.system[0] ?? fields.custom[0]
    if (first !== undefined) edit({ field: first })
  }

  const option = (field: string) => (
    <option key={field} value={field}>
      {fieldLabel(field, true)}
    </option>
  )

  return (
    <fieldset className="filter-condition">
      <legend className="visually-hidden">{fieldLabel(condition.field)}</legend>
      <div className="filter-condition__line">
        <Field label={t('editor.object')} className="filter-condition__object">
          <span className="filter-condition__object-icon">
            <ObjectIcon object={object} />
          </span>
          <Select
            size="sm"
            disabled={readOnly}
            value={object}
            onChange={(event) => chooseObject(event.target.value as ConditionObject)}
          >
            {objectsOf(entity).map((of) => (
              <option key={of} value={of}>
                {t(`groups.${of}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('editor.field')} className="filter-condition__field">
          <Select
            size="sm"
            disabled={readOnly}
            value={condition.field}
            onChange={(event) => edit({ field: event.target.value })}
          >
            {!known && <option value={condition.field}>{fieldLabel(condition.field, true)}</option>}
            {system.map(option)}
            {customKeys.length > 0 && (
              <optgroup label={t('groups.custom')}>{customKeys.map(option)}</optgroup>
            )}
          </Select>
        </Field>
        <Field label={t('editor.operator')} className="filter-condition__op">
          <Select
            size="sm"
            disabled={readOnly}
            value={condition.op}
            onChange={(event) => edit({ op: event.target.value as FilterOperator })}
          >
            {operatorsFor(entity, condition.field, customFields).map((op) => (
              <option key={op} value={op}>
                {opLabel(op)}
              </option>
            ))}
          </Select>
        </Field>
        {!readOnly && (
          <Button
            size="sm"
            variant="quiet"
            icon
            className="filter-condition__remove"
            aria-label={t('editor.remove')}
            title={t('editor.remove')}
            onClick={onRemove}
          >
            <TrashIcon />
          </Button>
        )}
      </div>
      {control && <div className="filter-condition__value condition-values">{control}</div>}
    </fieldset>
  )
}
