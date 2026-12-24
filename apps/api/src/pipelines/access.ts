import type { Database } from '@alpi/db'
import type { PipelineAccess } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { UUID } from '../contacts/http.ts'
import { pipelineInAccess } from '../deals/scope.ts'
import type { Ctx } from './directory.ts'

// Воронки, открытые роли (тикет crm-build/33). Закрытая воронка — как несуществующая: её нет в
// списках, по id — 404. Правило для сделок — deals/scope.ts, здесь — для самих воронок.

/**
 * Воронка `id` текущего проекта, если она открыта `access`; `lock` — заблокировать до конца
 * транзакции. undefined — нет такой, закрыта роли или `id` — не uuid.
 */
export async function findPipeline(
  db: Kysely<Database>,
  access: PipelineAccess,
  id: string,
  { lock = false }: { lock?: boolean } = {},
) {
  if (!UUID.test(id)) return undefined
  const query = db
    .selectFrom('pipeline')
    .select(['id', 'code', 'name', 'position', 'is_upsell', 'archived_at'])
    .where('id', '=', id)
    .where(pipelineInAccess(sql.ref('pipeline.id'), access))
  return (lock ? query.forUpdate() : query).executeTakeFirst()
}

/** Воронка `:id` маршрута, открытая роли запроса (requirePermission её уже загрузил); нет такой — 404. */
export const routePipeline = (c: Ctx, { lock = false }: { lock?: boolean } = {}) =>
  findPipeline(c.get('db'), c.get('access').permissions.pipelines, c.req.param('id') ?? '', {
    lock,
  })

/** Действующая воронка `id`, открытая `access`; в архиве — как несуществующая. */
export async function findActivePipeline(
  db: Kysely<Database>,
  access: PipelineAccess,
  id: string,
) {
  const pipeline = await findPipeline(db, access, id)
  return pipeline?.archived_at === null ? pipeline : undefined
}
