import type { Database } from '@alpi/db'
import { pipelineAllowed } from '@alpi/shared'
import type { Kysely } from 'kysely'
import type { OwnerWarnings } from '../contacts/owner.ts'
import { loadMemberAccess } from '../roles/access.ts'

// Ответственный вне доступа (тикет crm-build/33): сделку можно отдать человеку, роли которого её
// воронка закрыта, — он её не увидит. Назначение не запрещается, ответ о нём предупреждает.

/** Предупреждения ответа об ответственном сделки. */
export interface DealWarnings {
  warnings?: (NonNullable<OwnerWarnings['warnings']>[number] | 'OWNER_PIPELINE_HIDDEN')[]
}

/** Все предупреждения вместе, каждое один раз; ни одного — без поля. */
export function joinWarnings(...parts: readonly DealWarnings[]): DealWarnings {
  const warnings = [...new Set(parts.flatMap((part) => part.warnings ?? []))]
  return warnings.length === 0 ? {} : { warnings }
}

/**
 * Предупреждение о назначении `ownerId` ответственным сделки воронки `pipelineId`; никого (null) или
 * самого себя (`actorId`) — без него: автор сделку видит, раз её меняет.
 */
export async function ownerAccessWarning(
  { db, actorId }: { db: Kysely<Database>; actorId: string | null },
  ownerId: string | null,
  pipelineId: string,
): Promise<DealWarnings> {
  if (ownerId === null || ownerId === actorId) return {}
  const access = await loadMemberAccess(db, ownerId)
  return access !== null && !pipelineAllowed(access.permissions.pipelines, pipelineId)
    ? { warnings: ['OWNER_PIPELINE_HIDDEN'] }
    : {}
}
