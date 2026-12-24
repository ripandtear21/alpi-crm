import type { Database } from '@alpi/db'
import { type Action, can, type FieldEntity, type Resource } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import {
  changeDealLabel,
  type DealLabelChange,
  type DealLabelRow,
  removeDealLabel,
} from '../../deal-labels/deal-labels.ts'
import { fieldVisible } from '../../fields/access.ts'
import { changeOption, OPTION_COLUMNS, type OptionRow, optionHistory } from '../../fields/fields.ts'
import { changeProduct, productHistory, selectProducts } from '../../products/products.ts'
import type { RecordPlan } from '../undo/engine.ts'
import { skipWhole } from '../undo/engine.ts'
import {
  type UndoContext,
  type UndoFieldState,
  type UndoFieldValue,
  type UndoHandlerPart,
  type UndoInspectRecord,
  type UndoRecordState,
  UndoRefusal,
} from '../undo/registry.ts'

// Отмена правок справочников ключом API (тикет crm-integrations-api/31): товары каталога, варианты
// списков, метки. Право — то же, что у маршрута этой правки.
//
// - Правка возвращается по полям; поле, которое после ключа сменил человек, остаётся (движок видит
//   его правку по истории).
// - Созданные ключом товар и вариант уходят в архив: удаления у них нет, а строки сделок и значения
//   записей, где их уже поставили, остаются.
// - Созданная метка удаляется, только если её нет ни у одной сделки: удаление сняло бы её со всех
//   сделок без возврата. Иначе — отказ LABEL_IN_USE, уже в предпросмотре.

const authorOf = (trx: Transaction<Database>, ctx: UndoContext) => ({
  db: trx,
  projectId: ctx.projectId,
  actorId: ctx.actorId,
})

const live = (rows: readonly { id: string }[]) =>
  new Map(rows.map((row): [string, UndoRecordState] => [row.id, { kind: 'live' }]))

/** Все `ids` или ничего: право на справочник одно на все его записи. */
const allowed = (ctx: UndoContext, resource: Resource, action: Action, ids: readonly string[]) =>
  new Set(can(ctx.access.permissions, resource, action) ? ids : [])

/** Сверка: значения записей сейчас (`current` — по id) и отказ, если вернуть нельзя. */
function inspection(
  records: readonly UndoInspectRecord[],
  current: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  refusalOf: (id: string, value: UndoFieldValue) => string | null = () => null,
) {
  return new Map(
    records.map(({ id, values }) => [
      id,
      new Map(
        values.map((value): [string, UndoFieldState] => {
          const refusal = refusalOf(id, value)
          return [
            value.field,
            { current: current.get(id)?.[value.field], ...(refusal ? { refusal } : {}) },
          ]
        }),
      ),
    ]),
  )
}

/** Прежние значения полей — столбцами таблицы. */
function columnsOf(
  values: readonly UndoFieldValue[],
  columns: Readonly<Record<string, string>>,
): Record<string, unknown> {
  return Object.fromEntries(
    values.map(({ field, value }) => {
      const column = columns[field]
      if (column === undefined) throw new Error(`откат справочника: поле ${field} без столбца`)
      return [column, value]
    }),
  )
}

const PRODUCT_FIELDS = {
  name: 'name',
  priceEur: 'price_eur',
  priceUah: 'price_uah',
  priceUsd: 'price_usd',
  archivedAt: 'archived_at',
} as const

const PRODUCT_UNDO: UndoHandlerPart = {
  entityType: 'product',
  fields: new Set(Object.keys(PRODUCT_FIELDS)),
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    const query = selectProducts(trx)
      .where('id', 'in', [...ids])
      .orderBy('id')
    return live(await (lock ? query.forUpdate() : query).execute())
  },
  inScope: async (_trx, ids, ctx) => allowed(ctx, 'products', 'edit', ids),
  async inspect(trx, records) {
    const ids = records.map((record) => record.id)
    const rows = await selectProducts(trx).where('id', 'in', ids).execute()
    return inspection(records, new Map(rows.map((row) => [row.id, productHistory(row)])))
  },
  async revert(trx, id, values, ctx) {
    const changed = await changeProduct(authorOf(trx, ctx), id, columnsOf(values, PRODUCT_FIELDS))
    if (!changed) throw new UndoRefusal('PRODUCT_NOT_FOUND')
  },
  async trash(trx, id, ctx) {
    const archived = { archived_at: sql<Date>`coalesce(archived_at, now())` }
    if (!(await changeProduct(authorOf(trx, ctx), id, archived))) {
      throw new UndoRefusal('PRODUCT_NOT_FOUND')
    }
  },
}

