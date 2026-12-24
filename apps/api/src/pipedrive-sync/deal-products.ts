import { type Database, withProject } from '@alpi/db'
import {
  AMOUNT_DISCOUNT_RULE,
  type AmountDiscountRule,
  cutText,
  DISCOUNT_TYPES,
  type DiscountType,
  discountFits,
  LINE_PERCENT_DECIMALS,
  LINE_QUANTITY_DECIMALS,
  type LineAmounts,
  lineTotal,
  MAX_LINE_COMMENT_LENGTH,
  MAX_LINE_QUANTITY,
  roundDecimal,
  TAX_METHODS,
  type TaxMethod,
} from '@alpi/shared'
import { type Kysely, type RawBuilder, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { MAX_AMOUNT } from '../deals/store.ts'
import type { PipedriveSyncClient } from '../pipedrive-filters/client.ts'
import { trashedBySomeone } from '../trash/mark.ts'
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
  sameTime,
  timeSchema,
} from './pd-schema.ts'
import { projectIds } from './trash-links.ts'

// Товары сделок из Pipedrive (тикет crm-pipedrive-sync/12; spec.md, «Запись»; ADR 0003, 0008).
//
// - Строки товаров живут в копии своей сделки: в проекте, где у сделки живая копия (сделки пишет
//   deals.ts раньше товаров). Копия в корзине — не копия. Ссылка сделки, которая после
//   объединения ведёт на копию победителя, строк не трогает: их решает основной id копии.
// - Строка CRM — `deal_product` со ссылкой `deal_product` (id строки Pipedrive): товар каталога
//   проекта по ссылке `product` (тикет 07), количество, цена за единицу, скидка, налог и примечание
//   (тикет 36). Сумма сделки не пересчитывается (ADR 0003): она приходит из Pipedrive (deals.ts).
// - Состав строк сделки приводится к Pipedrive: новые добавляются, изменённые обновляются (только
//   если `update_time` строки Pipedrive не старше записанной), удалённые в Pipedrive удаляются
//   вместе со ссылкой. Строки без ссылки `deal_product` — ручные и бронь и пакеты тикета 27
//   (ссылка `deal_product_field`) — не трогаются.
// - Товара нет в каталоге проекта или он в архиве (архивный товар база в строку не ставит,
//   триггер deal_product_active) — PENDING_LINK строк товаров сделки в её проекте (блокирующая:
//   строка не записана, прежняя остаётся). Живой копии сделки нет нигде — PENDING_LINK аккаунта.
//   Проблема ключена id сделки Pipedrive: её исправляют в сделке; закрывается, когда все строки
//   сделки записаны, сделка удалена или в проекте больше нет её копии.
// - Чего строка CRM не хранит — вариация, отключённая строка, отрицательная цена, количество, скидка
//   и налог вне границ или с лишними знаками, — в `pipedrive_unmapped` сделки, раздел DEAL_PRODUCTS_KEY; число
//   таких строк по видам называет итог загрузки (LINE_LEFTOVERS, load-check.ts). Скидка, налог и
//   примечание, которые туда положила прежняя загрузка, та же версия строки переносит в неё саму.
//   Прежнее «скидка, налог и комментарий — в служебной таблице, количество — вверх» — отменено
//   2026-12-24, 13.0.5, тикет crm-pipedrive-sync/36.
// - Строку, которую правили в CRM, её время делает новее версии Pipedrive: синхронизация её не трогает.
//   Сделка переехала в другой проект — строка там пишется такой, какой её оставили в CRM, со временем
//   правки (crmVersion; тикет 41). Вернулась — своя строка с той же правкой остаётся как была.
// - Строку, которую удалили в CRM (change_log), синхронизация не возвращает ни в этом проекте, ни в том,
//   куда переехала сделка; вернёт её только более новая версия строки из Pipedrive (тикет 41).
// - Запись — `withSyncProject`, мимо HTTP и сервиса строк (deals/lines.ts): без событий CRM, без
//   журнала, без блокировки зеркала.
// - Строки из полей брони и пакетов (тикет 27, purchases.ts — FieldLines) пишутся здесь же, в
//   транзакции копии сделки после строк Pipedrive: та же копия, та же блокировка сделки, та же
//   проблема PENDING_LINK строк сделки и то же досвязывание и сверка.

