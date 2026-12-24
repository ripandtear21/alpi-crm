import type { Database } from '@alpi/db'
import {
  type ConditionEntity,
  CUSTOM_FIELD_PREFIX,
  CUSTOM_FIELD_VIAS,
  type CustomFilterField,
  can,
  type DateRangePart,
  FIELD_ENTITIES,
  FIELD_ENTITY_RESOURCE,
  FILTER_ENTITIES,
  FILTER_FIELD_ENTITY,
  type FieldEntity,
  type FieldType,
  type FilterCondition,
  type FilterOperator,
  fieldGroupAccess,
  findCustomField,
  type IsoDay,
  isCustomTextType,
  isPhoneLike,
  isRelativeDate,
  isRelativeMoment,
  parseCustomRef,
  phoneKey,
  phoneSearchDigits,
  phoneSpellings,
  type RelativeDate,
  type RolePermissions,
  relativeDayRange,
} from '@alpi/shared'
import { type Kysely, type RawBuilder, type SqlBool, sql } from 'kysely'
import { type TimeZones, viewerToday } from '../time-zone/zones.ts'
import type { SortKey } from './page.ts'

// Пользовательские поля в фильтре, колонках, сортировке и выгрузке списков (тикет
// crm-fields/07). Формат условия — packages/shared/src/filters/custom.ts.
//
// Каталог (loadFilterCatalog) — поля, которые пользователь видит: действующие (не в архиве, не
// удаляются) и из групп, не скрытых от его роли (fields/access.ts). Условие, колонка или
// сортировка по полю вне каталога — 422 CUSTOM_FIELD_UNKNOWN, тот же ответ, что на запись в
// неизвестный код: ответ не выдаёт, что скрытое поле есть.
//
// Условие строится по значению в `custom` (источник правды): код поля идёт параметром запроса,
// а не текстом SQL. Если у поля готово ускорение «часто фильтруют» (index_state = 'ready',
// migrations/0018_field_filters.ts), к условию добавляется отбор по копии значений
// custom_value: `id in (select record_id from custom_value where field_id = … and value_* …)`.
// Там только сравнения text, float8 и uuid — PostgreSQL помечает их LEAKPROOF и потому берёт
// индекс custom_value и под row-level security роли приложения. Условие по `custom` остаётся и
// проверяет найденные строки ещё раз.

/** Поле каталога: что фильтру, колонкам и выгрузке нужно знать о поле. */
export interface CatalogField extends CustomFilterField {
  nameUk: string
  nameRu: string | null
  /** Копия значений в custom_value готова: фильтр ею пользуется. */
  indexReady: boolean
}

/**
 * Может ли роль смотреть связанную запись `via` (сделки, контакты, организации): без этого права
 * условия фильтра по ней не находят ни одной записи, а её пользовательских полей нет в каталоге
 * (тикет crm-filters/16, доработка после проверки; сделка задачи — тикет crm-filters/17).
 */
export function relatedRecordVisible(permissions: RolePermissions, via: FieldEntity): boolean {
  return can(permissions, FIELD_ENTITY_RESOURCE[via], 'view')
}

/**
 * Поля сущности, которые видит роль `permissions`: действующие, из видимых групп. У сделок — ещё
 * поля контактов и организаций с отметкой `via` (тикет crm-filters/16): по ним фильтр сделок
 * ставит условия на основной контакт и организацию сделки; у контактов — поля организаций и
 * сделок, у организаций — поля контактов и сделок (тикет crm-filters/22). Видимость каждого
 * поля — по группе его сущности: поле сделки из скрытой от роли группы в каталог не попадает, а
 * без права смотреть сделки (контакты, организации) — ни одно их поле.
 */
export async function loadFilterCatalog(
  db: Kysely<Database>,
  permissions: RolePermissions,
  entity: FieldEntity,
): Promise<CatalogField[]> {
  // Связанные записи списка (CUSTOM_FIELD_VIAS): у сделок — контакт и организация (тикет 16), у
  // контактов — организация и сделки, у организаций — люди и сделки (тикет crm-filters/22).
  const list = FILTER_ENTITIES.find((each) => FILTER_FIELD_ENTITY[each] === entity)
  const related = (list ? CUSTOM_FIELD_VIAS[list] : []).filter((via) =>
    relatedRecordVisible(permissions, via),
  )
  return catalogOf(db, permissions, entity, related)
}

