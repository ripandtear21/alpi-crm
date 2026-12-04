import {
  FILTER_ENTITIES,
  type FilterEntity,
  type FilterGroup,
  SAVED_FILTER_NAME_MAX,
  SAVED_FILTER_VISIBILITIES,
  type SavedFilterResponse,
  type SavedFilterSummary,
  type SavedFilterVisibility,
} from '@alpi/shared'
import { Hono } from 'hono'
import { type Ctx, fail, readBody, refuse, requiredText, UUID } from '../contacts/http.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import {
  canViewList,
  createFilter,
  deleteFilter,
  type FilterRequest,
  filterRequest,
  filterResponse,
  filterResponses,
  type Result,
} from './service.ts'
import { listVisibleFilters } from './store.ts'

// Старый путь сохранённых фильтров `/v1/saved-filters` (тикет crm-deals/12) — для экранов
// apps/web, пока тикет crm-filters/08 не переведёт их на `/v1/filters` и не удалит этот путь.
// Только сессия. Контракт прежний: `entity` вместо `type`, `filter` вместо `conditions`, ответ
// SavedFilterSummary с `canDelete`. Видимость, права, проверка условий и журнал — те же функции,
// что у `/v1/filters` (service.ts, store.ts; тикет crm-filters/04):
// - видны и стартовые фильтры, и фильтры ключей API с видимостью project; личные фильтры
//   ключей — нет;
// - стартовый фильтр удаляется по правилу общих фильтров (тикет crm-filters/29);
// - у фильтра ключа и стартового без автора автора-пользователя нет: `ownerId` — пустая строка (тип
//   SavedFilterSummary не допускает null, экраны поле не читают).
// Коды отказов — новые (FILTER_NOT_FOUND, INVALID_FILTER); путь ошибки условий — `filter…`.

const isEntity = (value: unknown): value is FilterEntity =>
  FILTER_ENTITIES.some((entity) => entity === value)
const isVisibility = (value: unknown): value is SavedFilterVisibility =>
  SAVED_FILTER_VISIBILITIES.some((visibility) => visibility === value)

const invalid = (path: string) => refuse(400, 'INVALID_FILTER', { path })

function summary(filter: SavedFilterResponse): SavedFilterSummary {
  return {
    id: filter.id,
    entity: filter.type as FilterEntity,
    name: filter.name,
    visibility: filter.visibility,
    teamId: filter.teamId,
    ownerId: filter.ownerId ?? '',
    filter: filter.conditions,
    unavailableConditions: filter.unavailableConditions,
    canDelete: filter.canEdit,
    createdAt: filter.createdAt,
  }
}

/** Отказ в прежних путях тела: `conditions…` → `filter…`. */
function legacyFail<T>(c: Ctx, outcome: Exclude<Result<T>, { ok: true }>) {
  const path = outcome.details?.path
  if (typeof path === 'string' && path.startsWith('conditions')) {
    return fail(c, { ...outcome, details: { ...outcome.details, path: `filter${path.slice(10)}` } })
  }
  return fail(c, outcome)
}

async function withRequest(c: Ctx, run: (req: FilterRequest) => Promise<Response>) {
  const req = await filterRequest(c)
  return req.ok ? run(req.value) : fail(c, req)
}

export function savedFiltersRoutes() {
  return new Hono<PermissionsEnv>()
    .get('/', (c) =>
      withRequest(c, async (req) => {
        const entity = c.req.query('entity')
        if (!isEntity(entity)) return fail(c, invalid('entity'))
        if (!canViewList(req, entity)) return fail(c, refuse(403, 'PERMISSION_DENIED'))
        const rows = await listVisibleFilters(c.get('db'), req.viewer, entity)
        return c.json<SavedFilterSummary[]>((await filterResponses(req, rows)).map(summary))
      }),
    )
    .post('/', (c) =>
      withRequest(c, async (req) => {
        const body = await readBody(c)
        if (!body) return fail(c, invalid(''))
        for (const key of Object.keys(body)) {
          if (!['entity', 'name', 'visibility', 'teamId', 'filter'].includes(key)) {
            return fail(c, invalid(key))
          }
        }
        const { entity, visibility, teamId } = body
        if (!isEntity(entity)) return fail(c, invalid('entity'))
        const name = requiredText(body.name, SAVED_FILTER_NAME_MAX)
        if (name === undefined) return fail(c, invalid('name'))
        if (!isVisibility(visibility)) return fail(c, invalid('visibility'))
        if (teamId !== undefined && (typeof teamId !== 'string' || !UUID.test(teamId))) {
          return fail(c, invalid('teamId'))
        }
        const created = await createFilter(req, {
          type: entity,
          name,
          visibility,
          ...(teamId === undefined ? {} : { teamId }),
          conditions: body.filter as FilterGroup,
        })
        if (!created.ok) return legacyFail(c, created)
        return c.json<SavedFilterSummary>(summary(await filterResponse(req, created.value)), 201)
      }),
    )
    .delete('/:id', (c) =>
      withRequest(c, async (req) => {
        const deleted = await deleteFilter(req, c.req.param('id'))
        return deleted.ok ? c.body(null, 204) : legacyFail(c, deleted)
      }),
    )
}
