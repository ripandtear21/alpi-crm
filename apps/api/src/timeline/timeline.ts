import {
  can,
  notePreview,
  type Page,
  type PipelineAccess,
  type TaskResult,
  type TaskTypeIcon,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { Hono } from 'hono'
import { type RawBuilder, sql } from 'kysely'
import { type Ctx, fail, type Outcome, ok, readLimit, refuse } from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealInClosedPipeline } from '../deals/scope.ts'
import { mergedDealIds } from '../deals/store.ts'
import { CUSTOM_HISTORY_PREFIX, visibleHistoryFields } from '../fields/access.ts'
import { filesRoutes } from '../files/files.ts'
import { decodePageCursor, encodePageCursor } from '../filters/page.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { notesRoutes } from '../notes/notes.ts'
import { noteStartOf } from '../notes/start.ts'
import { registrationReadPredicate } from '../registrations/scope.ts'
import { requestViewer, type Viewer } from '../roles/scope.ts'
import type { FileStorage } from '../storage/storage.ts'
import { type TaskScopeRole, taskReadPredicate } from '../tasks/scope.ts'
import {
  ENTITY_COLUMN,
  ENTITY_RESOURCE,
  type EntityErrorCode,
  type EntityRef,
  type EntityType,
  entityFor,
} from './entity.ts'

// Лента записи (тикет crm-deals/07; spec.md MVP, раздел 5.2): `/v1/{deals|contacts|
// organizations}/:id/timeline` — изменения полей (change_log), заметки, файлы, задачи и просмотры
// вебинара одним списком, новые сверху. `?type=change,note,file,task,webinar_view` — только эти виды; `?limit=` — 1…200, по
// умолчанию 50; `?cursor=` — из next_cursor прошлой страницы. Регистрации, платежи и звонки
// добавят их эпики — новой веткой в branch. Экраны ленты — тикеты 13 и 14.
//
// Задачи (тикет crm-tasks/06) — выполненные и удалённые в корзину задачи записи (сделка — deal_id,
// организация — organization_id, контакт — среди людей задачи), только в охвате чтения задач
// роли (tasks/scope.ts). Невыполненные — в блоке «Фокус» экрана, он читает их из /v1/tasks.
//
// Просмотры вебинара (тикет crm-intake/17) — по времени прихода. У контакта — все его; просмотр с
// регистрацией виден тому, кто видит её сделку, как сама регистрация (registrations.ts). У сделки —
// просмотры её регистраций и просмотры основного контакта без регистрации, если он в охвате чтения.
// Остальные поля просмотра (`extra`, телефон и email) — только там, где виден сам контакт. У
// организации просмотров нет.
//
// Лента сделки показывает и изменения сделок, слитых в неё (тикет crm-intake/02; строки change_log
// не переносятся — таблица только добавляется): у таких строк `mergedDealId`, экран помечает их
// «зі злитої угоди». После отката слияния — снова только свои. Ссылки на сделку воронки, закрытой роли
// (копия, допродажа, слияние), в ленте нет (linksOpenDeal, тикет crm-build/33).
//
// Заметки и файлы в корзине (тикет crm-history/02) в ленту не попадают. Длинная заметка (тикет
// crm-deals/24) приходит началом (notePreview) с `truncated: true`; весь текст —
// `GET …/notes/:noteId` с теми же правами.
//
// У изменения, сделанного операцией истории (массовая операция, запрос ключа API, откат), —
// `change.operation`: её вид и, у отката одной операции, откаченная операция с действием её
// массовой операции (тикет crm-history/07): экран помечает «скасування операції X».
//
// Первая страница (без `cursor`) несёт и `counts` — числа заметок, задач и файлов записи для
// чипов «Історії» (тикет crm-pipedrive-look/33, countsOf).
//
// Порядок — (время, id) по убыванию; курсор — эта пара у последней строки страницы, время с
// точностью базы (микросекунды): следующая страница начинается строго после неё, без повторов и
// пропусков, даже если у нескольких строк одно время.

export const TIMELINE_KINDS = ['change', 'note', 'file', 'task', 'webinar_view'] as const
export type TimelineKind = (typeof TIMELINE_KINDS)[number]

export type TimelineErrorCode = EntityErrorCode | 'INVALID_TIMELINE'

