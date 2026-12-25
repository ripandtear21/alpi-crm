import { can, NOTE_PREVIEW_LENGTH, type Page, relativeDayRange, textStart } from '@alpi/shared'
import { type RawBuilder, sql } from 'kysely'
import { type Ctx, ok, refuse } from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealInClosedPipeline } from '../deals/scope.ts'
import {
  afterPosition,
  decodePageCursor,
  encodePageCursor,
  type PagePosition,
  type SortKey,
} from '../filters/page.ts'
import { type TaskListFilter, taskFilterWhere } from '../filters/tasks.ts'
import { recordTitles, titleKey } from '../history/titles.ts'
import { listedOwner } from '../members/active-member.ts'
import { addDays } from '../rates/dates.ts'
import {
  cursorZone,
  dateSql,
  hasOwnZone,
  ownDay,
  pageZones,
  requestZones,
  type TimeZones,
  timestampSql,
  viewerDayStart,
  viewerMidnightSql,
  viewerToday,
} from '../time-zone/zones.ts'
import type { DONE_FILTERS, OWNERS_MODES, TASK_INCLUDES, TASK_PERIODS } from './openapi.ts'
import { taskOwnerAllowed, taskReadPredicate } from './scope.ts'
import {
  type Result,
  selectTasks,
  type TaskContext,
  type TaskRow,
  type TaskView,
  taskView,
  withoutClosedDeals,
} from './store.ts'

// Список задач и список ответственных (тикет crm-tasks/04).
//
// - Список — только задачи в охвате чтения (taskReadPredicate) и не в корзине: условие охвата
//   корзину не трогает, её отсекает запрос сам.
// - Сортировка — по началу: дата и время, задача на день — как 00:00 того же дня, при равном
//   начале — по id. Курсор — начало и id последней строки (filters/page.ts): следующая страница
//   строго после этой пары, поэтому строки с равным началом не теряются и не повторяются.
// - Задача без даты (тикет crm-tasks/16) — в конце, после всех дат: её начало в сортировке и в
//   курсоре — `infinity`, поэтому граница «с датой — без даты» — обычная граница страницы. В
//   периоды `from`–`to` и `period` она не попадает и просрочена не бывает; `period=undated` —
//   только такие задачи.
// - Период `from`–`to` — пересечение: задача на несколько дней попадает в каждый день периода.
// - «Просрочена» — открытая задача, чей конец прошёл; конец — дата конца и время конца (нет — время
//   начала); задача без времени просрочена со следующего дня после даты конца.
// - Быстрые периоды `period` (экран «Задачі», тикет crm-tasks/09) — неделя с понедельника; задача
//   попадает, если её период пересекается с ними, как `from`–`to`.
// - Дни — смотрящего (тикет crm-build/34, time-zone/zones.ts): `from`, `to`, `period`, просрочка и
//   порядок считаются по его поясу; без личного пояса и у ключа API — по поясу проекта, прежними
//   условиями. Дата и время в ответе — часы проекта. Задача на день у всех стоит в свой день.
// - «Сейчас» для просрочки и периодов — часы процесса API, а не now() базы: так их подменяет
//   тест (как метка следующей задачи, deals/next-task.ts).
// - Фильтр `filter=` / `filter_id` (тикет crm-filters/17, filters/tasks.ts) — ещё одно условие
//   через «І»: охват чтения задач выше стоит всегда, фильтр его не расширяет.
// - `done`: без параметра — все задачи, открытые и выполненные, и с `filter_id`, и без него, как
//   в API Pipedrive (решение владельца 2026-12-05, тикет crm-filters/39). Явный `done` — всегда;
//   экран «Задачі» и прочие клиенты передают его сами.
// - Строка списка (тикет crm-pipedrive-look/36) — задача и то, что показывает экран «Задачі»:
//   признак `overdue` (то же условие, что `overdue=true`) и основные телефон и email первого
//   человека задачи (`contactIds[0]`). Телефон и email — только при праве «контакты: смотреть» и
//   в охвате чтения контактов роли (contacts/scope.ts; слитый контакт охват отсекает), человек
//   не в корзине; иначе null. Скрытых групп у телефона и email нет: роль скрывает только группы
//   пользовательских полей (fields/access.ts).
// - Названия связей (тикет crm-build/24) — только с `include=names`: сделка, организация и люди
//   задач страницы — тремя запросами на страницу, а не по карточке на запись. Правила — как у
//   карточек (history/titles.ts): без доступа, в корзине или слита — null.

