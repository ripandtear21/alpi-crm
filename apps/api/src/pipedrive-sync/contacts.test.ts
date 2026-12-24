import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lockContactKeys } from '../contacts/contacts.ts'
import { contactPipedriveInfo } from '../contacts/pipedrive-info.ts'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import {
  type DealIndex,
  dealIndexer,
  indexDeals,
  mergeLinked,
  type PartySyncContext,
  type ProjectTarget,
  projectsOf,
  projectTargets,
  toPerson,
  trashLinked,
  upsertContact,
  upsertOrganization,
} from './contacts.ts'
import {
  closeFilledFields,
  fetchPdFields,
  filledFieldKeys,
  type PdField,
  STANDARD_FIELDS_KEY,
  syncProjectFields,
} from './fields.ts'
import { raiseIssue } from './links.ts'
import { pdTime } from './pd-schema.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'
import { type SyncedUser, upsertUser } from './users.ts'

// Организации и контакты из Pipedrive (тикет crm-pipedrive-sync/09): копия в каждом проекте со
// сделками, без сделок — в ALPI; владелец — участник проекта по ответственному Pipedrive.
// Pipedrive — поддельный fetch; имена, телефоны и email выдуманы (+380 50 000 00 xx,
// example.test). Запись — ролью приложения.

const TOKEN = 'vygadanyi-token-contacts-0123456789'

/** Воронки Pipedrive: 1 — в ALPI, 2 — во «Франч». */
const PIPELINE_ALPI = 1
const PIPELINE_FRANCH = 2

/** Пользователи Pipedrive: активный и отключённый. */
const PD_ACTIVE = 501
const PD_DISABLED = 502
/** Ответственный без email: upsertUser его не сопоставляет. */
const PD_NO_EMAIL = 503
/** Менеджер «Франча», не участник ALPI. */
const PD_FRANCH_ONLY = 504
/** Ответственный, которому участие заводится позже. */
const PD_LATE_OWNER = 505
/** Ответственный организации, попавшей в проекты только через персон. */
const PD_PERSONS_ONLY = 506
/** Ответственный копии контакта, которому участие заводится позже. */
const PD_LATE_CONTACT_OWNER = 507
/** Ответственный, которому участие не положено и при той же версии. */
const PD_NO_RIGHT = 508
/** Ответственный, чья ссылка в ALPI ведёт на другую учётную запись. */
const PD_LINK_CONFLICT = 509
/** Ответственный копии в корзине. */
const PD_TRASHED_OWNER = 510
/** Учётная запись, на которую ведёт чужая ссылка PD_LINK_CONFLICT. */
const PD_LINK_OTHER = 511
/** Ответственный организации без права на участие, ставший участником после её записи. */
const PD_MEMBER_LATER = 512

const SOURCE_KEY = `c${'1'.padStart(39, '0')}`
const ORG_KIND_KEY = `c${'2'.padStart(39, '0')}`

const personFields = [
  {
    field_name: 'Джерело',
    field_code: SOURCE_KEY,
    field_type: 'varchar',
    options: null,
    is_custom_field: true,
    ui_visibility: {},
    important_fields: { enabled: false },
  },
]
const organizationFields = [
  {
    field_name: 'Вид',
    field_code: ORG_KIND_KEY,
    field_type: 'enum',
    options: [
      { id: 71, label: 'ФОП' },
      { id: 72, label: 'ТОВ' },
    ],
    is_custom_field: true,
    ui_visibility: {},
    important_fields: { enabled: false },
  },
]

const T1 = '2025-03-01T08:00:00Z'
const T2 = '2025-04-02T09:30:00Z'
const T3 = '2025-05-03T10:45:00Z'
const T4 = '2025-06-04T11:00:00Z'

const organizations = [
  {
    id: 801,
    name: 'ТОВ Вигадка',
    owner_id: PD_ACTIVE,
    address: { value: 'м. Вигаданськ, вул. Несправжня, 1', formatted_address: null },
    add_time: T1,
    update_time: T2,
    is_deleted: false,
    custom_fields: { [ORG_KIND_KEY]: 72 },
  },
  {
    id: 802,
    name: 'Організація без угод',
    owner_id: PD_DISABLED,
    address: null,
    add_time: T1,
    update_time: T1,
    is_deleted: false,
    custom_fields: {},
  },
]

const persons = [
  {
    id: 901,
    name: 'Вигадана Особа',
    first_name: 'Вигадана',
    last_name: 'Особа',
    owner_id: PD_DISABLED,
    org_id: 801,
    phones: [
      { value: 'не номер', primary: false },
      { value: '+380 50 000 00 02', primary: false },
      { value: '+380500000001', primary: true },
    ],
    emails: [{ value: 'Vygadana.Osoba@Example.test', primary: true }],
    add_time: T1,
    update_time: T2,
    is_deleted: false,
    custom_fields: { [SOURCE_KEY]: 'Вебінар' },
  },
  {
    id: 902,
    name: 'Без Угод',
    first_name: 'Без',
    last_name: 'Угод',
    owner_id: PD_ACTIVE,
    org_id: null,
    // Тот же телефон, что у 901: синхронизация пометку «возможный дубль» не ставит.
    phones: [{ value: '+380500000001', primary: true }],
    emails: [],
    add_time: T1,
    update_time: T1,
    is_deleted: false,
    custom_fields: {},
  },
  {
    id: 903,
    name: 'Переможець Злиття',
    owner_id: null,
    phones: [],
    emails: [],
    add_time: T1,
    update_time: T1,
    custom_fields: {},
  },
  {
    id: 904,
    name: 'Програвший Злиття',
    owner_id: null,
    phones: [],
    emails: [],
    add_time: T1,
    update_time: T1,
    custom_fields: {},
  },
]

const deals = [
  { id: 1, pipeline_id: PIPELINE_ALPI, person_id: 901, org_id: 801, is_deleted: false },
  { id: 2, pipeline_id: PIPELINE_FRANCH, person_id: 901, org_id: 801, is_deleted: false },
  // Удалённая сделка не ставит 902 во «Франч».
  { id: 3, pipeline_id: PIPELINE_FRANCH, person_id: 902, org_id: null, is_deleted: true },
]

