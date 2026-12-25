import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { purgeProjectTrash } from '../trash/purge.ts'
import { PIPEDRIVE_UNMAPPED_PURGE, TRASH_PURGERS } from '../trash/purgers.ts'
import { indexDeals, projectTargets, upsertContact, upsertOrganization } from './contacts.ts'
import {
  type DealSyncContext,
  fetchDeals,
  mergeLinked,
  toDeal,
  trashLinked,
  upsertDeal,
} from './deals.ts'
import { PIPEDRIVE_LOST_REASON_GROUP, syncDictionaries } from './dictionaries.ts'
import { fetchPdFields, filledFieldKeys, type PdField, syncProjectFields } from './fields.ts'
import { raiseIssue } from './links.ts'
import { setRoute } from './routes.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'
import { oldNoReason, oldStub } from './testing/old-load.ts'
import { type SyncedUser, upsertUser } from './users.ts'

// Сделки из Pipedrive (тикет crm-pipedrive-sync/11): запись 1:1 с датами Pipedrive в проект
// маршрута воронки, правила CRM — проблемы синхронизации. Pipedrive — поддельный fetch; данные
// выдуманные. Запись — ролью приложения. Тесты идут по порядку и продолжают состояние базы.

const TOKEN = 'vygadanyi-token-deals-0123456789'

/** Воронки Pipedrive: 1 — ALPI, 2 — «Франч», 3 — без маршрута. */
const PIPELINE_ALPI = 1
const PIPELINE_FRANCH = 2
const PIPELINE_NO_ROUTE = 3

/** Пользователи Pipedrive. */
const PD_OWNER = 601
const PD_DISABLED = 602
/** Без email: upsertUser его не сопоставляет. */
const PD_NO_EMAIL = 603
const PD_CREATOR = 604

const CITY_KEY = `c${'3'.padStart(39, '0')}`

const T1 = '2025-03-01T08:00:00Z'
const T2 = '2025-04-02T09:30:00Z'
const T3 = '2025-05-03T10:45:00Z'
const T4 = '2025-06-04T11:00:00Z'
const T5 = '2025-07-05T12:15:00Z'
/** Вход в этап — раньше изменения сделки. */
const STAGE_TIME = '2025-03-15T07:20:00Z'

const pipelines = [
  { id: PIPELINE_ALPI, name: 'Школа AI', order_nr: 1, is_deleted: false },
  { id: PIPELINE_FRANCH, name: 'Франч', order_nr: 2, is_deleted: false },
  { id: PIPELINE_NO_ROUTE, name: 'Без маршруту', order_nr: 3, is_deleted: false },
]
const stages = [
  { id: 11, pipeline_id: PIPELINE_ALPI, name: 'Новий', order_nr: 1 },
  { id: 12, pipeline_id: PIPELINE_ALPI, name: 'Зустріч', order_nr: 2 },
  { id: 21, pipeline_id: PIPELINE_FRANCH, name: 'Новий', order_nr: 1 },
  { id: 22, pipeline_id: PIPELINE_FRANCH, name: 'Договір', order_nr: 2 },
  { id: 31, pipeline_id: PIPELINE_NO_ROUTE, name: 'Новий', order_nr: 1 },
]
const dealFields = [
  {
    field_name: 'Місто',
    field_code: CITY_KEY,
    field_type: 'varchar',
    options: null,
    is_custom_field: true,
    ui_visibility: {},
    important_fields: { enabled: false },
  },
]

/** Персона Pipedrive без ответственного. */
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

/** Сделка Pipedrive v2: открытая в ALPI, этап 11, ответственный PD_OWNER, время T1. */
function deal(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `Угода ${id}`,
    owner_id: PD_OWNER,
    creator_user_id: PD_CREATOR,
    person_id: 902,
    org_id: null,
    pipeline_id: PIPELINE_ALPI,
    stage_id: 11,
    value: 100,
    currency: 'UAH',
    status: 'open',
    is_deleted: false,
    is_archived: false,
    archive_time: null,
    add_time: T1,
    update_time: T1,
    stage_change_time: null,
    won_time: null,
    lost_time: null,
    close_time: null,
    expected_close_date: null,
    lost_reason: null,
    custom_fields: {},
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
]

/** Персоны 901–940; 950 и организация 851 приходят позже (PENDING_LINK). */
const persons = Array.from({ length: 40 }, (_, i) =>
  person(901 + i, i === 0 ? { org_id: 801 } : {}),
)

const openDeals = [
  deal(1001, {
    title: '  Угода Вигаданої Особи  ',
    person_id: 901,
    org_id: 801,
    stage_id: 12,
    value: 1500.5,
    currency: 'UAH',
    expected_close_date: '2026-01-15',
    add_time: T1,
    update_time: T2,
    stage_change_time: STAGE_TIME,
    custom_fields: { [CITY_KEY]: 'Київ' },
  }),
  deal(1002, {
    person_id: 901,
    org_id: 801,
    pipeline_id: PIPELINE_FRANCH,
    stage_id: 22,
    owner_id: PD_DISABLED,
    value: 300,
    currency: 'EUR',
    status: 'won',
    won_time: T2,
    close_time: T2,
    update_time: T2,
  }),
  deal(1003, {
    person_id: 902,
    value: 50,
    currency: 'USD',
    status: 'lost',
    lost_reason: 'Дорого',
    lost_time: T2,
    update_time: T2,
  }),
  deal(1004, { person_id: 903, status: 'lost', lost_reason: '', lost_time: T2, update_time: T2 }),
]
/** Архивная открытая сделка контакта, у которого в той же воронке есть живая открытая (1001). */
const archivedDeals = [
  deal(1005, {
    person_id: 901,
    is_archived: true,
    archive_time: T2,
    update_time: T2,
  }),
]

/** Поддельный Pipedrive: списки одной страницей по курсору. */
function fakePipedrive() {
  const lists: Record<string, unknown[]> = {
    '/api/v2/deals': openDeals,
    '/api/v2/deals/archived': archivedDeals,
    '/api/v2/dealFields': dealFields,
  }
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
let ctx: DealSyncContext
const users = new Map<number, SyncedUser>()

async function newProject(code: string): Promise<string> {
  const { id } = await sync.owner
    .insertInto('project')
    .values({ code, name: code })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

function syncedUser(pdId: number): SyncedUser {
  const user = users.get(pdId)
  if (!user) throw new Error(`пользователь ${pdId} не сопоставлен`)
  return user
}

/** Сделки, которые знает указатель воронок контактов (тикет 09). */
const indexedDeals = [
  ...openDeals,
  ...archivedDeals,
  // Персона 901 — и во «Франче» (1002); 905 — во «Франче» для переноса.
  deal(9_000, { person_id: 905, pipeline_id: PIPELINE_FRANCH, stage_id: 21 }),
  deal(9_001, { person_id: 905 }),
]

/** Персоны и организации — в проекты их сделок, как первичная загрузка (тикет 09). */
async function loadParties(rawPersons: unknown[], rawOrganizations: unknown[]) {
  const index = indexDeals(indexedDeals, rawPersons)
  const partyCtx = { db: sync.appDb, users, fields: new Map<string, PdField>(), labels: new Map() }
  for (const raw of rawOrganizations) {
    const id = (raw as { id: number }).id
    await upsertOrganization(
      partyCtx,
      raw,
      await projectTargets(sync.appDb, 'organization', id, index),
    )
  }
  for (const raw of rawPersons) {
    const id = (raw as { id: number }).id
    await upsertContact(partyCtx, raw, await projectTargets(sync.appDb, 'contact', id, index))
  }
}

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_deals_test')
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_ALPI, projectCode: 'alpi' })
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_FRANCH, projectCode: 'franch' })
  await syncDictionaries(sync.appDb, {
    pipelines,
    stages,
    activityTypes: [],
    products: [],
    deals: [...openDeals, ...archivedDeals],
  })

  for (const user of [
    { id: PD_OWNER, email: 'pd-601@example.test', name: 'Менеджер 601', active: true },
    { id: PD_DISABLED, email: 'pd-602@example.test', name: 'Менеджер 602', active: false },
    { id: PD_NO_EMAIL, email: null, name: 'Без email', active: true },
    { id: PD_CREATOR, email: 'pd-604@example.test', name: 'Автор 604', active: true },
  ]) {
    const synced = await upsertUser(sync.appDb, user)
    if (synced) users.set(synced.pipedriveId, synced)
  }

  const catalog = await fetchPdFields(fakePipedrive(), 'deal')
  for (const project of [alpi, franch]) {
    await syncProjectFields(
      sync.appDb,
      project,
      'deal',
      catalog,
      filledFieldKeys([...openDeals, ...archivedDeals]),
    )
  }
  ctx = { db: sync.appDb, users, fields: new Map(catalog.map((f) => [f.key, f])) }

  await loadParties(persons, organizations)
})

afterAll(async () => {
  await sync?.stop()
})

/** Копии сделки Pipedrive по проектам — служебной ролью. */
async function copies(pipedriveId: number) {
  return sync.owner
    .selectFrom('external_link')
    .select(['project_id', 'entity_id'])
    .where('entity_type', '=', 'deal')
    .where('source', '=', 'pipedrive')
    .where('external_id', '=', String(pipedriveId))
    .orderBy('project_id')
    .execute()
}

async function dealIn(pipedriveId: number, projectId: string = alpi) {
  const row = (await copies(pipedriveId)).find((c) => c.project_id === projectId)
  if (!row) throw new Error(`нет копии сделки ${pipedriveId} в проекте`)
  return dealRow(row.entity_id)
}

async function dealRow(id: string) {
  return sync.owner.selectFrom('deal').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

/** id записи CRM по ссылке Pipedrive в проекте — служебной ролью. */
async function linked(entityType: string, externalId: string | number, projectId: string) {
  const row = await sync.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', entityType)
    .where('external_id', '=', String(externalId))
    .executeTakeFirst()
  return row?.entity_id ?? null
}

/** Проблемы сделки (или другой сущности) — служебной ролью. */
async function issues(pipedriveId: number | string, entity = 'deal') {
  return sync.owner
    .selectFrom('pipedrive_issue')
    .select(['code', 'project_id', 'blocking', 'resolved_at'])
    .where('entity', '=', entity)
    .where('pipedrive_id', '=', String(pipedriveId))
    .orderBy('first_seen_at')
    .execute()
}

async function openIssues(pipedriveId: number | string, entity = 'deal') {
  return (await issues(pipedriveId, entity))
    .filter((i) => i.resolved_at === null)
    .map((i) => ({ code: i.code, project_id: i.project_id, blocking: i.blocking }))
}

async function dealCount() {
  const row = await sync.owner
    .selectFrom('deal')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow()
  return Number(row.n)
}

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())
const at = (value: string) => new Date(value).toISOString()