/** Сделок в одном запросе `/api/v2/deals/products` (исследование, раздел 2). */
export const DEAL_PRODUCTS_BATCH = 100

export const DEAL_PRODUCTS_PATH = '/api/v2/deals/products'

/** Сущность проблем; тип ссылки строки. */
const ENTITY = DEAL_PRODUCT_ENTITY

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
  /** Больше нуля, до LINE_QUANTITY_DECIMALS знаков; иное — ближайшее, исходное — в `unmapped`. */
  quantity: number
  /** Цена за единицу в валюте сделки, до скидки. */
  unitPrice: number
  /** Процент или сумма в валюте сделки (AMOUNT_DISCOUNT_RULE); 0 — без скидки. */
  discount: number
  discountType: DiscountType
  /** Ставка налога, процент. */
  tax: number
  taxMethod: TaxMethod
  comment: string | null
  createdAt: Date | null
  /** Версия строки; null — Pipedrive не прислал время, сравнивать не с чем. */
  updatedAt: Date | null
  /** То, чему нет места в строке CRM: в `pipedrive_unmapped` сделки. */
  unmapped: Record<string, unknown>
}

/** Число от нуля до `max` с `digits` знаками; за границами — null. */
function within(value: number, max: number, digits: number): number | null {
  const rounded = roundDecimal(value, digits)
  return rounded >= 0 && rounded <= max ? rounded : null
}

/** Строка товара сделки Pipedrive v2 в вид CRM. */
export function toDealProduct(raw: unknown): PdDealProduct {
  const pd = parse(itemSchema, ENTITY, raw)
  const unmapped: Record<string, unknown> = {}

  const rawQuantity = pd.quantity ?? 1
  let quantity = Math.min(roundDecimal(rawQuantity, LINE_QUANTITY_DECIMALS), MAX_LINE_QUANTITY)
  if (quantity <= 0) quantity = 1
  if (quantity !== rawQuantity) unmapped.quantity = pd.quantity

  let unitPrice = within(pd.item_price ?? 0, MAX_AMOUNT, 2)
  if (unitPrice === null) {
    unmapped.item_price = pd.item_price
    unitPrice = 0
  }

  const discountType = DISCOUNT_TYPES.find((type) => type === (pd.discount_type ?? 'percentage'))
  const discount =
    discountType === 'amount'
      ? within(pd.discount ?? 0, MAX_AMOUNT, 2)
      : within(pd.discount ?? 0, 100, LINE_PERCENT_DECIMALS)
  let terms: { discount: number; discountType: DiscountType } = {
    discount: 0,
    discountType: 'percentage',
  }
  if (pd.discount) {
    const own = discountType && discount !== null ? { discount, discountType } : null
    // Скидка больше самой строки (в том числе у цены, которую CRM не хранит) суммы не имеет.
    const fits = own && discountFits({ quantity, unitPrice, ...own })
    if (fits) terms = own
    if (!fits || own.discount !== pd.discount) {
      unmapped.discount = pd.discount
      unmapped.discount_type = pd.discount_type ?? null
    }
  }

  const taxMethod = TAX_METHODS.find((method) => method === (pd.tax_method ?? 'none'))
  const tax = within(pd.tax ?? 0, 100, LINE_PERCENT_DECIMALS)
  const taxed = pd.tax && taxMethod && tax !== null ? { tax, taxMethod } : null
  if (pd.tax && taxed?.tax !== pd.tax) {
    unmapped.tax = pd.tax
    unmapped.tax_method = pd.tax_method ?? null
  }

  const text = pd.comments?.trim() ?? ''
  // Половинку символа база заменила бы другим знаком, и строка переписывалась бы каждый проход.
  const comment = cutText(text, MAX_LINE_COMMENT_LENGTH).trimEnd()
  if (text.length > MAX_LINE_COMMENT_LENGTH) unmapped.comments = pd.comments
  if (pd.product_variation_id !== null) unmapped.product_variation_id = pd.product_variation_id
  if (pd.is_enabled === false) unmapped.is_enabled = false

  const updatedAt = pdTime(pd.update_time) ?? pdTime(pd.add_time)
  return {
    pipedriveId: pd.id,
    dealPipedriveId: pd.deal_id,
    productPipedriveId: pd.product_id,
    quantity,
    unitPrice,
    ...terms,
    ...(taxed ?? { tax: 0, taxMethod: 'none' as const }),
    comment: comment || null,
    createdAt: pdTime(pd.add_time) ?? updatedAt,
    updatedAt,
    unmapped,
  }
}

