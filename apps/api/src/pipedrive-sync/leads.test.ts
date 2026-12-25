import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { indexDeals, projectTargets, upsertContact, upsertOrganization } from './contacts.ts'
import { upsertDeal } from './deals.ts'
import { syncDictionaries } from './dictionaries.ts'
import { createLoadContext, entityDef } from './entities.ts'
import { type PdField, syncProjectFields } from './fields.ts'
import {
  LEAD_LABEL_NAME,
  type LeadSyncContext,
  leadCustomFields,
  toLead,
  trashLinked,
  upsertLead,
} from './leads.ts'
import { raiseIssue } from './links.ts'
import { setRoute } from './routes.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'
import { type SyncedUser, upsertUser } from './users.ts'

// Лиды Pipedrive (тикет crm-pipedrive-sync/17): активный лид — открытая сделка на первом этапе
// основной воронки ALPI с меткой «Лід з Pipedrive», архивный — только в архиве JSON. Pipedrive —
// выдуманные записи; запись — ролью приложения. Тесты идут по порядку и продолжают состояние
// базы.

/** Воронки Pipedrive: 4 — основная ALPI (первая по порядку), 1 — вторая ALPI, 2 — «Франч». */
const PIPELINE_MAIN = 4
const PIPELINE_SECOND = 1
const PIPELINE_FRANCH = 2

const PD_OWNER = 601
const PD_CREATOR = 604
const PD_NO_EMAIL = 603
/** Пользователь Pipedrive, которого upsertUser не видел (нет в users). */
const PD_UNMATCHED = 699

const CITY_KEY = `c${'7'.padStart(39, '0')}`
const BUDGET_KEY = `b${'8'.padStart(39, '0')}`

const T0 = '2025-01-01T08:00:00.000Z'
const T1 = '2025-03-01T08:00:00.000Z'
const T2 = '2025-04-02T09:30:00.000Z'
const T3 = '2025-05-03T10:45:00.000Z'
const T4 = '2025-06-04T11:00:00.000Z'

