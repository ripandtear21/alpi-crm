import { type Database, withProject } from '@alpi/db'
import {
  cutText,
  isCalendarDay,
  MAX_TASK_LOCATION_LENGTH,
  MAX_TASK_NOTE_LENGTH,
  MAX_TASK_SUBJECT_LENGTH,
  noteToPlainText,
  type TaskPriority,
} from '@alpi/shared'
import { type Kysely, type Selectable, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { lockActiveMember } from '../members/active-member.ts'
import type { PipedriveSyncClient, Query } from '../pipedrive-filters/client.ts'
import { OUT_OF_TRASH } from '../trash/mark.ts'
import { checkListValue } from '../value-lists/value-lists.ts'
import { type Carried, readCarried, sameContent, writeCarried } from './carried.ts'
import { defaultProjectId, homeProject, type PartyEntity, type PartyHomes } from './contacts.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { replaceUnmappedSection, STANDARD_FIELDS_KEY, writeUnmappedSection } from './fields.ts'
import { newIssues, PENDING_LINK, type PendingIssues, withIssues } from './issues.ts'
import {
  findLinked,
  notNewerThan,
  PIPEDRIVE_SOURCE,
  type PipedriveIssueKey,
  raiseIssue,
  relink,
  resolveIssue,
} from './links.ts'
import {
  isNewer,
  optionalIdSchema,
  parse,
  pdTime,
  pdTimes,
  pipedriveIdSchema,
  sameTime,
  timeSchema,
} from './pd-schema.ts'
import {
  dictionaryUnknown,
  PRIORITY_WORDS,
  priorityEditedAt,
  priorityLeft,
  setLeftPriority,
  settledPriority,
  type TaskPriorities,
} from './task-priority.ts'
import {
  atHome,
  currentProject,
  deletedByUser,
  inTrash,
  latestCopy,
  projectIds,
  trashRow,
} from './trash-links.ts'
import { ensureOwner, type SyncedUser } from './users.ts'

// Задачи из Pipedrive (activities; тикет crm-pipedrive-sync/13; spec.md, «Запись»; модель задачи
// — 0036_tasks, .scratch/crm-tasks/spec.md).
//
// - Проект задачи — по её данным: проект живой копии её сделки; задача без сделки — проект её
//   контакта (основной персоны), без живой копии контакта — организации; копии в нескольких
//   проектах — проект по умолчанию ALPI (решение владельца 2026-12-04: копию задачи в оба проекта
//   не делаем, чтобы её не выполняли дважды); без сделки, контакта и организации — тоже ALPI.
//   Копия в корзине связью не считается. Проект не определить (сделки, или ни контакта, ни
//   организации нет живыми ни в одном проекте) — PENDING_LINK аккаунта (блокирующая), задача не
//   пишется.
// - Ответственный — участник проекта задачи (ensureOwner): участие заводится только здесь, в
//   проекте, который задача получила по своим данным.
// - Тип, сделка — без них задачу не записать: PENDING_LINK (блокирующая). Организации или людей
//   задачи в проекте нет — задача пишется без них, PENDING_LINK не блокирующая; та же версия
//   Pipedrive потом досвязывает.
// - Дата и время Pipedrive (`due_date`, `due_time` — UTC, `duration`) — в часовом поясе проекта
//   (`project.timezone`), как время задач CRM. Без `due_time` — задача на день. Без даты (или с
//   неверной) — задача без даты и времени (решение владельца 2026-12-24, crm-mvp/spec.md, 13.0.5;
//   тикет 35); время без даты CRM не хранит — оно в `pipedrive_unmapped`. День создания, который
//   прежняя загрузка ставила вместо даты, снимает и та же версия (clearInventedDate).
// - Изменение применяется, только если `update_time` новее `updated_at` копии. Время создания и
//   изменения — из Pipedrive (applySourceTimes); выполнение — `marked_as_done_time`.
// - Запись — withSyncProject: триггер deal_touch не сдвигает `updated_at` сделки, событий
//   `task.*` и журнала нет (запись мимо HTTP и сервиса задач).
// - Сделку перенесли в другой проект — у задачи `update_time` не меняется, поэтому та же версия
//   пишет задачу в новый проект и кладёт копию старого в корзину; копия в корзине той же версии
//   возвращается, только когда живая копия есть в другом проекте (перенос обратно), — удалённую
//   в Pipedrive задачу та же версия не вернёт.
// - Живая копия новее версии (задачу правили в CRM или пришла опоздавшая версия) решает сама: она
//   переезжает за своей сделкой целиком — тема, сроки, тип, люди, заметка, итог, — со временем правки
//   (crmVersion; тикет 41). Ответственный — прежний, если он участник нового проекта, иначе — из
//   Pipedrive; кто выполнил — только участник нового проекта, иначе неизвестен. Записи без ссылки
//   Pipedrive (тип, люди, организация из CRM) в другой проект не едут; людей и организацию из Pipedrive,
//   которых там нет, задача ждёт (settleParties). Результата нет в справочнике нового проекта (0088) — поле
//   пустое, код остаётся в `pipedrive_unmapped` (missingResult). Сделка вернулась, а копию в новом проекте
//   не меняли — прежняя выходит из корзины со всеми своими связями (carried.ts).
// - Важность — по справочнику полей задач (task-priority.ts). Непонятый номер ждёт в
//   `pipedrive_unmapped`; вариант стал понятен — важность дописывает любая версия, и старая
//   (fillPriority). Важность, которую меняли в CRM, не меняет и новая версия Pipedrive; у копий в
//   разных проектах — самая поздняя правка (lastEdited).
// - Место (`location`) — адрес текстом. Место и заметку длиннее прежнего предела прежняя загрузка не
//   сохранила: та же версия дописывает их (fillLateFields, тикет crm-pipedrive-sync/36).
// - Удаление в Pipedrive — копии в корзину, их `updated_at` = время удаления: более старая
//   версия их не вернёт. Задачи в Pipedrive не объединяются.
// - Проблемы — в транзакции записи (issues.ts), только id и код.

/** Сущность Pipedrive в проблемах и `pipedrive_unmapped` (`external_link` — `task`). */
const ENTITY = 'activity'

/** Ни ответственного, ни автора у задачи Pipedrive: у задачи CRM ответственный обязателен. */
export const NO_OWNER = 'NO_OWNER'

/** Проблемы задачи в проекте: закрываются, когда задача записана или удалена. */
const TASK_ISSUE_CODES = [PENDING_LINK, NO_OWNER] as const

// Задача Pipedrive v2 (`/api/v2/activities`): только нужные поля (схемы id и времени —
// pd-schema.ts). `type` — ключ типа (`key_string` типа из `/v1/activityTypes`).
const activitySchema = z.object({
  id: pipedriveIdSchema,
  subject: z.string().nullish(),
  type: z.string().nullish(),
  owner_id: optionalIdSchema,
  creator_user_id: optionalIdSchema,
  deal_id: optionalIdSchema,
  lead_id: z.string().nullish(),
  person_id: optionalIdSchema,
  org_id: optionalIdSchema,
  participants: z
    .array(z.object({ person_id: optionalIdSchema, primary: z.boolean().nullish() }))
    .nullish(),
  due_date: z.string().nullish(),
  due_time: z.string().nullish(),
  duration: z.string().nullish(),
  busy: z.boolean().nullish(),
  done: z.boolean().nullish(),
  marked_as_done_time: timeSchema,
  priority: z.union([z.number(), z.string()]).nullish(),
  note: z.string().nullish(),
  // Объект адреса; строкой — в ответах v1. Негодное задачи не останавливает.
  location: z
    .union([z.string(), z.object({ value: z.string().nullish() })])
    .nullish()
    .catch(null),
  is_deleted: z.boolean().nullish(),
  add_time: timeSchema,
  update_time: timeSchema,
})

/**
 * Читает ли загрузка поле задачи Pipedrive `code`. Поля не из схемы (`outcome`, пользовательские) она
 * отбрасывает: ни одного их варианта CRM не знает (пробный прогон считает такие задачи).
 */
export const loadsTaskField = (code: string): boolean => Object.hasOwn(activitySchema.shape, code)

const activityTypeKeySchema = z.object({ id: pipedriveIdSchema, key_string: z.string().nullish() })

/** Задача Pipedrive в виде CRM (без проекта: дата и время считаются при записи). */
export interface PdTask {
  pipedriveId: number
  /** Ключ типа Pipedrive (`type`). */
  typeKey: string | null
  /** Тема; null — пустая (при записи — название типа, как в CRM). */
  subject: string | null
  /** `YYYY-MM-DD`; null — у задачи нет даты. */
  dueDate: string | null
  /** `HH:MM:SS` UTC; null — задача на день. */
  dueTime: string | null
  /** Длительность в минутах; null — нет. */
  durationMinutes: number | null
  busy: 'busy' | 'free'
  /** Время выполнения; null — не выполнена. */
  doneAt: Date | null
  priority: TaskPriority | null
  /** Заметка задачи текстом (у задачи CRM заметка — текст). */
  note: string | null
  /** Место: адрес, комната, ссылка на встречу. */
  location: string | null
  ownerPipedriveId: number | null
  creatorPipedriveId: number | null
  dealPipedriveId: number | null
  /** Люди задачи: основная персона первой, затем участники, без повторов. */
  personPipedriveIds: number[]
  organizationPipedriveId: number | null
  deleted: boolean
  createdAt: Date
  updatedAt: Date
  /** Стандартные поля, которые не легли в CRM: в `pipedrive_unmapped`. */
  unmapped: Record<string, unknown>
}

/** Дата `YYYY-MM-DD`, которая существует; иначе null. */
function calendarDate(value: string): string | null {
  const date = value.trim().slice(0, 10)
  return isCalendarDay(date) ? date : null
}

/** Время `HH:MM` или `HH:MM:SS` в `HH:MM:SS`; иначе null. */
function clockTime(value: string): string | null {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!match) return null
  const [, h = '', m = '', s = '00'] = match
  if (Number(h) > 23 || Number(m) > 59 || Number(s) > 59) return null
  return `${h}:${m}:${s}`
}

