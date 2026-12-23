import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { type FieldChange, recordChanges } from '../../change-log/record.ts'
import { DEAL_CURRENCIES, MAX_AMOUNT, MAX_TITLE_LENGTH } from '../../deals/store.ts'
import { enqueueDuplicateScan } from '../../duplicates/queue.ts'
import {
  type UndoContext,
  type UndoFieldState,
  type UndoHandlerPart,
  type UndoInspection,
  type UndoInspectRecord,
  UndoRefusal,
} from '../undo/registry.ts'
import { DEAL_PRODUCT_UNDO_BASE } from './parts.ts'

// Поля сделки и контакта, которые возвращает отмена изменений ключа API (тикет crm-history/15,
// ответ владельца от 2026-12-23): название, сумма и валюта сделки, имя и фамилия контакта. Массовые
// операции этих полей не меняют.
//
// - К какому значению вернуть, где конфликт и что пропустить, решает движок (undo/engine.ts); все
//   поля здесь — сверяемые (`inspect`): чужая правка после первого изменения ключа и значение,
//   записанное мимо истории, не затираются.
// - Право «изменять» и охват проверены основой записи (undo/records.ts, inScope), строка записи
//   заблокирована планом до сверки: между проверкой и записью её никто не изменит.
// - Сумма и валюта — одна пара (`linked`): вместе возвращаются или вместе пропускаются. У сделки
//   есть строки товаров — DEAL_HAS_PRODUCTS: их цены — в валюте сделки, и сумму подставляют по ним
//   («підставити», deals/lines.ts). Строки, которые убрал сам откат, не мешают.
// - Производное (поиск, порядок списков, суммы колонок) считается по столбцам записи; возможные
//   дубли пересчитывает та же задача, что после правки контакта. Названия сделок от имени контакта
//   после создания не зависят: возврат имени их не трогает. Событий у этих полей нет и при обычной
//   правке (events/deal-events.ts, contacts/contacts.ts).
//
// Новое поле-столбец — строка в `fields`; поле другого вида (телефоны, свои поля) — своя часть.

/** Поле, которое лежит в одном столбце записи. */
interface ColumnField {
  column: string
  /** Значение столбца — в том виде, что в истории и ответах API; по умолчанию — как есть. */
  read?: (raw: unknown) => unknown
  /** Годится ли прежнее значение из истории: иначе — INVALID_VALUE, поле не трогается. */
  valid(value: unknown): boolean
}

interface ColumnFields {
  entityType: 'deal' | 'contact'
  /** Имя поля в API и в истории → столбец. */
  fields: Record<string, ColumnField>
  linked?: readonly (readonly string[])[]
  /** Отказы сверх проверки значения: id записи → поле → код. */
  refusals?: (
    trx: Transaction<Database>,
    records: readonly UndoInspectRecord[],
    ctx: UndoContext,
    operationIds: readonly string[],
    options: { lock: boolean },
  ) => Promise<ReadonlyMap<string, ReadonlyMap<string, string>>>
  /** После записи: то же, что делает обычная правка сверх самой записи. */
  written?: (trx: Transaction<Database>, id: string, ctx: UndoContext) => Promise<void>
}

/** Значения полей `fields` записей `ids`: id → поле → значение, как в истории. */
async function currentValues(
  trx: Transaction<Database>,
  { entityType, fields }: ColumnFields,
  ids: readonly string[],
): Promise<Map<string, Map<string, unknown>>> {
  const columns = sql.join(
    Object.entries(fields).map(
      ([field, { column }]) => sql`${sql.ref(column)} as ${sql.ref(field)}`,
    ),
  )
  const { rows } = await sql<{ id: string } & Record<string, unknown>>`
    select id, ${columns} from ${sql.table(entityType)} where id = any(${[...ids]}::uuid[])
  `.execute(trx)
  return new Map(
    rows.map((row) => [
      row.id,
      new Map(
        Object.entries(fields).map(([field, { read }]) => [
          field,
          read ? read(row[field]) : row[field],
        ]),
      ),
    ]),
  )
}