/**
 * Чего строка товара CRM не хранит: ключ `unmapped` (toDealProduct) → слова итога загрузки.
 * Отрицательная цена — отдельно от прочей цены вне границ (lineLeftovers).
 */
const LINE_LEFTOVERS: Readonly<Record<string, string>> = {
  product_variation_id: 'вариация товара',
  is_enabled: 'отключённая строка',
  quantity: 'количество округлено или вне границ CRM',
  item_price: 'цена вне границ CRM',
  discount: 'скидка округлена или вне границ CRM',
  tax: 'налог округлён или вне границ CRM',
  comments: 'примечание длиннее предела',
}

/** Что из строки `item` осталось в служебной таблице, словами итога. */
export function lineLeftovers({ unmapped }: PdDealProduct): string[] {
  return Object.entries(LINE_LEFTOVERS).flatMap(([key, words]) => {
    if (!(key in unmapped)) return []
    return key === 'item_price' && Number(unmapped[key]) < 0 ? ['отрицательная цена'] : [words]
  })
}

/**
 * Разница «CRM − Pipedrive» в копейках между суммой строки `line` по правилу скидки `rule` и полем
 * `sum`; в пределах копейки — округление, null. Одна на загрузку и пробный прогон (probe.ts).
 */
export function sumDiff(line: LineAmounts, sum: number, rule: AmountDiscountRule): number | null {
  const cents = Math.round(lineTotal(line, rule) * 100) - Math.round(roundDecimal(sum, 2) * 100)
  return Math.abs(cents) <= 1 ? null : cents
}

/** Сумма строки CRM против поля `sum` Pipedrive. */
export interface LineSumCheck {
  /** sumDiff. */
  cents: number | null
  /** Не сошлась, а с этим сошлась бы: скидка суммой по другому правилу; налог не в `sum`. */
  hint: 'discount' | 'tax' | null
}

/**
 * Сверяет сумму строки `raw`, какой её посчитает CRM (lineTotal), с полем `sum` Pipedrive; его нет —
 * null. Формулы `sum` в документации Pipedrive нет, поэтому несошедшуюся строку сверка примеряет к
 * другому правилу скидки суммой и к сумме без налога. `rule` передают только тесты.
 */
export function checkLineSum(
  raw: unknown,
  rule: AmountDiscountRule = AMOUNT_DISCOUNT_RULE,
): LineSumCheck | null {
  const sum = (raw as { sum?: unknown } | null)?.sum
  if (typeof sum !== 'number') return null
  const line = toDealProduct(raw)
  const cents = sumDiff(line, sum, rule)
  if (cents === null) return { cents, hint: null }
  const other = rule === 'line' ? 'unit' : 'line'
  if (line.discountType === 'amount' && sumDiff(line, sum, other) === null) {
    return { cents, hint: 'discount' }
  }
  const untaxed = sumDiff({ ...line, taxMethod: 'none' }, sum, rule) === null
  return { cents, hint: untaxed ? 'tax' : null }
}

/**
 * Страницы строк товаров сделок Pipedrive, пачками по DEAL_PRODUCTS_BATCH сделок. Спрашиваются
 * только живые сделки с `products_count > 0` или без `products_count` (список сделок прочитан без
 * `include_fields`, DEAL_INCLUDE_FIELDS): у сделки с 0 товаров состав и так известен.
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
  /** id Pipedrive сделки, чью копию убрал в корзину человек. */
  trashed: Set<number>
  /** id Pipedrive сделки, у копии которой есть строки со ссылкой `deal_product` или FIELD_LINE. */
  lined: Set<number>
  /** id Pipedrive сделки с открытой проблемой строк товаров (PENDING_LINK, PRODUCT_ARCHIVED). */
  issues: Set<number>
  /** Строки товаров этих сделок в CRM — и у копий в корзине. */
  crm: CrmLines
}

