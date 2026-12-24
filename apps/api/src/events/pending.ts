import type { Database } from '@alpi/db'
import type { EventType } from '@alpi/shared'
import type { Kysely } from 'kysely'
import type { ChangeAuthor, FieldChange } from '../change-log/record.ts'

// Что собрано в текущей транзакции проекта для событий об изменении записей (тикет
// crm-integrations-api/32): изменения из истории (record-events.ts) и записанные события, которые
// уже описывают запись целиком (emit.ts). Отдельный модуль: им пользуются оба.
//
// Точка сохранения могла откатиться (порция массовой операции, повтор занятой записи), и собранное
// в ней — вместе с ней: поэтому у каждого изменения и события — id его строки в базе, а
// record-events.ts перед записью событий проверяет, что строка осталась.

/** Записи, события о которых выводятся из истории изменений. */
export type RecordEntity = 'deal' | 'contact' | 'organization' | 'note'

/** Правка записи: одна запись истории (recordChanges). */
export interface RecordEdit {
  /** Строка change_log этой правки. */
  logId: string
  changes: readonly FieldChange[]
}

/** Правки одной записи за транзакцию, по порядку. */
export interface EditedRecord {
  entity: RecordEntity
  id: string
  /** Автор последней правки. */
  author: ChangeAuthor
  edits: RecordEdit[]
}

export interface PendingEvents {
  /** По ключу «вид:id». */
  records: Map<string, EditedRecord>
  /** События, рядом с которыми «поля изменились» о тех же записях было бы вторым. */
  covering: { eventId: string; recordIds: readonly string[] }[]
}

const pendingOf = new WeakMap<object, PendingEvents>()

/** Собранное в транзакции `trx`. */
export function pendingEvents(trx: Kysely<Database>): PendingEvents {
  const found = pendingOf.get(trx)
  if (found) return found
  const created: PendingEvents = { records: new Map(), covering: [] }
  pendingOf.set(trx, created)
  return created
}

/** Забирает собранное: дальше в той же транзакции собирается заново. */
export function takePendingEvents(trx: Kysely<Database>): PendingEvents {
  const found = pendingEvents(trx)
  pendingOf.delete(trx)
  return found
}

/** Факты с id записей, которые событие описывает само: созданная, возвращённая, стороны слияния. */
const COVERED_BY: Partial<Record<EventType, readonly string[]>> = {
  'deal.created': ['deal_id'],
  'deal.merged': ['deal_id', 'merged_deal_id'],
  'deal.unmerged': ['deal_id', 'merged_deal_id'],
  'contact.created': ['contact_id'],
  'contact.merged': ['contact_id', 'merged_contact_id'],
  'contact.unmerged': ['contact_id', 'merged_contact_id'],
  'organization.created': ['organization_id'],
  'note.restored': ['note_id'],
}

/** Записи, чьи поля, изменённые той же транзакцией, — часть события `type`. */
export function coveredRecords(type: EventType, facts: object): string[] {
  const values = facts as Record<string, unknown>
  return (COVERED_BY[type] ?? []).flatMap((fact) => {
    const id = values[fact]
    return typeof id === 'string' ? [id] : []
  })
}
