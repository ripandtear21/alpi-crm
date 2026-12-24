import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { MAX_AMOUNT } from '../deals/store.ts'
import type { PipedriveSyncClient } from '../pipedrive-filters/client.ts'
import { withSyncProject } from './context.ts'
import { DEAL_PRODUCTS_KEY, writeUnmappedSection } from './fields.ts'
import {
  DEAL_PRODUCT_ENTITY,
  flushIssues,
  newIssues,
  PENDING_LINK,
  type PendingIssues,
  PRODUCT_ARCHIVED,
  resolveRejected,
  withRejectedIssue,
} from './issues.ts'
import { findLinked, PIPEDRIVE_SOURCE, type PipedriveIssueKey, relink } from './links.ts'
import {
  isNewer,
  optionalIdSchema,
  parse,
  pdTime,
  pipedriveIdSchema,
  timeSchema,
} from './pd-schema.ts'
import { projectIds } from './trash-links.ts'

// Товары сделок из Pipedrive (тикет crm-pipedrive-sync/12; spec.md, «Запись»; ADR 0003, 0008).
//
// - Строки товаров живут в копии своей сделки: в проекте, где у сделки живая копия (сделки пишет
//   deals.ts раньше товаров). Копия в корзине — не копия. Ссылка сделки, которая после
//   объединения ведёт на копию победителя, строк не трогает: их решает основной id копии.
// - Строка CRM — `deal_product` со ссылкой `deal_product` (id строки Pipedrive): товар каталога
//   проекта по ссылке `product` (тикет 07), количество, цена за единицу. Сумма сделки не
//   пересчитывается (ADR 0003): она приходит из Pipedrive (deals.ts).
// - Состав строк сделки приводится к Pipedrive: новые добавляются, изменённые обновляются (только
//   если `update_time` строки Pipedrive не старше записанной), удалённые в Pipedrive удаляются
//   вместе со ссылкой. Строки без ссылки `deal_product` — ручные и бронь и пакеты тикета 27
//   (ссылка `deal_product_field`) — не трогаются.
// - Товара нет в каталоге проекта или он в архиве (архивный товар база в строку не ставит,
//   триггер deal_product_active) — PENDING_LINK строк товаров сделки в её проекте (блокирующая:
//   строка не записана, прежняя остаётся). Живой копии сделки нет нигде — PENDING_LINK аккаунта.
//   Проблема ключена id сделки Pipedrive: её исправляют в сделке; закрывается, когда все строки
//   сделки записаны, сделка удалена или в проекте больше нет её копии.
// - Скидка, налог, комментарий, вариация, отключённая строка и дробное количество в строке CRM
//   места не имеют (вариации и скидки — вне MVP): они — в `pipedrive_unmapped` сделки, раздел
//   DEAL_PRODUCTS_KEY.
// - Запись — `withSyncProject`, мимо HTTP и сервиса строк (deals/lines.ts): без событий CRM, без
//   журнала, без блокировки зеркала.
// - Строки из полей брони и пакетов (тикет 27, purchases.ts — FieldLines) пишутся здесь же, в
//   транзакции копии сделки после строк Pipedrive: та же копия, та же блокировка сделки, та же
//   проблема PENDING_LINK строк сделки и то же досвязывание и сверка.

/** Сделок в одном запросе `/api/v2/deals/products` (исследование, раздел 2). */
export const DEAL_PRODUCTS_BATCH = 100

export const DEAL_PRODUCTS_PATH = '/api/v2/deals/products'

/**
 * Поле сделки v2, без которого все сделки запрашиваются за товарами: `include_fields` списка
 * сделок (тикет 15, probe.ts).
 */
export const DEAL_PRODUCTS_INCLUDE_FIELDS = 'products_count'

/** Сущность проблем; тип ссылки строки. */
const ENTITY = DEAL_PRODUCT_ENTITY

/** Количество строки, как у строк API (deals/lines.ts). */
const MAX_QUANTITY = 1_000_000

