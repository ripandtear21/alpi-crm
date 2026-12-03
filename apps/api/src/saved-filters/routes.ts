import { OpenAPIHono } from '@hono/zod-openapi'
import { refusalHook } from '../contacts/http.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import {
  createFilterRoute,
  deleteFilterRoute,
  getFilterRoute,
  listFiltersRoute,
  patchFilterRoute,
} from './openapi.ts'

// Маршруты сохранённых фильтров (тикет crm-filters/04; .scratch/crm-filters/spec.md, «API»):
// - `/v1/filters` — список, один, создание, изменение, удаление: сессией и ключом API
//   (keyRoute, openapi.ts); видимость и права — store.ts;
// - `/v1/filters/:id/favorite`, `/v1/filter-favorites/...` — «Обране», только сессия;
// - `/v1/filters/:id/pin`, `/v1/filter-pins/...` — закреплённые, только сессия.
// Ключу маршруты «Обране» и закреплённых закрыты отметкой: нет apiKeyRoute — 403
// API_KEY_NOT_ALLOWED (middleware/api-key.ts).
// Все проверки — до первой записи: ответ 4xx фиксирует транзакцию запроса.

const notImplemented = (): never => {
  throw new Error('not implemented')
}

/** `/v1/filters`: фильтры, их «Обране» и закрепление. */
export function filtersRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  const hook = refusalHook('INVALID_FILTER')
  app.openapi(listFiltersRoute, notImplemented, hook)
  app.openapi(getFilterRoute, notImplemented, hook)
  app.openapi(createFilterRoute, notImplemented, hook)
  app.openapi(patchFilterRoute, notImplemented, hook)
  app.openapi(deleteFilterRoute, notImplemented, hook)
  // «Обране» и закреплённые — только сессией, вне описания OpenAPI.
  app.put('/:id/favorite', notImplemented)
  app.delete('/:id/favorite', notImplemented)
  app.put('/:id/pin', notImplemented)
  app.delete('/:id/pin', notImplemented)
  return app
}

/**
 * `/v1/filter-favorites`: «Обране» пользователя сессии — `GET /?type=` (фильтры, люди, команды
 * по порядку), `PUT|DELETE /users/:userId`, `PUT|DELETE /teams/:teamId`.
 */
export function filterFavoritesRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.get('/', notImplemented)
  app.put('/users/:userId', notImplemented)
  app.delete('/users/:userId', notImplemented)
  app.put('/teams/:teamId', notImplemented)
  app.delete('/teams/:teamId', notImplemented)
  return app
}

/**
 * `/v1/filter-pins`: закреплённые фильтры пользователя сессии — `GET /?type=` (по порядку) и
 * `PUT /order?type=` (новый порядок).
 */
export function filterPinsRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.get('/', notImplemented)
  app.put('/order', notImplemented)
  return app
}
