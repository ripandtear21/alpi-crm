import type { Database } from '@alpi/db'
import type { ListCount } from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'
import { fail, typed } from '../contacts/http.ts'
import { exportDeals } from '../export/deals.ts'
import {
  type PermissionsEnv,
  requirePermission,
  requireStandalone,
} from '../middleware/permissions.ts'
import { countDeals, type DealTotals, dealTotals, projectToday } from './board.ts'
import { countDealsRoute, dealInputHook } from './openapi.ts'
import { dealContext } from './store.ts'

/**
 * Список сделок (тикет crm-deals/12) сверх выдачи `GET /v1/deals`: `/v1/deals/count` — счётчик
 * результатов, `/v1/deals/totals` — итог в гривнах по курсу НБУ на «сегодня» проекта (тикет
 * crm-rates/02), `/v1/deals/export.csv` — выгрузка (право export). Параметры — те же, что у
 * выдачи (deals/board.ts). Монтируется до dealsRoutes, иначе `count` разобрался бы как id
 * сделки. `rootDb` — для порций выгрузки.
 *
 * Счётчик открыт и ключу API (решение владельца 2026-12-05 «б», тикет crm-filters/37):
 * keyRoute в deals/openapi.ts — отметка «доступно ключу», схема параметров и описание OpenAPI;
 * охват роли ключа — тот же dealsWhere, что у выдачи. Итоги и выгрузка — только сессией.
 */
export function dealListRoutes(rootDb: Kysely<Database>) {
  const view = requirePermission('deals', 'view')
  return new OpenAPIHono<PermissionsEnv>()
    .openapi(
      countDealsRoute,
      async (c) => {
        const outcome = await countDeals(c, await dealContext(c))
        return typed(outcome.ok ? c.json<ListCount>(outcome.value) : fail(c, outcome))
      },
      dealInputHook,
    )
    .get('/totals', view, async (c) => {
      const ctx = await dealContext(c)
      const outcome = await dealTotals(c, ctx, await projectToday(ctx))
      return outcome.ok ? c.json<DealTotals>(outcome.value) : fail(c, outcome)
    })
    .get('/export.csv', view, requireStandalone('export'), (c) => exportDeals(c, rootDb))
}