// Сделка v2: только то, что нужно товарам.
const dealSchema = z.object({
  id: pipedriveIdSchema,
  status: z.string().nullish(),
  is_deleted: z.boolean().nullish(),
  products_count: z.number().int().nonnegative().nullish(),
})

// Строка товара сделки v2 (`/api/v2/deals/products`): только нужные поля.
const itemSchema = z.object({
  id: pipedriveIdSchema,
  deal_id: pipedriveIdSchema,
  product_id: pipedriveIdSchema,
  item_price: z.number().nullish(),
  quantity: z.number().nullish(),
  discount: z.number().nullish(),
  discount_type: z.string().nullish(),
  tax: z.number().nullish(),
  tax_method: z.string().nullish(),
  comments: z.string().nullish(),
  product_variation_id: optionalIdSchema,
  is_enabled: z.boolean().nullish(),
  add_time: timeSchema,
  update_time: timeSchema,
})

interface PdDealSummary {
  pipedriveId: number
  /** Удалена в Pipedrive. */
  deleted: boolean
  /** Строк товаров; null — Pipedrive не прислал (`include_fields`), надо спросить. */
  productsCount: number | null
}

function toDealSummary(raw: unknown): PdDealSummary {
  const pd = parse(dealSchema, 'deal', raw)
  return {
    pipedriveId: pd.id,
    deleted: pd.is_deleted === true || pd.status === 'deleted',
    productsCount: pd.products_count ?? null,
  }
}

/** За товарами сделки идут: она не удалена, и товары у неё есть или их число неизвестно (null). */
export const asksDealProducts = (deal: Pick<PdDealSummary, 'deleted' | 'productsCount'>) =>
  !deal.deleted && deal.productsCount !== 0

/** Строка товара сделки Pipedrive в виде CRM. */
export interface PdDealProduct {
  pipedriveId: number
  dealPipedriveId: number
  productPipedriveId: number
  /** Целое от 1; дробное Pipedrive — вверх, исходное — в `unmapped`. */
  quantity: number
  /** Цена за единицу в валюте сделки, до скидки. */
  unitPrice: number
  createdAt: Date | null
  /** Версия строки; null — Pipedrive не прислал время, сравнивать не с чем. */
  updatedAt: Date | null
  /** То, чему нет места в строке CRM: в `pipedrive_unmapped` сделки. */
  unmapped: Record<string, unknown>
}

/** Строка товара сделки Pipedrive v2 в вид CRM. */
export function toDealProduct(raw: unknown): PdDealProduct {
  const pd = parse(itemSchema, ENTITY, raw)
  const unmapped: Record<string, unknown> = {}

  const rawQuantity = pd.quantity ?? 1
  let quantity = rawQuantity
  if (!Number.isInteger(rawQuantity) || rawQuantity < 1 || rawQuantity > MAX_QUANTITY) {
    unmapped.quantity = pd.quantity
    quantity = Number.isFinite(rawQuantity)
      ? Math.min(Math.max(Math.ceil(rawQuantity), 1), MAX_QUANTITY)
      : 1
  }

  let unitPrice = Math.round((pd.item_price ?? 0) * 100) / 100
  if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > MAX_AMOUNT) {
    unmapped.item_price = pd.item_price
    unitPrice = 0
  }

  if (pd.discount) {
    unmapped.discount = pd.discount
    unmapped.discount_type = pd.discount_type ?? null
  }
  if (pd.tax) {
    unmapped.tax = pd.tax
    unmapped.tax_method = pd.tax_method ?? null
  }
  if (pd.comments?.trim()) unmapped.comments = pd.comments
  if (pd.product_variation_id !== null) unmapped.product_variation_id = pd.product_variation_id
  if (pd.is_enabled === false) unmapped.is_enabled = false

  const updatedAt = pdTime(pd.update_time) ?? pdTime(pd.add_time)
  return {
    pipedriveId: pd.id,
    dealPipedriveId: pd.deal_id,
    productPipedriveId: pd.product_id,
    quantity,
    unitPrice,
    createdAt: pdTime(pd.add_time) ?? updatedAt,
    updatedAt,
    unmapped,
  }
}

