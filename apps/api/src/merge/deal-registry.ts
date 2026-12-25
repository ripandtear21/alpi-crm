import { randomUUID } from 'node:crypto'
import type { Database } from '@alpi/db'
import {
  type CurrencyCode,
  discountFits,
  MAX_LABELS_PER_DEAL,
  rescaledDiscount,
} from '@alpi/shared'
import { type Selectable, sql } from 'kysely'
import type { ChangeAuthor } from '../change-log/record.ts'
import { dealLabelIds } from '../deals/store.ts'
import {
  attachedRow,
  canonical,
  customFieldItems,
  dropTrashedOrganization,
  type MergeActor,
  type MergeRegistry,
  type MergeRegistryRow,
  type MovedItem,
  moved,
  skipped,
  type UndoSkip,
  type UndoSkipReason,
} from './registry.ts'
import { DEAL_TASKS } from './tasks.ts'

// Что переходит при слиянии сделок (тикет crm-intake/02; пункт 30; ADR 0005). Вторая сделка
// («слитая») скрывается, всё перечисленное ниже — у оставшейся:
//
// 1. Этап, статус, воронка, ответственный, название и заполненные поля — оставшейся. Пустые поля
//    (организация, ожидаемая дата закрытия, основной контакт — тикет crm-deals/20, — пользовательские
//    поля) заполняются из слитой; организация и контакт в корзине — нет. Пустая
//    сумма — 0: тогда сумма и валюта берутся из слитой (решено без владельца — подтвердить). У
//    слитой значения остаются.
// 2. Строки товаров. При разной валюте строка получает цену товара в каталоге в валюте
//    оставшейся сделки (после слияния; решено без владельца — подтвердить); у товара нет цены в
//    этой валюте — цена строки остаётся прежней. Скидка суммой меняется в той же доле, что и цена
//    (тикет crm-deals/22, решение исполнителя); процент, налог, количество и примечание — прежние.
//    Сумма сделки строками не пересчитывается (ADR 0003).
// 3. Участники, кроме тех, кто у оставшейся уже основной контакт или участник (они остаются у
//    слитой и вернутся с ней). Основной контакт слитой, если он другой, становится участником
//    оставшейся (решено без владельца — подтвердить); контакт в корзине — нет. У оставшейся
//    основного нет — контакт слитой становится основным, а его прежнее участие в ней снимается и
//    возвращается откатом (тикет crm-deals/20).
// 4. Заметки и файлы.
// 5. Метки (тикет crm-pipedrive-look/42): у оставшейся — объединение меток обеих без повторов, не
//    больше MAX_LABELS_PER_DEAL; не поместившиеся метки слитой (по порядку справочника) не
//    переносятся и записываются в слияние видом `deal_label_over_limit`. У слитой метки остаются:
//    оставшаяся получает свои строки deal_label_link (их строку не меняют, а ставят), откат их
//    снимает.
//
// 6. Задачи (тикет crm-pipedrive-look/88) — merge/tasks.ts, DEAL_TASKS.
//
// История слитой сделки не переносится строками (change_log только добавляется): лента и
// история оставшейся показывают её с пометкой (deals/store.ts, mergedDealIds).
//
// Откат возвращает ровно записанное: перешедшее, которого у оставшейся уже нет (удалено или
// изменено после слияния), и поле, изменённое после слияния, пропускаются и показываются в итоге.
//
// Новая сущность, связанная со сделкой (регистрации — тикет 06, платежи), добавляет
// сюда свою строку — иначе её записи останутся у скрытой сделки (ADR 0005, «Последствия»).

/** Строка сделки, нужная реестру. */
async function dealRow(actor: ChangeAuthor, id: string) {
  return actor.db
    .selectFrom('deal')
    .select([
      'organization_id',
      'amount',
      'currency',
      'primary_contact_id',
      'custom',
      sql<string | null>`to_char(expected_close_date, 'YYYY-MM-DD')`.as('expected_close_date'),
    ])
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
}

type DealRegistryRow = Awaited<ReturnType<typeof dealRow>>

/** Сумма берётся из слитой: у оставшейся 0, у слитой нет. */
const takesAmount = (survivor: DealRegistryRow, merged: DealRegistryRow) =>
  Number(survivor.amount) === 0 && Number(merged.amount) > 0

/** Валюта оставшейся после слияния. */
function currencyAfter(survivor: DealRegistryRow, merged: DealRegistryRow): CurrencyCode {
  return takesAmount(survivor, merged) ? merged.currency : survivor.currency
}

// ---- 1. Поля ---------------------------------------------------------------------------------

