import type { Database } from '@alpi/db'
import {
  type ConditionEntity,
  CUSTOM_FIELD_VIAS,
  customFieldOf,
  FILTER_FIELDS,
  type FieldEntity,
  type FilterCondition,
  type FilterEntity,
  type FilterFieldSpec,
  type FilterGroup,
  type FilterNode,
  type FilterOperator,
  groupParts,
  isFilterGroup,
  isRelativeDate,
  isRelativeMoment,
  mentionsField,
  parseAnyCustomRef,
  parseCustomRef,
  parseFilter,
  phoneQuery,
  phoneSearchDigits,
  type RelativeDate,
  relativeDayRange,
  type StageEntryValue,
} from '@alpi/shared'
import { expressionBuilder, type Kysely, type RawBuilder, type SqlBool, sql } from 'kysely'
import {
  contactScopePredicate,
  dealShowsPrimaryContact,
  liveContactInScope,
} from '../contacts/scope.ts'
import { unknownFilterCurrency } from '../currencies/store.ts'
import { nextTaskStateSql } from '../deals/next-task.ts'
import { dealColumns, dealInClosedPipeline, dealInScope } from '../deals/scope.ts'
import { type TaskScopeRole, taskReadPredicate } from '../tasks/scope.ts'
import { ownDay, type TimeZones, viewerToday, zoneSql } from '../time-zone/zones.ts'
import {
  type CatalogField,
  compileCustomCondition,
  compileTextCondition,
  dayStartSql,
  instantSql,
  inTeamSql,
  meOf,
  pointCondition,
  type RecordTable,
  rangeCondition,
  relatedRecordVisible,
  relativeDaySql,
  rottingThresholdSql,
} from './custom.ts'

// «Час неактивності» и отметка застоявшейся сделки (тикет crm-filters/14) — custom.ts.
export { dealRottenSinceSql, rottingThresholdSql } from './custom.ts'

// Построитель условий фильтра (тикет crm-deals/12): дерево формата packages/shared/src/filters
// → условие WHERE. Одна функция на список, канбан, счётчик, выгрузку и массовые действия.
//
// Безопасность: имя поля из запроса в SQL не попадает никогда — поле ищется в белом списке
// FIELD_SQL, и в запрос идёт столбец, записанный здесь в коде. Оператор — тоже из белого
// списка: каждый оператор — своя ветка switch с готовым текстом SQL. Значения — только
// параметрами запроса ($1, $2…), с явным приведением типа. sql.raw здесь не используется.
// Пользовательские поля (`custom.<id>`, тикет crm-fields/07) — по каталогу того, кто смотрит
// (filters/custom.ts): код поля тоже идёт параметром.

/** Как сравнивать значения поля: тип базы, к которому приводится параметр. */
type Cast = 'uuid' | 'text' | 'numeric' | 'timestamptz'

const CAST: Record<Cast, (value: unknown) => RawBuilder<unknown>> = {
  uuid: (value) => sql`cast(${value} as uuid)`,
  text: (value) => sql`cast(${value} as text)`,
  numeric: (value) => sql`cast(${value} as numeric)`,
  timestamptz: (value) => sql`cast(${value} as timestamptz)`,
}

const CAST_ARRAY: Record<Cast, (values: readonly unknown[]) => RawBuilder<unknown>> = {
  uuid: (values) => sql`cast(${values} as uuid[])`,
  text: (values) => sql`cast(${values} as text[])`,
  numeric: (values) => sql`cast(${values} as numeric[])`,
  timestamptz: (values) => sql`cast(${values} as timestamptz[])`,
}

/**
 * Поле фильтра в SQL: столбец (или выражение) и приведение значения; у boolean — условие.
 * `computed` — выражение, которое зависит от того, кто смотрит, от момента запроса (метка
 * следующей задачи сделки, тикет crm-tasks/07) или от пояса. `projectDay` — момент, который
 * показывается днём проекта (выигрыш, проигрыш, добавление товара): «сьогодні» — сегодняшнее число
 * смотрящего, но день — с полуночи проекта (тикет crm-build/34). `via` — поле связанной
 * записи сделки (задачи или строки товара, тикет crm-filters/03): условие проверяется по её
 * строкам (relatedExists); `inTaskScope` — только по задачам в охвате чтения задач того, кто
 * смотрит (taskScopeSql); `inContactScope` — только по регистрациям, чей контакт не в корзине и в
 * охвате чтения контактов того, кто смотрит (registrationContactScopeSql). `lines` — своё условие
 * целиком (товар сделки, вход на этап).
 */
type FieldSql =
  | {
      column: RawBuilder<unknown>
      cast: Cast
      user?: boolean
      projectDay?: true
      via?: Related
      inTaskScope?: true
      inContactScope?: true
    }
  | {
      computed: (viewer: FilterViewer, dayIn: DayIn) => RawBuilder<unknown>
      cast: Cast
      via?: Related
    }
  | { truthy: RawBuilder<SqlBool>; via?: Related }
  | { lines: (condition: FilterCondition, viewer: FilterViewer) => RawBuilder<SqlBool> }

const ref = (column: string) => sql.ref(column)

/**
 * «Есть строка `rows`» (`from … where …`) — условие, которое база проверяет отдельно для каждой
 * строки списка: поиском по индексу или по заранее собранному набору (crm-build/24). Без `is true`
 * она превращает `exists` в соединение таблиц, а сколько строк найдёт «містить …» — не знает и
 * занижает в сотни раз: «мітка І організація» перебирала все пары сделок и организаций и не
 * отвечала за 10 секунд.
 */
const rowExists = (rows: RawBuilder<unknown>) => sql<SqlBool>`(exists (select 1 ${rows}) is true)`

// ---- Задачи и товары сделки (тикет crm-filters/03) -------------------------------------------
//
// Поля `task.*` и `product.*` — условие по строкам связанной записи: верно, если ему отвечает
// хотя бы одна не удалённая задача (строка товара) сделки; каждое условие — свой подзапрос
// `exists`, поэтому два условия могут подойти разным задачам. Задачи считаются все, без охвата
// задач того, кто смотрит (как метка следующей задачи, deals/next-task.ts): условие отвечает
// «да/нет» про сделку, а в ответ списка задача не попадает — ни тема, ни id. Исключение — тема и
// результат задачи (`inTaskScope`): перебором «тема починається з …» по счётчику списка тему чужой
// задачи можно было бы восстановить букву за буквой, поэтому эти условия видят только задачи в
// охвате чтения задач (ADR 0007, дополнение тикета 03). Строки чужого проекта отсекают и
// row-level security, и равенство project_id со сделкой.

/**
 * Связанные записи сделки с условиями по своим полям: задачи и строки товаров (тикет 03),
 * регистрации (тикет crm-filters/16). Контакт и организация — в RECORD_EXISTS.
 */
type Related = 'task' | 'product' | 'registration'

/** Строки связанной записи сделки строки `deal`: `from … where …` (дальше — `and …`). */
const RELATED_ROWS: Record<Related, RawBuilder<unknown>> = {
  // Задачи сделки не в корзине; t — задача.
  task: sql`from task t
    where t.project_id = deal.project_id and t.deal_id = deal.id and t.deleted_at is null`,
  // Строки товаров сделки с их товаром; dp — строка, pr — товар.
  product: sql`from deal_product dp
    join product pr on pr.project_id = dp.project_id and pr.id = dp.product_id
    where dp.project_id = deal.project_id and dp.deal_id = deal.id`,
  // Регистрации сделки — по индексу registration_deal_idx (project_id, deal_id); r — регистрация.
  registration: sql`from registration r
    where r.project_id = deal.project_id and r.deal_id = deal.id`,
}

// ---- Задачи и товары контакта и организации (тикет crm-filters/22) ----------------------------
//
// Те же поля `task.*` и `product.*` (FIELD_SQL ниже, алиасы t, dp, pr), но строки — задачи
// контакта (`task_contact`) или организации (`task.organization_id`) и строки товаров сделок, где
// контакт основной (или сделок организации). В отличие от фильтра сделок, задачи — только в
// охвате чтения задач того, кто смотрит, а строки товаров — только сделок в охвате чтения сделок
// (и с правом смотреть сделки): условие по контакту не должно раскрывать чужую задачу или сделку
// (ADR 0007, дополнение тикета 22). Удалённые задачи и сделки, слитые сделки не считаются.

