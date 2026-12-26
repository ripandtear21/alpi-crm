import type { Database } from '@alpi/db'
import { can, type UndoLaterEdit } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { type FieldChange, recordChanges } from '../../change-log/record.ts'
import { removeLine } from '../../deals/lines.ts'
import { dealContextOf } from '../../deals/store.ts'
import { FILE_RECORD_COLUMN, FILE_RECORD_TYPES, type FileRecordType } from '../../files/record.ts'
import { editedBy } from '../../notes/edited.ts'
import { noteTextFromInput } from '../../notes/note-text.ts'
import { isoOrNull } from '../../pipelines/directory.ts'
import {
  type AttachedType,
  attachedTask,
  restoreAttached,
  trashAttached,
} from '../../trash/attached.ts'
import { skipWhole } from '../undo/engine.ts'
import {
  CONTACT_UNDO_BASE,
  currentTrash,
  DEAL_UNDO_BASE,
  ORGANIZATION_UNDO_BASE,
  refused,
  tasksInScope,
} from '../undo/records.ts'
import {
  type UndoContext,
  type UndoEntityHandler,
  type UndoHandlerPart,
  type UndoPurpose,
  type UndoRecordState,
  UndoRefusal,
} from '../undo/registry.ts'
import { trashedByOperations } from '../undo/returning.ts'

// Части обработчиков движка отката для отката ключа за период (тикеты crm-history/05, 11;
// .scratch/crm-history/spec.md, «Как идёт откат», «Откат изменений ключа за период»; пункты 2,
// 13 решений владельца и ответ 1 от 2026-12-02). Движок (history/undo/engine.ts) сам решает, что
// созданное операциями ключа убрать, а что не трогать; части дают ему виды записей, которых нет в
// основе (undo/records.ts), и правки созданного сверх его строк истории (editAfter). Правка —
// от любого автора (человек, другой ключ, тот же ключ вне периода, источник регистраций, массовая
// операция, другой откат), кроме откатываемых операций и самого отката:
//
// - заметка и файл — в корзину тикета 02 (trash/attached.ts); право — право на запись, к которой они
//   прикреплены, для того же действия (убрать — «удалять», как удаление чужой заметки). Файл,
//   который ключ убрал в корзину, возвращается, а возвращённый им уходит обратно (тикет
//   crm-integrations-api/30);
// - строка товаров — удаляется, как удаление строки руками (deals/lines.ts, removeLine): с
//   историей `products` сделки от имени того, кто откатывает; право — «сделки: изменять» и
//   охват сделки; правка — строка истории `products` этой сделки (решено без владельца —
//   подтвердить). Сделку потом убрал в корзину сам ключ — строка уходит из неё ещё в корзине,
//   раньше возврата суммы и самой сделки; убрал кто-то другой — TRASHED_AFTER;
// - сделка, контакт, организация — заметка или файл, добавленные к ним после создания (строки
//   товаров сделки — уже строки истории `products`); сделка и контакт — ещё регистрация,
//   привязанная к ним: приём регистраций (intake/process.ts) пишет её без строки истории записи.
//
// Заметку, созданную ключом, меняют сам ключ и человек с правом «удалять» запись (notes/notes.ts,
// ownNote; тикет crm-deals/30); правка после периода — строка истории заметки, её движок видит сам.
//
// Правку и удаление ключом старой заметки (тикеты 12, 13; ответ владельца 2 от 2026-12-02)
// движок откатывает по полям, как у сделок: `text` — текст до первой правки ключом в периоде,
// `deletedAt` — вернуть из корзины, куда её положил ключ. Право — «изменять» запись, к которой
// прикреплена заметка, в охвате (`inScope` с целью `revert`), а вернуть из корзины — ещё
// «корзина: изменять», как маршрут `…/notes/:noteId/restore` (решено без владельца —
// подтвердить). Изменения отката — в историю заметки от имени того, кто откатывает (операцию
// отката ставит триггер базы).
//
// Блокировки — как у маршрутов: строка записи (сделки, контакта, организации) до строки
// заметки, файла или строки товаров (notes/notes.ts, ownNote; слияние держит записи FOR UPDATE и
// переносит их вложения) — иначе откат и слияние могли бы сцепиться (40P01).

