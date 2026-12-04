import { withProject } from '@alpi/db'
import { fullPermissions, parseFilter } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkJobDetails, BulkJobSummary } from '../bulk/routes.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import type { DealsPage } from '../deals/board.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { compileFilter } from './compile.ts'

// История этапов сделки (тикет crm-filters/15) на настоящем PostgreSQL: строки deal_stage_entry
// пишет триггер базы (migrations/0043_deal_stage_entry.ts) на каждом пути смены этапа — создание
// сделки, карточка, массовая операция, ключ API; условия «етап — був» и «увійшов на етап»
// (filters/compile.ts) — ролью приложения в контексте проекта, относительные даты — в поясе
// проекта. Имена — вымышленные.

/** Часовой пояс проектов по умолчанию (migrations/0001_project_isolation.ts). */
const KYIV = 'Europe/Kyiv'

/** 4 декабря 2026, пятница, 00:30 по Киеву (UTC+2); неделя — с понедельника 30 ноября. */
const NOW = '2026-12-03T22:30:00.000Z'
/** Полночь 1 ноября по Киеву: «після 1 листопада». */
const NOV_1_KYIV = '2026-10-31T22:00:00.000Z'
/** 30 ноября, понедельник, 00:30 по Киеву — эта неделя; по UTC ещё воскресенье 29-го. */
const MON_KYIV = '2026-11-29T22:30:00.000Z'
/** 29 ноября, воскресенье, 23:30 по Киеву — прошлая неделя; по UTC — тоже 29-е. */
const SUN_KYIV = '2026-11-29T21:30:00.000Z'

interface Pipeline {
  id: string
  /** «Новий», «Зустріч проведена», «Договір» — по позиции. */
  fresh: string
  met: string
  contract: string
}

