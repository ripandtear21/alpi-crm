import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { indexDeals, projectTargets, upsertContact, upsertOrganization } from './contacts.ts'
import { type DealSyncContext, trashLinked as trashDeal, upsertDeal } from './deals.ts'
import { syncDictionaries } from './dictionaries.ts'
import type { PdField } from './fields.ts'
import { setRoute } from './routes.ts'
import { taskPriorities } from './task-priority.ts'
import {
  fetchTasks,
  NO_OWNER,
  scheduleOf,
  type TaskSyncContext,
  taskTypeIds,
  toTask,
  trashTask,
  upsertTask,
} from './tasks.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'
import { type SyncedUser, upsertUser } from './users.ts'

// Задачи из Pipedrive (тикет crm-pipedrive-sync/13): запись 1:1 с датами Pipedrive в проект
// своей сделки или контакта. Pipedrive — поддельный fetch; данные выдуманные. Запись — ролью
// приложения. Тесты идут по порядку и продолжают состояние базы.

const TOKEN = 'vygadanyi-token-tasks-0123456789'

/** Воронки Pipedrive: 1 — ALPI, 2 — «Франч». */
const PIPELINE_ALPI = 1
const PIPELINE_FRANCH = 2

/** Пользователи Pipedrive. */
const PD_OWNER = 601
/** Без email: upsertUser его не сопоставляет. */
const PD_NO_EMAIL = 603
const PD_CREATOR = 604
/** Ответственный только задачи «Франча». */
const PD_FRANCH_OWNER = 605

const T1 = '2025-03-01T08:00:00Z'
const T2 = '2025-04-02T09:30:00Z'
const T3 = '2025-05-03T10:45:00Z'
const T4 = '2025-06-04T11:00:00Z'
const T5 = '2025-07-05T12:15:00Z'

const pipelines = [
  { id: PIPELINE_ALPI, name: 'Школа AI', order_nr: 1, is_deleted: false },
  { id: PIPELINE_FRANCH, name: 'Франч', order_nr: 2, is_deleted: false },
]
const stages = [
  { id: 11, pipeline_id: PIPELINE_ALPI, name: 'Новий', order_nr: 1 },
  { id: 21, pipeline_id: PIPELINE_FRANCH, name: 'Новий', order_nr: 1 },
]
const activityTypes = [
  { id: 1, key_string: 'call', name: 'Дзвінок', icon_key: 'call', active_flag: true, order_nr: 1 },
  {
    id: 2,
    key_string: 'meeting',
    name: 'Зустріч',
    icon_key: 'meeting',
    active_flag: true,
    order_nr: 2,
  },
]

function person(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `Особа ${id}`,
    first_name: 'Особа',
    last_name: String(id),
    owner_id: null,
    org_id: null,
    phones: [],
    emails: [],
    add_time: T1,
    update_time: T1,
    is_deleted: false,
    custom_fields: {},
    ...extra,
  }
}

/** Сделка Pipedrive v2: открытая в ALPI, этап 11, время T1–T2. */
function deal(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `Угода ${id}`,
    owner_id: PD_OWNER,
    creator_user_id: PD_CREATOR,
    person_id: 901,
    org_id: null,
    pipeline_id: PIPELINE_ALPI,
    stage_id: 11,
    value: 100,
    currency: 'UAH',
    status: 'open',
    is_deleted: false,
    is_archived: false,
    add_time: T1,
    update_time: T2,
    custom_fields: {},
    ...extra,
  }
}

/** Задача Pipedrive v2: «Дзвінок» на день 2025-03-10, ответственный PD_OWNER, время T1–T2. */
function activity(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    subject: `Задача ${id}`,
    type: 'call',
    owner_id: PD_OWNER,
    creator_user_id: PD_CREATOR,
    deal_id: null,
    lead_id: null,
    person_id: null,
    org_id: null,
    participants: [],
    due_date: '2025-03-10',
    due_time: null,
    duration: null,
    busy: true,
    done: false,
    marked_as_done_time: null,
    priority: null,
    note: null,
    is_deleted: false,
    add_time: T1,
    update_time: T2,
    ...extra,
  }
}

const organizations = [
  {
    id: 801,
    name: 'ТОВ Вигадка',
    owner_id: null,
    address: null,
    add_time: T1,
    update_time: T1,
    is_deleted: false,
    custom_fields: {},
  },
  // Организация персоны 902 — только во «Франче».
  {
    id: 802,
    name: 'ТОВ Франч-Вигадка',
    owner_id: null,
    address: null,
    add_time: T1,
    update_time: T1,
    is_deleted: false,
    custom_fields: {},
  },
]
/**
 * 901 — ALPI; 902 — «Франч»; 903 — без сделок (ALPI); 904 — оба проекта; 905 — для переноса;
 * 907 — без сделок, удалят в Pipedrive.
 */
const persons = [
  person(901, { org_id: 801 }),
  person(902, { org_id: 802 }),
  person(903),
  person(904),
  person(905),
  person(907),
]
/** Приходит позже задач (PENDING_LINK). */
const latePerson = person(906)

const deals = [
  deal(1001, { person_id: 901, org_id: 801 }),
  deal(2001, { person_id: 902, pipeline_id: PIPELINE_FRANCH, stage_id: 21 }),
  deal(1002, { person_id: 904 }),
  deal(2002, { person_id: 904, pipeline_id: PIPELINE_FRANCH, stage_id: 21 }),
  deal(1003, { person_id: 905 }),
  deal(1009, { person_id: 903 }),
]
/** Сделки указателя контактов: 905 — и во «Франче» (для переноса сделки 1003). */
const indexedDeals = [
  ...deals,
  deal(9000, { person_id: 905, pipeline_id: PIPELINE_FRANCH, stage_id: 21 }),
]