/**
 * «Есть строка товара» не удалённых и не слитых сделок `link` в охвате сделок того, кто смотрит,
 * для которой верно `own`.
 */
function productExists(
  link: RawBuilder<SqlBool>,
  own: RawBuilder<SqlBool>,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  return rowExists(sql`from deal
    join deal_product dp on dp.project_id = deal.project_id and dp.deal_id = deal.id
    join product pr on pr.project_id = dp.project_id and pr.id = dp.product_id
    where ${link} and deal.deleted_at is null and deal.merged_into_id is null
      and ${dealScopeSql(viewer)} and ${own}`)
}

/** «Есть задача или товар строки списка контактов и организаций, для которых верно `own`». */
const LIST_RELATED_EXISTS: Record<
  'contacts' | 'organizations',
  Partial<Record<Related, (own: RawBuilder<SqlBool>, viewer: FilterViewer) => RawBuilder<SqlBool>>>
> = {
  contacts: {
    task: (own, viewer) =>
      rowExists(sql`from task_contact tc
        join task t on t.project_id = tc.project_id and t.id = tc.task_id
        where tc.project_id = contact.project_id and tc.contact_id = contact.id
          and t.deleted_at is null and ${taskScopeSql(viewer)} and ${own}`),
    product: (own, viewer) =>
      productExists(
        sql<SqlBool>`deal.project_id = contact.project_id and deal.primary_contact_id = contact.id`,
        own,
        viewer,
      ),
  },
  organizations: {
    // Организации подходящих задач собираются один раз: индекса по организации у задач нет, и
    // поиск для каждой организации перебирал бы все задачи проекта (crm-build/24). `distinct` —
    // набор мал, и база хранит его в памяти и там, где её обычные 8 МБ (выгрузка CSV).
    task: (own, viewer) => sql<SqlBool>`((organization.project_id, organization.id) in (
      select distinct t.project_id, t.organization_id from task t
      where t.organization_id is not null and t.deleted_at is null
        and ${taskScopeSql(viewer)} and ${own}) is true)`,
    product: (own, viewer) =>
      productExists(
        sql<SqlBool>`deal.project_id = organization.project_id and deal.organization_id = organization.id`,
        own,
        viewer,
      ),
  },
}

/** «Есть строка связанной записи `via` строки `entity`, для которой верно `condition`». */
function relatedExists(
  entity: ConditionEntity,
  via: Related,
  condition: RawBuilder<SqlBool>,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  if (entity === 'deals') return rowExists(sql`${RELATED_ROWS[via]} and ${condition}`)
  const exists = entity === 'tasks' ? undefined : LIST_RELATED_EXISTS[entity][via]
  // FIELD_SQL описывает поля `via` только у сущностей, где эти строки есть.
  if (!exists) throw new Error(`связанная запись ${via} у фильтра ${entity}`)
  return exists(condition, viewer)
}

/**
 * «Порожньо» у поля связанной записи `via` — ни у одной записи нет значения (и записей нет): у
 * регистраций сделки (тикет 16: «Форма — порожньо» у сделки без регистраций) и у всех записей
 * контакта и организации (тикет 22). У задач и строк товаров сделки — «есть запись с пустым
 * значением» (тикет 03); у её контакта и организации — relatedRecordCondition.
 */
function emptyWithoutRows(entity: ConditionEntity, via: Related): boolean {
  return entity === 'contacts' || entity === 'organizations' || via === 'registration'
}

/**
 * Задача `t` — в охвате чтения задач того, кто смотрит (tasks/scope.ts). Охват не передан —
 * ни одной задачи: тема и результат задачи без охвата не проверяются вовсе.
 */
function taskScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  return viewer.tasks ? taskReadPredicate(viewer.tasks, sql.ref('t.owner_id')) : sql<SqlBool>`false`
}

/** Пояс проекта — параметром: его часами записаны дата и время задачи. */
const projectZone = ({ zones }: FilterViewer) => zoneSql(zones.project)

/**
 * В каком поясе начинается день у поля без времени (тикет crm-build/34): у точной даты — в поясе
 * проекта, у относительной — в поясе смотрящего, как и края «сьогодні». Дата остаётся датой:
 * «сьогодні» — записи с сегодняшним числом смотрящего.
 */
type DayIn = 'project' | 'viewer'

/**
 * Начало задачи `t` для «следующей задачи»: задача на день — конец её дня, как у метки
 * следующей задачи (TASK_START в deals/next-task.ts): «сьогодні» до конца дня, не «прострочена».
 */
const NEXT_TASK_START = sql`(t.start_date + coalesce(t.start_time, time '23:59:59.999999'))`

/**
 * Дата и время задачи `alias` (`start_*` или `end_*`) моментом; без времени — полночь. `t` — задача
 * сделки, `task` — строка списка задач.
 *
 * Для дня смотрящего: у задачи на день полночь — его, а у задачи со временем без времени конца конец
 * — во время начала, как у просрочки: полночь проекта пришлась бы на его вчера.
 */
function taskMoment(part: 'start' | 'end', alias: 't' | 'task' = 't') {
  const date = sql.ref(`${alias}.${part}_date`)
  const time = sql.ref(`${alias}.${part}_time`)
  const start = sql.ref(`${alias}.start_time`)
  return (viewer: FilterViewer, dayIn: DayIn) =>
    dayIn === 'viewer' && ownDay(viewer.zones)
      ? sql`((${date} + coalesce(${time}, ${start}, time '00:00')) at time zone
      case when ${start} is null then ${zoneSql(viewer.zones.viewer)} else ${projectZone(viewer)} end)`
      : sql`((${date} + coalesce(${time}, time '00:00'))
      at time zone ${projectZone(viewer)})`
}

/** День закрытия сделки моментом полуночи в поясе проекта. */
const CLOSE_DAY = sql`(deal.expected_close_date::timestamp at time zone (
        select p.timezone from project p where p.id = deal.project_id
      ))`

/**
 * Начало следующей задачи сделки — невыполненной не в корзине с самым ранним началом — моментом;
 * подзапрос по индексу task_deal_open_idx (migrations/0036_tasks.ts). Нет задач с датой — null.
 */
function nextTaskMoment(viewer: FilterViewer, dayIn: DayIn): RawBuilder<unknown> {
  if (dayIn === 'project' || !ownDay(viewer.zones)) {
    return sql`(select min(${NEXT_TASK_START}) at time zone ${projectZone(viewer)}
          ${RELATED_ROWS.task} and t.done_at is null)`
  }
  // Пояс — к самой ранней задаче каждого вида, а не к каждой задаче.
  return sql`(select least(
      min(${NEXT_TASK_START}) filter (where t.start_time is not null)
        at time zone ${projectZone(viewer)},
      min(${NEXT_TASK_START}) filter (where t.start_time is null)
        at time zone ${zoneSql(viewer.zones.viewer)})
    ${RELATED_ROWS.task} and t.done_at is null)`
}

/** Число задач сделки (не в корзине) с дополнительным условием `and`. */
const taskCount = (and: RawBuilder<unknown>) => sql`(select count(*) ${RELATED_ROWS.task} ${and})`

/**
 * Товар (`product`) — связь со строками товаров сделки (у контакта и организации — их сделок):
 * «є» / «є серед» — есть строка с одним из товаров, «не є» / «немає серед» — ни одной такой
 * строки (и без товаров), «порожньо» — без товаров.
 */
function productCondition(
  entity: ConditionEntity,
  condition: FilterCondition,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  const listed = Array.isArray(condition.value) ? condition.value : [condition.value]
  const anyOf = relatedExists(
    entity,
    'product',
    sql<SqlBool>`dp.product_id = any(${CAST_ARRAY.uuid(listed)})`,
    viewer,
  )
  const anyLine = relatedExists(entity, 'product', sql<SqlBool>`true`, viewer)
  switch (condition.op) {
    case 'eq':
    case 'in':
      return anyOf
    case 'neq':
    case 'not_in':
      return sql<SqlBool>`(not ${anyOf})`
    case 'empty':
      return sql<SqlBool>`(not ${anyLine})`
    case 'not_empty':
      return anyLine
    default:
      throw new Error(`оператор ${condition.op} у товара сделки`)
  }
}

