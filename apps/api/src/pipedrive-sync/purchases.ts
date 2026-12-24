import type { Database } from '@alpi/db'
import { calendarDayProblem } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { z } from 'zod'
import {
  FIELD_LINE,
  type FieldLines,
  type LineCounts,
  linesOfDeals,
  linkOfLine,
} from './deal-products.ts'
import { BOOKING_DATE_FIELD, isPurchaseField, type PdField, pdDay } from './fields.ts'
import { PIPEDRIVE_SOURCE, relink } from './links.ts'
import { parse, pdTimes, pipedriveIdSchema, sameTime, timeSchema } from './pd-schema.ts'

// Бронь и пакеты из полей Pipedrive — строками товаров сделки (тикет crm-pipedrive-sync/27;
// ответ владельца B 2026-12-04; spec.md, решение 6 и «Решения при внесении ответов»; ADR 0003).
//
// - Поля брони и пакетов (PURCHASE_FIELDS, fields.ts) в проекте не заводятся (тикет 08). Их
//   значения берутся из той же записи сделки Pipedrive, что пишет deals.ts (`custom_fields`;
//   копия значений — в `pipedrive_unmapped` сделки), по описаниям полей сделки.
// - «Пакет» (один вариант) и «Пакет послуг» (несколько) — строка на каждый вариант: товар
//   каталога проекта с тем же названием (без учёта регистра и пробелов по краям); нет — заводится
//   без цены, со ссылкой `product` = `field_option:<ключ>:<id варианта>`. «Дата брони» или
//   «Після броні» = «Так» — одна строка товара «Бронь» (ссылка `product` = `booking`).
// - Строка: количество 1, цена — цена товара в валюте сделки (нет — 0). `created_at` строки
//   «Бронь» — полночь «Дати брони» в часовом поясе проекта, без даты — `update_time` сделки.
//   Год «Дати брони» вне границ (описка: 0026, 20265) — бронь есть, даты нет: новая строка — с
//   `update_time`, прежняя остаётся как была; проблему с исходным значением поднимает fields.ts;
//   `created_at` роль приложения вставляет сама (0059: его нет в белом списке
//   pipedrive_apply_source_times). Сумма сделки не меняется (ADR 0003).
// - Ссылка строки — FIELD_LINE, `<id сделки>:<ключ поля>:<id варианта или booking>`: повтор
//   находит строку, вариант убрали — строка и её ссылка удаляются. Строки без этой ссылки (ручные,
//   строки Pipedrive тикета 12) не трогаются; строка Pipedrive того же товара — строка из поля не
//   создаётся (а прежняя удаляется).
// - Пишет deal-products.ts (FieldLines) в транзакции копии сделки после строк Pipedrive: проект
//   копии, слитые сделки, корзина, проблема PENDING_LINK строк сделки, досвязывание загрузки и
//   сверка (товары всех сделок) — общие со строками Pipedrive. Строка ждёт (PENDING_LINK), когда
//   варианта нет в описании поля — названия товара не узнать; прежняя строка остаётся.
// - Пишется только версия сделки, записанная в CRM (`update_time` = `deal.updated_at` копии):
//   опоздавший старый ответ и версия, которую deals.ts не записал (проблема сделки), строк не
//   меняют — догонит следующий проход той же версии.

/** Название товара брони. */
export const BOOKING_PRODUCT = 'Бронь'
/** Ссылка `product` товара брони, который завела синхронизация; хвост ссылки строки брони. */
export const BOOKING = 'booking'

const PACKAGE_FIELDS: readonly string[] = ['Пакет', 'Пакет послуг']
const AFTER_BOOKING_FIELD = 'Після броні'
/** Вариант «Після броні», который значит «бронь есть». */
const YES = 'так'

/** Длина названия товара (0011_products). */
const PRODUCT_NAME_MAX = 200

// Сделка v2: только то, что нужно строкам из полей.
const dealSchema = z.object({
  id: pipedriveIdSchema,
  add_time: timeSchema,
  update_time: timeSchema,
  custom_fields: z.record(z.string(), z.unknown()).nullish(),
})