async function upsert(raw: unknown, override: Partial<DealSyncContext> = {}) {
  return upsertDeal({ ...ctx, ...override }, raw)
}

/** Код поля «Місто» сделок проекта — служебной ролью. */
async function cityCode(projectId: string) {
  const row = await sync.owner
    .selectFrom('field_definition')
    .select('code')
    .where('project_id', '=', projectId)
    .where('entity', '=', 'deal')
    .executeTakeFirstOrThrow()
  return row.code
}

async function stageEntries(dealId: string) {
  return sync.owner
    .selectFrom('deal_stage_entry')
    .select(['stage_id', 'entered_at'])
    .where('deal_id', '=', dealId)
    .orderBy('entered_at')
    .execute()
}

describe('преобразование', () => {
  it('статус, даты, сумма и стандартные поля, которым нет места', () => {
    const won = toDeal(deal(1, { status: 'won', won_time: null, close_time: T3, update_time: T4 }))
    expect([won.status, iso(won.wonAt), won.lostAt]).toEqual(['won', at(T3), null])
    const deleted = toDeal(deal(2, { status: 'deleted' }))
    expect(deleted.deleted).toBe(true)
    const odd = toDeal(
      deal(3, { title: 'Я'.repeat(205), value: -5, expected_close_date: '2026-02-30' }),
    )
    expect(odd.title).toHaveLength(200)
    // Символ из двух знаков на границе не делится, а отбрасывается; целое название — в «непереносимом».
    const smile = `${'Я'.repeat(199)}😀 хвіст`
    const cut = toDeal(deal(7, { title: smile }))
    expect([cut.title, cut.unmapped.title]).toEqual(['Я'.repeat(199), smile])
    expect(odd.amount).toBe(0)
    expect(odd.expectedCloseDate).toBeNull()
    expect(Object.keys(odd.unmapped).sort()).toEqual(['expected_close_date', 'title', 'value'])
    // Года 0000 у PostgreSQL нет (тикет crm-integrations-api/28).
    const zero = toDeal(deal(6, { expected_close_date: '0000-01-01' }))
    expect([zero.expectedCloseDate, zero.unmapped]).toEqual([
      null,
      { expected_close_date: '0000-01-01' },
    ])
    expect(toDeal(deal(4, { title: ' ' })).title).toBe('Pipedrive 4')
    expect(iso(toDeal(deal(5)).stageChangedAt)).toBe(at(T1))
  })

  it('запись не той формы — ошибка без данных записи', () => {
    expect(() => toDeal({ id: 1, title: 'Секретна назва', status: 'open' })).toThrow(
      /^Pipedrive deal: запись не той формы \(pipeline_id\)$/,
    )
  })
})