/** Запрос id строк товаров сделок `dealIds` (id CRM) проекта транзакции. */
export const linesOfDeals = (dealIds: readonly string[]) =>
  sql<{ id: string }>`
    select own.id from deal_product own where own.deal_id = any(cast(${dealIds} as uuid[]))
  `

/**
 * Условие «ссылка `link` ведёт на строку из `lines`» готовыми значениями id — в дополнение к соединению
 * ссылки со строкой. Соединение приводит uuid к text, под row-level security оно не уходит в индекс, и без
 * этого условия на каждую сделку читались бы ссылки всех строк проекта (тикет 44).
 */
export const linkOfLine = (link: string, lines: RawBuilder<{ id: string }>) =>
  sql<boolean>`${sql.ref(`${link}.entity_id`)} = any(array(select line.id::text from (${lines}) line))`

/** Строка CRM, на которую ведёт ссылка строки Pipedrive. */
interface CrmLine extends LineRow {
  /** Номер Pipedrive её товара; null — товар завели в CRM. */
  productPipedriveId: string | null
}

/** Что стало в одном проекте со строками Pipedrive; ключ — номер строки. */
interface CrmLines {
  rows: Map<string, CrmLine>
  /** Строки, которые удалили в CRM: когда. */
  removed: Map<string, Date>
}

/** Строки `items` сделок `dealIds` (id Pipedrive) в проекте транзакции. */
async function crmLines(
  trx: Transaction<Database>,
  dealIds: readonly number[],
  items: readonly number[],
): Promise<CrmLines> {
  const lines: CrmLines = { rows: new Map(), removed: new Map() }
  if (items.length === 0) return lines
  const links = await trx
    .selectFrom('external_link')
    .select(['external_id', 'entity_id'])
    .where('entity_type', '=', ENTITY)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', 'in', items.map(String))
    .execute()
  if (links.length === 0) return lines
  const rows = await trx
    .selectFrom('deal_product as dp')
    .select([
      'dp.id',
      ...LINE_COLUMNS,
      sql<string | null>`(
        select min(p.external_id) from external_link p
        where p.entity_type = 'product' and p.source = ${PIPEDRIVE_SOURCE}
          and p.entity_id = dp.product_id::text and p.external_id ~ '^[0-9]{1,15}$'
      )`.as('productPipedriveId'),
    ])
    .where(
      'dp.id',
      'in',
      links.map((l) => l.entity_id),
    )
    .execute()
  const byId = new Map(rows.map((row) => [row.id, row]))
  /** Ссылка есть, строки нет: удалили в CRM или стёрла очистка корзины. */
  const gone = new Map<string, string>()
  for (const link of links) {
    const row = byId.get(link.entity_id)
    if (row) lines.rows.set(link.external_id, row)
    else gone.set(link.entity_id, link.external_id)
  }
  if (gone.size === 0) return lines
  // Историю сделки пишет только правка в CRM (deals/lines.ts): список строк до и после.
  // shortcut: удаление помнит история копии сделки; переехала сделка — её прежнюю копию вместе с
  // историей через 30 дней стирает очистка корзины, и строка появится снова. When это заметят —
  // хранить удаление у новой копии.
  const { rows: removed } = await sql<{ line: string; at: Date }>`
    select b.value ->> 'id' as line, max(c.occurred_at) as at
    from change_log c
      cross join jsonb_array_elements(
        case jsonb_typeof(c.before) when 'array' then c.before else '[]'::jsonb end
      ) b
    where c.entity_type = 'deal' and c.field = 'products'
      and c.entity_id in (
        select d.entity_id::uuid from external_link d
        where d.entity_type = 'deal' and d.source = ${PIPEDRIVE_SOURCE}
          and d.external_id = any(cast(${dealIds.map(String)} as text[]))
      )
      and b.value ->> 'id' = any(cast(${[...gone.keys()]} as text[]))
      and not coalesce(
        c.after @> jsonb_build_array(jsonb_build_object('id', b.value -> 'id')), false
      )
    group by 1
  `.execute(trx)
  for (const { line, at } of removed) {
    const pipedriveId = gone.get(line)
    if (pipedriveId !== undefined) lines.removed.set(pipedriveId, new Date(at))
  }
  return lines
}