const pipelines = [
  { id: PIPELINE_SECOND, name: 'Курс', order_nr: 2, is_deleted: false },
  { id: PIPELINE_FRANCH, name: 'Франч', order_nr: 3, is_deleted: false },
  { id: PIPELINE_MAIN, name: 'Школа AI', order_nr: 1, is_deleted: false },
]
const stages = [
  { id: 11, pipeline_id: PIPELINE_SECOND, name: 'Новий', order_nr: 1 },
  { id: 21, pipeline_id: PIPELINE_FRANCH, name: 'Новий', order_nr: 1 },
  { id: 42, pipeline_id: PIPELINE_MAIN, name: 'Зустріч', order_nr: 2 },
  { id: 41, pipeline_id: PIPELINE_MAIN, name: 'Заявка', order_nr: 1 },
]
const dealFields: PdField[] = [
  {
    key: CITY_KEY,
    name: 'Місто',
    type: 'varchar',
    options: [],
    important: false,
    pipelines: 'all',
  },
  {
    key: BUDGET_KEY,
    name: 'Бюджет',
    type: 'monetary',
    options: [],
    important: false,
    pipelines: 'all',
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

/** Персоны без сделок — в ALPI (проект по умолчанию); 905 — ещё и со сделкой ALPI. */
const persons = [901, 902, 903, 904, 905, 906, 907, 908, 909, 910, 911, 912].map((id) => person(id))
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

/** Лид Pipedrive v1: персона 901, ответственный PD_OWNER, время T1. */
function lead(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `Лід ${id}`,
    owner_id: PD_OWNER,
    creator_id: PD_CREATOR,
    person_id: 901,
    organization_id: null,
    value: null,
    expected_close_date: null,
    is_archived: false,
    was_seen: true,
    label_ids: [],
    source_name: 'Leadbooster',
    origin: 'API',
    channel: null,
    add_time: T1,
    update_time: T1,
    ...extra,
  }
}

/** Сделка Pipedrive v2 в основной воронке ALPI. */
function deal(id: number, personId: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `Угода ${id}`,
    owner_id: PD_OWNER,
    creator_user_id: PD_CREATOR,
    person_id: personId,
    org_id: null,
    pipeline_id: PIPELINE_MAIN,
    stage_id: 42,
    value: 100,
    currency: 'UAH',
    status: 'open',
    is_deleted: false,
    is_archived: false,
    archive_time: null,
    add_time: T1,
    update_time: T2,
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

const L1 = '0b6e2f7a-1111-4c1d-9a00-000000000001'
const L_ARCHIVED = '0b6e2f7a-2222-4c1d-9a00-000000000002'
const L_SECOND = '0b6e2f7a-3333-4c1d-9a00-000000000003'
const L_CONVERTED = '0b6e2f7a-4444-4c1d-9a00-000000000004'
const L_LATER_ARCHIVED = '0b6e2f7a-5555-4c1d-9a00-000000000005'
const L_KEY_TRASHED = '0b6e2f7a-3030-4c1d-9a00-000000000030'

let sync: SyncDatabase
let alpi: string
let franch: string
let ctx: LeadSyncContext
const users = new Map<number, SyncedUser>()

async function newProject(code: string): Promise<string> {
  const { id } = await sync.owner
    .insertInto('project')
    .values({ code, name: code })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_leads_test')
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  // Администратор ALPI — автор метки у лида без ответственного.
  const adminRole = await sync.owner
    .selectFrom('role')
    .select('id')
    .where('project_id', '=', alpi)
    .where('is_admin', '=', true)
    .executeTakeFirstOrThrow()
  await sync.owner
    .insertInto('project_member')
    .values({ project_id: alpi, user_id: sync.userId, role_id: adminRole.id })
    .execute()

  for (const pipeline of [PIPELINE_MAIN, PIPELINE_SECOND]) {
    await setRoute(sync.appDb, { pipedrivePipelineId: pipeline, projectCode: 'alpi' })
  }
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_FRANCH, projectCode: 'franch' })
  await syncDictionaries(sync.appDb, { pipelines, stages, activityTypes: [], products: [] })

  for (const user of [
    { id: PD_OWNER, email: 'pd-601@example.test', name: 'Менеджер 601', active: true },
    { id: PD_NO_EMAIL, email: null, name: 'Без email', active: true },
    { id: PD_CREATOR, email: 'pd-604@example.test', name: 'Автор 604', active: true },
  ]) {
    const synced = await upsertUser(sync.appDb, user)
    if (synced) users.set(synced.pipedriveId, synced)
  }
  await syncProjectFields(sync.appDb, alpi, 'deal', dealFields, new Set([CITY_KEY, BUDGET_KEY]))
  ctx = { db: sync.appDb, users, fields: new Map(dealFields.map((f) => [f.key, f])) }

  const index = indexDeals([deal(1905, 905)], persons)
  const partyCtx = { db: sync.appDb, users, fields: new Map<string, PdField>(), labels: new Map() }
  for (const raw of organizations) {
    await upsertOrganization(
      partyCtx,
      raw,
      await projectTargets(sync.appDb, 'organization', raw.id, index),
    )
  }
  for (const raw of persons) {
    await upsertContact(partyCtx, raw, await projectTargets(sync.appDb, 'contact', raw.id, index))
  }
})

afterAll(async () => {
  await sync?.stop()
})

/** id записи CRM по ссылке Pipedrive в проекте — служебной ролью. */
async function linked(entityType: string, externalId: string | number, projectId = alpi) {
  const row = await sync.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', entityType)
    .where('external_id', '=', String(externalId))
    .executeTakeFirst()
  return row?.entity_id ?? null
}