describe('запись', () => {
  it('открытая, выигранная, проигранная и архивная — как в Pipedrive; время из Pipedrive', async () => {
    const all = await fetchDeals(fakePipedrive())
    expect(all.map((d) => (d as { id: number }).id)).toEqual([1001, 1002, 1003, 1004, 1005])
    const writes = []
    for (const raw of all) writes.push(...(await upsert(raw)))
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([
      [alpi, 'created'],
      [franch, 'created'],
      [alpi, 'created'],
      [alpi, 'created'],
      [alpi, 'created'],
    ])

    const open = await dealIn(1001)
    expect({
      title: open.title,
      status: open.status,
      amount: open.amount,
      currency: open.currency,
      owner: open.owner_id,
      createdBy: open.created_by,
      contact: open.primary_contact_id,
      organization: open.organization_id,
      custom: open.custom,
      stage: open.stage_id,
      archived: open.archived_at,
      created: iso(open.created_at),
      updated: iso(open.updated_at),
      stageChanged: iso(open.stage_changed_at),
    }).toEqual({
      title: 'Угода Вигаданої Особи',
      status: 'open',
      amount: '1500.50',
      currency: 'UAH',
      owner: syncedUser(PD_OWNER).userId,
      createdBy: syncedUser(PD_CREATOR).userId,
      contact: await linked('contact', 901, alpi),
      organization: await linked('organization', 801, alpi),
      custom: { [await cityCode(alpi)]: 'Київ' },
      stage: await linked('stage', 12, alpi),
      archived: null,
      created: at(T1),
      updated: at(T2),
      stageChanged: at(STAGE_TIME),
    })
    const expected = await sync.owner
      .selectFrom('deal')
      .select(sql<string>`to_char(expected_close_date, 'YYYY-MM-DD')`.as('d'))
      .where('id', '=', open.id)
      .executeTakeFirstOrThrow()
    expect(expected.d).toBe('2026-01-15')

    const won = await dealIn(1002, franch)
    expect([won.status, iso(won.won_at), won.currency, won.amount]).toEqual([
      'won',
      at(T2),
      'EUR',
      '300.00',
    ])
    // Ответственный отключён в Pipedrive — отключённый участник «Франча».
    expect(won.owner_id).toBe(syncedUser(PD_DISABLED).userId)
    const member = await sync.owner
      .selectFrom('project_member')
      .select('disabled_at')
      .where('project_id', '=', franch)
      .where('user_id', '=', syncedUser(PD_DISABLED).userId)
      .executeTakeFirstOrThrow()
    expect(member.disabled_at).not.toBeNull()
    expect(won.primary_contact_id).toBe(await linked('contact', 901, franch))

    const reasonName = async (id: string | null) => {
      const row = await sync.owner
        .selectFrom('lost_reason as r')
        .innerJoin('lost_reason_group as g', 'g.id', 'r.group_id')
        .select(['g.name as group', 'r.name as reason'])
        .where('r.id', '=', id ?? '')
        .executeTakeFirstOrThrow()
      return `${row.group} / ${row.reason}`
    }
    const lost = await dealIn(1003)
    expect([lost.status, iso(lost.lost_at), lost.currency, lost.won_at]).toEqual([
      'lost',
      at(T2),
      'USD',
      null,
    ])
    expect(await reasonName(lost.lost_reason_id)).toBe(`${PIPEDRIVE_LOST_REASON_GROUP} / Дорого`)
    const noReason = await dealIn(1004)
    expect([noReason.status, noReason.lost_reason_id, noReason.lost_reason_text]).toEqual([
      'lost',
      null,
      null,
    ])
    expect(await openIssues(1004)).toEqual([])

    // Архивная открытая сделка того же контакта в той же воронке, что и открытая 1001.
    const archived = await dealIn(1005)
    expect([archived.status, iso(archived.archived_at), archived.won_at]).toEqual([
      'open',
      at(T2),
      null,
    ])
    expect(archived.primary_contact_id).toBe(open.primary_contact_id)
    expect(await openIssues(1005)).toEqual([])
  })

  it('вход в этап — время Pipedrive: у новой сделки и при смене этапа', async () => {
    const created = await dealIn(1001)
    expect(await stageEntries(created.id)).toEqual([
      { stage_id: await linked('stage', 12, alpi), entered_at: new Date(STAGE_TIME) },
    ])
    const [moved] = await upsert(
      deal(1001, { ...openDeals[0], stage_id: 11, stage_change_time: T3, update_time: T3 }),
    )
    expect(moved?.outcome).toBe('updated')
    const row = await dealIn(1001)
    expect([iso(row.stage_changed_at), iso(row.updated_at)]).toEqual([at(T3), at(T3)])
    expect(await stageEntries(created.id)).toEqual([
      { stage_id: await linked('stage', 12, alpi), entered_at: new Date(STAGE_TIME) },
      { stage_id: await linked('stage', 11, alpi), entered_at: new Date(T3) },
    ])
  })

  it('повтор — без дублей; старый update_time не перезаписывает, новый — перезаписывает', async () => {
    const before = await dealCount()
    const again = []
    for (const raw of [...openDeals, ...archivedDeals]) again.push(...(await upsert(raw)))
    expect(again.map((w) => w.outcome)).toEqual(Array(5).fill('unchanged'))
    expect(await dealCount()).toBe(before)
    // 1001 уже в версии T3 (смена этапа): версия T2 её не возвращает.
    const row = await dealIn(1001)
    expect([row.stage_id, iso(row.updated_at)]).toEqual([await linked('stage', 11, alpi), at(T3)])

    const [newer] = await upsert(deal(1003, { ...openDeals[2], value: 75, update_time: T4 }))
    expect(newer?.outcome).toBe('updated')
    expect((await dealIn(1003)).amount).toBe('75.00')
    expect(await copies(1003)).toHaveLength(1)
  })

  it('даты, правленые в CRM, — как другие поля: старая версия Pipedrive их не трогает, новая перезаписывает (тикет crm-deals/28)', async () => {
    const won = { person_id: 938, status: 'won', won_time: T1, close_time: T1 }
    await upsert(deal(1190, { ...won, update_time: T2 }))
    const { id } = await dealIn(1190)
    // Правка в CRM: название и даты, `updated_at` — позже версии T3.
    await sync.owner
      .updateTable('deal')
      .set({ title: 'Правка CRM', created_at: T2, won_at: T3, updated_at: T4 })
      .where('id', '=', id)
      .execute()
    const now = async () => {
      const row = await dealIn(1190)
      return [row.title, iso(row.created_at), iso(row.won_at)]
    }
    await upsert(deal(1190, { ...won, update_time: T3 }))
    expect(await now()).toEqual(['Правка CRM', at(T2), at(T3)])
    await upsert(deal(1190, { ...won, update_time: T5 }))
    expect(await now()).toEqual(['Угода 1190', at(T1), at(T1)])
  })

  it('открытые сделки контакта в воронке пишутся открытыми все, в любом порядке версий и рядом со сделкой CRM; проблем нет (тикет crm-deals/17)', async () => {
    const { id: crmDeal } = await sync.owner
      .insertInto('deal')
      .values({
        project_id: alpi,
        title: 'Угода CRM',
        pipeline_id: (await linked('pipeline', PIPELINE_ALPI, alpi)) ?? '',
        stage_id: (await linked('stage', 11, alpi)) ?? '',
        primary_contact_id: (await linked('contact', 910, alpi)) ?? '',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    // Старше, младше и с тем же временем, что у уже записанной; одна — в архиве Pipedrive.
    const versions: [number, string][] = [
      [1011, T2],
      [1010, T1],
      [1013, T3],
      [1012, T3],
    ]
    for (const [id, update_time] of versions) {
      const [write] = await upsert(deal(id, { person_id: 910, update_time }))
      expect(write?.outcome).toBe('created')
    }
    const [archived] = await upsert(
      deal(1014, { person_id: 910, update_time: T3, is_archived: true, archive_time: T3 }),
    )
    expect(archived?.outcome).toBe('created')

    for (const [id, version] of versions) {
      const row = await dealIn(id)
      expect([row.status, row.archived_at, iso(row.updated_at)]).toEqual([
        'open',
        null,
        at(version),
      ])
      expect(await openIssues(id)).toEqual([])
    }
    const old = await dealIn(1014)
    expect([old.status, iso(old.archived_at), old.won_at]).toEqual(['open', at(T3), null])
    const crm = await dealRow(crmDeal)
    expect([crm.status, crm.archived_at]).toEqual(['open', null])

    // Повтор той же версии ничего не меняет.
    const [same] = await upsert(deal(1010, { person_id: 910, update_time: T1 }))
    expect(same?.outcome).toBe('unchanged')
  })

  it('открытая сделка осталась на контакте в корзине (объединение до тикета crm-deals/17) — та же версия ставит победителя и оставляет открытыми обе', async () => {
    await upsert(deal(1015, { person_id: 911, update_time: T2 }))
    await upsert(deal(1016, { person_id: 912, update_time: T1 }))
    // Прежнее объединение персоны 912 в 911: ссылка — у победителя, контакт — в корзине.
    const [winner, loser] = [
      (await linked('contact', 911, alpi)) ?? '',
      (await linked('contact', 912, alpi)) ?? '',
    ]
    await sync.owner
      .updateTable('external_link')
      .set({ entity_id: winner })
      .where('project_id', '=', alpi)
      .where('entity_type', '=', 'contact')
      .where('external_id', '=', '912')
      .execute()
    await sync.owner
      .updateTable('contact')
      .set({ deleted_at: sql`now()` })
      .where('id', '=', loser)
      .execute()

    const [again] = await upsert(deal(1016, { person_id: 911, update_time: T1 }))
    expect(again?.outcome).toBe('updated')
    for (const id of [1015, 1016]) {
      const row = await dealIn(id)
      expect([row.primary_contact_id, row.status, row.archived_at]).toEqual([winner, 'open', null])
      expect(await openIssues(id)).toEqual([])
    }
  })

  it('валюта PLN, воронка без маршрута — проблемы, строк нет', async () => {
    const before = await dealCount()
    const [pln] = await upsert(deal(1021, { person_id: 913, currency: 'PLN' }))
    const [noRoute] = await upsert(
      deal(1022, { person_id: 914, pipeline_id: PIPELINE_NO_ROUTE, stage_id: 31 }),
    )
    expect([pln?.outcome, noRoute?.outcome]).toEqual(['blocked', 'blocked'])
    expect(noRoute?.projectId).toBeNull()
    expect(await dealCount()).toBe(before)
    expect(await openIssues(1021)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: alpi, blocking: true },
    ])
    expect(await openIssues(1022)).toEqual([{ code: 'NO_ROUTE', project_id: null, blocking: true }])
    // Исправили в Pipedrive — пишется, проблема снята.
    const [fixed] = await upsert(deal(1021, { person_id: 913, currency: 'EUR', update_time: T2 }))
    expect(fixed?.outcome).toBe('created')
    expect(await openIssues(1021)).toEqual([])
  })

  it('прежняя версия сделки при новой ошибке не меняется', async () => {
    const before = await dealIn(1003)
    for (const broken of [
      deal(1003, { ...openDeals[2], value: 999, currency: 'PLN', update_time: T5 }),
      deal(1003, { ...openDeals[2], value: 999, person_id: 950, update_time: T5 }),
      deal(1003, { ...openDeals[2], value: 999, owner_id: PD_NO_EMAIL, update_time: T5 }),
    ]) {
      const [write] = await upsert(broken)
      expect(write).toEqual({ projectId: alpi, id: before.id, outcome: 'blocked' })
      expect(await dealIn(1003)).toEqual(before)
    }
    expect(await openIssues(PD_NO_EMAIL, 'user')).toEqual([
      { code: 'UNKNOWN_USER', project_id: null, blocking: true },
    ])
    // Следующая запись прошла — проблемы сделки сняты.
    await upsert(deal(1003, { ...openDeals[2], value: 999, update_time: T5 }))
    expect((await dealIn(1003)).amount).toBe('999.00')
    expect(await openIssues(1003)).toEqual([])
  })

  describe('контакт сделки (тикет 35)', () => {
    const contactCount = async () => {
      const row = await sync.owner
        .selectFrom('contact')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirstOrThrow()
      return Number(row.n)
    }
    const contactOf = async (id: number) => {
      const row = await dealIn(id)
      return [row.primary_contact_id, row.trashed_contact_id]
    }

    it('без персоны — сделка без контакта; персону добавили — контакт стоит, убрали — снят', async () => {
      const contacts = await contactCount()
      const [created] = await upsert(deal(1030, { person_id: null }))
      expect(created?.outcome).toBe('created')
      expect(await contactOf(1030)).toEqual([null, null])
      expect([await openIssues(1030), await contactCount()]).toEqual([[], contacts])
      expect((await upsert(deal(1030, { person_id: null })))[0]?.outcome).toBe('unchanged')

      const contact = await linked('contact', 915, alpi)
      await upsert(deal(1030, { person_id: 915, update_time: T2 }))
      expect(await contactOf(1030)).toEqual([contact, null])
      await upsert(deal(1030, { person_id: null, update_time: T3 }))
      expect(await contactOf(1030)).toEqual([null, null])
      expect(await copies(1030)).toHaveLength(1)
    })

    it('персоны ещё нет в CRM — PENDING_LINK и прежний контакт, а не пустой', async () => {
      await upsert(deal(1031, { person_id: 916 }))
      const [write] = await upsert(deal(1031, { person_id: 959, update_time: T2 }))
      expect(write?.outcome).toBe('blocked')
      expect(await contactOf(1031)).toEqual([await linked('contact', 916, alpi), null])
      expect(await openIssues(1031)).toEqual([
        { code: 'PENDING_LINK', project_id: alpi, blocking: true },
      ])
    })

    it('контакт удалил пользователь CRM, оставив сделку, — сделке он не возвращается', async () => {
      await upsert(deal(1032, { person_id: 917 }))
      const contact = (await linked('contact', 917, alpi)) ?? ''
      // Как удаление контакта с keep (deals/dependents.ts).
      await sync.owner
        .updateTable('deal')
        .set({ primary_contact_id: null, trashed_contact_id: contact })
        .where('id', '=', (await dealIn(1032)).id)
        .execute()
      const setDeleted = (deleted_at: Date | null) =>
        sync.owner
          .updateTable('contact')
          .set({ deleted_at, deleted_by: deleted_at && sync.userId })
          .where('id', '=', contact)
          .execute()
      await setDeleted(new Date())
      const [write] = await upsert(deal(1032, { person_id: 917, value: 7, update_time: T2 }))
      expect(write?.outcome).toBe('updated')
      expect(await contactOf(1032)).toEqual([null, contact])
      expect(await openIssues(1032)).toEqual([])
      // Новая версия персоны вернула контакт из корзины — сделка всё равно без него.
      await setDeleted(null)
      await upsert(deal(1032, { person_id: 917, value: 8, update_time: T3 }))
      expect(await contactOf(1032)).toEqual([null, contact])
      // Другая персона — уже новая связь.
      await upsert(deal(1032, { person_id: 918, update_time: T4 }))
      expect(await contactOf(1032)).toEqual([await linked('contact', 918, alpi), null])
    })
  })

  /** Правки людей в журнале: id строк. */
  const edits: string[] = []
  const logEdit = async (type: 'deal' | 'contact', id: string, field: string, after: unknown) => {
    const row = await sync.owner
      .insertInto('change_log')
      .values({
        project_id: alpi,
        actor_id: sync.userId,
        entity_type: type,
        entity_id: id,
        field,
        after: JSON.stringify(after),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    edits.push(row.id)
  }

  describe('проигрыш без причины (тикет 35)', () => {
    const lost = (id: number, extra: Record<string, unknown> = {}) =>
      deal(id, { person_id: 919, status: 'lost', lost_time: T1, ...extra })
    const reasonOf = async (id: number) => {
      const row = await dealIn(id)
      return [row.lost_reason_id, row.lost_reason_text, row.lost_comment]
    }
    /** Человек меняет поля проигрыша в CRM: строки журнала — как у сервиса сделок. */
    const edit = async (
      id: number,
      set: { reason?: string | null; text?: string; note?: string },
    ) => {
      const { id: dealId } = await dealIn(id)
      await sync.owner
        .updateTable('deal')
        .set({
          ...('reason' in set ? { lost_reason_id: set.reason ?? null } : {}),
          ...(set.text ? { lost_reason_text: set.text } : {}),
          ...(set.note ? { lost_comment: set.note } : {}),
        })
        .where('id', '=', dealId)
        .execute()
      const changes = [
        ['lostReasonId', set.reason],
        ['lostReasonText', set.text],
        ['lostComment', set.note],
      ] as const
      for (const [field, after] of changes) {
        if (after === undefined) continue
        await logEdit('deal', dealId, field, after)
      }
    }

    it('«Без причини» прежней загрузки снимает повтор той же версии; причина из Pipedrive остаётся', async () => {
      await upsert(lost(1095))
      await upsert(lost(1096, { lost_reason: 'Дорого' }))
      await oldNoReason(sync.owner, alpi, 1095)
      const kept = await reasonOf(1096)
      expect((await upsert(lost(1095)))[0]?.outcome).toBe('unchanged')
      expect((await upsert(lost(1096, { lost_reason: 'Дорого' })))[0]?.outcome).toBe('unchanged')
      expect(await reasonOf(1095)).toEqual([null, null, null])
      expect(kept[0]).not.toBeNull()
      expect(await reasonOf(1096)).toEqual(kept)
    })

    it('причину поставил человек — пустая причина Pipedrive её не снимает, непустая заменяет', async () => {
      const chosen = await linked('lost_reason', 'Дорого', alpi)
      await upsert(lost(1097))
      const none = await oldNoReason(sync.owner, alpi, 1097)
      await edit(1097, { reason: chosen, note: 'Подзвонити восени' })
      await upsert(lost(1097, { value: 5, update_time: T2 }))
      expect(await reasonOf(1097)).toEqual([chosen, null, 'Подзвонити восени'])
      // «Без причини» выбрал сам человек.
      await edit(1097, { reason: none })
      await upsert(lost(1097, { value: 5, update_time: T2 }))
      expect((await reasonOf(1097))[0]).toBe(none)

      await upsert(lost(1098))
      await edit(1098, { text: 'Своя причина' })
      await upsert(lost(1098, { value: 5, update_time: T2 }))
      expect(await reasonOf(1098)).toEqual([null, 'Своя причина', null])
      await upsert(lost(1098, { lost_reason: 'Дорого', update_time: T3 }))
      expect(await reasonOf(1098)).toEqual([chosen, null, null])
      await upsert(deal(1098, { person_id: 919, update_time: T4 }))
      expect(await reasonOf(1098)).toEqual([null, null, null])
    })
  })

  it('контакт и организация ещё не пришли — PENDING_LINK; пришли — та же версия досвязывается', async () => {
    const [noPerson] = await upsert(deal(1040, { person_id: 950 }))
    expect(noPerson?.outcome).toBe('blocked')
    expect(await openIssues(1040)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: true },
    ])
    const [noOrg] = await upsert(deal(1041, { person_id: 916, org_id: 851 }))
    expect(noOrg?.outcome).toBe('created')
    expect((await dealIn(1041)).organization_id).toBeNull()
    expect(await openIssues(1041)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: false },
    ])

    await loadParties([person(950)], [{ ...organizations[0], id: 851, name: 'ТОВ Пізніша' }])
    const [linkedPerson] = await upsert(deal(1040, { person_id: 950 }))
    expect(linkedPerson?.outcome).toBe('created')
    expect(await openIssues(1040)).toEqual([])
    const [linkedOrg] = await upsert(deal(1041, { person_id: 916, org_id: 851 }))
    expect(linkedOrg?.outcome).toBe('unchanged')
    expect((await dealIn(1041)).organization_id).toBe(await linked('organization', 851, alpi))
    expect(await openIssues(1041)).toEqual([])
  })

  it('причины проигрыша или этапа нет в справочниках — PENDING_LINK блокирующая, строк нет', async () => {
    const [reason] = await upsert(
      deal(1042, { person_id: 923, status: 'lost', lost_reason: 'Невідома', lost_time: T1 }),
    )
    const [stage] = await upsert(deal(1043, { person_id: 924, stage_id: 99 }))
    expect([reason?.outcome, stage?.outcome]).toEqual(['blocked', 'blocked'])
    expect(await copies(1042)).toEqual([])
    expect(await copies(1043)).toEqual([])
    for (const id of [1042, 1043]) {
      expect(await openIssues(id)).toEqual([
        { code: 'PENDING_LINK', project_id: alpi, blocking: true },
      ])
    }
  })

  it('воронка другого проекта — старая в корзине, новая создана; старая версия не возвращает', async () => {
    await upsert(deal(1050, { person_id: 905, status: 'won', won_time: T1 }))
    const old = await dealIn(1050, alpi)
    const writes = await upsert(
      deal(1050, {
        person_id: 905,
        status: 'won',
        won_time: T1,
        pipeline_id: PIPELINE_FRANCH,
        stage_id: 21,
        update_time: T2,
      }),
    )
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([
      [franch, 'created'],
      [alpi, 'trashed'],
    ])
    const moved = await dealIn(1050, franch)
    expect(moved.primary_contact_id).toBe(await linked('contact', 905, franch))
    const trashed = await dealRow(old.id)
    expect(trashed.deleted_at).not.toBeNull()
    expect(iso(trashed.updated_at)).toBe(at(T2))
    const links = await copies(1050)
    expect(links).toHaveLength(2)
    expect(links).toEqual(
      expect.arrayContaining([
        { project_id: alpi, entity_id: old.id },
        { project_id: franch, entity_id: moved.id },
      ]),
    )
    // Опоздавшая старая версия (воронка ALPI) — ничего не пишет.
    const [stale] = await upsert(deal(1050, { person_id: 905, status: 'won', won_time: T1 }))
    expect(stale?.outcome).toBe('unchanged')
    expect((await dealRow(old.id)).deleted_at).not.toBeNull()
    expect((await dealRow(moved.id)).deleted_at).toBeNull()
    // Вернули в ALPI — копия ALPI из корзины, копия «Франча» в корзину.
    const back = await upsert(deal(1050, { person_id: 905, status: 'won', update_time: T3 }))
    expect(back.map((w) => [w.projectId, w.outcome])).toEqual([
      [alpi, 'updated'],
      [franch, 'trashed'],
    ])
    expect((await dealRow(old.id)).deleted_at).toBeNull()
    expect((await dealRow(moved.id)).deleted_at).not.toBeNull()

    // Первой пришла новая версия во «Франче»; опоздавшая старая (воронка ALPI) копию в ALPI
    // не заводит — иначе живых копий было бы две.
    await upsert(
      deal(1051, { person_id: 905, pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T2 }),
    )
    const [late] = await upsert(deal(1051, { person_id: 905, status: 'won', won_time: T1 }))
    expect(late).toEqual({ projectId: alpi, id: null, outcome: 'unchanged' })
    expect(await copies(1051)).toEqual([
      { project_id: franch, entity_id: (await dealIn(1051, franch)).id },
    ])
  })

  it('удалена в Pipedrive — в корзину с update_time; старая живая версия не возвращает, новая возвращает; проблемы сняты', async () => {
    await upsert(deal(1060, { person_id: 917 }))
    await upsert(deal(1060, { person_id: 917, currency: 'PLN', update_time: T2 }))
    expect(await openIssues(1060)).toHaveLength(1)
    const id = (await dealIn(1060)).id
    const [deleted] = await upsert(
      deal(1060, { person_id: 917, is_deleted: true, update_time: T3 }),
    )
    expect(deleted).toEqual({ projectId: alpi, id, outcome: 'trashed' })
    let row = await dealRow(id)
    expect([row.deleted_at === null, row.deleted_by, iso(row.updated_at)]).toEqual([
      false,
      null,
      at(T3),
    ])
    expect(await openIssues(1060)).toEqual([])
    const [stale] = await upsert(deal(1060, { person_id: 917, update_time: T2 }))
    expect(stale?.outcome).toBe('unchanged')
    expect((await dealRow(id)).deleted_at).not.toBeNull()
    const [restored] = await upsert(
      deal(1060, { person_id: 917, status: 'won', won_time: T4, update_time: T4 }),
    )
    expect(restored).toEqual({ projectId: alpi, id, outcome: 'updated' })
    row = await dealRow(id)
    expect([row.deleted_at, row.status]).toEqual([null, 'won'])

    // Удалена, копии нет (была заблокирована) — проблема снята.
    await upsert(deal(1062, { person_id: 918, currency: 'PLN' }))
    const [skipped] = await upsert(
      deal(1062, { person_id: 918, status: 'deleted', update_time: T2 }),
    )
    expect(skipped).toEqual({ projectId: alpi, id: null, outcome: 'skipped' })
    expect(await openIssues(1062)).toEqual([])
  })

  it('mergeLinked — ссылки проигравшей у победителя, проигравшая в корзине; повтор ничего не меняет', async () => {
    await upsert(deal(1070, { person_id: 919, status: 'won', won_time: T1 }))
    await upsert(deal(1071, { person_id: 919, status: 'won', won_time: T1 }))
    const winner = await dealIn(1070)
    const loser = await dealIn(1071)
    await mergeLinked(sync.appDb, 1071, 1070)
    expect(await copies(1071)).toEqual([{ project_id: alpi, entity_id: winner.id }])
    expect((await dealRow(loser.id)).deleted_at).not.toBeNull()
    expect((await dealRow(winner.id)).deleted_at).toBeNull()
    await mergeLinked(sync.appDb, 1071, 1070)
    expect(await copies(1071)).toEqual([{ project_id: alpi, entity_id: winner.id }])
  })

  it('удаление проигравшего после объединения не трогает живую копию победителя', async () => {
    await upsert(deal(1080, { person_id: 920, status: 'won', won_time: T1 }))
    await upsert(deal(1081, { person_id: 920, status: 'won', won_time: T1 }))
    const winner = await dealIn(1080)
    await mergeLinked(sync.appDb, 1081, 1080)
    // Ночная сверка (trashLinked).
    expect(await trashLinked(sync.appDb, 1081)).toEqual([])
    expect((await dealRow(winner.id)).deleted_at).toBeNull()
    expect(await copies(1081)).toEqual([])

    // is_deleted проигравшего в обычной записи.
    await upsert(deal(1082, { person_id: 920, status: 'won', won_time: T1 }))
    await upsert(deal(1083, { person_id: 920, status: 'won', won_time: T1 }))
    const winner2 = await dealIn(1082)
    await mergeLinked(sync.appDb, 1083, 1082)
    const [write] = await upsert(
      deal(1083, { person_id: 920, status: 'won', is_deleted: true, update_time: T3 }),
    )
    expect(write).toEqual({ projectId: alpi, id: winner2.id, outcome: 'unlinked' })
    expect((await dealRow(winner2.id)).deleted_at).toBeNull()
    expect(await copies(1083)).toEqual([])
  })

  it('победитель удалён раньше проигравшего и восстановлен — одна живая копия', async () => {
    await upsert(deal(1090, { person_id: 921, status: 'won', won_time: T1 }))
    await upsert(deal(1091, { person_id: 921, status: 'won', won_time: T1 }))
    const winner = await dealIn(1090)
    await mergeLinked(sync.appDb, 1091, 1090)
    await upsert(deal(1090, { person_id: 921, status: 'deleted', update_time: T3 }))
    expect((await dealRow(winner.id)).deleted_at).not.toBeNull()
    expect(await copies(1091)).toEqual([])
    const [restored] = await upsert(
      deal(1090, { person_id: 921, status: 'won', won_time: T1, update_time: T4 }),
    )
    expect(restored?.id).toBe(winner.id)
    expect((await dealRow(winner.id)).deleted_at).toBeNull()
    expect(await copies(1090)).toEqual([{ project_id: alpi, entity_id: winner.id }])
    expect(await trashLinked(sync.appDb, 1091)).toEqual([])
    expect((await dealRow(winner.id)).deleted_at).toBeNull()

    // Копии победителя в проекте не было: копия проигравшей стала его копией, удаление
    // победителя кладёт её в корзину.
    await upsert(deal(1101, { person_id: 905, status: 'won', pipeline_id: 2, stage_id: 21 }))
    const copy = await dealIn(1101, franch)
    await mergeLinked(sync.appDb, 1101, 1100)
    expect(await copies(1100)).toEqual([{ project_id: franch, entity_id: copy.id }])
    expect(await trashLinked(sync.appDb, 1101)).toEqual([])
    expect(await trashLinked(sync.appDb, 1100, new Date(T3))).toEqual([franch])
    const row = await dealRow(copy.id)
    expect([row.deleted_at === null, iso(row.updated_at)]).toEqual([false, at(T3)])
  })

  it('проблемы сделки в проекте без копии закрываются: перенос после UNKNOWN_CURRENCY, удаление после PENDING_LINK; при переносе — и в проекте старой копии', async () => {
    // Валюта PLN в ALPI — копии нет; сделку перенесли во «Франч» с EUR.
    await upsert(deal(1150, { person_id: 905, currency: 'PLN', status: 'won', won_time: T1 }))
    expect(await openIssues(1150)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: alpi, blocking: true },
    ])
    const [moved] = await upsert(
      deal(1150, {
        person_id: 905,
        currency: 'EUR',
        status: 'won',
        won_time: T1,
        pipeline_id: PIPELINE_FRANCH,
        stage_id: 21,
        update_time: T2,
      }),
    )
    expect(moved?.outcome).toBe('created')
    expect(await openIssues(1150)).toEqual([])

    // Контакт не пришёл в ALPI — копии нет; сделку удалили уже из воронки «Франча».
    await upsert(deal(1151, { person_id: 951 }))
    expect(await openIssues(1151)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: true },
    ])
    const writes = await upsert(
      deal(1151, {
        person_id: 951,
        pipeline_id: PIPELINE_FRANCH,
        stage_id: 21,
        status: 'deleted',
        update_time: T2,
      }),
    )
    expect(writes).toEqual([{ projectId: franch, id: null, outcome: 'skipped' }])
    expect(await openIssues(1151)).toEqual([])

    // Копия в ALPI без организации (PENDING_LINK не блокирующая) — перенос её закрывает.
    await upsert(deal(1152, { person_id: 905, org_id: 852, status: 'won', won_time: T1 }))
    expect(await openIssues(1152)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: false },
    ])
    await upsert(
      deal(1152, {
        person_id: 905,
        status: 'won',
        won_time: T1,
        pipeline_id: PIPELINE_FRANCH,
        stage_id: 21,
        update_time: T2,
      }),
    )
    expect(await openIssues(1152)).toEqual([])
  })

  it('прерванный перенос: старая копия снова жива — повтор той же версии кладёт её в корзину', async () => {
    const won = { person_id: 905, status: 'won', won_time: T1 }
    await upsert(deal(1153, won))
    const old = await dealIn(1153, alpi)
    const moved = { ...won, pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T2 }
    await upsert(deal(1153, moved))
    expect((await dealRow(old.id)).deleted_at).not.toBeNull()
    // Шаг корзины старого проекта не прошёл (так его воспроизводит служебная роль).
    await sync.owner
      .updateTable('deal')
      .set({ deleted_at: null })
      .where('id', '=', old.id)
      .execute()
    const writes = await upsert(deal(1153, moved))
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([
      [franch, 'unchanged'],
      [alpi, 'trashed'],
    ])
    expect((await dealRow(old.id)).deleted_at).not.toBeNull()
    expect((await dealIn(1153, franch)).deleted_at).toBeNull()
  })

  it('та же версия досвязывает организацию, более старая — нет', async () => {
    await upsert(deal(1154, { person_id: 926, status: 'won', won_time: T1, update_time: T3 }))
    const [older] = await upsert(
      deal(1154, { person_id: 926, org_id: 801, status: 'won', won_time: T1, update_time: T2 }),
    )
    expect(older?.outcome).toBe('unchanged')
    expect((await dealIn(1154)).organization_id).toBeNull()
  })

  describe('контакты-заглушки прежней загрузки (тикет 35)', () => {
    /** Сделка без персоны с заглушкой прежней загрузки; возвращает id заглушки. */
    const withStub = async (id: number, extra: Record<string, unknown> = {}) => {
      await upsert(deal(id, { person_id: null, ...extra }))
      return oldStub(sync.owner, alpi, id)
    }
    const isLive = async (contactId: string) => {
      const row = await sync.owner
        .selectFrom('contact')
        .select('deleted_at')
        .where('id', '=', contactId)
        .executeTakeFirstOrThrow()
      return row.deleted_at === null
    }
    const rename = async (contactId: string) => {
      await sync.owner
        .updateTable('contact')
        .set({ first_name: 'Ірина' })
        .where('id', '=', contactId)
        .execute()
      await logEdit('contact', contactId, 'firstName', 'Ірина')
    }

    it('нетронутая — в корзину, сделка без контакта: и той же версией, и новой', async () => {
      const [same, newer] = [await withStub(1160), await withStub(1161)]
      expect((await upsert(deal(1160, { person_id: null })))[0]?.outcome).toBe('unchanged')
      await upsert(deal(1161, { person_id: null, update_time: T2 }))
      for (const [id, stub] of [
        [1160, same],
        [1161, newer],
      ] as const) {
        expect([(await dealIn(id)).primary_contact_id, await isLive(stub)]).toEqual([null, false])
      }
    })

    it('уходит в корзину и со сделкой: удаление, перенос, проигрыш объединения, копия у победителя', async () => {
      const [gone, moved, loser, kept] = [
        await withStub(1162),
        await withStub(1163),
        await withStub(1164),
        await withStub(1330),
      ]
      await upsert(deal(1162, { person_id: null, status: 'deleted', update_time: T2 }))
      const franchStage = { pipeline_id: PIPELINE_FRANCH, stage_id: 21 }
      await upsert(deal(1163, { person_id: null, ...franchStage, update_time: T2 }))
      expect((await dealIn(1163, franch)).primary_contact_id).toBeNull()
      await upsert(deal(1165, { person_id: 927, status: 'won', won_time: T1 }))
      await mergeLinked(sync.appDb, 1164, 1165)
      // Копии победителя в проекте нет — копия проигравшей с её заглушкой становится его копией.
      await mergeLinked(sync.appDb, 1330, 1331)
      expect(await Promise.all([gone, moved, loser, kept].map(isLive))).toEqual([
        false,
        false,
        false,
        true,
      ])
      expect(await trashLinked(sync.appDb, 1331, new Date(T2))).toEqual([alpi])
      expect(await isLive(kept)).toBe(false)
    })

    it('сделку раньше убрал в корзину пользователь CRM, потом её удалили в Pipedrive — заглушка в корзине', async () => {
      const stub = await withStub(1320)
      await sync.owner
        .updateTable('deal')
        .set({ deleted_at: sql`now()` })
        .where('id', '=', (await dealIn(1320)).id)
        .execute()
      await upsert(deal(1320, { person_id: null, status: 'deleted', update_time: T2 }))
      expect(await isLive(stub)).toBe(false)
    })

    it('правленую загрузка не трогает; персона появилась — контакт сделки её, заглушка цела', async () => {
      const stub = await withStub(1166)
      await rename(stub)
      await upsert(deal(1166, { person_id: null }))
      await upsert(deal(1166, { person_id: null, update_time: T2 }))
      expect([(await dealIn(1166)).primary_contact_id, await isLive(stub)]).toEqual([stub, true])
      await upsert(deal(1166, { person_id: 928, update_time: T3 }))
      expect((await dealIn(1166)).primary_contact_id).toBe(await linked('contact', 928, alpi))
      expect(await isLive(stub)).toBe(true)
    })

    /** Что человек привязал к заглушке: `contact_id` — она. */
    const attach: Record<string, (contact_id: string) => Promise<unknown>> = {
      заметку: (contact_id) =>
        sync.owner
          .insertInto('note')
          .values({ project_id: alpi, contact_id, text: 'Дзвонила', author_id: sync.userId })
          .execute(),
      файл: (contact_id) =>
        sync.owner
          .insertInto('file')
          .values({
            id: randomUUID(),
            project_id: alpi,
            contact_id,
            name: 'договір.pdf',
            content_type: 'application/pdf',
            size: 10,
            storage_key: `${alpi}/${contact_id}`,
            author_id: sync.userId,
          })
          .execute(),
      задачу: async (contact_id) => {
        const type = await sync.owner
          .insertInto('task_type')
          .values({ project_id: alpi, name: 'Заглушка', icon: 'call' })
          .returning('id')
          .executeTakeFirstOrThrow()
        const task = await sync.owner
          .insertInto('task')
          .values({
            project_id: alpi,
            type_id: type.id,
            subject: 'Передзвонити',
            owner_id: (await dealIn(1166)).owner_id ?? '',
            busy: 'busy',
            created_by: sync.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        await sync.owner
          .insertInto('task_contact')
          .values({ project_id: alpi, task_id: task.id, contact_id })
          .execute()
      },
      участие: async (contact_id) =>
        sync.owner
          .insertInto('deal_participant')
          .values({ project_id: alpi, deal_id: (await dealIn(1166)).id, contact_id })
          .execute(),
      заявку: async (contact_id) => {
        const source = await sync.owner
          .insertInto('intake_source')
          .values({
            project_id: alpi,
            name: 'Вебінари',
            pipeline_id: (await linked('pipeline', PIPELINE_ALPI, alpi)) ?? '',
            key_hash: 'e'.repeat(64),
            key_prefix: 'alpi_src_s35',
            created_by: sync.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        await sync.owner
          .insertInto('registration')
          .values({
            project_id: alpi,
            intake_source_id: source.id,
            event_id: 'podiya-35',
            contact_id,
            deal_id: null,
          })
          .execute()
      },
      'сделку CRM': async (primary_contact_id) =>
        sync.owner
          .insertInto('deal')
          .values({
            project_id: alpi,
            title: 'Угода CRM',
            pipeline_id: (await linked('pipeline', PIPELINE_ALPI, alpi)) ?? '',
            stage_id: (await linked('stage', 11, alpi)) ?? '',
            primary_contact_id,
          })
          .execute(),
    }
    it.each(Object.keys(attach).map((what, i) => [what, 1400 + i] as const))(
      'к заглушке привязали %s — она тоже правленая (сделка %i)',
      async (what, id) => {
        const stub = await withStub(id)
        await attach[what]?.(stub)
        await upsert(deal(id, { person_id: null }))
        expect([(await dealIn(id)).primary_contact_id, await isLive(stub)]).toEqual([stub, true])
      },
    )

    it('заглушку поставили контактом другой сделки из Pipedrive — ни одна не остаётся на удалённом контакте', async () => {
      const stub = await withStub(1410)
      await upsert(deal(1411, { person_id: null }))
      const setContact = (id: string, primary_contact_id: string | null) =>
        sync.owner.updateTable('deal').set({ primary_contact_id }).where('id', '=', id).execute()
      const [own, other] = [(await dealIn(1410)).id, (await dealIn(1411)).id]
      await setContact(other, stub)
      const contacts = async () => [
        (await dealIn(1410)).primary_contact_id,
        (await dealIn(1411)).primary_contact_id,
        await isLive(stub),
      ]
      for (const update_time of [T1, T2]) {
        for (const id of [1410, 1411]) await upsert(deal(id, { person_id: null, update_time }))
        expect(await contacts()).toEqual([stub, stub, true])
      }
      // У своей сделки её сняли — у другой она остаётся: её поставил человек.
      await setContact(own, null)
      for (const id of [1410, 1411]) await upsert(deal(id, { person_id: null, update_time: T2 }))
      expect(await contacts()).toEqual([null, stub, true])
      // У другой появилась персона, а своя ещё держит нетронутую заглушку — заглушка жива до её записи.
      await setContact(own, stub)
      await upsert(deal(1411, { person_id: 928, update_time: T3 }))
      expect(await contacts()).toEqual([stub, await linked('contact', 928, alpi), true])
      await upsert(deal(1410, { person_id: null, update_time: T2 }))
      expect(await contacts()).toEqual([null, await linked('contact', 928, alpi), false])
    })
  })

  it('копия контакта в корзине — не связь: PENDING_LINK, сделки нет', async () => {
    await sync.owner
      .updateTable('contact')
      .set({ deleted_at: sql`now()` })
      .where('id', '=', (await linked('contact', 929, alpi)) ?? '')
      .execute()
    const [write] = await upsert(deal(1180, { person_id: 929 }))
    expect(write?.outcome).toBe('blocked')
    expect(await copies(1180)).toEqual([])
    expect(await openIssues(1180)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: true },
    ])
  })

  it('удаление старше копии — копия жива', async () => {
    await upsert(deal(1191, { person_id: 926, status: 'won', won_time: T1, update_time: T3 }))
    const id = (await dealIn(1191)).id
    const writes = await upsert(deal(1191, { person_id: 926, status: 'deleted', update_time: T2 }))
    expect(writes).toEqual([{ projectId: alpi, id, outcome: 'unchanged' }])
    expect((await dealRow(id)).deleted_at).toBeNull()
  })

  it('строка pipedrive_unmapped сделки переживает очистку корзины (тикет 28): создание и перенос', async () => {
    const extra = { title: 'Ю'.repeat(205), custom_fields: { [`c${'9'.padStart(39, '0')}`]: 'x' } }
    await upsert(deal(1210, { person_id: 933, ...extra }))
    const won = { person_id: 905, status: 'won', won_time: T1, ...extra }
    await upsert(deal(1211, won))
    await upsert(
      deal(1211, { ...won, pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T2 }),
    )
    const unmapped = async () =>
      (
        await sync.owner
          .selectFrom('pipedrive_unmapped')
          .select(['project_id', 'entity_id', 'data'])
          .where('entity_type', '=', 'deal')
          .where('entity_id', 'in', ['1210', '1211'])
          .execute()
      )
        .map(
          (r) =>
            `${r.project_id === alpi ? 'alpi' : 'franch'}:${r.entity_id}:${Object.keys(r.data).sort().join(',')}`,
        )
        .sort()
    const before = await unmapped()
    expect(before).toEqual([
      'alpi:1210:custom_fields,standard_fields',
      'alpi:1211:custom_fields,standard_fields',
      'franch:1211:custom_fields,standard_fields',
    ])
    for (const project of [alpi, franch]) {
      const deleted = await purgeProjectTrash(sync.appDb, project, TRASH_PURGERS)
      expect(deleted).toHaveProperty(PIPEDRIVE_UNMAPPED_PURGE)
    }
    expect(await unmapped()).toEqual(before)
  })

  it('значение поля без места в CRM — UNMAPPED_FIELD (не блокирующая) в проекте записанной сделки', async () => {
    const key = `u${'3'.padStart(39, '0')}`
    const [write] = await upsert(
      deal(1215, { person_id: 905, status: 'won', won_time: T1, custom_fields: { [key]: 'x' } }),
    )
    expect(write?.outcome).toBe('created')
    expect(await issues(key, 'deal_field')).toEqual([
      { code: 'UNMAPPED_FIELD', project_id: alpi, blocking: false, resolved_at: null },
    ])
  })

  it('повтор старой версии не закрывает проблемы более новой, заблокированной в другом проекте', async () => {
    const won = { person_id: 905, status: 'won', won_time: T1 }
    // Записана в ALPI с T1; с T2 перенесена во «Франч» с PLN — там запись заблокирована, копии нет.
    await upsert(deal(1300, won))
    const pln = { ...won, currency: 'PLN', pipeline_id: PIPELINE_FRANCH, stage_id: 21 }
    const [blocked] = await upsert(deal(1300, { ...pln, update_time: T2 }))
    expect(blocked?.outcome).toBe('blocked')
    const [replay] = await upsert(deal(1300, won))
    expect(replay?.outcome).toBe('unchanged')
    expect(await openIssues(1300)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: franch, blocking: true },
    ])

    // Во «Франче» копия есть (в корзине после переноса в ALPI) — повтор той же версии ALPI
    // доделывает только корзину, проблему версии T3 не закрывает.
    const inFranch = { ...won, pipeline_id: PIPELINE_FRANCH, stage_id: 21 }
    await upsert(deal(1301, inFranch))
    await upsert(deal(1301, { ...won, update_time: T2 }))
    await upsert(deal(1301, { ...inFranch, currency: 'PLN', update_time: T3 }))
    const [again] = await upsert(deal(1301, { ...won, update_time: T2 }))
    expect(again?.outcome).toBe('unchanged')
    expect(await openIssues(1301)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: franch, blocking: true },
    ])
  })

  it('версия у проблемы (тикет 16): опоздавшая записанная версия T2 не закрывает проблему версии T3 в другом проекте', async () => {
    const won = { person_id: 905, status: 'won', won_time: T1 }
    await upsert(deal(1400, won))
    // T3 — перенос во «Франч» с PLN: запись там заблокирована, копии нет.
    const pln = { ...won, currency: 'PLN', pipeline_id: PIPELINE_FRANCH, stage_id: 21 }
    const [blocked] = await upsert(deal(1400, { ...pln, update_time: T3 }))
    expect(blocked?.outcome).toBe('blocked')
    // Опоздавшая T2 (ALPI) записывается — она новее копии T1, — но проблему T3 не закрывает.
    const [late] = await upsert(deal(1400, { ...won, title: 'Пізня', update_time: T2 }))
    expect(late?.outcome).toBe('updated')
    expect(await openIssues(1400)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: franch, blocking: true },
    ])
    // Валюту исправили в Pipedrive — версия T4 записана во «Франч» и закрывает проблему.
    await upsert(deal(1400, { ...pln, currency: 'UAH', update_time: T4 }))
    expect(await openIssues(1400)).toEqual([])
  })

  it('версия у проблемы (тикет 16): повтор версии без записи закрывает проблему не новее себя в проекте без копии', async () => {
    const won = { person_id: 905, status: 'won', won_time: T1 }
    await upsert(deal(1401, { ...won, update_time: T2 }))
    // Проблема старой версии T1 во «Франче» осталась открытой (сбой закрытия после коммита).
    await raiseIssue(sync.appDb, {
      entity: 'deal',
      pipedriveId: 1401,
      projectId: franch,
      code: 'UNKNOWN_CURRENCY',
      blocking: true,
      version: new Date(T1),
    })
    const [replay] = await upsert(deal(1401, { ...won, update_time: T2 }))
    expect(replay?.outcome).toBe('unchanged')
    expect(await openIssues(1401)).toEqual([])
  })

  // Тикет crm-build/38: валюта — из списка проекта. Списки разные, поэтому служебной ролью.
  describe('валюты проекта', () => {
    const MONEY_KEY = `m${'8'.padStart(39, '0')}`
    const money: PdField = {
      key: MONEY_KEY,
      name: 'Бюджет',
      type: 'monetary',
      options: [],
      important: false,
      pipelines: 'all',
    }
    const write = (raw: unknown) =>
      upsert(raw, { fields: new Map([...ctx.fields, [MONEY_KEY, money]]) })
    const won = { person_id: 905, status: 'won', won_time: T1, value: 70.5 }
    const there = { pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T2 }
    const custom = (currency: string) => ({
      custom_fields: { [MONEY_KEY]: { value: 12.5, currency } },
    })

    const list = async (projectId: string) =>
      Object.fromEntries(
        (
          await sync.owner
            .selectFrom('project_currency')
            .select(['code', 'archived_at'])
            .where('project_id', '=', projectId)
            .execute()
        ).map(({ code, archived_at }) => [code, archived_at === null ? 'active' : 'archived']),
      )

    /** Список проекта: действующие `active` и архивные `archived` сверх начальных. */
    const listed = async (projectId: string, active: string[], archived: string[] = []) => {
      for (const code of [...active, ...archived]) {
        await sql`
          insert into project_currency (project_id, code, position, archived_at)
          values (${projectId}::uuid, ${code}, 9, ${archived.includes(code) ? new Date() : null})
        `.execute(sync.owner)
      }
    }

    beforeAll(async () => {
      for (const project of [alpi, franch]) {
        await syncProjectFields(sync.appDb, project, 'deal', [money], new Set([MONEY_KEY]))
      }
      await listed(alpi, ['SEK', 'NOK', 'DKK', 'CZK', 'HUF', 'RON', 'BGN', 'MDL'], ['PHP', 'THB'])
      await listed(franch, [], ['CZK'])
    })

    it('архивная валюта списка принимается, незнакомая — UNKNOWN_CURRENCY, а в своём поле — UNMAPPED_FIELD', async () => {
      const [archived] = await write(
        deal(1701, { ...won, ...there, currency: 'CZK', ...custom('CZK') }),
      )
      expect(archived?.outcome).toBe('created')
      const row = await dealIn(1701, franch)
      expect(row).toMatchObject({ amount: '70.50', currency: 'CZK' })
      expect(Object.values(row.custom as object)).toEqual([{ amount: 12.5, currency: 'CZK' }])

      const [unknown] = await write(deal(1702, { ...won, ...there, currency: 'SEK' }))
      expect(unknown?.outcome).toBe('blocked')
      expect(await openIssues(1702)).toEqual([
        { code: 'UNKNOWN_CURRENCY', project_id: franch, blocking: true },
      ])
      const [odd] = await write(deal(1703, { ...won, ...there, currency: 'EUR', ...custom('SEK') }))
      expect(odd?.outcome).toBe('created')
      expect((await dealIn(1703, franch)).custom).toEqual({})
      // Новая сделка чужой валюты в список не вносит.
      expect(await list(franch)).not.toHaveProperty('SEK')
    })

    it('архивная валюта без переезда: у новой сделки и у новой версии записанной — и сумма, и своё поле в другой валюте', async () => {
      const raw = { ...won, currency: 'PHP', ...custom('THB') }
      const [created] = await write(deal(1720, raw))
      expect(created?.outcome).toBe('created')
      await write(deal(1721, { ...won, currency: 'EUR', ...custom('EUR') }))
      const [updated] = await write(deal(1721, { ...raw, update_time: T2 }))
      expect(updated?.outcome).toBe('updated')
      for (const id of [1720, 1721]) {
        const row = await dealIn(id)
        expect([row.amount, row.currency]).toEqual(['70.50', 'PHP'])
        expect(Object.values(row.custom as object)).toEqual([{ amount: 12.5, currency: 'THB' }])
        expect(await openIssues(id)).toEqual([])
      }
      const fieldIssues = await openIssues(MONEY_KEY, 'deal_field')
      expect(fieldIssues.filter((issue) => issue.project_id === alpi)).toEqual([])
      expect(await list(alpi)).toMatchObject({ PHP: 'archived', THB: 'archived' })
    })

    it('значение ждало поля или валюты: архивная валюта дописывается, когда завели поле и когда она появилась в списке', async () => {
      const late = { ...money, key: `n${'9'.padStart(39, '0')}`, name: 'Аванс' }
      const fields = new Map([...ctx.fields, [MONEY_KEY, money], [late.key, late]])
      const raw = deal(1722, {
        ...won,
        custom_fields: {
          [MONEY_KEY]: { value: 12.5, currency: 'TZS' },
          [late.key]: { value: 3, currency: 'THB' },
        },
      })
      const values = async () => new Set(Object.values((await dealIn(1722)).custom as object))
      await upsert(raw, { fields })
      expect(await values()).toEqual(new Set())
      await syncProjectFields(sync.appDb, alpi, 'deal', [money, late], new Set([late.key]))
      const advance = { amount: 3, currency: 'THB' }
      expect(await values()).toEqual(new Set([advance]))
      await listed(alpi, [], ['TZS'])
      const [again] = await upsert(raw, { fields })
      expect(again?.outcome).toBe('unchanged')
      expect(await values()).toEqual(new Set([advance, { amount: 12.5, currency: 'TZS' }]))
    })

    it('переезд в проект, где валюты нет: сумма и валюта прежние, валюта встаёт в список архивной', async () => {
      const raw = { ...won, currency: 'SEK', ...custom('NOK') }
      await write(deal(1710, raw))
      const before = await dealIn(1710)
      expect(before).toMatchObject({ amount: '70.50', currency: 'SEK' })
      const writes = await write(deal(1710, { ...raw, ...there }))
      expect(writes.map(({ outcome }) => outcome)).toEqual(['created', 'trashed'])
      const after = await dealIn(1710, franch)
      expect(after).toMatchObject({ amount: before.amount, currency: 'SEK', custom: before.custom })
      expect(Object.values(after.custom as object)).toEqual([{ amount: 12.5, currency: 'NOK' }])
      expect(await openIssues(1710)).toEqual([])
      expect(await list(franch)).toMatchObject({
        SEK: 'archived',
        NOK: 'archived',
        EUR: 'active',
      })
      // Повтор той же версии ничего не меняет.
      const [again] = await write(deal(1710, { ...raw, ...there }))
      expect(again?.outcome).toBe('unchanged')
      expect(await dealIn(1710, franch)).toEqual(after)
    })

    it('переезд в проект, где валюта в архиве: сумма и валюта прежние, архив остаётся', async () => {
      const raw = { ...won, currency: 'CZK', ...custom('CZK') }
      await write(deal(1711, raw))
      const before = await dealIn(1711)
      await write(deal(1711, { ...raw, ...there }))
      expect(await dealIn(1711, franch)).toMatchObject({
        amount: before.amount,
        currency: 'CZK',
        custom: before.custom,
      })
      expect(await list(franch)).toMatchObject({ CZK: 'archived' })
      // Обратно в ALPI: там валюта действует и остаётся такой.
      await write(deal(1711, { ...raw, update_time: T3 }))
      expect(await dealIn(1711)).toMatchObject({ currency: 'CZK', deleted_at: null })
      expect(await list(alpi)).toMatchObject({ CZK: 'active' })
    })

    it('переезд, который не записался, список не трогает; валюта, сменённая при переезде, — UNKNOWN_CURRENCY', async () => {
      await write(deal(1712, { ...won, currency: 'DKK' }))
      const nowhere = { ...won, ...there, currency: 'DKK', person_id: 950 }
      const [pending] = await write(deal(1712, nowhere))
      expect(pending?.outcome).toBe('blocked')
      expect(await list(franch)).not.toHaveProperty('DKK')
      expect((await dealIn(1712)).deleted_at).toBeNull()

      const [changed] = await write(deal(1712, { ...won, ...there, currency: 'HUF' }))
      expect(changed?.outcome).toBe('blocked')
      expect(await openIssues(1712)).toContainEqual({
        code: 'UNKNOWN_CURRENCY',
        project_id: franch,
        blocking: true,
      })
      expect(await list(franch)).not.toHaveProperty('HUF')
    })

    it('переезд: валюта своего поля сумме не годится, валюта суммы полю — годится; повтор даёт то же', async () => {
      await write(deal(1713, { ...won, currency: 'RON', ...custom('BGN') }))
      const [code = ''] = Object.keys((await dealIn(1713)).custom as object)
      const swapped = { ...won, ...there, currency: 'BGN', ...custom('BGN') }
      const [blocked] = await write(deal(1713, swapped))
      expect(blocked?.outcome).toBe('blocked')
      expect(await openIssues(1713)).toEqual([
        { code: 'UNKNOWN_CURRENCY', project_id: franch, blocking: true },
      ])
      expect((await dealIn(1713)).deleted_at).toBeNull()

      // Проблему поля открыли прежние тесты: здесь важно, что переезд её не поднимает.
      await sync.owner
        .updateTable('pipedrive_issue')
        .set({ resolved_at: sql`now()` })
        .where('pipedrive_id', '=', MONEY_KEY)
        .execute()
      const raw = deal(1713, { ...won, ...there, currency: 'RON', ...custom('RON') })
      const [moved] = await write(raw)
      expect(moved?.outcome).toBe('created')
      const first = await dealIn(1713, franch)
      expect([first.amount, first.currency]).toEqual(['70.50', 'RON'])
      expect(first.custom).toEqual({ [code]: { amount: 12.5, currency: 'RON' } })
      const [again] = await write(raw)
      expect(again?.outcome).toBe('unchanged')
      expect(await dealIn(1713, franch)).toEqual(first)
      expect(await openIssues(1713)).toEqual([])
      expect(await openIssues(MONEY_KEY, 'deal_field')).toEqual([])
      const codes = await list(franch)
      expect(codes).toMatchObject({ RON: 'archived' })
      expect(codes).not.toHaveProperty('BGN')
    })

    it('переезд со сменой валюты суммы: прежняя валюта суммы своему полю не годится, и повтор её не дописывает', async () => {
      await write(deal(1714, { ...won, currency: 'MDL' }))
      const raw = deal(1714, { ...won, ...there, currency: 'EUR', ...custom('MDL') })
      for (const outcome of ['created', 'unchanged']) {
        const [written] = await write(raw)
        expect(written?.outcome).toBe(outcome)
        const row = await dealIn(1714, franch)
        expect([row.amount, row.currency]).toEqual(['70.50', 'EUR'])
        expect(row.custom).toEqual({})
      }
      expect(await openIssues(MONEY_KEY, 'deal_field')).toEqual([
        { code: 'UNMAPPED_FIELD', project_id: franch, blocking: false },
      ])
      expect(await list(franch)).not.toHaveProperty('MDL')
    })
  })

  it('mergeLinked закрывает проблемы проигравшей и в проекте без её копии', async () => {
    await upsert(deal(1310, { person_id: 905, currency: 'PLN', status: 'won', won_time: T1 }))
    await upsert(deal(1311, { person_id: 905, status: 'won', won_time: T1 }))
    expect(await openIssues(1310)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: alpi, blocking: true },
    ])
    await mergeLinked(sync.appDb, 1310, 1311)
    expect(await openIssues(1310)).toEqual([])
  })

  it('организация в корзине — не связь; сделке в корзине та же версия организацию не досвязывает', async () => {
    const org = (await linked('organization', 801, alpi)) ?? ''
    await sync.owner
      .updateTable('organization')
      .set({ deleted_at: sql`now()` })
      .where('id', '=', org)
      .execute()
    const won = { person_id: 926, org_id: 801, status: 'won', won_time: T1 }
    const [write] = await upsert(deal(1340, won))
    expect(write?.outcome).toBe('created')
    const { id } = await dealIn(1340)
    expect((await dealRow(id)).organization_id).toBeNull()
    expect(await openIssues(1340)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: false },
    ])
    await sync.owner
      .updateTable('organization')
      .set({ deleted_at: null })
      .where('id', '=', org)
      .execute()
    // Пользователь CRM убрал сделку в корзину; её время — прежнее, из Pipedrive.
    await sync.owner
      .updateTable('deal')
      .set({ deleted_at: sql`now()`, updated_at: T1 })
      .where('id', '=', id)
      .execute()
    const [same] = await upsert(deal(1340, won))
    expect(same?.outcome).toBe('unchanged')
    expect((await dealRow(id)).organization_id).toBeNull()
  })

  it('удаление старше копии не закрывает проблемы её более новой версии', async () => {
    const won = { person_id: 926, status: 'won', won_time: T1 }
    await upsert(deal(1350, { ...won, update_time: T3 }))
    const [blocked] = await upsert(deal(1350, { ...won, currency: 'PLN', update_time: T4 }))
    expect(blocked?.outcome).toBe('blocked')
    const [write] = await upsert(deal(1350, { ...won, status: 'deleted', update_time: T2 }))
    expect(write?.outcome).toBe('unchanged')
    expect(await openIssues(1350)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: alpi, blocking: true },
    ])
  })

  it('повтор прерванного переноса: копия старого проекта в корзину, её проблемы закрыты', async () => {
    const won = { person_id: 905, org_id: 852, status: 'won', won_time: T1 }
    await upsert(deal(1360, won))
    const old = await dealIn(1360, alpi)
    const moved = { ...won, pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T2 }
    await upsert(deal(1360, moved))
    // Шаг старого проекта не прошёл: копия жива, PENDING_LINK открыта (так — служебной ролью).
    await sync.owner
      .updateTable('deal')
      .set({ deleted_at: null })
      .where('id', '=', old.id)
      .execute()
    await sync.owner
      .updateTable('pipedrive_issue')
      .set({ resolved_at: null })
      .where('entity', '=', 'deal')
      .where('pipedrive_id', '=', '1360')
      .where('project_id', '=', alpi)
      .execute()
    expect(await openIssues(1360)).toContainEqual({
      code: 'PENDING_LINK',
      project_id: alpi,
      blocking: false,
    })
    const writes = await upsert(deal(1360, moved))
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([
      [franch, 'unchanged'],
      [alpi, 'trashed'],
    ])
    expect((await dealRow(old.id)).deleted_at).not.toBeNull()
    expect((await openIssues(1360)).filter((i) => i.project_id === alpi)).toEqual([])
  })

  it('повтор прерванного переноса не закрывает блокирующую проблему более новой версии', async () => {
    const won = { person_id: 905, status: 'won', won_time: T1 }
    await upsert(deal(1370, won))
    const old = await dealIn(1370, alpi)
    const moved = { ...won, pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T2 }
    await upsert(deal(1370, moved))
    // Шаг старого проекта не прошёл: копия ALPI жива с T1 (так — служебной ролью).
    await sync.owner
      .updateTable('deal')
      .set({ deleted_at: null, updated_at: T1 })
      .where('id', '=', old.id)
      .execute()
    const [blocked] = await upsert(deal(1370, { ...won, currency: 'PLN', update_time: T3 }))
    expect(blocked?.outcome).toBe('blocked')
    const writes = await upsert(deal(1370, moved))
    expect(writes.map((w) => [w.projectId, w.outcome])).toEqual([
      [franch, 'unchanged'],
      [alpi, 'trashed'],
    ])
    expect(await openIssues(1370)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: alpi, blocking: true },
    ])
  })

  it('причина проигрыша в архиве CRM (DL002) — блокирующая LOST_REASON_ARCHIVED в проекте маршрута (тикет 21); записанная версия её закрывает', async () => {
    const reasonId = await linked('lost_reason', 'Дорого', alpi)
    if (reasonId === null) throw new Error('нет причины «Дорого»')
    await sync.owner
      .updateTable('lost_reason')
      .set({ archived_at: sql`now()` })
      .where('id', '=', reasonId)
      .execute()
    const lost = { person_id: 924, status: 'lost', lost_reason: 'Дорого', lost_time: T1 }
    // Ошибка одной записи идёт дальше — в failed итога (entities.ts), как раньше.
    await expect(upsert(deal(1500, lost))).rejects.toMatchObject({ code: 'DL002' })
    expect(await copies(1500)).toEqual([])
    expect(await openIssues(1500)).toEqual([
      { code: 'LOST_REASON_ARCHIVED', project_id: alpi, blocking: true },
    ])

    // Причину вернули из архива — следующая версия записана, проблема закрыта.
    await sync.owner
      .updateTable('lost_reason')
      .set({ archived_at: null })
      .where('id', '=', reasonId)
      .execute()
    const [write] = await upsert(deal(1500, { ...lost, update_time: T2 }))
    expect(write?.outcome).toBe('created')
    expect(await openIssues(1500)).toEqual([])
  })

  it('исходящих событий нет, в журнал запись ничего не пишет; обязательные поля этапа не мешают записи', async () => {
    await sync.owner
      .updateTable('field_definition')
      .set({ required: 'always' })
      .where('project_id', '=', alpi)
      .where('entity', '=', 'deal')
      .execute()
    const [write] = await upsert(deal(1110, { person_id: 922 }))
    expect(write?.outcome).toBe('created')
    expect((await dealIn(1110)).custom).toEqual({})
    expect(await sync.owner.selectFrom('webhook_event').select('id').execute()).toEqual([])
    // В журнале — ровно правки людей из тестов выше.
    const logged = await sync.owner.selectFrom('change_log').select('id').execute()
    expect(logged.map((row) => row.id).sort()).toEqual([...edits].sort())
  })

  it('обязательные поля этапа (тикеты crm-fields/11 и 12) записи не мешают; отметки «сумму указали» синхронизация не ставит и не снимает', async () => {
    const { pipeline_id, stage_id } = await dealIn(1110)
    await sync.owner
      .insertInto('system_field_required_stage')
      .values(
        [
          'amount',
          'organizationId',
          'products',
          'contactPhone',
          'contactEmail',
          'labels',
          'participants',
          'contactJobTitle',
          'contactOwnerId',
          'organizationAddress',
        ].map((field) => ({
          project_id: alpi,
          pipeline_id,
          field,
          stage_id,
        })),
      )
      .execute()
    const [created] = await upsert(deal(1111, { person_id: 922, value: 0 }))
    expect(created?.outcome).toBe('created')
    const { id, amount_entered } = await dealIn(1111)
    expect(amount_entered).toBe(false)

    await sync.owner
      .updateTable('deal')
      .set({ amount_entered: true })
      .where('id', '=', id)
      .execute()
    const [updated] = await upsert(
      deal(1111, { person_id: 922, value: 0, title: 'Нова назва', update_time: T5 }),
    )
    expect(updated?.outcome).toBe('updated')
    expect(await dealIn(1111)).toMatchObject({ title: 'Нова назва', amount_entered: true })
    await sync.owner.deleteFrom('system_field_required_stage').execute()
  })

  it('переезд в другой проект и обратно: отметка «сумму указали» едет за сделкой', async () => {
    const mark = async (projectId: string, entered: boolean) =>
      sync.owner
        .updateTable('deal')
        .set({ amount_entered: entered })
        .where('id', '=', (await dealIn(1112, projectId)).id)
        .execute()
    const alpiDeal = { person_id: 905, value: 0 }
    const franchDeal = { ...alpiDeal, pipeline_id: PIPELINE_FRANCH, stage_id: 21 }
    await upsert(deal(1112, alpiDeal))
    await mark(alpi, true)
    await upsert(deal(1112, { ...franchDeal, update_time: T3 }))
    expect(await dealIn(1112, franch)).toMatchObject({ amount: '0.00', amount_entered: true })

    // Во «Франче» сумму стёрли — в прежнюю копию ALPI возвращается это, а не её старая отметка.
    await mark(franch, false)
    await upsert(deal(1112, { ...alpiDeal, update_time: T5 }))
    expect(await dealIn(1112)).toMatchObject({ deleted_at: null, amount_entered: false })
  })

  it('ожидаемая дата с годом 0000 — сделка пишется без даты, проход идёт дальше', async () => {
    const won = { person_id: 905, status: 'won', won_time: T1 }
    const writes = [
      ...(await upsert(deal(1290, { ...won, expected_close_date: '0000-01-01' }))),
      ...(await upsert(deal(1291, won))),
    ]
    expect(writes.map((w) => w.outcome)).toEqual(['created', 'created'])
    const row = await sync.owner
      .selectFrom('deal')
      .select('expected_close_date')
      .where('id', '=', (await dealIn(1290)).id)
      .executeTakeFirstOrThrow()
    expect(row.expected_close_date).toBeNull()
    expect(await openIssues('expected_close_date', 'deal_field')).toEqual([
      { code: 'UNMAPPED_FIELD', project_id: alpi, blocking: false },
    ])
  })

  it('ожидаемая дата с годом вне границ — сделка без даты, проблема с исходным значением одна на повторы', async () => {
    const won = { person_id: 905, status: 'won', won_time: T1 }
    for (const day of ['0026-05-10', '20265-05-10']) {
      const id = `expected_close_date:${day}`
      expect(await openIssues(id, 'deal_field')).toEqual([])
      const pdId = day === '0026-05-10' ? 1292 : 1293
      const [write] = await upsert(deal(pdId, { ...won, expected_close_date: day }))
      expect(write?.outcome).toBe('created')
      await upsert(deal(pdId, { ...won, expected_close_date: day, update_time: T2 }))
      expect(await openIssues(id, 'deal_field')).toEqual([
        { code: 'UNMAPPED_FIELD', project_id: alpi, blocking: false },
      ])
      const kept = await sync.owner
        .selectFrom('pipedrive_unmapped')
        .select('data')
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', String(pdId))
        .executeTakeFirstOrThrow()
      expect(kept.data).toMatchObject({ standard_fields: { expected_close_date: day } })
      const row = await sync.owner
        .selectFrom('deal')
        .select('expected_close_date')
        .where('id', '=', (await dealIn(pdId)).id)
        .executeTakeFirstOrThrow()
      expect(row.expected_close_date).toBeNull()
    }
  })

  it('поле завели после записи сделки — та же версия дописывает значение, прочие значения на месте', async () => {
    const key = `u${'5'.padStart(39, '0')}`
    const raw = deal(1216, {
      person_id: 905,
      status: 'won',
      won_time: T1,
      custom_fields: { [CITY_KEY]: 'Львів', [key]: 'x' },
    })
    await upsert(raw)
    const before = await dealIn(1216)
    expect(Object.values(before.custom as Record<string, unknown>)).toEqual(['Львів'])
    const [city] = ctx.fields.values()
    if (!city) throw new Error('нет описаний полей')
    const late: PdField = { ...city, key, name: 'Пізнє поле', type: 'varchar', options: [] }
    const fields = new Map([...ctx.fields, [key, late]])
    await syncProjectFields(sync.appDb, alpi, 'deal', [...fields.values()], new Set([key]))
    const [write] = await upsert(raw, { fields })
    expect(write?.outcome).toBe('unchanged')
    const after = await dealIn(1216)
    expect(Object.values(after.custom as Record<string, unknown>).sort()).toEqual(['x', 'Львів'])
    expect(after.updated_at).toEqual(before.updated_at)
  })

  it('изоляция: сделка проекта A не видна из B', async () => {
    const inAlpi = (await dealIn(1001)).id
    const seen = await withProject(sync.appDb, franch, async (trx) => ({
      deal: await trx.selectFrom('deal').select('id').where('id', '=', inAlpi).execute(),
      entries: await trx
        .selectFrom('deal_stage_entry')
        .select('id')
        .where('deal_id', '=', inAlpi)
        .execute(),
      links: await trx
        .selectFrom('external_link')
        .select('id')
        .where('project_id', '=', alpi)
        .execute(),
      issues: await trx
        .selectFrom('pipedrive_issue')
        .select('id')
        .where('project_id', '=', alpi)
        .execute(),
    }))
    expect(seen).toEqual({ deal: [], entries: [], links: [], issues: [] })
    const own = await withProject(sync.appDb, alpi, (trx) =>
      trx.selectFrom('deal').select('id').where('id', '=', inAlpi).execute(),
    )
    expect(own).toEqual([{ id: inAlpi }])
  })
})
