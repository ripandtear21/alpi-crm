import type { Database } from '@alpi/db'
import {
  type Action,
  can,
  type FieldEntity,
  hasStandalone,
  productPriceCurrency,
  type Resource,
} from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { CREATED_FIELD } from '../../change-log/record.ts'
import {
  changeDealLabel,
  type DealLabelChange,
  type DealLabelRow,
  LABEL_COLUMNS,
  LABEL_FIELDS,
  removeDealLabel,
} from '../../deal-labels/deal-labels.ts'
import { fieldVisible } from '../../fields/access.ts'
import {
  changeOption,
  OPTION_COLUMNS,
  OPTION_FIELDS,
  type OptionChange,
  type OptionRow,
  optionHistory,
} from '../../fields/fields.ts'
import {
  changeProduct,
  type PriceChange,
  type ProductChange,
  productHistory,
  selectProducts,
} from '../../products/products.ts'
import {
  changeListValue,
  LIST_VALUE_FIELDS,
  type ListTable,
  type ListValueChange,
  type ListValueRow,
  listValueHistory,
  selectListValues,
  VALUE_LISTS,
} from '../../value-lists/value-lists.ts'
import type { RecordPlan } from '../undo/engine.ts'
import { skipWhole } from '../undo/engine.ts'
import { refused } from '../undo/records.ts'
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
// списков, метки; результаты задач и языки контакта (тикет crm-tasks/19). Право — то же, что у
// маршрута этой правки.
//
// - Правка возвращается по полям; поле, которое после ключа сменил человек, остаётся (движок видит
//   его правку по истории).
// - Созданные ключом товар, вариант, результат и язык уходят в архив: строки сделок и значения
//   записей, где их уже поставили, остаются.
// - Созданная метка удаляется, только если её нет ни у одной сделки: удаление сняло бы её со всех
//   сделок без возврата. Иначе — отказ LABEL_IN_USE, уже в предпросмотре.
// - Созданные метки уходят раньше, чем остальным возвращаются названия: прежнее название могла занять
//   как раз созданная. Занято тем, кто остаётся, — LABEL_NAME_TAKEN.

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
  refusalOf: (id: string) => string | null = () => null,
) {
  return new Map(
    records.map(({ id, values }) => [
      id,
      new Map(
        values.map((value): [string, UndoFieldState] => {
          const refusal = refusalOf(id)
          const record = current.get(id)
          // Поля у записи нет — оно пустое: так выглядит цена, которую стёрли.
          const now = record && (record[value.field] ?? null)
          return [value.field, { current: now, ...(refusal ? { refusal } : {}) }]
        }),
      ),
    ]),
  )
}

/** Созданные ключом записи, которые по планам `plans` уходят. */
const leavingIds = (plans: readonly RecordPlan[]) =>
  plans.flatMap((plan) => (plan.action.kind === 'trash' ? [plan.ref.entityId] : []))

/** Созданные записи `kept` остаются: отказ `detail` вместо ухода. */
const keepCreated = (plans: readonly RecordPlan[], kept: ReadonlySet<string>, detail: string) =>
  plans.map(
    (plan): RecordPlan =>
      plan.action.kind === 'trash' && kept.has(plan.ref.entityId)
        ? {
            ref: plan.ref,
            items: [skipWhole(plan.ref, 'REFUSED', { detail })],
            action: { kind: 'none' },
          }
        : plan,
  )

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

/** Поле товара в истории → столбец; цены лежат в своей таблице. */
const PRODUCT_FIELDS = { name: 'name', archivedAt: 'archived_at' } as const

/**
 * Прежние значения полей товара. Цены — по имени поля (`priceEur`), в том числе записанные, когда они
 * были столбцами. Архивная валюта годится: цена возвращается, а не выбирается.
 *
 * Использованную валюту из списка проекта не удаляют (миграция 0096), поэтому обычно вернуть цену есть
 * куда. Исключение — сервер работал между 0096 и 0097: столбцы список не проверяли, и цену могли
 * поставить и стереть в уже удалённой валюте. Такая цена не вернётся: внешний ключ откажет, товар
 * останется как есть с отказом DB_23503.
 */
function productChange(values: readonly UndoFieldValue[]): ProductChange {
  const prices = values.flatMap(({ field, value }): PriceChange[] => {
    const currency = productPriceCurrency(field)
    return currency === null ? [] : [{ currency, price: value === null ? null : Number(value) }]
  })
  const others = values.filter(({ field }) => productPriceCurrency(field) === null)
  return { columns: columnsOf(others, PRODUCT_FIELDS), prices }
}

const PRODUCT_UNDO: UndoHandlerPart = {
  entityType: 'product',
  fields: new Set(Object.keys(PRODUCT_FIELDS)),
  prefix: 'price',
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    const query = trx
      .selectFrom('product')
      .select('id')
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
    refused(await changeProduct(authorOf(trx, ctx), id, productChange(values)))
  },
  async trash(trx, id, ctx) {
    const columns = { archived_at: sql<Date>`coalesce(archived_at, now())` }
    refused(await changeProduct(authorOf(trx, ctx), id, { columns, prices: [] }))
  },
}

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
  if (ids.length === 0) return []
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
  set: (option: OptionRow) => OptionChange | null,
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
  async settle(trx, plans) {
    const kept = (await optionsOf(trx, leavingIds(plans))).flatMap(({ option, field }) =>
      purgePending(field) ? [option.id] : [],
    )
    return keepCreated(plans, new Set(kept), 'FIELD_PURGE_PENDING')
  },
  revert: (trx, id, values, ctx) =>
    writeOption(trx, id, ctx, () => columnsOf(values, OPTION_FIELDS)),
  trash: (trx, id, ctx) =>
    writeOption(trx, id, ctx, (option) =>
      option.archived_at === null ? { archived_at: new Date() } : null,
    ),
}