/**
 * Люди задачи (`contact` фильтра задач, тикет crm-filters/17) — связь со строками task_contact, как
 * товар сделки: «є» / «є серед» — среди людей есть один из них, «не є» / «немає серед» — ни
 * одного (и задачи без людей), «порожньо» — без людей. id людей и так в ответе задачи
 * (`contactIds`), поэтому охват контактов здесь не нужен.
 */
function taskContactCondition(condition: FilterCondition): RawBuilder<SqlBool> {
  const listed = Array.isArray(condition.value) ? condition.value : [condition.value]
  const rows = (and: RawBuilder<SqlBool>) =>
    rowExists(sql`from task_contact tc
      where tc.project_id = task.project_id and tc.task_id = task.id and ${and}`)
  const anyOf = rows(sql<SqlBool>`tc.contact_id = any(${CAST_ARRAY.uuid(listed)})`)
  const anyRow = rows(sql<SqlBool>`true`)
  switch (condition.op) {
    case 'eq':
    case 'in':
      return anyOf
    case 'neq':
    case 'not_in':
      return sql<SqlBool>`(not ${anyOf})`
    case 'empty':
      return sql<SqlBool>`(not ${anyRow})`
    case 'not_empty':
      return anyRow
    default:
      throw new Error(`оператор ${condition.op} у людей задачи`)
  }
}

// ---- История этапов сделки (тикет crm-filters/15) ---------------------------------------------
//
// Строки deal_stage_entry (migrations/0043_deal_stage_entry.ts): вход сделки на этап и его
// время. Строки чужого проекта отсекают и row-level security, и равенство project_id со сделкой.

// Текущий этап в истории есть всегда: строку пишет триггер при создании сделки и при смене этапа,
// а сделки до миграции получили её заполнением прошлого.

/** Входы сделки `deal` на этапы `stages` (uuid[]): `from … where …`; e — строка истории. */
const stageEntries = (stages: RawBuilder<unknown>) => sql`from deal_stage_entry e
  where e.project_id = deal.project_id and e.deal_id = deal.id and e.stage_id = any(${stages})`

/** Этап «був»: сделка стояла на одном из этапов `condition.value` (сейчас или раньше). */
function stageWasCondition(condition: FilterCondition): RawBuilder<SqlBool> {
  const listed = Array.isArray(condition.value) ? condition.value : [condition.value]
  return rowExists(stageEntries(CAST_ARRAY.uuid(listed)))
}

/**
 * «Увійшов на етап» (значение StageEntryValue, parseFilter): без времени — входила / не входила на
 * этап; со временем — время последнего входа на этот этап, как поле-дата (`dateCondition`). Не
 * входила — времени нет: «не є» верно, сравнения ложны.
 */
function stageEnteredCondition(
  condition: FilterCondition,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  const { stage, at } = condition.value as StageEntryValue
  const entries = stageEntries(CAST_ARRAY.uuid([stage]))
  if (at === undefined) {
    const entered = rowExists(entries)
    return condition.op === 'neq' ? sql<SqlBool>`(not ${entered})` : entered
  }
  // Последний вход — первая строка индекса deal_stage_entry_idx (… entered_at desc).
  const last = sql`(select max(e.entered_at) ${entries})`
  return dateCondition('deals', last, condition.op, at, viewer)
}

// ---- Метки сделки (тикет crm-pipedrive-look/44) -----------------------------------------------
//
// Строки deal_label_link (migrations/0050_deal_labels.ts): метка на сделке, первичный ключ
// (deal_id, label_id) — повторов нет. Строки чужого проекта отсекают и row-level security, и
// равенство project_id со сделкой. Метка, удалённая после сохранения фильтра, уносит свои строки
// каскадом: условие с её id не падает — у сделок её просто нет («є» / «є всі» с ней не
// совпадают, «немає жодної з» — совпадает). Справочник меток здесь не читается.

/** Метки сделки `deal`: `from … where …` (дальше — `and …`); dl — строка связи. */
const DEAL_LABEL_ROWS = sql`from deal_label_link dl
  where dl.project_id = deal.project_id and dl.deal_id = deal.id`

/**
 * «Мітки» (`labels`): «є» — ровно этот набор, «не є» — другой (и без меток), «є всі» — все
 * указанные (другие не мешают), «немає всіх» — нет хотя бы одной, «є будь-яка з» / «немає
 * жодної з», «порожньо» — без меток. Каждое — подзапрос `exists` по строкам сделки; список id
 * меток — один параметр `uuid[]` (значения в текст SQL не попадают).
 */
function labelsCondition(condition: FilterCondition): RawBuilder<SqlBool> {
  const listed = Array.isArray(condition.value) ? condition.value : []
  const labels = () => CAST_ARRAY.uuid(listed)
  const rows = (and: RawBuilder<SqlBool>) => rowExists(sql`${DEAL_LABEL_ROWS} and ${and}`)
  const anyLabel = rows(sql<SqlBool>`true`)
  const anyOf = () => rows(sql<SqlBool>`dl.label_id = any(${labels()})`)
  // «Є всі»: нет такой метки из списка, которой нет на сделке.
  const allOf = () => sql<SqlBool>`not exists (select 1 from unnest(${labels()}) as wanted(id)
    where not exists (select 1 ${DEAL_LABEL_ROWS} and dl.label_id = wanted.id))`
  // «Ровно этот набор»: все из списка и ни одной другой.
  const same = () =>
    sql<SqlBool>`(${allOf()} and not ${rows(sql<SqlBool>`dl.label_id <> all(${labels()})`)})`
  switch (condition.op) {
    case 'eq':
      return same()
    case 'neq':
      return sql<SqlBool>`(not ${same()})`
    case 'contains':
      return sql<SqlBool>`(${allOf()})`
    case 'not_contains':
      return sql<SqlBool>`(not ${allOf()})`
    case 'in':
      return anyOf()
    case 'not_in':
      return sql<SqlBool>`(not ${anyOf()})`
    case 'empty':
      return sql<SqlBool>`(not ${anyLabel})`
    case 'not_empty':
      return anyLabel
    default:
      // parseFilter пропускает у id_set только операторы выше.
      throw new Error(`оператор ${condition.op} у меток сделки`)
  }
}

// ---- Телефоны и email контакта (тикет crm-filters/43) -----------------------------------------
//
// Условие смотрит все номера (адреса) контакта строки `contact`, а не только основной. Охвата здесь
// нет: в фильтре контактов его ставит сам список, в остальных — relatedRecordCondition.

/** Номера или адреса контакта (строка k) и что в них ищет условие. */
const CONTACT_KEYS = {
  phone: {
    table: sql.table('contact_phone'),
    // Цифры номера хранит база (phone_digits, migrations/0075); от значения остаются тоже только
    // цифры — экранировать для LIKE нечего.
    matches: ({ value }: FilterCondition) => {
      const typed = phoneSearchDigits(String(value))
      const has = (digits: string) => sql<SqlBool>`k.phone_digits like ${CAST.text(`%${digits}%`)}`
      // Полный номер — ещё и в международном виде, как в быстром поиске (phoneQuery): лишний ноль
      // («+380 (067) …») не мешает. Введённые цифры ищутся всегда: «067 … доб. 12» и «8 (067) …»
      // хранятся без кода страны. Когда они — часть полного номера, хватает их одних.
      const phone = phoneQuery(String(value))
      const full = 'full' in phone ? phone.full.replace('+', '') : typed
      return full.includes(typed)
        ? sql<SqlBool>`(${has(typed)})`
        : sql<SqlBool>`(${has(typed)} or ${has(full)})`
    },
  },
  email: {
    table: sql.table('contact_email'),
    matches: ({ op, value }: FilterCondition) =>
      compileTextCondition(ref('k.email'), op, String(value)),
  },
}

/** «Містить», «дорівнює» — у контакта есть такой номер (адрес), «є» / «немає» — есть хоть один. */
function contactKeyCondition(kind: keyof typeof CONTACT_KEYS) {
  const { table, matches } = CONTACT_KEYS[kind]
  return (condition: FilterCondition): RawBuilder<SqlBool> => {
    const any = rowExists(sql`from ${table} k where k.contact_id = contact.id`)
    if (condition.op === 'not_empty') return any
    if (condition.op === 'empty') return sql<SqlBool>`(not ${any})`
    const found = matches(condition)
    if (!found) throw new Error(`оператор ${condition.op} у ${kind} контакта`)
    // Подходящие номера собираются один раз, а не ищутся у каждого контакта (crm-build/24).
    return sql<SqlBool>`(contact.id in (select k.contact_id from ${table} k where ${found}) is true)`
  }
}