/** Длительность `HH:MM` (или `HH:MM:SS`) в минутах; иначе null. */
function minutesOf(value: string): number | null {
  const match = /^(\d{1,3}):(\d{2})(?::\d{2})?$/.exec(value.trim())
  if (!match) return null
  const [, h = '', m = ''] = match
  if (Number(m) > 59) return null
  return Number(h) * 60 + Number(m)
}

/** Строка без пробелов по краям, не длиннее `max`; пустая — null. */
function fit(value: string, max: number): { value: string | null; overflow: boolean } {
  const trimmed = value.trim()
  if (trimmed === '') return { value: null, overflow: false }
  if (trimmed.length <= max) return { value: trimmed, overflow: false }
  return { value: cutText(trimmed, max).trimEnd(), overflow: true }
}

/** Задача Pipedrive v2 в вид CRM; `priorities` — правило важности (не задано — только слова). */
export function toTask(raw: unknown, priorities: TaskPriorities = PRIORITY_WORDS): PdTask {
  const pd = parse(activitySchema, ENTITY, raw)
  const unmapped: Record<string, unknown> = {}
  const { createdAt, updatedAt } = pdTimes(ENTITY, pd.id, pd.add_time, pd.update_time)

  const subject = fit(pd.subject ?? '', MAX_TASK_SUBJECT_LENGTH)
  if (subject.overflow) unmapped.subject = pd.subject

  const dueDate = pd.due_date ? calendarDate(pd.due_date) : null
  if (pd.due_date && dueDate === null) unmapped.due_date = pd.due_date
  const dueTime = pd.due_time ? clockTime(pd.due_time) : null
  const durationMinutes = pd.duration ? minutesOf(pd.duration) : null
  // Времени и длительности без даты в CRM нет.
  if (pd.due_time && (dueDate === null || dueTime === null)) unmapped.due_time = pd.due_time
  if (pd.duration && (dueDate === null || durationMinutes === null)) unmapped.duration = pd.duration

  const variant = priorities.find(pd.priority)
  if (variant?.priority === null) unmapped.priority = pd.priority

  const noteText = fit(pd.note ? noteToPlainText(pd.note) : '', MAX_TASK_NOTE_LENGTH)
  if (noteText.overflow) unmapped.note = pd.note
  const address = typeof pd.location === 'string' ? pd.location : pd.location?.value
  const location = fit(address ?? '', MAX_TASK_LOCATION_LENGTH)
  if (location.overflow) unmapped.location = address
  // Лиды — тикет 17: связь с лидом сохраняется, чтобы её не потерять.
  if (pd.lead_id) unmapped.lead_id = pd.lead_id

  const persons: number[] = []
  for (const id of [pd.person_id, ...(pd.participants ?? []).map((p) => p.person_id)]) {
    if (id !== null && !persons.includes(id)) persons.push(id)
  }

  return {
    pipedriveId: pd.id,
    typeKey: pd.type?.trim() || null,
    subject: subject.value,
    dueDate,
    dueTime,
    durationMinutes,
    busy: pd.busy === false ? 'free' : 'busy',
    doneAt: pd.done === true ? (pdTime(pd.marked_as_done_time) ?? updatedAt) : null,
    priority: variant?.priority ?? null,
    note: noteText.value,
    location: location.value,
    ownerPipedriveId: pd.owner_id,
    creatorPipedriveId: pd.creator_user_id,
    dealPipedriveId: pd.deal_id,
    personPipedriveIds: persons,
    organizationPipedriveId: pd.org_id,
    deleted: pd.is_deleted === true,
    createdAt,
    updatedAt,
    unmapped,
  }
}

