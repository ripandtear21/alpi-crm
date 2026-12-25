import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import type { ArchiveList } from './archive.ts'
import { indexDeals, projectTargets, upsertContact } from './contacts.ts'
import { mergeLinked, trashLinked } from './deals.ts'
import { createLoadContext, type EntityResult, entityDef, type LoadContext } from './entities.ts'
import { UNMAPPED_FIELD } from './fields.ts'
import { DEAL_LABEL_LIMIT, PENDING_LABEL } from './issues.ts'
import { LABEL_FIELD_KEY, labelName, nearestLabelColor, readLabelField } from './labels.ts'
import { LEAD_LABEL_NAME } from './leads.ts'
import { newFieldCache, prepareContext } from './poll.ts'
import { setRoute } from './routes.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Метки сделок из Pipedrive (тикет crm-pipedrive-sync/24): справочник — варианты поля «Мітка»
// вместе с описаниями полей, метки на сделке — после записи сделки, оба шага — через реестр
// entities.ts. Pipedrive — поддельный fetch, данные выдуманные; запись — ролью приложения. Тесты
// идут по порядку и продолжают состояние базы.

const TOKEN = 'vygadanyi-token-labels-0123456789'

const PIPELINE_ALPI = 1
const PIPELINE_FRANCH = 2
const PD_OWNER = 601

const T1 = '2025-03-01T08:00:00Z'
const T2 = '2025-04-02T09:30:00Z'
const T3 = '2025-05-03T10:45:00Z'
const T4 = '2025-06-04T11:00:00Z'

type Raw = Record<string, unknown>

/** Описание системного поля меток в ответе `/api/v2/dealFields`. */
function labelField(options: { id: number; label: string; color?: string }[]): Raw {
  return {
    field_name: 'Мітка',
    field_code: 'label',
    field_type: 'set',
    is_custom_field: false,
    options: options.map((o) => ({ color: 'gray', ...o })),
  }
}

const HOT = { id: 1, label: 'Гаряча', color: 'red' }
const REPEAT = { id: 2, label: 'Повторна', color: '#3a7bd5' }
const PARTNER = { id: 3, label: 'Партнер', color: 'brown' }
const THREE = [HOT, REPEAT, PARTNER]

/** Варианты меток 101…: `count` штук сверх THREE. */
const manyLabels = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: 101 + i, label: `Мітка ${101 + i}` }))

/** Сделка Pipedrive v2 без персоны: ALPI, этап 11, время T1. */
function deal(id: number, extra: Raw = {}): Raw {
  return {
    id,
    title: `Угода ${id}`,
    owner_id: PD_OWNER,
    creator_user_id: PD_OWNER,
    person_id: null,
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
    label_ids: [],
    ...extra,
  }
}

/** Персона лида — без сделок: её копия в проекте по умолчанию (ALPI), там же лиды. */
const LEAD_PERSON = {
  id: 932,
  name: 'Особа-Тест 932',
  first_name: 'Особа-Тест',
  last_name: '932',
  owner_id: PD_OWNER,
  org_id: null,
  phones: [],
  emails: [],
  add_time: T1,
  update_time: T1,
  is_deleted: false,
  custom_fields: {},
}

/** Лид Pipedrive (`/v1/leads`) персоны LEAD_PERSON. */
const LEAD = {
  id: '5f1d2c3b-0a1b-4c2d-8e3f-000000000024',
  title: 'Лід з міткою',
  owner_id: PD_OWNER,
  creator_id: PD_OWNER,
  person_id: LEAD_PERSON.id,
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
}

/** Ответы поддельного Pipedrive: путь → записи (списки v2 — одной страницей по курсору). */
const pd: Record<string, unknown[]> = {
  '/v1/users': [
    { id: PD_OWNER, email: 'pd-601@example.test', name: 'Менеджер 601', active_flag: true },
  ],
  '/v1/activityTypes': [],
  '/api/v2/pipelines': [
    { id: PIPELINE_ALPI, name: 'Школа AI', order_nr: 1, is_deleted: false },
    { id: PIPELINE_FRANCH, name: 'Франч', order_nr: 2, is_deleted: false },
  ],
  '/api/v2/stages': [
    { id: 11, pipeline_id: PIPELINE_ALPI, name: 'Новий', order_nr: 1 },
    { id: 21, pipeline_id: PIPELINE_FRANCH, name: 'Новий', order_nr: 1 },
  ],
  '/api/v2/products': [],
  '/api/v2/dealFields': [labelField(THREE)],
  '/api/v2/personFields': [],
  '/api/v2/organizationFields': [],
  '/api/v2/activityFields': [],
}
const requested: string[] = []

