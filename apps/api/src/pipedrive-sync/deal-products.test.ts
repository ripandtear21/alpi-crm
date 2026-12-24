import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import {
  DEAL_PRODUCTS_BATCH,
  fetchDealProducts,
  toDealProduct,
  writeDealProducts,
} from './deal-products.ts'
import { type DealSyncContext, mergeLinked, trashLinked, upsertDeal } from './deals.ts'
import { syncDictionaries } from './dictionaries.ts'
import { DEAL_PRODUCTS_KEY } from './fields.ts'
import { raiseIssue } from './links.ts'
import { setRoute } from './routes.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Товары сделок из Pipedrive (тикет crm-pipedrive-sync/12): строки товаров в копии сделки, состав
// — как в Pipedrive, сумма сделки не меняется (ADR 0003). Pipedrive — поддельный fetch; данные
// выдуманные. Запись — ролью приложения. Тесты идут по порядку и продолжают состояние базы.

const TOKEN = 'vygadanyi-token-deal-products-0123'

/** Воронки Pipedrive: 1 — ALPI, 2 — «Франч». */
const PIPELINE_ALPI = 1
const PIPELINE_FRANCH = 2

/** Товары каталога Pipedrive: 503 удалён (в CRM — в архиве), 504 приходит в каталог позже. */
const BASIC = 501
const PRO = 502
const DELETED = 503
const LATE = 504

const T0 = '2025-02-01T08:00:00Z'
const T1 = '2025-03-01T08:00:00Z'
const T2 = '2025-04-02T09:30:00Z'
const T3 = '2025-05-03T10:45:00Z'

const pipelines = [
  { id: PIPELINE_ALPI, name: 'Школа AI', order_nr: 1, is_deleted: false },
  { id: PIPELINE_FRANCH, name: 'Франч', order_nr: 2, is_deleted: false },
]
const stages = [
  { id: 11, pipeline_id: PIPELINE_ALPI, name: 'Новий', order_nr: 1 },
  { id: 21, pipeline_id: PIPELINE_FRANCH, name: 'Новий', order_nr: 1 },
]
const catalog = [
  { id: BASIC, name: 'Базовий', prices: [{ currency: 'UAH', price: 900 }] },
  { id: PRO, name: 'PRO', prices: [] },
  { id: DELETED, name: 'Старий', is_deleted: true },
]

/** Сделка Pipedrive v2: открытая в ALPI без контакта (заглушка) и ответственного, сумма 100. */
function deal(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `Угода ${id}`,
    owner_id: null,
    person_id: null,
    pipeline_id: PIPELINE_ALPI,
    stage_id: 11,
    value: 100,
    currency: 'UAH',
    status: 'open',
    is_deleted: false,
    add_time: T1,
    update_time: T1,
    products_count: 0,
    ...extra,
  }
}

/** Строка товара сделки Pipedrive v2 (`/api/v2/deals/products`). */
function line(id: number, dealId: number, productId: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    deal_id: dealId,
    product_id: productId,
    item_price: 100,
    quantity: 1,
    discount: 0,
    discount_type: 'percentage',
    tax: 0,
    tax_method: 'none',
    comments: null,
    product_variation_id: null,
    is_enabled: true,
    add_time: T1,
    update_time: T1,
    ...extra,
  }
}

/** Строки товаров в поддельном Pipedrive; тесты меняют его. */
let pdLines: ReturnType<typeof line>[] = []
/** `deal_ids` каждого запроса `/api/v2/deals/products`. */
let requests: number[][] = []