/**
 * Строка Pipedrive `item` с учётом того, что с ней сделали в CRM у любой копии сделки (`copies`: проект →
 * его строки): правка новее версии — строка с её значениями и временем; удаление новее версии и правок —
 * null. Правку самой копии проекта `projectId` бережёт writeLines.
 */
function crmVersion(
  item: PdDealProduct,
  copies: Iterable<readonly [string, CrmLines]>,
  projectId: string | null,
): PdDealProduct | null {
  const key = String(item.pipedriveId)
  let edited: { projectId: string; line: CrmLine; at: Date } | null = null
  let removedAt: Date | null = null
  for (const [copyProject, { rows, removed }] of copies) {
    const line = rows.get(key)
    const at = line && new Date(line.updatedAt)
    const than = edited?.at ?? item.updatedAt
    // Одна правка у двух копий: сделка вернулась, и своя строка целее той, что ездила за сделкой.
    const own = copyProject === projectId && edited !== null
    if (line && at && than !== null && (isNewer(at, than) || (own && sameTime(at, than)))) {
      edited = { projectId: copyProject, line, at }
    }
    const gone = removed.get(key)
    if (gone && (removedAt === null || isNewer(gone, removedAt))) removedAt = gone
  }
  const version = edited?.at ?? item.updatedAt
  if (removedAt !== null && (version === null || !isNewer(version, removedAt))) return null
  if (edited === null || edited.projectId === projectId) return item
  const { line, at } = edited
  return {
    ...item,
    productPipedriveId: Number(line.productPipedriveId ?? item.productPipedriveId),
    quantity: Number(line.quantity),
    unitPrice: Number(line.unitPrice),
    discount: Number(line.discount),
    discountType: line.discountType,
    tax: Number(line.tax),
    taxMethod: line.taxMethod,
    comment: line.comment,
    updatedAt: at,
  }
}

/** Строки `raw` нет в CRM, потому что её там удалили (load-check.ts). */
export async function lineRemovedInCrm(db: Kysely<Database>, raw: unknown): Promise<boolean> {
  if (!itemSchema.safeParse(raw).success) return false
  const item = toDealProduct(raw)
  const copies: [string, CrmLines][] = []
  for (const projectId of await projectIds(db)) {
    const lines = await withProject(db, projectId, (trx) =>
      crmLines(trx, [item.dealPipedriveId], [item.pipedriveId]),
    )
    copies.push([projectId, lines])
  }
  return crmVersion(item, copies, null) === null
}