/** Поля сделки, которые слияние заполняет: имя в API → столбец. */
const PLAIN_FIELDS = {
  organizationId: 'organization_id',
  expectedCloseDate: 'expected_close_date',
  primaryContactId: 'primary_contact_id',
} as const

type PlainField = keyof typeof PLAIN_FIELDS

const isPlain = (field: string): field is PlainField => Object.hasOwn(PLAIN_FIELDS, field)

/**
 * Основной контакт слитой `merged`, если он не в корзине; иначе null. FOR SHARE: в корзину он не
 * уйдёт, пока слияние не записало его оставшейся.
 */
async function livePrimary(actor: ChangeAuthor, merged: DealRegistryRow): Promise<string | null> {
  if (merged.primary_contact_id === null) return null
  const live = await actor.db
    .selectFrom('contact')
    .select('id')
    .where('id', '=', merged.primary_contact_id)
    .where('deleted_at', 'is', null)
    .forShare()
    .executeTakeFirst()
  return live?.id ?? null
}

/** Сумма из слитой: сумма и валюта, которые поставило слияние, и прежняя валюта оставшейся. */
export interface MovedAmount {
  amount: string
  currency: string
  wasCurrency: string
}

const FIELDS: MergeRegistryRow = {
  kinds: ['field'],
  async plan(actor, pair) {
    const survivor = await dealRow(actor, pair.survivorId)
    const merged = await dealRow(actor, pair.mergedId)
    const items: MovedItem[] = []
    for (const [field, column] of Object.entries(PLAIN_FIELDS)) {
      if (survivor[column] !== null || merged[column] === null) continue
      if (field === 'primaryContactId' && (await livePrimary(actor, merged)) === null) continue
      items.push(moved('field', { field, value: merged[column] }))
    }
    await dropTrashedOrganization(actor, items)
    if (takesAmount(survivor, merged)) {
      items.push(
        moved('field', {
          field: 'amount',
          value: {
            amount: merged.amount,
            currency: merged.currency,
            wasCurrency: survivor.currency,
          } satisfies MovedAmount,
        }),
      )
    }
    items.push(...(await customFieldItems(actor, 'deal', survivor.custom, merged.custom)))
    return items
  },
  async apply(actor, pair, items) {
    if (items.length === 0) return
    const plain: Partial<Record<(typeof PLAIN_FIELDS)[PlainField], string>> = {}
    const custom: Record<string, unknown> = {}
    let amount: MovedAmount | null = null
    for (const item of items) {
      const field = item.field ?? ''
      if (isPlain(field)) plain[PLAIN_FIELDS[field]] = item.value as string
      else if (field === 'amount') amount = item.value as MovedAmount
      else custom[field.slice('custom.'.length)] = item.value
    }
    await actor.db
      .updateTable('deal')
      .set({
        ...plain,
        ...(amount ? { amount: amount.amount, currency: amount.currency } : {}),
        ...(Object.keys(custom).length > 0
          ? { custom: sql<string>`custom || ${JSON.stringify(custom)}::jsonb` }
          : {}),
        updated_at: sql`now()`,
      })
      .where('id', '=', pair.survivorId)
      .execute()
  },
  async restore(actor, pair, items) {
    if (items.length === 0) return []
    const survivor = await dealRow(actor, pair.survivorId)
    const skips: UndoSkip[] = []
    const plain: Partial<Record<(typeof PLAIN_FIELDS)[PlainField], null>> = {}
    const removed: string[] = []
    let amount: { amount: number; currency: string } | null = null
    for (const item of items) {
      const field = item.field ?? ''
      // Изменённое после слияния не трогается: его поставило уже не слияние.
      if (field === 'amount') {
        const value = item.value as MovedAmount
        if (
          Number(survivor.amount) !== Number(value.amount) ||
          survivor.currency !== value.currency
        ) {
          skips.push(skipped(item, 'changed'))
        } else {
          amount = { amount: 0, currency: value.wasCurrency }
        }
        continue
      }
      const current = isPlain(field)
        ? survivor[PLAIN_FIELDS[field]]
        : survivor.custom[field.slice('custom.'.length)]
      if (canonical(current) !== canonical(item.value)) {
        skips.push(skipped(item, 'changed'))
        continue
      }
      if (isPlain(field)) plain[PLAIN_FIELDS[field]] = null
      else removed.push(field.slice('custom.'.length))
    }
    if (Object.keys(plain).length > 0 || removed.length > 0 || amount) {
      await actor.db
        .updateTable('deal')
        .set({
          ...plain,
          ...(amount ?? {}),
          ...(removed.length > 0 ? { custom: sql<string>`custom - ${removed}::text[]` } : {}),
          updated_at: sql`now()`,
        })
        .where('id', '=', pair.survivorId)
        .execute()
    }
    return skips
  },
}

