import { type FilterGroup, pipelineAllowed } from '@alpi/shared'
import type { Ctx } from '../contacts/http.ts'
import { closedDealIds } from '../deals/scope.ts'
import { requestAccess } from '../middleware/permissions.ts'

// Сохранённый фильтр называет воронки, этапы и сделки по id, а общий фильтр мог сохранить тот, кому
// открыты все воронки. Условие о закрытом роли не применяется и в ответ не попадает — как условие
// по скрытому полю (тикет crm-build/33; withoutUnavailable).

const UUIDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/** Id из условий `filters`, которые называют воронку, этап или сделку, закрытые роли автора запроса. */
export async function closedRefs(
  c: Ctx,
  filters: readonly FilterGroup[],
): Promise<ReadonlySet<string>> {
  const pipelines = (await requestAccess(c))?.permissions.pipelines ?? 'all'
  if (pipelines === 'all') return new Set()
  const named = [...new Set(JSON.stringify(filters).toLowerCase().match(UUIDS) ?? [])]
  if (named.length === 0) return new Set()
  const db = c.get('db')
  const places = await db
    .selectFrom('pipeline')
    .select(['id', 'id as pipeline_id'])
    .where('id', 'in', named)
    .unionAll(db.selectFrom('stage').select(['id', 'pipeline_id']).where('id', 'in', named))
    .execute()
  const closed = places.filter((place) => !pipelineAllowed(pipelines, place.pipeline_id))
  return new Set([...closed.map(({ id }) => id), ...(await closedDealIds(db, pipelines, named))])
}