/** Поля задачи `task.*` (строка t): у сделок, контактов и организаций — свои строки задач. */
const TASK_LINK_SQL: Record<string, FieldSql> = {
  'task.type': { column: ref('t.type_id'), cast: 'uuid', via: 'task' },
  'task.subject': { column: ref('t.subject'), cast: 'text', via: 'task', inTaskScope: true },
  'task.owner': { column: ref('t.owner_id'), cast: 'text', user: true, via: 'task' },
  'task.startDate': { computed: taskMoment('start'), cast: 'timestamptz', via: 'task' },
  'task.endDate': { computed: taskMoment('end'), cast: 'timestamptz', via: 'task' },
  'task.priority': { column: ref('t.priority'), cast: 'text', via: 'task' },
  'task.done': { truthy: sql<SqlBool>`(t.done_at is not null)`, via: 'task' },
  'task.doneAt': { column: ref('t.done_at'), cast: 'timestamptz', via: 'task' },
  'task.result': { column: ref('t.result'), cast: 'text', via: 'task', inTaskScope: true },
  'task.createdBy': { column: ref('t.created_by'), cast: 'text', user: true, via: 'task' },
  'task.createdAt': { column: ref('t.created_at'), cast: 'timestamptz', via: 'task' },
}

/** Товар `product` и поля строки товара `product.*` (строки dp, pr) фильтра `entity`. */
function productSql(entity: ConditionEntity): Record<string, FieldSql> {
  return {
    product: { lines: (condition, viewer) => productCondition(entity, condition, viewer) },
    'product.name': { column: ref('pr.name'), cast: 'text', via: 'product' },
    'product.quantity': { column: ref('dp.quantity'), cast: 'numeric', via: 'product' },
    'product.price': { column: ref('dp.unit_price'), cast: 'numeric', via: 'product' },
    'product.createdAt': {
      column: ref('dp.created_at'),
      cast: 'timestamptz',
      projectDay: true,
      via: 'product',
    },
  }
}

/** Белый список полей: поле формата → столбец таблицы списка. */
const FIELD_SQL: { [E in ConditionEntity]: Record<string, FieldSql> } = {
  deals: {
    pipeline: { column: ref('deal.pipeline_id'), cast: 'uuid' },
    stage: { column: ref('deal.stage_id'), cast: 'uuid' },
    stageEntered: { lines: stageEnteredCondition },
    status: { column: ref('deal.status'), cast: 'text' },
    owner: { column: ref('deal.owner_id'), cast: 'text', user: true },
    createdBy: { column: ref('deal.created_by'), cast: 'text', user: true },
    amount: { column: ref('deal.amount'), cast: 'numeric' },
    currency: { column: ref('deal.currency'), cast: 'text' },
    title: { column: ref('deal.title'), cast: 'text' },
    organization: { column: ref('deal.organization_id'), cast: 'uuid' },
    contact: { column: ref('deal.primary_contact_id'), cast: 'uuid' },
    createdAt: { column: ref('deal.created_at'), cast: 'timestamptz' },
    updatedAt: { column: ref('deal.updated_at'), cast: 'timestamptz' },
    stageChangedAt: { column: ref('deal.stage_changed_at'), cast: 'timestamptz' },
    wonAt: { column: ref('deal.won_at'), cast: 'timestamptz', projectDay: true },
    lostAt: { column: ref('deal.lost_at'), cast: 'timestamptz', projectDay: true },
    // День без времени — момент полуночи в часовом поясе проекта: «після 10 травня» не включает
    // 10 мая, «є» — сутки от присланной полуночи.
    expectedCloseDate: {
      computed: ({ zones }, dayIn) =>
        dayIn === 'viewer' && ownDay(zones)
          ? sql`(deal.expected_close_date::timestamp at time zone ${zoneSql(zones.viewer)})`
          : CLOSE_DAY,
      cast: 'timestamptz',
    },
    archivedAt: { column: ref('deal.archived_at'), cast: 'timestamptz' },
    // Причина из справочника. Свободная причина (lost_reason_text, тикет crm-pipedrive-look/23) —
    // как «другая»: нулевой uuid, которого нет в справочнике, — не «порожньо» и не равна ни одной.
    lostReason: {
      column: sql`coalesce(deal.lost_reason_id, case when deal.lost_reason_text is not null
        then '00000000-0000-0000-0000-000000000000'::uuid end)`,
      cast: 'uuid',
    },
    archived: { truthy: sql<SqlBool>`(deal.archived_at is not null)` },
    labels: { lines: labelsCondition },
    nextTask: {
      computed: (viewer) => nextTaskStateSql(viewer.now ?? new Date(), viewer.zones),
      cast: 'text',
    },
    nextTaskDate: { computed: nextTaskMoment, cast: 'timestamptz' },
    // Когда выполнена последняя выполненная задача не в корзине; нет таких — null.
    lastTaskDate: {
      column: sql`(select max(t.done_at) ${RELATED_ROWS.task} and t.done_at is not null)`,
      cast: 'timestamptz',
    },
    taskCount: { column: taskCount(sql``), cast: 'numeric' },
    doneTaskCount: { column: taskCount(sql`and t.done_at is not null`), cast: 'numeric' },
    openTaskCount: { column: taskCount(sql`and t.done_at is null`), cast: 'numeric' },
    ...TASK_LINK_SQL,
    ...productSql('deals'),
    // Поля `contact.*` и `organization.*` — строки FIELD_SQL.contacts и FIELD_SQL.organizations
    // в подзапросе по основному контакту и организации сделки (relatedRecordCondition).
    'registration.registeredAt': {
      column: ref('r.registered_at'),
      cast: 'timestamptz',
      via: 'registration',
    },
    'registration.form': { column: ref('r.form'), cast: 'text', via: 'registration' },
    // Адрес страницы — только у регистраций с контактом в охвате и не в корзине (inContactScope):
    // в строке запроса бывают email и телефон, и /v1/registrations отдаёт его только при видимом
    // контакте (registrations/registrations.ts, toView); перебор «URL містить …» по счётчику
    // списка восстановил бы их у чужого или удалённого клиента.
    'registration.pageUrl': {
      column: ref('r.page_url'),
      cast: 'text',
      via: 'registration',
      inContactScope: true,
    },
    'registration.utmSource': { column: ref('r.utm_source'), cast: 'text', via: 'registration' },
    'registration.utmMedium': { column: ref('r.utm_medium'), cast: 'text', via: 'registration' },
    'registration.utmCampaign': {
      column: ref('r.utm_campaign'),
      cast: 'text',
      via: 'registration',
    },
    // Вебинар и две метки (тикет crm-filters/43) — у всех заявок сделки, как остальные метки.
    'registration.webinar': { column: ref('r.webinar'), cast: 'text', via: 'registration' },
    'registration.utmContent': { column: ref('r.utm_content'), cast: 'text', via: 'registration' },
    'registration.utmTerm': { column: ref('r.utm_term'), cast: 'text', via: 'registration' },
  },
  // Поля `organization.*` и `deal.*` контакта, `contact.*` и `deal.*` организации — строки
  // FIELD_SQL их списков в подзапросе (relatedRecordCondition); задачи и товары — строки
  // LIST_RELATED_EXISTS (тикет crm-filters/22). Регистрации сделок `deal.registration.*` (тикет
  // crm-filters/34) — тем же путём: строки `registration.*` фильтра сделок по сделкам в охвате
  // сделок, адрес страницы — ещё и только с контактом регистрации в охвате контактов и не в
  // корзине.
  contacts: {
    name: {
      column: sql`concat_ws(' ', contact.first_name, contact.last_name)`,
      cast: 'text',
    },
    phone: { lines: contactKeyCondition('phone') },
    email: { lines: contactKeyCondition('email') },
    jobTitle: { column: ref('contact.job_title'), cast: 'text' },
    // День текстом ГГГГ-ММ-ДД (тип `day`): часовой пояс его не сдвигает.
    birthday: { column: sql`to_char(contact.birthday, 'YYYY-MM-DD')`, cast: 'text' },
    language: { column: ref('contact.language'), cast: 'text' },
    organization: { column: ref('contact.organization_id'), cast: 'uuid' },
    possibleDuplicate: { truthy: sql<SqlBool>`(contact.possible_duplicate)` },
    // Владелец (тикет crm-pipedrive-look/46): «я» — тот, кто смотрит. Охват по
    // владельцу — не здесь, а в contacts/scope.ts (тикет crm-deals/30).
    owner: { column: ref('contact.owner_id'), cast: 'text', user: true },
    createdBy: { column: ref('contact.created_by'), cast: 'text', user: true },
    createdAt: { column: ref('contact.created_at'), cast: 'timestamptz' },
    updatedAt: { column: ref('contact.updated_at'), cast: 'timestamptz' },
    ...TASK_LINK_SQL,
    ...productSql('contacts'),
  },
  organizations: {
    name: { column: ref('organization.name'), cast: 'text' },
    address: { column: ref('organization.address'), cast: 'text' },
    website: { column: ref('organization.website'), cast: 'text' },
    owner: { column: ref('organization.owner_id'), cast: 'text', user: true },
    createdBy: { column: ref('organization.created_by'), cast: 'text', user: true },
    createdAt: { column: ref('organization.created_at'), cast: 'timestamptz' },
    updatedAt: { column: ref('organization.updated_at'), cast: 'timestamptz' },
    ...TASK_LINK_SQL,
    ...productSql('organizations'),
  },
  // Поля задачи (тикет crm-filters/17): строка списка — таблица `task` под своим именем. Поля
  // `deal.*`, `contact.*`, `organization.*` — строки FIELD_SQL их списков в подзапросе по сделке,
  // людям и организации задачи (relatedRecordCondition).
  tasks: {
    type: { column: ref('task.type_id'), cast: 'uuid' },
    subject: { column: ref('task.subject'), cast: 'text' },
    owner: { column: ref('task.owner_id'), cast: 'text', user: true },
    startDate: { computed: taskMoment('start', 'task'), cast: 'timestamptz' },
    endDate: { computed: taskMoment('end', 'task'), cast: 'timestamptz' },
    priority: { column: ref('task.priority'), cast: 'text' },
    busy: { column: ref('task.busy'), cast: 'text' },
    location: { column: ref('task.location'), cast: 'text' },
    done: { truthy: sql<SqlBool>`(task.done_at is not null)` },
    doneAt: { column: ref('task.done_at'), cast: 'timestamptz' },
    result: { column: ref('task.result'), cast: 'text' },
    createdBy: { column: ref('task.created_by'), cast: 'text', user: true },
    createdAt: { column: ref('task.created_at'), cast: 'timestamptz' },
    // Сделка воронки, закрытой роли, — как задача без сделки: ответ её тоже не называет
    // (tasks/store.ts, withoutClosedDeals; тикет crm-build/33). Прав не передано — ни одной сделки.
    deal: {
      computed: ({ tasks }) =>
        tasks === undefined
          ? sql`null::uuid`
          : sql`(case when ${dealInClosedPipeline(ref('task.deal_id'), tasks.viewer.pipelines)}
              then null else task.deal_id end)`,
      cast: 'uuid',
    },
    organization: { column: ref('task.organization_id'), cast: 'uuid' },
    contact: { lines: taskContactCondition },
  },
}

