import { beforeCommit, type Database } from '@alpi/db'
import { CHANGED_FIELDS, type EventType, MAX_CHANGED_FIELDS } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import type { ChangeAuthor, ChangeLogEntity, FieldChange } from '../change-log/record.ts'
import { emitEvents, type NewEvent } from './emit.ts'
import {
  type EditedRecord,
  type PendingEvents,
  pendingEvents,
  type RecordEdit,
  takePendingEvents,
} from './pending.ts'

// События об изменении сделок, контактов, организаций и текста заметок (тикет
// crm-integrations-api/32): `<запись>.updated` со списком полей без значений, `.trashed` и
// `.restored`. Выводятся из истории изменений в одном месте — recordChanges
// (change-log/record.ts): через неё идёт каждая правка этих записей, каким бы путём она ни пришла,
// — карточка, ключ API, приём регистраций, массовые действия, передача записей, слияние и его
// отмена, откат. Кто пишет мимо истории (загрузка и сверка Pipedrive, тестовые данные), тот и
// событий не даёт; окончательная очистка корзины по сроку автора не имеет — и событий тоже.
//
// Одна правка — одно событие: изменения копятся до конца транзакции и пишутся последним, перед
// фиксацией (beforeCommit). Тогда видно, что действительно осталось:
// - правка точки сохранения, которая откатилась, исчезла вместе со строкой истории;
// - поле, вернувшееся к прежнему значению, не изменилось;
// - запись, созданная или слитая этой же транзакцией, описана своим событием;
// - запись в корзине и скрытая слиянием для сервиса не меняются: о них скажет `.restored`.
// Запрос каждого вида — один на транзакцию, а не на запись: порция массовой операции из 100 записей
// платит за события столько же запросов, сколько правка одной.

const RECORDS = ['deal', 'contact', 'organization', 'note'] as const
type RecordEntity = (typeof RECORDS)[number]

const isRecord = (type: ChangeLogEntity): type is RecordEntity =>
  (RECORDS as readonly string[]).includes(type)

/** Начало имени пользовательского поля в истории: `custom.<код>` (fields/values.ts). */
const CUSTOM = 'custom.'

/** Как поле истории называется в ответе API, если иначе (deals/labels.ts). */
const API_NAMES: Partial<Record<string, string>> = { labels: 'labelIds' }

/**
 * Поля истории, которых в `changed_fields` нет: у них своё событие (events/deal-events.ts,
 * корзина, слияние) или это служебная отметка. Проверяет полноту record-events.test.ts: каждое
 * поле, которое пишет история записи, — либо здесь, либо в CHANGED_FIELDS.
 */
export const OWN_EVENT_FIELDS: Record<RecordEntity, readonly string[]> = {
  deal: [
    'pipelineId',
    'stageId',
    'status',
    'ownerId',
    'archivedAt',
    'deletedAt',
    'mergedDealId',
    'mergedIntoId',
    'created',
    'deleted',
  ],
  contact: ['deletedAt', 'mergedContactId', 'mergedIntoId', 'notDuplicateOf', 'deleted'],
  organization: ['deletedAt', 'deleted'],
  note: ['deletedAt', 'updatedAt', 'deleted'],
}

/** Меняются вместе с итогом сделки: рядом с won, lost и reopened не повторяются. */
const STATUS_FIELDS = ['wonAt', 'lostAt', 'lostReasonId', 'lostReasonText', 'lostComment']

type NetChanges = Map<string, { before: unknown; after: unknown }>

/** Изменившееся за все правки: первое «было» и последнее «стало» поля; одинаковых нет. */
export function netChanges(edits: readonly Pick<RecordEdit, 'changes'>[]): NetChanges {
  const net: NetChanges = new Map()
  for (const { changes } of edits) {
    for (const { field, before, after } of changes) {
      net.set(field, {
        before: net.has(field) ? net.get(field)?.before : (before ?? null),
        after: after ?? null,
      })
    }
  }
  for (const [field, { before, after }] of net) {
    if (JSON.stringify(before) === JSON.stringify(after)) net.delete(field)
  }
  return net
}

