import type { Database } from '@alpi/db'
import { can } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { type ContactContext, restoreContact, trashContact } from '../../contacts/contacts.ts'
import { contactScopePredicate } from '../../contacts/scope.ts'
import { restoreDeal, trashDeal } from '../../deals/deals.ts'
import { DEAL_CONTACT_DEPENDENTS } from '../../deals/dependents.ts'
import { dealColumns, dealInScope } from '../../deals/scope.ts'
import { dealContextOf } from '../../deals/store.ts'
import {
  type OrganizationContext,
  restoreOrganization,
  trashOrganization,
} from '../../organizations/organizations.ts'
import { isoOrNull } from '../../pipelines/directory.ts'
import { taskWritePredicate } from '../../tasks/scope.ts'
import { ENTITY_RESOURCE } from '../../timeline/entity.ts'
import {
  type UndoContext,
  type UndoFieldValue,
  type UndoHandlerPart,
  type UndoPurpose,
  type UndoRecordState,
  UndoRefusal,
} from './registry.ts'

// Основа обработчиков записей с корзиной (тикет crm-history/03): сделки, контакты, организации —
// состояние (корзина, слияние, окончательно удалена), право и охват откатывающего, «в корзину»
// для созданного операцией и поле `deletedAt` (вернуть из корзины или положить обратно; у контакта
// и организации — с тикета crm-integrations-api/30: их убирает и возвращает ключ API). Действия
// корзины — те же функции, что у маршрутов (deals.ts, contacts.ts, organizations.ts), с правами
// того, кто откатывает: отказ функции — отказ записи (UndoRefusal).
// Поля массовых действий сделок — часть тикета 04, правки человеком у созданного — тикета 05.

/**
 * Отказ функции модуля (Result) → отказ записи: 403 — нет прав, остальное (и 404) — код отказа.
 * 404 здесь не «нет прав»: охват и право откатывающего уже проверены (`inScope`), а запись
 * заблокирована — 404 значит, что запись не в том состоянии (например, уже в корзине).
 */
export function refused(outcome: { ok: true } | { ok: false; status: number; code: string }): void {
  if (outcome.ok) return
  throw new UndoRefusal(outcome.status === 403 ? 'PERMISSION_DENIED' : outcome.code)
}

function stateOf(row: {
  deleted_at: Date | string | null
  merged_into_id?: string | null
}): UndoRecordState {
  if (row.merged_into_id) return { kind: 'merged', intoId: row.merged_into_id }
  return row.deleted_at === null ? { kind: 'live' } : { kind: 'trashed' }
}

type ReadCurrent = NonNullable<UndoHandlerPart['current']>

/** Корзина записей таблицы `table` сейчас — полем истории `deletedAt` (registry.ts, `current`). */
export function currentTrash(table: 'deal' | 'contact' | 'organization' | 'file'): ReadCurrent {
  return async (trx, ids) => {
    const rows = await trx
      .selectFrom(table as 'deal')
      .select(['id', 'deleted_at'])
      .where('id', 'in', [...ids])
      .execute()
    return new Map(rows.map((row) => [row.id, new Map([['deletedAt', isoOrNull(row.deleted_at)]])]))
  }
}

/** Действие части системы, которое нужно для `purpose`: вернуть поля — изменять, убрать — удалять. */
export const actionFor = (purpose: UndoPurpose) => (purpose === 'trash' ? 'delete' : 'edit')

/** Какие из задач `ids` откатывающий может менять для `purpose`: право и охват изменения. */
export async function tasksInScope(
  trx: Transaction<Database>,
  ids: readonly string[],
  { access, viewer }: UndoContext,
  purpose: UndoPurpose,
): Promise<ReadonlySet<string>> {
  const { permissions } = access
  if (ids.length === 0 || !can(permissions, 'tasks', actionFor(purpose))) return new Set()
  const rows = await trx
    .selectFrom('task')
    .select('id')
    .where('id', 'in', [...ids])
    .where(taskWritePredicate({ permissions, viewer }))
    .execute()
  return new Set(rows.map((row) => row.id))
}

/** Контекст функций контактов от имени того, кто откатывает. */
export function contactContext(trx: Transaction<Database>, ctx: UndoContext): ContactContext {
  const { permissions } = ctx.access
  return {
    db: trx,
    projectId: ctx.projectId,
    actorId: ctx.actorId,
    ip: null,
    scope: permissions.scopes.contacts,
    permissions,
    viewer: ctx.viewer,
    dependents: DEAL_CONTACT_DEPENDENTS,
  }
}