/** Для кого строится фильтр: значение 'me' у поля-пользователя — это он. */
export interface FilterViewer {
  /**
   * null — ключ API (тикет crm-api/01): «я» у него нет. Фильтр с «я» отклоняет разбор
   * (readFilterParam с `me: false`); дошёл до построителя — ошибка кода, а не пустое значение.
   */
  actorId: string | null
  /**
   * Пользовательские поля, которые он видит (loadFilterCatalog): по ним проверены условия
   * `custom.<id>`. Нет — в фильтре таких условий быть не может.
   */
  custom?: readonly CatalogField[]
  /**
   * Пояса запроса (time-zone/zones.ts): относительные даты — по дню смотрящего, точные даты и «час
   * неактивності» — в поясе проекта. Умолчания нет — их передаёт каждый, кто строит фильтр.
   */
  zones: TimeZones
  /** Момент запроса для полей, зависящих от времени («Наступна задача»); нет — сейчас. */
  now?: Date
  /**
   * Права роли и тот, кто смотрит (Viewer, roles/scope.ts). Из них построитель берёт три охвата
   * чтения:
   * - задач (tasks/scope.ts): тема и результат задачи сделки (`task.subject`, `task.result`)
   *   проверяются только по задачам в этом охвате;
   * - контактов (contacts/scope.ts, `permissions.scopes.contacts.read`): условия `contact.*`
   *   смотрят основной контакт сделки (тикет crm-filters/16) или людей задачи (тикет 17), только
   *   если контакт в этом охвате, и `registration.pageUrl`, `.webinar`, `.utmContent`, `.utmTerm` —
   *   только регистрации с контактом в нём (контакт в корзине не смотрит ни одно из этих условий);
   *   условия `organization.*` — только с правом смотреть организации;
   * - сделок (deals/scope.ts): условия `deal.*` фильтра задач смотрят сделку задачи, только если
   *   она в этом охвате и роль может смотреть сделки (тикет crm-filters/17).
   * Фильтры контактов и организаций (тикет crm-filters/22): `deal.*` и `product` — только сделки
   * в охвате сделок, `task.*` — только задачи в охвате задач, `contact.*` — люди в охвате
   * контактов, `organization.*` — с правом смотреть организации.
   * Нет — эти условия не находят ни одной задачи, контакта, организации и сделки (закрыто по
   * умолчанию); остальные условия по задачам сделки — по всем задачам.
   */
  tasks?: TaskScopeRole
}

/**
 * Условие по системному полю-дате `column` с относительной датой `value`: промежуток дней от
 * сегодняшнего числа смотрящего, полночи дней — в поясе `edges`, или момент (`now`, `rotting`).
 */
function relativeDateCondition(
  entity: ConditionEntity,
  column: RawBuilder<unknown>,
  op: FilterOperator,
  value: RelativeDate,
  viewer: FilterViewer,
  edges: string,
): RawBuilder<SqlBool> {
  const now = viewer.now ?? new Date()
  if (isRelativeMoment(value)) {
    if (value.relative === 'now') return pointCondition(column, op, instantSql(now))
    // parseFilter пропускает «час неактивності» только в фильтр сделок.
    if (entity !== 'deals') throw new Error(`«час неактивності» в фильтре ${entity}`)
    return pointCondition(column, op, rottingThresholdSql(now, viewer.zones.project))
  }
  const { start, end } = relativeDayRange(value, viewerToday(viewer.zones, now))
  const midnight = (day: string | null) => (day === null ? null : dayStartSql(day, edges))
  return rangeCondition(column, op, midnight(start), midnight(end))
}

/**
 * Условие по системному полю-дате `column`: момент ISO или относительная дата. «Є» с моментом —
 * сутки от него (клиент шлёт полночь дня), «не є» — вне их или пусто; сравнения — с моментом.
 */
function dateCondition(
  entity: ConditionEntity,
  column: RawBuilder<unknown>,
  op: FilterOperator,
  value: string | RelativeDate,
  viewer: FilterViewer,
  edges = viewer.zones.viewer,
): RawBuilder<SqlBool> {
  if (isRelativeDate(value)) return relativeDateCondition(entity, column, op, value, viewer, edges)
  const at = CAST.timestamptz(value)
  switch (op) {
    case 'eq':
    case 'neq': {
      const inDay = sql<SqlBool>`(${column} >= ${at} and ${column} < ${at} + interval '1 day')`
      return op === 'eq' ? inDay : sql<SqlBool>`(${column} is null or not ${inDay})`
    }
    case 'lt':
      return sql<SqlBool>`(${column} < ${at})`
    case 'lte':
      return sql<SqlBool>`(${column} <= ${at})`
    case 'gt':
      return sql<SqlBool>`(${column} > ${at})`
    case 'gte':
      return sql<SqlBool>`(${column} >= ${at})`
    default:
      throw new Error(`оператор ${op} у даты`)
  }
}

/** Таблица списка в запросе. */
const RECORD_TABLE: Record<ConditionEntity, RecordTable | 'task'> = {
  deals: 'deal',
  contacts: 'contact',
  organizations: 'organization',
  tasks: 'task',
}