function fakeClient() {
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    requested.push(url.pathname)
    const data = pd[url.pathname]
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
let ctx: LoadContext
let ownerUserId: string

async function newProject(code: string): Promise<string> {
  const { id } = await sync.owner
    .insertInto('project')
    .values({ code, name: code })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

/** Поле меток с вариантами `options` — в ответ Pipedrive и в контекст (как часовое чтение). */
async function setLabels(options: { id: number; label: string; color?: string }[]) {
  pd['/api/v2/dealFields'] = [labelField(options)]
  const lists = await entityDef('field').fetchAll(fakeClient(), ctx)
  ctx.setList('deal_labels', lists.deal_labels ?? [])
}

async function writeFields(): Promise<EntityResult> {
  return entityDef('field').write(ctx)
}

async function writeDeals(...deals: Raw[]): Promise<EntityResult> {
  ctx.setList('deals', deals)
  return entityDef('deal').write(ctx)
}

/** Метки проекта по порядку — служебной ролью. */
async function labelsIn(projectId: string) {
  return sync.owner
    .selectFrom('deal_label')
    .select(['id', 'name', 'color', 'position', 'created_by', 'updated_at'])
    .where('project_id', '=', projectId)
    .orderBy('position')
    .orderBy('name')
    .execute()
}

/** id сделки CRM по id Pipedrive в проекте. */
async function dealId(pipedriveId: number, projectId = alpi): Promise<string> {
  const row = await sync.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', 'deal')
    .where('external_id', '=', String(pipedriveId))
    .executeTakeFirstOrThrow()
  return row.entity_id
}

/** Метки сделки Pipedrive: названия по порядку справочника и авторы связей. */
async function dealLabels(pipedriveId: number, projectId = alpi) {
  return sync.owner
    .selectFrom('deal_label_link as l')
    .innerJoin('deal_label as d', 'd.id', 'l.label_id')
    .select(['d.name', 'l.created_by', 'l.project_id'])
    .where('l.deal_id', '=', await dealId(pipedriveId, projectId))
    .orderBy('d.position')
    .execute()
}

/** Ссылка варианта Pipedrive `optionId` на метку проекта. */
async function linkOf(projectId: string, optionId: string) {
  return sync.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', 'deal_label')
    .where('external_id', '=', optionId)
    .executeTakeFirst()
}

/** Название метки проекта, связанной с вариантом `optionId`. */
async function nameOf(projectId: string, optionId: string) {
  const link = await linkOf(projectId, optionId)
  return (await labelsIn(projectId)).find((l) => l.id === link?.entity_id)?.name
}

const isLeadLabel = (name: string) => name.toLowerCase() === LEAD_LABEL_NAME.toLowerCase()

/** Проблемы UNMAPPED_FIELD поля меток — проекты по порядку. */
async function unmappedIn() {
  return (await openIssues(UNMAPPED_FIELD)).map((i) => i.project_id).sort()
}

async function openIssues(code: string) {
  return sync.owner
    .selectFrom('pipedrive_issue')
    .select(['project_id', 'entity', 'pipedrive_id', 'blocking'])
    .where('code', '=', code)
    .where('resolved_at', 'is', null)
    .orderBy('pipedrive_id')
    .execute()
}

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_labels_test')
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_ALPI, projectCode: 'alpi' })
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_FRANCH, projectCode: 'franch' })
  // Администратор «Франча» — автор меток у сделки без ответственного.
  const adminRole = await sync.owner
    .selectFrom('role')
    .select('id')
    .where('project_id', '=', franch)
    .where('is_admin', '=', true)
    .executeTakeFirstOrThrow()
  await sync.owner
    .insertInto('project_member')
    .values({ project_id: franch, user_id: sync.userId, role_id: adminRole.id })
    .execute()

  // Реестр, как загрузка: пользователи, справочники, поля — из поддельного Pipedrive.
  ctx = createLoadContext(sync.appDb, new Set([alpi, franch]), async () => null)
  const client = fakeClient()
  for (const name of ['user', 'dictionary', 'field'] as const) {
    const lists = await entityDef(name).fetchAll(client, ctx)
    for (const [list, items] of Object.entries(lists)) ctx.setList(list as ArchiveList, items ?? [])
  }
  for (const list of ['organizations', 'persons', 'deals', 'leads'] as const) ctx.setList(list, [])
  await entityDef('user').write(ctx)
  await entityDef('dictionary').write(ctx)
  const owner = (await ctx.users()).map.get(PD_OWNER)
  if (!owner) throw new Error('ответственный 601 не сопоставлен')
  ownerUserId = owner.userId
})

afterAll(async () => {
  await sync?.stop()
})

