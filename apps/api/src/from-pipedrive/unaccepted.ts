import type { Database } from '@alpi/db'
import {
  calendarDayProblem,
  can,
  type FieldEntity,
  type RolePermissions,
  type UnacceptedValue,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { contactChains } from '../contacts/chains.ts'
import { mergedDealIds } from '../deals/store.ts'
import { fieldVisible } from '../fields/access.ts'
import {
  BOOKING,
  CUSTOM_FIELDS_KEY,
  DEAL_PRODUCTS_KEY,
  FILES_KEY,
  optionIds,
  pdDay,
  STANDARD_FIELDS_KEY,
} from '../pipedrive-sync/fields.ts'
import { PIPEDRIVE_SOURCE, type PipedriveEntityType } from '../pipedrive-sync/links.ts'
import { ENTITY_COLUMN } from '../timeline/entity.ts'
import {
  contactKeys,
  customItem,
  type FieldsType,
  fileItems,
  isObject,
  type LinkedField,
  lineItems,
  standardItems,
} from './values.ts'

// Непринятые значения Pipedrive записи CRM (тикет crm-pipedrive-sync/45): чтение строк
// `pipedrive_unmapped` и права. Только чтение; что из строк показать — values.ts.
//
// - Доступ к самой записи проверил вызывающий (routes.ts): сюда приходит id записи, которую видно.
// - Строка ищется по ссылкам Pipedrive записи. У сделки — свои, лида, из которого она сделана, и
//   сделок, слитых в неё; у контакта — и слитых в него: слияние строк не переносит, откат возвращает
//   их сам. Файл заметки — в карточке записи этой заметки.
// - Своё поле — по его группе: скрытая от роли группа не отдаёт ни значения, ни названия. Поле,
//   которое в CRM убрали в архив, не отдаётся, как и его значения в карточке. У значения без поля
//   CRM известен один ключ Pipedrive: чьё оно, не понять, и его видит тот, кто управляет интеграциями.

export type UnacceptedOf = FieldEntity | 'task'

interface UnmappedRow<Type extends PipedriveEntityType = PipedriveEntityType> {
  type: Type
  id: string
  standard: unknown
  custom: unknown
  products: unknown
  files: unknown
}

/**
 * Строки `pipedrive_unmapped` записей `ids` видов `types` по их ссылкам: сначала самой записи (`ids[0]`),
 * потом слитых в неё. id — готовым текстом: приведение `id::text` под row-level security в условие
 * индекса external_link_record_idx не попадает (contacts/pipedrive-info.ts).
 */
export async function unmappedRows<Type extends PipedriveEntityType>(
  db: Kysely<Database>,
  types: readonly Type[],
  ids: readonly string[],
): Promise<UnmappedRow<Type>[]> {
  if (ids.length === 0) return []
  const { rows } = await sql<UnmappedRow<Type>>`
    select l.entity_type as type, l.external_id as id,
      u.data -> ${STANDARD_FIELDS_KEY}::text as standard,
      u.data -> ${CUSTOM_FIELDS_KEY}::text as custom,
      u.data -> ${DEAL_PRODUCTS_KEY}::text as products,
      u.data -> ${FILES_KEY}::text as files
    from external_link l
    join pipedrive_unmapped u
      on u.project_id = l.project_id and u.entity_type = l.entity_type and u.entity_id = l.external_id
    where l.entity_type = any(cast(${[...types]} as text[])) and l.source = ${PIPEDRIVE_SOURCE}
      and l.entity_id = any(cast(${[...ids]} as text[]))
    order by (l.entity_id = ${ids[0]}) desc, l.created_at, l.entity_type, l.external_id
  `.execute(db)
  return rows
}

/** Запись и слитые в неё; у организации и задачи слияния нет. */
async function mergedInto(
  { db, permissions }: Reader,
  type: UnacceptedOf,
  id: string,
): Promise<string[]> {
  if (type === 'deal') return [id, ...(await mergedDealIds(db, id, permissions.pipelines))]
  if (type !== 'contact') return [id]
  const chain = (await contactChains(db, [id])).get(id) ?? []
  return [id, ...chain.filter((other) => other !== id)]
}

/** Кто читает: транзакция проекта и права роли. */
interface Reader {
  db: Kysely<Database>
  permissions: RolePermissions
}

/** Непринятые значения записи `id` вида `type`; показать нечего — пусто. */
export async function unacceptedOf(
  reader: Reader,
  type: UnacceptedOf,
  id: string,
): Promise<UnacceptedValue[]> {
  const { db } = reader
  const ids = await mergedInto(reader, type, id)
  const types: readonly FieldsType[] = type === 'deal' ? ['deal', 'lead'] : [type]
  const rows = await unmappedRows(db, types, ids)
  const phones = type === 'contact' && rows.length > 0 ? await phonesOf(db, id) : new Set<string>()
  const lines = type === 'deal' ? await linesOf(db, ids, rows) : NO_LINES

  const items = onceAcross(
    rows.map((row) => [
      ...standardItems(row.type, row.standard),
      ...(type === 'contact' ? contactKeys(row.standard, phones) : []),
    ]),
  )
  if (type !== 'task') {
    items.push(...onceAcross(await customItems(reader, type, rows, lines.purchases)))
  }
  // У строки товара и у файла свой id Pipedrive: одинаковые на вид, но с разным id — разные.
  items.push(...lineItems(byPipedriveId(rows.map((row) => row.products)), lines.names))
  const notes =
    type === 'task' ? [] : await unmappedRows(db, ['note'], await notesOf(db, type, ids))
  items.push(...fileItems(byPipedriveId([...rows, ...notes].map((row) => row.files))))
  return items
}

/**
 * Разделы `id Pipedrive → запись` нескольких строк одним. Сделки слили в Pipedrive — строка товара остаётся и
 * в разделе слитой, и в разделе оставшейся: повторный id — по первой строке, она у оставшейся (unmappedRows).
 */
const byPipedriveId = (sections: readonly unknown[]): Record<string, unknown> =>
  Object.fromEntries(
    sections.toReversed().flatMap((section) => (isObject(section) ? Object.entries(section) : [])),
  )

/**
 * Значения записей Pipedrive (`records` — по списку на запись) одним списком. Лид и сделка из него или слитые
 * записи несут одно и то же — такая строка одна, а повтор внутри одной записи остаётся.
 */
function onceAcross(records: readonly (readonly UnacceptedValue[])[]): UnacceptedValue[] {
  const shown = new Map<string, number>()
  return records.flatMap((items) => {
    const own = new Map<string, number>()
    return items.filter((item) => {
      const key = JSON.stringify(item)
      const nth = (own.get(key) ?? 0) + 1
      own.set(key, nth)
      if (nth <= (shown.get(key) ?? 0)) return false
      shown.set(key, nth)
      return true
    })
  })
}

/** Номера контакта в CRM: по ним понятно, не принят номер или только его подпись. */
async function phonesOf(db: Kysely<Database>, id: string): Promise<ReadonlySet<string>> {
  const rows = await db
    .selectFrom('contact_phone')
    .select('phone')
    .where('contact_id', '=', id)
    .execute()
  return new Set(rows.map((row) => row.phone))
}

/** Заметки записей `ids`, не в корзине. */
async function notesOf(
  db: Kysely<Database>,
  type: FieldEntity,
  ids: readonly string[],
): Promise<string[]> {
  const rows = await db
    .selectFrom('note')
    .select('id')
    .where(ENTITY_COLUMN[type], 'in', ids)
    .where('deleted_at', 'is', null)
    .execute()
  return rows.map((row) => row.id)
}

interface Lines {
  /** id строки Pipedrive → товар строки в CRM. */
  names: ReadonlyMap<string, string>
  /** `<id сделки>:<ключ поля>` брони и пакетов → варианты (или BOOKING), из которых сделаны строки товаров. */
  purchases: ReadonlyMap<string, ReadonlySet<string>>
}

const NO_LINES: Lines = { names: new Map(), purchases: new Map() }

/** Строки товаров сделок `ids` со ссылками Pipedrive — если непринятое есть, к чему они нужны. */
async function linesOf(
  db: Kysely<Database>,
  ids: readonly string[],
  rows: readonly UnmappedRow[],
): Promise<Lines> {
  if (!rows.some((row) => isObject(row.products) || isObject(row.custom))) return NO_LINES
  const products = await db
    .selectFrom('deal_product as dp')
    .innerJoin('product as p', 'p.id', 'dp.product_id')
    .select(['dp.id', 'p.name'])
    .where('dp.deal_id', 'in', ids)
    .execute()
  if (products.length === 0) return NO_LINES
  const nameOf = new Map(products.map((line) => [line.id, line.name]))
  const links = await db
    .selectFrom('external_link')
    .select(['entity_type', 'entity_id', 'external_id'])
    .where('entity_type', 'in', ['deal_product', 'deal_product_field'])
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', 'in', [...nameOf.keys()])
    .execute()
  const names = new Map<string, string>()
  const purchases = new Map<string, Set<string>>()
  for (const link of links) {
    if (link.entity_type === 'deal_product_field') {
      // `<id сделки>:<ключ поля>:<вариант или booking>` (pipedrive-sync/purchases.ts).
      const [deal, key, option] = link.external_id.split(':')
      const field = `${deal}:${key}`
      purchases.set(field, (purchases.get(field) ?? new Set<string>()).add(option ?? ''))
    } else names.set(link.external_id, nameOf.get(link.entity_id) ?? '')
  }
  return { names, purchases }
}

/**
 * Что из значения `raw` брони или пакета строками товаров не стало (`made` — из чего они сделаны; нет — поле не
 * про товары): значение целиком, варианты пакета без строки или ничего.
 */
function notMade(raw: unknown, made: ReadonlySet<string> | undefined): unknown[] {
  if (made === undefined) return [raw]
  // Из брони с неверным годом строка взяла не всё.
  if (made.has(BOOKING)) return calendarDayProblem(pdDay(raw)) === 'year' ? [raw] : []
  const left = optionIds(raw).filter((id) => !made.has(String(id)))
  return left.length > 0 ? [left] : []
}

/**
 * Свои поля строк `rows`, по списку на строку: видимых роли групп, а без поля CRM — тому, кто управляет
 * интеграциями.
 */
async function customItems(
  { db, permissions }: Reader,
  entity: FieldEntity,
  rows: readonly UnmappedRow[],
  purchases: Lines['purchases'],
): Promise<UnacceptedValue[][]> {
  const values = rows.map((row) =>
    Object.entries(isObject(row.custom) ? row.custom : {}).flatMap(([key, raw]) =>
      notMade(raw, purchases.get(`${row.id}:${key}`)).map((left) => ({ key, left })),
    ),
  )
  const keys = new Set(values.flat().map(({ key }) => key))
  if (keys.size === 0) return []
  const fields = await linkedFields(db, entity, [...keys])
  const integrations = can(permissions, 'integrations', 'edit')
  const show = ({ key, left }: { key: string; left: unknown }): UnacceptedValue[] => {
    const field = fields.get(key)
    if (field === undefined) return integrations ? [customItem(key, left, null)] : []
    const visible = !field.archived && fieldVisible(permissions, { groupId: field.groupId, entity })
    return visible ? [customItem(key, left, field)] : []
  }
  return values.map((own) => own.flatMap(show))
}

interface VisibleField extends LinkedField {
  groupId: string
  archived: boolean
}

/** Поля CRM по ключам Pipedrive; связи нет или поле стёрто — ключа в ответе нет. */
async function linkedFields(
  db: Kysely<Database>,
  entity: FieldEntity,
  keys: readonly string[],
): Promise<Map<string, VisibleField>> {
  const links = await db
    .selectFrom('external_link')
    .select(['external_id', 'entity_id'])
    .where('entity_type', '=', 'field')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', 'in', keys)
    .execute()
  if (links.length === 0) return new Map()
  const fields = await db
    .selectFrom('field_definition')
    .select(['id', 'group_id', 'name_uk', 'name_ru', 'type', 'archived_at'])
    .where('entity', '=', entity)
    .where(
      'id',
      'in',
      links.map((link) => link.entity_id),
    )
    .execute()
  const byId = new Map(fields.map((field) => [field.id, field]))
  return new Map(
    links.flatMap((link) => {
      const field = byId.get(link.entity_id)
      if (field === undefined) return []
      const { name_uk: name, name_ru: nameRu, type, group_id: groupId } = field
      return [
        [link.external_id, { name, nameRu, type, groupId, archived: field.archived_at !== null }],
      ]
    }),
  )
}