/** Часть обработчика для полей, которые лежат в столбцах записи. */
function columnFieldsPart(config: ColumnFields): UndoHandlerPart {
  const { entityType, fields, linked, refusals, written } = config
  return {
    entityType,
    fields: new Set(Object.keys(fields)),
    ...(linked ? { linked } : {}),
    async inspect(trx, records, ctx, operationIds, options): Promise<UndoInspection> {
      const current = await currentValues(
        trx,
        config,
        records.map((r) => r.id),
      )
      const refused = await refusals?.(trx, records, ctx, operationIds, options)
      return new Map(
        records.map(({ id, values }) => [
          id,
          new Map(
            values.map(({ field, value }): [string, UndoFieldState] => {
              const refusal = fields[field]?.valid(value)
                ? refused?.get(id)?.get(field)
                : 'INVALID_VALUE'
              return [
                field,
                {
                  current: current.get(id)?.get(field),
                  ...(refusal === undefined ? {} : { refusal }),
                },
              ]
            }),
          ),
        ]),
      )
    },
    async revert(trx, id, values, ctx) {
      const current = (await currentValues(trx, config, [id])).get(id)
      if (!current) throw new UndoRefusal('RECORD_NOT_FOUND')
      const changes: FieldChange[] = []
      const sets = [sql`updated_at = now()`]
      for (const { field, value } of values) {
        const spec = fields[field]
        if (!spec) throw new Error(`откат «${entityType}»: поле ${field} без столбца`)
        const before = current.get(field)
        if (before === value) continue
        sets.push(sql`${sql.ref(spec.column)} = ${value}`)
        changes.push({ field, before, after: value })
      }
      if (changes.length === 0) return
      await sql`
        update ${sql.table(entityType)} set ${sql.join(sets)} where id = ${id}
      `.execute(trx)
      // Автор — тот, кто откатывает; операцию отката ставит триггер базы.
      await recordChanges(
        { db: trx, projectId: ctx.projectId, actorId: ctx.actorId },
        { type: entityType, id },
        changes,
      )
      await written?.(trx, id, ctx)
    },
  }
}

/** Непустой текст не длиннее `max` знаков (как char_length в проверке столбца). */
const isText = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() !== '' && [...value].length <= max

/** Наибольшая длина имени и фамилии — проверка столбцов в migrations/0009_contacts.ts. */
const MAX_NAME_LENGTH = 100

/**
 * У каких сделок останутся строки товаров. При откате (`lock`) — у всех, где строка есть сейчас:
 * свои строки откат удаляет раньше сделки (engine.ts, ENTITY_ORDER), и оставшаяся — та, чьё
 * удаление получило отказ. В предпросмотре строки ещё на месте: не считаются созданные
 * откатываемыми операциями и никем потом не тронутые — их откат удалит.
 */
async function dealsKeepingLines(
  trx: Transaction<Database>,
  dealIds: readonly string[],
  operationIds: readonly string[],
  { lock }: { lock: boolean },
): Promise<Set<string>> {
  const { rows } = await sql<{ id: string; deal_id: string; created_at: Date | null }>`
    select l.id, l.deal_id, h.created_at
    from deal_product l
    left join history_operation_created h
      on h.entity_type = 'deal_product' and h.entity_id = l.id
        and h.operation_id = any(${[...operationIds]}::uuid[])
    where l.deal_id = any(${[...dealIds]}::uuid[])
  `.execute(trx)
  const kept = new Set<string>()
  for (const line of rows) {
    if (kept.has(line.deal_id)) continue
    const removed =
      !lock &&
      line.created_at !== null &&
      !(await DEAL_PRODUCT_UNDO_BASE.editAfter?.(
        trx,
        line.id,
        new Date(line.created_at),
        operationIds,
      ))
    if (!removed) kept.add(line.deal_id)
  }
  return kept
}

const MONEY_FIELDS = ['amount', 'currency'] as const

/** Название, сумма и валюта сделки. */
export const DEAL_FIELDS_UNDO_PART = columnFieldsPart({
  entityType: 'deal',
  fields: {
    title: { column: 'title', valid: (value) => isText(value, MAX_TITLE_LENGTH) },
    amount: {
      column: 'amount',
      // numeric приходит из базы строкой, а в истории и ответах API сумма — число.
      read: Number,
      valid: (value) => typeof value === 'number' && value >= 0 && value <= MAX_AMOUNT,
    },
    currency: {
      column: 'currency',
      valid: (value) => DEAL_CURRENCIES.some((currency) => currency === value),
    },
  },
  linked: [MONEY_FIELDS],
  async refusals(trx, records, _ctx, operationIds, options) {
    const money = records.filter(({ values }) =>
      values.some(({ field }) => MONEY_FIELDS.some((f) => f === field)),
    )
    if (money.length === 0) return new Map()
    const kept = await dealsKeepingLines(
      trx,
      money.map((r) => r.id),
      operationIds,
      options,
    )
    return new Map(
      [...kept].map((id) => [id, new Map(MONEY_FIELDS.map((f) => [f, 'DEAL_HAS_PRODUCTS']))]),
    )
  },
})

/** Имя и фамилия контакта. */
export const CONTACT_FIELDS_UNDO_PART = columnFieldsPart({
  entityType: 'contact',
  fields: {
    firstName: { column: 'first_name', valid: (value) => isText(value, MAX_NAME_LENGTH) },
    lastName: {
      column: 'last_name',
      valid: (value) => value === null || isText(value, MAX_NAME_LENGTH),
    },
  },
  // Пары дублей зависят и от имени (contacts/contacts.ts, replaceContactKeys).
  written: (trx, id, ctx) => enqueueDuplicateScan(trx, ctx.projectId, [{ entity: 'contact', id }]),
})

/** Поля отмены изменений ключа: в общий реестр приложения (bulk-undo/registry.ts). */
export const KEY_FIELD_UNDO_PARTS: readonly UndoHandlerPart[] = [
  DEAL_FIELDS_UNDO_PART,
  CONTACT_FIELDS_UNDO_PART,
]