/** Право и охват записи, к которой прикреплены заметка и файл (к задаче — только файл). */
const PARENT_SCOPE: Record<FileRecordType, UndoHandlerPart['inScope']> = {
  deal: DEAL_UNDO_BASE.inScope,
  contact: CONTACT_UNDO_BASE.inScope,
  organization: ORGANIZATION_UNDO_BASE.inScope,
  task: tasksInScope,
}

/** Заметка, файл или строка товаров и запись, к которой они прикреплены. */
interface AttachedRow {
  id: string
  parent: { type: FileRecordType; id: string } | null
}

async function attachedRows(
  trx: Transaction<Database>,
  table: AttachedType,
  ids: readonly string[],
): Promise<AttachedRow[]> {
  // Столбцы у note и file одинаковые, кроме задачи файла: тип запроса — по note.
  const rows = await trx
    .selectFrom(table as 'note')
    .select(['id', 'deal_id', 'contact_id', 'organization_id'])
    .select(attachedTask(table))
    .where('id', 'in', [...ids])
    .execute()
  return rows.map((row) => {
    const type = FILE_RECORD_TYPES.find((t) => row[FILE_RECORD_COLUMN[t]] !== null)
    return { id: row.id, parent: type ? { type, id: row[FILE_RECORD_COLUMN[type]] ?? '' } : null }
  })
}

/** Заблокировать записи `parents` (FOR SHARE) — до строк их вложений. */
async function lockParents(
  trx: Transaction<Database>,
  parents: readonly AttachedRow['parent'][],
): Promise<void> {
  for (const type of FILE_RECORD_TYPES) {
    const ids = [...new Set(parents.flatMap((p) => (p?.type === type ? [p.id] : [])))]
    if (ids.length > 0) {
      await trx.selectFrom(type).select('id').where('id', 'in', ids).forShare().execute()
    }
  }
}

/** Основа заметки или файла: состояние (корзина тикета 02), право по записи, «в корзину». */
function attachedBase(table: AttachedType, notFound: string): UndoHandlerPart {
  return {
    entityType: table,
    async states(trx, ids, { lock }) {
      if (ids.length === 0) return new Map()
      if (lock)
        await lockParents(
          trx,
          (await attachedRows(trx, table, ids)).map((r) => r.parent),
        )
      const query = trx
        .selectFrom(table as 'note')
        .select(['id', 'deleted_at'])
        .where('id', 'in', [...ids])
      const rows = await (lock ? query.forUpdate() : query).execute()
      return new Map(
        rows.map((row): [string, UndoRecordState] => [
          row.id,
          row.deleted_at === null ? { kind: 'live' } : { kind: 'trashed' },
        ]),
      )
    },
    async inScope(trx, ids, ctx, purpose) {
      if (ids.length === 0) return new Set()
      const rows = await attachedRows(trx, table, ids)
      const allowed = new Set<string>()
      for (const type of FILE_RECORD_TYPES) {
        const own = rows.filter((r) => r.parent?.type === type)
        const parents = await parentScope(trx, type, own, ctx, purpose)
        for (const row of own) if (row.parent && parents.has(row.parent.id)) allowed.add(row.id)
      }
      return allowed
    },
    async trash(trx, id, ctx) {
      if (!(await trashAttached(trx, table, id, ctx))) throw new UndoRefusal(notFound)
    },
  }
}

/** Какие записи вида `type` из `rows` откатывающий может менять для `purpose`. */
async function parentScope(
  trx: Transaction<Database>,
  type: FileRecordType,
  rows: readonly AttachedRow[],
  ctx: UndoContext,
  purpose: UndoPurpose,
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(rows.flatMap((r) => (r.parent ? [r.parent.id] : [])))]
  const inScope = PARENT_SCOPE[type] as UndoEntityHandler['inScope']
  return ids.length === 0 ? new Set() : inScope(trx, ids, ctx, purpose)
}

/**
 * Вернуть заметку или файл из корзины: право — «корзина: изменять», как у маршрута `…/restore`.
 * Ответ — строка истории для вызывающего.
 */