/** Строка ленты. Поля вида — в `change`, `note`, `file`, `task` или `webinarView`, по `kind`. */
export interface TimelineItem {
  kind: TimelineKind
  id: string
  occurredAt: string
  /** Кто сделал; null — система, ключ API или источник регистраций. */
  actorId: string | null
  /** Сделал ключ API (тикет crm-api/04): тогда `actorName` — название ключа; у просмотра — источника. */
  actorApiKeyId: string | null
  actorName: string | null
  /**
   * `mergedDealId` — изменение сделки, слитой в эту (тикет crm-intake/02); нет — своё.
   * `operation` — операция истории, которой сделано изменение (тикет crm-history/07); нет —
   * ручная правка, приём регистраций или система.
   */
  change?: {
    field: string
    before: unknown
    after: unknown
    mergedDealId?: string
    operation?: TimelineOperation
  }
  /**
   * `truncated` — в `text` только начало длинной заметки. `editedAt`, `editedByName` — когда и кто
   * последним изменил текст (тикет crm-deals/30); null — не меняли.
   */
  note?: {
    text: string
    truncated: boolean
    updatedAt: string
    editedAt: string | null
    editedByName: string | null
  }
  /** `url` — адрес внешней ссылки; тогда типа и размера нет: содержимое на другом сайте. */
  file?: { name: string; url: string | null; contentType: string | null; size: number | null }
  task?: TimelineTask
  webinarView?: TimelineWebinarView
}

/** Просмотр вебинара (тикет crm-intake/17); время строки — когда он пришёл. */
export interface TimelineWebinarView {
  /** Название, как пришло. */
  webinar: string
  startedAt: string | null
  finishedAt: string | null
  minutes: number | null
  /** Найдена ли регистрация на этот вебинар. */
  registered: boolean
  /** Остальные поля просмотра; null — контакт вне охвата чтения. */
  extra: Record<string, unknown> | null
  /** Как пришли — только те, которых нет у контакта; видны вместе с `extra`. */
  phone: string | null
  dialCode: string | null
  email: string | null
}

/**
 * Задача в истории записи (тикет crm-tasks/06): выполненная или удалённая в корзину — одна строка
 * на задачу. `done` — время строки и автор — когда и кто выполнил (выполнил ключ API — автора
 * нет); `deleted` — когда и кто удалил, выполнение — в `doneAt` и `result`.
 */
export interface TimelineTask {
  state: 'done' | 'deleted'
  subject: string
  type: { name: string; icon: TaskTypeIcon }
  /** null — задача без даты. */
  startDate: string | null
  /** HH:MM; null — задача на день или без даты. */
  startTime: string | null
  doneAt: string | null
  result: TaskResult | null
}

/**
 * Операция истории строки изменения (history_operation): лента помечает изменения отката
 * «скасування операції X» со ссылкой на экран «Історія операцій».
 */
export interface TimelineOperation {
  id: string
  /** Вид операции (history_operation.kind). */
  kind: 'bulk' | 'api_key_request' | 'undo'
  /** У отката одной операции — она и её действие (`deals.archive`…; null — не массовая). */
  undoOf: { id: string; action: string | null } | null
}

/**
 * Числа по видам для чипов «Історії» (тикет crm-pipedrive-look/33): «Нотатки (N)», «Задачі (N)»,
 * «Файли (N)». Считаются по всей записи, а не по странице и не по фильтру `type`: заметки и файлы
 * не в корзине; задачи — выполненные, не в корзине и в охвате чтения задач роли.
 */
export interface TimelineCounts {
  note: number
  task: number
  file: number
}

/**
 * Страница выдачи `/api/v1` (packages/shared, Page). `counts` — только у первой страницы (без
 * `cursor`): экран берёт числа чипов из того же ответа, без отдельного запроса.
 */
export type TimelinePage = Page<TimelineItem> & { counts?: TimelineCounts }

interface TimelineRow {
  kind: TimelineKind
  id: string
  occurred_at: Date
  /** Время строки с микросекундами, UTC: для курсора. */
  cursor_at: string
  actor_id: string | null
  actor_api_key_id: string | null
  actor_name: string | null
  field: string | null
  before: unknown
  after: unknown
  text: string | null
  updated_at: Date | null
  name: string | null
  content_type: string | null
  size: string | null
  merged_deal_id: string | null
  operation_id: string | null
  operation_kind: TimelineOperation['kind'] | null
  undo_of_id: string | null
  undo_of_action: string | null
  note_edited_at: Date | null
  note_editor_name: string | null
  task_subject: string | null
  task_type_name: string | null
  task_type_icon: TaskTypeIcon | null
  task_start_date: string | null
  task_start_time: string | null
  task_done_at: Date | null
  task_result: TaskResult | null
  task_deleted: boolean | null
  view_webinar: string | null
  view_started_at: Date | null
  view_finished_at: Date | null
  view_minutes: number | null
  view_registered: boolean | null
  view_phone: string | null
  view_dial_code: string | null
  view_email: string | null
}