/** Задачи поддельного Pipedrive. */
const timed = activity(5001, {
  subject: '  Передзвонити  ',
  deal_id: 1001,
  person_id: 901,
  participants: [
    { person_id: 901, primary: true },
    { person_id: 903, primary: false },
  ],
  org_id: 801,
  due_date: '2025-03-10',
  due_time: '07:30',
  duration: '00:45',
  busy: false,
  priority: 'High',
  note: '<p>Уточнити <b>зручний</b> час</p><script>alert(1)</script>',
})
const allDay = activity(5002, { type: 'meeting', subject: '', person_id: 903 })
const done = activity(5003, {
  deal_id: 1001,
  person_id: 901,
  done: true,
  marked_as_done_time: '2025-05-03 10:40:00',
  update_time: T3,
})

/** Поддельный Pipedrive: списки одной страницей по курсору. */
function fakePipedrive() {
  const lists: Record<string, unknown[]> = { '/api/v2/activities': [timed, allDay, done] }
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const data = lists[url.pathname]
    if (!data) return new Response('{}', { status: 404 })
    const body = { success: true, data, additional_data: { next_cursor: null } }
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  let now = 0
  return createPipedriveClient({
    token: TOKEN,
    fetch,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
  })
}

let sync: SyncDatabase
let alpi: string
let franch: string
let ctx: TaskSyncContext
let dealCtx: DealSyncContext
const users = new Map<number, SyncedUser>()

/**
 * Проект с заданным id: «Франч» по порядку id раньше ALPI, поэтому выбор ALPI для контакта в
 * обоих проектах — не первый по порядку.
 */
async function newProject(code: string, id: string): Promise<string> {
  await sync.owner.insertInto('project').values({ id, code, name: code }).execute()
  return id
}

function userOf(pdId: number): string {
  const user = users.get(pdId)
  if (!user) throw new Error(`пользователь ${pdId} не сопоставлен`)
  return user.userId
}

async function loadPersons(rawPersons: unknown[]) {
  const index = indexDeals(indexedDeals, rawPersons)
  const partyCtx = { db: sync.appDb, users, fields: new Map<string, PdField>(), labels: new Map() }
  for (const raw of rawPersons) {
    const id = (raw as { id: number }).id
    await upsertContact(partyCtx, raw, await projectTargets(sync.appDb, 'contact', id, index))
  }
}

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_tasks_test')
  franch = await newProject('franch', '00000000-0000-4000-8000-000000000001')
  alpi = await newProject('alpi', 'ffffffff-ffff-4fff-bfff-ffffffffffff')
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_ALPI, projectCode: 'alpi' })
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_FRANCH, projectCode: 'franch' })
  await syncDictionaries(sync.appDb, { pipelines, stages, activityTypes, products: [], deals })

  for (const user of [
    { id: PD_OWNER, email: 'pd-601@example.test', name: 'Менеджер 601', active: true },
    { id: PD_NO_EMAIL, email: null, name: 'Без email', active: true },
    { id: PD_CREATOR, email: 'pd-604@example.test', name: 'Автор 604', active: true },
    { id: PD_FRANCH_OWNER, email: 'pd-605@example.test', name: 'Менеджер 605', active: true },
  ]) {
    const synced = await upsertUser(sync.appDb, user)
    if (synced) users.set(synced.pipedriveId, synced)
  }

  const index = indexDeals(indexedDeals, persons)
  const partyCtx = { db: sync.appDb, users, fields: new Map<string, PdField>(), labels: new Map() }
  for (const raw of organizations) {
    await upsertOrganization(
      partyCtx,
      raw,
      await projectTargets(sync.appDb, 'organization', raw.id, index),
    )
  }
  await loadPersons(persons)
  dealCtx = { db: sync.appDb, users, fields: new Map() }
  for (const raw of deals) await upsertDeal(dealCtx, raw)
  ctx = { db: sync.appDb, users, taskTypes: taskTypeIds(activityTypes) }
})

afterAll(async () => {
  await sync?.stop()
})

/** id записи CRM по ссылке Pipedrive в проекте — служебной ролью. */
async function linked(entityType: string, externalId: string | number, projectId: string) {
  const row = await sync.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', entityType)
    .where('source', '=', 'pipedrive')
    .where('external_id', '=', String(externalId))
    .executeTakeFirst()
  return row?.entity_id ?? null
}

/** Задача CRM по ссылке Pipedrive в проекте (даты — текстом) — служебной ролью. */
async function taskIn(pipedriveId: number, projectId: string) {
  const id = await linked('task', pipedriveId, projectId)
  if (id === null) throw new Error(`нет копии задачи ${pipedriveId} в проекте`)
  return sync.owner
    .selectFrom('task')
    .selectAll()
    .select([
      sql<string>`to_char(start_date, 'YYYY-MM-DD')`.as('start'),
      sql<string>`to_char(end_date, 'YYYY-MM-DD')`.as('end'),
    ])
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
}

async function contactsOf(taskId: string) {
  const rows = await sync.owner
    .selectFrom('task_contact')
    .select('contact_id')
    .where('task_id', '=', taskId)
    .execute()
  return rows.map((r) => r.contact_id).sort()
}

async function openIssues(pipedriveId: number | string, entity = 'activity') {
  const rows = await sync.owner
    .selectFrom('pipedrive_issue')
    .select(['code', 'project_id', 'blocking'])
    .where('entity', '=', entity)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('resolved_at', 'is', null)
    .orderBy('first_seen_at')
    .execute()
  return rows
}

async function count(table: 'task' | 'task_contact' | 'external_link') {
  const row = await sync.owner
    .selectFrom(table)
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow()
  return Number(row.n)
}

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())
const at = (value: string) => new Date(value).toISOString()