/** Период как сдвиг в днях от «сегодня» (`today`, `tomorrow`) или от понедельника недели. */
const PERIOD_DAYS: Record<
  Exclude<(typeof TASK_PERIODS)[number], 'undated'>,
  readonly [number, number]
> = {
  today: [0, 0],
  tomorrow: [1, 1],
  this_week: [0, 6],
  next_week: [7, 13],
}

/** Участник в ответе `GET /v1/tasks/owners`. */
export interface TaskOwner {
  id: string
  name: string
  /** Участие отключено; только с `withDisabled`. */
  disabled?: true
}

export interface TaskListQuery {
  limit: number
  cursor?: string
  from?: string
  to?: string
  /** Ответственные через запятую. */
  owner?: string
  /** Типы через запятую. */
  type?: string
  period?: (typeof TASK_PERIODS)[number]
  deal?: string
  contact?: string
  organization?: string
  done?: (typeof DONE_FILTERS)[number]
  overdue?: 'true' | 'false'
  /** Фильтр JSON (FILTER_FIELDS.tasks) — читает readTaskListFilter (filters/tasks.ts). */
  filter?: string
  /** Сохранённый фильтр задач — читает readTaskListFilter. */
  filter_id?: string
  include?: (typeof TASK_INCLUDES)[number]
}

/**
 * Строка списка задач (тикет crm-pipedrive-look/36): задача и то, что показывает экран «Задачі».
 */
export interface TaskListItem extends TaskView {
  /**
   * Основной телефон человека задачи (нет основного — первый по алфавиту). Человек один на оба
   * поля: первый по порядку `contactIds`, которого роль видит и у которого есть телефон или email
   * (тикет crm-pipedrive-look/48). null — у него нет телефона, у роли нет права «контакты:
   * смотреть» или ни один человек задачи не в охвате контактов роли.
   */
  contactPhone: string | null
  /** Основной email того же человека, что у `contactPhone`; null — у него email нет. */
  contactEmail: string | null
  /** Просрочена: открыта и её конец прошёл у того, кто смотрит, — как условие `overdue=true`. */
  overdue: boolean
  /** Названия связей — только с `include=names`. */
  names?: TaskLinkNames
}

/** Названия связей задачи; null — связи нет или запись не видна тому, кто спрашивает. */
export interface TaskLinkNames {
  deal: string | null
  organization: string | null
  /** По порядку `contactIds`. */
  contacts: (string | null)[]
}

/** Страница списка задач; с `filter_id` — ещё число неприменённых условий фильтра. */
export type TaskListPage = Page<TaskListItem> & { unavailableConditions?: number }

const SORT = 'start:asc'

/** Начало задачи — время без пояса, как в курсоре; без даты — `infinity`: после всех дат. */
const START = sql`task.start_date + coalesce(task.start_time, time '00:00')`
const startKey = (start: RawBuilder<unknown>): SortKey => ({
  order: sql`coalesce(${start}, timestamp 'infinity')`,
  // to_char пустого значения — null: бесконечность подставляется отдельно, без форматирования.
  text: sql<string>`coalesce(to_char(${start}, 'YYYY-MM-DD"T"HH24:MI:SS.US'), 'infinity')`,
  cast: 'timestamp',
})
const START_KEY = startKey(START)

/** То же начало, где день — смотрящего: задача на день стоит в его полночь (часами проекта). */
const ownStartKey = (zones: TimeZones): SortKey =>
  startKey(sql`(case when task.start_time is null
    then ${viewerMidnightSql(sql.ref('task.start_date'), zones)}
    else task.start_date + task.start_time end)`)