/**
 * Страницы строк товаров сделок Pipedrive, пачками по DEAL_PRODUCTS_BATCH сделок. Спрашиваются
 * только живые сделки с `products_count > 0` или без `products_count` (список сделок прочитан без
 * `include_fields`, DEAL_PRODUCTS_INCLUDE_FIELDS): у сделки с 0 товаров состав и так известен.
 * Сначала читаются все сделки: в памяти — только их id.
 */
export async function* dealProductPages(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  rawDeals: Iterable<unknown> | AsyncIterable<unknown>,
): AsyncGenerator<unknown[]> {
  // Повтор сделки (открытые и архив) — последний, на месте первого.
  const wanted = new Map<number, boolean>()
  for await (const raw of rawDeals) {
    const deal = toDealSummary(raw)
    wanted.set(deal.pipedriveId, asksDealProducts(deal))
  }
  const ids = [...wanted].filter(([, own]) => own).map(([id]) => id)
  for (let i = 0; i < ids.length; i += DEAL_PRODUCTS_BATCH) {
    const batch = ids.slice(i, i + DEAL_PRODUCTS_BATCH)
    yield* client.getAllCursor(DEAL_PRODUCTS_PATH, { deal_ids: batch.join(',') })
  }
}

/** Строки товаров сделок `rawDeals` (dealProductPages) одним списком. */
export async function fetchDealProducts(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  rawDeals: Iterable<unknown>,
): Promise<unknown[]> {
  const items: unknown[] = []
  for await (const page of dealProductPages(client, rawDeals)) items.push(...page)
  return items
}

/** Сделки по id Pipedrive, по порядку первого появления; повтор (открытые и архив) — последний. */
function uniqueDeals(rawDeals: Iterable<unknown>): Map<number, PdDealSummary> {
  const deals = new Map<number, PdDealSummary>()
  for (const raw of rawDeals) {
    const deal = toDealSummary(raw)
    deals.set(deal.pipedriveId, deal)
  }
  return deals
}

/**
 * Что стало со строками товаров сделки в проекте. `projectId` null — живой копии сделки нет
 * нигде (PENDING_LINK аккаунта). `pending` — строки Pipedrive, которые не записаны (товара нет в
 * каталоге проекта или он в архиве; копии сделки нет).
 */
export interface DealProductsWrite {
  dealPipedriveId: number
  projectId: string | null
  created: number
  updated: number
  deleted: number
  unchanged: number
  pending: number
}

/** Число строк по исходу записи. */
export type LineCounts = Pick<
  DealProductsWrite,
  'created' | 'updated' | 'deleted' | 'unchanged' | 'pending'
>

/** Тип ссылки строки товара из поля брони или пакета (тикет 27). */
export const FIELD_LINE = 'deal_product_field'

/**
 * Строки товаров сделки из её полей (бронь и пакеты, тикет 27, purchases.ts). Пишутся в
 * транзакции копии сделки после строк Pipedrive (`writeLines`): копия, блокировка сделки и
 * проблема PENDING_LINK строк — общие.
 */
export interface FieldLines {
  /** Сколько строк из полей у версии сделки Pipedrive (0 — ни одной). */
  count(dealPipedriveId: number): number
  /** Строки копии `dealId` в проекте транзакции приводятся к полям сделки. */
  write(
    trx: Transaction<Database>,
    projectId: string,
    dealId: string,
    dealPipedriveId: number,
  ): Promise<LineCounts>
}

/** Что известно о сделках пачки в одном проекте до записи. */
interface ProjectView {
  /** id Pipedrive сделки с живой копией в проекте. */
  live: Set<number>
  /** id Pipedrive сделки, у копии которой есть строки со ссылкой `deal_product` или FIELD_LINE. */
  lined: Set<number>
  /** id Pipedrive сделки с открытой проблемой строк товаров (PENDING_LINK, PRODUCT_ARCHIVED). */
  issues: Set<number>
}