const OPTION_FIELDS = { nameUk: 'name_uk', nameRu: 'name_ru', archivedAt: 'archived_at' } as const

interface OptionField {
  id: string
  name_uk: string
  code: string
  entity: FieldEntity
  group_id: string
  purge_requested_at: Date | string | null
}

/** Варианты `ids` с их полями. */
async function optionsOf(trx: Transaction<Database>, ids: readonly string[]) {
  const options: OptionRow[] = await trx
    .selectFrom('field_option')
    .select(OPTION_COLUMNS)
    .where('id', 'in', [...ids])
    .execute()
  if (options.length === 0) return []
  const rows: OptionField[] = await trx
    .selectFrom('field_definition')
    .select(['id', 'name_uk', 'code', 'entity', 'group_id', 'purge_requested_at'])
    .where('id', 'in', [...new Set(options.map((option) => option.field_id))])
    .execute()
  const fields = new Map(rows.map((row) => [row.id, row]))
  return options.flatMap((option) => {
    const field = fields.get(option.field_id)
    return field ? [{ option, field }] : []
  })
}

const purgePending = (field: OptionField) =>
  field.purge_requested_at === null ? null : 'FIELD_PURGE_PENDING'

async function writeOption(
  trx: Transaction<Database>,
  id: string,
  ctx: UndoContext,
  set: (option: OptionRow) => Parameters<typeof changeOption>[3] | null,
): Promise<void> {
  const [found] = await optionsOf(trx, [id])
  if (!found) throw new UndoRefusal('NOT_FOUND')
  const refusal = purgePending(found.field)
  if (refusal) throw new UndoRefusal(refusal)
  const change = set(found.option)
  if (change) await changeOption(authorOf(trx, ctx), found.field, found.option, change)
}

const OPTION_UNDO: UndoHandlerPart = {
  entityType: 'field_option',
  fields: new Set(Object.keys(OPTION_FIELDS)),
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    const query = trx
      .selectFrom('field_option')
      .select(['id', 'field_id'])
      .where('id', 'in', [...ids])
      .orderBy('id')
    if (!lock) return live(await query.execute())
    // Поле — раньше варианта, как у правки варианта (fields.ts, lockOptionField).
    const fields = [...new Set((await query.execute()).map((row) => row.field_id))]
    if (fields.length > 0) {
      await trx
        .selectFrom('field_definition')
        .select('id')
        .where('id', 'in', fields)
        .orderBy('id')
        .forUpdate()
        .execute()
    }
    return live(await query.forUpdate().execute())
  },
  async inScope(trx, ids, ctx) {
    const { permissions } = ctx.access
    if (ids.length === 0 || !can(permissions, 'fields', 'edit')) return new Set()
    // Поле скрытой от роли группы — как несуществующее (fields.ts, lockField).
    return new Set(
      (await optionsOf(trx, ids)).flatMap(({ option, field }) =>
        fieldVisible(permissions, { groupId: field.group_id, entity: field.entity })
          ? [option.id]
          : [],
      ),
    )
  },
  async inspect(trx, records) {
    const rows = new Map(
      (
        await optionsOf(
          trx,
          records.map((record) => record.id),
        )
      ).map((row) => [row.option.id, row]),
    )
    return inspection(
      records,
      new Map([...rows].map(([id, { option }]) => [id, optionHistory(option)])),
      (id) => {
        const row = rows.get(id)
        return row ? purgePending(row.field) : null
      },
    )
  },
  revert: (trx, id, values, ctx) =>
    writeOption(trx, id, ctx, () => columnsOf(values, OPTION_FIELDS)),
  trash: (trx, id, ctx) =>
    writeOption(trx, id, ctx, (option) =>
      option.archived_at === null ? { archived_at: new Date() } : null,
    ),
}

