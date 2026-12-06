import type { Database } from '@alpi/db'
import type { DealLabelSummary } from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import type { Ctx } from '../pipelines/directory.ts'
import { listDealLabelsRoute } from './openapi.ts'

// Справочник меток сделок (тикет crm-pipedrive-look/41): `/api/v1/deal-labels`.

/** Метки проекта по порядку. */
export async function listDealLabels(
  _db: Kysely<Database>,
  _projectId: string,
): Promise<DealLabelSummary[]> {
  throw new Error('not implemented')
}

async function createLabel(_c: Ctx): Promise<Response> {
  throw new Error('not implemented')
}

async function updateLabel(_c: Ctx): Promise<Response> {
  throw new Error('not implemented')
}

async function reorderLabels(_c: Ctx): Promise<Response> {
  throw new Error('not implemented')
}

async function deleteLabel(_c: Ctx): Promise<Response> {
  throw new Error('not implemented')
}

/** Маршруты справочника меток: `/api/v1/deal-labels`. Ключу API открыт только список. */
export function dealLabelsRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(listDealLabelsRoute, async (c) =>
    c.json<DealLabelSummary[], 200>(await listDealLabels(c.get('db'), c.get('projectId')), 200),
  )
  return (
    app
      .post('/', requirePermission('pipelines', 'create'), createLabel)
      // …/order — до …/:id: иначе «order» читался бы как id метки.
      .put('/order', requirePermission('pipelines', 'edit'), reorderLabels)
      .patch('/:id', requirePermission('pipelines', 'edit'), updateLabel)
      .delete('/:id', requirePermission('pipelines', 'delete'), deleteLabel)
  )
}