/** Сделки пачки `ids` в проекте транзакции (RLS). */
async function projectView(trx: Transaction<Database>, ids: number[]): Promise<ProjectView> {
  const keys = ids.map(String)
  const links = await trx
    .selectFrom('external_link')
    .select(['external_id', 'entity_id'])
    .where('entity_type', '=', 'deal')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', 'in', keys)
    .execute()
  const live = new Set<number>()
  const lined = new Set<number>()
  if (links.length > 0) {
    const liveIds = await trx
      .selectFrom('deal')
      .select('id')
      .where(
        'id',
        'in',
        links.map((l) => l.entity_id),
      )
      .where('deleted_at', 'is', null)
      .execute()
    const liveSet = new Set(liveIds.map((r) => r.id))
    const withLines = new Set(
      liveSet.size === 0
        ? []
        : (
            await trx
              .selectFrom('deal_product')
              .select('deal_id')
              .distinct()
              .where('deal_id', 'in', [...liveSet])
              .where(({ exists, selectFrom }) =>
                exists(
                  selectFrom('external_link')
                    .select('id')
                    .where('entity_type', 'in', [ENTITY, FIELD_LINE])
                    .where('source', '=', PIPEDRIVE_SOURCE)
                    .where(sql<boolean>`external_link.entity_id = deal_product.id::text`),
                ),
              )
              .execute()
          ).map((r) => r.deal_id),
    )
    for (const link of links) {
      if (!liveSet.has(link.entity_id)) continue
      live.add(Number(link.external_id))
      if (withLines.has(link.entity_id)) lined.add(Number(link.external_id))
    }
  }
  const open = await trx
    .selectFrom('pipedrive_issue')
    .select('pipedrive_id')
    .where('entity', '=', ENTITY)
    .where('code', 'in', [PENDING_LINK, PRODUCT_ARCHIVED])
    .where('resolved_at', 'is', null)
    .where('pipedrive_id', 'in', keys)
    .execute()
  return { live, lined, issues: new Set(open.map((r) => Number(r.pipedrive_id))) }
}

/** id Pipedrive сделок с открытой PENDING_LINK строк товаров аккаунта (без проекта). */
async function openAccountIssues(db: Kysely<Database>): Promise<Set<number>> {
  const { rows } = await sql<{ pipedrive_id: string }>`
    select pipedrive_id from pipedrive_account_issues()
    where entity = ${ENTITY} and code = ${PENDING_LINK} and resolved_at is null
  `.execute(db)
  return new Set(rows.map((r) => Number(r.pipedrive_id)))
}

const issueKey = (projectId: string | null, dealPipedriveId: number): PipedriveIssueKey => ({
  entity: ENTITY,
  pipedriveId: dealPipedriveId,
  projectId,
  code: PENDING_LINK,
})

/**
 * Пишет строки товаров сделок `rawDeals` (записи `/api/v2/deals`, `/api/v2/deals/archived`) из
 * `rawItems` — ответа `fetchDealProducts` по тем же сделкам: у сделки с `products_count > 0` (или
 * без него) строки, которых нет в `rawItems`, удаляются. Каждая сделка — своя транзакция
 * `withSyncProject` в проекте её живой копии, затем проблемы. `fieldLines` — строки из полей
 * брони и пакетов тех же сделок (тикет 27); не задано — строки FIELD_LINE не трогаются.
 * `skipped` — сделки воронок, которые не переносят: копии у них и не должно быть.
 */