/** Существующий день YYYY-MM-DD (схема проверяет только вид); года 0000 у PostgreSQL нет. */
export function realDate(value: string): boolean {
  if (value.startsWith('0000')) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

const invalid = (path: string) => refuse(400, 'INVALID_TASK', { path })

/**
 * Просрочена: открыта и её конец прошёл по «сейчас» проекта `now`; конец — дата конца и время
 * конца (нет — время начала), задача без времени просрочена со следующего дня после даты конца.
 * `today` — сегодня того, кто смотрит. Задача без даты не просрочена никогда: ответ — false, а не
 * null, иначе `not` её потерял бы.
 */
const overdueAt = (now: RawBuilder<unknown>, today: RawBuilder<unknown>) =>
  sql<boolean>`(task.done_at is null
    and task.end_date is not null and case
      when coalesce(task.end_time, task.start_time) is null then task.end_date < ${today}
      else task.end_date + coalesce(task.end_time, task.start_time) < ${now}
    end)`

/** Основные телефон и email людей `ids`, которых роль видит; остальных в ответе нет. */
async function contactDetails(
  ctx: TaskContext,
  ids: readonly string[],
): Promise<Map<string, { phone: string | null; email: string | null }>> {
  if (ids.length === 0 || !can(ctx.permissions, 'contacts', 'view')) return new Map()
  // Основной — первым, дальше по алфавиту: та же очередь, что в списке и карточке контакта.
  const first = (table: 'contact_phone' | 'contact_email', column: 'phone' | 'email') =>
    sql<string | null>`(select x.${sql.ref(column)} from ${sql.table(table)} x
      where x.contact_id = contact.id order by x.is_primary desc, x.${sql.ref(column)} limit 1)`
  const rows = await ctx.db
    .selectFrom('contact')
    .select([
      'contact.id',
      first('contact_phone', 'phone').as('phone'),
      first('contact_email', 'email').as('email'),
    ])
    .where('contact.id', 'in', [...ids])
    .where('contact.project_id', '=', ctx.projectId)
    .where('contact.deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, ctx.permissions.scopes.contacts.read, ctx.viewer))
    .execute()
  return new Map(rows.map((row) => [row.id, { phone: row.phone, email: row.email }]))
}

/** Дописывает строкам страницы названия их связей (`include=names`), как их видит автор запроса. */
export async function withLinkNames(c: Ctx, page: TaskListPage): Promise<TaskListPage> {
  const titles = await recordTitles(
    c,
    page.data.flatMap((task) => [
      ...(task.dealId === null ? [] : [{ entityType: 'deal', entityId: task.dealId }]),
      ...(task.organizationId === null
        ? []
        : [{ entityType: 'organization', entityId: task.organizationId }]),
      ...task.contactIds.map((entityId) => ({ entityType: 'contact', entityId })),
    ]),
    { live: true },
  )
  const name = (type: string, id: string | null) =>
    id === null ? null : (titles.get(titleKey(type, id)) ?? null)
  return {
    ...page,
    data: page.data.map((task) => ({
      ...task,
      names: {
        deal: name('deal', task.dealId),
        organization: name('organization', task.organizationId),
        contacts: task.contactIds.map((id) => name('contact', id)),
      },
    })),
  }
}

/**
 * Задачи, чей период пересекает дни смотрящего `from`–`to`. Первое условие — по столбцу даты без
 * функций, с запасом на разницу поясов: по нему база берёт индекс. Второе — точное: задача на день —
 * по дате, задача со временем — по границе его дня в часах проекта.
 */
function ownDays({ from, to }: { from?: string; to?: string }, zones: TimeZones) {
  const conditions: RawBuilder<boolean>[] = []
  if (from !== undefined) {
    const at = viewerDayStart(from, zones)
    const day = at < from ? at.slice(0, 10) : from
    conditions.push(sql<boolean>`(task.end_date >= ${dateSql(day)} and case
      when task.start_time is null then task.end_date >= ${dateSql(from)}
      else task.end_date + coalesce(task.end_time, task.start_time) >= ${timestampSql(at)} end)`)
  }
  if (to !== undefined) {
    // День после последнего, который знает база, не записать: край — он сам.
    const at = viewerDayStart(to < '9999-12-31' ? addDays(to, 1) : to, zones)
    const day = at.slice(0, 10) > to ? at.slice(0, 10) : to
    conditions.push(sql<boolean>`(task.start_date <= ${dateSql(day)} and case
      when task.start_time is null then task.start_date <= ${dateSql(to)}
      else task.start_date + task.start_time < ${timestampSql(at)} end)`)
  }
  return conditions
}

/**
 * Пояса списка для запроса `c`: следующая страница — в поясе первой. null — нужен только пояс
 * проекта: его читает сам запрос списка, как прежде, без отдельного обращения к базе. С личным
 * поясом пояс проекта уже прочитан вместе с участием. Фильтру (`filtered`) пояса нужны всегда.
 */
export async function taskListZones(
  c: Ctx,
  cursor: string | undefined,
  filtered: boolean,
): Promise<Result<TimeZones | null>> {
  if (!filtered && c.get('projectTimeZone') === null && !hasOwnZone(cursor)) return ok(null)
  const zones = await pageZones(c.get('db'), await requestZones(c), cursor)
  return zones ? ok(zones) : invalid('cursor')
}

export async function listTasks(
  ctx: TaskContext,
  query: TaskListQuery,
  /** Пояса от taskListZones; null — пояс проекта. */
  zones: TimeZones | null,
  now: Date = new Date(),
  /** Фильтр `filter=` / `filter_id` (filters/tasks.ts): через «І» с остальными условиями. */
  filter?: TaskListFilter,
): Promise<Result<TaskListPage>> {
  for (const path of ['from', 'to'] as const) {
    const value = query[path]
    if (value !== undefined && !realDate(value)) return invalid(path)
  }
  const own = zones !== null && ownDay(zones) ? zones : null
  const key = own ? ownStartKey(own) : START_KEY
  let cursor: PagePosition | undefined
  if (query.cursor !== undefined) {
    cursor = decodePageCursor(query.cursor, SORT, key.cast)
    if (!cursor) return invalid('cursor')
  }
  // «Сейчас» — по часам процесса (тесты подменяют Date), в часовом поясе проекта.
  const localNow = sql`(cast(${now.toISOString()} as timestamptz) at time zone
    (select p.timezone from project p where p.id = ${ctx.projectId}))`
  const overdue = overdueAt(
    localNow,
    own ? dateSql(viewerToday(own, now)) : sql`(${localNow})::date`,
  )
  // Сначала — только id страницы, потом её строки со всеми столбцами: иначе база переводила бы в
  // текст даты каждой задачи отбора, а не двухсот на странице (тикет crm-build/24).
  let rows = ctx.db
    .selectFrom('task')
    .select('task.id')
    .where('task.project_id', '=', ctx.projectId)
    .where('task.deleted_at', 'is', null)
    .where(taskReadPredicate(ctx))
  if (own) {
    for (const days of ownDays(query, own)) rows = rows.where(days)
  } else {
    if (query.from !== undefined) rows = rows.where('task.end_date', '>=', query.from)
    if (query.to !== undefined) rows = rows.where('task.start_date', '<=', query.to)
  }
  if (query.owner !== undefined) rows = rows.where('task.owner_id', 'in', query.owner.split(','))
  if (query.type !== undefined) {
    rows = rows.where(
      'task.type_id',
      'in',
      query.type.split(',').map((id) => id.toLowerCase()),
    )
  }
  if (query.deal !== undefined) {
    // Сделка закрытой воронки — как несуществующая: задач по ней нет (тикет crm-build/33).
    const closed = dealInClosedPipeline(sql`${query.deal}::uuid`, ctx.viewer.pipelines)
    rows = rows.where('task.deal_id', '=', query.deal).where(sql<boolean>`not ${closed}`)
  }
  if (query.organization !== undefined) {
    rows = rows.where('task.organization_id', '=', query.organization)
  }
  if (query.contact !== undefined) {
    const contact = query.contact
    rows = rows.where((eb) =>
      eb.exists(
        eb
          .selectFrom('task_contact as tc')
          .select('tc.task_id')
          .whereRef('tc.task_id', '=', 'task.id')
          .where('tc.contact_id', '=', contact),
      ),
    )
  }
  // Без `done` — все задачи (решение владельца 2026-12-05); явный `done` — всегда.
  const done = query.done ?? 'all'
  if (done !== 'all') rows = rows.where('task.done_at', done === 'true' ? 'is not' : 'is', null)
  if (query.period === 'undated') {
    rows = rows.where('task.start_date', 'is', null)
  } else if (query.period !== undefined && own) {
    const { start, end } = relativeDayRange({ relative: query.period }, viewerToday(own, now))
    const days = { ...(start ? { from: start } : {}), ...(end ? { to: addDays(end, -1) } : {}) }
    for (const day of ownDays(days, own)) rows = rows.where(day)
  } else if (query.period !== undefined) {
    const [from, to] = PERIOD_DAYS[query.period]
    const today = sql`(${localNow})::date`
    // Неделя — с понедельника: date_trunc('week') в PostgreSQL — понедельник (ISO 8601).
    const start = query.period.endsWith('_week')
      ? sql`cast(date_trunc('week', ${today}) as date)`
      : today
    // День — готовой датой: внутри условия база его заранее не знает, ждёт треть всех задач и
    // выбирает долгий план (тикет crm-build/26). Считает его по-прежнему она, часами проекта.
    const { day } = await ctx.db
      .selectNoFrom(sql<string>`cast(${start} as text)`.as('day'))
      .executeTakeFirstOrThrow()
    const base = dateSql(day)
    rows = rows
      .where(sql<boolean>`task.end_date >= ${base} + ${from}::int`)
      .where(sql<boolean>`task.start_date <= ${base} + ${to}::int`)
  }
  if (query.overdue !== undefined) {
    rows = rows.where(query.overdue === 'true' ? overdue : sql<boolean>`not ${overdue}`)
  }
  // Фильтр не расширяет охват: условие охвата чтения выше стоит всегда.
  if (filter) {
    if (!zones) throw new Error('фильтр задач без пояса: его передаёт taskListZones')
    rows = rows.where(taskFilterWhere(filter, ctx, now, zones))
  }
  if (cursor) rows = rows.where(afterPosition(key, 'asc', 'task.id', cursor))
  const found = (await selectTasks(ctx.db, { noteStart: true })
    .select(key.text.as('sort_key'))
    .select(overdue.as('overdue'))
    .where(
      'task.id',
      'in',
      rows
        .orderBy(key.order)
        .orderBy('task.id')
        .limit(query.limit + 1),
    )
    .orderBy(key.order)
    .orderBy('task.id')
    .execute()) as (TaskRow & { sort_key: string; overdue: boolean })[]
  const page = found.slice(0, query.limit)
  const last = page.at(-1)
  const contacts = await contactDetails(ctx, [...new Set(page.flatMap((row) => row.contact_ids))])
  const data = page.map((row) => {
    // Телефон и email — одного человека (тикет crm-pipedrive-look/48): первого по порядку
    // contactIds, которого роль видит и у которого есть телефон или email.
    const contact = row.contact_ids
      .map((id) => contacts.get(id))
      .find((found) => found !== undefined && (found.phone !== null || found.email !== null))
    const note = textStart(row.note ?? '', NOTE_PREVIEW_LENGTH)
    return {
      ...taskView(row),
      note: row.note === null ? null : note.text,
      noteTruncated: note.truncated,
      contactPhone: contact?.phone ?? null,
      contactEmail: contact?.email ?? null,
      overdue: row.overdue,
    }
  })
  return ok({
    data: await withoutClosedDeals(ctx, data),
    next_cursor:
      found.length > query.limit && last
        ? encodePageCursor(SORT, {
            v: last.sort_key,
            id: last.id,
            ...(zones ? cursorZone(zones) : {}),
          })
        : null,
    ...(filter?.unavailableConditions === undefined
      ? {}
      : { unavailableConditions: filter.unavailableConditions }),
  })
}

/**
 * Ответственные задач: действующие участники проекта по имени. `write` — кого роль может
 * назначить ответственным: всех, охват записи не сужает (taskOwnerAllowed, тикет crm-tasks/14);
 * `filter` — чьи задачи она видит (охват чтения задач). Охват сделок здесь ни при чём
 * (GET /v1/deals/owners — он). `withDisabled` — как у сделок (deals/board.ts, dealOwners).
 */
export async function taskOwners(
  ctx: TaskContext,
  mode: (typeof OWNERS_MODES)[number],
  withDisabled = false,
): Promise<TaskOwner[]> {
  let query = ctx.db
    .selectFrom('project_member as m')
    .innerJoin('user as u', 'u.id', 'm.user_id')
    .select(['u.id', 'u.name', sql<boolean>`m.disabled_at is not null`.as('disabled')])
    .where('m.project_id', '=', ctx.projectId)
    .where(listedOwner(withDisabled && mode === 'filter', ctx.viewer.pipelines))
  if (mode === 'write' && !taskOwnerAllowed(ctx)) return []
  if (mode === 'filter') query = query.where(taskReadPredicate(ctx, sql.ref('m.user_id')))
  const rows = await query.orderBy('u.name').orderBy('u.id').execute()
  return rows.map(({ id, name, disabled }) => ({ id, name, ...(disabled ? { disabled } : {}) }))
}