/** Строка товара из поля сделки. */
export interface PurchaseLine {
  /** Ссылка строки (FIELD_LINE): `<id сделки>:<ключ поля>:<id варианта или booking>`. */
  key: string
  /** Название товара; null — варианта нет в описании поля, строка ждёт. */
  name: string | null
  /** Ссылка `product` товара, если его заводит синхронизация. */
  productLink: string
  /** День брони «ГГГГ-ММ-ДД»: время строки — его полночь в поясе проекта. */
  bookedOn: string | null
}

/** Строки товаров из полей одной версии сделки Pipedrive. */
export interface DealPurchases {
  pipedriveId: number
  /** `update_time` сделки: строки пишутся только к копии этой версии. */
  version: Date
  lines: PurchaseLine[]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Название без пробелов по краям, не длиннее предела товара; пустое — null. */
function productName(label: string): string | null {
  const name = label.trim().slice(0, PRODUCT_NAME_MAX).trimEnd()
  return name === '' ? null : name
}

/** Ключ сравнения названий: без регистра и пробелов по краям. */
const nameKey = (name: string) => name.trim().toLowerCase()

/** id вариантов из значения поля: число, десятичная строка, список, «1,2», `{ id }`/`{ value }`. */
function optionIds(value: unknown): number[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap(optionIds))]
  if (isObject(value)) return optionIds(value.id ?? value.value)
  if (typeof value === 'string') {
    return value.includes(',') ? optionIds(value.split(',')) : optionIds(value.trim() || null)
  }
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? [value] : []
  return []
}

/** Строка значения (`{ value }` v2 — его значение). */
const textOf = (value: unknown): unknown => (isObject(value) ? textOf(value.value) : value)

/** Значение «Після броні» — «Так» (вариант с этим названием, текст или да/нет). */
function isYes(value: unknown, field: PdField): boolean {
  const text = textOf(value)
  if (text === true) return true
  if (typeof text === 'string' && nameKey(text) === YES) return true
  return optionIds(value).some((id) => {
    const label = field.options.find((o) => o.id === id)?.label
    return label !== undefined && nameKey(label) === YES
  })
}

/**
 * Строки товаров из полей брони и пакетов записи сделки Pipedrive v2 по описаниям полей сделки
 * `fields` (ключ → поле). Запись не той формы или без времени — ошибка без данных записи.
 */
export function toPurchases(raw: unknown, fields: ReadonlyMap<string, PdField>): DealPurchases {
  const pd = parse(dealSchema, 'deal', raw)
  const { updatedAt } = pdTimes('deal', pd.id, pd.add_time, pd.update_time)
  const lines: PurchaseLine[] = []
  let bookedOn: string | null = null
  let bookingKey: string | null = null
  let yesKey: string | null = null
  for (const [key, value] of Object.entries(pd.custom_fields ?? {})) {
    const field = fields.get(key)
    if (!field || !isPurchaseField('deal', field.name)) continue
    const name = field.name.trim()
    if (PACKAGE_FIELDS.includes(name)) {
      for (const id of optionIds(value)) {
        const label = field.options.find((o) => o.id === id)?.label
        lines.push({
          key: `${pd.id}:${key}:${id}`,
          name: label === undefined ? null : productName(label),
          productLink: `field_option:${key}:${id}`,
          bookedOn: null,
        })
      }
    } else if (name === BOOKING_DATE_FIELD) {
      const day = pdDay(value)
      const problem = calendarDayProblem(day)
      if (problem === null) bookedOn = day
      if (problem !== 'format') bookingKey = key
    } else if (name === AFTER_BOOKING_FIELD && isYes(value, field)) {
      yesKey = key
    }
  }
  // Ссылка строки брони — по полю, которое её дало: дата появилась или ушла — строка заводится
  // заново со своим временем (`created_at` роль приложения не меняет).
  const booking = bookingKey ?? yesKey
  if (booking !== null) {
    lines.push({
      key: `${pd.id}:${booking}:${BOOKING}`,
      name: BOOKING_PRODUCT,
      productLink: BOOKING,
      bookedOn,
    })
  }
  return { pipedriveId: pd.id, version: updatedAt, lines }
}

