import { can, type RolePermissions } from '@alpi/shared'
import { type RawBuilder, type SqlBool, sql } from 'kysely'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import type { Viewer } from '../roles/scope.ts'

/**
 * Регистрация `r` видна тому, кто видит её сделку `d` (соединение — у вызывающего); без сделки — охвату
 * «все». Без права «сделки: смотреть» — ни одной. Единственное правило: список регистраций
 * (registrations.ts), просмотры вебинара в ленте (timeline/timeline.ts), закрытые записи контакта
 * (contacts/hidden.ts) и ответы слияния (merge/hidden-records.ts).
 */
export function registrationReadPredicate({
  permissions,
  viewer,
}: {
  permissions: RolePermissions
  viewer: Viewer
}): RawBuilder<SqlBool> {
  if (!can(permissions, 'deals', 'view')) return sql<SqlBool>`false`
  const scope = permissions.scopes.deals.read
  return sql<SqlBool>`case when r.deal_id is null then ${scope === 'all' ? sql`true` : sql`false`}
    else d.deleted_at is null and d.merged_into_id is null
      and ${dealInScope(dealColumns('d'), scope, viewer)} end`
}
