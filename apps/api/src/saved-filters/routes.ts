import {
  can,
  type FavoriteTarget,
  type FilterFavoritesResponse,
  SAVED_FILTER_TYPES,
  SAVED_FILTERS_LIST_LIMIT,
  type SavedFilterResponse,
  type SavedFilterType,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { sql } from 'kysely'
import { readPipedriveId } from '../contacts/contacts.ts'
import { type Ctx, fail, ok, readBody, refusalHook, refuse, typed, UUID } from '../contacts/http.ts'
import { dealOwners } from '../deals/board.ts'
import { dealContext } from '../deals/store.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import { taskOwners } from '../tasks/list.ts'
import { taskContext } from '../tasks/store.ts'
import {
  createFilterRoute,
  deleteFilterRoute,
  getFilterRoute,
  listFiltersRoute,
  patchFilterRoute,
} from './openapi.ts'
import {
  type CreateInput,
  canViewList,
  createFilter,
  deleteFilter,
  type FilterRequest,
  filterRequest,
  filterResponse,
  filterResponses,
  invalid,
  type PatchInput,
  type Result,
  readableFilter,
  updateFilter,
} from './service.ts'
import {
  listVisibleFilters,
  SAVED_FILTER_COLUMNS,
  type SavedFilterRow,
  SOURCE_PIPEDRIVE_ID_MAX,
} from './store.ts'

// Маршруты сохранённых фильтров (тикет crm-filters/04; .scratch/crm-filters/spec.md, «API»):
// - `/v1/filters` — список, один, создание, изменение, удаление: сессией и ключом API
//   (keyRoute, openapi.ts); видимость и права — store.ts, запись — service.ts;
// - `/v1/filters/:id/favorite`, `/v1/filter-favorites/...` — «Обране», только сессия;
// - `/v1/filters/:id/pin`, `/v1/filter-pins/...` — закреплённые, только сессия.
// Ключу маршруты «Обране» и закреплённых закрыты отметкой: нет apiKeyRoute — 403
// API_KEY_NOT_ALLOWED (middleware/api-key.ts). Отметить звёздочкой и закрепить можно только
// видимый фильтр (иначе 404); звёздочка и булавка — у каждого пользователя свои.
// Все проверки — до первой записи: ответ 4xx фиксирует транзакцию запроса.

const respond = <T>(c: Ctx, outcome: Result<T>, status: 200 | 201 = 200) =>
  outcome.ok ? c.json(outcome.value as object, status) : fail(c, outcome)

const noContent = (c: Ctx, outcome: Result<unknown>) =>
  outcome.ok ? c.body(null, 204) : fail(c, outcome)

/** Ответ фильтра после действия: строка → SavedFilterResponse. */
async function withResponse(
  req: FilterRequest,
  outcome: Result<SavedFilterRow>,
): Promise<Result<SavedFilterResponse>> {
  return outcome.ok ? ok(await filterResponse(req, outcome.value)) : outcome
}

/** Ответ с автором запроса: роль и смотрящий загружены; роли нет — 403. */
async function withRequest(c: Ctx, run: (req: FilterRequest) => Promise<Response>) {
  const req = await filterRequest(c)
  return req.ok ? run(req.value) : fail(c, req)
}

/** Обработчик маршрута только для сессии (вне описания OpenAPI). */
const handle =
  (run: (req: FilterRequest, c: Ctx) => Promise<Response>) =>
  (c: Ctx): Promise<Response> =>
    withRequest(c, (req) => run(req, c))

/** `type` строки запроса «Обране» и закреплённых: сущность с фильтрами. */
function queryType(c: Ctx): Result<SavedFilterType> {
  const type = SAVED_FILTER_TYPES.find((t) => t === c.req.query('type'))
  return type === undefined ? invalid('type') : ok(type)
}

/** id пользователя сессии (маршруты «Обране» и закреплённых — только сессией). */
function userOf(req: FilterRequest): string {
  if (req.viewer.type !== 'user') throw new Error('маршрут только для сессии')
  return req.viewer.userId
}

/** Следующее место в конце списка пользователя. */
const nextSort = (table: 'filter_favorite' | 'filter_pin', userId: string) =>
  sql<number>`(select coalesce(max(sort), 0) + 1 from ${sql.table(table)} where user_id = ${userId})`

/** `/v1/filters`: фильтры, их «Обране» и закрепление. */
export function filtersRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  const hook = refusalHook('INVALID_FILTER')
  const id = (c: Ctx) => c.req.param('id') ?? ''

  app.openapi(
    listFiltersRoute,
    async (c) => {
      const { type, q, pipedrive_id } = c.req.valid('query') as {
        type: SavedFilterType
        q?: string
        pipedrive_id?: string
      }
      const pipedriveId = readPipedriveId(pipedrive_id)
      if (
        pipedriveId === null ||
        (pipedriveId !== undefined && pipedriveId > SOURCE_PIPEDRIVE_ID_MAX)
      ) {
        return typed(fail(c, invalid('pipedrive_id')))
      }
      return typed(
        await withRequest(c, async (req) => {
          if (!canViewList(req, type)) return fail(c, refuse(403, 'PERMISSION_DENIED'))
          const rows = await listVisibleFilters(c.get('db'), req.viewer, type, { q, pipedriveId })
          return c.json(await filterResponses(req, rows))
        }),
      )
    },
    hook,
  )
  app.openapi(
    getFilterRoute,
    async (c) =>
      typed(
        await withRequest(c, async (req) => {
          const found = await readableFilter(req, id(c))
          return found.ok ? c.json(await filterResponse(req, found.value.row)) : fail(c, found)
        }),
      ),
    hook,
  )
  app.openapi(
    createFilterRoute,
    async (c) => {
      const body = c.req.valid('json') as CreateInput
      return typed(
        await withRequest(c, async (req) =>
          respond(c, await withResponse(req, await createFilter(req, body)), 201),
        ),
      )
    },
    hook,
  )
  app.openapi(
    patchFilterRoute,
    async (c) => {
      const body = c.req.valid('json') as PatchInput
      return typed(
        await withRequest(c, async (req) =>
          respond(c, await withResponse(req, await updateFilter(req, id(c), body))),
        ),
      )
    },
    hook,
  )
  app.openapi(
    deleteFilterRoute,
    async (c) =>
      typed(await withRequest(c, async (req) => noContent(c, await deleteFilter(req, id(c))))),
    hook,
  )

  // «Обране» и закреплённые — только сессией, вне описания OpenAPI.
  app.put(
    '/:id/favorite',
    handle(async (req, c) => {
      const found = await readableFilter(req, id(c))
      if (!found.ok) return fail(c, found)
      const userId = userOf(req)
      await c
        .get('db')
        .insertInto('filter_favorite')
        .values({
          project_id: c.get('projectId'),
          user_id: userId,
          kind: 'filter',
          saved_filter_id: found.value.row.id,
          sort: nextSort('filter_favorite', userId),
        })
        .onConflict((oc) => oc.constraint('filter_favorite_target_once').doNothing())
        .execute()
      return c.body(null, 204)
    }),
  )
  app.delete(
    '/:id/favorite',
    handle(async (req, c) => {
      const found = await readableFilter(req, id(c))
      if (!found.ok) return fail(c, found)
      await c
        .get('db')
        .deleteFrom('filter_favorite')
        .where('user_id', '=', userOf(req))
        .where('kind', '=', 'filter')
        .where('saved_filter_id', '=', found.value.row.id)
        .execute()
      return c.body(null, 204)
    }),
  )
  app.put(
    '/:id/pin',
    handle(async (req, c) => {
      const found = await readableFilter(req, id(c))
      if (!found.ok) return fail(c, found)
      const userId = userOf(req)
      await c
        .get('db')
        .insertInto('filter_pin')
        .values({
          project_id: c.get('projectId'),
          user_id: userId,
          saved_filter_id: found.value.row.id,
          sort: nextSort('filter_pin', userId),
        })
        .onConflict((oc) => oc.constraint('filter_pin_once').doNothing())
        .execute()
      return c.body(null, 204)
    }),
  )
  app.delete(
    '/:id/pin',
    handle(async (req, c) => {
      const found = await readableFilter(req, id(c))
      if (!found.ok) return fail(c, found)
      await c
        .get('db')
        .deleteFrom('filter_pin')
        .where('user_id', '=', userOf(req))
        .where('saved_filter_id', '=', found.value.row.id)
        .execute()
      return c.body(null, 204)
    }),
  )
  return app
}

