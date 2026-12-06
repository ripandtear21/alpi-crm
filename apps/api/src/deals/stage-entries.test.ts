import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { type StageDays, StageDaysSchema, timeByStage } from './stage-entries.ts'

// Дни сделки на этапах (тикет crm-pipedrive-look/34). Расчёт отрезков — чистой функцией;
// маршрут — на настоящем PostgreSQL: API ходит ролью приложения, историю входов на этапы
// (deal_stage_entry пишет только триггер базы) тест переписывает служебным подключением, чтобы
// входы были в прошлом. Имена — выдуманные.

const DAY = 86_400_000
const HOUR = 3_600_000

describe('timeByStage', () => {
  const at = (ms: number) => new Date(Date.UTC(2026, 10, 1) + ms)
  const end = at(10 * DAY)

  it('отрезок этапа — до следующего входа, последний — до конца; возврат на этап суммируется', () => {
    const time = timeByStage(
      [
        // Порядок входов в массиве не важен.
        { stageId: 'b', enteredAt: at(2 * DAY) },
        { stageId: 'a', enteredAt: at(0) },
        { stageId: 'a', enteredAt: at(5 * DAY) },
        { stageId: 'b', enteredAt: at(9 * DAY) },
      ],
      end,
    )
    expect(Object.fromEntries(time)).toEqual({ a: 6 * DAY, b: 4 * DAY })
  })

  it('без входов — пусто; вход позже конца — ноль, а не минус', () => {
    expect(timeByStage([], end).size).toBe(0)
    const time = timeByStage([{ stageId: 'a', enteredAt: at(11 * DAY) }], end)
    expect(Object.fromEntries(time)).toEqual({ a: 0 })
  })
})

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