export async function writeDealProducts(
  db: Kysely<Database>,
  rawDeals: Iterable<unknown>,
  rawItems: Iterable<unknown>,
  fieldLines?: FieldLines,
  skipped?: ReadonlySet<number>,
): Promise<DealProductsWrite[]> {
  const deals = [...uniqueDeals(rawDeals).values()]
  const items = new Map<number, PdDealProduct[]>()
  for (const raw of rawItems) {
    const item = toDealProduct(raw)
    items.set(item.dealPipedriveId, [...(items.get(item.dealPipedriveId) ?? []), item])
  }
  const projects = await projectIds(db)
  const accountIssues = await openAccountIssues(db)
  const writes: DealProductsWrite[] = []
  for (let i = 0; i < deals.length; i += DEAL_PRODUCTS_BATCH) {
    const batch = deals.slice(i, i + DEAL_PRODUCTS_BATCH)
    const ids = batch.map((d) => d.pipedriveId)
    const views = new Map<string, ProjectView>()
    for (const projectId of projects) {
      views.set(projectId, await withProject(db, projectId, (trx) => projectView(trx, ids)))
    }
    for (const deal of batch) {
      const expected = deal.productsCount === 0 ? [] : (items.get(deal.pipedriveId) ?? [])
      writes.push(
        ...(await settleDeal(
          db,
          deal,
          expected,
          views,
          accountIssues.has(deal.pipedriveId),
          fieldLines,
          skipped?.has(deal.pipedriveId) === true,
        )),
      )
    }
  }
  return writes
}

/** Строки товаров одной сделки во всех проектах и её проблемы. */
async function settleDeal(
  db: Kysely<Database>,
  deal: PdDealSummary,
  expected: PdDealProduct[],
  views: ReadonlyMap<string, ProjectView>,
  accountIssue: boolean,
  fieldLines: FieldLines | undefined,
  skipped: boolean,
): Promise<DealProductsWrite[]> {
  const pdId = deal.pipedriveId
  const issues = newIssues()
  const writes: DealProductsWrite[] = []
  const fromFields = deal.deleted ? 0 : (fieldLines?.count(pdId) ?? 0)
  const wanted = expected.length + fromFields
  let copies = 0
  for (const [projectId, view] of views) {
    const live = !deal.deleted && view.live.has(pdId)
    if (live) copies += 1
    if (!live) {
      // Сделки здесь нет (удалена, перенесена, ещё не записана): проблемы её строк здесь — ничьи.
      if (view.issues.has(pdId)) {
        issues.resolve.push(issueKey(projectId, pdId))
        issues.resolve.push({ ...issueKey(projectId, pdId), code: PRODUCT_ARCHIVED })
      }
      continue
    }
    // Сделка без товаров и без строк синхронизации — писать нечего.
    if (wanted === 0 && !view.lined.has(pdId) && !view.issues.has(pdId)) continue
    // Отказ триггера (товар в архиве, DP001) — проблема строк сделки в этом проекте (тикет 21);
    // записанные строки её закрывают (resolveRejected в writeLines).
    const rejectedKey = { entity: ENTITY, pipedriveId: pdId, projectId }
    writes.push(
      await withRejectedIssue(db, rejectedKey, () =>
        withSyncProject(db, projectId, (trx) =>
          writeLines(trx, projectId, pdId, expected, issues, fieldLines),
        ),
      ),
    )
  }
  if (copies === 0 && !deal.deleted && !skipped && wanted > 0) {
    issues.raise.push({ ...issueKey(null, pdId), blocking: true })
    writes.push({ ...emptyWrite(pdId, null), pending: wanted })
  } else if (accountIssue) {
    issues.resolve.push(issueKey(null, pdId))
  }
  await flushIssues(db, issues)
  return writes
}

const emptyWrite = (dealPipedriveId: number, projectId: string | null): DealProductsWrite => ({
  dealPipedriveId,
  projectId,
  created: 0,
  updated: 0,
  deleted: 0,
  unchanged: 0,
  pending: 0,
})

/** Строка CRM со ссылкой `deal_product` в проекте транзакции. */
interface LinkedLine {
  pipedriveId: string
  id: string
  dealId: string
  productId: string
  quantity: string
  unitPrice: string
  updatedAt: Date | string
}