/**
 * Каталог фильтра сущности `entity`: у списков — loadFilterCatalog; у задач (тикет
 * crm-filters/17) своих полей нет — только поля сделки, контакта и организации задачи с отметкой
 * `via`, каждой — с правом смотреть её список и по группе её сущности.
 */
export async function loadConditionCatalog(
  db: Kysely<Database>,
  permissions: RolePermissions,
  entity: ConditionEntity,
): Promise<CatalogField[]> {
  if (entity !== 'tasks') return loadFilterCatalog(db, permissions, FILTER_FIELD_ENTITY[entity])
  const related = FIELD_ENTITIES.filter((via) => relatedRecordVisible(permissions, via))
  return catalogOf(db, permissions, null, related)
}

/** Поля своей сущности `own` (без отметки) и связанных `related` (с отметкой `via`). */
async function catalogOf(
  db: Kysely<Database>,
  permissions: RolePermissions,
  own: FieldEntity | null,
  related: readonly FieldEntity[],
): Promise<CatalogField[]> {
  const entities = own === null ? [...related] : [own, ...related]
  if (entities.length === 0) return []
  const rows = await db
    .selectFrom('field_definition')
    .select(['id', 'entity', 'code', 'type', 'group_id', 'name_uk', 'name_ru', 'index_state'])
    .where('entity', 'in', entities)
    .where('archived_at', 'is', null)
    .where('purge_requested_at', 'is', null)
    .orderBy('position')
    .orderBy('id')
    .execute()
  return rows
    .filter(
      (row) =>
        fieldGroupAccess(permissions, { id: row.group_id, entity: row.entity as FieldEntity }) !==
        'hidden',
    )
    .map((row) => ({
      id: row.id,
      code: row.code,
      type: row.type as FieldType,
      nameUk: row.name_uk,
      nameRu: row.name_ru,
      indexReady: row.index_state === 'ready',
      ...(row.entity === own ? {} : { via: row.entity as FieldEntity }),
    }))
}

/** Таблица списка в запросе: deal, contact, organization — под своими именами. */
export type RecordTable = 'deal' | 'contact' | 'organization'

/** Выражения значения поля в строке `table`. */
function valueSql(table: RecordTable, field: CatalogField, part?: DateRangePart) {
  const custom = sql.ref(`${table}.custom`)
  const code = sql`cast(${field.code} as text)`
  const json = sql`(${custom} -> ${code})`
  const present = sql<SqlBool>`(${custom} ? ${code})`
  if (part) {
    const key = part === 'start' ? 'from' : 'to'
    return { json, present, text: sql`(${json} ->> ${sql.lit(key)})` }
  }
  const number =
    field.type === 'money'
      ? sql`(case when jsonb_typeof(${json} -> 'amount') = 'number' then (${json} -> 'amount')::float8 end)`
      : sql`(case when jsonb_typeof(${json}) = 'number' then (${json})::float8 end)`
  return { json, present, text: sql`(${custom} ->> ${code})`, number }
}

const isNumeric = (type: FieldType) => type === 'number' || type === 'money'

/** Часть значения в custom_value: 0 — значение, 1 — начало интервала, 2 — конец. */
const PART: Record<DateRangePart, number> = { start: 1, end: 2 }

const asText = (value: unknown) => sql`cast(${value} as text)`
const asFloat = (value: unknown) => sql`cast(${value} as double precision)`
const asTextArray = (values: readonly unknown[]) => sql`cast(${values} as text[])`
const asJsonArray = (values: readonly unknown[]) => sql`to_jsonb(${asTextArray(values)})`

/** `%`, `_` и `\` значения — обычные символы шаблона LIKE (экранируются `\`). */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/**
 * Условие текстового оператора по выражению `column` (тикет crm-filters/02): без учёта регистра
 * (ilike), значение — параметром, `%`, `_` и `\` в нём — обычные символы. «Не …» пустые
 * значения пропускают: `null not ilike …` — не истина. Не текстовый оператор — null.
 */