const TRUE = sql<SqlBool>`true`

// ---- Основной контакт и организация сделки (тикет crm-filters/16) ----------------------------
//
// `contact.<поле>` и `organization.<поле>` (и `….custom.<id>`) — поле списка контактов или
// организаций, проверенное подзапросом по основному контакту (организации) сделки: те же
// выражения FIELD_SQL и compileCustomCondition, но строка — контакт сделки, а не строка списка.
// Участники сделки (deal_participant) не считаются. Условие отвечает «да/нет» про сделку, а
// контакт вне охвата чтения контактов того, кто смотрит, не проверяется вовсе — ни одним
// оператором, и «не …», и «порожньо» тоже: иначе перебор «ім'я починається з А, Б, …» по
// счётчику списка восстановил бы имя или телефон «чужого клієнта» (решено без владельца,
// подтвердить; ADR 0007, дополнение тикета 16). У организаций охвата нет.
//
// Фильтр задач (тикет crm-filters/17) — то же для любого контакта задачи (`task_contact`) и
// организации задачи, плюс `deal.<поле>` — поле сделки задачи: те же выражения FIELD_SQL.deals и
// пользовательские поля сделки, но только если сделка в охвате чтения сделок того, кто смотрит, и
// роль может смотреть сделки. Сделка вне охвата не проверяется ни одним оператором — как будто её
// нет: перебор «назва містить …» по счётчику списка не восстановит название чужой сделки (решено
// без владельца, подтвердить).

/** Список, чьи поля у связанной записи `via`. */
const RELATED_LIST: Record<FieldEntity, FilterEntity> = {
  deal: 'deals',
  contact: 'contacts',
  organization: 'organizations',
}

/**
 * «Есть связанная запись `via` строки списка в охвате `scope`, для которой верно `own`». Какие
 * префиксы (`via.`) принимает фильтр сущности — CUSTOM_FIELD_VIAS.
 */
type RecordExists = (
  own: RawBuilder<SqlBool>,
  scope: RawBuilder<SqlBool>,
  viewer: FilterViewer,
) => RawBuilder<SqlBool>

/** Проверка каждой строки списка: `rows` — строки связанной записи (`from … where …`). */
const foundIn =
  (rows: RawBuilder<unknown>): RecordExists =>
  (own, scope) =>
    rowExists(sql`${rows} and ${scope} and ${own}`)

/**
 * Контакт сделки (crm-build/24): подходящие по имени и полям собираются в набор один раз. Проверка
 * контакта у каждой сделки читала в 12–17 раз больше страниц: у крупного менеджера сделок десятки
 * тысяч. Охват — вторым условием, и чаще всего его решает сама сделка (dealShowsPrimaryContact);
 * иначе контакт проверяется отдельно, и тоже набором, если таких сделок много (crm-build/26):
 * у роли «все сделки, только свои контакты» это почти каждая сделка проекта. Проект не
 * сравнивается: контакт сделки — из её проекта (внешний ключ deal_primary_contact_fkey), а без
 * него набор занимает меньше памяти.
 */
const dealContactExists: RecordExists = (own, _scope, viewer) => sql<SqlBool>`(
  (deal.primary_contact_id in (
    select contact.id from contact
    where contact.deleted_at is null and contact.merged_into_id is null and ${own}) is true)
  and ${dealContactInScopeSql(viewer)})`

const RECORD_EXISTS: { [E in ConditionEntity]: Partial<Record<FieldEntity, RecordExists>> } = {
  deals: {
    contact: dealContactExists,
    // Организация — тоже набором; из проекта сделки — по deal_organization_fkey.
    organization: (own, scope) => sql<SqlBool>`(deal.organization_id in (
      select organization.id from organization
      where organization.deleted_at is null and ${scope} and ${own}) is true)`,
  },
  // Контакт (тикет crm-filters/22): его организация не в корзине; сделки, где он основной
  // (участие в сделке не считается), не в корзине и не слитые.
  contacts: {
    organization: foundIn(sql`from organization
      where organization.project_id = contact.project_id
        and organization.id = contact.organization_id and organization.deleted_at is null`),
    deal: foundIn(sql`from deal
      where deal.project_id = contact.project_id and deal.primary_contact_id = contact.id
        and deal.deleted_at is null and deal.merged_into_id is null`),
  },
  // Организация (тикет crm-filters/22): её люди не в корзине (слитые отсекает охват контактов),
  // её сделки не в корзине и не слитые.
  organizations: {
    contact: foundIn(sql`from contact
      where contact.project_id = organization.project_id
        and contact.organization_id = organization.id and contact.deleted_at is null`),
    deal: foundIn(sql`from deal
      where deal.project_id = organization.project_id and deal.organization_id = organization.id
        and deal.deleted_at is null and deal.merged_into_id is null`),
  },
  tasks: {
    // Сделка задачи не в корзине и не слита — под именем своей таблицы.
    deal: foundIn(sql`from deal
      where deal.project_id = task.project_id and deal.id = task.deal_id
        and deal.deleted_at is null and deal.merged_into_id is null`),
    // Люди задачи (task_contact) не в корзине — под именем таблицы контактов. Задачи подходящих
    // людей собираются один раз, а не ищутся для каждой задачи (crm-build/24); `offset 0` не даёт
    // проверять охват раньше отбора людей. С общим `exists` база перебирала все пары «связь
    // задачи — контакт» и не отвечала за 10 секунд.
    contact: (own, scope) => sql<SqlBool>`((task.project_id, task.id) in (
      select tc.project_id, tc.task_id
      from (select * from contact where contact.deleted_at is null and ${own} offset 0) contact
      join task_contact tc on tc.project_id = contact.project_id and tc.contact_id = contact.id
      where ${scope}) is true)`,
    organization: foundIn(sql`from organization
      where organization.project_id = task.project_id and organization.id = task.organization_id
        and organization.deleted_at is null`),
  },
}

/**
 * Условие по контакту сделки соединением таблиц: база сначала сортирует сделки, потом проверяет
 * контакты по одному и останавливается на последней строке страницы. Годится, только когда такое
 * условие в запросе одно и обязательно (firstRowsCondition): два соединения с «містить …», число
 * строк которых база не знает, она может перебрать всеми парами.
 */
const joinedDealContact: RecordExists = (own, scope) =>
  sql<SqlBool>`exists (select 1 from contact
    where contact.project_id = deal.project_id and contact.id = deal.primary_contact_id
      and contact.deleted_at is null and ${scope} and ${own})`

/** Условие по контакту сделки, без которого строки в выдаче нет: в корне или во вложенных «і». */
function firstRowsCondition(node: FilterNode): FilterCondition | undefined {
  if (!isFilterGroup(node)) {
    return relatedRecordOf('deals', node.field) === 'contact' ? node : undefined
  }
  const { op, items } = groupParts(node)
  if (op !== 'and') return undefined
  for (const item of items) {
    const found = firstRowsCondition(item)
    if (found) return found
  }
  return undefined
}

/** Связанная запись поля `via.…` фильтра сущности `entity` (CUSTOM_FIELD_VIAS); иначе null. */
function relatedRecordOf(entity: ConditionEntity, field: string): FieldEntity | null {
  return CUSTOM_FIELD_VIAS[entity].find((via) => field.startsWith(`${via}.`)) ?? null
}

/**
 * Сделка строки `deal` — в охвате чтения сделок того, кто смотрит (deals/scope.ts), и роль может
 * смотреть сделки. Прав не передано (`viewer.tasks`) — ни одной сделки.
 */
function dealScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  const role = viewer.tasks
  if (!role || !relatedRecordVisible(role.permissions, 'deal')) return sql<SqlBool>`false`
  return dealInScope(dealColumns(), role.permissions.scopes.deals.read, role.viewer)
}

/**
 * Контакт строки `contact` — в охвате чтения контактов того, кто смотрит (contacts/scope.ts), и
 * роль может смотреть контакты. Прав не передано (`viewer.tasks`) — ни одного контакта.
 */
function contactScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  const role = viewer.tasks
  if (!role || !relatedRecordVisible(role.permissions, 'contact')) return sql<SqlBool>`false`
  const eb = expressionBuilder<Database, 'contact'>()
  const scope = contactScopePredicate(eb, role.permissions.scopes.contacts.read, role.viewer)
  return sql<SqlBool>`${scope}`
}