/** Раздел DEAL_PRODUCTS_KEY `pipedrive_unmapped` сделки в проекте транзакции: id строки → запись. */
async function unmappedSection(
  trx: Transaction<Database>,
  dealPipedriveId: number,
): Promise<Record<string, unknown>> {
  const row = await trx
    .selectFrom('pipedrive_unmapped')
    .select(sql<unknown>`data -> ${DEAL_PRODUCTS_KEY}::text`.as('section'))
    .where('entity_type', '=', 'deal')
    .where('entity_id', '=', String(dealPipedriveId))
    .executeTakeFirst()
  const section = row?.section
  return section !== null && typeof section === 'object' && !Array.isArray(section)
    ? (section as Record<string, unknown>)
    : {}
}

/** Живой (не в архиве) товар каталога проекта по ссылке `product`; нет — null. */
async function catalogProduct(trx: Transaction<Database>, productId: string | null) {
  if (productId === null) return null
  const row = await trx
    .selectFrom('product')
    .select('id')
    .where('id', '=', productId)
    .where('archived_at', 'is', null)
    .executeTakeFirst()
  return row?.id ?? null
}

/** Новая строка товара `productId` сделки `dealId` со ссылкой строки Pipedrive. */
async function insertLine(
  trx: Transaction<Database>,
  projectId: string,
  dealId: string,
  productId: string,
  item: PdDealProduct,
) {
  const row = await trx
    .insertInto('deal_product')
    .values({
      project_id: projectId,
      deal_id: dealId,
      product_id: productId,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      ...(item.createdAt ? { created_at: item.createdAt } : {}),
      ...(item.updatedAt ? { updated_at: item.updatedAt } : {}),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  // Ссылки нет — создаётся; ведёт на удалённую строку (товар сменился, строку стёрла очистка
  // корзины вместе со сделкой) — переводится.
  await relink(trx, ENTITY, row.id, item.pipedriveId)
}

/**
 * Строки товаров копии сделки `dealPipedriveId` в проекте транзакции приводятся к `expected`.
 * Копия ушла из проекта или её ссылка — не основной id копии (слитая сделка) — ничего не
 * пишется, проблема строк здесь закрывается.
 */
async function writeLines(
  trx: Transaction<Database>,
  projectId: string,
  dealPipedriveId: number,
  expected: PdDealProduct[],
  issues: PendingIssues,
  fieldLines?: FieldLines,
): Promise<DealProductsWrite> {
  const result = emptyWrite(dealPipedriveId, projectId)
  const key = issueKey(projectId, dealPipedriveId)
  const linkedDeal = await findLinked(trx, 'deal', dealPipedriveId)
  // Под блокировкой: запись сделки (deals.ts) не уведёт её в корзину посреди записи строк.
  const deal =
    linkedDeal === null
      ? undefined
      : await trx
          .selectFrom('deal')
          .select('id')
          .where('id', '=', linkedDeal)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst()
  if (!deal || (await pipedriveIds(trx, 'deal', [deal.id])).get(deal.id) !== dealPipedriveId) {
    issues.resolve.push(key)
    await resolveRejected(trx, projectId, ENTITY, dealPipedriveId)
    return result
  }

  const wanted = expected.map((item) => String(item.pipedriveId))
  const current: LinkedLine[] = await trx
    .selectFrom('external_link as l')
    .innerJoin('deal_product as dp', (join) => join.on(sql<boolean>`dp.id::text = l.entity_id`))
    .select([
      'l.external_id as pipedriveId',
      'dp.id as id',
      'dp.deal_id as dealId',
      'dp.product_id as productId',
      'dp.quantity as quantity',
      'dp.unit_price as unitPrice',
      'dp.updated_at as updatedAt',
    ])
    .where('l.entity_type', '=', ENTITY)
    .where('l.source', '=', PIPEDRIVE_SOURCE)
    .where((eb) =>
      wanted.length === 0
        ? eb('dp.deal_id', '=', deal.id)
        : eb.or([eb('dp.deal_id', '=', deal.id), eb('l.external_id', 'in', wanted)]),
    )
    .forUpdate()
    .execute()
  const byPipedriveId = new Map(current.map((line) => [line.pipedriveId, line]))

  // Раздел DEAL_PRODUCTS_KEY — от той версии строки, что записана в CRM: версия, которая строку
  // не записала (старше или товара нет), оставляет прежнюю запись раздела.
  const previous = await unmappedSection(trx, dealPipedriveId)
  const unmapped: Record<string, unknown> = {}
  for (const item of expected) {
    const pdKey = String(item.pipedriveId)
    const keepRecord = () => {
      if (previous[pdKey] !== undefined) unmapped[pdKey] = previous[pdKey]
    }
    if (Object.keys(item.unmapped).length > 0) unmapped[pdKey] = item.unmapped
    const line = byPipedriveId.get(pdKey)
    const older =
      line !== undefined &&
      item.updatedAt !== null &&
      isNewer(new Date(line.updatedAt), item.updatedAt)
    // Записанная версия новее (у этой сделки или у другой, куда строку перенёс Pipedrive) —
    // строка остаётся как есть.
    if (older) {
      delete unmapped[pdKey]
      keepRecord()
      result.unchanged += 1
      continue
    }
    const linkedProduct = await findLinked(trx, 'product', item.productPipedriveId)

    if (line && line.dealId === deal.id && line.productId === linkedProduct) {
      // Та же строка: количество и цена; те же числа в более новой версии — только её время,
      // иначе опоздавшая версия между записанной и этой прошла бы проверку `older`.
      const same =
        Number(line.quantity) === item.quantity && Number(line.unitPrice) === item.unitPrice
      const newer = item.updatedAt !== null && isNewer(item.updatedAt, new Date(line.updatedAt))
      if (same && !newer) {
        result.unchanged += 1
        continue
      }
      await trx
        .updateTable('deal_product')
        .set({
          quantity: item.quantity,
          unit_price: item.unitPrice,
          updated_at: item.updatedAt ?? sql`now()`,
        })
        .where('id', '=', line.id)
        .execute()
      result.updated += 1
      continue
    }
    const productId = await catalogProduct(trx, linkedProduct)
    if (productId === null) {
      // Прежняя строка (с прежним товаром) и её запись раздела остаются до записи этой.
      delete unmapped[pdKey]
      keepRecord()
      result.pending += 1
      continue
    }
    // Товар строки не меняется (права роли приложения): строка заменяется под той же ссылкой.
    // Строка у другой сделки — Pipedrive перенёс её при объединении сделок.
    if (line) await trx.deleteFrom('deal_product').where('id', '=', line.id).execute()
    await insertLine(trx, projectId, deal.id, productId, item)
    if (line && line.dealId === deal.id) result.updated += 1
    else result.created += 1
  }

  const keep = new Set(wanted)
  for (const line of current) {
    if (line.dealId !== deal.id || keep.has(line.pipedriveId)) continue
    await trx.deleteFrom('deal_product').where('id', '=', line.id).execute()
    await trx
      .deleteFrom('external_link')
      .where('entity_type', '=', ENTITY)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where('external_id', '=', line.pipedriveId)
      .execute()
    result.deleted += 1
  }

  await writeUnmappedSection(trx, 'deal', String(dealPipedriveId), DEAL_PRODUCTS_KEY, unmapped)
  // Строки из полей — после строк Pipedrive: дубль товара строки Pipedrive не создаётся.
  if (fieldLines) {
    const counts = await fieldLines.write(trx, projectId, deal.id, dealPipedriveId)
    for (const k of ['created', 'updated', 'deleted', 'unchanged', 'pending'] as const) {
      result[k] += counts[k]
    }
  }
  await resolveRejected(trx, projectId, ENTITY, dealPipedriveId)
  if (result.pending > 0) issues.raise.push({ ...key, blocking: true })
  else issues.resolve.push(key)
  return result
}