/**
 * Ключи типов задач Pipedrive (`key_string` из `/v1/activityTypes`) → id типа: задача называет
 * тип ключом, а ссылка типа (тикет 07, dictionaries.ts) — по id.
 */
export function taskTypeIds(activityTypes: Iterable<unknown>): Map<string, number> {
  const ids = new Map<string, number>()
  for (const raw of activityTypes) {
    const type = parse(activityTypeKeySchema, 'activityType', raw)
    const key = type.key_string?.trim()
    if (key) ids.set(key, type.id)
  }
  return ids
}

export const TASKS_PATH = '/api/v2/activities'

/** Задачи Pipedrive: `/api/v2/activities` по курсору; `query` — отбор (опрос, тикет 16). */
export async function fetchTasks(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  query?: Query,
): Promise<unknown[]> {
  const items: unknown[] = []
  for await (const page of client.getAllCursor(TASKS_PATH, query)) items.push(...page)
  return items
}

/** Дата и время момента `instant` в часовом поясе `timeZone`. */
function zoned(instant: Date, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant)
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '00'
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    time: `${part('hour')}:${part('minute')}:${part('second')}`,
  }
}

/** Сроки задачи CRM в часовом поясе проекта; задача без даты — все пустые. */
interface Schedule {
  start_date: string | null
  start_time: string | null
  end_date: string | null
  end_time: string | null
}
const NO_SCHEDULE: Schedule = { start_date: null, start_time: null, end_date: null, end_time: null }

/**
 * Сроки задачи Pipedrive в поясе проекта `timeZone`. С `due_time` — начало (дата и время UTC) и
 * конец через длительность; без длительности — без конца, как задача CRM без `endTime`. Без
 * `due_time` — задача на день `due_date`. Без даты — без сроков.
 */
export function scheduleOf(
  pd: Pick<PdTask, 'dueDate' | 'dueTime' | 'durationMinutes'>,
  timeZone: string,
): Schedule {
  if (pd.dueDate === null) return NO_SCHEDULE
  if (pd.dueTime === null) {
    return { start_date: pd.dueDate, start_time: null, end_date: pd.dueDate, end_time: null }
  }
  const start = new Date(`${pd.dueDate}T${pd.dueTime}Z`)
  const from = zoned(start, timeZone)
  if (!pd.durationMinutes) {
    return { start_date: from.date, start_time: from.time, end_date: from.date, end_time: null }
  }
  const to = zoned(new Date(start.getTime() + pd.durationMinutes * 60_000), timeZone)
  return { start_date: from.date, start_time: from.time, end_date: to.date, end_time: to.time }
}

/** Пользователи и типы задач, которые нужны записи задач. */
export interface TaskSyncContext {
  db: Kysely<Database>
  /** Пользователи Pipedrive после `upsertUser` (users.ts): id Pipedrive → учётная запись. */
  users: ReadonlyMap<number, SyncedUser>
  /** Ключ типа задачи Pipedrive → id типа (`taskTypeIds`). */
  taskTypes: ReadonlyMap<string, number>
  /** Правило важности по справочнику полей задач (taskPriorities); не задано — только слова. */
  priorities?: TaskPriorities
  /** Сделки воронок, которые не переносят (LoadContext.skippedDeals): их задачи — тоже. */
  skippedDeals?: ReadonlySet<number>
  /** Проекты синхронизации (зеркала): корзина и перенос копий — только в них; не задано — все. */
  projects?: ReadonlySet<string>
  /** Проекты контакта и организации по их сделкам (PartyHomes); не задано — по живым копиям. */
  homes?: PartyHomes | undefined
}

/**
 * Что стало с задачей в проекте: `created`, `updated`; `unchanged` — версия не новее; `trashed`
 * — в корзине (удалена в Pipedrive или перенесена в другой проект со своей сделкой); `skipped` —
 * удалена в Pipedrive, копии нет, или воронку её сделки не переносят; `blocked` — проблема, задача не тронута.
 */
export type TaskOutcome = 'created' | 'updated' | 'unchanged' | 'trashed' | 'skipped' | 'blocked'

export interface TaskWrite {
  /** Проект; null — проект не определён (PENDING_LINK аккаунта). */
  projectId: string | null
  /** id задачи CRM; null — задачи нет. */
  id: string | null
  outcome: TaskOutcome
}

/** Итог записи в проекте задачи; `current` — там живая копия этой версии или новее. */
type TargetWrite = Omit<TaskWrite, 'projectId'> & { current: boolean }

const taskKey = (
  projectId: string | null,
  pipedriveId: number | string,
  code: string,
): PipedriveIssueKey => ({ entity: ENTITY, pipedriveId, projectId, code })

/** Задача проекта транзакции по ссылке (запись могла уйти из базы очисткой корзины). */
async function taskRow(trx: Transaction<Database>, pipedriveId: number) {
  const id = await findLinked(trx, 'task', pipedriveId)
  if (id === null) return null
  const row = await trx
    .selectFrom('task')
    .select([
      'id',
      'updated_at',
      'deleted_at',
      'deleted_by',
      'deleted_by_api_key_id',
      'organization_id',
      'start_date',
      'note',
      'location',
      'priority',
      sql<boolean>`exists (
        select 1 from deal d where d.id = task.deal_id and d.deleted_at is null
      )`.as('deal_live'),
      priorityEditedAt(sql.ref('task.id')).as('priority_edited_at'),
      priorityLeft(sql.ref('task.id'), sql`${String(pipedriveId)}`).as('priority_left'),
    ])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()
  return row ?? null
}

type TaskRow = NonNullable<Awaited<ReturnType<typeof taskRow>>>

/** Связанная запись задачи: сделка, контакт, организация. */
type LinkedEntity = 'deal' | 'contact' | 'organization'

/**
 * Живая копия записи Pipedrive в проекте транзакции и её `updated_at`; нет — null. Копия в
 * корзине — тоже null: связь с ней не считается связью (PENDING_LINK).
 */