/** Что из просмотров вебинара видно читающему ленту. */
interface ViewsAccess {
  /** Регистрация `r` со сделкой `d` видна — registrationReadPredicate. */
  registration: RawBuilder<unknown>
  /** Лента сделки: её основной контакт, если он в охвате чтения. */
  dealContactId: string | null
}

async function viewsAccess(c: Ctx, entity: EntityRef, viewer: Viewer): Promise<ViewsAccess> {
  const db = c.get('db')
  const { permissions } = c.get('access')
  const registration = registrationReadPredicate({ permissions, viewer })
  if (entity.type !== 'deal' || !can(permissions, 'contacts', 'view')) {
    return { registration, dealContactId: null }
  }
  const contact = await db
    .selectFrom('contact')
    .select('contact.id')
    .where('contact.id', '=', (eb) =>
      eb.selectFrom('deal').select('primary_contact_id').where('deal.id', '=', entity.id),
    )
    .where('contact.deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, permissions.scopes.contacts.read, viewer))
    .executeTakeFirst()
  return { registration, dealContactId: contact?.id ?? null }
}

/** Просмотры `v` в общих столбцах ленты; `extra` — показывать ли остальные поля (в `after`). */
const viewColumns = (extra: RawBuilder<unknown>) => sql`
  'webinar_view'::text as kind, v.id, v.created_at as occurred_at, null::text as actor_id,
  null::uuid as actor_api_key_id, null::text as field, null::jsonb as before,
  case when ${extra} then v.extra end as after, null::text as text, null::timestamptz as updated_at,
  null::text as name, null::text as content_type, null::bigint as size,
  null::uuid as merged_deal_id, null::uuid as operation_id`

function viewsBranch(type: EntityType, id: string, access: ViewsAccess | null) {
  if (type === 'contact' && access) {
    return sql`
      select ${viewColumns(sql`true`)}
      from webinar_view v
      left join registration r on r.id = v.registration_id
      left join deal d on d.id = r.deal_id
      where v.contact_id = ${id} and (v.registration_id is null or ${access.registration})`
  }
  if (type === 'deal' && access) {
    return sql`
      select ${viewColumns(sql`v.contact_id = ${access.dealContactId}::uuid`)}
      from webinar_view v
      join registration r on r.id = v.registration_id
      where r.deal_id = ${id}
      union all
      select ${viewColumns(sql`true`)}
      from webinar_view v
      where v.contact_id = ${access.dealContactId}::uuid and v.registration_id is null`
  }
  return sql`select ${viewColumns(sql`false`)} from webinar_view v where false`
}

/**
 * Сортировка ленты в курсоре: общий формат курсора выдачи `/api/v1` (filters/page.ts) —
 * сортировка, значение и id последней строки, base64url.
 */
const TIMELINE_SORT = 'occurredAt:desc'

function readKinds(raw: string | undefined): TimelineKind[] | undefined {
  if (raw === undefined || raw.trim() === '') return [...TIMELINE_KINDS]
  const kinds = raw.split(',').map((kind) => kind.trim())
  if (!kinds.every((kind) => TIMELINE_KINDS.some((known) => known === kind))) return undefined
  return TIMELINE_KINDS.filter((kind) => kinds.includes(kind))
}

/** Задача `tk` привязана к записи: у контакта — среди людей задачи, иначе — столбцом записи. */
function taskLinked(type: EntityType, id: string) {
  return type === 'contact'
    ? sql`exists (select 1 from task_contact tc where tc.task_id = tk.id and tc.contact_id = ${id})`
    : sql`${sql.ref(`tk.${ENTITY_COLUMN[type]}`)} = ${id}`
}

/**
 * Числа чипов «Історії» (тикет crm-pipedrive-look/33) одним запросом: заметки и файлы записи не в
 * корзине; задачи — выполненные, не в корзине и в охвате чтения задач (taskReadPredicate: без
 * права «задачи: смотреть» — ноль). Удалённые задачи лента показывает, но в число не входят.
 */
async function countsOf(
  c: Ctx,
  type: EntityType,
  id: string,
  taskScope: TaskScopeRole,
): Promise<TimelineCounts> {
  const column = ENTITY_COLUMN[type]
  const { rows } = await sql<{ note: string; task: string; file: string }>`
    select
      (select count(*) from note n
        where ${sql.ref(`n.${column}`)} = ${id} and n.deleted_at is null) as note,
      (select count(*) from task tk
        where ${taskLinked(type, id)}
          and tk.done_at is not null and tk.deleted_at is null
          and ${taskReadPredicate(taskScope, sql.ref('tk.owner_id'))}) as task,
      (select count(*) from file f
        where ${sql.ref(`f.${column}`)} = ${id} and f.deleted_at is null) as file
  `.execute(c.get('db'))
  const row = rows[0]
  return {
    note: Number(row?.note ?? 0),
    task: Number(row?.task ?? 0),
    file: Number(row?.file ?? 0),
  }
}

/** Поля истории сделки, значение которых — id другой сделки: копия, допродажа, слияние. */
const DEAL_LINKS = ['copiedFromDealId', 'upsellOfDealId', 'mergedDealId', 'mergedIntoId']

/**
 * Строка истории `l` не ссылается на сделку воронки, закрытой роли (тикет crm-build/33): такой строки в
 * ленте нет целиком — и пустая ссылка сказала бы, что закрытая сделка есть.
 */
function linksOpenDeal(type: EntityType, pipelines: PipelineAccess) {
  if (type !== 'deal' || pipelines === 'all') return sql`true`
  // CASE: к uuid приводятся значения только этих полей.
  return sql`case when l.field = any(${DEAL_LINKS}::text[])
    then not ${dealInClosedPipeline(sql`coalesce(l.after #>> '{}', l.before #>> '{}')::uuid`, pipelines)}
    else true end`
}

/**
 * Ветка запроса ленты на каждый вид: одинаковые столбцы с именами и типами в каждой ветке (первой
 * может оказаться любая — по фильтру `type`), недостающие — null.
 */
function branch(
  kind: TimelineKind,
  type: EntityType,
  id: string,
  customFields: string[],
  mergedIds: readonly string[],
  taskScope: TaskScopeRole | null,
  views: ViewsAccess | null,
  pipelines: PipelineAccess,
) {
  switch (kind) {
    case 'webinar_view':
      return viewsBranch(type, id, views)
    case 'change':
      // Изменения пользовательских полей — только тех, что роль видит (тикет crm-fields/03).
      return sql`
        select 'change'::text as kind, l.id, l.occurred_at, l.actor_id, l.actor_api_key_id,
          l.field, l.before, l.after,
          null::text as text, null::timestamptz as updated_at, null::text as name,
          null::text as content_type, null::bigint as size,
          case when l.entity_id = ${id}::uuid then null else l.entity_id end as merged_deal_id,
          l.operation_id
        from change_log l
        where l.entity_type = ${type}
          and l.entity_id = any(${[id, ...mergedIds]}::uuid[])
          and (l.field not like ${`${CUSTOM_HISTORY_PREFIX}%`}
            or l.field = any(${customFields}::text[]))
          and ${linksOpenDeal(type, pipelines)}`
    case 'note':
      return sql`
        select 'note'::text as kind, n.id, n.created_at as occurred_at, n.author_id as actor_id,
          n.author_api_key_id as actor_api_key_id, null::text as field, null::jsonb as before, null::jsonb as after,
          ${noteStartOf('n.text')} as text, n.updated_at,
          null::text as name, null::text as content_type, null::bigint as size,
          null::uuid as merged_deal_id, null::uuid as operation_id
        from note n
        where ${sql.ref(`n.${ENTITY_COLUMN[type]}`)} = ${id} and n.deleted_at is null`
    case 'file':
      return sql`
        select 'file'::text as kind, f.id, f.created_at as occurred_at, f.author_id as actor_id,
          f.author_api_key_id as actor_api_key_id, null::text as field, null::jsonb as before, null::jsonb as after, f.external_url as text,
          null::timestamptz as updated_at, f.name, f.content_type, f.size,
          null::uuid as merged_deal_id, null::uuid as operation_id
        from file f
        where ${sql.ref(`f.${ENTITY_COLUMN[type]}`)} = ${id} and f.deleted_at is null`
    case 'task': {
      // Выполненные и удалённые задачи записи в охвате чтения задач (тикет crm-tasks/06): одна
      // строка на задачу — удалённая показывается удалением (время и автор), иначе выполнением.
      // Задачи вне охвата и без права «задачи: смотреть» — taskReadPredicate (tasks/scope.ts).
      const inScope = taskScope ? taskReadPredicate(taskScope, sql.ref('tk.owner_id')) : sql`false`
      return sql`
        select 'task'::text as kind, tk.id, coalesce(tk.deleted_at, tk.done_at) as occurred_at,
          case when tk.deleted_at is null then tk.done_by else tk.deleted_by end as actor_id,
          case when tk.deleted_at is null then null::uuid else tk.deleted_by_api_key_id end
            as actor_api_key_id,
          null::text as field, null::jsonb as before, null::jsonb as after, null::text as text,
          null::timestamptz as updated_at, null::text as name, null::text as content_type,
          null::bigint as size, null::uuid as merged_deal_id, null::uuid as operation_id
        from task tk
        where ${taskLinked(type, id)}
          and (tk.done_at is not null or tk.deleted_at is not null)
          and ${inScope}`
    }
  }
}

function item(row: TimelineRow): TimelineItem {
  const base = {
    kind: row.kind,
    id: row.id,
    occurredAt: new Date(row.occurred_at).toISOString(),
    actorId: row.actor_id,
    actorApiKeyId: row.actor_api_key_id,
    actorName: row.actor_name,
  }
  switch (row.kind) {
    case 'change':
      return {
        ...base,
        change: {
          field: row.field ?? '',
          before: row.before,
          after: row.after,
          ...(row.merged_deal_id === null ? {} : { mergedDealId: row.merged_deal_id }),
          ...(row.operation_id === null || row.operation_kind === null
            ? {}
            : {
                operation: {
                  id: row.operation_id,
                  kind: row.operation_kind,
                  undoOf:
                    row.undo_of_id === null
                      ? null
                      : { id: row.undo_of_id, action: row.undo_of_action },
                },
              }),
        },
      }
    case 'note':
      return {
        ...base,
        note: {
          ...notePreview(row.text ?? ''),
          updatedAt: new Date(row.updated_at ?? 0).toISOString(),
          editedAt: isoOrNull(row.note_edited_at),
          editedByName: row.note_editor_name,
        },
      }
    case 'file':
      return {
        ...base,
        file: {
          name: row.name ?? '',
          url: row.text,
          contentType: row.content_type,
          size: row.size === null ? null : Number(row.size),
        },
      }
    case 'task':
      return {
        ...base,
        task: {
          state: row.task_deleted ? 'deleted' : 'done',
          subject: row.task_subject ?? '',
          type: { name: row.task_type_name ?? '', icon: row.task_type_icon ?? 'task' },
          startDate: row.task_start_date,
          startTime: row.task_start_time,
          doneAt: isoOrNull(row.task_done_at),
          result: row.task_result,
        },
      }
    case 'webinar_view': {
      // null — контакт не виден (viewColumns): тогда не видны и телефон с email.
      const extra = row.after as Record<string, unknown> | null
      const personal = (value: string | null) => (extra === null ? null : value)
      return {
        ...base,
        webinarView: {
          webinar: row.view_webinar ?? '',
          startedAt: isoOrNull(row.view_started_at),
          finishedAt: isoOrNull(row.view_finished_at),
          minutes: row.view_minutes,
          registered: row.view_registered ?? false,
          extra,
          phone: personal(row.view_phone),
          dialCode: personal(row.view_dial_code),
          email: personal(row.view_email),
        },
      }
    }
  }
}

const isoOrNull = (value: Date | null) => (value === null ? null : new Date(value).toISOString())

async function timeline(
  c: Ctx,
  type: EntityType,
): Promise<Outcome<TimelinePage, TimelineErrorCode>> {
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return refuse(400, 'INVALID_TIMELINE', { path: 'limit' })
  const kinds = readKinds(c.req.query('type'))
  if (!kinds) return refuse(400, 'INVALID_TIMELINE', { path: 'type' })
  const rawCursor = c.req.query('cursor')
  const cursor =
    rawCursor === undefined ? undefined : decodePageCursor(rawCursor, TIMELINE_SORT, 'timestamptz')
  if (rawCursor !== undefined && !cursor) return refuse(400, 'INVALID_TIMELINE', { path: 'cursor' })
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'read')
  if (!entity.ok) return entity

  const after = cursor
    ? sql`(t.occurred_at, t.id) < (${cursor.v}::timestamptz, ${cursor.id}::uuid)`
    : sql`true`
  const customFields = kinds.includes('change')
    ? await visibleHistoryFields(
        { db: c.get('db'), permissions: c.get('access').permissions },
        type,
      )
    : []
  const { permissions } = c.get('access')
  // Охват задач нужен задачам ленты и числам первой страницы (они не зависят от `type`).
  const firstPage = cursor === undefined
  const needsTasks = kinds.includes('task') || firstPage
  const viewer =
    needsTasks || kinds.includes('webinar_view')
      ? await requestViewer(c.get('db'), c.get('actor'), permissions.pipelines)
      : null
  const taskScope: TaskScopeRole | null = needsTasks && viewer ? { permissions, viewer } : null
  const mergedIds =
    type === 'deal' && kinds.includes('change')
      ? await mergedDealIds(c.get('db'), entity.value.id, permissions.pipelines)
      : []
  const views =
    kinds.includes('webinar_view') && viewer ? await viewsAccess(c, entity.value, viewer) : null
  const { rows } = await sql<TimelineRow>`
    select t.*, coalesce(u.name, k.name, src.name) as actor_name,
      wv.webinar as view_webinar, wv.started_at as view_started_at,
      wv.finished_at as view_finished_at, wv.minutes as view_minutes,
      wv.registration_id is not null as view_registered, wv.phone as view_phone,
      wv.dial_code as view_dial_code, wv.email as view_email,
      o.kind as operation_kind, o.undo_of_id, uj.action as undo_of_action,
      nt.edited_at as note_edited_at, coalesce(nu.name, nk.name) as note_editor_name,
      tk.subject as task_subject, tt.name as task_type_name, tt.icon as task_type_icon,
      to_char(tk.start_date, 'YYYY-MM-DD') as task_start_date,
      to_char(tk.start_time, 'HH24:MI') as task_start_time, tk.done_at as task_done_at,
      tk.result as task_result, tk.deleted_at is not null as task_deleted,
      to_char(t.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
    from (${sql.join(
      kinds.map((kind) =>
        branch(kind, type, entity.value.id, customFields, mergedIds, taskScope, views, permissions.pipelines),
      ),
      sql` union all `,
    )}) t
    left join "user" u on u.id = t.actor_id
    left join api_key k on k.id = t.actor_api_key_id
    left join history_operation o on o.id = t.operation_id
    left join history_operation uo on uo.id = o.undo_of_id
    left join bulk_job uj on uj.id = uo.bulk_job_id
    left join note nt on t.kind = 'note' and nt.id = t.id
    left join "user" nu on nu.id = nt.edited_by
    left join api_key nk on nk.id = nt.edited_by_api_key_id
    left join task tk on t.kind = 'task' and tk.id = t.id
    left join task_type tt on tt.id = tk.type_id
    left join webinar_view wv on t.kind = 'webinar_view' and wv.id = t.id
    left join intake_source src on src.id = wv.intake_source_id
    where ${after}
    order by t.occurred_at desc, t.id desc
    limit ${limit + 1}
  `.execute(c.get('db'))
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const counts = firstPage && taskScope ? await countsOf(c, type, entity.value.id, taskScope) : null
  return ok({
    data: page.map(item),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(TIMELINE_SORT, { v: last.cursor_at, id: last.id })
        : null,
    ...(counts ? { counts } : {}),
  })
}

/** Маршрут ленты записи вида `type`. */
export function timelineRoutes(type: EntityType) {
  return new Hono<PermissionsEnv>().get(
    '/:id/timeline',
    requirePermission(ENTITY_RESOURCE[type], 'view'),
    async (c) => {
      const outcome = await timeline(c, type)
      return outcome.ok ? c.json<TimelinePage>(outcome.value) : fail(c, outcome)
    },
  )
}

/**
 * Заметки, файлы и лента записи вида `type` — монтируются на путь её раздела рядом с его
 * маршрутами: `.route('/deals', entityRecordsRoutes('deal', storage))`.
 */
export function entityRecordsRoutes(type: EntityType, storage: FileStorage) {
  // OpenAPIHono: заметки, открытые ключу API (notes/openapi.ts), попадают в описание /api/v1.
  return new OpenAPIHono<PermissionsEnv>()
    .route('/', notesRoutes(type))
    .route('/', filesRoutes(type, storage))
    .route('/', timelineRoutes(type))
}
