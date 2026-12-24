import type { Database } from '@alpi/db'
import { OpenAPIHono, z } from '@hono/zod-openapi'
import { sql, type Transaction } from 'kysely'
import { type Ctx, fail, type Outcome, ok, typed } from '../contacts/http.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { IdSchema, jsonContent, keyRoute, pathParams, validationHook } from '../openapi/openapi.ts'
import { type EntityErrorCode, entityFor } from '../timeline/entity.ts'
import { sameMoment } from './dates.ts'

// Дни сделки на этапах (тикет crm-pipedrive-look/34): `GET /v1/deals/:id/stage-entries` для
// полосы этапов карточки сделки (apps/web, deal-header.tsx, «N дн. · Этап») и ключа API.
//
// - Источник — история входов на этапы deal_stage_entry (migrations/0043_deal_stage_entry.ts):
//   отрезок этапа — от входа на него до следующего входа сделки (на любой этап, в любой воронке);
//   последний отрезок — до «сейчас» у открытой сделки и до выигрыша или проигрыша у закрытой.
//   Сделка возвращалась на этап — его дни — сумма отрезков. Дни — целые сутки, с округлением
//   вниз.
// - Правка даты выигрыша или проигрыша дней не меняет (тикет crm-deals/28): конец последнего
//   отрезка — дата, с которой сделку закрыли (closedAt).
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
        'Целых суток на этапе: сумма отрезков от входа на этап до следующего входа (последний — до сейчас, у закрытой сделки — до выигрыша или проигрыша; правка их даты дней не меняет)',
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
export function timeByStage(entries: readonly StageEntry[], end: Date): Map<string, number> {
  const sorted = [...entries].sort((a, b) => a.enteredAt.getTime() - b.enteredAt.getTime())
  const time = new Map<string, number>()
  sorted.forEach((entry, index) => {
    const until = sorted[index + 1]?.enteredAt ?? end
    const length = Math.max(0, until.getTime() - entry.enteredAt.getTime())
    time.set(entry.stageId, (time.get(entry.stageId) ?? 0) + length)
  })
  return time
}

const DAY_MS = 86_400_000

type Result<T> = Outcome<T, EntityErrorCode>

/**
 * Дата, с которой сделку закрыли в последний раз, до правок этой даты: от `current`, даты в сделке,
 * по истории назад — «было» каждой правки, до строки самого закрытия (в ней «было» пусто). Правка,
 * которая кончилась другой датой, — не о ней: после неё дату записал Pipedrive, мимо этой истории,
 * и она — уже дата закрытия.
 */
async function closedAt(
  db: Transaction<Database>,
  dealId: string,
  field: 'wonAt' | 'lostAt',
  current: Date,
): Promise<Date> {
  const edits = await db
    .selectFrom('change_log')
    .select(['before', 'after'])
    .where('entity_type', '=', 'deal')
    .where('entity_id', '=', dealId)
    .where('field', '=', field)
    .where('source', 'is', null)
    .orderBy(sql`coalesce(recorded_at, occurred_at)`, 'desc')
    .orderBy('id', 'desc')
    .execute()
  let end = current
  for (const { before, after } of edits) {
    if (typeof before !== 'string' || typeof after !== 'string' || !sameMoment(end, after)) break
    end = new Date(before)
  }
  return end
}

/** Дни сделки `id` на этапах её текущей воронки; проверки — как у чтения сделки. */
async function stageDays(c: Ctx, id: string): Promise<Result<StageDays[]>> {
  const entity = await entityFor(c, 'deal', id, 'read')
  if (!entity.ok) return entity
  const db = c.get('db')
  const deal = await db
    .selectFrom('deal')
    .select(['pipeline_id', 'won_at', 'lost_at'])
    .where('id', '=', entity.value.id)
    .executeTakeFirstOrThrow()
  const entries = await db
    .selectFrom('deal_stage_entry')
    .select(['stage_id', 'entered_at'])
    .where('deal_id', '=', entity.value.id)
    .execute()
  const stages = await db
    .selectFrom('stage')
    .select('id')
    .where('pipeline_id', '=', deal.pipeline_id)
    .where('deleted_at', 'is', null)
    .orderBy('position')
    .orderBy('id')
    .execute()
  // Конец последнего отрезка: у закрытой сделки — выигрыш или проигрыш, у открытой — сейчас.
  const end = deal.won_at
    ? await closedAt(db, entity.value.id, 'wonAt', new Date(deal.won_at))
    : deal.lost_at
      ? await closedAt(db, entity.value.id, 'lostAt', new Date(deal.lost_at))
      : new Date()
  const time = timeByStage(
    entries.map((row) => ({ stageId: row.stage_id, enteredAt: new Date(row.entered_at) })),
    end,
  )
  return ok(
    stages.flatMap((stage) => {
      const ms = time.get(stage.id)
      return ms === undefined ? [] : [{ stageId: stage.id, days: Math.floor(ms / DAY_MS) }]
    }),
  )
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