/**
 * Люди из «Власники» смотрящего — действующие участники, чьи сделки он видит по охвату чтения
 * сделок (`GET /v1/deals/owners`); без права смотреть сделки — никого. У задач (`type=tasks`,
 * тикет crm-filters/17) — чьи задачи он видит по охвату чтения задач
 * (`GET /v1/tasks/owners?for=filter`). У контактов и организаций вкладки «Власники» нет: для них
 * список — как у сделок, как было до тикета 17.
 */
async function ownersOf(
  req: FilterRequest,
  c: Ctx,
  type: SavedFilterType = 'deals',
): Promise<FavoriteTarget[]> {
  if (type === 'tasks') return taskOwners(await taskContext(c), 'filter', true)
  if (!can(req.access.permissions, 'deals', 'view')) return []
  return dealOwners(await dealContext(c), 'filter', true)
}

/**
 * Необязательный `type` строки запроса «Обране» человека: по нему выбирается список «Власники»;
 * без него — сделки, как до тикета crm-filters/17.
 */
function optionalType(c: Ctx): Result<SavedFilterType> {
  return c.req.query('type') === undefined ? ok('deals') : queryType(c)
}

/**
 * `/v1/filter-favorites`: «Обране» пользователя сессии — `GET /?type=` (фильтры, люди, команды
 * по порядку и отметка «Усі»), `PUT|DELETE /users/:userId`, `PUT|DELETE /teams/:teamId`,
 * `PUT|DELETE /all` — «Усі» во «Власники» (тикет crm-filters/40): одна на пользователя в
 * проекте, без цели; от `type` не зависит, как и человек.
 */
