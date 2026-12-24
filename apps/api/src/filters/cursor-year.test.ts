import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { validCursorValue } from './page.ts'

// Время в курсоре, которого PostgreSQL не примет (тикет crm-integrations-api/24): курсор может
// прислать кто угодно, и год 0000 — 400 каждого маршрута с курсором по времени, а не ошибка базы
// (500). Все маршруты — в одном списке; имена и адреса выдуманные.

/** Времена курсора: первые два база примет (край диапазона и обычное), остальные — нет. */
const GOOD = ['0001-01-01T00:00:00.000000Z', '2026-11-04T10:20:00.123456Z']
const BAD = [
  '0000-01-01T00:00:00.000000Z',
  '0000-12-31T23:59:59.999999Z',
  '2026-02-30T00:00:00.000000Z',
  '2026-13-01T00:00:00.000000Z',
]

const base64 = (text: string) => Buffer.from(text).toString('base64url')
/** Курсор общего формата (filters/page.ts) для сортировки `sort`. */
const paged = (sort: string) => (time: string) =>
  base64(JSON.stringify({ s: sort, v: time, id: randomUUID() }))
/** Курсор канбанного порядка сделок (deals/board.ts). */
const board = (time: string) => base64(JSON.stringify({ t: time, id: randomUUID() }))
/** Курсор журналов и уведомлений: `время|id`. */
const piped = (time: string) => base64(`${time}|${randomUUID()}`)

describe('validCursorValue: время', () => {
  it('год 0000 и несуществующее время не подходят, годы 0001 и 9999 и бесконечность — подходят', () => {
    for (const time of BAD) {
      expect(validCursorValue('timestamptz', time), time).toBe(false)
      expect(validCursorValue('timestamp', time.slice(0, -1)), time).toBe(false)
    }
    for (const time of [...GOOD, '9999-12-31T23:59:59.999999Z']) {
      expect(validCursorValue('timestamptz', time), time).toBe(true)
      expect(validCursorValue('timestamp', time.slice(0, -1)), time).toBe(true)
    }
    for (const value of ['infinity', '-infinity']) {
      expect(validCursorValue('timestamp', value)).toBe(true)
      expect(validCursorValue('timestamptz', value)).toBe(false)
    }
  })
})