/** Роль того, кто смотрит, может смотреть контакты; прав не передано — нет. */
const contactsVisible = ({ tasks: role }: FilterViewer) =>
  role !== undefined && relatedRecordVisible(role.permissions, 'contact')

/**
 * Основной контакт сделки, не в корзине и не слитый, — в охвате чтения контактов: его открывает сама
 * сделка или правила охвата. Без права смотреть контакты — нет.
 */
function dealContactInScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  const role = viewer.tasks
  if (!role || !contactsVisible(viewer)) return sql<SqlBool>`false`
  const { read } = role.permissions.scopes.contacts
  return sql<SqlBool>`(${dealShowsPrimaryContact(read, role.viewer)}
    or ${liveContactInScope(sql.ref('deal.primary_contact_id'), read, role.viewer)})`
}

/**
 * Контакт регистрации `r` — не в корзине, в охвате чтения контактов того, кто смотрит, и роль
 * может смотреть контакты (contactScopeSql): так /v1/registrations решает, отдавать ли адрес
 * страницы (registrations/registrations.ts, visibleContacts). Корзину contactScopeSql не
 * отсекает, поэтому условие — здесь. Регистрация без контакта — вне охвата.
 */
function registrationContactScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  return rowExists(sql`from contact
    where contact.project_id = r.project_id and contact.id = r.contact_id
      and contact.deleted_at is null and ${contactScopeSql(viewer)}`)
}

/**
 * Условие по полю связанной записи `via` строки списка `entity`: основного контакта или
 * организации сделки, сделки, контакта или организации задачи, организации и сделок контакта,
 * людей и сделок организации. У контактов и организаций «порожньо» — ни у одной записи (в охвате)
 * нет значения, и записей нет (emptyWithoutRows). У сделки «порожньо» по полю контакта — и сделка
 * без контакта (тикет crm-deals/20), как у сделки без организации.
 */
function relatedRecordCondition(
  entity: ConditionEntity,
  via: FieldEntity,
  condition: FilterCondition,
  viewer: FilterViewer,
  joined: boolean,
): RawBuilder<SqlBool> {
  const exists = joined ? joinedDealContact : RECORD_EXISTS[entity][via]
  // relatedRecordOf отдаёт только префиксы, которые принимает фильтр сущности.
  if (!exists) throw new Error(`связанная запись ${via} у фильтра ${entity}`)
  const inner = (op: FilterOperator) =>
    compileCondition(
      RELATED_LIST[via],
      { ...condition, op, field: condition.field.slice(via.length + 1) },
      {
        ...viewer,
        // Пользовательские поля этой записи — как поля самого списка.
        custom: (viewer.custom ?? [])
          .filter((field) => field.via === via)
          .map(({ via: _via, ...field }) => field),
      },
    )
  // Контакт и сделка вне охвата не отвечают ни одним оператором, и «порожньо» тоже: у контакта и
  // организации (тикет 22) такая запись — как будто её нет.
  if (via === 'contact' || via === 'deal') {
    const scope = via === 'contact' ? contactScopeSql(viewer) : dealScopeSql(viewer)
    const inScope = (op: FilterOperator) => exists(inner(op), scope, viewer)
    if (condition.op === 'empty' && (entity === 'contacts' || entity === 'organizations')) {
      return sql<SqlBool>`(not ${inScope('not_empty')})`
    }
    // Контакт вне охвата не отвечает и здесь: подходит только сделка, у которой контакта нет.
    if (condition.op === 'empty' && entity === 'deals' && contactsVisible(viewer)) {
      return sql<SqlBool>`(deal.primary_contact_id is null or ${inScope('empty')})`
    }
    return inScope(condition.op)
  }
  // Организация: охвата нет, но без права смотреть организации — ни одной сделки при любом
  // операторе, и «порожньо» тоже: иначе перебор по счётчику восстановил бы адрес или поле
  // организации, которую роль не видит. Прав не передано — так же (закрыто по умолчанию).
  const role = viewer.tasks
  const visible =
    role && relatedRecordVisible(role.permissions, via) ? sql<SqlBool>`true` : sql<SqlBool>`false`
  const own =
    condition.op === 'empty'
      ? sql<SqlBool>`(not ${exists(inner('not_empty'), TRUE, viewer)})`
      : exists(inner(condition.op), TRUE, viewer)
  return sql<SqlBool>`(${visible} and ${own})`
}

function compileCondition(
  entity: ConditionEntity,
  condition: FilterCondition,
  viewer: FilterViewer,
  joined = false,
): RawBuilder<SqlBool> {
  const via = relatedRecordOf(entity, condition.field)
  if (via) return relatedRecordCondition(entity, via, condition, viewer, joined)
  const ref = parseCustomRef(condition.field)
  if (ref) {
    const custom = viewer.custom?.find((f) => f.id === ref.key && f.via === undefined)
    // parseFilter с тем же каталогом пропускает только его поля и приводит ссылку к id.
    if (!custom) throw new Error(`поле фильтра ${condition.field} не из каталога`)
    const table = RECORD_TABLE[entity]
    // Своих пользовательских полей у задачи нет: parseFilter их не пропускает.
    if (table === 'task') throw new Error(`поле фильтра задач ${condition.field}`)
    return compileCustomCondition(table, custom, condition, viewer.actorId, {
      zones: viewer.zones,
      now: viewer.now ?? new Date(),
    })
  }
  const field = FIELD_SQL[entity][condition.field]
  // parseFilter пропускает только поля из FILTER_FIELDS; расхождение каталога и этой таблицы —
  // ошибка кода, а не запроса.
  if (!field) throw new Error(`поле фильтра ${entity}.${condition.field} не описано в SQL`)
  if ('lines' in field) return field.lines(condition, viewer)
  // Условие по строке связанной записи с охватом того, кто смотрит: строка вне охвата не отвечает
  // ни одним оператором — как будто её нет.
  const inScope = (own: RawBuilder<SqlBool>): RawBuilder<SqlBool> => {
    if ('inTaskScope' in field && field.inTaskScope) {
      return sql<SqlBool>`(${taskScopeSql(viewer)} and ${own})`
    }
    if ('inContactScope' in field && field.inContactScope) {
      return sql<SqlBool>`(${registrationContactScopeSql(viewer)} and ${own})`
    }
    return own
  }
  if (field.via && condition.op === 'empty' && emptyWithoutRows(entity, field.via)) {
    const present = fieldCondition(entity, field, { ...condition, op: 'not_empty' }, viewer)
    return sql<SqlBool>`(not ${relatedExists(entity, field.via, inScope(present), viewer)})`
  }
  const own = fieldCondition(entity, field, condition, viewer)
  if (!field.via) return own
  return relatedExists(entity, field.via, inScope(own), viewer)
}