describe('преобразование', () => {
  it('люди, важность, заметка текстом и стандартные поля, которым нет места', () => {
    const pd = toTask(timed)
    expect(pd.subject).toBe('Передзвонити')
    expect(pd.personPipedriveIds).toEqual([901, 903])
    expect(pd.priority).toBe('high')
    expect(pd.note).toBe('Уточнити зручний час')
    expect([pd.dueTime, pd.durationMinutes, pd.busy]).toEqual(['07:30:00', 45, 'free'])
    expect(pd.unmapped).toEqual({})

    const odd = toTask(
      activity(1, {
        subject: 'Я'.repeat(300),
        due_time: '25:00',
        duration: 'довго',
        due_date: '2025-02-30',
        priority: 3,
        lead_id: 'lead-uuid',
        done: true,
        type: ' ',
      }),
    )
    expect(odd.subject).toHaveLength(255)
    expect([odd.dueDate, odd.dueTime, odd.durationMinutes, odd.priority]).toEqual([
      null,
      null,
      null,
      null,
    ])
    expect(Object.keys(odd.unmapped).sort()).toEqual([
      'due_date',
      'due_time',
      'duration',
      'lead_id',
      'priority',
      'subject',
    ])
    expect(odd.typeKey).toBeNull()
    // Выполнена без времени выполнения — время изменения.
    expect(iso(odd.doneAt)).toBe(at(T2))
    // Года 0000 у PostgreSQL нет (тикет crm-integrations-api/28).
    const zero = toTask(activity(4, { due_date: '0000-01-01' }))
    expect([zero.dueDate, zero.unmapped]).toEqual([null, { due_date: '0000-01-01' }])
    // Время без даты CRM не хранит — оно в служебной таблице.
    const timeOnly = toTask(activity(5, { due_date: null, due_time: '07:30', duration: '00:45' }))
    expect(timeOnly.unmapped).toEqual({ due_time: '07:30', duration: '00:45' })
    expect(toTask(activity(6, { due_date: null })).unmapped).toEqual({})
    expect(toTask(activity(2, { subject: '   ' })).subject).toBeNull()
    expect(toTask(activity(3, { owner_id: 0 })).ownerPipedriveId).toBeNull()
  })

  it('место — адрес объекта или строка; длинное обрезано, полное — отдельно; заметка до 100 000 знаков', () => {
    const address = 'вул. Вигадана, 1, Київ'
    expect(
      toTask(activity(1, { location: { value: ` ${address} `, country: 'UA' } })),
    ).toMatchObject({ location: address, unmapped: {} })
    expect(toTask(activity(2, { location: address })).location).toBe(address)
    for (const location of [null, undefined, '', { value: null }, { value: ' ' }, 7, []]) {
      expect(toTask(activity(3, { location }))).toMatchObject({ location: null, unmapped: {} })
    }
    const long = 'я'.repeat(1001)
    expect(toTask(activity(4, { location: { value: long } }))).toMatchObject({
      location: 'я'.repeat(1000),
      unmapped: { location: long },
    })
    const emoji = `${'я'.repeat(999)}😀`
    expect(toTask(activity(5, { location: emoji })).location).toBe('я'.repeat(999))
    expect(toTask(activity(5, { note: 'я'.repeat(100_000) }))).toMatchObject({
      note: 'я'.repeat(100_000),
      unmapped: {},
    })
    expect(toTask(activity(6, { note: 'я'.repeat(100_001) }))).toMatchObject({
      note: 'я'.repeat(100_000),
      unmapped: { note: 'я'.repeat(100_001) },
    })
  })

  it('сроки — в часовом поясе проекта; без времени — на день; без даты — без сроков', () => {
    const base = { dueDate: '2025-03-10', dueTime: '07:30:00', durationMinutes: 45 }
    // Зима: Киев UTC+2.
    expect(scheduleOf(base, 'Europe/Kyiv')).toEqual({
      start_date: '2025-03-10',
      start_time: '09:30:00',
      end_date: '2025-03-10',
      end_time: '10:15:00',
    })
    // Лето: UTC+3, через полночь — следующий день.
    expect(
      scheduleOf(
        { dueDate: '2025-07-01', dueTime: '22:30:00', durationMinutes: 120 },
        'Europe/Kyiv',
      ),
    ).toEqual({
      start_date: '2025-07-02',
      start_time: '01:30:00',
      end_date: '2025-07-02',
      end_time: '03:30:00',
    })
    expect(scheduleOf({ ...base, durationMinutes: null }, 'UTC')).toEqual({
      start_date: '2025-03-10',
      start_time: '07:30:00',
      end_date: '2025-03-10',
      end_time: null,
    })
    expect(scheduleOf({ ...base, dueTime: null }, 'Europe/Kyiv')).toEqual({
      start_date: '2025-03-10',
      start_time: null,
      end_date: '2025-03-10',
      end_time: null,
    })
    // Время и длительность без даты срока не дают.
    expect(scheduleOf({ ...base, dueDate: null }, 'Europe/Kyiv')).toEqual({
      start_date: null,
      start_time: null,
      end_date: null,
      end_time: null,
    })
  })

  it('ключи типов задач; запись не той формы — ошибка без данных записи', () => {
    expect([...taskTypeIds(activityTypes)]).toEqual([
      ['call', 1],
      ['meeting', 2],
    ])
    expect(() => toTask({ subject: 'Секретна тема' })).toThrow(
      /^Pipedrive activity: запись не той формы \(id\)$/,
    )
  })
})

