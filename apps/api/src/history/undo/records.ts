import type { Database } from '@alpi/db'
import { can } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { type ContactContext, trashContact } from '../../contacts/contacts.ts'
import { contactScopePredicate } from '../../contacts/scope.ts'
import { restoreDeal, trashDeal } from '../../deals/deals.ts'
import { DEAL_CONTACT_DEPENDENTS } from '../../deals/dependents.ts'
import { dealInScope } from '../../deals/scope.ts'
import type { DealContext } from '../../deals/store.ts'
import { type OrganizationContext, trashOrganization } from '../../organizations/organizations.ts'
import {
  type UndoContext,
  type UndoHandlerPart,
  type UndoPurpose,
  type UndoRecordState,
  UndoRefusal,
} from './registry.ts'

// Основа обработчиков записей с корзиной (тикет crm-history/03): сделки, контакты, организации —
// состояние (корзина, слияние, окончательно удалена), право и охват откатывающего, «в корзину»
// для созданного операцией, у сделки ещё поле `deletedAt` (вернуть из корзины или положить
// обратно). Действия корзины — те же функции, что у маршрутов (deals.ts, contacts.ts,
// organizations.ts), с правами того, кто откатывает: отказ функции — отказ записи (UndoRefusal).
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

/** Действие части системы, которое нужно для `purpose`: вернуть поля — изменять, убрать — удалять. */
export const actionFor = (purpose: UndoPurpose) => (purpose === 'trash' ? 'delete' : 'edit')

/** Контекст функций сделок от имени того, кто откатывает. */
export function dealContext(trx: Transaction<Database>, ctx: UndoContext): DealContext {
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

const iso = (value: unknown) => (typeof value === 'string' ? value : null)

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
      .where(dealInScope(sql.ref('deal.owner_id'), permissions.scopes.deals.write, ctx.viewer))
      .execute()
    return new Set(rows.map((row) => row.id))
  },
  async revert(trx, id, values, ctx) {
    for (const { field, value } of values) {
      if (field !== 'deletedAt') throw new Error(`откат сделки: поле ${field} не из основы`)
      // Цель — «в корзине или нет», а не время удаления: операция могла вернуть сделку из корзины
      // и снова удалить (другое время). Строка сделки заблокирована планом (states, FOR UPDATE).
      const current = await trx
        .selectFrom('deal')
        .select('deleted_at')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
      if ((current.deleted_at === null) === (value === null)) continue
      const deal = dealContext(trx, ctx)
      if (value === null) {
        // Операция положила сделку в корзину — откат возвращает (право «корзина: изменять»).
        if (!can(ctx.access.permissions, 'trash', 'edit'))
          throw new UndoRefusal('PERMISSION_DENIED')
        refused(await restoreDeal(deal, id))
      } else {
        // Операция вернула из корзины (было — время удаления) — откат кладёт обратно.
        if (iso(value) === null) throw new UndoRefusal('INVALID_VALUE')
        if (!can(ctx.access.permissions, 'deals', 'delete')) {
          throw new UndoRefusal('PERMISSION_DENIED')
        }
        refused(await trashDeal(deal, id))
      }
    }
  },
  async trash(trx, id, ctx) {
    refused(await trashDeal(dealContext(trx, ctx), id))
  },
}

export const CONTACT_UNDO_BASE: UndoHandlerPart = {
  entityType: 'contact',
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
  async trash(trx, id, ctx) {
    // Живые сделки остаются без контакта (тикет crm-deals/20); прежнее «такой контакт не трогается»
    // — отменено 2026-12-24, 13.0.5. Сделки, созданные той же операцией, откат уже убрал.
    refused(await trashContact(contactContext(trx, ctx), id, { deals: 'keep' }))
  },
}

export const ORGANIZATION_UNDO_BASE: UndoHandlerPart = {
  entityType: 'organization',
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
  async trash(trx, id, ctx) {
    const organization: OrganizationContext = {
      db: trx,
      projectId: ctx.projectId,
      actorId: ctx.actorId,
      ip: null,
      permissions: ctx.access.permissions,
    }
    refused(await trashOrganization(organization, id))
  },
}

/** Основы записей с корзиной: первыми в списке частей (index.ts). */
export const RECORD_UNDO_PARTS: readonly UndoHandlerPart[] = [
  DEAL_UNDO_BASE,
  CONTACT_UNDO_BASE,
  ORGANIZATION_UNDO_BASE,
]
