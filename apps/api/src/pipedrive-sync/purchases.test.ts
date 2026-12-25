import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { storedPrices } from '../testing/products.ts'
import type { ArchiveList } from './archive.ts'
import { syncDictionaries } from './dictionaries.ts'
import { createLoadContext, type EntityResult, entityDef, type LoadEntity } from './entities.ts'
import { setRoute } from './routes.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Бронь и пакеты из полей Pipedrive строками товаров сделки (тикет crm-pipedrive-sync/27).
// Запись идёт реестром (entities.ts): поля, сделки, товары сделок — как у загрузки, опроса и
// сверки. Pipedrive — поддельный fetch (описания полей, строки товаров) и списки архива; данные
// выдуманные. Запись — ролью приложения. Тесты идут по порядку и продолжают состояние базы.

const TOKEN = 'vygadanyi-token-purchases-0123456789'

const PIPELINE_ALPI = 1
const PIPELINE_FRANCH = 2
/** Товар каталога Pipedrive «PRO» (цена в UAH). */
const PD_PRO = 501

const T1 = '2025-03-01T08:00:00Z'
const T2 = '2025-04-02T09:30:00Z'
const T3 = '2025-05-03T10:45:00Z'
const T4 = '2025-06-04T11:00:00Z'

const key = (n: number) => `f${String(n).padStart(39, '0')}`
const PACKAGE = key(1)
const SERVICES = key(2)
const BOOKING_DATE = key(3)
const AFTER_BOOKING = key(4)
const PAY_PAGE = key(5)
const WFP = key(6)

/** Варианты «Пакет» и «Пакет послуг». */
const START = 1
const PRO = 2
const VIP = 3
const SERVICE_START = 11
const SERVICE_PRO = 12
const SERVICE_VIP = 13
const YES = 21
const NO = 22

function field(code: string, name: string, type: string, options: [number, string][] = []) {
  return {
    field_name: name,
    field_code: code,
    field_type: type,
    options: options.map(([id, label]) => ({ id, label })),
    is_custom_field: true,
    ui_visibility: {},
    important_fields: { enabled: false },
  }
}

/** Описания полей сделок в поддельном Pipedrive; тесты меняют их. */
let dealFields = [
  field(PACKAGE, 'Пакет', 'enum', [
    [START, 'START'],
    [PRO, ' pro '],
    [VIP, 'VIP'],
  ]),
  field(SERVICES, 'Пакет послуг', 'set', [
    [SERVICE_START, 'START'],
    [SERVICE_PRO, 'PRO'],
    [SERVICE_VIP, 'VIP'],
  ]),
  field(BOOKING_DATE, 'Дата брони', 'date'),
  field(AFTER_BOOKING, 'Після броні', 'enum', [
    [YES, 'Так'],
    [NO, 'Ні'],
  ]),
  field(PAY_PAGE, 'Страница оплаты', 'varchar'),
  field(WFP, 'Сделка WFP', 'varchar'),
]

const pipelines = [
  { id: PIPELINE_ALPI, name: 'Школа AI', order_nr: 1, is_deleted: false },
  { id: PIPELINE_FRANCH, name: 'Франч', order_nr: 2, is_deleted: false },
]
const stages = [
  { id: 11, pipeline_id: PIPELINE_ALPI, name: 'Новий', order_nr: 1 },
  { id: 21, pipeline_id: PIPELINE_FRANCH, name: 'Новий', order_nr: 1 },
]
const catalog = [{ id: PD_PRO, name: 'PRO', prices: [{ currency: 'UAH', price: 5000 }] }]

/** Сделка Pipedrive v2: открытая в ALPI без контакта и ответственного, сумма 100. */
function deal(id: number, custom: Record<string, unknown>, extra: Record<string, unknown> = {}) {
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
    custom_fields: custom,
    ...extra,
  }
}

/** Строка товара сделки Pipedrive v2. */
function pdLine(id: number, dealId: number, productId: number) {
  return {
    id,
    deal_id: dealId,
    product_id: productId,
    item_price: 4500,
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
  }
}

/** Строки товаров в поддельном Pipedrive. */
let pdLines: ReturnType<typeof pdLine>[] = []

