import type { Database } from '@alpi/db'
import type { UndoLaterEdit } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { removeLine } from '../../deals/lines.ts'
import type { DealContext } from '../../deals/store.ts'
import { ENTITY_COLUMN, ENTITY_TYPES, type EntityType } from '../../timeline/entity.ts'
import { type AttachedType, trashAttached } from '../../trash/attached.ts'
import {
  CONTACT_UNDO_BASE,
  DEAL_UNDO_BASE,
  ORGANIZATION_UNDO_BASE,
  refused,
} from '../undo/records.ts'
import {
  type UndoContext,
  type UndoEntityHandler,
  type UndoHandlerPart,
  type UndoPurpose,
  type UndoRecordState,
  UndoRefusal,
} from '../undo/registry.ts'

// Части обработчиков движка отката для отката ключа за период (тикет crm-history/05;
// .scratch/crm-history/spec.md, «Как идёт откат», «Откат изменений ключа за период»; пункты 2,
// 13 решений владельца). Движок (history/undo/engine.ts) сам решает, что созданное операциями
// ключа убрать, а что не трогать; части дают ему виды записей, которых нет в основе
// (undo/records.ts):
//
// - заметка и файл — в корзину тикета 02 (trash/attached.ts); право — право на запись, к которой
//   они прикреплены, для того же действия (убрать — «удалять», как удаление чужой заметки);
// - строка товаров — удаляется, как удаление строки руками (deals/lines.ts, removeLine): с
//   историей `products` сделки от имени того, кто откатывает; право — «сделки: изменять» и
//   охват сделки; правка человеком — строка истории `products` этой сделки с его авторством
//   (решено без владельца — подтвердить);
// - сделка — правка человеком после создания сверх её строк истории: заметка или файл,
//   добавленные человеком (строки товаров — уже строки истории `products` сделки).
//
// Заметку, созданную ключом, человек править не может: менять заметку может только её автор
// (notes/notes.ts, ownedBy), а автор здесь — ключ. Поэтому правки человеком у заметки не ищутся
// (правило «текст правили по сессии после создания» — решено без владельца, подтвердить).
//
// Блокировки — как у маршрутов: строка записи (сделки, контакта, организации) до строки
// заметки, файла или строки товаров (notes/notes.ts, ownNote; слияние держит записи FOR UPDATE и
// переносит их вложения) — иначе откат и слияние могли бы сцепиться (40P01).

/** Основа записи, к которой прикреплены заметка и файл: её право и охват. */
const PARENT_BASE: Record<EntityType, UndoHandlerPart> = {
  deal: DEAL_UNDO_BASE,
  contact: CONTACT_UNDO_BASE,
  organization: ORGANIZATION_UNDO_BASE,
}

/** Заметка, файл или строка товаров и запись, к которой они прикреплены. */
interface AttachedRow {
  id: string
  parent: { type: EntityType; id: string } | null
}

async function attachedRows(
  trx: Transaction<Database>,
  table: AttachedType,
  ids: readonly string[],
): Promise<AttachedRow[]> {
  // Столбцы у note и file одинаковые: тип запроса — по note.
  const rows = await trx
    .selectFrom(table as 'note')
    .select(['id', 'deal_id', 'contact_id', 'organization_id'])
    .where('id', 'in', [...ids])
    .execute()
  return rows.map((row) => {
    const type = ENTITY_TYPES.find((t) => row[ENTITY_COLUMN[t]] !== null)
    return { id: row.id, parent: type ? { type, id: row[ENTITY_COLUMN[type]] ?? '' } : null }
  })
}

/** Заблокировать записи `parents` (FOR SHARE) — до строк их вложений. */
async function lockParents(
  trx: Transaction<Database>,
  parents: readonly AttachedRow['parent'][],
): Promise<void> {
  for (const type of ENTITY_TYPES) {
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
      for (const type of ENTITY_TYPES) {
        const own = rows.filter((r) => r.parent?.type === type)
        const parents = await parentScope(trx, type, own, ctx, purpose)
        for (const row of own) if (row.parent && parents.has(row.parent.id)) allowed.add(row.id)
      }
      return allowed
    },
    async trash(trx, id, ctx) {
      if (!(await trashAttached(trx, table, id, ctx.actorId))) throw new UndoRefusal(notFound)
    },
  }
}