/** Строки из полей сделок `rawDeals` для записи товаров сделок (writeDealProducts). */
export function purchaseLines(
  rawDeals: Iterable<unknown>,
  fields: ReadonlyMap<string, PdField>,
): FieldLines {
  const deals = new Map<number, DealPurchases>()
  for (const raw of rawDeals) {
    const purchases = toPurchases(raw, fields)
    deals.set(purchases.pipedriveId, purchases)
  }
  return {
    count: (dealPipedriveId) => deals.get(dealPipedriveId)?.lines.length ?? 0,
    write: async (trx, projectId, dealId, dealPipedriveId) => {
      const purchases = deals.get(dealPipedriveId)
      return purchases ? writePurchases(trx, projectId, dealId, purchases) : zero()
    },
  }
}

const zero = (): LineCounts => ({ created: 0, updated: 0, deleted: 0, unchanged: 0, pending: 0 })

interface CatalogProduct {
  id: string
  name: string
  price_eur: string | null
  price_uah: string | null
  price_usd: string | null
}

/** Цена товара в валюте сделки; нет — 0. */
function priceIn(product: CatalogProduct, currency: string): number {
  const price =
    currency === 'EUR'
      ? product.price_eur
      : currency === 'UAH'
        ? product.price_uah
        : currency === 'USD'
          ? product.price_usd
          : null
  return price === null ? 0 : Number(price)
}

/**
 * Строки из полей копии сделки `dealId` (заблокирована writeLines) в проекте транзакции
 * приводятся к `purchases`.
 */