export function compileTextCondition(
  column: RawBuilder<unknown>,
  op: FilterOperator,
  value: string,
): RawBuilder<SqlBool> | null {
  const text = escapeLike(value)
  switch (op) {
    case 'eq':
      return sql<SqlBool>`(${column} ilike ${asText(text)})`
    case 'neq':
      return sql<SqlBool>`(${column} not ilike ${asText(text)})`
    case 'contains':
      return sql<SqlBool>`(${column} ilike ${asText(`%${text}%`)})`
    case 'not_contains':
      return sql<SqlBool>`(${column} not ilike ${asText(`%${text}%`)})`
    case 'starts_with':
      return sql<SqlBool>`(${column} ilike ${asText(`${text}%`)})`
    case 'not_starts_with':
      return sql<SqlBool>`(${column} not ilike ${asText(`${text}%`)})`
    default:
      return null
  }
}

/**
 * В `column` есть цифры `digits` в этом порядке, между ними — что угодно. Отсев перед разбором
 * записи номера: like намного дешевле regexp_replace, а подходящих строк — единицы.
 */
const holdsDigits = (column: RawBuilder<unknown>, digits: string) =>
  sql<SqlBool>`${column} like ${asText(`%${[...digits].join('%')}%`)}`

/** Общий конец строк `values`. */
function commonEnd(values: readonly string[]): string {
  let end = values[0] ?? ''
  while (!values.every((value) => value.endsWith(end))) end = end.slice(1)
  return end
}

/**
 * Условие по своему полю типа «телефон» (тикет crm-deals/18): номер в нём — как введён, поэтому
 * «равно» сравнивает номера по ключу (phoneKey), а «содержит» и «начинается с» ищут номер ещё и по
 * одним цифрам: `067123` есть в «067 123 45 67». Слова в условии ищутся как текст. «Не …» пустые
 * значения пропускают, как у текста.
 */
function compilePhoneCondition(
  column: RawBuilder<unknown>,
  op: FilterOperator,
  value: string,
): RawBuilder<SqlBool> | null {
  const digits = sql`regexp_replace(${column}, '[^0-9]', '', 'g')`
  if (op === 'eq' || op === 'neq') {
    const spellings = phoneSpellings(phoneKey(value) ?? '')
    const same = sql<SqlBool>`(${holdsDigits(column, commonEnd(spellings).replace('+', ''))}
      and (case when ${column} ~ '^[^0-9]*[+]' then '+' else '' end) || ${digits}
        = any(${asTextArray(spellings)}))`
    return op === 'eq' ? same : sql<SqlBool>`(not ${same})`
  }
  const text = compileTextCondition(column, op, value)
  if (text === null || !isPhoneLike(value)) return text
  const part = phoneSearchDigits(value)
  const anywhere = op === 'contains' || op === 'not_contains'
  const found = sql<SqlBool>`(${holdsDigits(column, part)}
    and ${digits} like ${asText(`${anywhere ? '%' : ''}${part}%`)})`
  return op === 'not_contains' || op === 'not_starts_with'
    ? sql<SqlBool>`(${text} and not ${found})`
    : sql<SqlBool>`(${text} or ${found})`
}

/**
 * «Пользователь входит в команду» (`in_team`): `user` — выражение id пользователя в строке
 * `table`, `team` — id команды параметром. Участники — team_member того же проекта:
 * годится любая команда пользователя, отключённый остаётся в своих (тикет crm-build/30).
 */
export function inTeamSql(
  table: RecordTable | 'task',
  user: RawBuilder<unknown>,
  team: unknown,
): RawBuilder<SqlBool> {
  return sql<SqlBool>`coalesce(${user} in (
    select tm.user_id from team_member tm
    where tm.project_id = ${sql.ref(`${table}.project_id`)}
      and tm.team_id = ${sql`cast(${team} as uuid)`}
  ), false)`
}

/**
 * Значение «я» у поля-пользователя: id того, кто смотрит. У ключа API «я» нет: фильтр с ним
 * отклоняет разбор (readFilterParam с `me: false`), сюда он дойти не должен.
 */