async function liveCopy(trx: Transaction<Database>, entity: LinkedEntity, pipedriveId: number) {
  const id = await findLinked(trx, entity, pipedriveId)
  if (id === null) return null
  const row =
    entity === 'deal'
      ? await trx
          .selectFrom('deal')
          .select(['id', 'updated_at'])
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
      : entity === 'contact'
        ? await trx
            .selectFrom('contact')
            .select(['id', 'updated_at'])
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
        : await trx
            .selectFrom('organization')
            .select(['id', 'updated_at'])
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
  return row ?? null
}

/** Проекты с живой копией записи Pipedrive (по транзакции на проект) и время копии. */
async function projectsWithLiveCopy(
  db: Kysely<Database>,
  entity: LinkedEntity,
  pipedriveId: number,
) {
  const found: { projectId: string; updatedAt: Date | string }[] = []
  for (const projectId of await projectIds(db)) {
    const copy = await withProject(db, projectId, (trx) => liveCopy(trx, entity, pipedriveId))
    if (copy) found.push({ projectId, updatedAt: copy.updated_at })
  }
  return found
}

/**
 * Проект задачи по её данным; null — не определить (сделки, или ни контакта, ни организации
 * задачи нет живыми ни в одном проекте). Живых копий сделки несколько (перенос сделки не
 * доделан) — проект более новой. Без сделки — проект живой копии основной персоны, её нет
 * (персону удалили в Pipedrive или она ещё не пришла) — организации; `current` — проект, где задача
 * записана: без сделок, которые его подтвердят, она остаётся там (homeProject).
 */
async function targetProject(
  { db, homes }: TaskSyncContext,
  pd: PdTask,
  current: string | null,
): Promise<string | null> {
  if (pd.dealPipedriveId !== null) {
    const copies = await projectsWithLiveCopy(db, 'deal', pd.dealPipedriveId)
    let best: (typeof copies)[number] | undefined
    for (const copy of copies) {
      if (!best || isNewer(new Date(copy.updatedAt), best.updatedAt)) best = copy
    }
    return best?.projectId ?? null
  }
  const parties: [PartyEntity, number][] = []
  const person = pd.personPipedriveIds[0]
  if (person !== undefined) parties.push(['contact', person])
  if (pd.organizationPipedriveId !== null) {
    parties.push(['organization', pd.organizationPipedriveId])
  }
  if (parties.length === 0) return defaultProjectId(db)
  for (const party of parties) {
    const copies = (await projectsWithLiveCopy(db, ...party)).map((c) => c.projectId)
    if (copies.length > 0) return homeProject(db, copies, homes, party, current)
  }
  return null
}

/** Есть ли открытая проблема `code` задачи в проекте транзакции (null — любая из своих). */
async function hasOpenIssue(
  trx: Transaction<Database>,
  pipedriveId: number,
  code: string | null,
): Promise<boolean> {
  const row = await trx
    .selectFrom('pipedrive_issue')
    .select('id')
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', 'in', code === null ? [...TASK_ISSUE_CODES] : [code])
    .where('resolved_at', 'is', null)
    .executeTakeFirst()
  return row !== undefined
}

/** Закрывает открытые проблемы задачи в проекте транзакции — не новее версии `version` (null — все). */
async function resolveTaskIssues(
  trx: Transaction<Database>,
  pipedriveId: number,
  version: Date | null,
) {
  await trx
    .updateTable('pipedrive_issue')
    .set({ resolved_at: sql`now()` })
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', 'in', [...TASK_ISSUE_CODES])
    .where('resolved_at', 'is', null)
    .where(notNewerThan(version))
    .execute()
}

/** Раздел STANDARD_FIELDS_KEY `pipedrive_unmapped` задачи в проекте транзакции. */
async function unmappedSection(
  trx: Transaction<Database>,
  pipedriveId: number,
): Promise<Record<string, unknown>> {
  const row = await trx
    .selectFrom('pipedrive_unmapped')
    .select(sql<Record<string, unknown> | null>`data -> ${STANDARD_FIELDS_KEY}::text`.as('section'))
    .where('entity_type', '=', 'task')
    .where('entity_id', '=', String(pipedriveId))
    .executeTakeFirst()
  return row?.section ?? {}
}

/** Состояние копии CRM, которое едет с задачей; связи — номерами Pipedrive в самой версии. */
interface CarriedTask {
  /** Проект копии. */
  projectId: string
  /** Копии с тем же содержимым: эта и те, от которых она приехала нетронутой (carried.ts). */
  copies: string[]
  /** Номер типа задачи Pipedrive; null — тип завели в CRM. */
  typePipedriveId: string | null
  ownerId: string
  priority: string | null
  values: Schedule &
    Pick<
      Selectable<Database['task']>,
      'subject' | 'busy' | 'note' | 'location' | 'done_at' | 'done_by' | 'result'
    >
}

/**
 * Живая копия `row` проекта транзакции (`projectId`) как версия задачи: её состояние, время и записи, к
 * которым она привязана. null — ехать не за чем: сделку задачи завели в CRM, задачу от сделки отвязал
 * человек или у неё нет ни одной записи из Pipedrive.
 */