/** Условие по системному полю `field` строки списка (или строки связанной записи `via`). */
function fieldCondition(
  entity: ConditionEntity,
  field: Exclude<FieldSql, { lines: unknown }>,
  condition: FilterCondition,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  if ('truthy' in field) {
    // «є так» / «не є ні»: истина; «є ні» / «не є так»: ложь.
    const yes = (condition.op === 'neq') !== (condition.value === true)
    return yes ? field.truthy : sql<SqlBool>`(not ${field.truthy})`
  }
  const { cast } = field
  // «Час неактивності» — в поясе проекта, как точная дата.
  const dayIn: DayIn =
    isRelativeDate(condition.value) && condition.value.relative !== 'rotting' ? 'viewer' : 'project'
  const column = 'computed' in field ? field.computed(viewer, dayIn) : field.column
  const spec: FilterFieldSpec | undefined = (
    FILTER_FIELDS[entity] as Record<string, FilterFieldSpec>
  )[condition.field]
  if (spec?.type === 'text' && typeof condition.value === 'string') {
    const text = compileTextCondition(column, condition.op, condition.value)
    if (text) return text
  }
  const user = 'user' in field && field.user === true
  const me = (value: unknown) => (user && value === 'me' ? meOf(viewer.actorId) : value)
  const value = me(condition.value)
  const list = Array.isArray(condition.value) ? condition.value.map(me) : []
  const table = RECORD_TABLE[entity]
  // День: относительная дата и «між»; сравнения с днём — ниже, как у текста ГГГГ-ММ-ДД.
  if (spec?.type === 'day') {
    if (isRelativeDate(condition.value)) {
      const clock = { zones: viewer.zones, now: viewer.now ?? new Date() }
      return relativeDaySql(condition.op, condition.value, clock)(column)
    }
    if (condition.op === 'between') {
      const [from, to] = list.map(CAST.text)
      return sql<SqlBool>`(${column} between ${from} and ${to})`
    }
  }
  // Относительная дата и «є» / «не є» — сутки или период; остальные сравнения — ниже.
  if (
    spec?.type === 'date' &&
    (isRelativeDate(condition.value) || condition.op === 'eq' || condition.op === 'neq')
  ) {
    return dateCondition(
      entity,
      column,
      condition.op,
      condition.value as string | RelativeDate,
      viewer,
      'projectDay' in field && field.projectDay ? viewer.zones.project : viewer.zones.viewer,
    )
  }
  switch (condition.op) {
    case 'eq':
      return sql<SqlBool>`(${column} = ${CAST[cast](value)})`
    case 'neq':
      return sql<SqlBool>`(${column} is distinct from ${CAST[cast](value)})`
    case 'in':
      return sql<SqlBool>`(${column} = any(${CAST_ARRAY[cast](list)}))`
    case 'not_in':
      return sql<SqlBool>`(${column} is null or ${column} <> all(${CAST_ARRAY[cast](list)}))`
    case 'lt':
      return sql<SqlBool>`(${column} < ${CAST[cast](value)})`
    case 'lte':
      return sql<SqlBool>`(${column} <= ${CAST[cast](value)})`
    case 'gt':
      return sql<SqlBool>`(${column} > ${CAST[cast](value)})`
    case 'gte':
      return sql<SqlBool>`(${column} >= ${CAST[cast](value)})`
    case 'in_team':
      return inTeamSql(table, column, value)
    case 'first_in_pipeline':
      // Первый по позиции среди не удалённых этапов воронки сделки.
      return sql<SqlBool>`(${column} = (
        select s.id from stage s
        where s.project_id = ${sql.ref(`${table}.project_id`)}
          and s.pipeline_id = ${sql.ref(`${table}.pipeline_id`)}
          and s.deleted_at is null
        order by s.position, s.id
        limit 1
      ))`
    case 'was':
      // Только у этапа сделки (FILTER_FIELDS.deals.stage).
      return stageWasCondition(condition)
    case 'empty':
      return sql<SqlBool>`(${column} is null)`
    case 'not_empty':
      return sql<SqlBool>`(${column} is not null)`
    case 'contains':
    case 'not_contains':
    case 'starts_with':
    case 'not_starts_with':
    case 'between':
    case 'includes':
      // Текстовые операторы и between у дня разобраны выше; includes — только у пользовательских
      // полей.
      throw new Error(`оператор ${condition.op} у системного поля ${entity}.${condition.field}`)
  }
}

function compileNode(
  entity: ConditionEntity,
  node: FilterNode,
  viewer: FilterViewer,
  joined?: FilterCondition,
): RawBuilder<SqlBool> {
  if (!isFilterGroup(node)) return compileCondition(entity, node, viewer, node === joined)
  const { op, items } = groupParts(node)
  // Пустая группа ничего не ограничивает — и в «И», и в «ИЛИ» (так её видит пользователь:
  // группа без условий).
  if (items.length === 0) return TRUE
  const parts = items.map((item) => compileNode(entity, item, viewer, joined))
  return sql<SqlBool>`(${sql.join(parts, op === 'and' ? sql` and ` : sql` or `)})`
}

/**
 * Условие WHERE фильтра `filter` (уже проверенного parseFilter) по таблице списка `entity`
 * (deal, contact, organization, task — в запросе под своими именами).
 */
export function compileFilter(
  entity: ConditionEntity,
  filter: FilterGroup,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  return compileNode(entity, filter, viewer)
}

/**
 * Фильтр сделок: архивные скрыты, пока в фильтре нет условия на архив — `archived` или дату
 * архива `archivedAt` (`hideArchived` — вызывающий ещё не решил вопрос архива сам). `firstRows` —
 * нужна страница, а не вся выдача (счётчик, итог, массовое действие): ответ тот же, план другой
 * (joinedDealContact).
 */
export function compileDealFilter(
  filter: FilterGroup,
  viewer: FilterViewer,
  hideArchived: boolean,
  { firstRows = false }: { firstRows?: boolean } = {},
): RawBuilder<SqlBool> {
  const joined = firstRows ? firstRowsCondition(filter) : undefined
  const compiled = compileNode('deals', filter, viewer, joined)
  if (!hideArchived || mentionsField(filter, 'archived') || mentionsField(filter, 'archivedAt')) {
    return compiled
  }
  return sql<SqlBool>`(${compiled} and deal.archived_at is null)`
}

/**
 * Фильтр, который назвал запрос: разбор (parseFilter) и проверка валют по списку проекта (тикет
 * crm-build/38). Архивная валюта годится: по ней ищут старые сделки. Сохранённый фильтр проверен при
 * сохранении и читается одним parseFilter: удалённую с тех пор валюту он просто не найдёт.
 */
export async function parseNewFilter(
  db: Kysely<Database>,
  entity: ConditionEntity,
  value: unknown,
  custom: readonly CatalogField[],
): Promise<ReturnType<typeof parseFilter>> {
  const parsed = parseFilter(entity, value, custom)
  if (!parsed.ok) return parsed
  const path = await unknownFilterCurrency(db, entity, parsed.filter)
  if (path === null) return parsed
  return { ok: false, error: { path, message: 'такой валюты в проекте нет' } }
}

/** Наибольшая длина параметра `filter` (JSON) в строке запроса. */
const MAX_FILTER_PARAM = 20_000

type FilterParam =
  | { ok: true; filter: FilterGroup | undefined }
  | {
      ok: false
      path: string
      message: string
      /** Пользовательское поле не из каталога: ответ 422 CUSTOM_FIELD_UNKNOWN. */
      unknownCustomField?: string
    }

/**
 * Фильтр из параметра запроса `filter` (JSON); нет параметра — undefined. Условия по
 * пользовательским полям — из каталога `custom` того, кто смотрит. `me` — есть ли у него «я»:
 * у ключа API нет (тикет crm-api/03), и фильтр с «я» у поля-пользователя — ошибка запроса.
 */
export async function readFilterParam(
  db: Kysely<Database>,
  entity: ConditionEntity,
  raw: string | undefined,
  custom: readonly CatalogField[] = [],
  { me = true }: { me?: boolean } = {},
): Promise<FilterParam> {
  if (raw === undefined) return { ok: true, filter: undefined }
  if (raw.length > MAX_FILTER_PARAM) {
    return { ok: false, path: 'filter', message: 'слишком длинный фильтр' }
  }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { ok: false, path: 'filter', message: 'фильтр — не JSON' }
  }
  const parsed = await parseNewFilter(db, entity, value, custom)
  if (!parsed.ok) {
    return {
      ok: false,
      path: parsed.error.path ? `filter${parsed.error.path}` : 'filter',
      message: parsed.error.message,
      ...(parsed.error.unknownCustomField === undefined
        ? {}
        : { unknownCustomField: parsed.error.unknownCustomField }),
    }
  }
  if (!me && usesMe(entity, parsed.filter, custom)) {
    return { ok: false, path: 'filter', message: 'значения «я» у ключа API нет' }
  }
  return { ok: true, filter: parsed.filter }
}

/**
 * Есть ли в фильтре значение «я» у поля-пользователя: системного или пользовательского, своего
 * или связанной записи (`contact.createdBy`, `deal.owner`, `deal.custom.<id>` …).
 */
function usesMe(
  entity: ConditionEntity,
  node: FilterNode,
  custom: readonly CatalogField[],
): boolean {
  if (isFilterGroup(node)) return groupParts(node).items.some((n) => usesMe(entity, n, custom))
  const fields: Record<string, FilterFieldSpec> = FILTER_FIELDS[entity]
  const type = parseAnyCustomRef(node.field)
    ? customFieldOf(custom, node.field)?.type
    : fields[node.field]?.type
  const values: unknown[] = Array.isArray(node.value) ? node.value : [node.value]
  return type === 'user' && values.includes('me')
}