describe('цвет и название метки', () => {
  it('ближайший из 8 цветов CRM: то же имя, синоним, код цвета; иначе серый', () => {
    expect(nearestLabelColor('green')).toBe('green')
    expect(nearestLabelColor(' Purple ')).toBe('purple')
    expect(nearestLabelColor('dark_gray')).toBe('gray')
    expect(nearestLabelColor('brown')).toBe('orange')
    expect(nearestLabelColor('#ff0000')).toBe('red')
    expect(nearestLabelColor('#3a7bd5')).toBe('blue')
    expect(nearestLabelColor('fc0')).toBe('yellow')
    expect(nearestLabelColor('#e84393')).toBe('pink')
    expect(nearestLabelColor('незрозумілий')).toBe('gray')
    expect(nearestLabelColor(null)).toBe('gray')
  })

  it('название — по правилам CRM: без пробелов по краям, до 50 знаков, пустое — Pipedrive <id>', () => {
    expect(labelName({ id: 5, label: '  VIP  ' })).toBe('VIP')
    expect(labelName({ id: 5, label: '   ' })).toBe('Pipedrive 5')
    expect(labelName({ id: 5, label: `${'а'.repeat(49)} б` })).toBe('а'.repeat(49))
  })

  it('поле меток — по ключу label (или label_ids); другое поле — не оно', () => {
    expect(readLabelField(labelField([{ id: 1, label: 'А' }]))).toEqual({
      field_code: 'label',
      options: [{ id: 1, label: 'А', color: 'gray' }],
    })
    expect(readLabelField({ field_code: 'label_ids', options: [{ id: 0, label: 'x' }] })).toEqual({
      field_code: 'label_ids',
      options: [],
    })
    expect(readLabelField({ field_code: 'stage_id', options: [] })).toBeNull()
  })
})