async function crmVersion(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdTask,
  row: TaskRow,
): Promise<{ pd: PdTask; carried: CarriedTask } | null> {
  const date = (column: 'start_date' | 'end_date') =>
    sql<string | null>`to_char(${sql.ref(column)}, 'YYYY-MM-DD')`.as(column)
  const task = await trx
    .selectFrom('task')
    .select([
      'type_id',
      'subject',
      date('start_date'),
      'start_time',
      date('end_date'),
      'end_time',
      'busy',
      'note',
      'location',
      'owner_id',
      'deal_id',
      'done_at',
      'done_by',
      'result',
    ])
    .where('id', '=', row.id)
    .executeTakeFirstOrThrow()
  const { type_id, owner_id, deal_id, ...values } = task
  const deals = await pipedriveIds(trx, 'deal', deal_id === null ? [] : [deal_id])
  const deal = deals.get(deal_id ?? '') ?? null
  if (deal === null && (deal_id !== null || pd.dealPipedriveId !== null)) return null

  const contacts = await trx
    .selectFrom('task_contact')
    .select('contact_id')
    .where('task_id', '=', row.id)
    .execute()
  const contactIds = contacts.map((contact) => contact.contact_id)
  const waiting = await readCarried(trx, 'task', pd.pipedriveId)
  const linked = (await pipedriveIds(trx, 'contact', contactIds)).values()
  const persons = [...new Set([...linked, ...(waiting?.persons ?? [])])]
  // Организацию, которую поставили в CRM, ожидаемая не заменяет.
  const organization =
    row.organization_id === null
      ? (waiting?.organization ?? null)
      : ((await pipedriveIds(trx, 'organization', [row.organization_id])).get(
          row.organization_id,
        ) ?? null)
  // Основная персона — первой: по ней выбирается проект задачи без сделки.
  const main = pd.personPipedriveIds[0]
  persons.sort((a, b) => Number(b === main) - Number(a === main))
  if (deal === null && persons.length === 0 && organization === null) return null
  // Результат, которого в этом проекте нет, едет дальше, пока выполнение то же и результат здесь не
  // правили: пустой после правки оставил человек.
  const lost = waiting?.result
  if (
    lost &&
    !values.result &&
    values.done_at &&
    sameTime(new Date(values.done_at), lost.doneAt) &&
    !(await resultEdited(trx, row.id, waiting.version))
  ) {
    values.result = lost.code
  }

  const type = await trx
    .selectFrom('external_link')
    .select('external_id')
    .where('entity_type', '=', 'task_type')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', '=', type_id)
    .executeTakeFirst()
  return {
    pd: {
      ...pd,
      dealPipedriveId: deal,
      personPipedriveIds: persons,
      organizationPipedriveId: organization,
      updatedAt: new Date(row.updated_at),
      unmapped: await unmappedSection(trx, pd.pipedriveId),
    },
    carried: {
      projectId,
      copies: sameContent(row, waiting),
      typePipedriveId: type?.external_id ?? null,
      ownerId: owner_id,
      priority: row.priority,
      // shortcut: дата и время едут как есть, when у проектов зеркала разойдутся часовые пояса
      // (project.timezone) — пересчитать.
      values,
    },
  }
}

/** Правили ли результат задачи `taskId` в CRM после `since`; в журнале — микросекунды, в `since` — нет. */
async function resultEdited(
  trx: Transaction<Database>,
  taskId: string,
  since: string,
): Promise<boolean> {
  const { rows } = await sql<{ edited: boolean }>`
    select exists (
      select 1 from change_log
      where entity_type = 'task' and entity_id = ${taskId}::uuid and field = 'result'
        and source is null and date_trunc('milliseconds', occurred_at) > ${since}::timestamptz
    ) as edited
  `.execute(trx)
  return rows[0]?.edited ?? false
}

/** Организация и люди задачи в проекте транзакции; `missing` — кого из них нет, `pending` — есть ли такие. */
async function partiesOf(trx: Transaction<Database>, pd: PdTask) {
  const missing: Pick<Carried, 'persons' | 'organization'> = {}
  let organizationId: string | null = null
  if (pd.organizationPipedriveId !== null) {
    organizationId = (await liveCopy(trx, 'organization', pd.organizationPipedriveId))?.id ?? null
    if (organizationId === null) missing.organization = pd.organizationPipedriveId
  }
  const contactIds: string[] = []
  for (const person of pd.personPipedriveIds) {
    const contact = await liveCopy(trx, 'contact', person)
    if (contact === null) missing.persons = [...(missing.persons ?? []), person]
    else if (!contactIds.includes(contact.id)) contactIds.push(contact.id)
  }
  return { organizationId, contactIds, missing, pending: Object.keys(missing).length > 0 }
}

/** Люди задачи — заменяются целиком (строки task_contact). */
async function replaceContacts(
  trx: Transaction<Database>,
  projectId: string,
  taskId: string,
  contactIds: readonly string[],
) {
  await trx.deleteFrom('task_contact').where('task_id', '=', taskId).execute()
  await addContacts(trx, projectId, taskId, contactIds)
}

/** Добавляет людей к задаче; кто в ней уже есть, остаётся. */
async function addContacts(
  trx: Transaction<Database>,
  projectId: string,
  taskId: string,
  contactIds: readonly string[],
) {
  if (contactIds.length === 0) return
  await trx
    .insertInto('task_contact')
    .values(
      contactIds.map((contactId) => ({
        project_id: projectId,
        task_id: taskId,
        contact_id: contactId,
      })),
    )
    .onConflict((oc) => oc.doNothing())
    .execute()
}

/**
 * Та же версия, но организации или людей в проекте раньше не было (PENDING_LINK): досвязать.
 * Только живой задаче и только той же версией: в более старой версии связи могли быть другими.
 */
async function fillPendingLinks(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdTask,
  row: TaskRow,
  issues: PendingIssues,
) {
  const parties = await partiesOf(trx, pd)
  if (parties.organizationId !== null && row.organization_id !== parties.organizationId) {
    await trx
      .updateTable('task')
      .set({ organization_id: parties.organizationId })
      .where('id', '=', row.id)
      .execute()
  }
  await replaceContacts(trx, projectId, row.id, parties.contactIds)
  if (!parties.pending) issues.resolve.push(taskKey(projectId, pd.pipedriveId, PENDING_LINK))
}

/**
 * Люди и организация из Pipedrive задачи `taskId`, приехавшей из другого проекта (`pd` — crmVersion): кто
 * уже есть в этом проекте — добавляется к её связям, остальных она ждёт (PENDING_LINK, раздел CARRIED_KEY).
 * Организация `organizationId`, если стоит, остаётся. `carried` — раздел без ожидаемых.
 */
async function settleParties(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdTask,
  taskId: string,
  organizationId: string | null,
  carried: Carried,
  issues: PendingIssues,
): Promise<void> {
  const wanted = organizationId === null ? pd : { ...pd, organizationPipedriveId: null }
  const parties = await partiesOf(trx, wanted)
  if (parties.organizationId !== null) {
    await trx
      .updateTable('task')
      .set({ organization_id: parties.organizationId })
      .where('id', '=', taskId)
      .execute()
  }
  await addContacts(trx, projectId, taskId, parties.contactIds)
  const { persons: _persons, organization: _organization, ...rest } = carried
  await writeCarried(trx, 'task', pd.pipedriveId, { ...rest, ...parties.missing })
  const key = taskKey(projectId, pd.pipedriveId, PENDING_LINK)
  if (parties.pending) issues.raise.push({ ...key, blocking: false })
  else issues.resolve.push(key)
}

/**
 * Результат задачи, которого нет в справочнике проекта транзакции (`projectId`), — в раздел CARRIED_KEY:
 * записать его в задачу база не даст. Есть, и архивный, или не указан — пусто.
 */