export function filterFavoritesRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.get(
    '/',
    handle(async (req, c) => {
      const type = queryType(c)
      if (!type.ok) return fail(c, type)
      const db = c.get('db')
      const userId = userOf(req)
      const rows = (await db
        .selectFrom('filter_favorite as f')
        .innerJoin('saved_filter as s', 's.id', 'f.saved_filter_id')
        .select(SAVED_FILTER_COLUMNS.map((column) => `s.${column}` as const))
        .where('f.user_id', '=', userId)
        .where('f.kind', '=', 'filter')
        .where('s.entity', '=', type.value)
        .orderBy('f.sort')
        .orderBy('f.created_at')
        .execute()) as SavedFilterRow[]
      // Видимость — та же, что у /v1/filters: фильтр, ставший невидимым, из «Обране» не отдаётся.
      const visible = new Set(
        (await listVisibleFilters(db, req.viewer, type.value)).map((row) => row.id),
      )
      const filters = canViewList(req, type.value)
        ? await filterResponses(
            req,
            rows.filter((row) => visible.has(row.id)),
          )
        : []
      const owners = new Map((await ownersOf(req, c, type.value)).map((o) => [o.id, o]))
      const users = await db
        .selectFrom('filter_favorite')
        .select('target_user_id')
        .where('user_id', '=', userId)
        .where('kind', '=', 'user')
        .orderBy('sort')
        .orderBy('created_at')
        .execute()
      const teams = await db
        .selectFrom('filter_favorite as f')
        .innerJoin('team as t', 't.id', 'f.team_id')
        .select(['t.id', 't.name'])
        .where('f.user_id', '=', userId)
        .where('f.kind', '=', 'team')
        .orderBy('f.sort')
        .orderBy('f.created_at')
        .execute()
      const all = await db
        .selectFrom('filter_favorite')
        .select('id')
        .where('user_id', '=', userId)
        .where('kind', '=', 'all')
        .executeTakeFirst()
      return c.json<FilterFavoritesResponse>({
        filters,
        // Человек вне «Власники» (охват сузился, отключён и записей за ним нет) не отдаётся.
        users: users.flatMap(({ target_user_id: id }) => {
          const owner = id === null ? undefined : owners.get(id)
          return owner === undefined ? [] : [owner]
        }),
        teams,
        all: all !== undefined,
      })
    }),
  )
  app.put(
    '/all',
    handle(async (req, c) => {
      const userId = userOf(req)
      await c
        .get('db')
        .insertInto('filter_favorite')
        .values({
          project_id: c.get('projectId'),
          user_id: userId,
          kind: 'all',
          sort: nextSort('filter_favorite', userId),
        })
        .onConflict((oc) => oc.constraint('filter_favorite_target_once').doNothing())
        .execute()
      return c.body(null, 204)
    }),
  )
  app.delete(
    '/all',
    handle(async (req, c) => {
      await c
        .get('db')
        .deleteFrom('filter_favorite')
        .where('user_id', '=', userOf(req))
        .where('kind', '=', 'all')
        .execute()
      return c.body(null, 204)
    }),
  )
  app.put(
    '/users/:userId',
    handle(async (req, c) => {
      const target = c.req.param('userId') ?? ''
      const type = optionalType(c)
      if (!type.ok) return fail(c, type)
      const owners = await ownersOf(req, c, type.value)
      if (!owners.some((o) => o.id === target)) return fail(c, refuse(404, 'USER_NOT_FOUND'))
      const userId = userOf(req)
      await c
        .get('db')
        .insertInto('filter_favorite')
        .values({
          project_id: c.get('projectId'),
          user_id: userId,
          kind: 'user',
          target_user_id: target,
          sort: nextSort('filter_favorite', userId),
        })
        .onConflict((oc) => oc.constraint('filter_favorite_target_once').doNothing())
        .execute()
      return c.body(null, 204)
    }),
  )
  app.delete(
    '/users/:userId',
    handle(async (req, c) => {
      await c
        .get('db')
        .deleteFrom('filter_favorite')
        .where('user_id', '=', userOf(req))
        .where('kind', '=', 'user')
        .where('target_user_id', '=', c.req.param('userId') ?? '')
        .execute()
      return c.body(null, 204)
    }),
  )
  app.put(
    '/teams/:teamId',
    handle(async (req, c) => {
      const teamId = (c.req.param('teamId') ?? '').toLowerCase()
      const team = UUID.test(teamId)
        ? await c
            .get('db')
            .selectFrom('team')
            .select('id')
            .where('id', '=', teamId)
            .executeTakeFirst()
        : undefined
      if (!team) return fail(c, refuse(404, 'TEAM_NOT_FOUND'))
      const userId = userOf(req)
      await c
        .get('db')
        .insertInto('filter_favorite')
        .values({
          project_id: c.get('projectId'),
          user_id: userId,
          kind: 'team',
          team_id: team.id,
          sort: nextSort('filter_favorite', userId),
        })
        .onConflict((oc) => oc.constraint('filter_favorite_target_once').doNothing())
        .execute()
      return c.body(null, 204)
    }),
  )
  app.delete(
    '/teams/:teamId',
    handle(async (req, c) => {
      const teamId = (c.req.param('teamId') ?? '').toLowerCase()
      if (UUID.test(teamId)) {
        await c
          .get('db')
          .deleteFrom('filter_favorite')
          .where('user_id', '=', userOf(req))
          .where('kind', '=', 'team')
          .where('team_id', '=', teamId)
          .execute()
      }
      return c.body(null, 204)
    }),
  )
  return app
}