describe('запись', () => {
  it('задача на время, на день и выполненная — тип, сроки, выполнение, ответственный и связи', async () => {
    const all = await fetchTasks(fakePipedrive())
    expect(all.map((t) => (t as { id: number }).id)).toEqual([5001, 5002, 5003])
    // Выполненная сначала приходит невыполненной версией.
    await upsertTask(ctx, { ...done, done: false, marked_as_done_time: null, update_time: T2 })
    const writes = []
    for (const raw of all) writes.push(...(await upsertTask(ctx, raw)))
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([
      [alpi, 'created'],
      [alpi, 'created'],
      [alpi, 'updated'],
    ])

    const t = await taskIn(5001, alpi)
    expect(t.type_id).toBe(await linked('task_type', 1, alpi))
    expect([t.subject, t.start, t.start_time, t.end, t.end_time]).toEqual([
      'Передзвонити',
      '2025-03-10',
      '09:30:00',
      '2025-03-10',
      '10:15:00',
    ])
    expect([t.priority, t.busy, t.note]).toEqual(['high', 'free', 'Уточнити зручний час'])
    expect([t.owner_id, t.created_by]).toEqual([userOf(PD_OWNER), userOf(PD_CREATOR)])
    expect(t.deal_id).toBe(await linked('deal', 1001, alpi))
    expect(t.organization_id).toBe(await linked('organization', 801, alpi))
    expect(await contactsOf(t.id)).toEqual(
      [await linked('contact', 901, alpi), await linked('contact', 903, alpi)].sort(),
    )
    expect([t.done_at, t.done_by, t.result, t.deleted_at]).toEqual([null, null, null, null])
    expect([iso(t.created_at), iso(t.updated_at)]).toEqual([at(T1), at(T2)])

    const day = await taskIn(5002, alpi)
    expect(day.type_id).toBe(await linked('task_type', 2, alpi))
    // Пустая тема — название типа, как у задачи CRM.
    expect([day.subject, day.start, day.start_time, day.end, day.end_time]).toEqual([
      'Зустріч',
      '2025-03-10',
      null,
      '2025-03-10',
      null,
    ])
    expect([day.busy, day.deal_id, day.organization_id]).toEqual(['busy', null, null])
    expect(await contactsOf(day.id)).toEqual([await linked('contact', 903, alpi)])

    const closed = await taskIn(5003, alpi)
    expect(iso(closed.done_at)).toBe(at('2025-05-03T10:40:00Z'))
    expect(iso(closed.updated_at)).toBe(at(T3))
    expect(closed.done_by).toBeNull()
    expect(await openIssues(5001)).toEqual([])
  })

  it('выполненная задача не сдвигает updated_at сделки; событий и журнала нет', async () => {
    const dealId = await linked('deal', 1001, alpi)
    const row = await sync.owner
      .selectFrom('deal')
      .select('updated_at')
      .where('id', '=', dealId ?? '')
      .executeTakeFirstOrThrow()
    expect(iso(row.updated_at)).toBe(at(T2))
    expect(await sync.owner.selectFrom('webhook_event').select('id').execute()).toEqual([])
    expect(await sync.owner.selectFrom('change_log').select('id').execute()).toEqual([])
  })

  it('задача без сделки — в проекте контакта; контакт в обоих проектах — ALPI; изоляция', async () => {
    const [franchWrite] = await upsertTask(
      ctx,
      activity(5004, { person_id: 902, owner_id: PD_FRANCH_OWNER }),
    )
    expect([franchWrite?.projectId, franchWrite?.outcome]).toEqual([franch, 'created'])
    const t = await taskIn(5004, franch)
    expect(await contactsOf(t.id)).toEqual([await linked('contact', 902, franch)])
    expect(await linked('task', 5004, alpi)).toBeNull()
    // Участие ответственному — только в проекте задачи.
    const memberships = await sync.owner
      .selectFrom('project_member')
      .select('project_id')
      .where('user_id', '=', userOf(PD_FRANCH_OWNER))
      .execute()
    expect(memberships.map((m) => m.project_id)).toEqual([franch])

    const [both] = await upsertTask(ctx, activity(5005, { person_id: 904 }))
    expect([both?.projectId, both?.outcome]).toEqual([alpi, 'created'])
    expect(await linked('task', 5005, franch)).toBeNull()
    expect(await contactsOf((await taskIn(5005, alpi)).id)).toEqual([
      await linked('contact', 904, alpi),
    ])

    // Только организация (её копия — в ALPI).
    const [org] = await upsertTask(ctx, activity(5010, { org_id: 801 }))
    expect([org?.projectId, org?.outcome]).toEqual([alpi, 'created'])

    // Контакт удалён в Pipedrive (живой копии нет нигде) — проект организации («Франч»), не ALPI.
    await loadPersons([person(907, { is_deleted: true, update_time: T2 })])
    expect(await linked('contact', 907, alpi)).not.toBeNull()
    const [orphan] = await upsertTask(ctx, activity(5016, { person_id: 907, org_id: 802 }))
    expect([orphan?.projectId, orphan?.outcome]).toEqual([franch, 'created'])
    const viaOrg = await taskIn(5016, franch)
    expect(viaOrg.organization_id).toBe(await linked('organization', 802, franch))
    expect(await contactsOf(viaOrg.id)).toEqual([])
    // Контакта в проекте нет — не блокирующая PENDING_LINK, проблемы аккаунта нет.
    expect(await openIssues(5016)).toEqual([
      { code: 'PENDING_LINK', project_id: franch, blocking: false },
    ])

    // ALPI не видит задачу «Франча» и наоборот.
    const seen = await withProject(sync.appDb, alpi, (trx) =>
      trx.selectFrom('task').select('id').where('id', '=', t.id).execute(),
    )
    expect(seen).toEqual([])
    const own = await withProject(sync.appDb, franch, (trx) =>
      trx.selectFrom('task').select('id').execute(),
    )
    expect(own.map((r) => r.id).sort()).toEqual([t.id, viaOrg.id].sort())
  })

  it('повтор — без дублей; более старое update_time не перезаписывает', async () => {
    const before = [await count('task'), await count('task_contact'), await count('external_link')]
    const writes = []
    for (const raw of [timed, allDay, done]) writes.push(...(await upsertTask(ctx, raw)))
    expect(writes.map((w) => w.outcome)).toEqual(['unchanged', 'unchanged', 'unchanged'])
    expect([
      await count('task'),
      await count('task_contact'),
      await count('external_link'),
    ]).toEqual(before)

    const [old] = await upsertTask(
      ctx,
      activity(5001, { subject: 'Стара', deal_id: 1001, update_time: T1 }),
    )
    expect(old?.outcome).toBe('unchanged')
    const t = await taskIn(5001, alpi)
    expect([t.subject, iso(t.updated_at)]).toEqual(['Передзвонити', at(T2)])
    expect(await contactsOf(t.id)).toHaveLength(2)

    // Более старая невыполненная версия не снимает выполнение.
    await upsertTask(ctx, { ...done, done: false, marked_as_done_time: null, update_time: T2 })
    expect(iso((await taskIn(5003, alpi)).done_at)).toBe(at('2025-05-03T10:40:00Z'))
  })

  it('связанная запись не пришла — PENDING_LINK; следующий проход досвязывает', async () => {
    // Участника 906 ещё нет: задача пишется без него, проблема не блокирующая.
    const partial = activity(5006, {
      deal_id: 1001,
      person_id: 901,
      participants: [{ person_id: 906, primary: false }],
    })
    const [first] = await upsertTask(ctx, partial)
    expect(first?.outcome).toBe('created')
    expect(await openIssues(5006)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: false },
    ])
    // Новая версия, участника всё ещё нет: та же проблема остаётся открытой, новой нет.
    const [newer] = await upsertTask(ctx, { ...partial, update_time: T3 })
    expect(newer?.outcome).toBe('updated')
    const allIssues = await sync.owner
      .selectFrom('pipedrive_issue')
      .select('resolved_at')
      .where('entity', '=', 'activity')
      .where('pipedrive_id', '=', '5006')
      .execute()
    expect(allIssues).toEqual([{ resolved_at: null }])
    // Контакта задачи нет ни в одном проекте — проект не определить, задачи нет.
    const [blocked] = await upsertTask(ctx, activity(5007, { person_id: 906 }))
    expect([blocked?.projectId, blocked?.outcome]).toEqual([null, 'blocked'])
    expect(await openIssues(5007)).toEqual([
      { code: 'PENDING_LINK', project_id: null, blocking: true },
    ])
    // Более старая версия не досвязывает.
    await loadPersons([latePerson])
    await upsertTask(ctx, partial)
    expect(await contactsOf((await taskIn(5006, alpi)).id)).toHaveLength(1)

    const [again] = await upsertTask(ctx, { ...partial, update_time: T3 })
    expect(again?.outcome).toBe('unchanged')
    expect(await contactsOf((await taskIn(5006, alpi)).id)).toHaveLength(2)
    expect(await openIssues(5006)).toEqual([])
    const [late] = await upsertTask(ctx, activity(5007, { person_id: 906 }))
    expect([late?.projectId, late?.outcome]).toEqual([alpi, 'created'])
    expect(await openIssues(5007)).toEqual([])
  })

  it('сделка в корзине или не пришла — не связь: задача не пишется', async () => {
    await trashDeal(sync.appDb, 1009, new Date(T3))
    const [trashed] = await upsertTask(ctx, activity(5011, { deal_id: 1009, person_id: 903 }))
    expect([trashed?.projectId, trashed?.outcome]).toEqual([null, 'blocked'])
    const [missing] = await upsertTask(ctx, activity(5012, { deal_id: 7777 }))
    expect(missing?.outcome).toBe('blocked')
    expect(await linked('task', 5011, alpi)).toBeNull()
    expect(await linked('task', 5012, alpi)).toBeNull()
    expect(await openIssues(5012)).toEqual([
      { code: 'PENDING_LINK', project_id: null, blocking: true },
    ])
    // Удаление закрывает проблему аккаунта.
    await upsertTask(ctx, activity(5012, { deal_id: 7777, is_deleted: true, update_time: T3 }))
    expect(await openIssues(5012)).toEqual([])
  })

  it('тип не сопоставлен, ответственный неизвестен или пуст — задача не пишется', async () => {
    const [unknownType] = await upsertTask(ctx, activity(5013, { type: 'lunch', person_id: 903 }))
    expect(unknownType?.outcome).toBe('blocked')
    expect(await openIssues(5013)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: true },
    ])
    expect(await linked('task', 5013, alpi)).toBeNull()

    const [unknownOwner] = await upsertTask(
      ctx,
      activity(5014, { person_id: 903, owner_id: PD_NO_EMAIL }),
    )
    expect(unknownOwner?.outcome).toBe('blocked')
    expect(await openIssues(PD_NO_EMAIL, 'user')).toEqual([
      { code: 'UNKNOWN_USER', project_id: null, blocking: true },
    ])

    const [noOwner] = await upsertTask(
      ctx,
      activity(5015, { person_id: 903, owner_id: null, creator_user_id: null }),
    )
    expect(noOwner?.outcome).toBe('blocked')
    expect(await openIssues(5015)).toEqual([{ code: NO_OWNER, project_id: alpi, blocking: true }])
    expect(await linked('task', 5015, alpi)).toBeNull()

    // Без ответственного — ответственный автор; запись закрывает проблему.
    const [byCreator] = await upsertTask(
      ctx,
      activity(5015, { person_id: 903, owner_id: null, update_time: T3 }),
    )
    expect(byCreator?.outcome).toBe('created')
    expect((await taskIn(5015, alpi)).owner_id).toBe(userOf(PD_CREATOR))
    expect(await openIssues(5015)).toEqual([])

    // Тип пришёл — блокирующая PENDING_LINK закрывается только записью.
    const [typed] = await upsertTask(
      ctx,
      activity(5013, { type: 'meeting', person_id: 903, update_time: T3 }),
    )
    expect(typed?.outcome).toBe('created')
    expect(await openIssues(5013)).toEqual([])
  })

  it('удаление — в корзину; более старая версия не возвращает, более новая — возвращает', async () => {
    const [trashed] = await upsertTask(ctx, { ...allDay, is_deleted: true, update_time: T4 })
    expect([trashed?.projectId, trashed?.outcome]).toEqual([alpi, 'trashed'])
    let t = await taskIn(5002, alpi)
    expect(t.deleted_at).not.toBeNull()
    expect([t.deleted_by, iso(t.updated_at)]).toEqual([null, at(T4)])

    const [older] = await upsertTask(ctx, { ...allDay, update_time: T3 })
    expect(older?.outcome).toBe('unchanged')
    // И та же версия удалённую не возвращает: живой копии в другом проекте нет.
    await upsertTask(ctx, { ...allDay, update_time: T4 })
    expect((await taskIn(5002, alpi)).deleted_at).not.toBeNull()

    const [newer] = await upsertTask(ctx, { ...allDay, update_time: T5 })
    expect(newer?.outcome).toBe('updated')
    t = await taskIn(5002, alpi)
    expect([t.deleted_at, iso(t.updated_at)]).toEqual([null, at(T5)])

    // Удаление старше копии — копия не трогается.
    const [stale] = await trashTask(sync.appDb, 5002, new Date(T4))
    expect(stale?.outcome).toBe('unchanged')
    expect((await taskIn(5002, alpi)).deleted_at).toBeNull()
    expect(await trashTask(sync.appDb, 999_999)).toEqual([
      { projectId: null, id: null, outcome: 'skipped' },
    ])
  })

  it('сделку перенесли в другой проект — та же версия задачи переходит за ней', async () => {
    const task = activity(5008, { deal_id: 1003, person_id: 905 })
    const [first] = await upsertTask(ctx, task)
    expect([first?.projectId, first?.outcome]).toEqual([alpi, 'created'])

    await upsertDeal(
      dealCtx,
      deal(1003, { person_id: 905, pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T3 }),
    )
    const moved = await upsertTask(ctx, task)
    expect(moved.map((w) => [w.projectId, w.outcome])).toEqual([
      [franch, 'created'],
      [alpi, 'trashed'],
    ])
    const inFranch = await taskIn(5008, franch)
    expect(inFranch.deal_id).toBe(await linked('deal', 1003, franch))
    expect(await contactsOf(inFranch.id)).toEqual([await linked('contact', 905, franch)])
    expect((await taskIn(5008, alpi)).deleted_at).not.toBeNull()

    // Перенос прервался (копию ALPI вернули) — повтор той же версии его доделывает. Копия,
    // ушедшая в корзину без записи, закрывает в старом проекте только не блокирующие проблемы:
    // блокирующую могла поднять более новая версия.
    await sync.owner
      .updateTable('task')
      .set({ deleted_at: null })
      .where('id', '=', (await taskIn(5008, alpi)).id)
      .execute()
    await sync.owner
      .insertInto('pipedrive_issue')
      .values([
        {
          project_id: alpi,
          entity: 'activity',
          pipedrive_id: '5008',
          code: 'PENDING_LINK',
          blocking: false,
        },
        {
          project_id: alpi,
          entity: 'activity',
          pipedrive_id: '5008',
          code: NO_OWNER,
          blocking: true,
        },
      ])
      .execute()
    const repeated = await upsertTask(ctx, task)
    expect(repeated.map((w) => [w.projectId, w.outcome])).toEqual([
      [franch, 'unchanged'],
      [alpi, 'trashed'],
    ])
    expect(await openIssues(5008)).toEqual([{ code: NO_OWNER, project_id: alpi, blocking: true }])

    // Сделку вернули в ALPI — копия ALPI из корзины, копия «Франча» в корзину.
    await upsertDeal(dealCtx, deal(1003, { person_id: 905, update_time: T4 }))
    const back = await upsertTask(ctx, task)
    expect(back.map((w) => [w.projectId, w.outcome])).toEqual([
      [alpi, 'updated'],
      [franch, 'trashed'],
    ])
    const inAlpi = await taskIn(5008, alpi)
    expect([inAlpi.deleted_at, inAlpi.deal_id]).toEqual([null, await linked('deal', 1003, alpi)])
    expect((await taskIn(5008, franch)).deleted_at).not.toBeNull()
    // Состоявшаяся запись закрывает и блокирующую.
    expect(await openIssues(5008)).toEqual([])
  })

  it('срок с годом 0000 — задача пишется без даты, проход идёт дальше', async () => {
    const writes = [
      ...(await upsertTask(ctx, activity(5090, { person_id: 903, due_date: '0000-01-01' }))),
      ...(await upsertTask(ctx, activity(5091, { person_id: 903 }))),
    ]
    expect(writes.map((w) => w.outcome)).toEqual(['created', 'created'])
    expect((await taskIn(5090, alpi)).start).toBeNull()
    expect(await openIssues('due_date', 'activity_field')).toEqual([
      { code: 'UNMAPPED_FIELD', project_id: alpi, blocking: false },
    ])
  })

  it('срок с годом вне границ — задача без даты, проблема с исходным значением', async () => {
    for (const [id, due_date] of [
      [5092, '0026-03-10'],
      [5093, '20265-03-10'],
    ] as const) {
      const [write] = await upsertTask(ctx, activity(id, { person_id: 903, due_date }))
      expect(write?.outcome).toBe('created')
      expect((await taskIn(id, alpi)).start).toBeNull()
      expect(await openIssues(`due_date:${due_date}`, 'activity_field')).toEqual([
        { code: 'UNMAPPED_FIELD', project_id: alpi, blocking: false },
      ])
      const kept = await sync.owner
        .selectFrom('pipedrive_unmapped')
        .select('data')
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', String(id))
        .executeTakeFirstOrThrow()
      expect(kept.data).toMatchObject({ standard_fields: { due_date } })
    }
  })

  describe('задача без даты (тикет 35)', () => {
    const NONE = [null, null, null, null]
    const schedule = async (id: number) => {
      const t = await taskIn(id, alpi)
      return [t.start, t.start_time, t.end, t.end_time]
    }
    const kept = async (id: number) =>
      (
        await sync.owner
          .selectFrom('pipedrive_unmapped')
          .select('data')
          .where('entity_type', '=', 'task')
          .where('entity_id', '=', String(id))
          .executeTakeFirst()
      )?.data
    const timed = { person_id: 903, due_date: '2025-03-10', due_time: '07:30', duration: '00:45' }

    it('без даты — без даты и времени; дата появилась — стоит, исчезла — снята', async () => {
      await upsertTask(ctx, activity(5110, { person_id: 903, due_date: null }))
      expect(await schedule(5110)).toEqual(NONE)
      expect(await openIssues(5110)).toEqual([])
      await upsertTask(ctx, activity(5110, { ...timed, update_time: T3 }))
      expect(await schedule(5110)).toEqual(['2025-03-10', '09:30:00', '2025-03-10', '10:15:00'])
      await upsertTask(ctx, activity(5110, { person_id: 903, due_date: null, update_time: T4 }))
      expect(await schedule(5110)).toEqual(NONE)
    })

    it('время без даты — задача без сроков, время в служебной таблице', async () => {
      await upsertTask(ctx, activity(5111, { ...timed, due_date: null }))
      expect(await schedule(5111)).toEqual(NONE)
      expect(await kept(5111)).toEqual({
        standard_fields: { due_time: '07:30', duration: '00:45' },
      })
    })

    it('день создания от прежней загрузки снимает повтор той же версии; дату, которую поставили в CRM, — нет', async () => {
      const invent = (id: number, extra: Record<string, unknown> = {}) =>
        sql`
          update task set start_date = '2025-03-01', end_date = '2025-03-01',
            updated_at = ${extra.at ?? sql`updated_at`}
          where id = (select entity_id::uuid from external_link
            where entity_type = 'task' and external_id = ${String(id)})
        `.execute(sync.owner)
      const [none, bad] = [
        activity(5112, { ...timed, due_date: null }),
        activity(5113, { person_id: 903, due_date: '2025-02-30' }),
      ]
      for (const task of [none, bad]) {
        await upsertTask(ctx, task)
        await invent(task.id)
        const before = (await taskIn(task.id, alpi)).updated_at
        const [write] = await upsertTask(ctx, task)
        expect(write?.outcome).toBe('unchanged')
        expect(await schedule(task.id)).toEqual(NONE)
        expect((await taskIn(task.id, alpi)).updated_at).toEqual(before)
      }
      expect(await kept(5112)).toEqual({
        standard_fields: { due_time: '07:30', duration: '00:45' },
      })
      // Правка в CRM сдвигает время изменения задачи.
      await invent(5112, { at: T4 })
      await upsertTask(ctx, none)
      expect((await schedule(5112))[0]).toBe('2025-03-01')
    })
  })

  it('место и длинная заметка: та же версия дописывает их после прежней загрузки; правку в CRM — нет', async () => {
    const id = 5130
    const text = 'я'.repeat(30_000)
    const location = 'вул. Вигадана, 1, Київ'
    const raw = activity(id, { person_id: 903, note: text, location: { value: location } })
    const state = () =>
      sql<{ location: string | null; note: string | null; updated_at: Date; data: unknown }>`
        select t.location, t.note, t.updated_at, u.data
        from external_link l
        join task t on t.id::text = l.entity_id
        left join pipedrive_unmapped u on u.entity_type = 'task' and u.entity_id = l.external_id
        where l.entity_type = 'task' and l.external_id = ${String(id)}
      `
        .execute(sync.owner)
        .then(({ rows }) => rows[0])
    await upsertTask(ctx, raw)
    const written = await state()
    expect(written).toMatchObject({ location, note: text, data: null })
    // Как после прежней загрузки: место отброшено, заметка обрезана, полная — в служебной таблице.
    await sql`
      update task set location = null, note = left(note, 20000), updated_at = updated_at
      where id = (select entity_id::uuid from external_link
        where entity_type = 'task' and external_id = ${String(id)})
    `.execute(sync.owner)
    await sync.owner
      .insertInto('pipedrive_unmapped')
      .values({
        project_id: alpi,
        entity_type: 'task',
        entity_id: String(id),
        data: JSON.stringify({ standard_fields: { note: text }, custom: { own: 1 } }),
      })
      .execute()
    for (let pass = 1; pass <= 2; pass++) {
      expect((await upsertTask(ctx, raw))[0]?.outcome).toBe('unchanged')
      // Перенесённое из служебной таблицы ушло, прочее в ней осталось.
      expect(await state()).toEqual({ ...written, data: { custom: { own: 1 } } })
    }
    await sql`
      update task set location = 'Офіс', updated_at = now()
      where id = (select entity_id::uuid from external_link
        where entity_type = 'task' and external_id = ${String(id)})
    `.execute(sync.owner)
    await upsertTask(ctx, raw)
    expect((await state())?.location).toBe('Офіс')
  })

  describe('важность (тикет 38)', () => {
    const rule = (label: string) => ({
      ...ctx,
      priorities: taskPriorities([{ field_code: 'priority', options: [{ id: 263, label }] }]),
    })
    const priorityIn = async (id: number, projectId: string) =>
      (await taskIn(id, projectId)).priority
    /** Важность меняют в CRM: в журнале остаётся строка, как от сервиса задач. */
    const editPriority = async (
      id: number,
      priority: 'low' | 'medium' | null,
      projectId = alpi,
    ) => {
      const taskId = await linked('task', id, projectId)
      await sync.owner
        .updateTable('task')
        .set({ priority })
        .where('id', '=', taskId ?? '')
        .execute()
      await sync.owner
        .insertInto('change_log')
        .values({
          project_id: projectId,
          entity_type: 'task',
          entity_id: taskId ?? '',
          field: 'priority',
          after: JSON.stringify(priority),
        })
        .execute()
    }

    it('задачу правили в CRM, а номер стал понятен — важность дописана, время правки то же', async () => {
      const task = activity(5101, { person_id: 903, priority: 263 })
      await upsertTask(rule('Незрозуміло'), task)
      const { id } = await taskIn(5101, alpi)
      await sync.owner.updateTable('task').set({ updated_at: T4 }).where('id', '=', id).execute()

      const [write] = await upsertTask(rule('High'), task)
      expect(write).toEqual({ projectId: alpi, id, outcome: 'unchanged' })
      const after = await taskIn(5101, alpi)
      expect([after.priority, iso(after.updated_at)]).toEqual(['high', at(T4)])
      // Номер понят — в служебной таблице его больше нет.
      const kept = await sync.owner
        .selectFrom('pipedrive_unmapped')
        .select('data')
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', '5101')
        .executeTakeFirstOrThrow()
      expect(kept.data).toEqual({})
    })

    it('в служебной таблице рядом с номером остаётся остальное непонятое', async () => {
      const task = activity(5102, { person_id: 903, priority: 263, duration: 'довго' })
      await upsertTask(ctx, task)
      await upsertTask(rule('Low'), task)
      expect(await priorityIn(5102, alpi)).toBe('low')
      const kept = await sync.owner
        .selectFrom('pipedrive_unmapped')
        .select('data')
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', '5102')
        .executeTakeFirstOrThrow()
      expect(kept.data).toEqual({ standard_fields: { duration: 'довго' } })
    })

    it('задача в корзине важности не получает', async () => {
      const task = activity(5103, { person_id: 903, priority: 263 })
      await upsertTask(ctx, task)
      await trashTask(sync.appDb, 5103, new Date(T3))
      await upsertTask(rule('High'), task)
      const row = await taskIn(5103, alpi)
      expect([row.priority, row.deleted_at === null]).toEqual([null, false])
    })

    it.each([
      [5104, 'low' as const],
      [5105, null],
    ])(
      'важность, которую менеджер поставил или снял, идёт с задачей %s в другой проект',
      async (id, priority) => {
        await upsertDeal(dealCtx, deal(id, { person_id: 905 }))
        const task = activity(id, { deal_id: id, person_id: 905, priority: 263 })
        await upsertTask(rule('High'), task)
        expect(await priorityIn(id, alpi)).toBe('high')
        await editPriority(id, priority)

        await upsertDeal(
          dealCtx,
          deal(id, { person_id: 905, pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T3 }),
        )
        await upsertTask(rule('High'), task)
        expect(await priorityIn(id, franch)).toBe(priority)
      },
    )

    it('сделку перенесли и вернули — важность из самой поздней правки, а не из старой копии', async () => {
      const id = 5106
      const move = (franchAt: boolean, update_time: string) =>
        upsertDeal(
          dealCtx,
          deal(id, {
            person_id: 905,
            ...(franchAt ? { pipeline_id: PIPELINE_FRANCH, stage_id: 21 } : {}),
            update_time,
          }),
        )
      const task = activity(id, { deal_id: id, person_id: 905, priority: 263 })
      await move(false, T1)
      await upsertTask(rule('High'), task)
      await editPriority(id, 'low')
      await move(true, T3)
      await upsertTask(rule('High'), task)
      await editPriority(id, 'medium', franch)
      await move(false, T4)
      await upsertTask(rule('High'), task)
      expect(await priorityIn(id, alpi)).toBe('medium')
      // И новая версия задачи.
      await upsertTask(rule('High'), { ...task, update_time: T4 })
      expect(await priorityIn(id, alpi)).toBe('medium')
    })
  })

  it.each([
    [5120, null, 'high' as const],
    [5121, 'low' as const, 'low' as const],
  ])(
    'сделку %i перенесли, когда справочник неизвестен: важность едет с задачей, правка менеджера — и после возвращения справочника (тикет 35)',
    async (id, edit, expected) => {
      const known = {
        ...ctx,
        priorities: taskPriorities([
          { field_code: 'priority', options: [{ id: 263, label: 'High' }] },
        ]),
      }
      const task = activity(id, { deal_id: id, person_id: 905, priority: 263 })
      await upsertDeal(dealCtx, deal(id, { person_id: 905, update_time: T1 }))
      await upsertTask(known, task)
      if (edit !== null) {
        const taskId = (await taskIn(id, alpi)).id
        await sync.owner
          .updateTable('task')
          .set({ priority: edit })
          .where('id', '=', taskId)
          .execute()
        await sync.owner
          .insertInto('change_log')
          .values({
            project_id: alpi,
            entity_type: 'task',
            entity_id: taskId,
            field: 'priority',
            after: JSON.stringify(edit),
          })
          .execute()
      }
      const there = { person_id: 905, pipeline_id: PIPELINE_FRANCH, stage_id: 21 }
      await upsertDeal(dealCtx, deal(id, { ...there, update_time: T3 }))
      for (const rules of [ctx, known]) {
        await upsertTask(rules, task)
        expect((await taskIn(id, franch)).priority).toBe(expected)
      }
    },
  )

  it('копия в другом проекте новее версии — версия устаревшая, ничего не пишется', async () => {
    // 5004 записана во «Франче» с T2; опоздавшая версия T1 с контактом ALPI — ничего.
    const [stale] = await upsertTask(ctx, activity(5004, { person_id: 903, update_time: T1 }))
    expect([stale?.projectId, stale?.outcome]).toEqual([franch, 'unchanged'])
    expect(await linked('task', 5004, alpi)).toBeNull()
  })
})