/**
 * Поля для `changed_fields`: имена как в ответе API, по порядку каталога, и коды пользовательских
 * полей. Поле со своим событием и неизвестное каталогу — нет.
 */
export function changedFields(
  entity: RecordEntity,
  net: NetChanges,
): { names: string[]; codes: string[] } {
  const skipped = new Set(OWN_EVENT_FIELDS[entity])
  if (entity === 'deal' && net.has('status')) {
    for (const field of STATUS_FIELDS) skipped.add(field)
  }
  // Появление отметки «возможный дубль» — contact.possible_duplicate; снятие — изменение поля.
  if (net.get('possibleDuplicate')?.after === true) skipped.add('possibleDuplicate')
  const changed = [...net.keys()].filter((field) => !skipped.has(field))
  const names = new Set(changed.map((field) => API_NAMES[field] ?? field))
  const known: readonly string[] = CHANGED_FIELDS[`${entity}_fields`]
  return {
    names: known.filter((name) => names.has(name)),
    codes: changed.flatMap((field) =>
      field.startsWith(CUSTOM) ? [field.slice(CUSTOM.length)] : [],
    ),
  }
}

/**
 * Запоминает изменения записи `entity`, уже записанные в историю строкой `logId`: события о них —
 * в конце транзакции `author.db`. Без автора (очистка корзины по сроку) событий нет, как и у
 * остальных видов истории: у задачи — свои (events/task-events.ts).
 */
export function collectChanges(
  author: ChangeAuthor,
  entity: { type: ChangeLogEntity; id: string },
  changes: readonly FieldChange[],
  logId: string,
): void {
  if (!isRecord(entity.type)) return
  if (!author.actorId && !author.actorApiKeyId && !author.actorIntakeSourceId) return
  const { db } = author
  const { records } = pendingEvents(db)
  if (records.size === 0) beforeCommit(db, () => emitRecordEvents(db))
  const id = entity.id.toLowerCase()
  const key = `${entity.type}:${id}`
  const record: EditedRecord = records.get(key) ?? { entity: entity.type, id, author, edits: [] }
  record.author = author
  record.edits.push({ logId, changes })
  records.set(key, record)
}

/** Правленая запись: что с ней случилось за транзакцию. */
type Edited = EditedRecord<RecordEntity> & { net: NetChanges }

/**
 * Пишет события собранных изменений транзакции `db`: сама идёт перед фиксацией. Раньше её зовёт
 * только конец отката — чтобы `operation.undone` был после событий возвращённых записей.
 */
export async function emitRecordEvents(db: Kysely<Database>): Promise<void> {
  const pending = takePendingEvents(db)
  if (pending.records.size === 0) return
  const edited = await survived(db, pending)
  const covered = await coveredIds(db, pending)
  const events: { record: Edited; kind: 'trashed' | 'restored' | 'updated' }[] = []
  for (const record of edited) {
    // Корзину заметки пишет trash/attached.ts: откат кладёт туда и без строки истории.
    const trash = record.entity === 'note' ? undefined : record.net.get('deletedAt')
    if (trash && trash.before === null) events.push({ record, kind: 'trashed' })
    else if (trash && trash.after === null) events.push({ record, kind: 'restored' })
    else if (!covered.has(record.id)) events.push({ record, kind: 'updated' })
  }
  const updated = events.flatMap(({ record, kind }) => (kind === 'updated' ? [record] : []))
  const visible = await visibleRecords(db, updated)
  const fieldIds = await customFieldIds(db, updated)
  const rows = events.flatMap(({ record, kind }): NewEvent[] => {
    const { author, entity, id, net } = record
    if (kind !== 'updated') {
      const type = `${entity}.${kind}` as EventType
      return [{ author, type, facts: { [`${entity}_id`]: id } }]
    }
    const targets = visible.get(id)
    if (!targets) return []
    const { names, codes } = changedFields(entity, net)
    const custom = codes.flatMap((code) => fieldIds.get(`${entity}:${code}`) ?? [])
    const fields = [...names, ...custom]
    if (fields.length === 0) return []
    return [
      {
        author,
        type: `${entity}.updated`,
        facts: {
          [`${entity}_id`]: id,
          ...targets,
          changed_fields: fields.length > MAX_CHANGED_FIELDS ? null : fields,
        },
      },
    ]
  })
  await emitEvents(db, rows)
}