async function missingResult(
  trx: Transaction<Database>,
  projectId: string,
  { result, done_at }: Pick<Selectable<Database['task']>, 'result' | 'done_at'>,
): Promise<Pick<Carried, 'result'>> {
  if (result === null || done_at === null) return {}
  if ((await checkListValue(trx, projectId, 'taskResults', result)) !== 'unknown') return {}
  return { result: { code: result, doneAt: new Date(done_at).toISOString() } }
}

/** Важность живой задачи по номеру, который ждал справочника; undefined — менять нечего. */
function leftPriority({ priorities = PRIORITY_WORDS }: TaskSyncContext, row: TaskRow | null) {
  if (row === null || row.deleted_at !== null) return undefined
  return settledPriority(priorities, row.priority_left, row.priority)
}

/**
 * Дописывает важность живой задаче, чей номер раньше не поняли. Номер — от последней записанной
 * версии, поэтому версия, с которой пришла запись, не важна, и `updated_at` не меняется.
 */
async function fillPriority(
  trx: Transaction<Database>,
  ctx: TaskSyncContext,
  pipedriveId: number,
  row: TaskRow | null,
): Promise<void> {
  const priority = leftPriority(ctx, row)
  if (row !== null && priority !== undefined)
    await setLeftPriority(trx, row.id, pipedriveId, priority)
}

/**
 * День создания, который прежняя загрузка поставила задаче без даты, — снять. Только живой задаче и
 * той же версией: правка в CRM сдвигает `updated_at`, и дату, которую поставил человек, она не тронет.
 * Номер важности остаётся ждать, только если уже ждал: у понятого важность стоит.
 */
async function clearInventedDate(trx: Transaction<Database>, pd: PdTask, row: TaskRow) {
  if (pd.dueDate !== null || row.start_date === null) return
  await trx.updateTable('task').set(NO_SCHEDULE).where('id', '=', row.id).execute()
  const { priority, ...rest } = pd.unmapped
  const left = row.priority_left === null ? rest : pd.unmapped
  await writeUnmappedSection(trx, 'task', String(pd.pipedriveId), STANDARD_FIELDS_KEY, left)
}

/**
 * Место и длинная заметка, которых прежняя загрузка задаче не записала (место отбрасывала, заметку
 * обрезала). Только живой задаче и той же версией: правка в CRM сдвигает `updated_at`.
 */
async function fillLateFields(trx: Transaction<Database>, pd: PdTask, row: TaskRow) {
  if (row.note === pd.note && row.location === pd.location) return
  await trx
    .updateTable('task')
    .set({ note: pd.note, location: pd.location })
    .where('id', '=', row.id)
    .execute()
  const pdId = String(pd.pipedriveId)
  await replaceUnmappedSection(trx, 'task', pdId, STANDARD_FIELDS_KEY, pd.unmapped)
}

/** Копия задачи, важность которой меняли в CRM последней; не меняли ни у одной — undefined. */
function lastEdited(copies: readonly (TaskRow | null)[]): TaskRow | undefined {
  const at = (row: TaskRow) => row.priority_edited_at?.getTime() ?? 0
  return copies
    .flatMap((row) => (row?.priority_edited_at ? [row] : []))
    .sort((a, b) => at(b) - at(a))[0]
}

/**
 * Задача `pd` в проекте `projectId`, который она получила по своим данным (транзакция
 * `withSyncProject`). Проверки — до первой записи: заблокированная задача ничего не меняет (и
 * участие ответственного не заводится). Блокирующие проблемы закрывает только состоявшаяся
 * запись. `elsewhere` — копии задачи в других проектах, и в корзине. Живая среди них — копия здесь в
 * корзине той же версии возвращается (перенос обратно). Важность, которую меняли в CRM, переносится с
 * задачей. `carried` — `pd` не из Pipedrive, а копия другого проекта (crmVersion).
 */