/** Поддельный Pipedrive: описания полей сделок и строки товаров по `deal_ids`. */
function fakePipedrive() {
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const ok = (data: unknown) =>
      new Response(
        JSON.stringify({ success: true, data, additional_data: { next_cursor: null } }),
        { headers: { 'content-type': 'application/json' } },
      )
    if (url.pathname === '/api/v2/dealFields') return ok(dealFields)
    if (url.pathname === '/api/v2/personFields') return ok([])
    if (url.pathname === '/api/v2/organizationFields') return ok([])
    if (url.pathname === '/api/v2/activityFields') return ok([])
    if (url.pathname === '/api/v2/deals/products') {
      const ids = (url.searchParams.get('deal_ids') ?? '').split(',').map(Number)
      return ok(pdLines.filter((l) => ids.includes(l.deal_id)))
    }
    return new Response('{}', { status: 404 })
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

/** Первый проход — все сущности по порядку реестра; дальше — сделки и их товары. */
const FULL: LoadEntity[] = ['user', 'dictionary', 'field', 'deal', 'deal_product']
const DEALS_ONLY: LoadEntity[] = ['deal', 'deal_product']

/**
 * Проход реестра `order` по сделкам `deals`: описания полей и строки товаров — из поддельного
 * Pipedrive, остальное — списки архива. Итог по сущностям.
 */
async function pass(deals: unknown[], order = DEALS_ONLY) {
  const archive: Partial<Record<ArchiveList, unknown[]>> = {
    users: [],
    pipelines,
    stages,
    activity_types: [],
    products: catalog,
    deals,
  }
  const ctx = createLoadContext(
    sync.appDb,
    new Set([alpi, franch]),
    async (name) => archive[name] ?? null,
  )
  const client = fakePipedrive()
  for (const name of ['field', 'deal_product'] as const) {
    const lists = await entityDef(name).fetchAll(client, ctx)
    for (const [list, items] of Object.entries(lists)) ctx.setList(list as ArchiveList, items ?? [])
  }
  const results = new Map<LoadEntity, EntityResult>()
  for (const name of order) results.set(name, await entityDef(name).write(ctx))
  return results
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

/** Строки товаров сделки: товар, цена, время и ссылка строки — служебной ролью. */
async function lines(pipedriveId: number, projectId = alpi) {
  const id = await dealId(pipedriveId, projectId)
  return sync.owner
    .selectFrom('deal_product as dp')
    .innerJoin('product as p', 'p.id', 'dp.product_id')
    .leftJoin('external_link as l', (join) =>
      join.on(sql<boolean>`l.entity_id = dp.id::text`).on('l.source', '=', 'pipedrive'),
    )
    .select([
      'dp.id as id',
      'p.name as product',
      sql<number>`dp.quantity::float8`.as('quantity'),
      'dp.unit_price as price',
      'dp.created_at as createdAt',
      'l.entity_type as linkType',
      'l.external_id as link',
    ])
    .where('dp.deal_id', '=', id)
    .orderBy('p.name')
    .orderBy('dp.id')
    .execute()
}

/** Товары каталога проекта с названием `name` — служебной ролью. */
async function products(name: string, projectId = alpi) {
  return sync.owner
    .selectFrom('product')
    .select('id')
    .where('project_id', '=', projectId)
    .where('name', '=', name)
    .execute()
}

async function openIssues(pipedriveId: number) {
  return sync.owner
    .selectFrom('pipedrive_issue')
    .select(['project_id', 'code', 'blocking'])
    .where('entity', '=', 'deal_product')
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('resolved_at', 'is', null)
    .execute()
}

/** Сделки текущего состояния Pipedrive (тесты меняют их). */
const deals = new Map<number, ReturnType<typeof deal>>()
const put = (raw: ReturnType<typeof deal>) => deals.set(raw.id, raw)

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_purchases_test')
  for (const code of ['alpi', 'franch']) {
    const { id } = await sync.owner
      .insertInto('project')
      .values({ code, name: code })
      .returning('id')
      .executeTakeFirstOrThrow()
    if (code === 'alpi') alpi = id
    else franch = id
  }
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_ALPI, projectCode: 'alpi' })
  await setRoute(sync.appDb, { pipedrivePipelineId: PIPELINE_FRANCH, projectCode: 'franch' })

  put(deal(1001, { [PACKAGE]: PRO }))
  put(deal(1002, { [SERVICES]: [SERVICE_START, SERVICE_VIP] }))
  put(deal(1003, { [BOOKING_DATE]: '2026-05-10' }))
  put(deal(1004, { [AFTER_BOOKING]: YES }, { update_time: T2 }))
  // У сделки уже есть товар «PRO» из Pipedrive (тикет 12).
  put(deal(1005, { [PACKAGE]: PRO }, { products_count: 1 }))
  put(
    deal(1006, {
      [PAY_PAGE]: 'https://pay.example.test/vygadka',
      [WFP]: 'WFP-0001',
      [AFTER_BOOKING]: NO,
    }),
  )
  put(deal(2001, { [PACKAGE]: PRO }, { pipeline_id: PIPELINE_FRANCH, stage_id: 21 }))
  pdLines = [pdLine(7001, 1005, PD_PRO)]
})