/** Контекст функций организаций от имени того, кто откатывает. */
function organizationContext(trx: Transaction<Database>, ctx: UndoContext): OrganizationContext {
  return {
    db: trx,
    projectId: ctx.projectId,
    actorId: ctx.actorId,
    ip: null,
    permissions: ctx.access.permissions,
  }
}

/** Прежнее состояние корзины записи: вернуть из неё, положить обратно или ничего не менять. */
interface TrashMoves {
  restore(): Promise<void>
  trash(): Promise<void>
}

/**
 * Поле `deletedAt` записи `id`. Цель — «в корзине или нет», а не время удаления: операция могла
 * вернуть запись из корзины и снова удалить (другое время). Строка записи заблокирована планом
 * (states, FOR UPDATE).
 */
async function revertTrash(
  trx: Transaction<Database>,
  type: 'deal' | 'contact' | 'organization',
  id: string,
  values: readonly UndoFieldValue[],
  ctx: UndoContext,
  moves: TrashMoves,
): Promise<void> {
  const { permissions } = ctx.access
  for (const { field, value } of values) {
    if (field !== 'deletedAt') throw new Error(`откат «${type}»: поле ${field} не из основы`)
    const current = await trx
      .selectFrom(type)
      .select('deleted_at')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    if ((current.deleted_at === null) === (value === null)) continue
    if (value === null) {
      // Операция положила запись в корзину — откат возвращает (право «корзина: изменять»).
      if (!can(permissions, 'trash', 'edit')) throw new UndoRefusal('PERMISSION_DENIED')
      await moves.restore()
    } else {
      // Операция вернула из корзины (было — время удаления) — откат кладёт обратно.
      if (typeof value !== 'string') throw new UndoRefusal('INVALID_VALUE')
      if (!can(permissions, ENTITY_RESOURCE[type], 'delete')) {
        throw new UndoRefusal('PERMISSION_DENIED')
      }
      await moves.trash()
    }
  }
}

/**
 * Контакт `contactId` снова в корзине, и сделки, которые вернулись вместе с ним, откат уже тронул:
 * убранным в корзину — та же отметка, что у контакта, оставленным без него — память о нём. Так
 * следующий возврат контакта снова вернёт и их (deals/dependents.ts, restore). Сделки, которые
 * операции ключа меняли отдельными запросами, сюда не входят.
 */
async function rejoinDeals(
  trx: Transaction<Database>,
  contactId: string,
  ctx: UndoContext,
): Promise<void> {
  /** Сделки, где поле `field` вернулось тем же запросом, что контакт, и снято этим откатом. */
  const undone = (field: string) => sql<boolean>`deal.id in (
    select d.entity_id
    from change_log c
    join history_operation o on o.id = c.operation_id and o.undone_by = ${ctx.undoId}
    join change_log d on d.operation_id = c.operation_id
      and d.entity_type = 'deal' and d.field = ${field}
    join change_log u on u.operation_id = ${ctx.undoId}
      and u.entity_type = 'deal' and u.entity_id = d.entity_id and u.field = ${field}
    where c.entity_type = 'contact' and c.entity_id = ${contactId}
      and c.field = 'deletedAt' and c.after = 'null'::jsonb
  )`
  await trx
    .updateTable('deal')
    .set({ deleted_at: sql`(select c.deleted_at from contact c where c.id = ${contactId})` })
    .where('primary_contact_id', '=', contactId)
    .where('deleted_at', 'is not', null)
    .where(undone('deletedAt'))
    .execute()
  await trx
    .updateTable('deal')
    .set({ trashed_contact_id: contactId })
    .where('primary_contact_id', 'is', null)
    .where('trashed_contact_id', 'is', null)
    .where(undone('primaryContactId'))
    .execute()
}

/** Убрать созданное и вернуть в корзину то, что операция из неё достала, — одно действие. */
type TrashRecord = NonNullable<UndoHandlerPart['trash']>

const undoTrashDeal: TrashRecord = async (trx, id, ctx) =>
  refused(await trashDeal(dealContextOf(trx, ctx), id))

const undoTrashOrganization: TrashRecord = async (trx, id, ctx) =>
  refused(await trashOrganization(organizationContext(trx, ctx), id))