/** Какие записи вида `type` из `rows` откатывающий может менять для `purpose`. */
async function parentScope(
  trx: Transaction<Database>,
  type: EntityType,
  rows: readonly AttachedRow[],
  ctx: UndoContext,
  purpose: UndoPurpose,
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(rows.flatMap((r) => (r.parent ? [r.parent.id] : [])))]
  const inScope = PARENT_BASE[type].inScope as UndoEntityHandler['inScope']
  return ids.length === 0 ? new Set() : inScope(trx, ids, ctx, purpose)
}

export const NOTE_UNDO_BASE: UndoHandlerPart = {
  ...attachedBase('note', 'NOTE_NOT_FOUND'),
  // Правку и удаление заметки ключом не вернуть (прежний текст не хранится): запись целиком.
  wholeRecord: true,
}

export const FILE_UNDO_BASE: UndoHandlerPart = attachedBase('file', 'FILE_NOT_FOUND')

/** Строки товаров `ids` и их сделки. */
function lineRows(trx: Transaction<Database>, ids: readonly string[]) {
  return trx
    .selectFrom('deal_product')
    .select(['id', 'deal_id'])
    .where('id', 'in', [...ids])
}

/** Контекст функций сделок от имени того, кто откатывает (как undo/records.ts). */
function dealContext(trx: Transaction<Database>, ctx: UndoContext): DealContext {
  const { permissions } = ctx.access
  return {
    db: trx,
    projectId: ctx.projectId,
    actorId: ctx.actorId,
    permissions,
    scope: permissions.scopes.deals,
    viewer: ctx.viewer,
  }
}

/** Самая поздняя строка истории `products` сделки `dealId` от человека после `since`. */
async function humanLinesEdit(
  trx: Transaction<Database>,
  dealId: string,
  since: Date,
): Promise<UndoLaterEdit | null> {
  // «После» — по времени вставки строки истории, как у движка (engine.ts, planGroup).
  const { rows } = await sql<{ at: Date; actor_id: string }>`
    select coalesce(recorded_at, occurred_at) as at, actor_id
    from change_log
    where entity_type = 'deal' and entity_id = ${dealId} and field = 'products'
      and actor_id is not null and operation_id is null
      and coalesce(recorded_at, occurred_at) > ${since}
    order by coalesce(recorded_at, occurred_at) desc
    limit 1
  `.execute(trx)
  const row = rows[0]
  return row
    ? {
        at: new Date(row.at).toISOString(),
        actorId: row.actor_id,
        apiKeyId: null,
        intakeSourceId: null,
      }
    : null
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
  async trash(trx, id, ctx) {
    const line = await lineRows(trx, [id]).executeTakeFirst()
    if (!line) throw new UndoRefusal('LINE_NOT_FOUND')
    refused(await removeLine(dealContext(trx, ctx), line.deal_id, id))
  },
  async humanEditAfter(trx, id, since) {
    const line = await lineRows(trx, [id]).executeTakeFirst()
    return line ? humanLinesEdit(trx, line.deal_id, since) : null
  },
}

/**
 * Сделка: самая поздняя заметка или файл, добавленные к ней человеком (автор-пользователь, не
 * созданные операцией — массовой, ключа, откатом). Без отсечки по времени: вложение к сделке,
 * созданной операцией, появилось только после неё, даже если его транзакция началась раньше.
 */
export const DEAL_HUMAN_EDITS: UndoHandlerPart = {
  entityType: 'deal',
  async humanEditAfter(trx, id) {
    const { rows } = await sql<{ at: Date; actor_id: string }>`
      select a.created_at as at, a.author_id as actor_id
      from (
        select 'note' as kind, id, created_at, author_id from note
          where deal_id = ${id} and author_id is not null
        union all
        select 'file' as kind, id, created_at, author_id from file where deal_id = ${id}
      ) a
      where not exists (
        select 1 from history_operation_created h
        where h.entity_type = a.kind and h.entity_id = a.id
      )
      order by a.created_at desc
      limit 1
    `.execute(trx)
    const row = rows[0]
    return row
      ? {
          at: new Date(row.at).toISOString(),
          actorId: row.actor_id,
          apiKeyId: null,
          intakeSourceId: null,
        }
      : null
  },
}

/** Части отката ключа за период: в общий реестр приложения (bulk-undo/registry.ts). */
export const KEY_UNDO_PARTS: readonly UndoHandlerPart[] = [
  NOTE_UNDO_BASE,
  FILE_UNDO_BASE,
  DEAL_PRODUCT_UNDO_BASE,
  DEAL_HUMAN_EDITS,
]