// ---- 2. Строки товаров -----------------------------------------------------------------------

/**
 * Строка товара: цена до слияния и цена в валюте оставшейся (null — не пересчитана). Переходит сама
 * строка, со всеми полями: количество, скидка, налог и примечание остаются при ней.
 */
interface MovedLine {
  unitPrice: string
  convertedPrice: string | null
  /**
   * Скидка суммой, если цена пересчитана: она в прежней валюте, поэтому меняется в той же доле, что
   * и цена (тикет crm-deals/22). `quantity` — количество при слиянии. Нет — скидки суммой не было,
   * как у процента и у прежних слияний.
   */
  discount?: { before: string; after: number; quantity: string }
}

/**
 * Откат вернёт строке цену в прежней валюте. Вернуть её нельзя, если после слияния поменяли цену или
 * скидку суммой (новая — в валюте оставшейся) либо количество, и прежняя скидка в него не помещается.
 */
function lineChangedSince(
  { unitPrice, convertedPrice, discount }: MovedLine,
  line: Pick<
    Selectable<Database['deal_product']>,
    'quantity' | 'unit_price' | 'discount' | 'discount_type'
  >,
): boolean {
  if (convertedPrice === null) return false
  if (Number(line.unit_price) !== Number(convertedPrice)) return true
  const current = line.discount_type === 'amount' ? Number(line.discount) : 0
  if (discount === undefined) return current !== 0
  if (line.discount_type !== 'amount' || current !== discount.after) return true
  return (
    Number(line.quantity) !== Number(discount.quantity) &&
    !discountFits({
      quantity: line.quantity,
      unitPrice,
      discount: discount.before,
      discountType: 'amount',
    })
  )
}

const PRODUCTS: MergeRegistryRow = {
  kinds: ['deal_product'],
  async plan(actor, pair) {
    const survivor = await dealRow(actor, pair.survivorId)
    const merged = await dealRow(actor, pair.mergedId)
    const target = currencyAfter(survivor, merged)
    const lines = await actor.db
      .selectFrom('deal_product as l')
      // Цена каталога в валюте оставшейся; цены в ней нет — null.
      .leftJoin('product_price as p', (join) =>
        join
          .onRef('p.project_id', '=', 'l.project_id')
          .onRef('p.product_id', '=', 'l.product_id')
          .on('p.currency', '=', target),
      )
      .select(['l.id', 'l.quantity', 'l.unit_price', 'l.discount', 'l.discount_type'])
      .select('p.price as catalog_price')
      .where('l.deal_id', '=', pair.mergedId)
      .orderBy('l.id')
      .execute()
    return lines.map((line) => {
      const price = merged.currency === target ? null : line.catalog_price
      return moved('deal_product', {
        itemId: line.id,
        value: {
          unitPrice: line.unit_price,
          convertedPrice: price,
          ...(price !== null && line.discount_type === 'amount' && Number(line.discount) !== 0
            ? {
                discount: {
                  before: line.discount,
                  after: rescaledDiscount(line.discount, line.unit_price, price),
                  quantity: line.quantity,
                },
              }
            : {}),
        } satisfies MovedLine,
      })
    })
  },
  async apply(actor, pair, items) {
    for (const item of items) {
      const { convertedPrice, discount } = item.value as MovedLine
      await actor.db
        .updateTable('deal_product')
        .set({
          deal_id: pair.survivorId,
          ...(convertedPrice === null
            ? {}
            : { unit_price: convertedPrice, updated_at: sql`now()` }),
          ...(discount === undefined ? {} : { discount: discount.after }),
        })
        .where('id', '=', item.itemId ?? '')
        .where('deal_id', '=', pair.mergedId)
        .execute()
    }
  },
  async restore(actor, pair, items) {
    const skips: UndoSkip[] = []
    for (const item of items) {
      const value = item.value as MovedLine
      const { unitPrice, convertedPrice, discount } = value
      const line = await actor.db
        .selectFrom('deal_product')
        .select(['deal_id', 'quantity', 'unit_price', 'discount', 'discount_type'])
        .where('id', '=', item.itemId ?? '')
        .forUpdate()
        .executeTakeFirst()
      if (!line) {
        skips.push(skipped(item, 'gone'))
        continue
      }
      // Строка ушла в другую сделку или её поменяли — не трогаем.
      if (line.deal_id !== pair.survivorId || lineChangedSince(value, line)) {
        skips.push(skipped(item, 'changed'))
        continue
      }
      await actor.db
        .updateTable('deal_product')
        .set({
          deal_id: pair.mergedId,
          ...(convertedPrice === null ? {} : { unit_price: unitPrice, updated_at: sql`now()` }),
          ...(discount === undefined ? {} : { discount: discount.before }),
        })
        .where('id', '=', item.itemId ?? '')
        .execute()
    }
    return skips
  },
}