async function writeTask(
  trx: Transaction<Database>,
  ctx: TaskSyncContext,
  projectId: string,
  pd: PdTask,
  elsewhere: readonly (TaskRow | null)[],
  issues: PendingIssues,
  carried: CarriedTask | null,
): Promise<TargetWrite> {
  const row = await taskRow(trx, pd.pipedriveId)
  const liveElsewhere = elsewhere.some((copy) => copy !== null && copy.deleted_at === null)
  if (row && !isNewer(pd.updatedAt, row.updated_at)) {
    const same = sameTime(pd.updatedAt, row.updated_at)
    const live = row.deleted_at === null
    if (!(same && !live && liveElsewhere)) {
      // Более старую версию обычно отсекает upsertTask до транзакции; `same` здесь — от гонки
      // двух записей (копию между чтением и блокировкой переписала более новая версия; долг
      // тикетов 15/16): устаревшая версия связи не досвязывает.
      // Копия CRM (`carried`) уже такая, какой её оставил человек: к ней добавляются только люди и
      // организация, которых она ждёт.
      const fill = live && same && carried === null
      if (live && same && (await hasOpenIssue(trx, pd.pipedriveId, PENDING_LINK))) {
        const waiting = carried && (await readCarried(trx, 'task', pd.pipedriveId))
        if (waiting) {
          await settleParties(trx, projectId, pd, row.id, row.organization_id, waiting, issues)
        } else if (fill) await fillPendingLinks(trx, projectId, pd, row, issues)
      }
      if (fill) {
        await clearInventedDate(trx, pd, row)
        await fillLateFields(trx, pd, row)
      }
      await fillPriority(trx, ctx, pd.pipedriveId, row)
      return { id: row.id, outcome: 'unchanged', current: live }
    }
  }

  const key = (code: string) => taskKey(projectId, pd.pipedriveId, code)
  const blocked = { id: row?.id ?? null, outcome: 'blocked', current: false } as const
  let pendingBlocking = false
  let dealId: string | null = null
  if (pd.dealPipedriveId !== null) {
    dealId = (await liveCopy(trx, 'deal', pd.dealPipedriveId))?.id ?? null
    if (dealId === null) pendingBlocking = true
  }

  if (row && !pendingBlocking && carried?.copies.includes(row.id)) {
    // Копию другого проекта с тех пор не меняли: прежняя возвращается целой, со своим типом,
    // ответственным, людьми и организацией, — и с теми, кого другая успела дождаться.
    const lost = await missingResult(trx, projectId, carried.values)
    const result = lost.result ? null : carried.values.result
    const back = { deal_id: dealId, result, ...OUT_OF_TRASH }
    await trx.updateTable('task').set(back).where('id', '=', row.id).execute()
    const mark = { version: pd.updatedAt.toISOString(), copies: carried.copies, ...lost }
    await settleParties(trx, projectId, pd, row.id, row.organization_id, mark, issues)
    issues.resolve.push(key(NO_OWNER))
    return { id: row.id, outcome: 'updated', current: true }
  }

  const typePipedriveId =
    carried?.typePipedriveId ?? (pd.typeKey === null ? undefined : ctx.taskTypes.get(pd.typeKey))
  const typeId =
    typePipedriveId === undefined ? null : await findLinked(trx, 'task_type', typePipedriveId)
  const type =
    typeId === null
      ? undefined
      : await trx
          .selectFrom('task_type')
          .select(['id', 'name'])
          .where('id', '=', typeId)
          .executeTakeFirst()
  if (!type) pendingBlocking = true

  const parties = await partiesOf(trx, pd)
  if (pendingBlocking || parties.pending) {
    issues.raise.push({ ...key(PENDING_LINK), blocking: pendingBlocking })
  }

  const ownerPipedriveId = pd.ownerPipedriveId ?? pd.creatorPipedriveId
  const kept =
    carried !== null && (await lockActiveMember(trx, carried.ownerId)) ? carried.ownerId : null
  if (ownerPipedriveId === null && kept === null) {
    issues.raise.push({ ...key(NO_OWNER), blocking: true })
    return blocked
  }
  if (pendingBlocking || !type) return blocked
  const owner =
    kept === null
      ? await ensureOwner(trx, projectId, ownerPipedriveId, ctx.users, issues)
      : { ownerId: kept, blocked: false }
  if (owner.blocked || owner.ownerId === null) return blocked

  const project = await trx
    .selectFrom('project')
    .select('timezone')
    .where('id', '=', projectId)
    .executeTakeFirstOrThrow()
  const copies = [row, ...elsewhere]
  const edited = lastEdited(copies)
  // Номер важности новой версии непонятен, потому что справочник неизвестен, — стоит прежняя.
  const { priority: unread, ...unmapped } = pd.unmapped
  const standing =
    unread !== undefined && dictionaryUnknown(ctx.priorities ?? PRIORITY_WORDS)
      ? (copies.find((copy) => copy?.deleted_at === null) ?? row)
      : undefined
  const values = {
    type_id: type.id,
    subject: pd.subject ?? type.name,
    ...scheduleOf(pd, project.timezone),
    priority: (edited ?? carried ?? standing ?? pd).priority,
    busy: pd.busy,
    note: pd.note,
    location: pd.location,
    owner_id: owner.ownerId,
    deal_id: dealId,
    organization_id: parties.organizationId,
    done_at: pd.doneAt,
    // Кто отметил выполненной, Pipedrive не отдаёт. «Результат» в API v2 есть (`outcome`), но загрузка
    // его не читает: сколько таких задач, считает пробный прогон (probe.ts).
    done_by: null,
    result: null,
    ...carried?.values,
  }
  // Выполнил не участник этого проекта — кто именно, здесь не видно.
  const doneBy = values.done_by
  if (doneBy !== null && !(await lockActiveMember(trx, doneBy, { allowDisabled: true }))) {
    values.done_by = null
  }
  const lost = await missingResult(trx, projectId, values)
  if (lost.result) values.result = null

  let id: string
  if (row) {
    id = row.id
    await trx
      .updateTable('task')
      .set({ ...values, ...OUT_OF_TRASH })
      .where('id', '=', id)
      .execute()
  } else {
    const creator =
      pd.creatorPipedriveId === null ? undefined : ctx.users.get(pd.creatorPipedriveId)?.userId
    const inserted = await trx
      .insertInto('task')
      .values({ project_id: projectId, ...values, created_by: creator ?? owner.ownerId })
      .returning('id')
      .executeTakeFirstOrThrow()
    id = inserted.id
    // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины задачу — переводится.
    await relink(trx, 'task', id, pd.pipedriveId)
  }
  await replaceContacts(trx, projectId, id, parties.contactIds)
  // Важность из правки другой копии журнал этой не помнит: номер её не должен заменить.
  const left = edited && edited !== row ? unmapped : pd.unmapped
  await writeUnmappedSection(trx, 'task', String(pd.pipedriveId), STANDARD_FIELDS_KEY, left)
  const mark = carried && {
    version: pd.updatedAt.toISOString(),
    copies: carried.copies,
    ...parties.missing,
    ...lost,
  }
  // У новой задачи из Pipedrive раздела нет — снимать нечего.
  if (mark || row) await writeCarried(trx, 'task', pd.pipedriveId, mark)
  await applySourceTimes(trx, 'task', id, { created_at: pd.createdAt, updated_at: pd.updatedAt })

  if (!parties.pending) issues.resolve.push(key(PENDING_LINK))
  issues.resolve.push(key(NO_OWNER))
  return { id, outcome: row ? 'updated' : 'created', current: true }
}

/**
 * Задача уходит из проекта `projectId` — своя транзакция: удалена в Pipedrive или перенесена в
 * другой проект со своей сделкой. Копия новее версии `updatedAt` — не трогается. Иначе — в
 * корзину, её `updated_at` = `updatedAt` (более старая живая версия её не вернёт), и проблемы
 * задачи там закрываются (и когда копии нет) — кроме поднятых версией новее `updatedAt`.
 */
async function retireIn(
  db: Kysely<Database>,
  projectId: string,
  pipedriveId: number,
  updatedAt: Date | null,
): Promise<Omit<TaskWrite, 'projectId'>> {
  return withSyncProject(db, projectId, async (trx) => {
    const row = await taskRow(trx, pipedriveId)
    const newer = row !== null && updatedAt !== null && isNewer(row.updated_at, updatedAt)
    let outcome: TaskOutcome = row ? 'unchanged' : 'skipped'
    if (row && !newer) {
      if (await trashRow(trx, 'task', row.id)) outcome = 'trashed'
      if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
        await applySourceTimes(trx, 'task', row.id, { updated_at: updatedAt })
      }
    }
    if (!newer) await resolveTaskIssues(trx, pipedriveId, updatedAt)
    return { id: row?.id ?? null, outcome }
  })
}

/**
 * Пишет задачу Pipedrive `raw` (запись `/api/v2/activities`) в проект по её данным — своя
 * транзакция `withSyncProject` вместе с проблемами. Удалённая в Pipedrive — в корзину во всех
 * проектах с копией. Копии в других проектах (сделку перенесли) — в корзину, когда в проекте
 * задачи живая копия этой версии. Сделки, контакты и организации пишутся раньше задач (spec.md,
 * порядок зависимостей). Проекты — `ctx.projects` (зеркала; не задано — все).
 */
