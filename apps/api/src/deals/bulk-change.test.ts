import { randomUUID } from 'node:crypto'
import {
  fullPermissions,
  ROLE_TEMPLATES,
  type RolePermissions,
  type UndoReportItem,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BulkAction, BulkActionRegistry } from '../bulk/registry.ts'
import { type BulkJobDetails, type BulkJobSummary, MAX_SELECTED_IDS } from '../bulk/routes.ts'
import type { UndoProgress } from '../history/routes.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { DEAL_CHANGE_REGISTRY } from './bulk-change.ts'

// Массовые действия карточки сделки и их отмена (тикет crm-deals/29) на настоящем PostgreSQL:
// операция запускается маршрутом /v1/bulk-jobs, отмена — маршрутами /v1/history, обе задачи
// выполняет исполнитель массовых операций. Каждое действие — строка CASES: успех, отказ правила,
// отказ по охвату и праву, отмена, правка человека после операции. Имена и названия выдуманные.

type Status = 'open' | 'won' | 'lost'

interface Case {
  action: string
  /** Сделка до операции. */
  from?: Status
  params(): Record<string, unknown>
  /** Поля сделки после операции (не названные — как были). */
  after(): Record<string, unknown>
  /** Своё событие действия на каждую сделку; нет — у действия только deal.updated. */
  event?: string
  /** changed_fields события deal.updated, `custom.<код>` — id поля; нет — события нет. */
  updated?: string[]
  /** Правка человека после операции: путь и тело запроса к сделке. */
  later(): { method: 'POST' | 'PATCH' | 'PUT'; path: string; body?: Record<string, unknown> }
  /** Поля истории операции, которые отмена поэтому пропускает. */
  skipped: string[]
}