/** Сделки пачки `ids` в проекте транзакции (RLS); `items` — id Pipedrive их строк товаров. */
async function projectView(
  trx: Transaction<Database>,
  ids: number[],
  items: readonly number[],
): Promise<ProjectView> {
  const keys = ids.map(String)
  const links = await trx
    .selectFrom('external_link')
    .select(['external_id', 'entity_id'])
    .where('entity_type', '=', 'deal')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', 'in', keys)
    .execute()
  const live = new Set<number>()
  const trashed = new Set<number>()
  const lined = new Set<number>()
  if (links.length > 0) {
    const copies = await trx
      .selectFrom('deal')
      .select(['id', 'deleted_at', 'deleted_by', 'deleted_by_api_key_id'])
      .where(
        'id',
        'in',
        links.map((l) => l.entity_id),
      )
      .execute()
    const liveSet = new Set(copies.filter((r) => r.deleted_at === null).map((r) => r.id))
    const trashedSet = new Set(copies.filter(trashedBySomeone).map((r) => r.id))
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
                    .where(sql<boolean>`external_link.entity_id = deal_product.id::text`)
                    .where(linkOfLine('external_link', linesOfDeals([...liveSet]))),
                ),
              )
              .execute()
          ).map((r) => r.deal_id),
    )
    for (const link of links) {
      if (trashedSet.has(link.entity_id)) trashed.add(Number(link.external_id))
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
  return {
    live,
    trashed,
    lined,
    issues: new Set(open.map((r) => Number(r.pipedrive_id))),
    crm: await crmLines(trx, ids, items),
  }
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
    const lineIds = ids.flatMap((id) => (items.get(id) ?? []).map((item) => item.pipedriveId))
    const views = new Map<string, ProjectView>()
    for (const projectId of projects) {
      const view = await withProject(db, projectId, (trx) => projectView(trx, ids, lineIds))
      views.set(projectId, view)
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
  const crm = [...views].map(([projectId, view]) => [projectId, view.crm] as const)
  let copies = 0
  let inTrash = false
  for (const [projectId, view] of views) {
    if (view.trashed.has(pdId)) inTrash = true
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
    const lines = expected.flatMap((item) => crmVersion(item, crm, projectId) ?? [])
    const write = await withRejectedIssue(db, rejectedKey, () =>
      withSyncProject(db, projectId, (trx) =>
        writeLines(trx, projectId, pdId, lines, issues, fieldLines),
      ),
    )
    writes.push({ ...write, unchanged: write.unchanged + expected.length - lines.length })
  }
  // Копию убрал в корзину человек — её строк никто не ждёт; синхронизация — потеря, её видно.
  if (copies === 0 && !inTrash && !deal.deleted && !skipped && wanted > 0) {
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

/** Значения строки CRM (LINE_COLUMNS). */
interface LineRow {
  quantity: string
  unitPrice: string
  discount: string
  discountType: DiscountType
  tax: string
  taxMethod: TaxMethod
  comment: string | null
  updatedAt: Date | string
}

const LINE_COLUMNS = [
  'dp.quantity as quantity',
  'dp.unit_price as unitPrice',
  'dp.discount as discount',
  'dp.discount_type as discountType',
  'dp.tax as tax',
  'dp.tax_method as taxMethod',
  'dp.comment as comment',
  'dp.updated_at as updatedAt',
] as const

/** Строка CRM со ссылкой `deal_product` в проекте транзакции. */
interface LinkedLine extends LineRow {
  pipedriveId: string
  id: string
  dealId: string
  productId: string
}

/** Столбцы строки CRM из строки Pipedrive. */
const lineValues = (item: PdDealProduct) => ({
  quantity: item.quantity,
  unit_price: item.unitPrice,
  discount: item.discount,
  discount_type: item.discountType,
  tax: item.tax,
  tax_method: item.taxMethod,
  comment: item.comment,
})

/** Записано ли в строке CRM то же, что в строке Pipedrive. */
const sameValues = (line: LinkedLine, item: PdDealProduct) =>
  Number(line.quantity) === item.quantity &&
  Number(line.unitPrice) === item.unitPrice &&
  Number(line.discount) === item.discount &&
  line.discountType === item.discountType &&
  Number(line.tax) === item.tax &&
  line.taxMethod === item.taxMethod &&
  line.comment === item.comment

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
      ...lineValues(item),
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
  // Строки самой сделки и строки, на которые ведут ссылки `wanted` (их мог перенести Pipedrive).
  const near = sql<{ id: string }>`
    ${linesOfDeals([deal.id])}
    union
    select w.entity_id::uuid from external_link w
    where w.entity_type = ${ENTITY} and w.source = ${PIPEDRIVE_SOURCE}
      and w.external_id = any(cast(${wanted} as text[]))
  `
  const current: LinkedLine[] = await trx
    .selectFrom('external_link as l')
    .innerJoin('deal_product as dp', (join) => join.on(sql<boolean>`dp.id::text = l.entity_id`))
    .select([
      'l.external_id as pipedriveId',
      'dp.id as id',
      'dp.deal_id as dealId',
      'dp.product_id as productId',
      ...LINE_COLUMNS,
    ])
    .where('l.entity_type', '=', ENTITY)
    .where('l.source', '=', PIPEDRIVE_SOURCE)
    .where(linkOfLine('l', near))
    .where(sql<boolean>`dp.id = any(array(${near}))`)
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
      // Та же строка: значения сравниваются все; те же в более новой версии — только её время,
      // иначе опоздавшая версия между записанной и этой прошла бы проверку `older`.
      const same = sameValues(line, item)
      const newer = item.updatedAt !== null && isNewer(item.updatedAt, new Date(line.updatedAt))
      if (same && !newer) {
        result.unchanged += 1
        continue
      }
      await trx
        .updateTable('deal_product')
        .set({
          ...lineValues(item),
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