async function untrashAttached(
  trx: Transaction<Database>,
  table: AttachedType,
  id: string,
  deletedAt: Date | string,
  ctx: UndoContext,
): Promise<FieldChange> {
  if (!can(ctx.access.permissions, 'trash', 'edit')) throw new UndoRefusal('PERMISSION_DENIED')
  await restoreAttached(trx, table, id, ctx)
  return { field: 'deletedAt', before: new Date(deletedAt).toISOString(), after: null }
}

/**
 * Заметка: основа вложения и поля истории тикета 12 — `text` (прежний текст) и `deletedAt`
 * (корзина, куда её положил ключ). Право — «изменять» запись, к которой она прикреплена
 * (`inScope` с целью `revert`); вернуть из корзины — ещё «корзина: изменять», как маршрут
 * `…/notes/:noteId/restore`.
 */
export const NOTE_UNDO_BASE: UndoHandlerPart = {
  ...attachedBase('note', 'NOTE_NOT_FOUND'),
  fields: new Set(['deletedAt', 'text']),
  async current(trx, ids) {
    const rows = await trx
      .selectFrom('note')
      .select(['id', 'text', 'deleted_at'])
      .where('id', 'in', [...ids])
      .execute()
    return new Map(
      rows.map((row) => [
        row.id,
        new Map([
          ['text', row.text],
          ['deletedAt', isoOrNull(row.deleted_at)],
        ]),
      ]),
    )
  },
  async revert(trx, id, values, ctx) {
    const author = { db: trx, projectId: ctx.projectId, actorId: ctx.actorId }
    // Сначала корзина, потом текст: заметка, которую ключ переписал и удалил, возвращается целиком.
    const ordered = [...values].sort(
      (a, b) => Number(a.field !== 'deletedAt') - Number(b.field !== 'deletedAt'),
    )
    for (const { field, value } of ordered) {
      // Строка заметки заблокирована планом (states, FOR UPDATE).
      const note = await trx
        .selectFrom('note')
        .select(['text', 'deleted_at'])
        .where('id', '=', id)
        .executeTakeFirst()
      if (!note) throw new UndoRefusal('NOTE_NOT_FOUND')
      if (field === 'text') {
        // note.text — очищенный HTML (тикет crm-pipedrive-look/45). Прежний текст из истории
        // проходит ту же цепочку, что запись заметки (noteTextFromInput: пределы длины и
        // вложенности, одна очистка, картинки проекта): строки истории до миграции 0057 —
        // простой текст, а строка могла попасть в базу и мимо API. Не годится — INVALID_VALUE.
        const text = await noteTextFromInput(trx, ctx.projectId, value)
        if (text === null) throw new UndoRefusal('INVALID_VALUE')
        if (note.text === text) continue
        await trx
          .updateTable('note')
          .set({ text, updated_at: new Date(), ...editedBy(author) })
          .where('id', '=', id)
          .execute()
        await recordChanges(author, { type: 'note', id }, [
          { field: 'text', before: note.text, after: text },
        ])
      } else if (field === 'deletedAt') {
        // Ключ заметку только кладёт в корзину (null → время); вернуть из корзины может лишь
        // человек, а его правки откатом ключа не откатываются.
        if (value !== null) throw new UndoRefusal('INVALID_VALUE')
        if (note.deleted_at === null) continue
        const change = await untrashAttached(trx, 'note', id, note.deleted_at, ctx)
        await recordChanges(author, { type: 'note', id }, [change])
      } else {
        throw new Error(`откат заметки: поле ${field} без обработчика`)
      }
    }
  },
}

const FILE_BASE = attachedBase('file', 'FILE_NOT_FOUND')

/**
 * Файл: основа вложения и `deletedAt` в обе стороны (тикет crm-integrations-api/30) — ключ и убирает
 * файлы в корзину, и возвращает. Обратно в корзину — с правом «удалять» запись файла.
 */