describe('массовые действия карточки сделки', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let head: SignedInUser
  let manager: SignedInUser
  let ops: ReturnType<typeof bulkOperations>
  let project: string
  let foreign: string
  let main: { id: string; stages: string[] }
  let other: { id: string; stages: string[] }
  let foreignPipeline: { id: string; stages: string[] }
  let reasonId: string
  let labels: string[]
  let typeId: string
  let group: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_bulk_change')
    admin = await h.signIn('owner')
    head = await h.signIn()
    manager = await h.signIn()
    project = (await h.createProject(admin, 'Масові зміни')).id
    ops = bulkOperations(h, DEAL_CHANGE_REGISTRY, project)
    foreign = (await h.createProject(admin, 'Чужий')).id
    await h.addMember(project, head.id, 'head')
    await h.addMember(project, manager.id, 'manager')
    main = await createPipeline(project)
    other = await createPipeline(project)
    foreignPipeline = await createPipeline(foreign)
    reasonId = await createReason(project)
    labels = [await createLabel(project), await createLabel(project)]
    typeId = await createTaskType(project)
    group = await createGroup(project)
    await createField(project, group, 'city')
    await createField(project, group, 'constructor')
    await createField(project, group, 'always', { mode: 'always' })
    // «Договір» обязателен со второго этапа второй воронки и для выигрыша в ней.
    await createField(project, group, 'contract', {
      mode: 'stages',
      stages: [{ pipelineId: other.id, stageId: other.stages[1] }],
    })
  })

  afterAll(async () => {
    await h?.stop()
  })

  // ---- Данные ---------------------------------------------------------------------------------

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  async function createPipeline(projectId: string) {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `c${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of ['Новий', 'Дзвінок', 'Рішення'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  async function createReason(projectId: string, archived = false): Promise<string> {
    const { id } = await h.owner
      .insertInto('lost_reason_group')
      .values({ project_id: projectId, name: `Група ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const reason = await h.owner
      .insertInto('lost_reason')
      .values({
        project_id: projectId,
        group_id: id,
        name: 'Дорого',
        archived_at: archived ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return reason.id
  }

  async function createLabel(projectId: string): Promise<string> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('deal_label')
      .values({
        project_id: projectId,
        name: `Мітка ${n}`,
        color: 'green',
        position: n,
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createTaskType(projectId: string, archived = false): Promise<string> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('task_type')
      .values({
        project_id: projectId,
        name: `Тип ${n}`,
        icon: 'call',
        sort: 100 + n,
        archived_at: archived ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createGroup(projectId: string): Promise<string> {
    const created = await json<{ id: string }>(
      await admin.call(ops.app, 'POST', '/v1/field-groups', {
        project: projectId,
        body: { entity: 'deal', nameUk: `Група ${++counter}` },
      }),
      201,
    )
    return created.id
  }

  const createField = async (
    projectId: string,
    groupId: string,
    code: string,
    required?: Record<string, unknown>,
  ) =>
    json<{ id: string }>(
      await admin.call(ops.app, 'POST', '/v1/fields', {
        project: projectId,
        body: {
          groupId,
          nameUk: `Поле ${code}`,
          code,
          type: 'text',
          ...(required && { required }),
        },
      }),
      201,
    )

  /** Сделки служебным подключением: операций и истории не оставляют. */
  async function seed(
    count: number,
    {
      status = 'open',
      owner = manager.id,
      custom = {},
      labelIds = [],
      projectId = project,
      pipeline = main,
    }: {
      status?: Status | undefined
      owner?: string | null
      custom?: Record<string, unknown>
      labelIds?: string[]
      projectId?: string
      pipeline?: { id: string; stages: string[] }
    } = {},
  ): Promise<string[]> {
    const rows = await h.owner
      .insertInto('deal')
      .values(
        Array.from({ length: count }, () => ({
          project_id: projectId,
          title: `Угода ${++counter}`,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stages[0] ?? '',
          owner_id: owner,
          amount: 100,
          currency: 'UAH',
          expected_close_date: '2026-12-01',
          status,
          won_at: status === 'won' ? new Date('2026-11-01T10:00:00.000Z') : null,
          lost_at: status === 'lost' ? new Date('2026-11-02T10:00:00.000Z') : null,
          lost_reason_id: status === 'lost' ? reasonId : null,
          lost_comment: status === 'lost' ? 'Передумали' : null,
          custom: JSON.stringify({ always: 'є', ...custom }),
        })),
      )
      .returning('id')
      .execute()
    const ids = rows.map((row) => row.id)
    if (labelIds.length > 0) {
      await h.owner
        .insertInto('deal_label_link')
        .values(
          ids.flatMap((deal_id) =>
            labelIds.map((label_id) => ({
              project_id: projectId,
              deal_id,
              label_id,
              created_by: admin.id,
            })),
          ),
        )
        .execute()
    }
    return ids
  }

  interface Snapshot {
    pipelineId: string
    stageId: string
    status: string
    wonAt: string | null
    lostAt: string | null
    lostReasonId: string | null
    lostReasonText: string | null
    lostComment: string | null
    amount: number
    currency: string
    expectedCloseDate: string | null
    custom: Record<string, unknown>
    labelIds: string[]
  }

  /** Сделка, как её отдаёт API: всё, что могли поменять действия. */
  async function snapshot(id: string): Promise<Snapshot> {
    const deal = await json<Snapshot>(
      await admin.call(ops.app, 'GET', `/v1/deals/${id}`, { project }),
      200,
    )
    const { pipelineId, stageId, status, wonAt, lostAt, lostReasonId, lostReasonText } = deal
    const { lostComment, amount, currency, expectedCloseDate, custom, labelIds } = deal
    return {
      ...{ pipelineId, stageId, status, wonAt, lostAt, lostReasonId, lostReasonText },
      ...{ lostComment, amount, currency, expectedCloseDate, custom, labelIds },
    }
  }

  const tasksOf = (ids: readonly string[]) =>
    h.owner
      .selectFrom('task')
      .select(['id', 'deal_id', 'owner_id', 'subject', 'deleted_at', 'done_at'])
      .where('deal_id', 'in', [...ids])
      .execute()

  // ---- Операции -------------------------------------------------------------------------------

  const details = (jobId: string) => ops.details(admin, jobId)

  /** Операция от имени `who`, выполненная до конца порциями по 2; её итог с журналом ошибок. */
  async function bulk(...args: Parameters<typeof ops.bulk>): Promise<BulkJobDetails> {
    const done = await ops.bulk(...args)
    expect(done.status).toBe('done')
    return done
  }

  /** Отмена операции задачи `jobId`, по умолчанию администратором; отчёт. */
  async function undo(jobId: string, who = admin): Promise<UndoProgress> {
    const report = await ops.undo(who, jobId)
    expect(report.status).toBe('done')
    return report
  }

  const events = (type: string, ids: readonly string[]) =>
    h.owner
      .selectFrom('webhook_event')
      .select(['entity_id', 'actor_id'])
      .where('type', '=', type)
      .where('entity_id', 'in', [...ids])
      .execute()

  /** changed_fields всех событий deal.updated сделок `ids`: по списку на событие. */
  async function updates(ids: readonly string[]) {
    const rows = await h.owner
      .selectFrom('webhook_event')
      .select(['entity_id', 'body'])
      .where('type', '=', 'deal.updated')
      .where('entity_id', 'in', [...ids])
      .execute()
    return rows
      .map(({ entity_id, body }) => {
        const { changed_fields } = (body as { data: { changed_fields: string[] } }).data
        return [entity_id, changed_fields] as const
      })
      .sort(([a], [b]) => a.localeCompare(b))
  }

  /** `times` событий deal.updated с полями `fields` у каждой сделки `ids`. */
  async function expectUpdates(ids: readonly string[], fields: string[] = [], times = 1) {
    const definitions = await h.owner
      .selectFrom('field_definition')
      .select(['id', 'code'])
      .where('project_id', '=', project)
      .execute()
    const names = fields.map((field) => {
      const own = definitions.find(({ code }) => field === `custom.${code}`)
      return own?.id ?? field
    })
    const each = Array.from({ length: names.length === 0 ? 0 : times }, () => names)
    const sorted = [...ids].sort((a, b) => a.localeCompare(b))
    expect(await updates(ids)).toEqual(sorted.flatMap((id) => each.map((names) => [id, names])))
  }

  /** Права шаблона «керівник», поправленные `change`, — новому участнику проекта. */
  async function limitedHead(change: (permissions: RolePermissions) => void) {
    const template = ROLE_TEMPLATES.find((t) => t.key === 'head')
    const permissions = structuredClone(template?.permissions) as RolePermissions
    change(permissions)
    const user = await h.signIn()
    await h.addMember(project, user.id, 'manager')
    await setRole(user.id, await createRole(h, project, permissions))
    return user
  }

  const setRole = (userId: string, roleId: string) =>
    h.owner
      .updateTable('project_member')
      .set({ role_id: roleId })
      .where('project_id', '=', project)
      .where('user_id', '=', userId)
      .execute()

  const codes = (job: BulkJobDetails) => job.errors.map((e) => e.code)

  const skipped = (items: readonly UndoReportItem[]) =>
    items.filter((i) => i.outcome === 'skipped').map((i) => `${i.field}:${i.reason}`)

  const WON = '2026-10-05T09:30:00.000Z'
  const LOST = '2026-10-06T09:30:00.000Z'
  const NOT_LOST = {
    lostAt: null,
    lostReasonId: null,
    lostReasonText: null,
    lostComment: null,
  }

  const CASES: Case[] = [
    {
      action: 'deals.win',
      from: 'lost',
      params: () => ({ wonAt: WON }),
      after: () => ({ status: 'won', wonAt: WON, ...NOT_LOST }),
      event: 'deal.won',
      later: () => ({ method: 'POST', path: '/reopen' }),
      skipped: ['status', 'wonAt', 'lostAt', 'lostReasonId', 'lostComment'],
    },
    {
      action: 'deals.lose',
      from: 'won',
      params: () => ({ lostReasonId: reasonId, lostComment: 'Обрали інших', lostAt: LOST }),
      after: () => ({
        ...{ status: 'lost', wonAt: null, lostAt: LOST },
        ...{ lostReasonId: reasonId, lostComment: 'Обрали інших' },
      }),
      event: 'deal.lost',
      later: () => ({ method: 'POST', path: '/lose', body: { lostComment: 'Інше' } }),
      skipped: ['status', 'wonAt', 'lostAt', 'lostReasonId', 'lostComment'],
    },
    {
      action: 'deals.reopen',
      from: 'lost',
      params: () => ({}),
      after: () => ({ status: 'open', ...NOT_LOST }),
      event: 'deal.reopened',
      later: () => ({ method: 'POST', path: '/win' }),
      skipped: ['status', 'lostAt', 'lostReasonId', 'lostComment'],
    },
    {
      action: 'deals.label_add',
      params: () => ({ labelId: labels[1] }),
      after: () => ({ labelIds: labels }),
      updated: ['labelIds'],
      later: () => ({ method: 'PUT', path: `/labels/${labels[1]}`, body: {} }),
      skipped: ['labels'],
    },
    {
      action: 'deals.label_remove',
      params: () => ({ labelId: labels[0] }),
      after: () => ({ labelIds: [] }),
      updated: ['labelIds'],
      later: () => ({ method: 'PUT', path: `/labels/${labels[1]}`, body: {} }),
      skipped: ['labels'],
    },
    {
      action: 'deals.field',
      params: () => ({ custom: { city: 'Київ' } }),
      after: () => ({ custom: { always: 'є', city: 'Київ' } }),
      updated: ['custom.city'],
      later: () => ({ method: 'PATCH', path: '', body: { custom: { city: 'Львів' } } }),
      skipped: ['custom.city'],
    },
    {
      action: 'deals.amount',
      params: () => ({ amount: 250.5, currency: 'EUR' }),
      after: () => ({ amount: 250.5, currency: 'EUR' }),
      updated: ['amount', 'currency'],
      later: () => ({ method: 'PATCH', path: '', body: { amount: 300 } }),
      skipped: ['amount', 'currency'],
    },
    {
      action: 'deals.close_date',
      params: () => ({ expectedCloseDate: null }),
      after: () => ({ expectedCloseDate: null }),
      updated: ['expectedCloseDate'],
      later: () => ({ method: 'PATCH', path: '', body: { expectedCloseDate: '2027-01-15' } }),
      skipped: ['expectedCloseDate'],
    },
    {
      action: 'deals.move',
      params: () => ({
        ...{ pipelineId: other.id, stageId: other.stages[1] },
        custom: { contract: 'Д-1' },
      }),
      after: () => ({
        ...{ pipelineId: other.id, stageId: other.stages[1] },
        custom: { always: 'є', contract: 'Д-1' },
      }),
      event: 'deal.stage_changed',
      updated: ['custom.contract'],
      later: () => ({ method: 'POST', path: '/stage', body: { stageId: other.stages[2] } }),
      skipped: ['custom.contract', 'pipelineId', 'stageId'],
    },
  ]

  describe.each(CASES)('$action', (c) => {
    const seedCase = (count: number, owner?: string) =>
      seed(count, { status: c.from, labelIds: [labels[0] ?? ''], ...(owner ? { owner } : {}) })

    it('меняет сделки с событием на каждую, как карточка; отмена возвращает всё', async () => {
      const ids = await seedCase(3)
      const before = await Promise.all(ids.map(snapshot))

      const job = await bulk(head, c.action, ids, c.params())

      expect(job).toMatchObject({ total: 3, processed: 3, failed: 0 })
      for (const [i, id] of ids.entries()) {
        expect(await snapshot(id)).toEqual({ ...before[i], ...c.after() })
      }
      if (c.event) {
        const sent = await events(c.event, ids)
        expect(sent.map((e) => e.entity_id).sort()).toEqual([...ids].sort())
        expect(new Set(sent.map((e) => e.actor_id))).toEqual(new Set([head.id]))
      }
      await expectUpdates(ids, c.updated)

      const report = await undo(job.id)

      expect(report.counts.records).toEqual({ reverted: 3, skipped: 0 })
      for (const [i, id] of ids.entries()) expect(await snapshot(id)).toEqual(before[i])
      // Отмена — такая же правка: ещё по одному событию.
      await expectUpdates(ids, c.updated, 2)
    })

    it('сделку, изменённую после операции, отмена не трогает, остальные возвращает', async () => {
      const ids = await seedCase(2)
      const [edited = '', plain = ''] = ids
      const before = await snapshot(plain)
      const job = await bulk(head, c.action, ids, c.params())
      const { method, path, body } = c.later()
      const url = `/v1/deals/${edited}${path}`
      if (c.action === 'deals.label_add') {
        // Повторно поставленная метка — не правка: человек снимает её и ставит снова.
        await admin.call(ops.app, 'DELETE', url, { project })
      }
      await json(await admin.call(ops.app, method, url, { project, ...(body ? { body } : {}) }))
      const mine = await snapshot(edited)

      const report = await undo(job.id)

      expect(await snapshot(edited)).toEqual(mine)
      expect(await snapshot(plain)).toEqual(before)
      const items = report.items.filter((i) => i.entityId === edited)
      expect(skipped(items).sort()).toEqual(c.skipped.map((f) => `${f}:CHANGED_AFTER`).sort())
      expect(items.every((i) => i.laterEdit?.actorId === admin.id)).toBe(true)
    })

    it('без права на действие — 403; сделка вне охвата — OUT_OF_SCOPE и не меняется', async () => {
      const [mine = ''] = await seedCase(1)
      expect((await ops.launch(manager, c.action, [mine], c.params())).status).toBe(403)
      const reader = await limitedHead((p) => {
        p.actions.deals = ['view']
      })
      expect((await ops.launch(reader, c.action, [mine], c.params())).status).toBe(403)

      const narrow = await limitedHead((p) => {
        p.scopes.deals.write = 'own'
      })
      const before = await snapshot(mine)
      const [own = ''] = await seedCase(1, narrow.id)
      const job = await bulk(narrow, c.action, [mine, own], c.params())
      expect(job.errors).toMatchObject([{ recordId: mine, code: 'OUT_OF_SCOPE' }])
      expect(await snapshot(mine)).toEqual(before)
      expect(await snapshot(own)).toEqual({ ...before, ...c.after() })
    })

    it('право отняли между порциями — остальные сделки не меняются', async () => {
      const ids = await seedCase(4)
      const before = await snapshot(ids[3] ?? '')
      const who = await limitedHead(() => {})
      const job = await json<BulkJobSummary>(await ops.launch(who, c.action, ids, c.params()), 202)
      await expect(
        ops.run(job.id, {
          batchSize: 2,
          signal: AbortSignal.abort(),
        }),
      ).rejects.toThrow('обработчик остановлен')
      const template = ROLE_TEMPLATES.find((t) => t.key === 'head')
      const permissions = structuredClone(template?.permissions) as RolePermissions
      permissions.actions.deals = ['view']
      await setRole(who.id, await createRole(h, project, permissions))

      await ops.run(job.id, { batchSize: 2 })

      expect(codes(await details(job.id))).toEqual(['PERMISSION_DENIED', 'PERMISSION_DENIED'])
      expect(await snapshot(ids[0] ?? '')).toEqual({ ...before, ...c.after() })
      expect(await snapshot(ids[3] ?? '')).toEqual(before)
    })

    it('сделка чужого проекта — OUT_OF_SCOPE и не меняется; ключу API — 403', async () => {
      const [alien = ''] = await seed(1, {
        ...{ projectId: foreign, pipeline: foreignPipeline, owner: admin.id },
      })
      const row = () =>
        h.owner.selectFrom('deal').selectAll().where('id', '=', alien).executeTakeFirstOrThrow()
      const before = await row()
      expect(codes(await bulk(head, c.action, [alien], c.params()))).toEqual(['OUT_OF_SCOPE'])
      expect(await row()).toEqual(before)

      const key = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      const res = await key.call(ops.app, 'POST', '/v1/bulk-jobs', {
        body: { action: c.action, selection: { ids: [alien] }, params: c.params() },
      })
      expect(await json<{ code: string }>(res, 403)).toMatchObject({ code: 'API_KEY_NOT_ALLOWED' })
    })
  })

  // ---- Выбор ----------------------------------------------------------------------------------

  it('выбор из 10 000 сделок запускается одним запросом', async () => {
    const ids = Array.from({ length: MAX_SELECTED_IDS }, () => randomUUID())
    const job = await json<BulkJobSummary>(await ops.launch(head, 'deals.reopen', ids), 202)
    const { selection } = await h.owner
      .selectFrom('bulk_job')
      .select('selection')
      .where('id', '=', job.id)
      .executeTakeFirstOrThrow()
    expect(selection).toEqual({ ids })
  })

  it('id заглавными буквами — та же сделка, один раз', async () => {
    const [id = ''] = await seed(1, { status: 'won' })
    const job = await bulk(head, 'deals.reopen', [id.toUpperCase(), id])
    expect(job).toMatchObject({ total: 1, failed: 0 })
    expect((await snapshot(id)).status).toBe('open')
  })

  // ---- Правила значений -----------------------------------------------------------------------

  describe('отказ до запуска: 400 INVALID_PARAMS с кодом причины', () => {
    const refused = async (action: string, params: Record<string, unknown>, who = head) => {
      const [id = ''] = await seed(1)
      const body = await json<{ code: string; detail: string; details?: { code: string } }>(
        await ops.launch(who, action, [id], params),
        400,
      )
      expect(body.code).toBe('INVALID_PARAMS')
      return body
    }

    it.each([
      ['deals.win', { wonAt: '2999-01-01T00:00:00.000Z' }, 'DEAL_DATE_IN_FUTURE'],
      ['deals.win', { lostAt: LOST }, 'INVALID_DEAL'],
      ['deals.lose', { lostReasonId: randomUUID() }, 'LOST_REASON_NOT_FOUND'],
      ['deals.lose', { lostComment: 5 }, 'INVALID_DEAL'],
      ['deals.reopen', { status: 'open' }, 'INVALID_DEAL'],
      ['deals.label_add', { labelId: randomUUID() }, 'LABEL_NOT_FOUND'],
      ['deals.label_remove', {}, 'INVALID_DEAL'],
      ['deals.field', { custom: {} }, 'INVALID_DEAL'],
      ['deals.field', { custom: { city: 5 } }, 'CUSTOM_FIELD_INVALID'],
      ['deals.amount', { amount: -1, currency: 'UAH' }, 'INVALID_DEAL'],
      ['deals.amount', { amount: 5 }, 'INVALID_DEAL'],
      ['deals.close_date', { expectedCloseDate: '2026-02-31' }, 'INVALID_DEAL'],
      ['deals.close_date', {}, 'INVALID_DEAL'],
      ['deals.task', { typeId: randomUUID() }, 'TASK_TYPE_NOT_FOUND'],
      ['deals.task', { subject: 'Без типу' }, 'INVALID_TASK'],
      ['deals.move', { pipelineId: randomUUID() }, 'PIPELINE_NOT_FOUND'],
    ])('%s %j → %s', async (action, params, code) => {
      expect((await refused(action, params)).details?.code).toBe(code)
    })

    it('архивные причина и тип задачи, задача с датой конца без начала, очистка поля переносом', async () => {
      const archived = { lostReasonId: await createReason(project, true) }
      expect((await refused('deals.lose', archived)).details?.code).toBe('LOST_REASON_ARCHIVED')
      const type = { typeId: await createTaskType(project, true) }
      expect((await refused('deals.task', type)).details?.code).toBe('TASK_TYPE_ARCHIVED')
      const endless = { typeId, endDate: '2026-12-30' }
      expect((await refused('deals.task', endless)).details?.code).toBe('INVALID_TASK')
      const clearing = { pipelineId: other.id, custom: { city: null } }
      expect((await refused('deals.move', clearing)).details?.code).toBe('INVALID_DEAL')
    })

    it('метка, причина, воронка и тип задачи чужого проекта — как несуществующие', async () => {
      const label = { labelId: await createLabel(foreign) }
      expect((await refused('deals.label_add', label)).details?.code).toBe('LABEL_NOT_FOUND')
      const reason = { lostReasonId: await createReason(foreign) }
      expect((await refused('deals.lose', reason)).details?.code).toBe('LOST_REASON_NOT_FOUND')
      const pipeline = { pipelineId: foreignPipeline.id }
      expect((await refused('deals.move', pipeline)).details?.code).toBe('PIPELINE_NOT_FOUND')
      const type = { typeId: await createTaskType(foreign) }
      expect((await refused('deals.task', type)).details?.code).toBe('TASK_TYPE_NOT_FOUND')
    })

    it('поле скрытой группы — как несуществующее, без названия; «только чтение» — свой отказ', async () => {
      const secret = await createGroup(project)
      await createField(project, secret, 'secret')
      const blind = await limitedHead((p) => {
        p.fieldGroups[secret] = 'hidden'
      })
      const reader = await limitedHead((p) => {
        p.fieldGroups[secret] = 'read'
      })
      for (const [action, rest] of [
        ['deals.field', {}],
        ['deals.move', { pipelineId: other.id }],
      ] as const) {
        const ask = (code: string, who: SignedInUser) =>
          refused(action, { ...rest, custom: { [code]: 'х' } }, who)
        const hidden = await ask('secret', blind)
        expect(hidden.details?.code).toBe('CUSTOM_FIELD_UNKNOWN')
        expect(hidden).toEqual(await ask('nothing', blind))
        expect(JSON.stringify(hidden)).not.toContain('secret')
        expect((await ask('secret', reader)).details?.code).toBe('CUSTOM_FIELD_READ_ONLY')
      }
    })
  })

  describe('отказ правила на одной сделке: она в журнале, остальные меняются', () => {
    it('выигрыш: обязательное поле пусто — STAGE_REQUIREMENTS_MISSING с кодом поля', async () => {
      const [empty = ''] = await seed(1, { pipeline: other })
      const [filled = ''] = await seed(1, { pipeline: other, custom: { contract: 'Д-2' } })
      const job = await bulk(head, 'deals.win', [empty, filled])
      // Журнал называет сделку её названием (тикет crm-tasks/17).
      const { title } = await json<{ title: string }>(
        await head.call(ops.app, 'GET', `/v1/deals/${empty}`, { project }),
        200,
      )
      expect(job.errors).toMatchObject([
        { recordId: empty, title, code: 'STAGE_REQUIREMENTS_MISSING' },
      ])
      expect(job.errors[0]?.message).toContain('contract')
      expect((await snapshot(empty)).status).toBe('open')
      expect((await snapshot(filled)).status).toBe('won')
    })

    it('проигрыш без причины, когда проект её требует, — LOST_REASON_REQUIRED', async () => {
      const settings = (lostReasonRequired: boolean) =>
        admin.call(ops.app, 'PUT', '/project/settings', { project, body: { lostReasonRequired } })
      await json(await settings(true))
      try {
        const ids = await seed(1)
        expect(codes(await bulk(head, 'deals.lose', ids))).toEqual(['LOST_REASON_REQUIRED'])
        expect((await snapshot(ids[0] ?? '')).status).toBe('open')
      } finally {
        await json(await settings(false))
      }
    })

    it('открыть заново на удалённом этапе — STAGE_DELETED', async () => {
      const gone = await createPipeline(project)
      const ids = await seed(1, { status: 'won', pipeline: gone })
      await deleteStage(gone.stages[0])
      expect(codes(await bulk(head, 'deals.reopen', ids))).toEqual(['STAGE_DELETED'])
    })

    it('метка сверх предела — DEAL_LABEL_LIMIT_REACHED', async () => {
      const many: string[] = []
      for (let i = 0; i < 100; i++) many.push(await createLabel(project))
      const [full = ''] = await seed(1, { labelIds: many })
      const [free = ''] = await seed(1)
      const job = await bulk(head, 'deals.label_add', [full, free], { labelId: labels[0] })
      expect(job.errors).toMatchObject([{ recordId: full, code: 'DEAL_LABEL_LIMIT_REACHED' }])
      expect((await snapshot(free)).labelIds).toEqual([labels[0]])
    })

    it('очистить обязательное поле нельзя — REQUIRED_FIELDS_MISSING; необязательное — можно', async () => {
      const ids = await seed(2, { custom: { city: 'Одеса' } })
      const always = await bulk(head, 'deals.field', ids, { custom: { always: null } })
      expect(codes(always)).toEqual(['REQUIRED_FIELDS_MISSING', 'REQUIRED_FIELDS_MISSING'])
      expect((await bulk(head, 'deals.field', ids, { custom: { city: null } })).failed).toBe(0)
      expect((await snapshot(ids[0] ?? '')).custom).toEqual({ always: 'є' })
    })

    it('поле с кодом constructor: пустое пишется, а в истории прежнего значения нет', async () => {
      const [id = ''] = await seed(1)
      const job = await bulk(head, 'deals.field', [id], { custom: { constructor: 'Блок' } })
      expect(job.failed).toBe(0)
      const row = await h.owner
        .selectFrom('change_log')
        .select(['before', 'after'])
        .where('entity_id', '=', id)
        .where('field', '=', 'custom.constructor')
        .executeTakeFirstOrThrow()
      expect(row).toEqual({ before: null, after: 'Блок' })
      expect((await undo(job.id)).counts.records.reverted).toBe(1)
      expect((await snapshot(id)).custom).toEqual({ always: 'є' })
    })
  })

  const deleteStage = (id: string | undefined, deleted = true) =>
    h.owner
      .updateTable('stage')
      .set({ deleted_at: deleted ? new Date() : null })
      .where('id', '=', id ?? '')
      .execute()

  // ---- Сумма и товары -------------------------------------------------------------------------

  it('сумма сделки с товарами: меняется, как при ручной правке; отмена её не трогает (DEAL_HAS_PRODUCTS)', async () => {
    const [id = ''] = await seed(1)
    const product = await h.owner
      .insertInto('product')
      .values({ project_id: project, name: `Товар ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    await json(
      await admin.call(ops.app, 'POST', `/v1/deals/${id}/products`, {
        project,
        body: { productId: product.id, quantity: 2, unitPrice: 40 },
      }),
      201,
    )
    const job = await bulk(head, 'deals.amount', [id], { amount: 70, currency: 'UAH' })
    expect(job.failed).toBe(0)
    expect((await snapshot(id)).amount).toBe(70)
    const report = await undo(job.id)
    expect(report.items).toMatchObject([
      { field: 'amount', reason: 'REFUSED', detail: 'DEAL_HAS_PRODUCTS' },
    ])
    expect((await snapshot(id)).amount).toBe(70)
  })

  it('дата, которую мимо истории уже вернули к прежней, отмене не мешает, другая — остаётся', async () => {
    const ids = await seed(2)
    const [back = '', other = ''] = ids
    const before = await Promise.all(ids.map(snapshot))
    const job = await bulk(head, 'deals.close_date', ids, { expectedCloseDate: '2027-02-01' })
    // Как синхронизация с Pipedrive: без строки истории.
    const write = (id: string, date: string | null) =>
      h.owner.updateTable('deal').set({ expected_close_date: date }).where('id', '=', id).execute()
    await write(back, before[0]?.expectedCloseDate ?? null)
    await write(other, '2027-03-01')

    const report = await undo(job.id)

    expect(report.items.filter((i) => i.entityId === back)).toMatchObject([
      { field: 'expectedCloseDate', outcome: 'reverted', reason: null },
    ])
    expect(await snapshot(back)).toEqual(before[0])
    expect(report.items.filter((i) => i.entityId === other)).toMatchObject([
      { field: 'expectedCloseDate', reason: 'CHANGED_AFTER', laterEdit: null },
    ])
    expect((await snapshot(other)).expectedCloseDate).toBe('2027-03-01')
  })

  // ---- Перенос --------------------------------------------------------------------------------

  describe('перенос в другую воронку', () => {
    it('заполняет только пустые поля; без значения — в журнал с причиной, остальные переносятся', async () => {
      const [empty = ''] = await seed(1)
      const [filled = ''] = await seed(1, { custom: { contract: 'Старий' } })
      const target = { pipelineId: other.id, stageId: other.stages[1] }

      const strict = await bulk(head, 'deals.move', [empty, filled], target)
      expect(strict.errors).toMatchObject([{ recordId: empty, code: 'STAGE_REQUIREMENTS_MISSING' }])
      expect(await snapshot(empty)).toMatchObject({ pipelineId: main.id })
      expect(await snapshot(filled)).toMatchObject(target)
      await undo(strict.id)

      const job = await bulk(head, 'deals.move', [empty, filled], {
        ...target,
        custom: { contract: 'Новий' },
      })
      expect(job.failed).toBe(0)
      expect((await snapshot(empty)).custom).toMatchObject({ contract: 'Новий' })
      expect((await snapshot(filled)).custom).toMatchObject({ contract: 'Старий' })

      // Отмена опустошает только то, что заполнил перенос.
      await undo(job.id)
      expect(await snapshot(empty)).toMatchObject({ pipelineId: main.id, custom: { always: 'є' } })
      expect((await snapshot(filled)).custom).toMatchObject({ contract: 'Старий' })
    })

    it('без этапа — на первый этап воронки', async () => {
      const [id = ''] = await seed(1)
      await bulk(head, 'deals.move', [id], { pipelineId: other.id })
      expect(await snapshot(id)).toMatchObject({ pipelineId: other.id, stageId: other.stages[0] })
    })

    it('прежний этап удалён — отказ по его сделкам: остаются в новой воронке с полями, остальные вернулись', async () => {
      const from = await createPipeline(project)
      const [stuck = ''] = await seed(1, { pipeline: from })
      const [free = ''] = await seed(1)
      const job = await bulk(head, 'deals.move', [stuck, free], {
        ...{ pipelineId: other.id, stageId: other.stages[1] },
        custom: { contract: 'Д-3' },
      })
      await deleteStage(from.stages[0])

      const report = await undo(job.id)

      expect(report.counts.records).toEqual({ reverted: 1, skipped: 1 })
      const refusedItems = report.items.filter((i) => i.entityId === stuck)
      expect(refusedItems).toMatchObject([{ reason: 'REFUSED', detail: 'STAGE_DELETED' }])
      expect(await snapshot(stuck)).toMatchObject({
        ...{ pipelineId: other.id, stageId: other.stages[1] },
        custom: { contract: 'Д-3' },
      })
      expect(await snapshot(free)).toMatchObject({ pipelineId: main.id, stageId: main.stages[0] })
    })
  })

  // ---- Отмена: редкие случаи ------------------------------------------------------------------

  describe('отмена', () => {
    it('причину проигрыша убрали в архив — отказ по сделке: она остаётся выигранной', async () => {
      const [id = ''] = await seed(1, { status: 'lost' })
      const job = await bulk(head, 'deals.win', [id])
      const archive = (archived_at: Date | null) =>
        h.owner.updateTable('lost_reason').set({ archived_at }).where('id', '=', reasonId).execute()
      await archive(new Date())
      try {
        const report = await undo(job.id)
        expect(new Set(report.items.map((i) => i.detail))).toEqual(
          new Set(['LOST_REASON_ARCHIVED']),
        )
        expect((await snapshot(id)).status).toBe('won')
      } finally {
        await archive(null)
      }
    })

    it('выиграна, а её этап удалён — открыться некуда: STAGE_DELETED', async () => {
      const gone = await createPipeline(project)
      const [id = ''] = await seed(1, { pipeline: gone })
      const job = await bulk(head, 'deals.win', [id])
      await deleteStage(gone.stages[0])
      const report = await undo(job.id)
      expect(new Set(report.items.map((i) => i.detail))).toEqual(new Set(['STAGE_DELETED']))
      expect((await snapshot(id)).status).toBe('won')
    })

    it('метки, которые поставили мимо истории, остаются; удалённую из справочника не вернуть', async () => {
      const [id = ''] = await seed(1)
      const job = await bulk(head, 'deals.label_add', [id], { labelId: labels[0] })
      // Так пишет перенос из Pipedrive: без строки истории.
      await h.owner
        .insertInto('deal_label_link')
        .values({
          ...{ project_id: project, deal_id: id, label_id: labels[1] ?? '' },
          created_by: admin.id,
        })
        .execute()
      expect((await undo(job.id)).counts.records.reverted).toBe(1)
      expect((await snapshot(id)).labelIds).toEqual([labels[1]])

      const doomed = await createLabel(project)
      const [marked = ''] = await seed(1, { labelIds: [doomed] })
      const removal = await bulk(head, 'deals.label_remove', [marked], { labelId: doomed })
      await h.owner.deleteFrom('deal_label').where('id', '=', doomed).execute()
      expect((await undo(removal.id)).items).toMatchObject([
        { reason: 'REFUSED', detail: 'LABEL_NOT_FOUND' },
      ])
    })

    it('метку, которую поставила операция, уже удалили из справочника — отмена проходит', async () => {
      const doomed = await createLabel(project)
      const ids = await seed(2, { labelIds: [labels[0] ?? ''] })
      const job = await bulk(head, 'deals.label_add', ids, { labelId: doomed })
      await h.owner.deleteFrom('deal_label').where('id', '=', doomed).execute()

      expect((await undo(job.id)).counts.records).toEqual({ reverted: 2, skipped: 0 })
      for (const id of ids) expect((await snapshot(id)).labelIds).toEqual([labels[0]])
    })

    it('поле итога, которого операция не меняла, сменили до неё мимо истории — отмена проходит', async () => {
      const [id = ''] = await seed(1)
      await bulk(head, 'deals.lose', [id], { lostReasonId: reasonId })
      // Так пишет перенос из Pipedrive: в истории осталась прежняя причина.
      await h.owner.updateTable('deal').set({ lost_reason_id: null }).where('id', '=', id).execute()
      const before = await snapshot(id)
      const job = await bulk(head, 'deals.win', [id])

      expect((await undo(job.id)).counts.records).toEqual({ reverted: 1, skipped: 0 })
      expect(await snapshot(id)).toEqual(before)
    })

    it('право на сделки отняли до отмены — NO_PERMISSION, сделка не меняется', async () => {
      const who = await limitedHead(() => {})
      const [id = ''] = await seed(1)
      const job = await bulk(who, 'deals.amount', [id], { amount: 5, currency: 'UAH' })
      const template = ROLE_TEMPLATES.find((t) => t.key === 'head')
      const permissions = structuredClone(template?.permissions) as RolePermissions
      permissions.scopes.deals.write = 'own'
      await setRole(who.id, await createRole(h, project, permissions))
      expect((await undo(job.id, who)).items).toMatchObject([{ reason: 'NO_PERMISSION' }])
      expect((await snapshot(id)).amount).toBe(5)
    })
  })

  // ---- Задача каждой сделке -------------------------------------------------------------------

  describe('deals.task', () => {
    const template = () => ({ typeId, subject: 'Подзвонити', startDate: '2026-12-28' })
    /** Число задач в каждом уведомлении «вам призначили» пользователя `userId`. */
    const notices = async (userId: string) =>
      (
        await h.owner
          .selectFrom('notification')
          .select('count')
          .where('user_id', '=', userId)
          .where('kind', '=', 'task_assigned')
          .execute()
      ).map((row) => row.count)

    it('одна задача каждой сделке: ответственный сделки, у общей очереди — инициатор; одно уведомление', async () => {
      const ids = [...(await seed(3)), ...(await seed(1, { owner: null }))]
      const job = await bulk(head, 'deals.task', ids, template())
      expect(job.failed).toBe(0)
      const tasks = await tasksOf(ids)
      expect(tasks.map((t) => t.deal_id).sort()).toEqual([...ids].sort())
      expect(new Map(tasks.map((t) => [t.deal_id, t.owner_id]))).toEqual(
        new Map([
          ...ids.slice(0, 3).map((id) => [id, manager.id] as const),
          [ids[3] ?? '', head.id],
        ]),
      )
      expect(new Set(tasks.map((t) => t.subject))).toEqual(new Set(['Подзвонити']))
      const taskIds = tasks.map((t) => t.id)
      expect(await events('task.created', taskIds)).toHaveLength(4)
      expect(await notices(manager.id)).toEqual([3])
      expect(await notices(head.id)).toEqual([])
    })

    it('названный ответственный; отключённый — OWNER_NOT_MEMBER', async () => {
      const ids = await seed(1)
      await bulk(head, 'deals.task', ids, { ...template(), ownerId: head.id })
      expect((await tasksOf(ids)).map((t) => t.owner_id)).toEqual([head.id])

      const left = await h.signIn()
      await h.addMember(project, left.id, 'manager')
      const orphans = await seed(1, { owner: left.id })
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('user_id', '=', left.id)
        .execute()
      expect(codes(await bulk(head, 'deals.task', orphans, template()))).toEqual([
        'OWNER_NOT_MEMBER',
      ])
      expect(await tasksOf(orphans)).toEqual([])
    })

    it('без «задачи: создавать» — 403; сделка вне охвата изменения — OUT_OF_SCOPE', async () => {
      const ids = await seed(1)
      expect((await ops.launch(manager, 'deals.task', ids, template())).status).toBe(403)
      const noTasks = await limitedHead((p) => {
        p.actions.tasks = ['view', 'edit']
      })
      expect((await ops.launch(noTasks, 'deals.task', ids, template())).status).toBe(403)
      const narrow = await limitedHead((p) => {
        p.scopes.deals.write = 'own'
      })
      expect(codes(await bulk(narrow, 'deals.task', ids, template()))).toEqual(['OUT_OF_SCOPE'])
      expect(await tasksOf(ids)).toEqual([])
    })

    it('отмена: в корзину, кроме исправленной, выполненной, с приложенным файлом и переданной вместе со сделкой', async () => {
      const ids = await seed(5)
      const job = await bulk(head, 'deals.task', ids, template())
      const tasks = await tasksOf(ids)
      const taskOf = (index: number) => tasks.find((t) => t.deal_id === ids[index])?.id ?? ''
      await json(
        await admin.call(ops.app, 'PATCH', `/v1/tasks/${taskOf(0)}`, {
          project,
          body: { note: 'Після обіду' },
        }),
      )
      await json(
        await admin.call(ops.app, 'POST', `/v1/tasks/${taskOf(1)}/complete`, { project, body: {} }),
      )
      await json(
        await admin.call(ops.app, 'POST', `/v1/deals/${ids[2]}/owner`, {
          project,
          body: { ownerId: head.id },
        }),
      )
      const link = { name: 'Програма', url: 'https://files.example.com/a' }
      await json(
        await admin.call(ops.app, 'POST', `/v1/tasks/${taskOf(4)}/files/link`, {
          project,
          body: link,
        }),
        201,
      )

      const report = await undo(job.id)

      expect(report.counts.records).toEqual({ reverted: 1, skipped: 4 })
      expect(new Set(skipped(report.items))).toEqual(new Set(['null:CHANGED_AFTER_CREATE']))
      const after = await tasksOf(ids)
      expect(after.filter((t) => t.deleted_at !== null).map((t) => t.id)).toEqual([taskOf(3)])
      expect(await events('task.deleted', [taskOf(3)])).toHaveLength(1)
    })

    it('отмена без права удалять задачи — NO_PERMISSION, задача остаётся', async () => {
      const who = await limitedHead((p) => {
        p.actions.tasks = ['view', 'create', 'edit']
      })
      const ids = await seed(1)
      const job = await bulk(who, 'deals.task', ids, template())
      expect((await undo(job.id, who)).items).toMatchObject([{ reason: 'NO_PERMISSION' }])
      expect((await tasksOf(ids)).every((t) => t.deleted_at === null)).toBe(true)
    })
  })

  // ---- Обрыв и повтор -------------------------------------------------------------------------

  describe('обрыв и повтор', () => {
    /** Действие, которое на `victim` один раз падает взаимной блокировкой — уже после записи. */
    function flaky(action: string, victim: string): BulkActionRegistry {
      let failed = false
      const original = ops.actions.get(action) as BulkAction
      const wrapped: BulkAction = {
        ...original,
        async apply(trx, id, ctx) {
          await original.apply(trx, id, ctx)
          if (id === victim && !failed) {
            failed = true
            throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
          }
        },
      }
      return new Map([...ops.actions, [action, wrapped]])
    }

    it.each([
      ['deals.task', 'task'],
      ['deals.win', 'deal.won'],
      ['deals.move', 'deal.stage_changed'],
      ['deals.amount', 'deal.updated'],
    ])(
      '%s: порция откатилась, процесс остановился — задача и событие по одному',
      async (action, kind) => {
        const ids = await seed(5)
        const params =
          action === 'deals.task'
            ? { typeId, subject: 'Одна' }
            : action === 'deals.move'
              ? { pipelineId: other.id }
              : action === 'deals.amount'
                ? { amount: 777, currency: 'EUR' }
                : {}
        const job = await json<BulkJobSummary>(await ops.launch(head, action, ids, params), 202)
        const broken = flaky(action, ids[3] ?? '')
        const options = { batchSize: 2 }
        const stop = { ...options, signal: AbortSignal.abort() }
        // Первая порция прошла, и обработчик остановили; вторую откатила взаимная блокировка.
        await expect(ops.run(job.id, stop, broken)).rejects.toThrow('остановлен')
        await expect(ops.run(job.id, options, broken)).rejects.toThrow('deadlock')
        expect(await details(job.id)).toMatchObject({ status: 'running', processed: 2 })
        await ops.run(job.id, options, broken)
        // Повтор законченной операции ничего не делает.
        await ops.run(job.id, options, broken)

        expect(await details(job.id)).toMatchObject({ status: 'done', processed: 5, failed: 0 })
        if (kind === 'task') {
          const tasks = await tasksOf(ids)
          expect(tasks.map((t) => t.deal_id).sort()).toEqual([...ids].sort())
          expect(
            await events(
              'task.created',
              tasks.map((t) => t.id),
            ),
          ).toHaveLength(5)
        } else {
          expect((await events(kind, ids)).map((e) => e.entity_id).sort()).toEqual([...ids].sort())
        }
      },
    )

    it('повтор запроса запуска с тем же Idempotency-Key — та же операция', async () => {
      const ids = await seed(1)
      const headers = { 'idempotency-key': 'bulk-task-1' }
      const start = () => ops.launch(head, 'deals.task', ids, { typeId }, { headers })
      const first = await json<BulkJobSummary>(await start(), 202)
      const second = await json<BulkJobSummary>(await start(), 202)
      expect(second.id).toBe(first.id)
    })
  })
})