/** Поддельный Pipedrive: товары сделок по `deal_ids`, одной страницей по курсору. */
function fakePipedrive() {
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    if (url.pathname !== '/api/v2/deals/products') return new Response('{}', { status: 404 })
    const ids = (url.searchParams.get('deal_ids') ?? '').split(',').map(Number)
    requests.push(ids)
    const data = pdLines.filter((l) => ids.includes(l.deal_id))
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

async function newProject(code: string): Promise<string> {
  const { id } = await sync.owner
    .insertInto('project')
    .values({ code, name: code })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

/** Полный проход товаров сделок: запрос к Pipedrive и запись. */
async function pass(deals: unknown[]) {
  requests = []
  const items = await fetchDealProducts(fakePipedrive(), deals)
  return writeDealProducts(sync.appDb, deals, items)
}

/** id записи CRM по ссылке Pipedrive в проекте — служебной ролью. */
async function linked(entityType: string, externalId: string | number, projectId = alpi) {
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

async function dealId(pipedriveId: number, projectId = alpi) {
  const id = await linked('deal', pipedriveId, projectId)
  if (id === null) throw new Error(`нет копии сделки ${pipedriveId}`)
  return id
}

/** Строки товаров сделки CRM по порядку товара и количества — служебной ролью. */
async function lines(id: string) {
  return sync.owner
    .selectFrom('deal_product')
    .select(['id', 'product_id', 'unit_price', 'created_at', 'updated_at'])
    .select(sql<number>`quantity::float8`.as('quantity'))
    .where('deal_id', '=', id)
    .orderBy('product_id')
    .orderBy('quantity')
    .execute()
}

async function openIssues(pipedriveId: number) {
  return sync.owner
    .selectFrom('pipedrive_issue')
    .select(['project_id', 'code', 'blocking'])
    .where('entity', '=', 'deal_product')
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('resolved_at', 'is', null)
    .orderBy('project_id')
    .execute()
}

const iso = (time: Date | string) => new Date(time).toISOString()

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_deal_products_test')
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_ALPI, projectCode: 'alpi' })
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_FRANCH, projectCode: 'franch' })
  await syncDictionaries(sync.appDb, {
    pipelines,
    stages,
    activityTypes: [],
    products: catalog,
  })
  ctx = { db: sync.appDb, users: new Map(), fields: new Map(), noContact: 'stub' }
  for (const raw of [
    deal(1001, { products_count: 2 }),
    deal(1002),
    deal(1003, { products_count: 1 }),
    deal(1004, { products_count: 1 }),
    deal(2001, { pipeline_id: PIPELINE_FRANCH, stage_id: 21, products_count: 1 }),
  ]) {
    await upsertDeal(ctx, raw)
  }
})

afterAll(async () => {
  await sync?.stop()
})

describe('toDealProduct', () => {
  it('количество и цена — как в Pipedrive; то, чему нет места в строке CRM, — отдельно', () => {
    expect(toDealProduct(line(1, 10, BASIC, { quantity: 3, item_price: 12.345 }))).toMatchObject({
      pipedriveId: 1,
      dealPipedriveId: 10,
      productPipedriveId: BASIC,
      quantity: 3,
      unitPrice: 12.35,
      unmapped: {},
    })
    const odd = toDealProduct(
      line(2, 10, BASIC, {
        quantity: 1.5,
        item_price: -5,
        discount: 10,
        tax: 20,
        tax_method: 'inclusive',
        comments: 'Коментар',
        product_variation_id: 7,
        is_enabled: false,
      }),
    )
    expect(odd).toMatchObject({ quantity: 2, unitPrice: 0 })
    expect(odd.unmapped).toEqual({
      quantity: 1.5,
      item_price: -5,
      discount: 10,
      discount_type: 'percentage',
      tax: 20,
      tax_method: 'inclusive',
      comments: 'Коментар',
      product_variation_id: 7,
      is_enabled: false,
    })
  })

  it('запись не той формы — ошибка без данных записи', () => {
    expect(() => toDealProduct({ id: 1, deal_id: 'Особа', product_id: 2 })).toThrow(
      /deal_product.*deal_id/,
    )
  })
})