afterAll(async () => {
  await sync?.stop()
})

describe('бронь и пакеты из полей Pipedrive', () => {
  it('«Пакет = PRO» — строка товара «PRO» по цене каталога в валюте сделки; товара нет — заведён без цены, строка с ценой 0', async () => {
    const results = await pass([...deals.values()], FULL)
    expect(results.get('deal')?.failed).toEqual([])
    expect(results.get('deal_product')?.failed).toEqual([])

    // ALPI: «PRO» есть в каталоге (товар Pipedrive 501, 5000 UAH); название варианта — « pro ».
    const [catalogPro] = await products('PRO')
    expect(await products('PRO')).toHaveLength(1)
    expect(await lines(1001)).toMatchObject([
      {
        product: 'PRO',
        quantity: 1,
        price: '5000.00',
        createdAt: new Date(T1),
        linkType: 'deal_product_field',
        link: `1001:${PACKAGE}:${PRO}`,
      },
    ])
    expect(await storedPrices(sync.owner, catalogPro?.id ?? '')).toEqual({ UAH: '5000.00' })

    // «Франч»: каталога нет — товар заведён без цены со ссылкой варианта, строка с ценой 0.
    const franchPro = await products('pro', franch)
    expect(franchPro).toHaveLength(1)
    expect(await storedPrices(sync.owner, franchPro[0]?.id ?? '')).toEqual({})
    expect(await linked('product', `field_option:${PACKAGE}:${PRO}`, franch)).toBe(franchPro[0]?.id)
    expect(await lines(2001, franch)).toMatchObject([
      { product: 'pro', quantity: 1, price: '0.00', link: `2001:${PACKAGE}:${PRO}` },
    ])
  })

  it('«Пакет послуг» = START, VIP — две строки', async () => {
    expect(await lines(1002)).toMatchObject([
      { product: 'START', quantity: 1, price: '0.00', link: `1002:${SERVICES}:${SERVICE_START}` },
      { product: 'VIP', quantity: 1, price: '0.00', link: `1002:${SERVICES}:${SERVICE_VIP}` },
    ])
  })

  it('«Дата брони» — строка «Бронь» с полночью даты в поясе проекта; «Після броні» = «Так» без даты — время изменения сделки', async () => {
    // Europe/Kyiv (пояс проекта по умолчанию), 10 мая — летнее время, UTC+3.
    expect(await lines(1003)).toMatchObject([
      {
        product: 'Бронь',
        quantity: 1,
        price: '0.00',
        createdAt: new Date('2026-05-09T21:00:00Z'),
        link: `1003:${BOOKING_DATE}:booking`,
      },
    ])
    expect(await lines(1004)).toMatchObject([
      { product: 'Бронь', createdAt: new Date(T2), link: `1004:${AFTER_BOOKING}:booking` },
    ])
    // «Бронь» заведена один раз, со ссылкой брони.
    const booking = await products('Бронь')
    expect(booking).toHaveLength(1)
    expect(await linked('product', 'booking')).toBe(booking[0]?.id)

    // Пояс проекта — свой: «Франч» в UTC.
    await sync.owner
      .updateTable('project')
      .set({ timezone: 'UTC' })
      .where('id', '=', franch)
      .execute()
    put(
      deal(2002, { [BOOKING_DATE]: '2026-05-10' }, { pipeline_id: PIPELINE_FRANCH, stage_id: 21 }),
    )
    await pass([deals.get(2002)])
    expect(await lines(2002, franch)).toMatchObject([
      { product: 'Бронь', createdAt: new Date('2026-05-10T00:00:00Z') },
    ])
  })

  it('«Дата брони» с годом 0000 — строки по дате нет, значение в pipedrive_unmapped, проход идёт дальше', async () => {
    const bad = [
      deal(1090, { [BOOKING_DATE]: '0000-01-01' }),
      deal(1091, { [BOOKING_DATE]: '0000-01-01', [AFTER_BOOKING]: YES }),
    ]
    const results = await pass([...bad, deal(1092, { [BOOKING_DATE]: '2026-05-10' })])
    expect(results.get('deal_product')).toMatchObject({ failed: [] })
    expect(await lines(1090)).toEqual([])
    // «Після броні» = «Так»: бронь есть, время — изменения сделки.
    expect(await lines(1091)).toMatchObject([{ product: 'Бронь', createdAt: new Date(T1) }])
    expect(await lines(1092)).toHaveLength(1)
    const kept = await sync.owner
      .selectFrom('pipedrive_unmapped')
      .select('data')
      .where('entity_type', '=', 'deal')
      .where('entity_id', '=', '1090')
      .executeTakeFirstOrThrow()
    expect(kept.data).toMatchObject({ custom_fields: { [BOOKING_DATE]: '0000-01-01' } })
  })

  /** Открытые проблемы поля «Дата брони»: id проблемы — ключ и, у года вне границ, день. */
  async function bookingIssues() {
    const rows = await sync.owner
      .selectFrom('pipedrive_issue')
      .select(['pipedrive_id', 'code', 'blocking', 'project_id'])
      .where('entity', '=', 'deal_field')
      .where('pipedrive_id', 'like', `${BOOKING_DATE}%`)
      .where('resolved_at', 'is', null)
      .orderBy('pipedrive_id')
      .execute()
    return rows.map((r) => [r.pipedrive_id, r.code, r.blocking, r.project_id === alpi])
  }
  async function keptBookingDate(pipedriveId: number) {
    const row = await sync.owner
      .selectFrom('pipedrive_unmapped')
      .select('data')
      .where('entity_type', '=', 'deal')
      .where('entity_id', '=', String(pipedriveId))
      .executeTakeFirstOrThrow()
    return (row.data.custom_fields as Record<string, unknown>)[BOOKING_DATE]
  }

  it('«Дата брони» с годом вне 1800–2999 — «Бронь» есть, без даты брони; проблема с исходным значением', async () => {
    const booked = [
      deal(1093, { [BOOKING_DATE]: '0026-05-10' }, { update_time: T2 }),
      deal(1094, { [BOOKING_DATE]: '20265-05-10' }, { update_time: T3 }),
      deal(1095, { [BOOKING_DATE]: '1799-12-31', [AFTER_BOOKING]: YES }, { update_time: T2 }),
      deal(1096, { [BOOKING_DATE]: { value: '3000-01-01' }, [AFTER_BOOKING]: NO }),
      deal(1097, { [BOOKING_DATE]: '1800-01-01' }),
    ]
    const results = await pass(booked)
    expect(results.get('deal')?.failed).toEqual([])
    expect(results.get('deal_product')).toMatchObject({ failed: [] })
    // Одна строка на сделку, время — изменения сделки.
    for (const [id, at] of [
      [1093, T2],
      [1094, T3],
      [1095, T2],
      [1096, T1],
    ] as const) {
      expect(await lines(id), String(id)).toMatchObject([
        { product: 'Бронь', createdAt: new Date(at), link: `${id}:${BOOKING_DATE}:booking` },
      ])
    }
    expect(await lines(1097)).toHaveLength(1)
    // 0000 — из теста выше: такого дня нет, проблема — на самом поле.
    expect(await bookingIssues()).toEqual([
      [BOOKING_DATE, 'UNMAPPED_FIELD', false, true],
      [`${BOOKING_DATE}:0026-05-10`, 'UNMAPPED_FIELD', false, true],
      [`${BOOKING_DATE}:1799-12-31`, 'UNMAPPED_FIELD', false, true],
      [`${BOOKING_DATE}:20265-05-10`, 'UNMAPPED_FIELD', false, true],
      [`${BOOKING_DATE}:3000-01-01`, 'UNMAPPED_FIELD', false, true],
    ])
    expect(await keptBookingDate(1093)).toBe('0026-05-10')

    // Повтор той же версии ничего не меняет, вторая такая же проблема не открывается.
    const before = await lines(1093)
    const again = await pass(booked)
    expect(again.get('deal_product')?.outcomes).toMatchObject({ created: 0, deleted: 0 })
    expect(await lines(1093)).toEqual(before)
    expect(await bookingIssues()).toHaveLength(5)
  })

  it('уже перенесённая сделка: дата стала описочной — та же строка «Бронь»; исправили — со временем даты', async () => {
    await pass([deal(1098, { [BOOKING_DATE]: '2026-05-10' })])
    const [line] = await lines(1098)
    expect(line).toMatchObject({ product: 'Бронь', createdAt: new Date('2026-05-09T21:00:00Z') })

    const typo = await pass([deal(1098, { [BOOKING_DATE]: '0026-05-10' }, { update_time: T2 })])
    expect(typo.get('deal_product')?.outcomes).toMatchObject({ deleted: 0, unchanged: 1 })
    expect(await lines(1098)).toEqual([line])
    expect(await keptBookingDate(1098)).toBe('0026-05-10')

    // Строка, которую прежний перенос завёл с годом 0026, тоже остаётся.
    await sync.owner
      .updateTable('deal_product')
      .set({ created_at: sql`'0026-05-09T21:57:56Z'::timestamptz` })
      .where('id', '=', line?.id ?? '')
      .execute()
    await pass([deal(1098, { [BOOKING_DATE]: '0026-05-10' }, { update_time: T2 })])
    expect((await lines(1098)).map((l) => l.id)).toEqual([line?.id])

    await pass([deal(1098, { [BOOKING_DATE]: '2026-05-12' }, { update_time: T3 })])
    expect(await lines(1098)).toMatchObject([
      { product: 'Бронь', createdAt: new Date('2026-05-11T21:00:00Z') },
    ])
    // Дату убрали совсем — брони нет.
    await pass([deal(1098, { [BOOKING_DATE]: null }, { update_time: T4 })])
    expect(await lines(1098)).toEqual([])
  })

  it('у сделки уже есть товар «PRO» из Pipedrive — вторая строка «PRO» не создана', async () => {
    expect(await lines(1005)).toMatchObject([
      { product: 'PRO', price: '4500.00', linkType: 'deal_product', link: '7001' },
    ])
  })

  it('повтор — без дублей; вариант убрали — строка удалена; ручная строка не тронута', async () => {
    const before = await lines(1002)
    const again = await pass([...deals.values()])
    expect(again.get('deal_product')?.outcomes).toMatchObject({ created: 0, deleted: 0 })
    expect(await lines(1002)).toEqual(before)
    expect(await products('START')).toHaveLength(1)

    // Ручная строка VIP у той же сделки — без ссылки синхронизации.
    const vip = (await products('VIP'))[0]?.id ?? ''
    const id1002 = await dealId(1002)
    await sync.owner
      .insertInto('deal_product')
      .values({ project_id: alpi, deal_id: id1002, product_id: vip, quantity: 2, unit_price: 70 })
      .execute()

    // Опоздавшая старая версия сделки строк не меняет.
    const stale = await pass([
      deal(1002, { [SERVICES]: [] }, { update_time: '2025-01-01T00:00:00Z' }),
    ])
    expect(stale.get('deal_product')?.outcomes).toMatchObject({ deleted: 0 })
    expect(await lines(1002)).toHaveLength(3)

    put(deal(1002, { [SERVICES]: [SERVICE_START] }, { update_time: T3 }))
    const removed = await pass([deals.get(1002)])
    expect(removed.get('deal_product')?.outcomes).toMatchObject({ deleted: 1 })
    const after = await lines(1002)
    expect(after).toMatchObject([
      { product: 'START', link: `1002:${SERVICES}:${SERVICE_START}` },
      { product: 'VIP', quantity: 2, price: '70.00', link: null },
    ])
    expect(await linked('deal_product_field', `1002:${SERVICES}:${SERVICE_VIP}`)).toBeNull()

    // Дата брони сменилась — строка «Бронь» заводится заново со своим временем.
    put(deal(1003, { [BOOKING_DATE]: '2026-05-12' }, { update_time: T3 }))
    await pass([deals.get(1003)])
    expect(await lines(1003)).toMatchObject([
      { product: 'Бронь', createdAt: new Date('2026-05-11T21:00:00Z') },
    ])
  })

  it('строки Pipedrive того же товара появились позже — строка из поля удаляется', async () => {
    put(deal(1001, { [PACKAGE]: PRO }, { update_time: T3, products_count: 1 }))
    pdLines = [...pdLines, pdLine(7002, 1001, PD_PRO)]
    await pass([deals.get(1001)])
    expect(await lines(1001)).toMatchObject([{ product: 'PRO', linkType: 'deal_product' }])

    // «Франч»: «pro» завела синхронизация, позже пришёл каталог Pipedrive со своим «PRO» и
    // строка Pipedrive этого товара — товары разные, название то же: строка из поля удаляется.
    await syncDictionaries(sync.appDb, {
      pipelines,
      stages,
      activityTypes: [],
      products: catalog,
      productProjectIds: new Set([franch]),
    })
    expect(await products('PRO', franch)).toHaveLength(1)
    put(
      deal(
        2001,
        { [PACKAGE]: PRO },
        { pipeline_id: PIPELINE_FRANCH, stage_id: 21, update_time: T3, products_count: 1 },
      ),
    )
    pdLines = [...pdLines, pdLine(7003, 2001, PD_PRO)]
    await pass([deals.get(2001)])
    expect(await lines(2001, franch)).toMatchObject([
      { product: 'PRO', linkType: 'deal_product', link: '7003' },
    ])
  })

  it('тот же товар в «Пакет» и «Пакет послуг» — одна строка', async () => {
    put(deal(1007, { [PACKAGE]: VIP, [SERVICES]: [SERVICE_VIP] }))
    await pass([deals.get(1007)])
    expect(await lines(1007)).toMatchObject([{ product: 'VIP', link: `1007:${PACKAGE}:${VIP}` }])
  })

  it('варианта нет в описании поля — строка ждёт (PENDING_LINK строк сделки), прежняя остаётся', async () => {
    put(deal(1002, { [SERVICES]: [SERVICE_START, 99] }, { update_time: T4 }))
    const pending = await pass([deals.get(1002)])
    expect(pending.get('deal_product')?.outcomes).toMatchObject({ pending: 1 })
    expect(await openIssues(1002)).toEqual([
      { project_id: alpi, code: 'PENDING_LINK', blocking: true },
    ])

    dealFields = dealFields.map((f) =>
      f.field_code === SERVICES ? { ...f, options: [...f.options, { id: 99, label: 'MAX' }] } : f,
    )
    await pass([deals.get(1002)])
    expect(await openIssues(1002)).toEqual([])
    expect((await lines(1002)).map((l) => l.product)).toEqual(['MAX', 'START', 'VIP'])

    // Вариант пропал из описания поля, а значение его держит: строка ждёт, прежняя остаётся.
    dealFields = dealFields.map((f) =>
      f.field_code === SERVICES ? { ...f, options: f.options.filter((o) => o.id !== 99) } : f,
    )
    const again = await pass([deals.get(1002)])
    expect(again.get('deal_product')?.outcomes).toMatchObject({ pending: 1, deleted: 0 })
    expect((await lines(1002)).map((l) => l.product)).toEqual(['MAX', 'START', 'VIP'])
    expect(await openIssues(1002)).toHaveLength(1)
  })

  it('поля брони и пакетов в проекте не заведены; поля оплаты — обычные поля сделки; сумма не изменилась; событий и журнала нет', async () => {
    const names = await sync.owner
      .selectFrom('field_definition')
      .select(['project_id', 'name_uk', 'code'])
      .where('entity', '=', 'deal')
      .execute()
    const alpiNames = names.filter((f) => f.project_id === alpi).map((f) => f.name_uk)
    expect(alpiNames.sort()).toEqual(['Сделка WFP', 'Страница оплаты'])
    for (const name of ['Пакет', 'Пакет послуг', 'Дата брони', 'Після броні']) {
      expect(names.map((f) => f.name_uk)).not.toContain(name)
    }

    const id1006 = await dealId(1006)
    const row = await sync.owner
      .selectFrom('deal')
      .select(['amount', 'custom'])
      .where('id', '=', id1006)
      .executeTakeFirstOrThrow()
    const code = (name: string) =>
      names.find((f) => f.project_id === alpi && f.name_uk === name)?.code
    expect(row.custom).toMatchObject({
      [code('Страница оплаты') ?? '']: 'https://pay.example.test/vygadka',
      [code('Сделка WFP') ?? '']: 'WFP-0001',
    })
    expect(row.amount).toBe('100.00')
    expect(await lines(1006)).toEqual([])

    // Сумма сделок со строками из полей — как в Pipedrive (ADR 0003).
    const amounts = await sync.owner
      .selectFrom('deal')
      .select('amount')
      .where('id', 'in', [await dealId(1002), await dealId(1003), await dealId(2001, franch)])
      .execute()
    expect(amounts.map((a) => a.amount)).toEqual(['100.00', '100.00', '100.00'])

    expect(await sync.owner.selectFrom('webhook_event').select('id').execute()).toEqual([])
    const logged = await sql<{ n: number }>`
      select count(*)::int as n from change_log where field = 'products'
    `.execute(sync.owner)
    expect(logged.rows[0]?.n).toBe(0)
  })

  it('живой копии сделки нет нигде — проблема строк аккаунта', async () => {
    const noRoute = deal(3001, { [PACKAGE]: VIP }, { pipeline_id: 99, stage_id: 991 })
    await pass([noRoute])
    const { rows } = await sql<{ code: string }>`
      select code from pipedrive_account_issues()
      where entity = 'deal_product' and pipedrive_id = '3001' and resolved_at is null
    `.execute(sync.appDb)
    expect(rows).toEqual([{ code: 'PENDING_LINK' }])
  })

  it('изоляция: строки и товары, заведённые в проекте «Франч», не видны из ALPI и наоборот', async () => {
    const seen = (projectId: string) =>
      withProject(sync.appDb, projectId, async (trx) => ({
        products: (await trx.selectFrom('product').select(['project_id', 'name']).execute()).map(
          (p) => p.project_id,
        ),
        lines: (await trx.selectFrom('deal_product').select('project_id').execute()).map(
          (l) => l.project_id,
        ),
        links: (
          await trx
            .selectFrom('external_link')
            .select('project_id')
            .where('entity_type', '=', 'deal_product_field')
            .execute()
        ).map((l) => l.project_id),
      }))
    const fromAlpi = await seen(alpi)
    const fromFranch = await seen(franch)
    expect(new Set(fromAlpi.products)).toEqual(new Set([alpi]))
    expect(new Set(fromAlpi.lines)).toEqual(new Set([alpi]))
    expect(new Set(fromAlpi.links)).toEqual(new Set([alpi]))
    expect(new Set(fromFranch.products)).toEqual(new Set([franch]))
    expect(new Set(fromFranch.lines)).toEqual(new Set([franch]))
    expect(new Set(fromFranch.links)).toEqual(new Set([franch]))
    // Товар «pro», заведённый во «Франче», из ALPI не виден.
    const franchPro = (await products('pro', franch))[0]?.id ?? ''
    const fromAlpiPro = await withProject(sync.appDb, alpi, (trx) =>
      trx.selectFrom('product').select('id').where('id', '=', franchPro).execute(),
    )
    expect(fromAlpiPro).toEqual([])
  })
})