describe('метки сделок из Pipedrive', () => {
  it('поле меток берётся из того же ответа dealFields, что пользовательские поля, и попадает в список архива deal_labels', async () => {
    requested.length = 0
    const lists = await entityDef('field').fetchAll(fakeClient(), ctx)
    expect(lists.deal_labels).toEqual([readLabelField(labelField(THREE))])
    // Один запрос dealFields на чтение описаний: поле меток — не отдельный обход.
    expect(requested.filter((p) => p === '/api/v2/dealFields')).toHaveLength(1)
    expect(entityDef('field').lists).toContain('deal_labels')
  })

  it('три варианта — три метки в каждом проекте маршрута с теми же названиями и порядком; у сделки две метки — две связи', async () => {
    const fields = await writeFields()
    // По три новые в каждом проекте.
    expect(fields.outcomes.labels_created).toBe(6)
    for (const projectId of [alpi, franch]) {
      expect(
        (await labelsIn(projectId)).map((l) => [l.name, l.color, l.position, l.created_by]),
      ).toEqual([
        ['Гаряча', 'red', 1, null],
        ['Повторна', 'blue', 2, null],
        ['Партнер', 'orange', 3, null],
      ])
    }

    // Старая выигранная сделка — метки те же, что в Pipedrive (приёмка spec.md, пункт 14).
    const result = await writeDeals(
      deal(1001, { label_ids: [3, 1], status: 'won', won_time: T1, close_time: T1 }),
      deal(2001, { pipeline_id: PIPELINE_FRANCH, stage_id: 21, owner_id: null, label_ids: [2] }),
    )
    expect(result.failed).toEqual([])
    expect(result.outcomes).toEqual({ created: 2, labels: 2 })
    expect(await dealLabels(1001)).toEqual([
      { name: 'Гаряча', created_by: ownerUserId, project_id: alpi },
      { name: 'Партнер', created_by: ownerUserId, project_id: alpi },
    ])
    // Без ответственного автор связи — первый администратор проекта.
    expect(await dealLabels(2001, franch)).toEqual([
      { name: 'Повторна', created_by: sync.userId, project_id: franch },
    ])
  })

  it('повтор — без дублей и без записи: справочник и связи не меняются', async () => {
    const before = await labelsIn(alpi)
    const links = await sync.owner.selectFrom('deal_label_link').selectAll().execute()
    expect((await writeFields()).outcomes).not.toHaveProperty('labels_updated')
    const again = await writeDeals(
      deal(1001, { label_ids: [3, 1], status: 'won', won_time: T1, close_time: T1 }),
    )
    expect(again.outcomes).toEqual({ unchanged: 1 })
    expect(await labelsIn(alpi)).toEqual(before)
    expect(await sync.owner.selectFrom('deal_label_link').selectAll().execute()).toEqual(links)
  })

  it('метку поставила заявка (тикет crm-intake/18): есть в Pipedrive — остаётся с прежним автором, нет — снимается', async () => {
    await writeDeals(deal(1101, { label_ids: [1] }))
    const id = await dealId(1101)
    const { pipeline_id } = await sync.owner
      .selectFrom('deal')
      .select('pipeline_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const source = await sync.owner
      .insertInto('intake_source')
      .values({
        project_id: alpi,
        name: 'Форма з мітками',
        pipeline_id,
        key_hash: 'b'.repeat(64),
        key_prefix: 'alpi_src_lbl',
        created_by: sync.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const [hot, , partner] = (await labelsIn(alpi)).map((label) => label.id)
    await sync.owner.deleteFrom('deal_label_link').where('deal_id', '=', id).execute()
    await sync.owner
      .insertInto('deal_label_link')
      .values(
        [hot, partner].map((labelId) => ({
          project_id: alpi,
          deal_id: id,
          label_id: labelId ?? '',
          created_by_intake_source_id: source.id,
        })),
      )
      .execute()

    const written = await writeDeals(deal(1101, { label_ids: [1], update_time: T2 }))
    expect(written.failed).toEqual([])
    expect(
      await sync.owner
        .selectFrom('deal_label_link')
        .select(['label_id', 'created_by', 'created_by_intake_source_id'])
        .where('deal_id', '=', id)
        .execute(),
    ).toEqual([{ label_id: hot, created_by: null, created_by_intake_source_id: source.id }])
    await writeDeals(deal(1101, { update_time: T3 }))
    expect(await dealLabels(1101)).toEqual([])
  })

  it('справочник записан раньше лида: варианту с названием метки лида метки нет, проблема UNMAPPED_FIELD; лид заводит свою метку, удаление варианта её не трогает', async () => {
    // Метки лида нет ни в одном проекте (её заводит запись лида, leads.ts); при загрузке
    // справочник пишется раньше лидов.
    for (const projectId of [alpi, franch]) {
      expect((await labelsIn(projectId)).some((l) => isLeadLabel(l.name))).toBe(false)
    }
    await setLabels([...THREE, { id: 4, label: LEAD_LABEL_NAME, color: 'yellow' }])
    await writeFields()
    for (const projectId of [alpi, franch]) {
      expect((await labelsIn(projectId)).map((l) => l.name)).toEqual([
        'Гаряча',
        'Повторна',
        'Партнер',
      ])
      expect(await linkOf(projectId, '4')).toBeUndefined()
    }
    expect(await unmappedIn()).toEqual([alpi, franch].sort())

    // Лид (проект по умолчанию — ALPI): метку заводит запись лида — синей, последней, без ссылки.
    // Воронка ALPI загрузкой без сделок заведена архивной (dictionaries.ts) — лиду нужна живая.
    await sync.owner
      .updateTable('pipeline')
      .set({ archived_at: null })
      .where('project_id', '=', alpi)
      .where('code', '=', `pd-${PIPELINE_ALPI}`)
      .execute()
    const partyCtx = {
      db: sync.appDb,
      users: (await ctx.users()).map,
      fields: new Map(),
      labels: new Map(),
    }
    const index = indexDeals([], [LEAD_PERSON])
    await upsertContact(
      partyCtx,
      LEAD_PERSON,
      await projectTargets(sync.appDb, 'contact', LEAD_PERSON.id, index),
    )
    ctx.setList('leads', [LEAD])
    expect((await entityDef('lead').write(ctx)).outcomes).toEqual({ created: 1 })
    const leadLabel = (await labelsIn(alpi)).filter((l) => isLeadLabel(l.name))
    expect(leadLabel.map((l) => [l.name, l.color, l.position])).toEqual([
      [LEAD_LABEL_NAME, 'blue', 4],
    ])
    expect(await linkOf(alpi, '4')).toBeUndefined()
    const leadLinks = () =>
      sync.owner
        .selectFrom('deal_label_link')
        .select('deal_id')
        .where('label_id', '=', leadLabel[0]?.id ?? '')
        .execute()
    expect(await leadLinks()).toHaveLength(1)

    // Связанный вариант переименован в название метки лида — прежнее название и в проекте, где
    // метки лида нет («Франч»).
    await setLabels([{ ...HOT, label: LEAD_LABEL_NAME }, REPEAT, PARTNER])
    await writeFields()
    for (const projectId of [alpi, franch]) {
      expect(await nameOf(projectId, '1')).toBe('Гаряча')
    }
    expect((await labelsIn(franch)).some((l) => isLeadLabel(l.name))).toBe(false)
    expect(await unmappedIn()).toEqual([alpi, franch].sort())

    // Вариант 4 удалён в Pipedrive — метка лида и её связь с лидом на месте; проблема закрыта.
    await setLabels(THREE)
    expect((await writeFields()).outcomes).not.toHaveProperty('labels_deleted')
    expect((await labelsIn(alpi)).filter((l) => isLeadLabel(l.name))).toEqual(leadLabel)
    expect(await leadLinks()).toHaveLength(1)
    expect(await unmappedIn()).toEqual([])
  })

  it('переименование и смена цвета в Pipedrive — меняется только эта строка', async () => {
    const before = await labelsIn(alpi)
    await setLabels([HOT, { id: 2, label: 'Повторна покупка', color: 'green' }, PARTNER])
    const result = await writeFields()
    expect(result.outcomes.labels_updated).toBe(2)
    const after = await labelsIn(alpi)
    const changed = after.filter((l) => {
      const old = before.find((b) => b.id === l.id)
      return old?.updated_at.getTime() !== l.updated_at.getTime()
    })
    expect(changed.map((l) => [l.name, l.color])).toEqual([['Повторна покупка', 'green']])
    expect(after.map((l) => l.id).sort()).toEqual(before.map((l) => l.id).sort())
  })

  it('два варианта обменялись названиями — обе метки переименованы, метки сделки следуют за id варианта', async () => {
    const before = await labelsIn(alpi)
    const idOf = (name: string) => before.find((l) => l.name === name)?.id
    await setLabels([
      { ...HOT, label: 'Партнер' },
      { id: 2, label: 'Повторна покупка', color: 'green' },
      { ...PARTNER, label: 'Гаряча' },
    ])
    await writeFields()
    const swapped = await labelsIn(alpi)
    expect(swapped.find((l) => l.id === idOf('Гаряча'))?.name).toBe('Партнер')
    expect(swapped.find((l) => l.id === idOf('Партнер'))?.name).toBe('Гаряча')
    expect(swapped.some((l) => l.name.startsWith('~'))).toBe(false)
    expect(await openIssues(UNMAPPED_FIELD)).toEqual([])
    // Сделка 1001 держит варианты 3 и 1 — те же метки CRM, теперь с новыми названиями.
    expect((await dealLabels(1001)).map((l) => l.name)).toEqual(['Партнер', 'Гаряча'])

    await setLabels([HOT, { id: 2, label: 'Повторна покупка', color: 'green' }, PARTNER])
    await writeFields()
    expect((await labelsIn(alpi)).map((l) => [l.id, l.name])).toEqual(
      before.map((l) => [l.id, l.name]),
    )
  })

  it('обмен названиями и новый вариант с одним из этих названий раньше в списке — новому метки нет, временных названий нет', async () => {
    const renamed = { id: 2, label: 'Повторна покупка', color: 'green' }
    await setLabels([
      HOT,
      renamed,
      PARTNER,
      { id: 301, label: 'Варіант 1' },
      { id: 302, label: 'Варіант 2' },
    ])
    await writeFields()
    // 301 и 302 обменялись названиями; новый вариант 999 «Варіант 1» стоит раньше 302.
    await setLabels([
      HOT,
      renamed,
      PARTNER,
      { id: 301, label: 'Варіант 2' },
      { id: 999, label: 'Варіант 1' },
      { id: 302, label: 'Варіант 1' },
    ])
    await writeFields()
    for (const projectId of [alpi, franch]) {
      expect((await labelsIn(projectId)).some((l) => l.name.startsWith('~'))).toBe(false)
      expect(await nameOf(projectId, '301')).toBe('Варіант 2')
      expect(await nameOf(projectId, '302')).toBe('Варіант 1')
      expect(await linkOf(projectId, '999')).toBeUndefined()
    }
    expect(await unmappedIn()).toEqual([alpi, franch].sort())

    await setLabels([HOT, renamed, PARTNER])
    await writeFields()
    expect(await unmappedIn()).toEqual([])
  })

  it('цепочка переименований упирается в метку лида — временных названий нет, прежние названия и проблема UNMAPPED_FIELD', async () => {
    const before = await Promise.all([alpi, franch].map((p) => labelsIn(p)))
    const names = (labels: { id: string; name: string }[]) => labels.map((l) => [l.id, l.name])
    // Вариант 2 берёт название метки лида, вариант 1 — прежнее название варианта 2. В ALPI метка
    // лида есть, во «Франче» — нет: в обоих проектах названия прежние.
    await setLabels([
      { ...HOT, label: 'Повторна покупка' },
      { id: 2, label: LEAD_LABEL_NAME, color: 'green' },
      PARTNER,
    ])
    await writeFields()
    const after = await Promise.all([alpi, franch].map((p) => labelsIn(p)))
    expect(after.map(names)).toEqual(before.map(names))
    expect(await unmappedIn()).toEqual([alpi, franch].sort())

    await setLabels([HOT, { id: 2, label: 'Повторна покупка', color: 'green' }, PARTNER])
    await writeFields()
    expect(await openIssues(UNMAPPED_FIELD)).toEqual([])
  })

  it('метку сняли в Pipedrive — связь снята; повтор — без дублей; старая версия ничего не возвращает', async () => {
    const removed = await writeDeals(
      deal(1001, { label_ids: [3], status: 'won', won_time: T1, close_time: T1, update_time: T2 }),
    )
    expect(removed.outcomes).toEqual({ updated: 1, labels: 1 })
    expect((await dealLabels(1001)).map((l) => l.name)).toEqual(['Партнер'])

    const repeat = await writeDeals(
      deal(1001, { label_ids: [3], status: 'won', won_time: T1, close_time: T1, update_time: T2 }),
    )
    expect(repeat.outcomes).toEqual({ unchanged: 1 })
    expect(await dealLabels(1001)).toHaveLength(1)

    // Опоздавшая старая версия (T1, две метки) — не возвращает снятую метку.
    await writeDeals(deal(1001, { label_ids: [3, 1], status: 'won', won_time: T1, close_time: T1 }))
    expect((await dealLabels(1001)).map((l) => l.name)).toEqual(['Партнер'])
  })

  it('метка CRM с тем же названием без ссылки получает ссылку, а не дубль; метка лида — нет: проблема UNMAPPED_FIELD', async () => {
    // Метка «Партнер» CRM без ссылки (ссылку сняли) — вариант 3 снова связывается с ней.
    const partner = (await labelsIn(franch)).find((l) => l.name === 'Партнер')
    await sync.owner
      .deleteFrom('external_link')
      .where('project_id', '=', franch)
      .where('entity_type', '=', 'deal_label')
      .where('external_id', '=', '3')
      .execute()

    await setLabels([...THREE, { id: 4, label: 'лід з pipedrive', color: 'yellow' }])
    await writeFields()
    expect((await linkOf(franch, '3'))?.entity_id).toBe(partner?.id)
    expect((await labelsIn(franch)).filter((l) => l.name === 'Партнер')).toHaveLength(1)

    // Метка лида ALPI (тикет 17) остаётся как была и без ссылки; во «Франче» её нет и вариант
    // её не заводит. В обоих проектах вариант 4 — проблема поля.
    const leads = (await labelsIn(alpi)).filter((l) => isLeadLabel(l.name))
    expect(leads.map((l) => [l.name, l.color, l.position])).toEqual([[LEAD_LABEL_NAME, 'blue', 4]])
    expect((await labelsIn(franch)).some((l) => isLeadLabel(l.name))).toBe(false)
    for (const projectId of [alpi, franch]) {
      expect(await linkOf(projectId, '4')).toBeUndefined()
    }
    const issues = await openIssues(UNMAPPED_FIELD)
    expect(issues).toHaveLength(2)
    expect(issues).toEqual(
      expect.arrayContaining(
        [alpi, franch].map((projectId) => ({
          project_id: projectId,
          entity: 'deal_field',
          pipedrive_id: LABEL_FIELD_KEY,
          blocking: false,
        })),
      ),
    )
  })

  it('метки, которой ещё нет в справочнике, — PENDING_LABEL; справочник обновлён, повтор сделки — метка стоит, проблема закрыта', async () => {
    await writeDeals(
      deal(1001, {
        label_ids: [3, 5],
        status: 'won',
        won_time: T1,
        close_time: T1,
        update_time: T3,
      }),
    )
    expect((await dealLabels(1001)).map((l) => l.name)).toEqual(['Партнер'])
    expect(await openIssues(PENDING_LABEL)).toEqual([
      { project_id: alpi, entity: 'deal', pipedrive_id: '1001', blocking: false },
    ])

    await setLabels([...THREE, { id: 4, label: 'лід з pipedrive' }, { id: 5, label: 'Нова' }])
    await writeFields()
    // Ночная сверка переписывает сделку с открытой проблемой той же версией.
    await writeDeals(
      deal(1001, {
        label_ids: [3, 5],
        status: 'won',
        won_time: T1,
        close_time: T1,
        update_time: T3,
      }),
    )
    expect((await dealLabels(1001)).map((l) => l.name)).toEqual(['Партнер', 'Нова'])
    expect(await openIssues(PENDING_LABEL)).toEqual([])
  })

  it('21 и 100 меток у сделки Pipedrive перенесены целиком, проблемы DEAL_LABEL_LIMIT нет', async () => {
    const many = manyLabels(100)
    await setLabels([...THREE, ...many])
    await writeFields()
    const labelled = (count: number, time: string) =>
      deal(2001, {
        pipeline_id: PIPELINE_FRANCH,
        stage_id: 21,
        owner_id: null,
        label_ids: many.slice(0, count).map((o) => o.id),
        update_time: time,
      })
    for (const [count, time] of [
      [21, T1],
      [100, T2],
    ] as const) {
      await writeDeals(labelled(count, time))
      expect((await dealLabels(2001, franch)).map((l) => l.name)).toEqual(
        many.slice(0, count).map((o) => o.label),
      )
      expect(await openIssues(DEAL_LABEL_LIMIT)).toEqual([])
    }

    // Сделка, которую загрузка с прежним пределом перенесла с 20 метками и открытой проблемой:
    // ночная сверка переписывает её той же версией — метки все, проблема закрыта.
    const { rows } = await sql<{ id: string }>`
      select l.deal_id as id from deal_label_link l
        join deal_label d on d.id = l.label_id
        where l.project_id = ${franch} and d.name = 'Мітка 200'
    `.execute(sync.owner)
    const dealOfTwoThousandOne = rows[0]?.id ?? ''
    await sql`
      delete from deal_label_link where deal_id = ${dealOfTwoThousandOne} and label_id not in (
        select id from deal_label where project_id = ${franch}
          and name in (${sql.join(many.slice(0, 20).map((o) => o.label))})
      )
    `.execute(sync.owner)
    await sql`
      insert into pipedrive_issue (project_id, entity, pipedrive_id, code)
        values (${franch}, 'deal', '2001', ${DEAL_LABEL_LIMIT})
    `.execute(sync.owner)
    expect(await dealLabels(2001, franch)).toHaveLength(20)
    await writeDeals(labelled(100, T2))
    expect(await dealLabels(2001, franch)).toHaveLength(100)
    expect(await openIssues(DEAL_LABEL_LIMIT)).toEqual([])
  })

  it('больше 100 меток у сделки — первые 100 по порядку и проблема DEAL_LABEL_LIMIT; меньше — проблема закрыта', async () => {
    const many = manyLabels(102)
    await setLabels([...THREE, ...many])
    await writeFields()
    const ids = many.map((o) => o.id).reverse()
    await writeDeals(
      deal(2001, {
        pipeline_id: PIPELINE_FRANCH,
        stage_id: 21,
        owner_id: null,
        label_ids: ids,
        update_time: T2,
      }),
    )
    const names = (await dealLabels(2001, franch)).map((l) => l.name)
    expect(names).toEqual(many.slice(0, 100).map((o) => o.label))
    expect(await openIssues(DEAL_LABEL_LIMIT)).toEqual([
      { project_id: franch, entity: 'deal', pipedrive_id: '2001', blocking: false },
    ])

    await writeDeals(
      deal(2001, {
        pipeline_id: PIPELINE_FRANCH,
        stage_id: 21,
        owner_id: null,
        label_ids: [102, 101],
        update_time: T3,
      }),
    )
    expect((await dealLabels(2001, franch)).map((l) => l.name)).toEqual(['Мітка 101', 'Мітка 102'])
    expect(await openIssues(DEAL_LABEL_LIMIT)).toEqual([])
  })

  it('сделка ушла из CRM без записи — удалена в Pipedrive (404) или слита — проблемы меток закрыты', async () => {
    // 102 метки и вариант, которого нет в справочнике: обе проблемы меток.
    const many = manyLabels(102).map((o) => o.id)
    await writeDeals(
      deal(1003, { label_ids: [...many, 999] }),
      deal(1004, { label_ids: [...many, 999] }),
    )
    const both = (id: string) =>
      [DEAL_LABEL_LIMIT, PENDING_LABEL].map((code) => ({
        code,
        issues: [{ project_id: alpi, entity: 'deal', pipedrive_id: id, blocking: false }],
      }))
    const open = async (id: string) =>
      Promise.all(
        [DEAL_LABEL_LIMIT, PENDING_LABEL].map(async (code) => ({
          code,
          issues: (await openIssues(code)).filter((i) => i.pipedrive_id === id),
        })),
      )
    expect(await open('1003')).toEqual(both('1003'))
    expect(await open('1004')).toEqual(both('1004'))
    const projects = new Set([alpi, franch])

    // Перечитывание получило 404: копия — в корзину (poll.ts, reconcile.ts — trashLinked).
    expect(await trashLinked(sync.appDb, 1003, null, projects)).toEqual([alpi])
    expect(await open('1003')).toEqual([
      { code: DEAL_LABEL_LIMIT, issues: [] },
      { code: PENDING_LABEL, issues: [] },
    ])

    // Объединение в Pipedrive (merged_to_id): 1004 слита в 1001 (poll.ts — mergeLinked).
    await mergeLinked(sync.appDb, 1004, 1001, projects)
    expect(await open('1004')).toEqual([
      { code: DEAL_LABEL_LIMIT, issues: [] },
      { code: PENDING_LABEL, issues: [] },
    ])
  })

  it('вариант удалён в Pipedrive — метка удалена, связи сняты; поля меток нет в ответе — справочник не трогается', async () => {
    await setLabels([HOT, PARTNER])
    const result = await writeFields()
    expect(result.outcomes.labels_deleted).toBeGreaterThanOrEqual(2)
    expect((await labelsIn(franch)).map((l) => l.name)).toEqual(['Гаряча', 'Партнер'])
    // Удалённые варианты 101, 102 снялись со сделки «Франча» каскадом.
    expect(await dealLabels(2001, franch)).toEqual([])

    const before = await labelsIn(franch)
    ctx.setList('deal_labels', [])
    expect((await writeFields()).outcomes).not.toHaveProperty('labels_deleted')
    expect(await labelsIn(franch)).toEqual(before)
  })

  it('больше 1000 вариантов — 1000 меток и проблема UNMAPPED_FIELD поля label; вернулось в предел — закрыта', async () => {
    const options = Array.from({ length: 1003 }, (_, i) => ({
      id: 301 + i,
      label: `Варіант ${i + 1}`,
    }))
    await setLabels(options)
    await writeFields()
    const franchLabels = await labelsIn(franch)
    expect(franchLabels).toHaveLength(1000)
    expect(franchLabels.at(-1)?.name).toBe('Варіант 1000')
    expect(await openIssues(UNMAPPED_FIELD)).toEqual(
      [alpi, franch]
        .map((projectId) => ({
          project_id: projectId,
          entity: 'deal_field',
          pipedrive_id: LABEL_FIELD_KEY,
          blocking: false,
        }))
        .sort((a, b) => a.project_id.localeCompare(b.project_id)),
    )

    await setLabels(options.slice(0, 50))
    await writeFields()
    expect(await labelsIn(franch)).toHaveLength(50)
    expect(await openIssues(UNMAPPED_FIELD)).toEqual([])
  })

  it('событий CRM и истории нет: webhook_event пуст, change_log без строк', async () => {
    expect(await sync.owner.selectFrom('webhook_event').select('id').execute()).toEqual([])
    expect(await sync.owner.selectFrom('change_log').select('id').execute()).toEqual([])
  })

  it('изоляция: метки и связи проекта ALPI не видны из «Франча»', async () => {
    const alpiLabels = (await labelsIn(alpi)).map((l) => l.id)
    expect(alpiLabels.length).toBeGreaterThan(0)
    const seen = await withProject(sync.appDb, franch, (trx) =>
      trx.selectFrom('deal_label').select('id').where('id', 'in', alpiLabels).execute(),
    )
    expect(seen).toEqual([])
    await writeDeals(
      deal(1001, {
        label_ids: [301],
        status: 'won',
        won_time: T1,
        close_time: T1,
        update_time: T4,
      }),
    )
    const alpiDeal = await dealId(1001)
    const links = await withProject(sync.appDb, franch, (trx) =>
      trx
        .selectFrom('deal_label_link')
        .select('label_id')
        .where('deal_id', '=', alpiDeal)
        .execute(),
    )
    expect(links).toEqual([])
    const own = await withProject(sync.appDb, alpi, (trx) =>
      trx
        .selectFrom('deal_label_link')
        .select('label_id')
        .where('deal_id', '=', alpiDeal)
        .execute(),
    )
    expect(own.length).toBeGreaterThan(0)
  })

  it('опрос: поле меток — в часовом кэше описаний полей; в пределах часа dealFields не читается', async () => {
    await setLabels(THREE)
    const cache = newFieldCache()
    const opts = {
      db: sync.appDb,
      client: fakeClient(),
      now: () => new Date(T4),
      log: () => undefined,
      fieldCache: cache,
    }
    const first = await prepareContext(opts, new Set([alpi]))
    await first.writeFields?.()
    expect(await first.ctx.list('deal_labels')).toEqual([readLabelField(labelField(THREE))])
    requested.length = 0
    const second = await prepareContext(opts, new Set([alpi]))
    expect(second.writeFields).toBeNull()
    expect(await second.ctx.list('deal_labels')).toEqual([readLabelField(labelField(THREE))])
    expect(requested).not.toContain('/api/v2/dealFields')
  })
})