export const DEAL_UNDO_BASE: UndoHandlerPart = {
  entityType: 'deal',
  // Корзину сделок кладёт и снимает массовая операция `deals.trash` и её откат.
  fields: new Set(['deletedAt']),
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    const query = trx
      .selectFrom('deal')
      .select(['id', 'deleted_at', 'merged_into_id'])
      .where('id', 'in', [...ids])
    const rows = await (lock ? query.forUpdate() : query).execute()
    return new Map(rows.map((row) => [row.id, stateOf(row)]))
  },
  async inScope(trx, ids, ctx, purpose) {
    const { permissions } = ctx.access
    if (ids.length === 0 || !can(permissions, 'deals', actionFor(purpose))) return new Set()
    const rows = await trx
      .selectFrom('deal')
      .select('id')
      .where('id', 'in', [...ids])
      .where(dealInScope(dealColumns(), permissions.scopes.deals.write, ctx.viewer))
      .execute()
    return new Set(rows.map((row) => row.id))
  },
  current: currentTrash('deal'),
  revert: (trx, id, values, ctx) =>
    revertTrash(trx, 'deal', id, values, ctx, {
      restore: async () => refused(await restoreDeal(dealContextOf(trx, ctx), id)),
      trash: () => undoTrashDeal(trx, id, ctx),
    }),
  trash: undoTrashDeal,
}

export const CONTACT_UNDO_BASE: UndoHandlerPart = {
  entityType: 'contact',
  fields: new Set(['deletedAt']),
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    const query = trx
      .selectFrom('contact')
      .select(['id', 'deleted_at', 'merged_into_id'])
      .where('id', 'in', [...ids])
    const rows = await (lock ? query.forUpdate() : query).execute()
    return new Map(rows.map((row) => [row.id, stateOf(row)]))
  },
  async inScope(trx, ids, ctx, purpose) {
    const { permissions } = ctx.access
    if (ids.length === 0 || !can(permissions, 'contacts', actionFor(purpose))) return new Set()
    const rows = await trx
      .selectFrom('contact')
      .select('id')
      .where('id', 'in', [...ids])
      .where((eb) =>
        contactScopePredicate(eb, permissions.scopes.contacts.write, ctx.viewer, undefined, {
          includeMerged: true,
        }),
      )
      .execute()
    return new Set(rows.map((row) => row.id))
  },
  current: currentTrash('contact'),
  revert: (trx, id, values, ctx) =>
    revertTrash(trx, 'contact', id, values, ctx, {
      // Вместе с контактом возвращаются сделки, которые ключ убрал с ним или оставил без него.
      restore: async () => refused(await restoreContact(contactContext(trx, ctx), id)),
      // Сделки, которые вернулись с контактом, откат уже убрал; остальные остаются без контакта.
      trash: async () => {
        refused(await trashContact(contactContext(trx, ctx), id, { deals: 'keep' }))
        await rejoinDeals(trx, id, ctx)
      },
    }),
  async trash(trx, id, ctx) {
    // Живые сделки остаются без контакта (тикет crm-deals/20); прежнее «такой контакт не трогается»
    // — отменено 2026-12-24, 13.0.5. Сделки, созданные той же операцией, откат уже убрал.
    refused(await trashContact(contactContext(trx, ctx), id, { deals: 'keep' }))
  },
}

export const ORGANIZATION_UNDO_BASE: UndoHandlerPart = {
  entityType: 'organization',
  fields: new Set(['deletedAt']),
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    const query = trx
      .selectFrom('organization')
      .select(['id', 'deleted_at'])
      .where('id', 'in', [...ids])
    // Ключа организации откат не меняет — та же блокировка, что у порции (undo/locks.ts): она не
    // мешает правкам контактов и сделок, которые на неё ссылаются.
    const rows = await (lock ? query.forNoKeyUpdate() : query).execute()
    return new Map(rows.map((row) => [row.id, stateOf(row)]))
  },
  async inScope(trx, ids, ctx, purpose) {
    // У организаций нет охвата: право части системы на все.
    if (ids.length === 0 || !can(ctx.access.permissions, 'organizations', actionFor(purpose))) {
      return new Set()
    }
    const rows = await trx
      .selectFrom('organization')
      .select('id')
      .where('id', 'in', [...ids])
      .execute()
    return new Set(rows.map((row) => row.id))
  },
  current: currentTrash('organization'),
  revert: (trx, id, values, ctx) =>
    revertTrash(trx, 'organization', id, values, ctx, {
      restore: async () => refused(await restoreOrganization(organizationContext(trx, ctx), id)),
      trash: () => undoTrashOrganization(trx, id, ctx),
    }),
  trash: undoTrashOrganization,
}

/** Основы записей с корзиной: первыми в списке частей (index.ts). */
export const RECORD_UNDO_PARTS: readonly UndoHandlerPart[] = [
  DEAL_UNDO_BASE,
  CONTACT_UNDO_BASE,
  ORGANIZATION_UNDO_BASE,
]
