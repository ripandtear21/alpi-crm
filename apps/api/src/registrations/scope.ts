import type { Scope } from '@alpi/shared'
import { type SqlBool, sql } from 'kysely'
import { dealInScope } from '../deals/scope.ts'
import type { Viewer } from '../roles/scope.ts'

/**
 * Регистрация `r` видна тому, кто видит её сделку `d` (соединение — у вызывающего); без сделки — охвату
 * «все». Право «сделки: смотреть» проверяет вызывающий. Общее правило списка регистраций
 * (registrations.ts) и просмотров вебинара в ленте (timeline/timeline.ts).
 */
export const registrationInScope = (scope: Scope, viewer: Viewer) =>
  sql<SqlBool>`case when r.deal_id is null then ${scope === 'all' ? sql`true` : sql`false`}
    else d.deleted_at is null and d.merged_into_id is null
      and ${dealInScope(sql.ref('d.owner_id'), scope, viewer)} end`