describe('курсор с годом 0000 в маршрутах', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  /** id записей, чьи вложенные списки проверяются. */
  let ids: Record<
    'contact' | 'deal' | 'organization' | 'source' | 'endpoint' | 'undo' | 'filter',
    string
  >

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_cursor_year')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Курсори')).id
    const row = { project_id: project }
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ ...row, code: 'cursor', name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ ...row, pipeline_id: pipeline.id, name: 'Новий лід', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const contact = await h.owner
      .insertInto('contact')
      .values({ ...row, first_name: 'Ірина', last_name: 'Вигадана' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const organization = await h.owner
      .insertInto('organization')
      .values({ ...row, name: 'Школа «Вигадана»' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        ...row,
        title: 'Угода',
        pipeline_id: pipeline.id,
        stage_id: stage.id,
        owner_id: admin.id,
        primary_contact_id: contact.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const source = await h.owner
      .insertInto('intake_source')
      .values({
        ...row,
        name: 'Вебінар',
        pipeline_id: pipeline.id,
        key_hash: 'c'.repeat(64),
        key_prefix: 'alpi_src_cur',
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const endpoint = await h.owner
      .insertInto('webhook_endpoint')
      .values({
        ...row,
        url: 'https://hooks.example.com/cursor',
        description: null,
        event_types: ['deal.created'],
        secret_encrypted: 'v1.test',
        previous_secret_encrypted: null,
        previous_secret_expires_at: null,
        disabled_reason: null,
        disabled_at: null,
        failing_since: null,
        last_failure_at: null,
        last_success_at: null,
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    ids = {
      contact: contact.id,
      organization: organization.id,
      deal: deal.id,
      source: source.id,
      endpoint: endpoint.id,
      undo: await undoOperation(),
      filter: await contactFilter(),
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Откат массовой операции — чтобы у его отчёта был список с курсором. */
  async function undoOperation(): Promise<string> {
    const operation = async (undoOf: string | null) => {
      const job = await h.owner
        .insertInto('bulk_job')
        .values({
          project_id: project,
          initiator_id: admin.id,
          action: undoOf === null ? 'deals.archive' : 'history.undo',
          selection: JSON.stringify({ ids: [randomUUID()] }),
          record_ids: null,
          total: null,
          failure: null,
          started_at: null,
          finished_at: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const id = randomUUID()
      await h.owner
        .insertInto('history_operation')
        .values({
          id,
          project_id: project,
          kind: undoOf === null ? 'bulk' : 'undo',
          bulk_job_id: job.id,
          actor_id: admin.id,
          undo_of_id: undoOf,
        })
        .execute()
      return id
    }
    return operation(await operation(null))
  }

  async function contactFilter(): Promise<string> {
    const res = await admin.api('POST', '/v1/filters', {
      project,
      body: {
        type: 'contacts',
        visibility: 'project',
        name: 'Українською',
        conditions: { and: [{ field: 'language', op: 'eq', value: 'uk' }] },
      },
    })
    expect(res.status, await res.clone().text()).toBe(201)
    return ((await res.json()) as { id: string }).id
  }

  /** Маршрут без курсора и его курсор с временем `time`. */
  const ROUTES: [name: string, path: () => string, cursor: (time: string) => string][] = [
    ['сделки, порядок канбана', () => '/v1/deals', board],
    ['сделки, дата создания', () => '/v1/deals?sort=createdAt:desc', paged('createdAt:desc')],
    [
      'сделки, ближайшая задача (время без пояса)',
      () => '/v1/deals?sort=nextTask:asc',
      (time) => paged('nextTask:asc')(time.slice(0, -1)),
    ],
    ['контакты', () => '/v1/contacts/list', paged('createdAt:desc')],
    ['контакты фильтра', () => `/v1/contacts?filter_id=${ids.filter}`, paged('createdAt:desc')],
    [
      'организации, дата создания',
      () => '/v1/organizations/list?sort=createdAt:desc',
      paged('createdAt:desc'),
    ],
    [
      'задачи (время без пояса)',
      () => '/v1/tasks',
      (time) => paged('start:asc')(time.slice(0, -1)),
    ],
    ['корзина', () => '/v1/trash?type=deal', paged('deletedAt:desc')],
    ['заметки сделки', () => `/v1/deals/${ids.deal}/notes`, paged('createdAt:desc')],
    ['заметки контакта', () => `/v1/contacts/${ids.contact}/notes`, paged('createdAt:desc')],
    [
      'заметки организации',
      () => `/v1/organizations/${ids.organization}/notes`,
      paged('createdAt:desc'),
    ],
    ['лента сделки', () => `/v1/deals/${ids.deal}/timeline`, paged('occurredAt:desc')],
    ['лента контакта', () => `/v1/contacts/${ids.contact}/timeline`, paged('occurredAt:desc')],
    ['регистрации за период', () => '/v1/registrations', paged('createdAt:asc')],
    ['регистрации сделки', () => `/v1/deals/${ids.deal}/registrations`, paged('createdAt:desc')],
    [
      'регистрации контакта',
      () => `/v1/contacts/${ids.contact}/registrations`,
      paged('createdAt:desc'),
    ],
    ['операции истории', () => '/v1/history/operations', paged('createdAt:desc')],
    ['отчёт отката', () => `/v1/history/undos/${ids.undo}`, paged('createdAt:asc')],
    [
      'журнал входящих источника',
      () => `/v1/intake-sources/${ids.source}/requests`,
      paged('receivedAt:desc'),
    ],
    [
      'доставки вебхука',
      () => `/v1/webhook-endpoints/${ids.endpoint}/deliveries`,
      paged('created_at:desc'),
    ],
    ['проблемы синхронизации', () => '/v1/pipedrive-sync/issues', paged('lastSeenAt:desc')],
    ['журнал проекта', () => '/audit', piped],
    ['системный журнал', () => '/system-audit', piped],
    ['уведомления', () => '/v1/notifications', piped],
  ]

  it.each(ROUTES)('%s: год 0000 — 400, настоящее время — 200', async (_name, path, cursor) => {
    const statuses = async (times: string[]) => {
      const seen: [time: string, status: number][] = []
      for (const time of times) {
        const url = path()
        const res = await admin.api(
          'GET',
          `${url}${url.includes('?') ? '&' : '?'}cursor=${cursor(time)}`,
          { project },
        )
        seen.push([time, res.status])
      }
      return seen
    }
    expect(await statuses(GOOD)).toEqual(GOOD.map((time) => [time, 200]))
    expect(await statuses(BAD)).toEqual(BAD.map((time) => [time, 400]))
  })

  it('дубли: время курсора в базу не идёт — год 0000 даёт пустую страницу, а не 500', async () => {
    const cursor = base64(JSON.stringify({ f: '0000-01-01T00:00:00.000Z', id: randomUUID() }))
    const res = await admin.api('GET', `/v1/duplicates?type=contact&cursor=${cursor}`, { project })
    expect(res.status).toBe(200)
  })

  // Год условия фильтра — в границах 1800–2999 (тикет crm-pipedrive-look/87), у периода их нет.
  it('год 0000 в фильтре и периоде списка — 400; 1800 в фильтре и 0001 в периоде — 200', async () => {
    const status = async (path: string) => (await admin.api('GET', path, { project })).status
    const filter = (year: string) =>
      encodeURIComponent(
        JSON.stringify({
          and: [{ field: 'createdAt', op: 'gt', value: `${year}-01-01T00:00:00Z` }],
        }),
      )
    const filtered = (year: string) => [
      `/v1/deals?filter=${filter(year)}`,
      `/v1/deals/count?filter=${filter(year)}`,
      `/v1/contacts/list?filter=${filter(year)}`,
      `/v1/organizations/list?filter=${filter(year)}`,
      `/v1/tasks?filter=${filter(year)}`,
    ]
    const period = (year: string) => [
      `/v1/tasks?from=${year}-01-01`,
      `/v1/tasks?to=${year}-01-01`,
      `/v1/registrations?from=${year}-01-01T00:00:00Z`,
    ]
    for (const [paths, expected] of [
      [[...filtered('0000'), ...filtered('0001'), ...period('0000')], 400],
      [[...filtered('1800'), ...period('0001')], 200],
    ] as const) {
      for (const path of paths) expect(await status(path), path).toBe(expected)
    }
  })
})