/** Закреплённые фильтры сущности, видимые пользователю сессии, по порядку. */
async function pinnedRows(req: FilterRequest, c: Ctx, type: SavedFilterType) {
  const db = c.get('db')
  const rows = (await db
    .selectFrom('filter_pin as p')
    .innerJoin('saved_filter as s', 's.id', 'p.saved_filter_id')
    .select(SAVED_FILTER_COLUMNS.map((column) => `s.${column}` as const))
    .where('p.user_id', '=', userOf(req))
    .where('s.entity', '=', type)
    .orderBy('p.sort')
    .orderBy('p.created_at')
    .execute()) as SavedFilterRow[]
  const visible = new Set((await listVisibleFilters(db, req.viewer, type)).map((row) => row.id))
  return rows.filter((row) => visible.has(row.id))
}

/**
 * `/v1/filter-pins`: закреплённые фильтры пользователя сессии — `GET /?type=` (по порядку) и
 * `PUT /order?type=` (новый порядок: все видимые закреплённые этого `type`).
 */
export function filterPinsRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  const list = async (req: FilterRequest, c: Ctx, type: SavedFilterType) =>
    canViewList(req, type)
      ? c.json(await filterResponses(req, await pinnedRows(req, c, type)))
      : fail(c, refuse(403, 'PERMISSION_DENIED'))
  app.get(
    '/',
    handle(async (req, c) => {
      const type = queryType(c)
      return type.ok ? list(req, c, type.value) : fail(c, type)
    }),
  )
  app.put(
    '/order',
    handle(async (req, c) => {
      const type = queryType(c)
      if (!type.ok) return fail(c, type)
      const body = await readBody(c)
      const ids = body?.filterIds
      if (
        body === null ||
        Object.keys(body).some((key) => key !== 'filterIds') ||
        !Array.isArray(ids) ||
        ids.length > SAVED_FILTERS_LIST_LIMIT ||
        !ids.every((value): value is string => typeof value === 'string' && UUID.test(value))
      ) {
        return fail(c, invalid('filterIds'))
      }
      const order = ids.map((value) => value.toLowerCase())
      const pinned = (await pinnedRows(req, c, type.value)).map((row) => row.id)
      const same =
        new Set(order).size === order.length &&
        order.length === pinned.length &&
        pinned.every((pinId) => order.includes(pinId))
      if (!same) return fail(c, refuse(422, 'PIN_ORDER_MISMATCH'))
      const userId = userOf(req)
      for (const [index, filterId] of order.entries()) {
        await c
          .get('db')
          .updateTable('filter_pin')
          .set({ sort: index + 1 })
          .where('user_id', '=', userId)
          .where('saved_filter_id', '=', filterId)
          .execute()
      }
      return list(req, c, type.value)
    }),
  )
  return app
}