export function meOf(actorId: string | null): string {
  // NULL вместо «я» молча дал бы разные выборки для `= me` и `!= me` (тикет crm-api/03).
  if (actorId === null) throw new Error('значение «я» в фильтре без пользователя')
  return actorId
}

/** Пояса запроса и его момент: по ним считаются относительные даты. */
export interface FilterClock {
  zones: TimeZones
  now: Date
}

/**
 * Условие по пользовательскому полю `field` (условие уже проверено parseFilter с каталогом).
 * `me` — id того, кто смотрит список: значение «я» у поля «пользователь»; null — ключ API.
 * `clock` — пояса и момент запроса для относительных дат (тикет crm-filters/13).
 */
export function compileCustomCondition(
  table: RecordTable,
  field: CatalogField,
  condition: FilterCondition,
  me: string | null,
  clock: FilterClock,
): RawBuilder<SqlBool> {
  const ref = parseCustomRef(condition.field)
  const part = ref?.part
  const value = valueSql(table, field, part)
  const user = (v: unknown) => (field.type === 'user' && v === 'me' ? meOf(me) : v)
  const single = user(condition.value)
  const list = Array.isArray(condition.value) ? condition.value.map(user) : []
  const numeric = isNumeric(field.type) && !part
  const target = numeric && value.number ? value.number : value.text
  const cast = numeric ? asFloat : asText

  // Условие по `custom` и, где копия помогает, — по copy: что сравнивать в custom_value. Копия
  // сужает выборку только у «положительных» операторов: записи без значения в ней нет.
  let main: RawBuilder<SqlBool>
  let copy: RawBuilder<SqlBool> | null = null
  const column = numeric ? sql.ref('v.value_number') : sql.ref('v.value_text')
  if (condition.op === 'empty') return sql<SqlBool>`(not ${value.present})`
  if (condition.op === 'not_empty') return value.present
  if (isRelativeDate(condition.value)) {
    // Дата пользовательского поля — текст ГГГГ-ММ-ДД: границы — дни смотрящего, тоже текстом.
    const build = relativeDaySql(condition.op, condition.value, clock)
    main = build(value.text)
    // «Не …» включает записи без значения, а «час неактивності» зависит от этапа каждой сделки:
    // копия выборку не сужает.
    if (condition.op === 'neq' || condition.value.relative === 'rotting') return main
    copy = build(column)
  } else if (isCustomTextType(field.type)) {
    const compile = field.type === 'phone' ? compilePhoneCondition : compileTextCondition
    const text = compile(value.text, condition.op, String(single))
    if (!text) throw new Error(`оператор ${condition.op} у текстового поля`)
    if (condition.op !== 'eq' || !field.indexReady) return text
    const copyText = compile(column, 'eq', String(single))
    main = text
    copy = copyText
  } else if (field.type === 'multi_option' && !part) {
    // Набор вариантов: `@>` в обе стороны — ровно этот набор (порядок не важен).
    const set = asJsonArray(list)
    const has = sql<SqlBool>`coalesce(${value.json} @> ${set}, false)`
    const same = sql<SqlBool>`coalesce(${value.json} @> ${set} and ${set} @> ${value.json}, false)`
    switch (condition.op) {
      case 'eq':
        main = same
        break
      case 'neq':
        return sql<SqlBool>`(not ${same})`
      case 'contains':
        main = has
        break
      case 'not_contains':
        return sql<SqlBool>`(not ${has})`
      case 'in':
        main = sql<SqlBool>`coalesce(${value.json} ?| ${asTextArray(list)}, false)`
        break
      case 'not_in':
        // «Не містить нічого з» — и записи без значения.
        return sql<SqlBool>`(not coalesce(${value.json} ?| ${asTextArray(list)}, false))`
      default:
        throw new Error(`оператор ${condition.op} у поля «несколько вариантов»`)
    }
    // В копии строка на каждый вариант: запись с нужным набором есть среди записей с любым из них.
    copy = sql<SqlBool>`${column} = any(${asTextArray(list)})`
  } else {
    switch (condition.op) {
      case 'eq':
        main = sql<SqlBool>`(${target} = ${cast(single)})`
        copy = sql<SqlBool>`${column} = ${cast(single)}`
        break
      case 'neq':
        // «Не …» не у текста включает записи без значения, как «ни один из».
        return sql<SqlBool>`(not coalesce(${target} = ${cast(single)}, false))`
      case 'lt':
        main = sql<SqlBool>`(${target} < ${cast(single)})`
        copy = sql<SqlBool>`${column} < ${cast(single)}`
        break
      case 'lte':
        main = sql<SqlBool>`(${target} <= ${cast(single)})`
        copy = sql<SqlBool>`${column} <= ${cast(single)}`
        break
      case 'gt':
        main = sql<SqlBool>`(${target} > ${cast(single)})`
        copy = sql<SqlBool>`${column} > ${cast(single)}`
        break
      case 'gte':
        main = sql<SqlBool>`(${target} >= ${cast(single)})`
        copy = sql<SqlBool>`${column} >= ${cast(single)}`
        break
      case 'between': {
        const [from, to] = list
        main = sql<SqlBool>`(${target} between ${cast(from)} and ${cast(to)})`
        copy = sql<SqlBool>`${column} between ${cast(from)} and ${cast(to)}`
        break
      }
      case 'in':
        // Один вариант и пользователь — строка.
        main = sql<SqlBool>`(${value.text} = any(${asTextArray(list)}))`
        copy = sql<SqlBool>`${column} = any(${asTextArray(list)})`
        break
      case 'not_in':
        // «Ни один из» — и записи без значения.
        return sql<SqlBool>`(not coalesce(${value.json} ?| ${asTextArray(list)}, false))`
      case 'in_team':
        return inTeamSql(table, value.text, single)
      case 'includes': {
        // Дата внутри периода «з — по», края включительно; даты ISO сравниваются как текст.
        const from = sql`(${value.json} ->> 'from')`
        const to = sql`(${value.json} ->> 'to')`
        return sql<SqlBool>`coalesce(${from} <= ${asText(single)} and ${to} >= ${asText(single)}, false)`
      }
      default:
        throw new Error(`оператор ${condition.op} не описан для пользовательского поля`)
    }
  }
  if (!field.indexReady) return main
  const partNumber = part ? PART[part] : 0
  return sql<SqlBool>`(${main} and ${sql.ref(`${table}.id`)} in (
    select v.record_id from custom_value v
    where v.field_id = ${sql`cast(${field.id} as uuid)`}
      and v.part = ${sql.lit(partNumber)}
      and ${copy}
  ))`
}