// ---- 3. Участники ----------------------------------------------------------------------------

/** Основной контакт слитой стал участником оставшейся: строка участника с этим id. */
interface MovedPrimary {
  contactId: string
}

/** Участие в оставшейся контакта, который стал в ней основным: снято слиянием. */
interface DroppedParticipant {
  contactId: string
  role: string | null
}

const PARTICIPANTS: MergeRegistryRow = {
  kinds: ['deal_participant', 'primary_participant', 'survivor_participant'],
  async plan(actor, pair) {
    const survivor = await dealRow(actor, pair.survivorId)
    const merged = await dealRow(actor, pair.mergedId)
    const present = await actor.db
      .selectFrom('deal_participant')
      .select(['id', 'contact_id', 'role'])
      .where('deal_id', '=', pair.survivorId)
      .execute()
    const taken = new Set([survivor.primary_contact_id, ...present.map((p) => p.contact_id)])
    const primary = await livePrimary(actor, merged)
    const participants = await actor.db
      .selectFrom('deal_participant')
      .select(['id', 'contact_id'])
      .where('deal_id', '=', pair.mergedId)
      .orderBy('created_at')
      .orderBy('id')
      .execute()
    const items = participants
      .filter((p) => !taken.has(p.contact_id))
      .map((p) => moved('deal_participant', { itemId: p.id }))
    if (primary === null) return items
    if (survivor.primary_contact_id === null) {
      // Он станет основным оставшейся (FIELDS): участником той же сделки быть уже не может.
      const was = present.find((p) => p.contact_id === primary)
      if (was) {
        items.push(
          moved('survivor_participant', {
            itemId: was.id,
            value: { contactId: primary, role: was.role } satisfies DroppedParticipant,
          }),
        )
      }
    } else if (!taken.has(primary)) {
      items.push(
        moved('primary_participant', {
          itemId: randomUUID(),
          value: { contactId: primary } satisfies MovedPrimary,
        }),
      )
    }
    return items
  },
  async apply(actor, pair, items) {
    const participants = items.filter((item) => item.kind === 'deal_participant')
    if (participants.length > 0) {
      await actor.db
        .updateTable('deal_participant')
        .set({ deal_id: pair.survivorId })
        .where(
          'id',
          'in',
          participants.map((item) => item.itemId ?? ''),
        )
        .where('deal_id', '=', pair.mergedId)
        .execute()
    }
    for (const item of items.filter((i) => i.kind === 'survivor_participant')) {
      await actor.db
        .deleteFrom('deal_participant')
        .where('id', '=', item.itemId ?? '')
        .execute()
    }
    for (const item of items.filter((i) => i.kind === 'primary_participant')) {
      await actor.db
        .insertInto('deal_participant')
        .values({
          id: item.itemId ?? '',
          project_id: actor.projectId,
          deal_id: pair.survivorId,
          contact_id: (item.value as MovedPrimary).contactId,
          role: null,
          created_by: actor.actorId,
        })
        .execute()
    }
  },
  async restore(actor, pair, items) {
    const skips: UndoSkip[] = []
    for (const item of items) {
      if (item.kind === 'survivor_participant') {
        const reason = await returnParticipant(actor, pair.survivorId, item)
        if (reason) skips.push(skipped(item, reason))
        continue
      }
      const back =
        item.kind === 'deal_participant'
          ? await actor.db
              .updateTable('deal_participant')
              .set({ deal_id: pair.mergedId })
              .where('id', '=', item.itemId ?? '')
              .where('deal_id', '=', pair.survivorId)
              .returning('id')
              .executeTakeFirst()
          : await actor.db
              .deleteFrom('deal_participant')
              .where('id', '=', item.itemId ?? '')
              .where('deal_id', '=', pair.survivorId)
              .returning('id')
              .executeTakeFirst()
      if (back) continue
      skips.push(skipped(item, (await participantExists(actor, item)) ? 'changed' : 'gone'))
    }
    return skips
  },
}

