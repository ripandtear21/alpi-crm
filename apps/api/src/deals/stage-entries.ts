import { OpenAPIHono, z } from '@hono/zod-openapi'
import { type Ctx, fail, type Outcome, typed } from '../contacts/http.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { IdSchema, jsonContent, keyRoute, pathParams, validationHook } from '../openapi/openapi.ts'
import type { EntityErrorCode } from '../timeline/entity.ts'

// Дни сделки на этапах (тикет crm-pipedrive-look/34): `GET /v1/deals/:id/stage-entries` для
// полосы этапов карточки сделки (apps/web, deal-header.tsx, «N дн. · Этап») и ключа API.
//
// - Источник — история входов на этапы deal_stage_entry (migrations/0043_deal_stage_entry.ts):
//   отрезок этапа — от входа на него до следующего входа сделки (на любой этап, в любой воронке);
//   последний отрезок — до «сейчас» у открытой сделки и до выигрыша или проигрыша у закрытой.
//   Сделка возвращалась на этап — его дни — сумма отрезков. Дни — целые сутки, с округлением
//   вниз.
// - В ответе — только этапы текущей воронки сделки, у которых есть история, в порядке этапов
//   воронки. Этап без входов (сделка на нём не была или пришла с ним без истории) в ответ не
//   попадает: экран показывает у него только название.
// - Право и охват — как у чтения сделки: «сделки: смотреть» на маршруте; сделка вне охвата
//   чтения, в корзине, слитая или чужого проекта — 404 DEAL_NOT_FOUND (timeline/entity.ts,
//   entityFor). Строки истории другого проекта не видны и так: RLS project_isolation.

/** Дни сделки на одном этапе текущей воронки. */
export const StageDaysSchema = z
  .strictObject({
    stageId: IdSchema,
    days: z.number().int().min(0).openapi({
      description:
        'Целых суток на этапе: сумма отрезков от входа на этап до следующего входа (последний — до сейчас, у закрытой сделки — до выигрыша или проигрыша)',
    }),
  })
  .openapi('StageDays')

export type StageDays = z.infer<typeof StageDaysSchema>

/** Вход сделки на этап — строка deal_stage_entry. */
export interface StageEntry {
  stageId: string
  enteredAt: Date
}

/**
 * Время на этапах по входам `entries` (в любом порядке): отрезок этапа — от его входа до
 * следующего по времени входа, последний — до `end`. Миллисекунды по id этапа; отрицательный
 * отрезок (вход позже `end`) — ноль.
 */
export function timeByStage(_entries: readonly StageEntry[], _end: Date): Map<string, number> {
  throw new Error('not implemented')
}

type Result<T> = Outcome<T, EntityErrorCode>

/** Дни сделки `id` на этапах её текущей воронки; проверки — как у чтения сделки. */
async function stageDays(_c: Ctx, _id: string): Promise<Result<StageDays[]>> {
  throw new Error('not implemented')
}

const EXAMPLE = [
  { stageId: '6a1d4f2e-9b3c-4d8a-a7e5-2f0b8c6d4e13', days: 4 },
  { stageId: '9d2e7b4a-1c6f-4a3e-b8d5-7e0f2a9c6b31', days: 0 },
]

export const stageEntriesRoute = keyRoute({
  method: 'get',
  path: '/{id}/stage-entries',
  tags: ['Сделки'],
  summary: 'Дни сделки на этапах',
  description:
    'Сколько целых суток сделка провела на каждом этапе своей текущей воронки, по истории входов на этапы; возвращалась на этап — сумма отрезков. Только этапы с историей, в порядке этапов воронки; этапа без истории в ответе нет. Сделка вне охвата чтения, в корзине или слитая — 404 DEAL_NOT_FOUND.',
  middleware: [requirePermission('deals', 'view')],
  request: { params: pathParams({ id: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42' }) },
  responses: {
    200: {
      description: 'Дни на этапах',
      content: jsonContent(z.array(StageDaysSchema), EXAMPLE),
    },
  },
})

/** Маршрут дней на этапах; монтируется на `/v1/deals`. */
export function stageEntriesRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(
    stageEntriesRoute,
    async (c) => {
      const outcome = await stageDays(c, c.req.param('id') ?? '')
      return typed(outcome.ok ? c.json(outcome.value, 200) : fail(c, outcome))
    },
    validationHook,
  )
  return app
}