// ---- Относительные даты (тикет crm-filters/13) ---------------------------------------------
//
// Правило (packages/shared/src/filters/relative.ts) считается на момент запроса `now`: «сегодня» —
// день смотрящего (time-zone/zones.ts, тикет crm-build/34), «час неактивности» — пояс проекта.
// Пояс, дни и момент — параметры запроса. Здесь, а не в compile.ts: те же выражения нужны
// условиям по пользовательским полям (compileCustomCondition), а compile.ts импортирует этот файл.

const zone = (timezone: string) => sql`cast(${timezone} as text)`
const instant = (now: Date) => sql`cast(${now.toISOString()} as timestamptz)`

/** Полночь дня `day` (ГГГГ-ММ-ДД) в поясе `timezone` — момент. */
export function dayStartSql(day: IsoDay, timezone: string): RawBuilder<unknown> {
  return sql`(cast(${day} as timestamp) at time zone ${zone(timezone)})`
}

/** Момент запроса `now` — параметром. */
export function instantSql(now: Date): RawBuilder<unknown> {
  return instant(now)
}

/**
 * Сейчас минус `days` календарных дней в поясе проекта — тем же сдвигом, что «N днів тому», а
 * не N × 24 часа: у перехода на летнее время порог остаётся тем же местным часом (решено без
 * владельца, ADR 0007).
 */
function daysBeforeNow(days: RawBuilder<unknown>, now: Date, timezone: string) {
  const tz = zone(timezone)
  return sql`(((${instant(now)} at time zone ${tz}) - make_interval(days => ${days})) at time zone ${tz})`
}

/** Этап `s` сделки строки `deal`. */
const STAGE_OF_DEAL = sql`from stage s where s.id = deal.stage_id and s.project_id = deal.project_id`

