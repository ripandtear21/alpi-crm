import { withProject } from '@alpi/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import {
  type DealIndex,
  indexDeals,
  mergeLinked,
  type PartySyncContext,
  pdTime,
  projectsOf,
  STANDARD_FIELDS_KEY,
  toPerson,
  trashLinked,
  upsertContact,
  upsertOrganization,
} from './contacts.ts'
import { fetchPdFields, filledFieldKeys, type PdField, syncProjectFields } from './fields.ts'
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

async function seedProject(code: string, pdPipeline: number): Promise<string> {
  const { id } = await sync.owner
    .insertInto('project')
    .values({ code, name: code })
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
        await projectsOf(sync.appDb, 'organization', id, index),
      )),
    )
  }
  for (const raw of pd.persons) {
    const id = (raw as { id: number }).id
    results.push(
      ...(await upsertContact(
        ctxContacts,
        raw,
        await projectsOf(sync.appDb, 'contact', id, index),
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
  ctxContacts = { db: sync.appDb, users, fields: catalog(contactCatalog) }
  ctxOrganizations = { db: sync.appDb, users, fields: catalog(organizationCatalog) }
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

  it('телефоны и email нормализованы, основной первым; что не разбирается — отдельно', () => {
    const person = toPerson(persons[0])
    expect(person.phones).toEqual(['+380500000001', '+380500000002'])
    expect(person.emails).toEqual(['vygadana.osoba@example.test'])
    expect(person.unmapped).toEqual({ phones: ['не номер'] })
  })

  it('без имени и фамилии — полное имя Pipedrive в имя CRM', () => {
    const person = toPerson({ id: 1, name: 'Тільки Повне Імʼя', update_time: T1 })
    expect(person.firstName).toBe('Тільки Повне Імʼя')
    expect(person.lastName).toBeNull()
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
    expect(await projectsOf(sync.appDb, 'contact', 901, index)).toEqual([alpi, franch].sort())
    expect(await projectsOf(sync.appDb, 'contact', 902, index)).toEqual([alpi])
    expect(await projectsOf(sync.appDb, 'organization', 801, index)).toEqual([alpi, franch].sort())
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
        { phone: '+380500000002', is_primary: false },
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
    const writes = await upsertContact(ctxContacts, raw, [alpi])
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
    const [first] = await upsertContact(ctxContacts, raw, [alpi])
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
      [alpi],
    )
    const [again] = await upsertContact(ctxContacts, raw, [alpi])
    expect(again?.outcome).toBe('unchanged')
    expect((await contactRow(first?.id ?? '')).organization_id).toBe(
      await copyIn('organization', 807, alpi),
    )
    expect((await pending())[0]?.resolved_at).not.toBeNull()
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
    const staleWrites = await upsertContact(ctxContacts, stale, [alpi, franch])
    expect(staleWrites.map((w) => w.outcome)).toEqual(['unchanged', 'unchanged'])
    expect((await contactRow(await copyIn('contact', 901, alpi))).first_name).toBe('Вигадана')

    const fresh = {
      ...original,
      first_name: 'Оновлена',
      phones: [{ value: '+380500000003', primary: true }],
      update_time: T3,
    }
    const freshWrites = await upsertContact(ctxContacts, fresh, [alpi, franch])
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
      [alpi],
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
    const original = byId(pd.persons, 903) as Record<string, unknown>
    const writes = await upsertContact(
      ctxContacts,
      { ...original, is_deleted: true, update_time: T3 },
      [alpi, franch],
    )
    expect(writes.map((w) => w.outcome)).toEqual(['trashed', 'skipped'])
    expect((await contactRow(await copyIn('contact', 903, alpi))).deleted_at).not.toBeNull()
    expect(await copies('contact', 903)).toHaveLength(1)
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
})