/** Записи с действительно оставшимися изменениями: строки истории на месте, значения другие. */
async function survived(db: Kysely<Database>, { records }: PendingEvents): Promise<Edited[]> {
  const all = [...records.values()] as EditedRecord<RecordEntity>[]
  const logIds = all.flatMap(({ edits }) => edits.map(({ logId }) => logId))
  const { rows } = await sql<{ id: string }>`
    select id from change_log where id = any(${logIds}::uuid[])
  `.execute(db)
  const alive = new Set(rows.map((row) => row.id))
  return all.flatMap((record) => {
    const net = netChanges(record.edits.filter(({ logId }) => alive.has(logId)))
    return net.size > 0 ? [{ ...record, net }] : []
  })
}

/** Записи, о которых эта транзакция уже написала своё событие, — если оно не откатилось. */
async function coveredIds(
  db: Kysely<Database>,
  { covering }: PendingEvents,
): Promise<ReadonlySet<string>> {
  if (covering.length === 0) return new Set()
  const { rows } = await sql<{ id: string }>`
    select id from webhook_event where id = any(${covering.map((event) => event.eventId)}::text[])
  `.execute(db)
  const alive = new Set(rows.map((row) => row.id))
  return new Set(
    covering.flatMap(({ eventId, recordIds }) =>
      alive.has(eventId) ? recordIds.map((id) => id.toLowerCase()) : [],
    ),
  )
}

const idsOf = (records: readonly Edited[], entity: RecordEntity) =>
  records.flatMap((record) => (record.entity === entity ? [record.id] : []))

/** Записи, видимые сервису: не в корзине и не скрыты слиянием; у заметки — к чему прикреплена. */
async function visibleRecords(
  db: Kysely<Database>,
  records: readonly Edited[],
): Promise<Map<string, Record<string, string | null>>> {
  const visible = new Map<string, Record<string, string | null>>()
  for (const entity of ['deal', 'contact'] as const) {
    const ids = idsOf(records, entity)
    if (ids.length === 0) continue
    const rows = await db
      .selectFrom(entity)
      .select('id')
      .where('id', 'in', ids)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .execute()
    for (const { id } of rows) visible.set(id, {})
  }
  const organizations = idsOf(records, 'organization')
  if (organizations.length > 0) {
    const rows = await db
      .selectFrom('organization')
      .select('id')
      .where('id', 'in', organizations)
      .where('deleted_at', 'is', null)
      .execute()
    for (const { id } of rows) visible.set(id, {})
  }
  const notes = idsOf(records, 'note')
  if (notes.length > 0) {
    const rows = await db
      .selectFrom('note')
      .select(['id', 'deal_id', 'contact_id', 'organization_id'])
      .where('id', 'in', notes)
      .where('deleted_at', 'is', null)
      .execute()
    for (const { id, ...targets } of rows) visible.set(id, targets)
  }
  return visible
}

/** id изменённых пользовательских полей: `<запись>:<код>` → id. Удалённого поля нет. */
async function customFieldIds(
  db: Kysely<Database>,
  records: readonly Edited[],
): Promise<Map<string, string>> {
  const codes = new Set(records.flatMap(({ entity, net }) => changedFields(entity, net).codes))
  if (codes.size === 0) return new Map()
  const rows = await db
    .selectFrom('field_definition')
    .select(['id', 'entity', 'code'])
    .where('code', 'in', [...codes])
    .execute()
  return new Map(rows.map(({ id, entity, code }) => [`${entity}:${code}`, id]))
}