/** Поддельный Pipedrive: списки v2 одной страницей по курсору. */
function fakePipedrive() {
  const lists: Record<string, unknown[]> = {
    '/api/v2/persons': persons,
    '/api/v2/organizations': organizations,
    '/api/v2/deals': deals,
    '/api/v2/personFields': personFields,
    '/api/v2/organizationFields': organizationFields,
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
let pd: { persons: unknown[]; organizations: unknown[]; deals: unknown[] }
let index: DealIndex
let ctxContacts: PartySyncContext
let ctxOrganizations: PartySyncContext
const users = new Map<number, SyncedUser>()

async function seedProject(code: string, pdPipeline: number, fixedId?: string): Promise<string> {
  const { id } = await sync.owner
    .insertInto('project')
    .values({ ...(fixedId ? { id: fixedId } : {}), code, name: code })
    .returning('id')
    .executeTakeFirstOrThrow()
  const pipeline = await sync.owner
    .insertInto('pipeline')
    .values({ project_id: id, code: `pd-${pdPipeline}`, name: 'Продаж', position: 1 })
    .returning('id')
    .executeTakeFirstOrThrow()
  await sync.owner
    .insertInto('pipedrive_route')
    .values({
      pipedrive_pipeline_id: pdPipeline,
      project_id: id,
      pipeline_code: `pd-${pdPipeline}`,
    })
    .execute()
  await sync.owner
    .insertInto('external_link')
    .values({
      project_id: id,
      entity_type: 'pipeline',
      entity_id: pipeline.id,
      source: 'pipedrive',
      external_id: String(pdPipeline),
    })
    .execute()
  return id
}

async function all(path: string): Promise<unknown[]> {
  const client = fakePipedrive()
  const items: unknown[] = []
  for await (const page of client.getAllCursor(path)) items.push(...page)
  return items
}

const byId = (list: unknown[], id: number) => list.find((r) => (r as { id: number }).id === id)

/** Проход «организации → контакты» по проектам projectsOf, как первичная загрузка. */
async function load() {
  const results = []
  for (const raw of pd.organizations) {
    const id = (raw as { id: number }).id
    results.push(
      ...(await upsertOrganization(
        ctxOrganizations,
        raw,
        await projectTargets(sync.appDb, 'organization', id, index),
      )),
    )
  }
  for (const raw of pd.persons) {
    const id = (raw as { id: number }).id
    results.push(
      ...(await upsertContact(
        ctxContacts,
        raw,
        await projectTargets(sync.appDb, 'contact', id, index),
      )),
    )
  }
  return results
}

/** Копии записи Pipedrive по проектам — служебной ролью. */
async function copies(entityType: 'contact' | 'organization', pipedriveId: number) {
  return sync.owner
    .selectFrom('external_link')
    .select(['project_id', 'entity_id'])
    .where('entity_type', '=', entityType)
    .where('source', '=', 'pipedrive')
    .where('external_id', '=', String(pipedriveId))
    .orderBy('project_id')
    .execute()
}

async function copyIn(
  entityType: 'contact' | 'organization',
  pipedriveId: number,
  projectId: string,
) {
  const row = (await copies(entityType, pipedriveId)).find((c) => c.project_id === projectId)
  if (!row) throw new Error(`нет копии ${entityType} ${pipedriveId} в проекте`)
  return row.entity_id
}

async function contactRow(id: string) {
  return sync.owner.selectFrom('contact').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

async function organizationRow(id: string) {
  return sync.owner
    .selectFrom('organization')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
}

async function countRows(table: 'contact' | 'organization' | 'contact_phone' | 'contact_email') {
  const row = await sync.owner
    .selectFrom(table)
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow()
  return Number(row.n)
}

async function memberDisabled(projectId: string, userId: string) {
  const row = await sync.owner
    .selectFrom('project_member')
    .select('disabled_at')
    .where('project_id', '=', projectId)
    .where('user_id', '=', userId)
    .executeTakeFirst()
  return row === undefined ? undefined : row.disabled_at !== null
}

type Party = 'contact' | 'organization'

/** Новая запись Pipedrive сущности по образцу фикстуры: без ответственного, время T1. */
function record(entity: Party, id: number, extra: Record<string, unknown> = {}) {
  const base = entity === 'contact' ? byId(persons, 903) : byId(organizations, 802)
  return { ...(base as object), id, owner_id: null, ...extra }
}

/** Проекты, где владельцу можно завести участие. */
function targets(...projectIds: string[]): ProjectTarget[] {
  return projectIds.map((projectId) => ({ projectId, addOwnerMember: true }))
}

/** Запись в проекты `projects` (по умолчанию ALPI). */
function upsertIn(entity: Party, raw: unknown, projects: string[] = [alpi]) {
  return entity === 'contact'
    ? upsertContact(ctxContacts, raw, targets(...projects))
    : upsertOrganization(ctxOrganizations, raw, targets(...projects))
}

/** Запись с явными признаками участия. */
function writeTo(entity: Party, raw: unknown, list: ProjectTarget[]) {
  return entity === 'contact'
    ? upsertContact(ctxContacts, raw, list)
    : upsertOrganization(ctxOrganizations, raw, list)
}

/** Активный пользователь Pipedrive `pdId`, сопоставленный с учётной записью CRM. */
async function syncUser(pdId: number): Promise<SyncedUser> {
  const synced = await upsertUser(sync.appDb, {
    id: pdId,
    email: `pd-${pdId}@example.test`,
    name: `Менеджер ${pdId}`,
    active: true,
  })
  if (!synced) throw new Error(`пользователь ${pdId} не сопоставлен`)
  users.set(pdId, synced)
  return synced
}

function rowOf(entity: Party, id: string) {
  return entity === 'contact' ? contactRow(id) : organizationRow(id)
}

function syncedUser(pdId: number): SyncedUser {
  const user = users.get(pdId)
  if (!user) throw new Error(`пользователь ${pdId} не сопоставлен`)
  return user
}

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_contacts_test')
  alpi = await seedProject('alpi', PIPELINE_ALPI)
  franch = await seedProject('franch', PIPELINE_FRANCH)

  for (const user of [
    { id: PD_ACTIVE, email: 'pd-501@example.test', name: 'Менеджер 501', active: true },
    { id: PD_DISABLED, email: 'pd-502@example.test', name: 'Менеджер 502', active: false },
    { id: PD_NO_EMAIL, email: null, name: 'Без email', active: true },
  ]) {
    const synced = await upsertUser(sync.appDb, user)
    if (synced) users.set(synced.pipedriveId, synced)
  }

  pd = {
    persons: await all('/api/v2/persons'),
    organizations: await all('/api/v2/organizations'),
    deals: await all('/api/v2/deals'),
  }
  index = indexDeals(pd.deals, pd.persons)

  const client = fakePipedrive()
  const contactCatalog = await fetchPdFields(client, 'contact')
  const organizationCatalog = await fetchPdFields(client, 'organization')
  for (const project of [alpi, franch]) {
    await syncProjectFields(
      sync.appDb,
      project,
      'contact',
      contactCatalog,
      filledFieldKeys(pd.persons),
    )
    await syncProjectFields(
      sync.appDb,
      project,
      'organization',
      organizationCatalog,
      filledFieldKeys(pd.organizations),
    )
  }
  const catalog = (fields: PdField[]) => new Map(fields.map((f) => [f.key, f]))
  ctxContacts = { db: sync.appDb, users, fields: catalog(contactCatalog), labels: new Map() }
  ctxOrganizations = {
    db: sync.appDb,
    users,
    fields: catalog(organizationCatalog),
    labels: new Map(),
  }
})

afterAll(async () => {
  await sync?.stop()
})

describe('преобразование', () => {
  it('время Pipedrive: v2 с зоной, v1 без зоны — UTC', () => {
    expect(pdTime('2025-04-02T09:30:00Z')?.toISOString()).toBe('2025-04-02T09:30:00.000Z')
    expect(pdTime('2025-04-02 09:30:00')?.toISOString()).toBe('2025-04-02T09:30:00.000Z')
    expect(pdTime('не дата')).toBeNull()
  })

  it('основной телефон и email первыми; что не разбирается — отдельно', () => {
    const person = toPerson(persons[0])
    expect(person.phones).toEqual([
      { phone: '+380500000001', label: null },
      { phone: '+380 50 000 00 02', label: null },
    ])
    expect(person.emails).toEqual(['vygadana.osoba@example.test'])
    expect(person.unmapped).toEqual({ phones: ['не номер'] })
  })

  it('телефон — как в Pipedrive вместе с подписью, страна не подставляется', () => {
    const phones = [
      { value: ' +44 20 7946 0000 ', label: 'work', primary: true },
      { value: '101', label: ' внутрішній ' },
      { value: '067 000 00 01', label: '' },
      { value: '0670000001' },
    ]
    const person = toPerson({ id: 3, name: 'Особа', phones, update_time: T1 })
    expect(person.phones).toEqual([
      { phone: '+44 20 7946 0000', label: 'work' },
      { phone: '101', label: 'внутрішній' },
      { phone: '067 000 00 01', label: null },
      { phone: '0670000001', label: null },
    ])
    expect(person.unmapped).toEqual({})
  })

  it('чего CRM не хранит — отдельно: без цифр, длиннее 100 знаков, сверх 10, вторая подпись', () => {
    const long = `067 000 00 01 ${'я'.repeat(90)}`
    const many = Array.from({ length: 11 }, (_, i) => ({ value: `10${i}`, label: 'work' }))
    const phones = [
      { value: 'немає', label: 'home' },
      { value: long },
      ...many,
      // Тот же текст: строка у контакта одна, вторая подпись не теряется.
      { value: '100', label: 'mobile' },
      { value: '100', label: 'work' },
    ]
    const person = toPerson({ id: 4, name: 'Особа', phones, update_time: T1 })
    expect(person.phones).toEqual(
      many.slice(0, 10).map(({ value, label }) => ({ phone: value, label })),
    )
    expect(person.unmapped).toEqual({
      phones: [
        { value: 'немає', label: 'home' },
        long,
        { value: '1010', label: 'work' },
        { value: '100', label: 'mobile' },
      ],
    })
  })

  it('подпись длиннее 100 знаков — отдельно, номер остаётся без подписи', () => {
    const label = 'п'.repeat(101)
    const person = toPerson({
      id: 5,
      name: 'Особа',
      phones: [{ value: '101', label }],
      update_time: T1,
    })
    expect(person.phones).toEqual([{ phone: '101', label: null }])
    expect(person.unmapped).toEqual({ phones: [{ value: '101', label }] })
  })

  it('без имени и фамилии — полное имя Pipedrive в имя CRM', () => {
    const person = toPerson({ id: 1, name: 'Тільки Повне Імʼя', update_time: T1 })
    expect(person.firstName).toBe('Тільки Повне Імʼя')
    expect(person.lastName).toBeNull()
  })

  it('только фамилия — она в имени, фамилия не повторяется', () => {
    const person = toPerson({ id: 2, last_name: 'Прізвище', update_time: T1 })
    expect([person.firstName, person.lastName]).toEqual(['Прізвище', null])
  })

  it('должность, день рождения, метки названиями и мессенджеры; негодное контакту не мешает', () => {
    const labels = new Map([
      [31, 'Постійний'],
      [32, ' VIP '],
    ])
    const raw = {
      ...persons[0],
      job_title: ' Директор ',
      birthday: '1990-02-28 00:00:00',
      label_ids: [31, 32, 31, 99],
      im: [
        { value: ' osoba_test ', primary: false, label: 'telegram' },
        { value: '', primary: true, label: 'skype' },
        'не об’єкт',
        { value: 'osoba.test', primary: true, label: null },
      ],
    }
    const person = toPerson(raw, labels)
    expect(person).toMatchObject({ jobTitle: 'Директор', birthday: '1990-02-28' })
    expect(person.info).toEqual({
      labels: ['Постійний', 'VIP'],
      messengers: [
        { label: null, value: 'osoba.test' },
        { label: 'telegram', value: 'osoba_test' },
      ],
    })
    // Метка, которой нет в справочнике, ждёт его под номером и не показывается.
    expect(person.unmapped).toMatchObject({ label_ids: [99] })
    for (const birthday of ['1990-02-30', '0001-01-01', 'вчора', 19900228]) {
      expect(toPerson({ ...raw, birthday })).toMatchObject({
        birthday: null,
        unmapped: { birthday },
      })
    }
    const long = 'я'.repeat(256)
    expect(toPerson({ ...raw, job_title: long })).toMatchObject({
      jobTitle: 'я'.repeat(255),
      unmapped: { job_title: long },
    })
    const emoji = `${'я'.repeat(254)}😀`
    expect(toPerson({ ...raw, job_title: emoji }).jobTitle).toBe('я'.repeat(254))
    // Нет синхронизации контактов — полей в ответе нет.
    expect(toPerson(persons[0])).toMatchObject({ jobTitle: null, birthday: null, info: {} })
  })

  it('удалённая персона не тянет организацию в свои проекты', () => {
    const own = indexDeals(
      [],
      [
        { id: 5, org_id: 6, is_deleted: true },
        { id: 7, org_id: 8 },
      ],
    )
    expect([...own.organizationPersons.keys()]).toEqual([8])
  })

  it('запись не той формы — ошибка без данных записи', () => {
    expect(() => toPerson({ id: 'x', name: 'Вигадана Особа' })).toThrow(
      /person: запись не той формы/,
    )
    expect(() => toPerson({ id: 5, name: 'Вигадана Особа' })).toThrow(
      'Pipedrive person 5: нет update_time',
    )
  })
})

describe('проекты записи (projectsOf)', () => {
  it('сделки в воронках ALPI и «Франч» — оба проекта; без сделок — ALPI', async () => {
    expect(await projectsOf(sync.appDb, 'contact', 901, index)).toEqual([alpi, franch])
    expect(await projectsOf(sync.appDb, 'contact', 902, index)).toEqual([alpi])
    expect(await projectsOf(sync.appDb, 'organization', 801, index)).toEqual([alpi, franch])
    expect(await projectsOf(sync.appDb, 'organization', 802, index)).toEqual([alpi])
  })

  it('организация — и в проектах своих персон', async () => {
    const own = indexDeals(
      [{ pipeline_id: PIPELINE_FRANCH, person_id: 77, org_id: null }],
      [{ id: 77, org_id: 66 }],
    )
    expect(await projectsOf(sync.appDb, 'organization', 66, own)).toEqual([franch])
  })
})

describe('запись', () => {
  beforeAll(async () => {
    await load()
  })

  it('контакт со сделками в ALPI и «Франч» — копия в каждом, ссылки на один id; без сделок — в ALPI', async () => {
    const both = await copies('contact', 901)
    expect(both.map((c) => c.project_id)).toEqual([alpi, franch].sort())
    expect(new Set(both.map((c) => c.entity_id)).size).toBe(2)
    expect((await copies('contact', 902)).map((c) => c.project_id)).toEqual([alpi])
    expect((await copies('organization', 802)).map((c) => c.project_id)).toEqual([alpi])
  })

  it('телефоны, email, организация, поля и даты — как в Pipedrive', async () => {
    for (const project of [alpi, franch]) {
      const id = await copyIn('contact', 901, project)
      const row = await contactRow(id)
      expect(row.project_id).toBe(project)
      expect([row.first_name, row.last_name]).toEqual(['Вигадана', 'Особа'])
      expect(row.organization_id).toBe(await copyIn('organization', 801, project))
      expect(Object.values(row.custom)).toEqual(['Вебінар'])
      expect(new Date(row.created_at).toISOString()).toBe(new Date(T1).toISOString())
      expect(new Date(row.updated_at).toISOString()).toBe(new Date(T2).toISOString())
      const phones = await sync.owner
        .selectFrom('contact_phone')
        .select(['phone', 'is_primary'])
        .where('contact_id', '=', id)
        .orderBy('is_primary', 'desc')
        .orderBy('phone')
        .execute()
      expect(phones).toEqual([
        { phone: '+380500000001', is_primary: true },
        { phone: '+380 50 000 00 02', is_primary: false },
      ])
      const emails = await sync.owner
        .selectFrom('contact_email')
        .select(['email', 'is_primary'])
        .where('contact_id', '=', id)
        .execute()
      expect(emails).toEqual([{ email: 'vygadana.osoba@example.test', is_primary: true }])
      const unmapped = await sync.owner
        .selectFrom('pipedrive_unmapped')
        .select('data')
        .where('project_id', '=', project)
        .where('entity_type', '=', 'contact')
        .where('entity_id', '=', '901')
        .executeTakeFirstOrThrow()
      expect(unmapped.data).toEqual({ [STANDARD_FIELDS_KEY]: { phones: ['не номер'] } })

      const org = await organizationRow(await copyIn('organization', 801, project))
      expect(org.name).toBe('ТОВ Вигадка')
      expect(org.address).toBe('м. Вигаданськ, вул. Несправжня, 1')
      expect(Object.values(org.custom)).toHaveLength(1)
      const option = await sync.owner
        .selectFrom('external_link')
        .select('entity_id')
        .where('project_id', '=', project)
        .where('entity_type', '=', 'field_option')
        .where('external_id', '=', `${ORG_KIND_KEY}:72`)
        .executeTakeFirstOrThrow()
      expect(Object.values(org.custom)).toEqual([option.entity_id])
      expect(new Date(org.updated_at).toISOString()).toBe(new Date(T2).toISOString())
    }
  })

  it('владелец контакта — участник по ответственному персоны, отключённый — отключённым участником', async () => {
    const disabled = syncedUser(PD_DISABLED)
    for (const project of [alpi, franch]) {
      const row = await contactRow(await copyIn('contact', 901, project))
      expect(row.owner_id).toBe(disabled.userId)
      expect(await memberDisabled(project, disabled.userId)).toBe(true)
    }
  })

  it('владелец организации — участник по ответственному организации, во «Франче» — участник «Франча»; в pipedrive_unmapped его нет', async () => {
    const active = syncedUser(PD_ACTIVE)
    for (const project of [alpi, franch]) {
      const org = await organizationRow(await copyIn('organization', 801, project))
      expect(org.owner_id).toBe(active.userId)
      expect(await memberDisabled(project, active.userId)).toBe(false)
    }
    const unmapped = await sync.owner
      .selectFrom('pipedrive_unmapped')
      .select('data')
      .where('entity_type', '=', 'organization')
      .execute()
    expect(JSON.stringify(unmapped)).not.toContain('owner')
  })

  it('ответственный не сопоставлен — копия не пишется, проблема UNKNOWN_USER блокирующая', async () => {
    const raw = { ...(byId(pd.persons, 902) as object), id: 905, owner_id: PD_NO_EMAIL }
    const writes = await upsertContact(ctxContacts, raw, targets(alpi))
    expect(writes).toEqual([{ projectId: alpi, id: null, outcome: 'blocked' }])
    expect(await copies('contact', 905)).toEqual([])
    const issue = await sync.owner
      .selectFrom('pipedrive_issue')
      .select(['code', 'blocking', 'project_id'])
      .where('entity', '=', 'user')
      .where('pipedrive_id', '=', String(PD_NO_EMAIL))
      .where('resolved_at', 'is', null)
      .executeTakeFirstOrThrow()
    expect(issue).toEqual({ code: 'UNKNOWN_USER', blocking: true, project_id: null })
  })

  it('организации контакта в проекте нет — без организации и PENDING_LINK; появилась — досвязывается', async () => {
    const raw = { ...(byId(pd.persons, 902) as object), id: 906, org_id: 807 }
    const [first] = await upsertContact(ctxContacts, raw, targets(alpi))
    expect(first?.outcome).toBe('created')
    expect((await contactRow(first?.id ?? '')).organization_id).toBeNull()
    const pending = () =>
      sync.owner
        .selectFrom('pipedrive_issue')
        .select(['code', 'blocking', 'resolved_at'])
        .where('entity', '=', 'person')
        .where('pipedrive_id', '=', '906')
        .execute()
    expect(await pending()).toMatchObject([
      { code: 'PENDING_LINK', blocking: false, resolved_at: null },
    ])

    await upsertOrganization(
      ctxOrganizations,
      { ...(byId(pd.organizations, 802) as object), id: 807 },
      targets(alpi),
    )
    const [again] = await upsertContact(ctxContacts, raw, targets(alpi))
    expect(again?.outcome).toBe('unchanged')
    expect((await contactRow(first?.id ?? '')).organization_id).toBe(
      await copyIn('organization', 807, alpi),
    )
    expect((await pending())[0]?.resolved_at).not.toBeNull()
  })

  describe('телефоны', () => {
    const PHONE = '067 000 00 77'
    const person = (id: number, phones: unknown[], update_time = T1) => ({
      id,
      name: 'Телефонна Особа',
      phones,
      emails: [],
      add_time: T1,
      update_time,
      custom_fields: {},
    })
    const phonesOf = async (id: number) =>
      sync.owner
        .selectFrom('contact_phone')
        .select(['phone', 'phone_key', 'label', 'is_primary'])
        .where('contact_id', '=', await copyIn('contact', id, alpi))
        .orderBy('is_primary', 'desc')
        .orderBy('phone')
        .execute()

    it('общий номер — у каждого из трёх контактов', async () => {
      for (const id of [931, 932, 933]) {
        await upsertContact(ctxContacts, person(id, [{ value: PHONE }]), targets(alpi))
      }
      for (const id of [931, 932, 933]) {
        expect(await phonesOf(id)).toEqual([
          { phone: PHONE, phone_key: '+380670000077', label: null, is_primary: true },
        ])
      }
    })

    it('изменение одной подписи — тоже изменение', async () => {
      const [write] = await upsertContact(
        ctxContacts,
        person(931, [{ value: PHONE, label: 'work' }], T2),
        targets(alpi),
      )
      expect(write?.outcome).toBe('updated')
      expect(await phonesOf(931)).toMatchObject([{ phone: PHONE, label: 'work' }])
    })

    it('повтор той же версии переписывает номера прежней загрузки, правку в CRM — нет', async () => {
      const id = await copyIn('contact', 932, alpi)
      const raw = person(932, [{ value: PHONE, label: 'work' }, { value: '101' }])
      const old = () =>
        sync.owner
          .updateTable('contact_phone')
          .set({ phone: '+380670000077', label: null })
          .where('contact_id', '=', id)
          .where('is_primary', '=', true)
          .execute()
      await old()
      const [write] = await upsertContact(ctxContacts, raw, targets(alpi))
      expect(write?.outcome).toBe('unchanged')
      const written = [
        { phone: PHONE, label: 'work' },
        { phone: '101', label: null },
      ]
      expect(await phonesOf(932)).toMatchObject(written)
      // Изменение в CRM сдвигает updated_at контакта: старая версия Pipedrive его не трогает.
      await old()
      await sync.owner
        .updateTable('contact')
        .set({ updated_at: new Date(T3) })
        .where('id', '=', id)
        .execute()
      await upsertContact(ctxContacts, raw, targets(alpi))
      expect(await phonesOf(932)).toMatchObject([{ phone: '+380670000077' }, { phone: '101' }])
    })
  })

  it('повтор — без дублей; старый update_time не перезаписывает, новый — перезаписывает', async () => {
    const before = await Promise.all(
      (['contact', 'organization', 'contact_phone', 'contact_email'] as const).map(countRows),
    )
    const again = await load()
    expect(again.every((w) => w.outcome === 'unchanged')).toBe(true)
    const after = await Promise.all(
      (['contact', 'organization', 'contact_phone', 'contact_email'] as const).map(countRows),
    )
    expect(after).toEqual(before)

    const original = byId(pd.persons, 901) as Record<string, unknown>
    const stale = { ...original, first_name: 'Застаріле', update_time: T1 }
    const staleWrites = await upsertContact(ctxContacts, stale, targets(alpi, franch))
    expect(staleWrites.map((w) => w.outcome)).toEqual(['unchanged', 'unchanged'])
    expect((await contactRow(await copyIn('contact', 901, alpi))).first_name).toBe('Вигадана')

    const fresh = {
      ...original,
      first_name: 'Оновлена',
      phones: [{ value: '+380500000003', primary: true }],
      update_time: T3,
    }
    const freshWrites = await upsertContact(ctxContacts, fresh, targets(alpi, franch))
    expect(freshWrites.map((w) => w.outcome)).toEqual(['updated', 'updated'])
    const row = await contactRow(await copyIn('contact', 901, alpi))
    expect(row.first_name).toBe('Оновлена')
    expect(new Date(row.updated_at).toISOString()).toBe(new Date(T3).toISOString())
    const phones = await sync.owner
      .selectFrom('contact_phone')
      .select('phone')
      .where('contact_id', '=', row.id)
      .execute()
    expect(phones).toEqual([{ phone: '+380500000003' }])
    // Телефон без ошибок — стандартных полей в pipedrive_unmapped больше нет.
    const unmapped = await sync.owner
      .selectFrom('pipedrive_unmapped')
      .select('data')
      .where('project_id', '=', alpi)
      .where('entity_type', '=', 'contact')
      .where('entity_id', '=', '901')
      .executeTakeFirstOrThrow()
    expect(unmapped.data).not.toHaveProperty(STANDARD_FIELDS_KEY)
    expect(await copies('contact', 901)).toHaveLength(2)
  })

  it('mergeLinked — ссылка у победителя, проигравшая в корзине', async () => {
    const winner = await copyIn('contact', 903, alpi)
    const loser = await copyIn('contact', 904, alpi)
    await mergeLinked(sync.appDb, 'contact', 904, 903)
    expect(await copies('contact', 904)).toEqual([{ project_id: alpi, entity_id: winner }])
    expect((await contactRow(loser)).deleted_at).not.toBeNull()
    expect((await contactRow(winner)).deleted_at).toBeNull()
    // Повтор ничего не меняет.
    await mergeLinked(sync.appDb, 'contact', 904, 903)
    expect(await copies('contact', 904)).toEqual([{ project_id: alpi, entity_id: winner }])
  })

  it('mergeLinked — копии победителя в проекте нет: копия проигравшей становится его копией', async () => {
    const loser = await copyIn('organization', 801, franch)
    await upsertOrganization(
      ctxOrganizations,
      { ...(byId(pd.organizations, 802) as object), id: 808 },
      targets(alpi),
    )
    await mergeLinked(sync.appDb, 'organization', 801, 808)
    const winnerCopies = await copies('organization', 808)
    expect(winnerCopies).toContainEqual({ project_id: franch, entity_id: loser })
    expect((await organizationRow(loser)).deleted_at).toBeNull()
  })

  it('trashLinked — в корзине, не стёрта, ссылка осталась', async () => {
    const id = await copyIn('contact', 902, alpi)
    expect(await trashLinked(sync.appDb, 'contact', 902)).toEqual([alpi])
    const row = await contactRow(id)
    expect(row.deleted_at).not.toBeNull()
    expect(row.deleted_by).toBeNull()
    expect(await copies('contact', 902)).toEqual([{ project_id: alpi, entity_id: id }])
    expect(await trashLinked(sync.appDb, 'contact', 902)).toEqual([])
  })

  it('удалена в Pipedrive (is_deleted) — копия в корзину, новой копии нет', async () => {
    await upsertIn('contact', record('contact', 1000))
    const writes = await upsertContact(
      ctxContacts,
      record('contact', 1000, { is_deleted: true, update_time: T3 }),
      targets(alpi, franch),
    )
    expect(writes.map((w) => w.outcome)).toEqual(['trashed', 'skipped'])
    expect((await contactRow(await copyIn('contact', 1000, alpi))).deleted_at).not.toBeNull()
    expect(await copies('contact', 1000)).toHaveLength(1)
  })

  for (const entity of ['contact', 'organization'] as const) {
    it(`${entity}: удаление пишет update_time в updated_at — старая живая версия из корзины не возвращает, новая возвращает`, async () => {
      const [created] = await upsertIn(entity, record(entity, 1001))
      const id = created?.id ?? ''
      const [deleted] = await upsertIn(
        entity,
        record(entity, 1001, { is_deleted: true, update_time: T3 }),
      )
      expect(deleted?.outcome).toBe('trashed')
      let row = await rowOf(entity, id)
      expect(row.deleted_at).not.toBeNull()
      expect(new Date(row.updated_at).toISOString()).toBe(new Date(T3).toISOString())

      const [stale] = await upsertIn(entity, record(entity, 1001, { update_time: T2 }))
      expect(stale?.outcome).toBe('unchanged')
      expect((await rowOf(entity, id)).deleted_at).not.toBeNull()

      const [restored] = await upsertIn(entity, record(entity, 1001, { update_time: T4 }))
      expect(restored?.outcome).toBe('updated')
      row = await rowOf(entity, id)
      expect(row.deleted_at).toBeNull()
      expect(new Date(row.updated_at).toISOString()).toBe(new Date(T4).toISOString())
    })

    it(`${entity}: удаление id проигравшего после объединения не трогает живую копию победителя`, async () => {
      // trashLinked (ночная сверка тикета 16).
      await upsertIn(entity, record(entity, 1010))
      await upsertIn(entity, record(entity, 1011))
      const winner = await copyIn(entity, 1010, alpi)
      await mergeLinked(sync.appDb, entity, 1011, 1010)
      expect(await trashLinked(sync.appDb, entity, 1011)).toEqual([])
      expect((await rowOf(entity, winner)).deleted_at).toBeNull()
      expect(await copies(entity, 1011)).toEqual([])
      // Сам победитель удалён — копия в корзину: других id у неё больше нет.
      expect(await trashLinked(sync.appDb, entity, 1010)).toEqual([alpi])
      expect((await rowOf(entity, winner)).deleted_at).not.toBeNull()

      // is_deleted проигравшего в обычной записи.
      await upsertIn(entity, record(entity, 1020))
      await upsertIn(entity, record(entity, 1021))
      const winner2 = await copyIn(entity, 1020, alpi)
      await mergeLinked(sync.appDb, entity, 1021, 1020)
      const [write] = await upsertIn(
        entity,
        record(entity, 1021, { is_deleted: true, update_time: T3 }),
      )
      expect(write).toEqual({ projectId: alpi, id: winner2, outcome: 'unlinked' })
      expect((await rowOf(entity, winner2)).deleted_at).toBeNull()
      expect(await copies(entity, 1021)).toEqual([])
    })

    it(`${entity}: копии победителя в проекте не было — удаление проигравшего оставляет её копию победителю`, async () => {
      await upsertIn(entity, record(entity, 1030), [alpi])
      await upsertIn(entity, record(entity, 1031), [franch])
      const loserCopy = await copyIn(entity, 1031, franch)
      await mergeLinked(sync.appDb, entity, 1031, 1030)
      expect(await trashLinked(sync.appDb, entity, 1031)).toEqual([])
      expect((await rowOf(entity, loserCopy)).deleted_at).toBeNull()
      expect(await copies(entity, 1031)).toEqual([])
      expect(await copies(entity, 1030)).toContainEqual({
        project_id: franch,
        entity_id: loserCopy,
      })
    })
  }

  it('объединение организаций переводит контакты проигравшей на победителя', async () => {
    await upsertIn('organization', record('organization', 1040))
    await upsertIn('organization', record('organization', 1041))
    const [contact] = await upsertIn('contact', record('contact', 1042, { org_id: 1041 }))
    await mergeLinked(sync.appDb, 'organization', 1041, 1040)
    expect((await contactRow(contact?.id ?? '')).organization_id).toBe(
      await copyIn('organization', 1040, alpi),
    )
  })

  it('удаление и объединение персоны закрывают её PENDING_LINK', async () => {
    const pending = async (pdId: number) =>
      sync.owner
        .selectFrom('pipedrive_issue')
        .select('resolved_at')
        .where('entity', '=', 'person')
        .where('pipedrive_id', '=', String(pdId))
        .where('code', '=', 'PENDING_LINK')
        .executeTakeFirstOrThrow()
    await upsertIn('contact', record('contact', 1050, { org_id: 9999 }))
    expect((await pending(1050)).resolved_at).toBeNull()
    await upsertIn('contact', record('contact', 1050, { is_deleted: true, update_time: T3 }))
    expect((await pending(1050)).resolved_at).not.toBeNull()

    await upsertIn('contact', record('contact', 1051, { org_id: 9999 }))
    await upsertIn('contact', record('contact', 1052))
    expect((await pending(1051)).resolved_at).toBeNull()
    await mergeLinked(sync.appDb, 'contact', 1051, 1052)
    expect((await pending(1051)).resolved_at).not.toBeNull()
  })

  it('в проекты записи входят проекты, где копия уже есть', async () => {
    await upsertIn('contact', record('contact', 1060), [franch])
    expect(await projectsOf(sync.appDb, 'contact', 1060, index)).toEqual([franch])
    expect(await projectTargets(sync.appDb, 'contact', 1060, null)).toEqual([
      { projectId: franch, addOwnerMember: false },
    ])
  })

  it('после ensureMember проектные UNKNOWN_USER и MEMBER_NOT_DISABLED пользователя закрываются', async () => {
    for (const code of ['UNKNOWN_USER', 'MEMBER_NOT_DISABLED']) {
      await raiseIssue(sync.appDb, {
        entity: 'user',
        pipedriveId: PD_ACTIVE,
        projectId: alpi,
        code,
        blocking: code === 'UNKNOWN_USER',
      })
    }
    await upsertIn('organization', record('organization', 1070, { owner_id: PD_ACTIVE }))
    const open = await sync.owner
      .selectFrom('pipedrive_issue')
      .select('code')
      .where('entity', '=', 'user')
      .where('pipedrive_id', '=', String(PD_ACTIVE))
      .where('project_id', '=', alpi)
      .where('resolved_at', 'is', null)
      .execute()
    expect(open).toEqual([])
  })

  it('организация во «Франче» по сделкам и в ALPI только через персону — в ALPI участие не заводится', async () => {
    const synced = await upsertUser(sync.appDb, {
      id: PD_FRANCH_ONLY,
      email: 'pd-504@example.test',
      name: 'Менеджер 504',
      active: true,
    })
    if (!synced) throw new Error('пользователь 504 не сопоставлен')
    users.set(PD_FRANCH_ONLY, synced)
    const own = indexDeals(
      [{ pipeline_id: PIPELINE_FRANCH, person_id: null, org_id: 1080 }],
      [{ id: 1081, org_id: 1080 }],
    )
    const byProject = (t: ProjectTarget[]) =>
      Object.fromEntries(t.map((x) => [x.projectId, x.addOwnerMember]))
    const targets = await projectTargets(sync.appDb, 'organization', 1080, own)
    expect(byProject(targets)).toEqual({ [alpi]: false, [franch]: true })
    expect(await projectTargets(sync.appDb, 'contact', 1081, own)).toEqual([
      { projectId: alpi, addOwnerMember: true },
    ])

    await upsertOrganization(
      ctxOrganizations,
      record('organization', 1080, { owner_id: PD_FRANCH_ONLY }),
      targets,
    )
    expect((await organizationRow(await copyIn('organization', 1080, alpi))).owner_id).toBeNull()
    expect(await memberDisabled(alpi, synced.userId)).toBeUndefined()
    expect((await organizationRow(await copyIn('organization', 1080, franch))).owner_id).toBe(
      synced.userId,
    )
    expect(await memberDisabled(franch, synced.userId)).toBe(false)

    // Уже участник ALPI — владелец ставится и там.
    await sync.owner
      .insertInto('project_member')
      .values({
        project_id: alpi,
        user_id: synced.userId,
        role_id: sync.owner
          .selectFrom('role')
          .select('id')
          .where('project_id', '=', alpi)
          .where('template_key', '=', 'manager'),
      })
      .execute()
    await upsertOrganization(
      ctxOrganizations,
      record('organization', 1080, { owner_id: PD_FRANCH_ONLY, update_time: T2 }),
      targets,
    )
    expect((await organizationRow(await copyIn('organization', 1080, alpi))).owner_id).toBe(
      synced.userId,
    )
  })

  for (const entity of ['contact', 'organization'] as const) {
    it(`${entity}: удаление победителя после объединения кладёт копию в корзину`, async () => {
      // Копии обеих записей в проекте.
      await upsertIn(entity, record(entity, 1110))
      await upsertIn(entity, record(entity, 1111))
      const winner = await copyIn(entity, 1110, alpi)
      await mergeLinked(sync.appDb, entity, 1111, 1110)
      const [write] = await upsertIn(
        entity,
        record(entity, 1110, { is_deleted: true, update_time: T3 }),
      )
      expect(write?.outcome).toBe('trashed')
      expect((await rowOf(entity, winner)).deleted_at).not.toBeNull()

      // Копии победителя не было: копия проигравшей стала его копией.
      await upsertIn(entity, record(entity, 1121), [franch])
      const copy = await copyIn(entity, 1121, franch)
      await mergeLinked(sync.appDb, entity, 1121, 1120)
      expect(await trashLinked(sync.appDb, entity, 1120)).toEqual([franch])
      expect((await rowOf(entity, copy)).deleted_at).not.toBeNull()
    })

    it(`${entity}: победитель удалён раньше проигравшего и восстановлен — одна живая копия`, async () => {
      await upsertIn(entity, record(entity, 1160))
      await upsertIn(entity, record(entity, 1161))
      const winner = await copyIn(entity, 1160, alpi)
      await mergeLinked(sync.appDb, entity, 1161, 1160)
      // Удаление победителя: копия в корзину, ссылка проигравшего снята.
      await upsertIn(entity, record(entity, 1160, { is_deleted: true, update_time: T3 }))
      expect((await rowOf(entity, winner)).deleted_at).not.toBeNull()
      expect(await copies(entity, 1161)).toEqual([])
      // Восстановление в Pipedrive возвращает ту же копию, второй не появляется.
      const [restored] = await upsertIn(entity, record(entity, 1160, { update_time: T4 }))
      expect(restored?.id).toBe(winner)
      expect((await rowOf(entity, winner)).deleted_at).toBeNull()
      expect(await copies(entity, 1160)).toEqual([{ project_id: alpi, entity_id: winner }])
      // Сверка удаляет проигравшего: копия победителя остаётся живой.
      expect(await trashLinked(sync.appDb, entity, 1161)).toEqual([])
      expect((await rowOf(entity, winner)).deleted_at).toBeNull()

      // Тот же путь через trashLinked: ссылка проигравшего снимается вместе с корзиной.
      await upsertIn(entity, record(entity, 1170))
      await upsertIn(entity, record(entity, 1171))
      const kept = await copyIn(entity, 1170, alpi)
      await mergeLinked(sync.appDb, entity, 1171, 1170)
      expect(await trashLinked(sync.appDb, entity, 1170)).toEqual([alpi])
      expect(await copies(entity, 1171)).toEqual([])
      expect(await copies(entity, 1170)).toEqual([{ project_id: alpi, entity_id: kept }])
    })
  }

  for (const [entity, pdId, pdOwner] of [
    ['organization', 1130, PD_LATE_OWNER],
    ['contact', 1131, PD_LATE_CONTACT_OWNER],
  ] as const) {
    it(`${entity}, та же версия: копия без владельца получает его, когда в проекте можно завести участие`, async () => {
      const synced = await syncUser(pdOwner)
      const raw = record(entity, pdId, { owner_id: pdOwner })
      await writeTo(entity, raw, [{ projectId: franch, addOwnerMember: false }])
      const id = await copyIn(entity, pdId, franch)
      const before = await rowOf(entity, id)
      expect(before.owner_id).toBeNull()

      const [write] = await writeTo(entity, raw, targets(franch))
      expect(write?.outcome).toBe('unchanged')
      const after = await rowOf(entity, id)
      expect(after.owner_id).toBe(synced.userId)
      expect(new Date(after.updated_at).toISOString()).toBe(
        new Date(before.updated_at).toISOString(),
      )
    })
  }

  it('та же версия без права на участие: участие не заводится, копия без владельца', async () => {
    const synced = await syncUser(PD_NO_RIGHT)
    const raw = record('organization', 1132, { owner_id: PD_NO_RIGHT })
    const noRight = [{ projectId: alpi, addOwnerMember: false }]
    await writeTo('organization', raw, noRight)
    const [write] = await writeTo('organization', raw, noRight)
    expect(write?.outcome).toBe('unchanged')
    expect((await organizationRow(await copyIn('organization', 1132, alpi))).owner_id).toBeNull()
    expect(await memberDisabled(alpi, synced.userId)).toBeUndefined()
  })

  it('та же версия без права на участие: ответственный стал участником позже — владелец ставится, updated_at прежний (тикет 23)', async () => {
    const synced = await syncUser(PD_MEMBER_LATER)
    const raw = record('organization', 1135, { owner_id: PD_MEMBER_LATER })
    const noRight = [{ projectId: alpi, addOwnerMember: false }]
    await writeTo('organization', raw, noRight)
    const id = await copyIn('organization', 1135, alpi)
    const before = await organizationRow(id)
    expect(before.owner_id).toBeNull()
    // Участие заводит другая запись — как сделки и персоны после организаций в загрузке.
    await writeTo('contact', record('contact', 1136, { owner_id: PD_MEMBER_LATER }), targets(alpi))
    expect(await memberDisabled(alpi, synced.userId)).toBe(false)

    const [write] = await writeTo('organization', raw, noRight)
    expect(write?.outcome).toBe('unchanged')
    const after = await organizationRow(id)
    expect(after.owner_id).toBe(synced.userId)
    expect(new Date(after.updated_at).toISOString()).toBe(new Date(before.updated_at).toISOString())
  })

  it('та же версия: копия в корзине владельца не получает, участие не заводится', async () => {
    const synced = await syncUser(PD_TRASHED_OWNER)
    const raw = record('organization', 1133, { owner_id: PD_TRASHED_OWNER })
    await writeTo('organization', raw, [{ projectId: franch, addOwnerMember: false }])
    expect(await trashLinked(sync.appDb, 'organization', 1133)).toEqual([franch])
    const [write] = await writeTo('organization', raw, targets(franch))
    expect(write?.outcome).toBe('unchanged')
    const row = await organizationRow(await copyIn('organization', 1133, franch))
    expect(row.deleted_at).not.toBeNull()
    expect(row.owner_id).toBeNull()
    expect(await memberDisabled(franch, synced.userId)).toBeUndefined()
  })

  it('без права на участие ссылка ответственного на другую учётную запись не стирает владельца', async () => {
    const active = syncedUser(PD_ACTIVE)
    await syncUser(PD_LINK_CONFLICT)
    const other = await syncUser(PD_LINK_OTHER)
    // В ALPI id Pipedrive ответственного уже связан с учётной записью другого пользователя.
    await sync.owner
      .insertInto('external_link')
      .values({
        project_id: alpi,
        entity_type: 'user',
        entity_id: other.userId,
        source: 'pipedrive',
        external_id: String(PD_LINK_CONFLICT),
      })
      .execute()
    await upsertIn('organization', record('organization', 1134, { owner_id: PD_ACTIVE }))
    const [write] = await writeTo(
      'organization',
      record('organization', 1134, { owner_id: PD_LINK_CONFLICT, update_time: T2 }),
      [{ projectId: alpi, addOwnerMember: false }],
    )
    expect(write?.outcome).toBe('updated')
    expect((await organizationRow(await copyIn('organization', 1134, alpi))).owner_id).toBe(
      active.userId,
    )
  })

  it('организация без своих сделок: персона во «Франче» и персона без сделок — участие нигде не заводится', async () => {
    const synced = await upsertUser(sync.appDb, {
      id: PD_PERSONS_ONLY,
      email: 'pd-506@example.test',
      name: 'Менеджер 506',
      active: true,
    })
    if (!synced) throw new Error('пользователь 506 не сопоставлен')
    users.set(PD_PERSONS_ONLY, synced)
    const own = indexDeals(
      [{ pipeline_id: PIPELINE_FRANCH, person_id: 1141, org_id: null }],
      [
        { id: 1141, org_id: 1140 },
        { id: 1142, org_id: 1140 },
      ],
    )
    const found = await projectTargets(sync.appDb, 'organization', 1140, own)
    expect(Object.fromEntries(found.map((t) => [t.projectId, t.addOwnerMember]))).toEqual({
      [alpi]: false,
      [franch]: false,
    })
    await upsertOrganization(
      ctxOrganizations,
      record('organization', 1140, { owner_id: PD_PERSONS_ONLY }),
      found,
    )
    expect(await memberDisabled(alpi, synced.userId)).toBeUndefined()
    expect(await memberDisabled(franch, synced.userId)).toBeUndefined()
    expect((await organizationRow(await copyIn('organization', 1140, alpi))).owner_id).toBeNull()
  })

  it('без права на участие несопоставимый ответственный не стирает прежнего владельца', async () => {
    const active = syncedUser(PD_ACTIVE)
    await upsertIn('organization', record('organization', 1150, { owner_id: PD_ACTIVE }))
    const [write] = await upsertOrganization(
      ctxOrganizations,
      record('organization', 1150, { owner_id: PD_NO_EMAIL, update_time: T2 }),
      [{ projectId: alpi, addOwnerMember: false }],
    )
    expect(write?.outcome).toBe('updated')
    expect((await organizationRow(await copyIn('organization', 1150, alpi))).owner_id).toBe(
      active.userId,
    )
  })

  for (const entity of ['contact', 'organization'] as const) {
    it(`${entity}: значение поля без места в CRM — UNMAPPED_FIELD (не блокирующая) после записи`, async () => {
      const key = `u${(entity === 'contact' ? '1' : '2').padStart(39, '0')}`
      const id = entity === 'contact' ? 1180 : 1181
      const [write] = await upsertIn(entity, record(entity, id, { custom_fields: { [key]: 'x' } }))
      expect(write?.outcome).toBe('created')
      const raised = await sync.owner
        .selectFrom('pipedrive_issue')
        .select(['code', 'project_id', 'blocking', 'resolved_at'])
        .where('entity', '=', entity === 'contact' ? 'person_field' : 'organization_field')
        .where('pipedrive_id', '=', key)
        .execute()
      expect(raised).toEqual([
        { code: 'UNMAPPED_FIELD', project_id: alpi, blocking: false, resolved_at: null },
      ])
    })

    it(`${entity}: поле завели после записи — та же версия дописывает значение, старая — нет; проблема закрыта, когда значений без поля не осталось`, async () => {
      const key = `u${(entity === 'contact' ? '3' : '4').padStart(39, '0')}`
      const ids = entity === 'contact' ? [1182, 1183] : [1184, 1185]
      const raw = (id: number, extra: Record<string, unknown> = {}) =>
        record(entity, id, { custom_fields: { [key]: `x${id}` }, update_time: T2, ...extra })
      for (const id of ids) await upsertIn(entity, raw(id))
      const own = entity === 'contact' ? ctxContacts : ctxOrganizations
      const [sample] = own.fields.values()
      if (!sample) throw new Error('нет описаний полей')
      const late: PdField = { ...sample, key, name: 'Пізнє поле', type: 'varchar', options: [] }
      await syncProjectFields(sync.appDb, alpi, entity, [late], new Set([key]))
      // Поле дописывает ждавшие значения сразу (late-fields.test.ts); здесь — как было бы без этого.
      await sql`
        with waiting as (
          select u.id, u.entity_id as value, l.entity_id as record from pipedrive_unmapped u
          join external_link l on l.project_id = u.project_id and l.entity_type = u.entity_type
            and l.external_id = u.entity_id
          where u.project_id = ${alpi}::uuid and u.entity_type = ${entity}
            and u.entity_id in (${sql.join(ids.map(String))})
        ), emptied as (
          update ${sql.table(entity)} t set custom = '{}'::jsonb from waiting w
          where t.id::text = w.record
        )
        update pipedrive_unmapped u set data = u.data || jsonb_build_object(
          'custom_fields', jsonb_build_object(${key}::text, 'x' || w.value))
        from waiting w where u.id = w.id
      `.execute(sync.owner)
      await sync.owner
        .updateTable('pipedrive_issue')
        .set({ resolved_at: null })
        .where('pipedrive_id', '=', key)
        .execute()
      const fields = new Map([...own.fields, [key, late]])
      const again = async (id: number, extra?: Record<string, unknown>) => {
        const write = entity === 'contact' ? upsertContact : upsertOrganization
        const [result] = await write({ ...own, fields }, raw(id, extra), targets(alpi))
        expect(result?.outcome).toBe('unchanged')
        const row = await copyIn(entity, id, alpi)
        const { custom, updated_at } =
          entity === 'contact' ? await contactRow(row) : await organizationRow(row)
        expect(new Date(updated_at).toISOString()).toBe(new Date(T2).toISOString())
        return Object.values(custom as Record<string, unknown>)
      }
      const open = async () => {
        await closeFilledFields(sync.appDb, alpi)
        const rows = await sync.owner
          .selectFrom('pipedrive_issue')
          .select('code')
          .where('pipedrive_id', '=', key)
          .where('resolved_at', 'is', null)
          .execute()
        return rows.map((r) => r.code)
      }
      const [first = 0, second = 0] = ids
      expect(await again(first, { update_time: T1 })).toEqual([])
      expect(await again(first)).toEqual([`x${first}`])
      expect(await open()).toEqual(['UNMAPPED_FIELD'])
      expect(await again(second)).toEqual([`x${second}`])
      expect(await open()).toEqual([])
    })
  }

  it('должность, день рождения, метки и мессенджеры: блок карточки их читает, повтор ничего не меняет', async () => {
    const own = { ...ctxContacts, labels: new Map([[31, 'Постійний']]) }
    const list = targets(alpi)
    const raw = {
      ...persons[0],
      id: 960,
      org_id: null,
      update_time: T2,
      job_title: 'Директор',
      birthday: '1990-02-28',
      label_ids: [31],
      im: [{ value: 'osoba_test', primary: true, label: 'telegram' }],
    }
    // Прежняя загрузка этих полей не читала: та же версия дописывает их.
    const { job_title: _, birthday: __, label_ids: ___, im: ____, ...before } = raw
    const [first] = await upsertContact(own, before, list)
    const id = first?.id ?? ''
    const card = () =>
      withProject(sync.appDb, first?.projectId ?? '', async (trx) => ({
        info: await contactPipedriveInfo(trx, id),
        contact: await trx
          .selectFrom('contact')
          .select(['job_title', 'updated_at'])
          .select(sql<string>`birthday::text`.as('birthday'))
          .where('id', '=', id)
          .executeTakeFirstOrThrow(),
        section: await trx
          .selectFrom('pipedrive_unmapped')
          .select(['data', 'updated_at'])
          .where('entity_type', '=', 'contact')
          .where('entity_id', '=', '960')
          .executeTakeFirst(),
      }))
    expect((await card()).info).toBeNull()
    expect(await upsertContact(own, raw, list)).toMatchObject([{ outcome: 'unchanged' }])
    const filled = await card()
    expect(filled.contact).toMatchObject({ job_title: 'Директор', birthday: '1990-02-28' })
    expect(filled.info).toEqual({
      labels: ['Постійний'],
      messengers: [{ label: 'telegram', value: 'osoba_test' }],
    })
    await upsertContact(own, raw, list)
    expect(await card()).toEqual(filled)

    // Правка человека в CRM новее версии Pipedrive: та же версия её не трогает.
    await sync.owner
      .updateTable('contact')
      .set({ job_title: 'Власниця', updated_at: new Date() })
      .where('id', '=', id)
      .execute()
    await upsertContact(own, raw, list)
    expect((await card()).contact.job_title).toBe('Власниця')
  })

  it('метки ещё нет в справочнике — проблема; появилась — та же версия пишет название и закрывает её', async () => {
    const list = targets(alpi)
    const raw = { ...persons[0], id: 962, org_id: null, update_time: T2, label_ids: [31, 32] }
    const withLabels = (...labels: [number, string][]) => ({
      ...ctxContacts,
      labels: new Map(labels),
    })
    const open = async (id: number) =>
      sync.owner
        .selectFrom('pipedrive_issue')
        .select(['entity', 'code', 'blocking'])
        .where('pipedrive_id', '=', String(id))
        .where('resolved_at', 'is', null)
        .execute()
    const pending = [{ entity: 'person', code: 'PENDING_LABEL', blocking: false }]
    const [first] = await upsertContact(withLabels([31, 'Постійний']), raw, list)
    const info = () =>
      withProject(sync.appDb, alpi, (trx) => contactPipedriveInfo(trx, first?.id ?? ''))
    expect(await info()).toEqual({ labels: ['Постійний'], messengers: [] })
    expect(await open(962)).toEqual(pending)
    const full = withLabels([31, 'Постійний'], [32, 'VIP'])
    expect(await upsertContact(full, raw, list)).toMatchObject([{ outcome: 'unchanged' }])
    expect(await info()).toEqual({ labels: ['Постійний', 'VIP'], messengers: [] })
    expect(await open(962)).toEqual([])

    // Контакт удалили или слили — ждать нечего.
    for (const [id, gone] of [
      [963, () => trashLinked(sync.appDb, 'contact', 963)],
      [964, () => mergeLinked(sync.appDb, 'contact', 964, 962)],
    ] as const) {
      await upsertContact(withLabels(), { ...raw, id }, list)
      expect(await open(id)).toEqual(pending)
      await gone()
      expect(await open(id)).toEqual([])
    }
  })

  it('неверный день рождения — проблема без самой даты, контакт записан', async () => {
    const list = targets(alpi)
    const raw = { ...persons[0], id: 961, org_id: null, birthday: '0190-02-28' }
    expect(await upsertContact(ctxContacts, raw, list)).toMatchObject([{ outcome: 'created' }])
    const issues = await sync.owner
      .selectFrom('pipedrive_issue')
      .select(['pipedrive_id', 'code', 'blocking'])
      .where('entity', '=', 'person_field')
      .where('pipedrive_id', 'like', 'birthday%')
      .execute()
    expect(issues).toEqual([{ pipedrive_id: 'birthday', code: 'UNMAPPED_FIELD', blocking: false }])
  })

  it('неизвестный язык у персоны записи не мешает: контакт записан без языка (тикет crm-tasks/19)', async () => {
    const values = () =>
      sync.owner.selectFrom('contact_language').select(['project_id', 'code']).execute()
    const before = await values()
    const raw = { ...persons[0], id: 979, org_id: null, language: 'Есперанто' }
    const written = await upsertContact(ctxContacts, raw, targets(alpi))
    expect(written).toMatchObject([{ outcome: 'created' }])
    expect(await contactRow(await copyIn('contact', 979, alpi))).toMatchObject({
      first_name: 'Вигадана',
      language: null,
    })
    expect(await values()).toEqual(before)
  })

  it('исходящих событий нет, change_log пуст, пометок «возможный дубль» нет', async () => {
    const events = await sync.owner.selectFrom('webhook_event').select('id').execute()
    expect(events).toEqual([])
    const log = await sync.owner.selectFrom('change_log').select('id').execute()
    expect(log).toEqual([])
    const marked = await sync.owner
      .selectFrom('contact')
      .select('id')
      .where((eb) =>
        eb.or([eb('possible_duplicate', '=', true), eb('possible_duplicate_of', 'is not', null)]),
      )
      .execute()
    expect(marked).toEqual([])
    const pairs = await sync.owner.selectFrom('duplicate_pair').select('project_id').execute()
    expect(pairs).toEqual([])
  })

  it('изоляция: копия в проекте A не видна из B', async () => {
    const inAlpi = await copyIn('contact', 901, alpi)
    const orgInAlpi = await copyIn('organization', 801, alpi)
    const seen = await withProject(sync.appDb, franch, async (trx) => ({
      contact: await trx.selectFrom('contact').select('id').where('id', '=', inAlpi).execute(),
      organization: await trx
        .selectFrom('organization')
        .select('id')
        .where('id', '=', orgInAlpi)
        .execute(),
      phones: await trx
        .selectFrom('contact_phone')
        .select('id')
        .where('contact_id', '=', inAlpi)
        .execute(),
      links: await trx
        .selectFrom('external_link')
        .select('id')
        .where('project_id', '=', alpi)
        .execute(),
      unmapped: await trx
        .selectFrom('pipedrive_unmapped')
        .select('id')
        .where('project_id', '=', alpi)
        .execute(),
    }))
    expect(seen).toEqual({ contact: [], organization: [], phones: [], links: [], unmapped: [] })
    const own = await withProject(sync.appDb, alpi, (trx) =>
      trx.selectFrom('contact').select('id').where('id', '=', inAlpi).execute(),
    )
    expect(own).toEqual([{ id: inAlpi }])
  })

  describe('просмотры вебинара, ждавшие клиента (тикет crm-intake/17)', () => {
    /** Просмотр без клиента с номером или email в проекте; возвращает id. */
    async function waiting(
      projectId: string,
      keys: { phone?: string; email?: string },
      db: typeof sync.owner = sync.owner,
    ) {
      const { id: pipeline } = await db
        .selectFrom('pipeline')
        .select('id')
        .where('project_id', '=', projectId)
        .limit(1)
        .executeTakeFirstOrThrow()
      const source = randomUUID()
      await db
        .insertInto('intake_source')
        .values({
          id: source,
          project_id: projectId,
          name: `Вебінари ${source}`,
          pipeline_id: pipeline,
          key_hash: source.replaceAll('-', '').repeat(2),
          key_prefix: 'alpi_src_abc',
          created_by: syncedUser(PD_ACTIVE).userId,
        })
        .execute()
      const { id } = await db
        .insertInto('webinar_view')
        .values({
          project_id: projectId,
          intake_source_id: source,
          webinar: 'Продажі',
          phone: keys.phone ?? null,
          phone_key: keys.phone ?? null,
          email: keys.email ?? null,
          email_key: keys.email ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }
    const viewer = async (id: string) =>
      (
        await sync.owner
          .selectFrom('webinar_view')
          .select('contact_id')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).contact_id

    it('новая персона, новый номер у прежней и та же версия после старой загрузки — просмотр у её копии в этом проекте', async () => {
      const [first, second, third] = ['+380670001701', '+380670001702', '+380670001703']
      const email = 'pd-viewer@example.test'
      const views = [
        await waiting(alpi, { phone: first }),
        await waiting(alpi, { email }),
        await waiting(alpi, { phone: second }),
        await waiting(alpi, { phone: third }),
      ]
      const foreign = await waiting(franch, { phone: first })
      const seen = () => Promise.all(views.map(viewer))
      const raw = (phones: string[], update_time: string) =>
        record('contact', 951, {
          phones: phones.map((value) => ({ value })),
          emails: [{ value: email }],
          update_time,
        })
      await upsertContact(ctxContacts, raw([first], T1), targets(alpi))
      const id = await copyIn('contact', 951, alpi)
      expect(await seen()).toEqual([id, id, null, null])
      expect(await viewer(foreign)).toBeNull()

      await upsertContact(ctxContacts, raw([first, second], T2), targets(alpi))
      expect(await seen()).toEqual([id, id, id, null])
      // Повтор той же версии дописывает номер, которого у прежней загрузки не было.
      await upsertContact(ctxContacts, raw([first, second, third], T2), targets(alpi))
      expect(await seen()).toEqual([id, id, id, id])
    })

    it('просмотр ещё записывается, а персона уже грузится — загрузка ждёт и находит его', async () => {
      const phone = '+380670001705'
      const raw = record('contact', 954, { phones: [{ value: phone }] })
      let loading: Promise<unknown> = Promise.resolve()
      const view = await sync.owner.transaction().execute(async (trx) => {
        await lockContactKeys({ db: trx, projectId: alpi }, [phone], [])
        const id = await waiting(alpi, { phone }, trx)
        loading = upsertContact(ctxContacts, raw, targets(alpi))
        // Без блокировки номера загрузка успела бы закончиться, не увидев просмотра.
        await new Promise((resolve) => setTimeout(resolve, 500))
        return id
      })
      await loading
      expect(await viewer(view)).toBe(await copyIn('contact', 954, alpi))
    })

    it('номер у двух персон — просмотр остаётся без клиента', async () => {
      const phone = '+380670001704'
      const raw = (id: number) => record('contact', id, { phones: [{ value: phone }] })
      await upsertContact(ctxContacts, raw(952), targets(alpi))
      await upsertContact(ctxContacts, raw(953), targets(alpi))
      const view = await waiting(alpi, { phone })
      await upsertContact(
        ctxContacts,
        { ...raw(953), first_name: 'Інша', update_time: T4 },
        targets(alpi),
      )
      expect(await viewer(view)).toBeNull()
    })
  })
})

// Последним: заводит третий проект.
it('копии пишутся начиная с проекта задач и заметок записи, каким бы ни был id проекта', async () => {
  const first = await seedProject('first', 77, '00000000-0000-4000-8000-000000000001')
  const targetsOf = async (deals: [number, number][], participants: number[]) => {
    const { index: own, addDeal, addParticipants } = dealIndexer()
    for (const [pipeline_id, person_id] of deals) addDeal({ pipeline_id, person_id, org_id: null })
    participants.forEach((pipeline_id, i) => {
      const deal = { id: 9000 + i, person_id: 1, pipeline_id, asked: true }
      addParticipants({ ...deal, participants: [1, 1900] })
    })
    const found = await projectTargets(sync.appDb, 'contact', 1900, own)
    return found.map((target) => target.projectId)
  }
  const inAlpi: [number, number] = [PIPELINE_ALPI, 1900]
  expect(await targetsOf([[77, 1900], inAlpi], [])).toEqual([alpi, first])
  expect(await targetsOf([[PIPELINE_FRANCH, 1900]], [77, PIPELINE_ALPI])).toEqual([
    franch,
    ...[first, alpi].sort(),
  ])
  expect(await targetsOf([], [77])).toEqual([alpi, first])
})