describe('fetchDealProducts', () => {
  it('запрос идёт пачками по 100 сделок; сделки без товаров и удалённые не запрашиваются', async () => {
    const many = Array.from({ length: 150 }, (_, i) => deal(5000 + i, { products_count: 1 }))
    const empty = Array.from({ length: 20 }, (_, i) => deal(6000 + i, { products_count: 0 }))
    const unknown = deal(7000, { products_count: undefined })
    const deleted = deal(7001, { products_count: 1, is_deleted: true })
    pdLines = [line(9001, 5000, BASIC), line(9002, 5149, PRO), line(9003, 6000, BASIC)]
    requests = []
    const items = await fetchDealProducts(fakePipedrive(), [...many, ...empty, unknown, deleted])
    expect(DEAL_PRODUCTS_BATCH).toBe(100)
    expect(requests.map((ids) => ids.length)).toEqual([100, 51])
    const requested = requests.flat()
    expect(requested).toEqual([...many.map((d) => d.id), 7000])
    expect(items.map((i) => (i as { id: number }).id)).toEqual([9001, 9002])
  })
})

describe('writeDealProducts', () => {
  it('два товара — две строки с количеством и ценой; сумма сделки не изменилась', async () => {
    const id = await dealId(1001)
    const before = await sync.owner
      .selectFrom('deal')
      .select(['amount', 'updated_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    pdLines = [
      line(7001, 1001, BASIC, { quantity: 2, item_price: 250.5, add_time: T0, update_time: T1 }),
      line(7002, 1001, PRO, { quantity: 1, item_price: 1000 }),
    ]
    const writes = await pass([deal(1001, { products_count: 2 })])
    expect(writes).toEqual([
      {
        dealPipedriveId: 1001,
        projectId: alpi,
        created: 2,
        updated: 0,
        deleted: 0,
        unchanged: 0,
        pending: 0,
      },
    ])
    const rows = await lines(id)
    const basic = await linked('product', BASIC)
    const pro = await linked('product', PRO)
    expect(
      rows.map((r) => ({ product: r.product_id, quantity: r.quantity, price: r.unit_price })),
    ).toEqual(
      [
        { product: basic, quantity: 2, price: '250.50' },
        { product: pro, quantity: 1, price: '1000.00' },
      ].sort((a, b) => String(a.product).localeCompare(String(b.product))),
    )
    const first = rows.find((r) => r.product_id === basic)
    expect(first && iso(first.created_at)).toBe(iso(T0))
    expect(first && iso(first.updated_at)).toBe(iso(T1))
    expect(await linked('deal_product', 7001)).toBe(first?.id)
    const after = await sync.owner
      .selectFrom('deal')
      .select(['amount', 'updated_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    expect(after).toEqual(before)
    expect(after.amount).toBe('100.00')
  })

  it('повтор без изменений — без изменений; более старая версия строки не перезаписывает новую', async () => {
    const id = await dealId(1001)
    const before = await lines(id)
    const [again] = await pass([deal(1001, { products_count: 2 })])
    expect(again).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 })
    expect(await lines(id)).toEqual(before)

    pdLines[0] = line(7001, 1001, BASIC, { quantity: 5, item_price: 250.5, update_time: T0 })
    const [older] = await pass([deal(1001, { products_count: 2 })])
    expect(older).toMatchObject({ updated: 0, unchanged: 2 })
    expect(await lines(id)).toEqual(before)

    pdLines[0] = line(7001, 1001, BASIC, { quantity: 5, item_price: 200, update_time: T2 })
    const [newer] = await pass([deal(1001, { products_count: 2 })])
    expect(newer).toMatchObject({ updated: 1, unchanged: 1 })
    const own = await linked('deal_product', 7001)
    const updated = (await lines(id)).find((r) => r.id === own)
    expect(updated).toMatchObject({ quantity: 5, unit_price: '200.00' })
    expect(updated && iso(updated.updated_at)).toBe(iso(T2))
  })

  it('товар удалён в Pipedrive — строка и её ссылка удалены, остальные не тронуты', async () => {
    const id = await dealId(1001)
    const kept = await linked('deal_product', 7001)
    pdLines = pdLines.filter((l) => l.id !== 7002)
    const [write] = await pass([deal(1001, { products_count: 1 })])
    expect(write).toMatchObject({ deleted: 1, unchanged: 1 })
    expect((await lines(id)).map((r) => r.id)).toEqual([kept])
    expect(await linked('deal_product', 7002)).toBeNull()
    const [again] = await pass([deal(1001, { products_count: 1 })])
    expect(again).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 })
  })

  it('товар сменился — строка с новым товаром под той же ссылкой', async () => {
    const id = await dealId(1001)
    pdLines = [line(7001, 1001, PRO, { quantity: 5, item_price: 200, update_time: T3 })]
    const [write] = await pass([deal(1001, { products_count: 1 })])
    expect(write).toMatchObject({ updated: 1, deleted: 0 })
    const rows = await lines(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.product_id).toBe(await linked('product', PRO))
    expect(await linked('deal_product', 7001)).toBe(rows[0]?.id)
  })

  it('строки без ссылки deal_product (ручные и тикета 27) не удаляются; товаров 0 — без запроса', async () => {
    const id = await dealId(1001)
    const basic = await linked('product', BASIC)
    if (basic === null) throw new Error('нет товара')
    const manual = await sync.owner
      .insertInto('deal_product')
      .values({ project_id: alpi, deal_id: id, product_id: basic, quantity: 1, unit_price: 0 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const purchase = await sync.owner
      .insertInto('deal_product')
      .values({ project_id: alpi, deal_id: id, product_id: basic, quantity: 7, unit_price: 0 })
      .returning('id')
      .executeTakeFirstOrThrow()
    await sync.owner
      .insertInto('external_link')
      .values({
        project_id: alpi,
        entity_type: 'deal_product_field',
        entity_id: purchase.id,
        source: 'pipedrive',
        external_id: '1001:booking',
      })
      .execute()
    pdLines = []
    const [write] = await pass([deal(1001, { products_count: 0 })])
    expect(requests).toEqual([])
    expect(write).toMatchObject({ deleted: 1, created: 0 })
    expect((await lines(id)).map((r) => r.id).sort()).toEqual([manual.id, purchase.id].sort())
    expect(await linked('deal_product', 7001)).toBeNull()

    // Сделка без товаров и без строк синхронизации — без транзакции записи и без итога.
    expect(await pass([deal(1002)])).toEqual([])
  })

  it('товара нет в каталоге проекта или он в архиве — PENDING_LINK, остальные строки пишутся', async () => {
    const id = await dealId(1003)
    pdLines = [
      line(7101, 1003, BASIC, { quantity: 1, item_price: 900 }),
      line(7102, 1003, LATE),
      line(7103, 1003, DELETED),
    ]
    const [write] = await pass([deal(1003, { products_count: 3 })])
    expect(write).toMatchObject({ created: 1, pending: 2 })
    expect(await lines(id)).toHaveLength(1)
    expect(await openIssues(1003)).toEqual([
      { project_id: alpi, code: 'PENDING_LINK', blocking: true },
    ])

    // Тот же проход ещё раз — проблема одна, строка одна.
    await pass([deal(1003, { products_count: 3 })])
    expect(await openIssues(1003)).toHaveLength(1)
    expect(await lines(id)).toHaveLength(1)

    // Товар 504 пришёл в каталог, 503 убрали из сделки — строки досвязаны, проблема закрыта.
    await syncDictionaries(sync.appDb, {
      pipelines,
      stages,
      activityTypes: [],
      products: [...catalog, { id: LATE, name: 'Пізній', prices: [] }],
    })
    pdLines = pdLines.filter((l) => l.id !== 7103)
    const [linkedUp] = await pass([deal(1003, { products_count: 2 })])
    expect(linkedUp).toMatchObject({ created: 1, unchanged: 1, pending: 0 })
    expect(await lines(id)).toHaveLength(2)
    expect(await openIssues(1003)).toEqual([])
  })

  it('строки — в проекте сделки; изоляция: строки «Франча» не видны из ALPI', async () => {
    pdLines = [line(7201, 2001, PRO, { quantity: 4, item_price: 10 })]
    const [write] = await pass([deal(2001, { pipeline_id: PIPELINE_FRANCH, products_count: 1 })])
    expect(write).toMatchObject({ projectId: franch, created: 1 })
    const inFranch = await dealId(2001, franch)
    const [row] = await lines(inFranch)
    expect(row?.product_id).toBe(await linked('product', PRO, franch))
    expect(await linked('deal_product', 7201, alpi)).toBeNull()

    const seen = await withProject(sync.appDb, alpi, async (trx) => ({
      lines: await trx
        .selectFrom('deal_product')
        .select('id')
        .where('deal_id', '=', inFranch)
        .execute(),
      links: await trx
        .selectFrom('external_link')
        .select('id')
        .where('entity_type', '=', 'deal_product')
        .where('external_id', '=', '7201')
        .execute(),
    }))
    expect(seen).toEqual({ lines: [], links: [] })
    const own = await withProject(sync.appDb, franch, (trx) =>
      trx.selectFrom('deal_product').select('id').where('deal_id', '=', inFranch).execute(),
    )
    expect(own).toEqual([{ id: row?.id }])
  })

  it('сделки ещё нет в CRM — PENDING_LINK аккаунта; сделка записана — строки пишутся, проблема закрыта', async () => {
    pdLines = [line(7301, 3001, BASIC)]
    const raw = deal(3001, { products_count: 1 })
    const [pending] = await pass([raw])
    expect(pending).toMatchObject({ projectId: null, pending: 1, created: 0 })
    expect(await openIssues(3001)).toEqual([
      { project_id: null, code: 'PENDING_LINK', blocking: true },
    ])

    await upsertDeal(ctx, raw)
    const [write] = await pass([raw])
    expect(write).toMatchObject({ projectId: alpi, created: 1 })
    expect(await openIssues(3001)).toEqual([])
  })

  it('сделку перенесли в воронку «Франча» — строки там, проблема в ALPI закрыта', async () => {
    pdLines = [line(7401, 1004, LATE + 1)]
    await pass([deal(1004, { products_count: 1 })])
    expect(await openIssues(1004)).toEqual([
      { project_id: alpi, code: 'PENDING_LINK', blocking: true },
    ])

    const moved = deal(1004, {
      pipeline_id: PIPELINE_FRANCH,
      stage_id: 21,
      update_time: T2,
      products_count: 1,
    })
    await upsertDeal(ctx, moved)
    pdLines = [line(7401, 1004, PRO, { update_time: T2 })]
    const writes = await pass([moved])
    expect(writes).toEqual([expect.objectContaining({ projectId: franch, created: 1 })])
    expect(await openIssues(1004)).toEqual([])
    expect(await lines(await dealId(1004, franch))).toHaveLength(1)
  })

  it('после объединения: устаревшая запись слитого id не трогает строки победителя, строка переходит к победителю', async () => {
    const winner = await dealId(1003)
    const loser = await dealId(3001)
    const before = await lines(winner)
    expect(before).toHaveLength(2)
    await mergeLinked(sync.appDb, 3001, 1003)
    expect(await linked('deal', 3001)).toBe(winner)

    // Список сделок ещё со слитой сделкой: её ссылка ведёт на копию победителя — не трогается.
    pdLines = []
    expect(await pass([deal(3001, { products_count: 0 })])).toEqual([
      expect.objectContaining({ projectId: alpi, deleted: 0, created: 0 }),
    ])
    expect(await lines(winner)).toEqual(before)

    // Строка слитой сделки в Pipedrive теперь у победителя — та же строка CRM переходит к нему.
    pdLines = [
      line(7101, 1003, BASIC, { quantity: 1, item_price: 900 }),
      line(7102, 1003, LATE),
      line(7301, 1003, BASIC, { update_time: T2 }),
    ]
    const [write] = await pass([deal(1003, { products_count: 3 })])
    expect(write).toMatchObject({ created: 1, unchanged: 2, deleted: 0 })
    expect(await lines(winner)).toHaveLength(3)
    expect(await lines(loser)).toEqual([])
    expect(await linked('deal_product', 7301)).not.toBeNull()
  })

  it('удалённая в Pipedrive сделка — строки не трогаются, её проблемы закрываются', async () => {
    const id = await dealId(1003)
    // Строка 7101 сменила товар на неизвестный каталогу: прежняя строка остаётся, проблема открыта.
    pdLines = [line(7101, 1003, LATE + 2, { update_time: T3 })]
    const [pending] = await pass([deal(1003, { products_count: 1 })])
    expect(pending).toMatchObject({ pending: 1, deleted: 2 })
    expect(await openIssues(1003)).toHaveLength(1)
    const before = await lines(id)
    expect(before).toHaveLength(1)
    pdLines = []
    expect(await pass([deal(1003, { is_deleted: true, products_count: 1 })])).toEqual([])
    expect(requests).toEqual([])
    expect(await openIssues(1003)).toEqual([])
    expect(await lines(id)).toEqual(before)
  })

  it('то, чему нет места в строке CRM, — в pipedrive_unmapped сделки', async () => {
    pdLines = [line(7501, 1002, BASIC, { quantity: 2.5, discount: 15, comments: 'Знижка' })]
    const [write] = await pass([deal(1002, { products_count: 1 })])
    expect(write).toMatchObject({ created: 1 })
    const unmapped = await withProject(sync.appDb, alpi, (trx) =>
      trx
        .selectFrom('pipedrive_unmapped')
        .select('data')
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', '1002')
        .executeTakeFirst(),
    )
    expect(unmapped?.data).toEqual({
      [DEAL_PRODUCTS_KEY]: {
        7501: { quantity: 2.5, discount: 15, discount_type: 'percentage', comments: 'Знижка' },
      },
    })
    pdLines = [line(7501, 1002, BASIC, { quantity: 3, update_time: T2 })]
    await pass([deal(1002, { products_count: 1 })])
    const cleared = await withProject(sync.appDb, alpi, (trx) =>
      trx
        .selectFrom('pipedrive_unmapped')
        .select('data')
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', '1002')
        .executeTakeFirst(),
    )
    expect(cleared?.data ?? {}).toEqual({})
  })

  it('те же числа в более новой версии сдвигают время строки: опоздавшая версия между ними ничего не пишет', async () => {
    await upsertDeal(ctx, deal(1005, { products_count: 1 }))
    const id = await dealId(1005)
    const section = async () =>
      (
        await withProject(sync.appDb, alpi, (trx) =>
          trx
            .selectFrom('pipedrive_unmapped')
            .select('data')
            .where('entity_type', '=', 'deal')
            .where('entity_id', '=', '1005')
            .executeTakeFirst(),
        )
      )?.data
    const raw = deal(1005, { products_count: 1 })

    pdLines = [line(7601, 1005, BASIC, { quantity: 3, update_time: T2 })]
    await pass([raw])
    pdLines = [line(7601, 1005, BASIC, { quantity: 3, discount: 5, update_time: T3 })]
    const [same] = await pass([raw])
    expect(same).toMatchObject({ updated: 1, created: 0 })
    const [row] = await lines(id)
    expect(row && iso(row.updated_at)).toBe(iso(T3))
    const withDiscount = { 7601: { discount: 5, discount_type: 'percentage' } }
    expect(await section()).toEqual({ [DEAL_PRODUCTS_KEY]: withDiscount })

    // Версия между T2 и T3 пришла последней — строка и раздел остаются от T3.
    pdLines = [line(7601, 1005, BASIC, { quantity: 9, update_time: '2025-04-20T00:00:00Z' })]
    const [late] = await pass([raw])
    expect(late).toMatchObject({ updated: 0, unchanged: 1 })
    expect(await lines(id)).toEqual([row])
    expect(await section()).toEqual({ [DEAL_PRODUCTS_KEY]: withDiscount })

    // Более новая версия с товаром не из каталога: строка не записана — прежняя строка и её
    // запись раздела остаются.
    pdLines = [line(7601, 1005, LATE + 3, { quantity: 2, update_time: '2025-06-01T00:00:00Z' })]
    const [pending] = await pass([raw])
    expect(pending).toMatchObject({ pending: 1 })
    expect(await lines(id)).toEqual([row])
    expect(await section()).toEqual({ [DEAL_PRODUCTS_KEY]: withDiscount })
  })

  it('старый список другой сделки не забирает строку, записанную позже', async () => {
    await upsertDeal(ctx, deal(1006, { products_count: 1 }))
    const owner = await dealId(1005)
    const before = await lines(owner)
    pdLines = [line(7601, 1006, BASIC, { quantity: 3, update_time: T1 })]
    const [stale] = await pass([deal(1006, { products_count: 1 })])
    expect(stale).toMatchObject({ created: 0, unchanged: 1 })
    expect(await lines(await dealId(1006))).toEqual([])
    expect(await lines(owner)).toEqual(before)
  })

  it('PRODUCT_ARCHIVED (отказ DP001, тикет 21): записанные строки закрывают её в проекте сделки, проект без копии — тоже', async () => {
    // Отказ DP001 — гонка архивации товара с записью строки (поиск товара архивные пропускает):
    // открытие проблемы проверяет issues.test.ts, здесь — её закрытие проходом строк.
    for (const projectId of [alpi, franch]) {
      await raiseIssue(sync.appDb, {
        entity: 'deal_product',
        pipedriveId: 1002,
        projectId,
        code: 'PRODUCT_ARCHIVED',
        blocking: true,
      })
    }
    expect(await openIssues(1002)).toHaveLength(2)
    await pass([deal(1002, { products_count: 0 })])
    expect(await openIssues(1002)).toEqual([])
  })

  it('отказ DP001 при записи строки — открытая блокирующая PRODUCT_ARCHIVED в проекте сделки (тикет 21)', async () => {
    await upsertDeal(ctx, deal(1800, { products_count: 1 }))
    pdLines = [line(7801, 1800, PRO)]
    // Гонка: товар уходит в архив между поиском товара и вставкой строки. Триггер теста идёт
    // раньше триггера базы (по имени), архивирует товар строки — триггер базы отвечает DP001;
    // запись откатывается вместе с архивацией.
    await sql`
      create function test_archive_race() returns trigger language plpgsql security definer as $$
      begin
        update product set archived_at = now() where id = new.product_id;
        return new;
      end
      $$
    `.execute(sync.owner)
    await sql`
      create trigger a_test_archive_race before insert on deal_product
        for each row execute function test_archive_race()
    `.execute(sync.owner)
    try {
      await expect(pass([deal(1800, { products_count: 1 })])).rejects.toMatchObject({
        code: 'DP001',
      })
    } finally {
      await sql`drop trigger a_test_archive_race on deal_product`.execute(sync.owner)
      await sql`drop function test_archive_race()`.execute(sync.owner)
    }
    expect(await openIssues(1800)).toEqual([
      { project_id: alpi, code: 'PRODUCT_ARCHIVED', blocking: true },
    ])
    expect(await lines(await dealId(1800))).toEqual([])

    // Гонки больше нет — строка записана, проблема закрыта.
    const [write] = await pass([deal(1800, { products_count: 1 })])
    expect(write).toMatchObject({ projectId: alpi, created: 1 })
    expect(await openIssues(1800)).toEqual([])
  })

  for (const [way, pdId] of [
    ['удалена в Pipedrive', 1801],
    ['слита с другой', 1802],
  ] as const) {
    it(`сделка ${way} — её PRODUCT_ARCHIVED закрывается (сверка ушедшую сделку не перечитает)`, async () => {
      await upsertDeal(ctx, deal(pdId))
      await raiseIssue(sync.appDb, {
        entity: 'deal_product',
        pipedriveId: pdId,
        projectId: alpi,
        code: 'PRODUCT_ARCHIVED',
        blocking: true,
      })
      expect(await openIssues(pdId)).toHaveLength(1)
      if (pdId === 1801) await trashLinked(sync.appDb, pdId)
      else await mergeLinked(sync.appDb, pdId, 1001)
      expect(await openIssues(pdId)).toEqual([])
    })
  }

  it('запись синхронизации не создаёт событий и записей журнала', async () => {
    expect(await sync.owner.selectFrom('webhook_event').select('id').execute()).toEqual([])
    const logged = await sql<{ n: number }>`
      select count(*)::int as n from change_log
    `.execute(sync.owner)
    expect(logged.rows[0]?.n).toBe(0)
  })
})