describe('GET /v1/deals/:id/stage-entries', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Участник проекта A с охватом сделок «свои». */
  let ownUser: SignedInUser
  let projectA: string
  let projectB: string
  /** Воронка A: этапы «Новий», «Зустріч», «Договір» по позиции. */
  let pipeline: { id: string; fresh: string; met: string; contract: string }
  /** Этап другой воронки проекта A. */
  let otherStage: string
  let full: KeyClient
  let noDeals: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createPipeline(projectId: string, names: string[]) {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `se${n}`, name: `Воронка ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages = await h.owner
      .insertInto('stage')
      .values(
        names.map((name, index) => ({
          project_id: projectId,
          pipeline_id: id,
          name,
          position: index + 1,
        })),
      )
      .returning(['id', 'position'])
      .execute()
    return { id, stages: stages.sort((x, y) => x.position - y.position).map((s) => s.id) }
  }

  /** Сделка нового контакта в воронке A; ответственный — `ownerId`. */
  async function createDeal({
    ownerId = admin.id,
    stageId,
  }: {
    ownerId?: string | null
    stageId?: string
  } = {}): Promise<string> {
    const contact = await json<{ id: string }>(
      await admin.api('POST', '/v1/contacts', {
        project: projectA,
        body: { firstName: `Клієнт ${++counter}` },
      }),
      201,
    )
    const deal = await json<{ id: string }>(
      await admin.api('POST', '/v1/deals', {
        project: projectA,
        body: {
          title: `Угода ${counter}`,
          pipelineId: pipeline.id,
          contactId: contact.id,
          ownerId,
        },
      }),
      201,
    )
    if (stageId !== undefined) {
      await json(
        await admin.api('POST', `/v1/deals/${deal.id}/stage`, {
          project: projectA,
          body: { stageId },
        }),
      )
    }
    return deal.id
  }

  /** История входов сделки заменяется входами `entries` (дней назад от сейчас). */
  async function rewriteHistory(dealId: string, entries: { stageId: string; daysAgo: number }[]) {
    await h.owner.deleteFrom('deal_stage_entry').where('deal_id', '=', dealId).execute()
    if (entries.length === 0) return
    const now = Date.now()
    await h.owner
      .insertInto('deal_stage_entry')
      .values(
        entries.map((entry) => ({
          project_id: projectA,
          deal_id: dealId,
          stage_id: entry.stageId,
          entered_at: new Date(now - entry.daysAgo * DAY),
        })),
      )
      .execute()
  }

  const get = (user: SignedInUser, dealId: string, project = projectA) =>
    user.api('GET', `/v1/deals/${dealId}/stage-entries`, { project })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_stage_entries')
    admin = await h.signIn('owner')
    ownUser = await h.signIn()
    projectA = (await h.createProject(admin, 'Етапи А')).id
    projectB = (await h.createProject(admin, 'Етапи Б')).id
    await h.addMember(projectA, ownUser.id)
    const ownRole = await createRole(
      h,
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
      }),
    )
    await h.owner
      .updateTable('project_member')
      .set({ role_id: ownRole })
      .where('project_id', '=', projectA)
      .where('user_id', '=', ownUser.id)
      .execute()
    const main = await createPipeline(projectA, ['Новий', 'Зустріч', 'Договір'])
    const [fresh = '', met = '', contract = ''] = main.stages
    pipeline = { id: main.id, fresh, met, contract }
    otherStage = (await createPipeline(projectA, ['Чужий етап'])).stages[0] ?? ''
    full = await createApiKey(h, admin, projectA, await createRole(h, projectA, permissions()))
    noDeals = await createApiKey(
      h,
      admin,
      projectA,
      await createRole(
        h,
        projectA,
        permissions((p) => {
          p.actions.deals = []
        }),
      ),
    )
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('дни по этапам текущей воронки с возвратом на этап; этап другой воронки и будущий — не в ответе', async () => {
    const dealId = await createDeal({ stageId: pipeline.met })
    // «Новий» 12 дней назад, другая воронка 11, «Зустріч» 10, снова «Новий» 9, «Зустріч» 4 — сейчас.
    // Входы сдвинуты на час назад: целые сутки не зависят от длительности запроса.
    await rewriteHistory(dealId, [
      { stageId: pipeline.fresh, daysAgo: 12 + HOUR / DAY },
      { stageId: otherStage, daysAgo: 11 + HOUR / DAY },
      { stageId: pipeline.met, daysAgo: 10 + HOUR / DAY },
      { stageId: pipeline.fresh, daysAgo: 9 + HOUR / DAY },
      { stageId: pipeline.met, daysAgo: 4 + HOUR / DAY },
    ])

    const days = await json<StageDays[]>(await get(admin, dealId))
    // «Новий»: 1 + 5 = 6 суток; «Зустріч»: 1 + 4 (до сейчас) = 5. «Договір» — без истории.
    expect(days).toEqual([
      { stageId: pipeline.fresh, days: 6 },
      { stageId: pipeline.met, days: 5 },
    ])
    for (const item of days) expect(StageDaysSchema.safeParse(item).success).toBe(true)
    // Ключ API с правом «сделки: смотреть» получает то же.
    expect(
      await json<StageDays[]>(await full.api('GET', `/v1/deals/${dealId}/stage-entries`)),
    ).toEqual(days)
  })

  it('у выигранной сделки последний отрезок кончается выигрышем, а не сейчас', async () => {
    const dealId = await createDeal({ stageId: pipeline.met })
    await json(await admin.api('POST', `/v1/deals/${dealId}/win`, { project: projectA, body: {} }))
    await rewriteHistory(dealId, [
      { stageId: pipeline.fresh, daysAgo: 10 + HOUR / DAY },
      { stageId: pipeline.met, daysAgo: 8 + HOUR / DAY },
    ])
    await h.owner
      .updateTable('deal')
      .set({ won_at: new Date(Date.now() - 3 * DAY) })
      .where('id', '=', dealId)
      .execute()

    expect(await json<StageDays[]>(await get(admin, dealId))).toEqual([
      { stageId: pipeline.fresh, days: 2 },
      { stageId: pipeline.met, days: 5 },
    ])
  })

  it('у проигранной сделки последний отрезок кончается проигрышем, а не сейчас', async () => {
    const dealId = await createDeal({ stageId: pipeline.met })
    await json(
      await admin.api('POST', `/v1/deals/${dealId}/lose`, {
        project: projectA,
        body: { lostReasonText: 'Дорого' },
      }),
    )
    await rewriteHistory(dealId, [
      { stageId: pipeline.fresh, daysAgo: 10 + HOUR / DAY },
      { stageId: pipeline.met, daysAgo: 8 + HOUR / DAY },
    ])
    await h.owner
      .updateTable('deal')
      .set({ lost_at: new Date(Date.now() - 6 * DAY) })
      .where('id', '=', dealId)
      .execute()

    expect(await json<StageDays[]>(await get(admin, dealId))).toEqual([
      { stageId: pipeline.fresh, days: 2 },
      { stageId: pipeline.met, days: 2 },
    ])
  })

  it('сделка без истории — пустой список', async () => {
    const dealId = await createDeal()
    await rewriteHistory(dealId, [])
    expect(await json<StageDays[]>(await get(admin, dealId))).toEqual([])
  })

  it('новая сделка: текущий этап — 0 дней по записи триггера', async () => {
    const dealId = await createDeal()
    expect(await json<StageDays[]>(await get(admin, dealId))).toEqual([
      { stageId: pipeline.fresh, days: 0 },
    ])
  })

  it('охват «свои»: чужая сделка — 404 DEAL_NOT_FOUND, своя — видна', async () => {
    const mine = await createDeal({ ownerId: ownUser.id })
    const foreign = await createDeal({ ownerId: admin.id })

    expect(await json<StageDays[]>(await get(ownUser, mine))).toEqual([
      { stageId: pipeline.fresh, days: 0 },
    ])
    const hidden = await get(ownUser, foreign)
    expect(hidden.status).toBe(404)
    expect((await problemOf(hidden)).code).toBe('DEAL_NOT_FOUND')
  })

  it('сделка другого проекта, в корзине и несуществующая — 404; без права на сделки — 403', async () => {
    const dealId = await createDeal()
    // Контекст проекта B: сделка A не видна.
    const foreignProject = await get(admin, dealId, projectB)
    expect(foreignProject.status).toBe(404)
    expect((await problemOf(foreignProject)).code).toBe('DEAL_NOT_FOUND')

    expect((await noDeals.api('GET', `/v1/deals/${dealId}/stage-entries`)).status).toBe(403)

    expect((await get(admin, 'not-a-uuid')).status).toBe(404)
    expect((await get(admin, '00000000-0000-4000-8000-000000000000')).status).toBe(404)

    expect((await admin.api('DELETE', `/v1/deals/${dealId}`, { project: projectA })).status).toBe(
      204,
    )
    const trashed = await get(admin, dealId)
    expect(trashed.status).toBe(404)
    expect((await problemOf(trashed)).code).toBe('DEAL_NOT_FOUND')
  })

  it('маршрут — в описании OpenAPI со схемой StageDays', async () => {
    type Operation = { responses: Record<string, { content?: Record<string, unknown> }> }
    const doc = await json<{
      paths: Record<string, Record<string, Operation>>
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> }
    }>(await full.api('GET', '/v1/openapi.json'))
    expect(doc.paths['/deals/{id}/stage-entries']?.get?.responses['200']?.content).toEqual(
      expect.objectContaining({ 'application/json': expect.anything() }),
    )
    expect(Object.keys(doc.components.schemas.StageDays?.properties ?? {}).sort()).toEqual([
      'days',
      'stageId',
    ])
  })
})