/**
 * «Час неактивності» сделки строки `deal` на момент `now`: сейчас минус срок неактивности её
 * этапа (`stage.rotting_days`) в поясе проекта; у этапа без срока — null, и сравнение с ним
 * ложно. Одно выражение на фильтр (`{ relative: 'rotting' }`) и отметку канбана
 * (dealRottenSinceSql).
 */
export function rottingThresholdSql(now: Date, timezone: string): RawBuilder<unknown> {
  return sql`(select ${daysBeforeNow(sql.ref('s.rotting_days'), now, timezone)} ${STAGE_OF_DEAL})`
}

/**
 * Момент, с которого сделка строки `deal` застоялась (тикет crm-filters/14, отметка канбана):
 * открытая, этап со сроком, «Час оновлення» раньше «часу неактивності» (то же выражение, что
 * rottingThresholdSql) — «Час оновлення» плюс срок в днях пояса проекта; иначе null.
 */
export function dealRottenSinceSql(now: Date, timezone: string): RawBuilder<unknown> {
  const tz = zone(timezone)
  return sql`(select ((deal.updated_at at time zone ${tz}) + make_interval(days => s.rotting_days)) at time zone ${tz}
    ${STAGE_OF_DEAL}
      and deal.status = ${sql`cast(${'open'} as text)`}
      and deal.updated_at < ${daysBeforeNow(sql.ref('s.rotting_days'), now, timezone)})`
}

/**
 * Условие «`column` в промежутке `[start, end)`» по оператору `op`: `eq` — внутри, `neq` — вне
 * (и пусто, как у прочих «не …» не у текста), `lt` — раньше начала, `lte` — раньше конца, `gt` —
 * не раньше конца, `gte` — не раньше начала. null — край открыт («до сьогодні» без начала):
 * раньше открытого начала нет ничего, не раньше него — всё непустое.
 */
export function rangeCondition(
  column: RawBuilder<unknown>,
  op: FilterOperator,
  start: RawBuilder<unknown> | null,
  end: RawBuilder<unknown> | null,
): RawBuilder<SqlBool> {
  const bounds: RawBuilder<SqlBool>[] = []
  if (start) bounds.push(sql<SqlBool>`${column} >= ${start}`)
  if (end) bounds.push(sql<SqlBool>`${column} < ${end}`)
  const inside = sql<SqlBool>`(${sql.join(bounds, sql` and `)})`
  const nothing = sql<SqlBool>`false`
  const present = sql<SqlBool>`(${column} is not null)`
  switch (op) {
    case 'eq':
      return inside
    case 'neq':
      return sql<SqlBool>`(${column} is null or not ${inside})`
    case 'lt':
      return start ? sql<SqlBool>`(${column} < ${start})` : nothing
    case 'lte':
      return end ? sql<SqlBool>`(${column} < ${end})` : present
    case 'gt':
      return end ? sql<SqlBool>`(${column} >= ${end})` : nothing
    case 'gte':
      return start ? sql<SqlBool>`(${column} >= ${start})` : present
    default:
      throw new Error(`оператор ${op} у относительной даты`)
  }
}

/** Условие «`column` раньше / не позже / позже / не раньше момента `point`». */
export function pointCondition(
  column: RawBuilder<unknown>,
  op: FilterOperator,
  point: RawBuilder<unknown>,
): RawBuilder<SqlBool> {
  switch (op) {
    case 'lt':
      return sql<SqlBool>`(${column} < ${point})`
    case 'lte':
      return sql<SqlBool>`(${column} <= ${point})`
    case 'gt':
      return sql<SqlBool>`(${column} > ${point})`
    case 'gte':
      return sql<SqlBool>`(${column} >= ${point})`
    default:
      // parseFilter не пропускает «є» и «не є» у момента.
      throw new Error(`оператор ${op} у момента`)
  }
}

/**
 * Условие по дате-дню пользовательского поля или дню рождения контакта (текст ГГГГ-ММ-ДД,
 * сравнивается как текст) с относительной датой `value`: для выражения значения в `custom` и для
 * столбца копии. «Зараз» — днём смотрящего, «час неактивності» — днём в поясе проекта.
 */