export const FILE_UNDO_BASE: UndoHandlerPart = {
  ...FILE_BASE,
  fields: new Set(['deletedAt']),
  current: currentTrash('file'),
  async revert(trx, id, values, ctx) {
    const author = { db: trx, projectId: ctx.projectId, actorId: ctx.actorId }
    for (const { value } of values) {
      const file = await trx
        .selectFrom('file')
        .select('deleted_at')
        .where('id', '=', id)
        .executeTakeFirst()
      if (!file) throw new UndoRefusal('FILE_NOT_FOUND')
      if ((file.deleted_at === null) === (value === null)) continue
      if (file.deleted_at !== null) {
        const change = await untrashAttached(trx, 'file', id, file.deleted_at, ctx)
        await recordChanges(author, { type: 'file', id }, [change])
        continue
      }
      if (!(await FILE_BASE.inScope?.(trx, [id], ctx, 'trash'))?.has(id)) {
        throw new UndoRefusal('PERMISSION_DENIED')
      }
      const deletedAt = await trashAttached(trx, 'file', id, ctx)
      await recordChanges(author, { type: 'file', id }, [
        { field: 'deletedAt', before: null, after: deletedAt?.toISOString() },
      ])
    }
  },
}

/** Строки товаров `ids` и их сделки. */
function lineRows(trx: Transaction<Database>, ids: readonly string[]) {
  return trx
    .selectFrom('deal_product')
    .select(['deal_product.id', 'deal_product.deal_id'])
    .where(sql<boolean>`deal_product.id = any(${[...ids]}::uuid[])`)
}

/** Правка из запроса: время и автор — пользователь, ключ API или источник регистраций. */
interface EditRow {
  at: Date
  actor_id: string | null
  api_key_id: string | null
  intake_source_id: string | null
}

const laterEdit = (row: EditRow | undefined): UndoLaterEdit | null =>
  row
    ? {
        at: new Date(row.at).toISOString(),
        actorId: row.actor_id,
        apiKeyId: row.api_key_id,
        intakeSourceId: row.intake_source_id,
      }
    : null

/** Операция `column` — не из `operationIds` (null — правка вне операции: по сессии, приём). */
const notAmong = (column: string, operationIds: readonly string[]) =>
  sql<boolean>`(${sql.ref(column)} is null or not ${sql.ref(column)} = any(${[...operationIds]}::uuid[]))`

/**
 * Самая поздняя строка истории `products` сделки `dealId` после `since` от любого автора, кроме
 * операций `operationIds`.
 */
async function linesEdit(
  trx: Transaction<Database>,
  dealId: string,
  since: Date,
  operationIds: readonly string[],
): Promise<UndoLaterEdit | null> {
  // «После» — по времени вставки строки истории, как у движка (engine.ts, planGroup).
  const { rows } = await sql<EditRow>`
    select coalesce(recorded_at, occurred_at) as at, actor_id,
      actor_api_key_id as api_key_id, actor_intake_source_id as intake_source_id
    from change_log
    where entity_type = 'deal' and entity_id = ${dealId} and field = 'products'
      and ${notAmong('operation_id', operationIds)}
      and coalesce(recorded_at, occurred_at) > ${since}
    order by coalesce(recorded_at, occurred_at) desc
    limit 1
  `.execute(trx)
  return laterEdit(rows[0])
}