export async function upsertTask(ctx: TaskSyncContext, raw: unknown): Promise<TaskWrite[]> {
  const pd = toTask(raw, ctx.priorities)
  if (pd.deleted) return trashTask(ctx.db, pd.pipedriveId, pd.updatedAt, ctx.projects)
  return placeTask(ctx, pd, null, await seenTasks(ctx, pd.pipedriveId))
}

/** Копия задачи в проекте; `issues` — открыта ли там её проблема. */
interface SeenTask {
  projectId: string
  row: TaskRow | null
  issues: boolean
}

/** Копии задачи по проектам `ctx.projects`. */
async function seenTasks(ctx: TaskSyncContext, pipedriveId: number): Promise<SeenTask[]> {
  const seen: SeenTask[] = []
  for (const projectId of await projectIds(ctx.db, ctx.projects)) {
    seen.push(
      await withProject(ctx.db, projectId, async (trx) => ({
        projectId,
        row: await taskRow(trx, pipedriveId),
        issues: await hasOpenIssue(trx, pipedriveId, null),
      })),
    )
  }
  return seen
}

/**
 * upsertTask живой задачи `pd`; `carried` — это не версия Pipedrive, а копия CRM (crmVersion), `seen` — уже
 * прочитанные копии. Живая копия новее версии едет за своей сделкой сама; копия в корзине новее версии
 * или ехать не за чем — версия не пишется нигде.
 */
async function placeTask(
  ctx: TaskSyncContext,
  pd: PdTask,
  carried: CarriedTask | null,
  seen: readonly SeenTask[],
): Promise<TaskWrite[]> {
  const accountKey = taskKey(null, pd.pipedriveId, PENDING_LINK)
  const latest = carried === null ? latestCopy(seen, pd.updatedAt) : null
  if (latest && atHome(seen, latest)) {
    await resolveIssue(ctx.db, { ...accountKey, version: new Date(latest.row.updated_at) })
  } else if (latest) {
    const version = await withProject(ctx.db, latest.projectId, (trx) =>
      crmVersion(trx, latest.projectId, pd, latest.row),
    )
    if (version) return placeTask(ctx, version.pd, version.carried, seen)
  }
  const newer = latest ?? seen.find((s) => s.row && isNewer(s.row.updated_at, pd.updatedAt))
  if (newer) {
    // Задачу правили в CRM, а важность её номера стала понятна только теперь.
    if (leftPriority(ctx, newer.row) !== undefined) {
      await withSyncProject(ctx.db, newer.projectId, async (trx) =>
        fillPriority(trx, ctx, pd.pipedriveId, await taskRow(trx, pd.pipedriveId)),
      )
    }
    return [{ projectId: newer.projectId, id: newer.row?.id ?? null, outcome: 'unchanged' }]
  }

  const projectId = await targetProject(ctx, pd, currentProject(seen))
  if (projectId === null && carried !== null) {
    // Сделки копии нет живой нигде: задача остаётся на месте.
    const { row } = seen.find((s) => s.projectId === carried.projectId) ?? { row: null }
    return [{ projectId: carried.projectId, id: row?.id ?? null, outcome: 'unchanged' }]
  }
  if (projectId === null) {
    if (ctx.skippedDeals?.has(pd.dealPipedriveId ?? 0)) {
      await resolveIssue(ctx.db, accountKey)
      return [{ projectId: null, id: null, outcome: 'skipped' }]
    }
    await raiseIssue(ctx.db, { ...accountKey, blocking: true })
    return [{ projectId: null, id: null, outcome: 'blocked' }]
  }

  const own = seen.find((s) => s.projectId === projectId)?.row ?? null
  const others = seen.filter((s) => s.projectId !== projectId)
  const retireOthers = async () => {
    const retired: TaskWrite[] = []
    for (const other of others) {
      if (other.row === null && !other.issues) continue
      // Время удалённой человеком копии не поднимается до правки: иначе правка считалась бы удалённой.
      if (carried !== null && inTrash(other.row)) continue
      const done = await retireIn(ctx.db, other.projectId, pd.pipedriveId, pd.updatedAt)
      if (done.id !== null) retired.push({ projectId: other.projectId, ...done })
    }
    return retired
  }
  const elsewhere = others.map((s) => s.row)
  // Сама уезжающая копия: перенос оборвался, а новую копию успели удалить.
  const settled = others.filter((s) => s.projectId !== carried?.projectId).map((s) => s.row)
  if (deletedByUser(own, settled, pd.updatedAt)) {
    return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }, ...(await retireOthers())]
  }
  const issues = newIssues(pd.updatedAt)
  const { current: live, ...write } = await withSyncProject(ctx.db, projectId, (trx) =>
    withIssues(trx, issues, async () => {
      const done = await writeTask(trx, ctx, projectId, pd, elsewhere, issues, carried)
      if (done.current) issues.resolve.push(accountKey)
      return done
    }),
  )
  if (!live) return [{ projectId, ...write }]

  // В проекте задачи живая копия этой версии — копии в других проектах в корзину, и при повторе
  // той же версии (прерванный перенос доделывается). Проблемы других проектов закрывает и повтор без
  // записи, но только не новее этой версии: иначе сверка писала бы задачу каждую ночь. Проект без копии
  // и без проблем задачи не трогается.
  return [{ projectId, ...write }, ...(await retireOthers())]
}

/**
 * Задача удалена в Pipedrive (`is_deleted`; тикет 16 — вебхук или ночная сверка): копии во всех
 * проектах — в корзину, проблемы задачи закрываются и там, где копии нет. `updatedAt` — время
 * удаления: копия новее его не трогается, и более старая живая версия копию из корзины не
 * вернёт. Итог — по проектам с копией; копии нигде нет — `skipped`. `projects` — только эти
 * проекты (опрос и сверка — проекты зеркала).
 */
export async function trashTask(
  db: Kysely<Database>,
  pipedriveId: number,
  updatedAt: Date | null = null,
  projects?: ReadonlySet<string>,
): Promise<TaskWrite[]> {
  const writes: TaskWrite[] = []
  for (const projectId of await projectIds(db, projects)) {
    const retired = await retireIn(db, projectId, pipedriveId, updatedAt)
    if (retired.id !== null) writes.push({ projectId, ...retired })
  }
  await resolveIssue(db, taskKey(null, pipedriveId, PENDING_LINK))
  return writes.length > 0 ? writes : [{ projectId: null, id: null, outcome: 'skipped' }]
}