describe('история этапов сделки (crm-filters/15)', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let lostReason: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_stage_history')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Історія етапів А')).id
    projectB = (await h.createProject(admin, 'Історія етапів Б')).id
    const group = await h.owner
      .insertInto('lost_reason_group')
      .values({ project_id: projectA, name: 'Група', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    lostReason = (
      await h.owner
        .insertInto('lost_reason')
        .values({ project_id: projectA, group_id: group.id, name: 'Дорого' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const q = (value: unknown) => encodeURIComponent(JSON.stringify(value))

  async function createPipeline(projectId = projectA): Promise<Pipeline> {
    counter += 1
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `sh${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages = await h.owner
      .insertInto('stage')
      .values(
        ['Новий', 'Зустріч проведена', 'Договір'].map((name, index) => ({
          project_id: projectId,
          pipeline_id: pipeline.id,
          name,
          position: index + 1,
        })),
      )
      .returning(['id', 'position'])
      .execute()
    const at = (position: number) => stages.find((s) => s.position === position)?.id ?? ''
    return { id: pipeline.id, fresh: at(1), met: at(2), contract: at(3) }
  }

  async function insertContact(projectId = projectA): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Этапы истории сделки по порядку входа — служебной ролью. */
  async function stagesOf(dealId: string): Promise<string[]> {
    const rows = await h.owner
      .selectFrom('deal_stage_entry')
      .select('stage_id')
      .where('deal_id', '=', dealId)
      .orderBy('entered_at')
      .execute()
    return rows.map((row) => row.stage_id)
  }

  /** Последний вход сделки — в момент deal.stage_changed_at её текущего этапа. */
  async function lastEntryIsCurrent(dealId: string): Promise<boolean> {
    const { rows } = await sql<{ same: boolean }>`
      select (e.stage_id = d.stage_id and e.entered_at = d.stage_changed_at) as same
      from deal_stage_entry e join deal d on d.id = e.deal_id
      where e.deal_id = ${dealId}
      order by e.entered_at desc
      limit 1
    `.execute(h.owner)
    return rows[0]?.same === true
  }

  describe('запись: каждый путь смены этапа пишет строку', () => {
    const queued: BulkJobMessage[] = []
    const actions = new Map(DEAL_BULK_REGISTRY)
    let bulkApp: ReturnType<typeof createApp>
    let key: KeyClient
    let pipeline: Pipeline

    beforeAll(async () => {
      // Приложение с действиями сделок; очередь — список: операцию выполняет runBulkJob ниже.
      bulkApp = createApp({
        auth: h.auth,
        db: h.appDb,
        bulk: {
          actions,
          enqueue: async (_trx, message) => {
            queued.push(message)
          },
        },
      })
      key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
      pipeline = await createPipeline()
    })

    /** Массовая смена этапа сделок `ids` — так же, как обработчик очереди. */
    async function bulkStage(ids: string[], stageId: string) {
      const started = await json<BulkJobSummary>(
        await admin.call(bulkApp, 'POST', '/v1/bulk-jobs', {
          project: projectA,
          body: { action: 'deals.stage', params: { stageId }, selection: { ids } },
        }),
        202,
      )
      const message = queued.find((m) => m.bulkJobId === started.id)
      if (!message) throw new Error('операции нет в очереди')
      await runBulkJob(h.appDb, actions, message)
      return json<BulkJobDetails>(
        await admin.call(bulkApp, 'GET', `/v1/bulk-jobs/${started.id}`, { project: projectA }),
      )
    }

    it('создание, карточка, массовая операция, ключ API — по строке; смена другого поля — нет', async () => {
      const created = await json<{ id: string; stageId: string }>(
        await admin.api('POST', '/v1/deals', {
          project: projectA,
          body: {
            title: 'Угода з історією',
            pipelineId: pipeline.id,
            contactId: await insertContact(),
          },
        }),
        201,
      )
      const deal = created.id
      expect(created.stageId).toBe(pipeline.fresh)
      expect(await stagesOf(deal)).toEqual([pipeline.fresh])
      expect(await lastEntryIsCurrent(deal)).toBe(true)

      // Карточка: «Змінити етап».
      await json(
        await admin.api('POST', `/v1/deals/${deal}/stage`, {
          project: projectA,
          body: { stageId: pipeline.met },
        }),
      )
      expect(await stagesOf(deal)).toEqual([pipeline.fresh, pipeline.met])
      expect(await lastEntryIsCurrent(deal)).toBe(true)

      // Другое поле сделки — истории этапов не меняет.
      await json(
        await admin.api('PATCH', `/v1/deals/${deal}`, { project: projectA, body: { amount: 5 } }),
      )
      expect(await stagesOf(deal)).toEqual([pipeline.fresh, pipeline.met])

      // Массовая операция «Змінити етап».
      const job = await bulkStage([deal], pipeline.contract)
      expect(job).toMatchObject({ status: 'done' })
      expect(await stagesOf(deal)).toEqual([pipeline.fresh, pipeline.met, pipeline.contract])
      expect(await lastEntryIsCurrent(deal)).toBe(true)

      // Ключ API: обратно на «Зустріч проведена» — второй вход на тот же этап.
      await json(
        await key.api('POST', `/v1/deals/${deal}/stage`, { body: { stageId: pipeline.met } }),
      )
      expect(await stagesOf(deal)).toEqual([
        pipeline.fresh,
        pipeline.met,
        pipeline.contract,
        pipeline.met,
      ])
      expect(await lastEntryIsCurrent(deal)).toBe(true)
    })

    it('массовая смена этапа нескольких сделок — по строке у каждой', async () => {
      const ids: string[] = []
      for (const title of ['Масова 1', 'Масова 2']) {
        const created = await json<{ id: string }>(
          await admin.api('POST', '/v1/deals', {
            project: projectA,
            body: { title, pipelineId: pipeline.id, contactId: await insertContact() },
          }),
          201,
        )
        ids.push(created.id)
      }
      expect(await bulkStage(ids, pipeline.met)).toMatchObject({ status: 'done' })
      for (const id of ids) {
        expect(await stagesOf(id), id).toEqual([pipeline.fresh, pipeline.met])
        expect(await lastEntryIsCurrent(id), id).toBe(true)
      }
    })
  })

  describe('условия «етап — був» и «увійшов на етап»', () => {
    let pipeline: Pipeline
    /** Сделки по сценарию: где побывали и когда. */
    const deal = { went: '', lost: '', now: '', back: '', never: '' }
    let dealB = ''
    let pipelineB: Pipeline

    /**
     * Сделка служебной ролью: вставка на первом этапе, затем смены этапа с их временем — историю
     * пишет триггер (время входа — stage_changed_at).
     */
    async function seedDeal(
      p: Pipeline,
      steps: [stage: string, at: string][],
      projectId = projectA,
    ): Promise<string> {
      const [first, ...rest] = steps
      if (!first) throw new Error('нет этапов')
      counter += 1
      const row = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: `Угода ${counter}`,
          pipeline_id: p.id,
          stage_id: first[0],
          primary_contact_id: await insertContact(projectId),
          created_at: first[1],
          stage_changed_at: first[1],
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      for (const [stage, at] of rest) {
        await h.owner
          .updateTable('deal')
          .set({ stage_id: stage, stage_changed_at: at })
          .where('id', '=', row.id)
          .execute()
      }
      return row.id
    }

    beforeAll(async () => {
      pipeline = await createPipeline()
      const { fresh, met, contract } = pipeline
      // Была на «Зустріч проведена» в октябре и ушла дальше.
      deal.went = await seedDeal(pipeline, [
        [fresh, '2026-10-01T09:00:00.000Z'],
        [met, '2026-10-20T09:00:00.000Z'],
        [contract, '2026-10-25T09:00:00.000Z'],
      ])
      // Была в ноябре, ушла дальше и проиграна.
      deal.lost = await seedDeal(pipeline, [
        [fresh, '2026-10-01T09:00:00.000Z'],
        [met, '2026-11-10T09:00:00.000Z'],
        [contract, '2026-11-12T09:00:00.000Z'],
      ])
      await h.owner
        .updateTable('deal')
        .set({ status: 'lost', lost_reason_id: lostReason, lost_at: '2026-11-13T09:00:00.000Z' })
        .where('id', '=', deal.lost)
        .execute()
      // Стоит там сейчас: вошла в понедельник этой недели по Киеву (по UTC — воскресенье).
      deal.now = await seedDeal(pipeline, [
        [fresh, '2026-11-02T09:00:00.000Z'],
        [met, MON_KYIV],
      ])
      // Входила дважды: в октябре и в воскресенье прошлой недели по Киеву; последний вход решает.
      deal.back = await seedDeal(pipeline, [
        [fresh, '2026-09-01T09:00:00.000Z'],
        [met, '2026-10-01T09:00:00.000Z'],
        [contract, '2026-10-05T09:00:00.000Z'],
        [met, SUN_KYIV],
        [contract, '2026-12-02T09:00:00.000Z'],
      ])
      // Не бывала.
      deal.never = await seedDeal(pipeline, [[fresh, '2026-10-01T09:00:00.000Z']])

      pipelineB = await createPipeline(projectB)
      dealB = await seedDeal(
        pipelineB,
        [
          [pipelineB.fresh, '2026-10-01T09:00:00.000Z'],
          [pipelineB.met, MON_KYIV],
        ],
        projectB,
      )
    })

    /** id сделок воронки по условию в момент NOW — ролью приложения в контексте проекта. */
    async function matching(
      condition: object,
      projectId = projectA,
      pipelineId = pipeline.id,
    ): Promise<string[]> {
      const parsed = parseFilter('deals', {
        and: [{ field: 'pipeline', op: 'eq', value: pipelineId }, condition],
      })
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
      if (!parsed.ok) return []
      const rows = await withProject(h.appDb, projectId, (trx) =>
        trx
          .selectFrom('deal')
          .select('deal.id')
          .where(
            compileFilter('deals', parsed.filter, {
              actorId: admin.id,
              timezone: KYIV,
              now: new Date(NOW),
            }),
          )
          .execute(),
      )
      return rows.map((row) => row.id).sort()
    }

    const sorted = (...ids: string[]) => [...ids].sort()

    it('«Етап — був „Зустріч проведена“»: были там, в том числе ушедшие дальше и проигранные', async () => {
      expect(await matching({ field: 'stage', op: 'was', value: pipeline.met })).toEqual(
        sorted(deal.went, deal.lost, deal.now, deal.back),
      )
      expect(await matching({ field: 'stage', op: 'was', value: [pipeline.contract] })).toEqual(
        sorted(deal.went, deal.lost, deal.back),
      )
      // Текущий этап — тоже «був».
      expect(await matching({ field: 'stage', op: 'was', value: [pipeline.fresh] })).toEqual(
        sorted(deal.went, deal.lost, deal.now, deal.back, deal.never),
      )
    })

    it('«Увійшов на етап» без времени: входила / не входила', async () => {
      const entered = { stage: pipeline.met }
      expect(await matching({ field: 'stageEntered', op: 'eq', value: entered })).toEqual(
        sorted(deal.went, deal.lost, deal.now, deal.back),
      )
      expect(await matching({ field: 'stageEntered', op: 'neq', value: entered })).toEqual([
        deal.never,
      ])
    })

    it('«Увійшов на етап „Зустріч проведена“ після 1 листопада» — по последнему входу', async () => {
      const after = { stage: pipeline.met, at: NOV_1_KYIV }
      expect(await matching({ field: 'stageEntered', op: 'gt', value: after })).toEqual(
        sorted(deal.lost, deal.now, deal.back),
      )
      // До 1 ноября — только та, чей последний вход раньше; у «back» первый вход в октябре, но
      // последний — в ноябре.
      expect(await matching({ field: 'stageEntered', op: 'lt', value: after })).toEqual([deal.went])
    })

    it('«Увійшов на етап — цей тиждень» — в поясе проекта', async () => {
      const thisWeek = { stage: pipeline.met, at: { relative: 'this_week' } }
      // Понедельник 00:30 по Киеву — эта неделя, воскресенье 23:30 — прошлая (по UTC оба — 29-е).
      expect(await matching({ field: 'stageEntered', op: 'eq', value: thisWeek })).toEqual([
        deal.now,
      ])
      expect(await matching({ field: 'stageEntered', op: 'neq', value: thisWeek })).toEqual(
        sorted(deal.went, deal.lost, deal.back, deal.never),
      )
      const lastWeek = { stage: pipeline.met, at: { relative: 'last_week' } }
      expect(await matching({ field: 'stageEntered', op: 'eq', value: lastWeek })).toEqual([
        deal.back,
      ])
    })

    it('список /v1/deals применяет «був»', async () => {
      const filter = q({
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline.id },
          { field: 'stage', op: 'was', value: pipeline.met },
        ],
      })
      const page = await json<DealsPage>(
        await admin.api('GET', `/v1/deals?status=any&limit=200&filter=${filter}`, {
          project: projectA,
        }),
      )
      expect(page.data.map((item) => item.id).sort()).toEqual(
        sorted(deal.went, deal.lost, deal.now, deal.back),
      )
    })

    it('изоляция: в контексте B «був» этапа A не находит ничего, история B не видна в A', async () => {
      // Этап проекта A в фильтре проекта B: ни одной сделки, хотя в A они есть.
      for (const condition of [
        { field: 'stage', op: 'was', value: pipeline.met },
        { field: 'stageEntered', op: 'eq', value: { stage: pipeline.met } },
      ]) {
        expect(
          await matching(condition, projectB, pipelineB.id),
          JSON.stringify(condition),
        ).toEqual([])
      }
      expect(
        await matching({ field: 'stage', op: 'was', value: pipelineB.met }, projectB, pipelineB.id),
      ).toEqual([dealB])
      // Строки истории — только своего проекта.
      const seen = await withProject(h.appDb, projectA, (trx) =>
        trx.selectFrom('deal_stage_entry').select(['deal_id', 'project_id']).execute(),
      )
      expect(seen.length).toBeGreaterThan(0)
      expect(new Set(seen.map((row) => row.project_id))).toEqual(new Set([projectA]))
      expect(seen.map((row) => row.deal_id)).not.toContain(dealB)
    })
  })
})