const LABEL_FIELDS = { name: 'name', color: 'color' } as const

const labelRows = (trx: Transaction<Database>, ids: readonly string[]) =>
  trx
    .selectFrom('deal_label')
    .select(['id', 'name', 'color', 'position'])
    .where('id', 'in', [...ids])
    .orderBy('id')

async function labelRow(trx: Transaction<Database>, id: string): Promise<DealLabelRow> {
  const row = await labelRows(trx, [id]).executeTakeFirst()
  if (!row) throw new UndoRefusal('LABEL_NOT_FOUND')
  return row
}

/** Какие из меток `ids` стоят хотя бы у одной сделки. */
async function usedLabels(trx: Transaction<Database>, ids: readonly string[]) {
  if (ids.length === 0) return new Set<string>()
  const rows = await trx
    .selectFrom('deal_label_link')
    .select('label_id')
    .distinct()
    .where('label_id', 'in', [...ids])
    .execute()
  return new Set(rows.map((row) => row.label_id))
}

const LABEL_UNDO: UndoHandlerPart = {
  entityType: 'deal_label',
  fields: new Set(Object.keys(LABEL_FIELDS)),
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    // FOR UPDATE: новая связь сделки с меткой ждёт, и «не стоит ни у одной сделки» остаётся верным.
    const query = labelRows(trx, ids)
    return live(await (lock ? query.forUpdate() : query).execute())
  },
  inScope: async (_trx, ids, ctx, purpose) =>
    allowed(ctx, 'pipelines', purpose === 'trash' ? 'delete' : 'edit', ids),
  async inspect(trx, records) {
    const ids = records.map((record) => record.id)
    const rows = await labelRows(trx, ids).execute()
    const names = records.flatMap(({ values }) =>
      values.flatMap(({ field, value }) => (field === 'name' ? [String(value)] : [])),
    )
    const taken = await trx
      .selectFrom('deal_label')
      .select(['id', sql<string>`lower(name)`.as('key')])
      .where(sql<boolean>`lower(name) in (select lower(n) from unnest(${names}::text[]) as t (n))`)
      .execute()
    // Прежнее название занимает другая метка: сверяются обе — на случай обмена названиями.
    const keyOf = await sql<{ name: string; key: string }>`
      select n as name, lower(n) as key from unnest(${names}::text[]) as t (n)
    `.execute(trx)
    const keys = new Map(keyOf.rows.map((row) => [row.name, row.key]))
    return inspection(
      records,
      new Map(rows.map((row) => [row.id, { name: row.name, color: row.color }])),
      (id, { field, value }) =>
        field === 'name' &&
        taken.some((label) => label.id !== id && label.key === keys.get(String(value)))
          ? 'LABEL_NAME_TAKEN'
          : null,
    )
  },
  async settle(trx, plans) {
    const created = plans.flatMap((plan) =>
      plan.action.kind === 'trash' ? [plan.ref.entityId] : [],
    )
    const used = await usedLabels(trx, created)
    return plans.map(
      (plan): RecordPlan =>
        plan.action.kind === 'trash' && used.has(plan.ref.entityId)
          ? {
              ref: plan.ref,
              items: [skipWhole(plan.ref, 'REFUSED', { detail: 'LABEL_IN_USE' })],
              action: { kind: 'none' },
            }
          : plan,
    )
  },
  async revert(trx, id, values, ctx) {
    const change = columnsOf(values, LABEL_FIELDS) as DealLabelChange
    if (!(await changeDealLabel(authorOf(trx, ctx), await labelRow(trx, id), change))) {
      throw new UndoRefusal('LABEL_NAME_TAKEN')
    }
  },
  async trash(trx, id, ctx) {
    await removeDealLabel(authorOf(trx, ctx), await labelRow(trx, id))
  },
}

/** Части отмены изменений ключа для справочников: в общий реестр (bulk-undo/registry.ts). */
export const DIRECTORY_UNDO_PARTS: readonly UndoHandlerPart[] = [
  PRODUCT_UNDO,
  OPTION_UNDO,
  LABEL_UNDO,
]