export const DEAL_PRODUCT_UNDO_BASE: UndoHandlerPart = {
  entityType: 'deal_product',
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    if (lock) {
      // Сделка — до строки (FOR UPDATE, как writableDeal в removeLine).
      const dealIds = [...new Set((await lineRows(trx, ids).execute()).map((r) => r.deal_id))]
      if (dealIds.length > 0) {
        await trx.selectFrom('deal').select('id').where('id', 'in', dealIds).forUpdate().execute()
      }
    }
    const query = lineRows(trx, ids)
    const rows = await (lock ? query.forUpdate() : query).execute()
    return new Map(rows.map((row): [string, UndoRecordState] => [row.id, { kind: 'live' }]))
  },
  async inScope(trx, ids, ctx) {
    // Строку меняют с правом «сделки: изменять» в охвате сделки — и добавить, и удалить
    // (deals/lines.ts): для обеих целей право на сделку `revert`.
    if (ids.length === 0) return new Set()
    const rows = await lineRows(trx, ids).execute()
    const inScope = DEAL_UNDO_BASE.inScope as UndoEntityHandler['inScope']
    const deals = await inScope(trx, [...new Set(rows.map((r) => r.deal_id))], ctx, 'revert')
    return new Set(rows.filter((r) => deals.has(r.deal_id)).map((r) => r.id))
  },
  async settle(trx, plans, operationIds) {
    const ids = plans.flatMap((p) => (p.action.kind === 'trash' ? [p.ref.entityId] : []))
    if (ids.length === 0) return [...plans]
    const lines = await lineRows(trx, ids)
      .innerJoin('deal', 'deal.id', 'deal_product.deal_id')
      .where('deal.deleted_at', 'is not', null)
      .execute()
    const own = await trashedByOperations(
      trx,
      'deal',
      lines.map((line) => line.deal_id),
      operationIds,
    )
    const closed = new Set(lines.flatMap((line) => (own.has(line.deal_id) ? [] : [line.id])))
    return plans.map((plan) =>
      closed.has(plan.ref.entityId)
        ? {
            ref: plan.ref,
            items: [skipWhole(plan.ref, 'TRASHED_AFTER')],
            action: { kind: 'none' },
          }
        : plan,
    )
  },
  async trash(trx, id, ctx) {
    const line = await lineRows(trx, [id]).executeTakeFirst()
    if (!line) throw new UndoRefusal('LINE_NOT_FOUND')
    refused(await removeLine(dealContextOf(trx, ctx), line.deal_id, id, { inTrash: true }))
  },
  async editAfter(trx, id, since, operationIds) {
    const line = await lineRows(trx, [id]).executeTakeFirst()
    return line ? linesEdit(trx, line.deal_id, since, operationIds) : null
  },
}

/**
 * Записи вида `type` — самая поздняя правка сверх её строк истории: заметка или файл, добавленные
 * к ней кем угодно, кроме операций `operationIds` (их созданное — в history_operation_created), и
 * у сделки и контакта — привязанная к ним регистрация (приём регистраций пишет её без строки
 * истории записи и без операции). Без отсечки по времени: вложение к записи, созданной операцией,
 * появилось только после неё, даже если его транзакция началась раньше; перенесённое слиянием —
 * тоже чужое. У задачи — только файлы (тикет crm-pipedrive-sync/46).
 */
function attachedEdits(type: FileRecordType): UndoHandlerPart {
  const column = FILE_RECORD_COLUMN[type]
  return {
    entityType: type,
    async editAfter(trx, id, _since, operationIds) {
      const ops = sql`${[...operationIds]}::uuid[]`
      const notCreatedBy = (kind: AttachedType, alias: string) => sql`not exists (
        select 1 from history_operation_created h
        where h.entity_type = ${kind} and h.entity_id = ${sql.ref(`${alias}.id`)}
          and h.operation_id = any(${ops})
      )`
      const notes =
        type === 'task'
          ? sql``
          : sql`select n.created_at as at, n.author_id::text as actor_id,
              n.author_api_key_id::text as api_key_id, null::text as intake_source_id
            from note n
            where ${sql.ref(`n.${column}`)} = ${id} and ${notCreatedBy('note', 'n')}
            union all`
      // Регистрации — только у сделки и контакта: у организации и задачи их нет.
      const registrations =
        type === 'organization' || type === 'task'
          ? sql``
          : sql`union all
            select r.created_at, null, null, r.intake_source_id::text
            from registration r where ${sql.ref(`r.${column}`)} = ${id}`
      const { rows } = await sql<EditRow>`
        select a.at, a.actor_id, a.api_key_id, a.intake_source_id
        from (
          ${notes}
          select f.created_at as at, f.author_id::text as actor_id,
            f.author_api_key_id::text as api_key_id, null::text as intake_source_id
          from file f
          where ${sql.ref(`f.${column}`)} = ${id} and ${notCreatedBy('file', 'f')}
          ${registrations}
        ) a
        order by a.at desc
        limit 1
      `.execute(trx)
      return laterEdit(rows[0])
    },
  }
}

/** Части отката ключа за период: в общий реестр приложения (bulk-undo/registry.ts). */
export const KEY_UNDO_PARTS: readonly UndoHandlerPart[] = [
  NOTE_UNDO_BASE,
  FILE_UNDO_BASE,
  DEAL_PRODUCT_UNDO_BASE,
  ...FILE_RECORD_TYPES.map(attachedEdits),
]