async function writePurchases(
  trx: Transaction<Database>,
  projectId: string,
  dealId: string,
  purchases: DealPurchases,
): Promise<LineCounts> {
  const counts = zero()
  const deal = await trx
    .selectFrom('deal')
    .select(['updated_at', 'currency'])
    .where('id', '=', dealId)
    .executeTakeFirstOrThrow()
  if (!sameTime(purchases.version, deal.updated_at)) {
    counts.unchanged = purchases.lines.length
    return counts
  }

  const current = await trx
    .selectFrom('external_link as l')
    .innerJoin('deal_product as dp', (join) => join.on(sql<boolean>`dp.id::text = l.entity_id`))
    .select([
      'l.external_id as key',
      'dp.id as id',
      'dp.product_id as productId',
      'dp.quantity as quantity',
      'dp.unit_price as unitPrice',
      'dp.created_at as createdAt',
    ])
    .where('l.entity_type', '=', FIELD_LINE)
    .where('l.source', '=', PIPEDRIVE_SOURCE)
    .where('dp.deal_id', '=', dealId)
    .where(linkOfLine('l', linesOfDeals([dealId])))
    .forUpdate()
    .execute()
  const byKey = new Map(current.map((line) => [line.key, line]))

  // Товары строк Pipedrive этой сделки (тикет 12): их строка из поля не дублирует.
  const fromPipedrive = await trx
    .selectFrom('deal_product as dp')
    .innerJoin('product as p', 'p.id', 'dp.product_id')
    .select(['p.id as id', 'p.name as name'])
    .where('dp.deal_id', '=', dealId)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('external_link')
          .select('external_link.id')
          .where('external_link.entity_type', '=', 'deal_product')
          .where('external_link.source', '=', PIPEDRIVE_SOURCE)
          .where(sql<boolean>`external_link.entity_id = dp.id::text`)
          .where(linkOfLine('external_link', linesOfDeals([dealId]))),
      ),
    )
    .execute()
  const pdProducts = new Set(fromPipedrive.map((r) => r.id))
  const pdNames = new Set(fromPipedrive.map((r) => nameKey(r.name)))

  const named = purchases.lines.some((line) => line.name !== null)
  const catalog = new Map<string, CatalogProduct>()
  if (named) {
    const rows = await trx
      .selectFrom('product')
      .select(['id', 'name', 'price_eur', 'price_uah', 'price_usd'])
      .where('archived_at', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .execute()
    for (const row of rows) if (!catalog.has(nameKey(row.name))) catalog.set(nameKey(row.name), row)
  }

  const keep = new Set<string>()
  const taken = new Set<string>()
  for (const line of purchases.lines) {
    const existing = byKey.get(line.key)
    if (line.name === null) {
      // Варианта нет в описании поля: прежняя строка остаётся до записи этой.
      if (existing) keep.add(line.key)
      counts.pending += 1
      continue
    }
    if (pdNames.has(nameKey(line.name))) continue
    let product = catalog.get(nameKey(line.name))
    if (!product) {
      product = await createProduct(trx, projectId, line.name, line.productLink)
      catalog.set(nameKey(line.name), product)
    }
    // Товар уже в строке Pipedrive или в другой строке из полей этой сделки — без дубля.
    if (pdProducts.has(product.id) || taken.has(product.id)) continue
    taken.add(product.id)
    keep.add(line.key)

    const price = priceIn(product, deal.currency)
    const bookedAt = line.bookedOn === null ? null : await midnight(trx, projectId, line.bookedOn)
    const sameLine =
      existing !== undefined &&
      existing.productId === product.id &&
      (bookedAt === null || sameTime(bookedAt, existing.createdAt))
    if (existing && sameLine) {
      if (Number(existing.quantity) === 1 && Number(existing.unitPrice) === price) {
        counts.unchanged += 1
        continue
      }
      await trx
        .updateTable('deal_product')
        .set({ quantity: 1, unit_price: price, updated_at: purchases.version })
        .where('id', '=', existing.id)
        .execute()
      counts.updated += 1
      continue
    }
    // Товар и время строки роль приложения не меняет: строка заменяется под той же ссылкой.
    if (existing) await trx.deleteFrom('deal_product').where('id', '=', existing.id).execute()
    const row = await trx
      .insertInto('deal_product')
      .values({
        project_id: projectId,
        deal_id: dealId,
        product_id: product.id,
        quantity: 1,
        unit_price: price,
        created_at: bookedAt ?? purchases.version,
        updated_at: purchases.version,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    // Ссылка ведёт на удалённую строку (заменена, стёрта очисткой корзины) — переводится.
    await relink(trx, FIELD_LINE, row.id, line.key)
    if (existing) counts.updated += 1
    else counts.created += 1
  }

  for (const line of current) {
    if (keep.has(line.key)) continue
    await trx.deleteFrom('deal_product').where('id', '=', line.id).execute()
    await trx
      .deleteFrom('external_link')
      .where('entity_type', '=', FIELD_LINE)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where('external_id', '=', line.key)
      .execute()
    counts.deleted += 1
  }
  return counts
}

/** Новый товар каталога проекта без цены со ссылкой `product` = `link`. */
async function createProduct(
  trx: Transaction<Database>,
  projectId: string,
  name: string,
  link: string,
): Promise<CatalogProduct> {
  const row = await trx
    .insertInto('product')
    .values({ project_id: projectId, name })
    .returning(['id', 'name', 'price_eur', 'price_uah', 'price_usd'])
    .executeTakeFirstOrThrow()
  await relink(trx, 'product', row.id, link)
  return row
}

/** Полночь дня `day` («ГГГГ-ММ-ДД») в часовом поясе проекта. */
async function midnight(trx: Transaction<Database>, projectId: string, day: string): Promise<Date> {
  const { rows } = await sql<{ at: Date }>`
    select (cast(${day} as date)::timestamp at time zone p.timezone) as at
    from project p where p.id = ${projectId}
  `.execute(trx)
  const at = rows[0]?.at
  if (!at) throw new Error('проект транзакции не найден')
  return new Date(at)
}