export function relativeDaySql(
  op: FilterOperator,
  value: RelativeDate,
  { zones, now }: FilterClock,
): (column: RawBuilder<unknown>) => RawBuilder<SqlBool> {
  if (isRelativeMoment(value)) {
    const day =
      value.relative === 'now'
        ? asText(viewerToday(zones, now))
        : sql`to_char(${rottingThresholdSql(now, zones.project)} at time zone ${zone(zones.project)}, ${asText('YYYY-MM-DD')})`
    return (column) => pointCondition(column, op, day)
  }
  const { start, end } = relativeDayRange(value, viewerToday(zones, now))
  return (column) =>
    rangeCondition(
      column,
      op,
      start === null ? null : asText(start),
      end === null ? null : asText(end),
    )
}

/**
 * Ключ сортировки по пользовательскому полю: пустое значение — в начале при возрастании (как
 * самое малое), поэтому курсор «значение, id» однозначен. Число и сумма — float8 (пустое —
 * -Infinity); один вариант — по порядку вариантов; пользователь — по имени; остальное — текст
 * (у интервала дат — начало).
 */
export function customSortKey(table: RecordTable, field: CatalogField): SortKey {
  const value = valueSql(table, field)
  if (isNumeric(field.type) && value.number) {
    const order = sql`coalesce(${value.number}, '-Infinity'::float8)`
    return { order, text: sql<string>`${order}::text`, cast: 'float8' }
  }
  if (field.type === 'single_option') {
    const order = sql`coalesce((
      select o.position::float8 from field_option o
      where o.field_id = ${sql`cast(${field.id} as uuid)`} and o.id::text = ${value.text}
    ), '-Infinity'::float8)`
    return { order, text: sql<string>`${order}::text`, cast: 'float8' }
  }
  if (field.type === 'user') {
    const order = sql`coalesce((select u.name from "user" u where u.id = ${value.text}), '')`
    return { order, text: sql<string>`${order}`, cast: 'text' }
  }
  const text = field.type === 'date_range' ? sql`(${value.json} ->> 'from')` : value.text
  const order = sql`coalesce(${text}, '')`
  return { order, text: sql<string>`${order}`, cast: 'text' }
}

/**
 * Упоминают ли параметры запроса (filter, sort, columns) пользовательское поле: каталог
 * читается только тогда — списки без пользовательских полей обходятся без лишнего запроса.
 */
export function mentionsCustom(...raws: (string | undefined)[]): boolean {
  return raws.some((raw) => raw?.includes(CUSTOM_FIELD_PREFIX))
}

/** Каталог, если параметры его упоминают, иначе пустой. */
export async function catalogFor(
  db: Kysely<Database>,
  permissions: RolePermissions,
  entity: FieldEntity,
  ...raws: (string | undefined)[]
): Promise<CatalogField[]> {
  return mentionsCustom(...raws) ? loadFilterCatalog(db, permissions, entity) : []
}

/**
 * Сортировка `sort=<колонка>:<asc|desc>` по пользовательскому полю вне каталога (скрытое,
 * архивное, неизвестный код): ответ 422 CUSTOM_FIELD_UNKNOWN, а не 400.
 */
export function unknownCustomSort(raw: string, custom: readonly CatalogField[]): string | null {
  const column = raw.split(':')[0] ?? ''
  const ref = parseCustomRef(column)
  return ref && !findCustomField(custom, ref.key) ? column : null
}

/**
 * Ключ сортировки списка: системная колонка из `keys` или пользовательское поле `custom.<id>` из
 * каталога (parseSort с тем же каталогом других не пропускает).
 */
export function listSortKey(
  column: string,
  keys: Readonly<Record<string, SortKey>>,
  table: RecordTable,
  custom: readonly CatalogField[],
): SortKey {
  const ref = parseCustomRef(column)
  if (!ref) {
    const key = keys[column]
    if (!key) throw new Error(`колонка сортировки ${column} не описана`)
    return key
  }
  const field = custom.find((f) => f.id === ref.key && f.via === undefined)
  if (!field) throw new Error(`сортировка по полю ${column} не из каталога`)
  return customSortKey(table, field)
}