async function leadDeal(leadId: string) {
  const id = await linked('lead', leadId)
  if (id === null) throw new Error(`нет сделки лида ${leadId}`)
  return sync.owner.selectFrom('deal').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

async function openIssues(pipedriveId: string | number, entity = 'lead') {
  const rows = await sync.owner
    .selectFrom('pipedrive_issue')
    .select(['code', 'project_id', 'blocking'])
    .where('entity', '=', entity)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('resolved_at', 'is', null)
    .orderBy('code')
    .execute()
  return rows
}

/** Живые открытые сделки контакта Pipedrive `personId` в ALPI. */
async function openDealsOf(personId: number) {
  const contactId = await linked('contact', personId)
  return sync.owner
    .selectFrom('deal')
    .select(['id', 'title'])
    .where('primary_contact_id', '=', contactId ?? '')
    .where('status', '=', 'open')
    .where('archived_at', 'is', null)
    .where('deleted_at', 'is', null)
    .execute()
}

async function labelsOf(dealId: string) {
  return sync.owner
    .selectFrom('deal_label_link as l')
    .innerJoin('deal_label as d', 'd.id', 'l.label_id')
    .select(['d.name', 'd.project_id', 'l.created_by'])
    .where('l.deal_id', '=', dealId)
    .execute()
}

/** Реестр (entities.ts) над списками архива `lists`. */
function registryContext(lists: Record<string, unknown[]>, projects = [alpi, franch]) {
  const archiveUsers = [
    { id: PD_OWNER, email: 'pd-601@example.test', name: 'Менеджер 601', active: true },
    { id: PD_CREATOR, email: 'pd-604@example.test', name: 'Автор 604', active: true },
  ]
  return createLoadContext(sync.appDb, new Set(projects), async (name) => {
    if (name === 'users') return archiveUsers
    if (name === 'deal_fields') return dealFields
    return lists[name] ?? null
  })
}

describe('лиды Pipedrive', () => {
  it('активный лид — открытая сделка на первом этапе основной воронки ALPI с меткой; архивный — нет', async () => {
    const lists = {
      leads: [
        lead(L1, {
          title: '  Лід Вигаданої Особи  ',
          organization_id: 801,
          value: { amount: 1250.5, currency: 'USD' },
          expected_close_date: '2026-02-01',
          update_time: T2,
          [CITY_KEY]: 'Київ',
          [BUDGET_KEY]: 300,
          [`${BUDGET_KEY}_currency`]: 'EUR',
        }),
      ],
      archived_leads: [lead(L_ARCHIVED, { person_id: 902, is_archived: true })],
    }
    const result = await entityDef('lead').write(registryContext(lists))
    expect(result).toEqual({ outcomes: { created: 1, skipped: 1 }, failed: [] })

    const created = await leadDeal(L1)
    expect(created).toMatchObject({
      project_id: alpi,
      title: 'Лід Вигаданої Особи',
      status: 'open',
      pipeline_id: await linked('pipeline', PIPELINE_MAIN),
      stage_id: await linked('stage', 41),
      primary_contact_id: await linked('contact', 901),
      organization_id: await linked('organization', 801),
      owner_id: users.get(PD_OWNER)?.userId,
      created_by: users.get(PD_CREATOR)?.userId,
      currency: 'USD',
      archived_at: null,
      deleted_at: null,
    })
    expect(Number(created.amount)).toBe(1250.5)
    const { rows: dates } = await sql<{ date: string }>`
      select expected_close_date::text as date from deal where id = ${created.id}
    `.execute(sync.owner)
    expect(dates).toEqual([{ date: '2026-02-01' }])
    // Версия — update_time лида.
    expect(new Date(created.updated_at).toISOString()).toBe(T2)
    // Пользовательские поля лида v1 (ключи верхнего уровня, сумма с _currency).
    expect(Object.values(created.custom as Record<string, unknown>)).toEqual(
      expect.arrayContaining(['Київ', { amount: 300, currency: 'EUR' }]),
    )
    expect(await labelsOf(created.id)).toEqual([
      { name: LEAD_LABEL_NAME, project_id: alpi, created_by: users.get(PD_OWNER)?.userId },
    ])
    // Стандартные поля лида без места в сделке — в pipedrive_unmapped лида.
    const unmapped = await sync.owner
      .selectFrom('pipedrive_unmapped')
      .select(['entity_type', 'data'])
      .where('entity_id', '=', L1)
      .executeTakeFirstOrThrow()
    expect(unmapped.entity_type).toBe('lead')
    expect(unmapped.data).toMatchObject({
      standard_fields: { source_name: 'Leadbooster', origin: 'API', add_time: T1 },
    })
    expect(await openIssues(L1)).toEqual([])

    // Архивный — в CRM ничего: ни ссылки, ни сделки контакта.
    expect(await linked('lead', L_ARCHIVED)).toBeNull()
    expect(await openDealsOf(902)).toEqual([])
    // Без событий CRM и журнала.
    expect(await sync.owner.selectFrom('webhook_event').select('id').execute()).toEqual([])
    expect(await sync.owner.selectFrom('change_log').select('id').execute()).toEqual([])
  })

  it('повтор — без дублей; новая версия меняет ту же сделку, старая — ничего', async () => {
    const first = await leadDeal(L1)
    const lists = {
      leads: [lead(L1, { organization_id: 801, update_time: T2 })],
      archived_leads: [lead(L_ARCHIVED, { person_id: 902, is_archived: true })],
    }
    const again = await entityDef('lead').write(registryContext(lists))
    expect(again).toEqual({ outcomes: { unchanged: 1, skipped: 1 }, failed: [] })

    expect(await upsertLead(ctx, lead(L1, { title: 'Новий заголовок', update_time: T3 }))).toEqual([
      { projectId: alpi, id: first.id, outcome: 'updated' },
    ])
    expect(await upsertLead(ctx, lead(L1, { title: 'Старий', update_time: T1 }))).toEqual([
      { projectId: alpi, id: first.id, outcome: 'unchanged' },
    ])
    const after = await leadDeal(L1)
    expect(after.title).toBe('Новий заголовок')
    expect(after.stage_id).toBe(first.stage_id)
    expect(await openDealsOf(901)).toEqual([{ id: first.id, title: 'Новий заголовок' }])

    const links = await sync.owner
      .selectFrom('external_link')
      .select('entity_id')
      .where('entity_type', '=', 'lead')
      .where('external_id', '=', L1)
      .execute()
    expect(links).toHaveLength(1)
    expect(await labelsOf(first.id)).toHaveLength(1)
    const labels = await sync.owner
      .selectFrom('deal_label')
      .select('id')
      .where('name', '=', LEAD_LABEL_NAME)
      .execute()
    expect(labels).toHaveLength(1)
  })

  it('контакт с открытой сделкой в той же воронке — лид пишется второй открытой (тикет crm-deals/17)', async () => {
    expect((await upsertDeal(ctx, deal(1905, 905)))[0]?.outcome).toBe('created')
    const [write] = await upsertLead(ctx, lead(L_SECOND, { person_id: 905, update_time: T3 }))
    expect(write?.outcome).toBe('created')
    const open = await openDealsOf(905)
    expect(open.map((row) => row.id).sort()).toEqual(
      [await linked('deal', 1905), await linked('lead', L_SECOND)].sort(),
    )
    expect(await openIssues(L_SECOND)).toEqual([])
    expect(await openIssues(1905, 'deal')).toEqual([])
  })

  it('лид превращён в сделку в Pipedrive — одна сделка в CRM, сделка-лид в корзине', async () => {
    expect((await upsertLead(ctx, lead(L_CONVERTED, { person_id: 906 })))[0]?.outcome).toBe(
      'created',
    )
    const leadCopy = await leadDeal(L_CONVERTED)

    // Сделка из лида пришла раньше удаления лида: до сверки открыты обе.
    const converted = deal(1906, 906, { update_time: T3 })
    expect((await upsertDeal(ctx, converted))[0]?.outcome).toBe('created')
    expect(await openDealsOf(906)).toHaveLength(2)

    // Лид удалён в Pipedrive (превращён): сделка-лид — в корзину, не стёрта.
    expect(await trashLinked(sync.appDb, L_CONVERTED, new Date(T3))).toEqual([alpi])
    const trashed = await leadDeal(L_CONVERTED)
    expect(trashed.deleted_at).not.toBeNull()

    // Осталась сделка тикета 11, повтор её не меняет.
    expect((await upsertDeal(ctx, converted))[0]?.outcome).toBe('unchanged')
    expect(await openDealsOf(906)).toEqual([
      { id: await linked('deal', 1906), title: 'Угода 1906' },
    ])
    expect(await openIssues(1906, 'deal')).toEqual([])
    expect(await openIssues(L_CONVERTED)).toEqual([])
    expect(trashed.id).toBe(leadCopy.id)

    // Более старая версия удалённого лида его не возвращает.
    expect(await upsertLead(ctx, lead(L_CONVERTED, { person_id: 906, update_time: T2 }))).toEqual([
      { projectId: alpi, id: leadCopy.id, outcome: 'unchanged' },
    ])
    expect((await leadDeal(L_CONVERTED)).deleted_at).not.toBeNull()
  })

  it('лид ушёл в архив Pipedrive — сделка-лид в корзину; более новый активный — снова живая', async () => {
    await upsertLead(ctx, lead(L_LATER_ARCHIVED, { person_id: 907, owner_id: null }))
    const copy = await leadDeal(L_LATER_ARCHIVED)
    // Без ответственного автор метки — первый администратор проекта.
    expect(await labelsOf(copy.id)).toEqual([
      { name: LEAD_LABEL_NAME, project_id: alpi, created_by: sync.userId },
    ])

    // Удаление или архив старше копии её не трогают.
    expect(await trashLinked(sync.appDb, L_LATER_ARCHIVED, new Date(T0))).toEqual([])
    expect(
      await upsertLead(
        ctx,
        lead(L_LATER_ARCHIVED, { person_id: 907, is_archived: true, update_time: T0 }),
      ),
    ).toEqual([{ projectId: alpi, id: copy.id, outcome: 'unchanged' }])
    expect((await leadDeal(L_LATER_ARCHIVED)).deleted_at).toBeNull()

    expect(
      await upsertLead(
        ctx,
        lead(L_LATER_ARCHIVED, { person_id: 907, is_archived: true, update_time: T2 }),
      ),
    ).toEqual([{ projectId: alpi, id: copy.id, outcome: 'trashed' }])
    expect((await leadDeal(L_LATER_ARCHIVED)).deleted_at).not.toBeNull()
    expect(await openDealsOf(907)).toEqual([])

    expect(
      (await upsertLead(ctx, lead(L_LATER_ARCHIVED, { person_id: 907, update_time: T4 })))[0]
        ?.outcome,
    ).toBe('updated')
    expect(await openDealsOf(907)).toEqual([{ id: copy.id, title: `Лід ${L_LATER_ARCHIVED}` }])
  })

  it('сделку-лид убрал в корзину ключ API — та же версия её не возвращает, новая возвращает и снимает отметку ключа (тикет crm-integrations-api/30)', async () => {
    const pd = lead(L_KEY_TRASHED, { person_id: 907 })
    await upsertLead(ctx, pd)
    const { id } = await leadDeal(L_KEY_TRASHED)
    const key = await sync.owner
      .insertInto('api_key')
      .values({
        project_id: alpi,
        name: 'Вигадана інтеграція',
        secret_hash: 'a'.repeat(64),
        secret_prefix: 'crm_test',
        created_by: sync.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await sync.owner
      .updateTable('deal')
      .set({ deleted_at: new Date(), deleted_by_api_key_id: key.id })
      .where('id', '=', id)
      .execute()
    const mark = () =>
      sync.owner
        .selectFrom('deal')
        .select(['deleted_at', 'deleted_by_api_key_id'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow()

    // Прочитан из Pipedrive заново, как в опросе и сверке: только такой и мог бы вернуться.
    expect((await upsertLead({ ...ctx, fresh: true }, pd))[0]?.outcome).toBe('unchanged')
    expect(await mark()).toEqual({
      deleted_at: expect.any(Date),
      deleted_by_api_key_id: key.id,
    })
    const newer = lead(L_KEY_TRASHED, { person_id: 907, update_time: T4 })
    expect((await upsertLead(ctx, newer))[0]?.outcome).toBe('updated')
    expect(await mark()).toEqual({ deleted_at: null, deleted_by_api_key_id: null })
  })

  it('проблемы: персоны нет в CRM — PENDING_LINK, валюта — UNKNOWN_CURRENCY', async () => {
    const missing = '0b6e2f7a-7777-4c1d-9a00-000000000007'
    const currency = '0b6e2f7a-8888-4c1d-9a00-000000000008'
    for (const [id, extra] of [
      [missing, { person_id: 999 }],
      [currency, { person_id: 903, value: { amount: 10, currency: 'PLN' } }],
    ] as const) {
      expect((await upsertLead(ctx, lead(id, extra)))[0]?.outcome).toBe('blocked')
      expect(await linked('lead', id)).toBeNull()
    }
    expect(await openIssues(missing)).toEqual([
      { code: 'PENDING_LINK', project_id: alpi, blocking: true },
    ])
    expect(await openIssues(currency)).toEqual([
      { code: 'UNKNOWN_CURRENCY', project_id: alpi, blocking: true },
    ])
    // Ответственного нельзя сопоставить — UNKNOWN_USER, лид не пишется. Пользователя 699 нет
    // среди сопоставленных и upsertUser его не видел: проблему открывает только запись лида.
    const unknownOwner = '0b6e2f7a-9999-4c1d-9a00-000000000009'
    expect(await openIssues(PD_UNMATCHED, 'user')).toEqual([])
    expect(
      (await upsertLead(ctx, lead(unknownOwner, { person_id: 904, owner_id: PD_UNMATCHED })))[0]
        ?.outcome,
    ).toBe('blocked')
    expect(await linked('lead', unknownOwner)).toBeNull()
    expect(await openIssues(PD_UNMATCHED, 'user')).toEqual([
      { code: 'UNKNOWN_USER', project_id: null, blocking: true },
    ])

    // Проблема снимается, когда запись прошла: валюта исправлена в Pipedrive.
    await upsertLead(ctx, lead(currency, { person_id: 903, update_time: T2 }))
    expect(await openIssues(currency)).toEqual([])
    expect((await leadDeal(currency)).currency).toBe('EUR')
    // Персона 999 пришла в CRM — та же версия лида досвязывается, PENDING_LINK закрыта.
    const late = person(999)
    await upsertContact(
      { db: sync.appDb, users, fields: new Map<string, PdField>(), labels: new Map() },
      late,
      await projectTargets(sync.appDb, 'contact', late.id, indexDeals([], [late])),
    )
    expect((await upsertLead(ctx, lead(missing, { person_id: 999 })))[0]?.outcome).toBe('created')
    expect((await leadDeal(missing)).primary_contact_id).toBe(await linked('contact', 999))
    expect(await openIssues(missing)).toEqual([])
  })

  // Тикет crm-build/38: умолчание меняют в настройках, а сумма записанной сделки должна остаться той же.
  it('лид без валюты: новой сделке — валюта проекта по умолчанию, записанной — прежняя, хотя умолчание сменили', async () => {
    const id = '0b6e2f7a-3838-4c1d-9a00-000000000038'
    const setDefault = async (code: string) => {
      const list = sync.owner.updateTable('project_currency').where('project_id', '=', alpi)
      await list.set({ is_default: false }).execute()
      await list.set({ is_default: true }).where('code', '=', code).execute()
    }
    const write = async (extra: Record<string, unknown>) => {
      const [written] = await upsertLead(ctx, lead(id, { person_id: null, ...extra }))
      const { amount, currency } = await leadDeal(id)
      return [written?.outcome, Number(amount), currency]
    }
    try {
      await setDefault('USD')
      expect(await write({})).toEqual(['created', 0, 'USD'])
      await setDefault('UAH')
      // Новая версия без суммы и с суммой без валюты.
      expect(await write({ update_time: T2 })).toEqual(['updated', 0, 'USD'])
      expect(await write({ update_time: T3, value: { amount: 500 } })).toEqual([
        'updated',
        500,
        'USD',
      ])
      // Названная валюта ставится.
      const named = { amount: 500, currency: 'EUR' }
      expect(await write({ update_time: T4, value: named })).toEqual(['updated', 500, 'EUR'])
    } finally {
      await setDefault('EUR')
    }
  })

  it('архивная валюта списка: у нового лида и у новой версии — и сумма, и своё поле в другой валюте', async () => {
    const id = '0b6e2f7a-3838-4c1d-9a00-000000000039'
    await sync.owner
      .insertInto('project_currency')
      .values(['PHP', 'THB'].map((code) => ({ project_id: alpi, code, archived_at: new Date(T0) })))
      .execute()
    const money = (code: string, budget: string) => ({
      value: { amount: 20, currency: code },
      [BUDGET_KEY]: 300,
      [`${BUDGET_KEY}_currency`]: budget,
    })
    for (const [outcome, update_time, code, budget] of [
      ['created', T1, 'PHP', 'THB'],
      ['updated', T2, 'THB', 'PHP'],
    ] as const) {
      const raw = lead(id, { person_id: null, update_time, ...money(code, budget) })
      expect((await upsertLead(ctx, raw))[0]?.outcome).toBe(outcome)
      const row = await leadDeal(id)
      expect([Number(row.amount), row.currency]).toEqual([20, code])
      expect(Object.values(row.custom as object)).toEqual([{ amount: 300, currency: budget }])
    }
    expect(await openIssues(id)).toEqual([])
    expect(await openIssues(BUDGET_KEY, 'deal_field')).toEqual([])
  })

  it('лид без персоны — сделка без контакта; персону добавили — контакт стоит, убрали — снят (тикет 35)', async () => {
    const id = '0b6e2f7a-6666-4c1d-9a00-000000000006'
    // Прежняя загрузка такой лид не писала, а поднимала проблему.
    const key = { entity: 'lead', pipedriveId: id, projectId: alpi, code: 'NO_CONTACT' }
    await raiseIssue(sync.appDb, { ...key, blocking: true })
    const write = async (extra: Record<string, unknown>) =>
      (await upsertLead(ctx, lead(id, { organization_id: 801, ...extra })))[0]?.outcome
    expect(await write({ person_id: null })).toBe('created')
    expect(await leadDeal(id)).toMatchObject({
      status: 'open',
      primary_contact_id: null,
      organization_id: await linked('organization', 801),
    })
    expect(await openIssues(id)).toEqual([])
    expect(await write({ person_id: null })).toBe('unchanged')

    expect(await write({ person_id: 908, update_time: T2 })).toBe('updated')
    expect((await leadDeal(id)).primary_contact_id).toBe(await linked('contact', 908))
    expect(await write({ person_id: 998, update_time: T3 })).toBe('blocked')
    expect((await leadDeal(id)).primary_contact_id).toBe(await linked('contact', 908))
    expect(await write({ person_id: null, update_time: T4 })).toBe('updated')
    expect((await leadDeal(id)).primary_contact_id).toBeNull()
  })

  // Тикет crm-pipedrive-look/87.
  it('ожидаемая дата с годом вне границ — лид без даты, проблема поля с исходным значением', async () => {
    const id = '0b6e2f7a-aaaa-4c1d-9a00-00000000000a'
    const write = lead(id, { person_id: 912, expected_close_date: '20265-02-01' })
    expect((await upsertLead(ctx, write))[0]?.outcome).toBe('created')
    expect((await leadDeal(id)).expected_close_date).toBeNull()
    expect(await openIssues('expected_close_date:20265-02-01', 'deal_field')).toEqual([
      { code: 'UNMAPPED_FIELD', project_id: alpi, blocking: false },
    ])
  })

  it('поле завели после записи лида — та же версия дописывает значение', async () => {
    const key = `u${'6'.padStart(39, '0')}`
    const [sample] = ctx.fields.values()
    if (!sample) throw new Error('нет описаний полей')
    const late: PdField = { ...sample, key, name: 'Пізнє поле', type: 'varchar', options: [] }
    const fields = new Map([...ctx.fields, [key, late]])
    const raw = lead(L1, { [key]: 'x', update_time: T4 })
    await upsertLead({ ...ctx, fields }, raw)
    expect(Object.values((await leadDeal(L1)).custom as Record<string, unknown>)).not.toContain('x')
    await syncProjectFields(sync.appDb, alpi, 'deal', [...fields.values()], new Set([key]))
    expect(await upsertLead({ ...ctx, fields }, raw)).toMatchObject([{ outcome: 'unchanged' }])
    expect(Object.values((await leadDeal(L1)).custom as Record<string, unknown>)).toContain('x')
  })

  it('основная воронка: архивная или допродажная пропускается, удалённый первый этап — следующий живой', async () => {
    const mainPipeline = (await linked('pipeline', PIPELINE_MAIN)) ?? ''
    const firstStage = (await linked('stage', 41)) ?? ''
    const setPipeline = (values: { archived_at?: Date | null; is_upsell?: boolean }) =>
      sync.owner.updateTable('pipeline').set(values).where('id', '=', mainPipeline).execute()
    const target = async (id: string, personId: number) => {
      expect((await upsertLead(ctx, lead(id, { person_id: personId })))[0]?.outcome).toBe('created')
      const copy = await leadDeal(id)
      return { pipeline: copy.pipeline_id, stage: copy.stage_id }
    }
    const second = {
      pipeline: await linked('pipeline', PIPELINE_SECOND),
      stage: await linked('stage', 11),
    }

    await sync.owner
      .updateTable('stage')
      .set({ deleted_at: new Date() })
      .where('id', '=', firstStage)
      .execute()
    expect(await target('0b6e2f7a-bbbb-4c1d-9a00-00000000000b', 910)).toEqual({
      pipeline: mainPipeline,
      stage: await linked('stage', 42),
    })
    await sync.owner
      .updateTable('stage')
      .set({ deleted_at: null })
      .where('id', '=', firstStage)
      .execute()

    await setPipeline({ archived_at: new Date() })
    expect(await target('0b6e2f7a-cccc-4c1d-9a00-00000000000c', 911)).toEqual(second)
    await setPipeline({ archived_at: null, is_upsell: true })
    expect(await target('0b6e2f7a-dddd-4c1d-9a00-00000000000d', 912)).toEqual(second)
    await setPipeline({ is_upsell: false })
  })

  it('изоляция: сделка-лид и метка ALPI не видны из «Франча»; проект по умолчанию вне загрузки — outside', async () => {
    const copy = await leadDeal(L1)
    const seen = await withProject(sync.appDb, franch, async (trx) => ({
      deal: await trx.selectFrom('deal').select('id').where('id', '=', copy.id).execute(),
      labels: await trx.selectFrom('deal_label').select('id').execute(),
      links: await trx
        .selectFrom('external_link')
        .select('id')
        .where('entity_type', '=', 'lead')
        .execute(),
    }))
    expect(seen).toEqual({ deal: [], labels: [], links: [] })
    const fromAlpi = await withProject(sync.appDb, alpi, (trx) =>
      trx.selectFrom('deal').select('id').where('id', '=', copy.id).execute(),
    )
    expect(fromAlpi).toEqual([{ id: copy.id }])

    const outside = await entityDef('lead').write(
      registryContext({ leads: [lead('0b6e2f7a-aaaa-4c1d-9a00-00000000000a')] }, [franch]),
    )
    expect(outside).toEqual({ outcomes: { outside: 1 }, failed: [] })
  })

  it('запись не той формы — ошибка одной записи с id лида, без данных', async () => {
    const result = await entityDef('lead').write(
      registryContext({ leads: [{ id: 'not a uuid!', update_time: T1 }] }),
    )
    expect(result.failed).toEqual([{ id: 'not a uuid!', code: 'FORMAT' }])
    expect(() => toLead({ id: L1, add_time: null, update_time: null })).toThrow(
      `Pipedrive lead ${L1}: нет update_time`,
    )
  })

  it('пользовательские поля лида v1 — в виде custom_fields v2', () => {
    const fields = new Map(dealFields.map((f) => [f.key, f]))
    expect(
      leadCustomFields(
        { id: L1, [CITY_KEY]: 'Львів', [BUDGET_KEY]: 5, [`${BUDGET_KEY}_currency`]: 'UAH', x: 1 },
        fields,
      ),
    ).toEqual({ [CITY_KEY]: 'Львів', [BUDGET_KEY]: { value: 5, currency: 'UAH' } })
    // Описаний этих полей CRM ещё не читала: значение не теряется, сумма и интервал — с парой.
    const late = { [CITY_KEY]: 'Львів', [BUDGET_KEY]: 5, [`${BUDGET_KEY}_currency`]: 'UAH', x: 1 }
    const period = `d${'9'.padStart(39, '0')}`
    const dates = { [period]: '2026-01-01', [`${period}_until`]: '2026-01-05' }
    expect(leadCustomFields({ id: L1, ...late, ...dates }, new Map())).toEqual({
      [CITY_KEY]: 'Львів',
      [BUDGET_KEY]: { value: 5, currency: 'UAH' },
      [period]: { value: '2026-01-01', until: '2026-01-05' },
    })
    expect(leadCustomFields({ custom_fields: { [CITY_KEY]: 'Дніпро' } }, fields)).toEqual({
      [CITY_KEY]: 'Дніпро',
    })
  })
})