/**
 * Снятое слиянием участие возвращается сделке `dealId`; основной контакт (тот же человек) после этого
 * снимет FIELDS. Контакт стёрт — `gone`; он уже снова участник или сам слит в другой (скрыт) —
 * `changed`.
 */
async function returnParticipant(
  actor: MergeActor,
  dealId: string,
  item: MovedItem,
): Promise<UndoSkipReason | null> {
  const { contactId, role } = item.value as DroppedParticipant
  const contact = await actor.db
    .selectFrom('contact')
    .select('merged_into_id')
    .where('id', '=', contactId)
    .executeTakeFirst()
  if (!contact) return 'gone'
  if (contact.merged_into_id !== null) return 'changed'
  const back = await actor.db
    .insertInto('deal_participant')
    .values({
      id: item.itemId ?? '',
      project_id: actor.projectId,
      deal_id: dealId,
      contact_id: contactId,
      role,
      created_by: actor.actorId,
    })
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .executeTakeFirst()
  return back ? null : 'changed'
}

async function participantExists(actor: ChangeAuthor, item: MovedItem): Promise<boolean> {
  const row = await actor.db
    .selectFrom('deal_participant')
    .select('id')
    .where('id', '=', item.itemId ?? '')
    .executeTakeFirst()
  return row !== undefined
}

// ---- 5. Метки --------------------------------------------------------------------------------

/**
 * Метки: план — метки слитой, которых нет у оставшейся, в порядке справочника; первые до предела
 * — вид `deal_label` (id метки в `itemId`), остальные — `deal_label_over_limit` (не переносятся,
 * называются в итоге). Перенос — новая строка метки у оставшейся от имени сливающего; откат —
 * снять её, если ещё стоит (нет — `changed`, метка удалена из справочника — `gone`).
 */
const LABELS: MergeRegistryRow = {
  kinds: ['deal_label', 'deal_label_over_limit'],
  async plan(actor, pair) {
    const labels = await dealLabelIds(actor.db, [pair.survivorId, pair.mergedId])
    const present = new Set(labels.get(pair.survivorId) ?? [])
    const fresh = (labels.get(pair.mergedId) ?? []).filter((id) => !present.has(id))
    if (fresh.length === 0) return []
    // FOR KEY SHARE: метку не удалят из справочника, пока строка у оставшейся не записана.
    await actor.db
      .selectFrom('deal_label')
      .select('id')
      .where('id', 'in', fresh)
      .orderBy('id')
      .forKeyShare()
      .execute()
    const room = Math.max(0, MAX_LABELS_PER_DEAL - present.size)
    return [
      ...fresh.slice(0, room).map((id) => moved('deal_label', { itemId: id })),
      ...fresh.slice(room).map((id) => moved('deal_label_over_limit', { itemId: id })),
    ]
  },
  async apply(actor, pair, items) {
    const labels = items.filter((item) => item.kind === 'deal_label')
    if (labels.length === 0) return
    await actor.db
      .insertInto('deal_label_link')
      .values(
        labels.map((item) => ({
          project_id: actor.projectId,
          deal_id: pair.survivorId,
          label_id: item.itemId ?? '',
          created_by: actor.actorId,
        })),
      )
      .execute()
  },
  async restore(actor, pair, items) {
    const skips: UndoSkip[] = []
    // shortcut: строка метки без своего id — метку, которую сняли и снова поставили после
    // слияния, откат снимет как перенесённую. Отличать по времени постановки, если это мешает.
    for (const item of items.filter((i) => i.kind === 'deal_label')) {
      const back = await actor.db
        .deleteFrom('deal_label_link')
        .where('deal_id', '=', pair.survivorId)
        .where('label_id', '=', item.itemId ?? '')
        .returning('label_id')
        .executeTakeFirst()
      if (back) continue
      const label = await actor.db
        .selectFrom('deal_label')
        .select('id')
        .where('id', '=', item.itemId ?? '')
        .executeTakeFirst()
      skips.push(skipped(item, label ? 'changed' : 'gone'))
    }
    return skips
  },
}

// ---- 4. Заметки, файлы и регистрации: attachedRow (registry.ts) -----------------------------

/** Реестр слияния сделок. Порядок — порядок слияния; откат идёт в обратном. */
export const DEAL_MERGE_REGISTRY: MergeRegistry = [
  FIELDS,
  PRODUCTS,
  PARTICIPANTS,
  LABELS,
  attachedRow('note', 'deal_id'),
  attachedRow('file', 'deal_id'),
  attachedRow('registration', 'deal_id'),
  DEAL_TASKS,
]