const labelRows = (trx: Transaction<Database>, ids: readonly string[]) =>
  trx
    .selectFrom('deal_label')
    .select(LABEL_COLUMNS)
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

/** План метки без возврата названия: оно занято. */
function withoutName(plan: RecordPlan, values: readonly UndoFieldValue[]): RecordPlan {
  const rest = values.filter(({ field }) => field !== 'name')
  return {
    ref: plan.ref,
    items: plan.items.map((item) =>
      item.field === 'name'
        ? {
            ...item,
            outcome: 'skipped',
            reason: 'REFUSED',
            detail: 'LABEL_NAME_TAKEN',
            change: null,
          }
        : item,
    ),
    action: rest.length > 0 ? { kind: 'revert', values: rest } : { kind: 'none' },
  }
}

/**
 * Прежнее название занимает другая метка — оно не возвращается. Планы идут в порядке выполнения:
 * ушедшая или переименованная раньше метка своё название освобождает. Регистр сравнивает база — как
 * уникальный индекс deal_label_name_key.
 */
async function settleNames(
  trx: Transaction<Database>,
  plans: readonly RecordPlan[],
): Promise<RecordPlan[]> {
  const names = plans.flatMap(({ action }) =>
    action.kind === 'revert'
      ? action.values.flatMap(({ field, value }) => (field === 'name' ? [String(value)] : []))
      : [],
  )
  if (names.length === 0) return [...plans]
  const { rows } = await sql<{ name: string; key: string; id: string | null }>`
    select t.name, lower(t.name) as key, l.id
    from unnest(${names}::text[]) as t (name)
    left join deal_label l on lower(l.name) = lower(t.name)
  `.execute(trx)
  const keys = new Map(rows.map(({ name, key }) => [name, key]))
  /** Название → id метки, которая его держит к этому шагу. */
  const holders = new Map(rows.flatMap(({ key, id }) => (id === null ? [] : [[key, id] as const])))
  const release = (id: string) => {
    for (const [key, holder] of holders) if (holder === id) holders.delete(key)
  }
  return plans.map((plan) => {
    const { action, ref } = plan
    if (action.kind === 'trash') release(ref.entityId)
    if (action.kind !== 'revert') return plan
    const name = action.values.find(({ field }) => field === 'name')
    const key = name && keys.get(String(name.value))
    if (key === undefined) return plan
    if ((holders.get(key) ?? ref.entityId) !== ref.entityId) return withoutName(plan, action.values)
    release(ref.entityId)
    holders.set(key, ref.entityId)
    return plan
  })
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
    return inspection(
      records,
      new Map(rows.map((row) => [row.id, { name: row.name, color: row.color }])),
    )
  },
  /** Каждая метка сама по себе; созданные этими операциями — первыми. */
  async units(trx, ids, operationIds) {
    const { rows } = await sql<{ id: string }>`
      select distinct entity_id as id from change_log
      where entity_type = 'deal_label' and field = ${CREATED_FIELD}
        and entity_id = any(${[...ids]}::uuid[]) and operation_id = any(${[...operationIds]}::uuid[])
    `.execute(trx)
    const created = new Set(rows.map((row) => row.id))
    return [...ids.filter((id) => created.has(id)), ...ids.filter((id) => !created.has(id))].map(
      (id) => [id],
    )
  },
  async settle(trx, plans) {
    const used = await usedLabels(trx, leavingIds(plans))
    return settleNames(trx, keepCreated(plans, used, 'LABEL_IN_USE'))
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

/** Результаты задач и языки контакта: правила одни (value-lists/value-lists.ts). */
function valueListUndo(table: ListTable): UndoHandlerPart {
  async function write(
    trx: Transaction<Database>,
    id: string,
    ctx: UndoContext,
    set: (row: ListValueRow) => ListValueChange,
  ) {
    const row = await selectListValues(trx, table).where('id', '=', id).executeTakeFirst()
    if (!row) throw new UndoRefusal('NOT_FOUND')
    await changeListValue(authorOf(trx, ctx), table, row, set(row))
  }
  return {
    entityType: table,
    fields: new Set(Object.keys(LIST_VALUE_FIELDS)),
    async states(trx, ids, { lock }) {
      if (ids.length === 0) return new Map()
      const query = selectListValues(trx, table)
        .where('id', 'in', [...ids])
        .orderBy('id')
      return live(await (lock ? query.forUpdate() : query).execute())
    },
    inScope: async (_trx, ids, ctx) =>
      new Set(hasStandalone(ctx.access.permissions, 'project_settings') ? ids : []),
    async inspect(trx, records) {
      const ids = records.map((record) => record.id)
      const rows = await selectListValues(trx, table).where('id', 'in', ids).execute()
      return inspection(records, new Map(rows.map((row) => [row.id, listValueHistory(row)])))
    },
    revert: (trx, id, values, ctx) =>
      write(trx, id, ctx, () => columnsOf(values, LIST_VALUE_FIELDS)),
    trash: (trx, id, ctx) =>
      write(trx, id, ctx, (row) => (row.archived_at === null ? { archived_at: new Date() } : {})),
  }
}

/** Части отмены изменений ключа для справочников: в общий реестр (bulk-undo/registry.ts). */
export const DIRECTORY_UNDO_PARTS: readonly UndoHandlerPart[] = [
  PRODUCT_UNDO,
  OPTION_UNDO,
  LABEL_UNDO,
  ...Object.values(VALUE_LISTS).map(({ table }) => valueListUndo(table)),
]
