import { type Database, withProject } from '@alpi/db'
import { fullPermissions, type UndoPreview } from '@alpi/shared'
import { sql, type Updateable } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { failBulkJob } from '../../bulk/runner.ts'
import { DEAL_BULK_REGISTRY } from '../../deals/bulk.ts'
import { DEAL_CHANGE_REGISTRY } from '../../deals/bulk-change.ts'
import { TASK_BULK_REGISTRY } from '../../tasks/bulk.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../../testing/api-key.ts'
import { bulkOperations } from '../../testing/bulk.ts'
import { insertProduct } from '../../testing/products.ts'
import type { UndoProgress, UndoStartedResponse } from '../routes.ts'

// Несколько операций подряд и их отмена в разном порядке (тикет crm-history/17) на настоящем
// PostgreSQL: операция, которую саму отменили, отмене прежней не мешает, а правка человека, ключа и
// запись мимо истории — мешают. Каждая отмена сверяется со своим предпросмотром. Операции — те же, что
// у людей: массовые действия и запросы ключа API. Имена и названия — выдуманные.

type Step = readonly [action: string, params: Record<string, unknown>]
/** Что отменяется: массовая операция (id её задачи) или всё, что сделал ключ. */
type Target = string | KeyClient

interface Lines {
  products: { id: string }[]
}

/** Этапы (номера): куда сменил человек до Б, сама Б, человек до отмены Б и после неё. */
interface Moves {
  before?: number
  bulk: number
  undone?: number
  after?: number[]
}

const same = (action: string, key: string, values: readonly unknown[]): Step[] =>
  values.map((value) => [action, { [key]: value }])

describe('отмена нескольких операций', () => {
  let h: ApiHarness
  let ops: ReturnType<typeof bulkOperations>
  let admin: SignedInUser
  /** Человек, который правит записи сам, без массовых операций. */
  let human: SignedInUser
  let members: string[]
  let project: string
  let role: string
  let main: { id: string; stages: string[] }
  let other: { id: string; stages: string[] }
  let labels: string[]
  let reasonId: string
  let typeId: string
  let counter = 0
  const since = new Date(Date.now() - 1000).toISOString()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_undo_reverse')
    admin = await h.signIn('owner')
    human = await h.signIn()
    project = (await h.createProject(admin, 'Порядок відміни')).id
    role = await createRole(h, project, fullPermissions())
    await h.addMember(project, human.id, 'admin')
    members = []
    for (let i = 0; i < 3; i++) {
      const member = await h.signIn()
      await h.addMember(project, member.id, 'manager')
      members.push(member.id)
    }
    ops = bulkOperations(
      h,
      [...DEAL_BULK_REGISTRY, ...DEAL_CHANGE_REGISTRY, ...TASK_BULK_REGISTRY],
      project,
    )
    main = await createPipeline()
    other = await createPipeline()
    labels = [await createLabel(), await createLabel(), await createLabel()]
    const group = await h.owner
      .insertInto('lost_reason_group')
      .values({ project_id: project, name: 'Група' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const reason = await h.owner
      .insertInto('lost_reason')
      .values({ project_id: project, group_id: group.id, name: 'Дорого' })
      .returning('id')
      .executeTakeFirstOrThrow()
    reasonId = reason.id
    const type = await h.owner
      .insertInto('task_type')
      .values({ project_id: project, name: 'Дзвінок (порядок)', icon: 'call', sort: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    typeId = type.id
    const { id: groupId } = await send<{ id: string }>(admin, 'POST', '/field-groups', {
      entity: 'deal',
      nameUk: 'Поля',
    })
    const field = (code: string, input: Record<string, unknown> = {}) =>
      send(admin, 'POST', '/fields', { groupId, nameUk: code, code, type: 'text', ...input })
    await field('city')
    // «Договір» обязателен со второго этапа второй воронки: перенос его заполняет.
    await field('contract', {
      required: {
        mode: 'stages',
        stages: [{ pipelineId: other.id, stageId: other.stages[1] }],
      },
    })
  })

  afterAll(async () => {
    await h?.stop()
  })

  // ---- Данные ---------------------------------------------------------------------------------

  async function createPipeline() {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `r${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of ['Новий', 'Дзвінок', 'Рахунок', 'Рішення'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  async function createLabel(): Promise<string> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('deal_label')
      .values({
        project_id: project,
        name: `Мітка ${n}`,
        color: 'green',
        position: n,
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Сделка служебным подключением: операций и истории не оставляет. */
  async function insertDeal(contactId: string | null = null): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${++counter}`,
        pipeline_id: main.id,
        stage_id: main.stages[0] ?? '',
        owner_id: admin.id,
        primary_contact_id: contactId,
        amount: 100,
        currency: 'UAH',
        custom: JSON.stringify({ city: 'Вигадане' }),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function insertContact(): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт ${++counter}`, owner_id: admin.id })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function insertTask(dealId: string | null = null, owner = admin.id): Promise<string> {
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: project,
        type_id: typeId,
        subject: `Задача ${++counter}`,
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        deal_id: dealId,
        owner_id: owner,
        created_by: owner,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Сделка в базе: всё, что меняли операции. */
  async function dealOf(id: string): Promise<Record<string, unknown>> {
    const { rows } = await sql<Record<string, unknown>>`
      select pipeline_id as pipeline, stage_id as stage, owner_id as owner, status,
        date_trunc('milliseconds', won_at)::text as won,
        date_trunc('milliseconds', lost_at)::text as lost,
        lost_reason_id as reason, lost_comment as comment, amount::float8 as amount, currency,
        title, custom, archived_at is not null as archived, deleted_at is not null as trashed,
        array(select label_id from deal_label_link where deal_id = d.id order by 1) as labels
      from deal d where id = ${id}
    `.execute(h.owner)
    return rows[0] ?? {}
  }

  async function taskOf(id: string): Promise<Record<string, unknown>> {
    const { rows } = await sql<Record<string, unknown>>`
      select owner_id as owner, start_date::text as start, end_date::text as "end",
        deleted_at is not null as trashed
      from task where id = ${id}
    `.execute(h.owner)
    return rows[0] ?? {}
  }

  async function phonesOf(contactId: string): Promise<string[]> {
    const rows = await h.owner
      .selectFrom('contact_phone')
      .select('phone')
      .where('contact_id', '=', contactId)
      .orderBy('phone')
      .execute()
    return rows.map((row) => row.phone)
  }

  // ---- Операции -------------------------------------------------------------------------------

  const newKey = () => createApiKey(h, admin, project, role)

  /** Запрос человека или ключа; ответ — успех. */
  async function send<T = unknown>(
    who: KeyClient | SignedInUser,
    method: Method,
    url: string,
    body?: unknown,
  ): Promise<T> {
    const res = await who.call(ops.app, method, `/v1${url}`, { project, body })
    const text = await res.text()
    expect(res.status, `${method} ${url}: ${text}`).toBeLessThan(300)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  const toStage = (who: KeyClient | SignedInUser, id: string, index: number) =>
    send(who, 'POST', `/deals/${id}/stage`, { stageId: main.stages[index] })

  /** Массовая операция над всеми `ids`, по умолчанию администратора; id её задачи. */
  async function bulk(
    ids: readonly string[],
    [action, params]: Step,
    who = admin,
  ): Promise<string> {
    const job = await ops.bulk(who, action, ids, params)
    expect(job).toMatchObject({ status: 'done', failed: 0 })
    return job.id
  }

  async function undoCall<T>(
    target: Target,
    step: 'undo' | 'undo/preview',
    who = admin,
  ): Promise<T> {
    if (typeof target === 'string') {
      return send(who, 'POST', `/history/operations/${await ops.operationOf(target)}/${step}`)
    }
    const to = new Date(Date.now() + 60_000).toISOString()
    return send(who, 'POST', `/api-keys/${target.id}/${step}`, { from: since, to })
  }

  /** Отмена до конца, по записи на порцию; предпросмотр обещал ровно то, что сделано. */
  async function undo(target: Target, who = admin): Promise<UndoProgress> {
    const { changes, ...counts } = await undoCall<UndoPreview>(target, 'undo/preview', who)
    const started = await undoCall<UndoStartedResponse>(target, 'undo', who)
    await ops.run(started.bulkJobId, { batchSize: 1 })
    const url = `/history/undos/${started.undoId}?limit=200`
    const report = await send<UndoProgress>(who, 'GET', url)
    expect(report.status).toBe('done')
    expect(report.counts).toEqual(counts)
    for (const { entityId, field, outcome, reason } of changes?.rows ?? []) {
      expect(report.items).toContainEqual(
        expect.objectContaining({ entityId, field, outcome, reason }),
      )
    }
    return report
  }

  /** Поле → «reverted» или причина пропуска; запись целиком — «запись». */
  const outcomes = (report: UndoProgress, id: string) =>
    Object.fromEntries(
      report.items
        .filter((item) => item.entityId === id)
        .map((item) => [item.field ?? 'запись', item.detail ?? item.reason ?? item.outcome]),
    )

  // ---- Порядок отмен --------------------------------------------------------------------------

  /** Три операции подряд, которые меняют одно и то же. */
  const SCENARIOS: { name: string; task?: boolean; steps: () => Step[] }[] = [
    { name: 'этап', steps: () => same('deals.stage', 'stageId', main.stages.slice(1)) },
    { name: 'ответственный', steps: () => same('deals.assign', 'ownerId', members) },
    {
      name: 'своё поле',
      steps: () =>
        same('deals.field', 'custom', [{ city: 'Перше' }, { city: 'Друге' }, { city: 'Третє' }]),
    },
    {
      name: 'сумма',
      steps: () => [
        ['deals.amount', { amount: 200, currency: 'EUR' }],
        ['deals.amount', { amount: 300, currency: 'EUR' }],
        ['deals.amount', { amount: 400, currency: 'UAH' }],
      ],
    },
    {
      name: 'статус с датой закрытия',
      steps: () => [
        ['deals.lose', { lostReasonId: reasonId, lostComment: 'Передумали' }],
        ['deals.reopen', {}],
        ['deals.win', { wonAt: '2026-12-01T10:00:00.000Z' }],
      ],
    },
    {
      name: 'метки',
      steps: () => [
        ['deals.label_add', { labelId: labels[0] }],
        ['deals.label_add', { labelId: labels[1] }],
        ['deals.label_remove', { labelId: labels[0] }],
      ],
    },
    {
      name: 'архив',
      steps: () => [
        ['deals.archive', {}],
        ['deals.unarchive', {}],
        ['deals.archive', {}],
      ],
    },
    { name: 'даты задач', task: true, steps: () => same('tasks.shift', 'days', [1, 2, 3]) },
    {
      name: 'ответственный задач',
      task: true,
      steps: () => same('tasks.assign', 'ownerId', members),
    },
  ]

  it.each(SCENARIOS)(
    '$name: А, Б, В отменены с последней — каждая возвращает своё, в конце — как до первой',
    async ({ task, steps }) => {
      const ids = task ? [await insertTask(), await insertTask()] : [await insertDeal()]
      if (!task) ids.push(await insertDeal())
      const read = () => Promise.all(ids.map(task ? taskOf : dealOf))
      const states = [await read()]
      const jobs: string[] = []
      for (const step of steps()) {
        jobs.push(await bulk(ids, step))
        states.push(await read())
      }
      for (const index of [2, 1, 0]) {
        const report = await undo(jobs[index] ?? '')
        expect(report.counts.records).toEqual({ reverted: 2, skipped: 0 })
        expect(report.counts.fields.skipped).toBe(0)
        expect(await read()).toEqual(states[index])
      }
    },
  )

  it.each(SCENARIOS)(
    '$name: Б отменяли раньше В, она ничего не вернула — и А её не обходит',
    async ({ task, steps }) => {
      const id = task ? await insertTask() : await insertDeal()
      const read = () => (task ? taskOf(id) : dealOf(id))
      const [a = '', b = '', c = ''] = [
        await bulk([id], steps()[0] as Step),
        await bulk([id], steps()[1] as Step),
        await bulk([id], steps()[2] as Step),
      ]
      expect((await undo(b)).counts.records).toEqual({ reverted: 0, skipped: 1 })
      expect((await undo(c)).counts.records).toEqual({ reverted: 1, skipped: 0 })
      const left = await read()
      const report = await undo(a)
      expect(report.counts.records).toEqual({ reverted: 0, skipped: 1 })
      expect(report.counts.skipped.CHANGED_AFTER).toBe(report.counts.fields.skipped)
      expect(await read()).toEqual(left)
    },
  )

  // Порядок отмен → какие из них вернули этап и на каком он в конце.
  it.each([
    ['В, Б, А', [2, 1, 0], [true, true, true], 0],
    ['Б, В, А', [1, 2, 0], [false, true, false], 2],
    ['В, А, Б', [2, 0, 1], [true, false, true], 1],
    ['А, В, Б', [0, 2, 1], [false, true, true], 1],
    ['Б, А, В', [1, 0, 2], [false, false, true], 2],
    ['А, Б, В', [0, 1, 2], [false, false, true], 2],
  ] as const)('этап, отмены в порядке %s', async (_name, order, returned, last) => {
    const id = await insertDeal()
    const jobs: string[] = []
    for (const index of [1, 2, 3]) {
      jobs.push(await bulk([id], ['deals.stage', { stageId: main.stages[index] }]))
    }
    for (const [n, index] of order.entries()) {
      const report = await undo(jobs[index] ?? '')
      expect(outcomes(report, id)).toEqual({
        stageId: returned[n] ? 'reverted' : 'CHANGED_AFTER',
      })
    }
    expect((await dealOf(id)).stage).toBe(main.stages[last])
  })

  // ---- Что по-прежнему мешает -----------------------------------------------------------------

  it.each<[string, Moves, number]>([
    ['между А и Б', { before: 2, bulk: 3 }, 2],
    ['между Б и её отменой', { bulk: 2, undone: 3 }, 3],
    ['после отмены Б', { bulk: 2, after: [3] }, 3],
    ['после отмены Б — и вернул этап, который оставила А', { bulk: 2, after: [3, 1] }, 1],
  ])('человек сменил этап %s — его правка остаётся', async (_name, moves, last) => {
    const id = await insertDeal()
    const a = await bulk([id], ['deals.stage', { stageId: main.stages[1] }])
    if (moves.before) await toStage(human, id, moves.before)
    const b = await bulk([id], ['deals.stage', { stageId: main.stages[moves.bulk] }])
    if (moves.undone) await toStage(human, id, moves.undone)
    await undo(b)
    for (const index of moves.after ?? []) await toStage(human, id, index)

    const report = await undo(a)

    expect(outcomes(report, id)).toEqual({ stageId: 'CHANGED_AFTER' })
    if (moves.after) expect(report.items[0]?.laterEdit?.actorId).toBe(human.id)
    expect((await dealOf(id)).stage).toBe(main.stages[last])
  })

  it('изменения ключа, которые не отменяли, мешают, как правка человека', async () => {
    const id = await insertDeal()
    const key = await newKey()
    const a = await bulk([id], ['deals.stage', { stageId: main.stages[1] }])
    const b = await bulk([id], ['deals.stage', { stageId: main.stages[2] }])
    await undo(b)
    await toStage(key, id, 3)
    const report = await undo(a)
    expect(outcomes(report, id)).toEqual({ stageId: 'CHANGED_AFTER' })
    expect(report.items[0]?.laterEdit?.apiKeyId).toBe(key.id)
    expect((await dealOf(id)).stage).toBe(main.stages[3])
  })

  // Отчёт отмены Б говорит «вернулось», но потом значение записали мимо истории (синхронизация
  // Pipedrive): в истории этого нет, видно только сверкой с текущим значением.
  const setDeal = (id: string, values: Updateable<Database['deal']>) =>
    h.owner.updateTable('deal').set(values).where('id', '=', id).execute()

  it.each<[string, string, (id: string) => Promise<unknown>]>([
    ['этап', 'stageId', (id) => setDeal(id, { stage_id: main.stages[3] })],
    ['ответственный', 'ownerId', (id) => setDeal(id, { owner_id: human.id })],
    [
      'своё поле',
      'custom.city',
      (id) => setDeal(id, { custom: JSON.stringify({ city: 'Імпорт' }) }),
    ],
    ['сумма', 'amount', (id) => setDeal(id, { amount: 777 })],
    ['статус с датой закрытия', 'status', (id) => setDeal(id, { lost_comment: 'Імпорт' })],
    [
      'метки',
      'labels',
      (id) =>
        h.owner
          .insertInto('deal_label_link')
          .values({
            project_id: project,
            deal_id: id,
            label_id: labels[2] ?? '',
            created_by: admin.id,
          })
          .execute(),
    ],
  ])('%s: после отмены Б значение записали мимо истории — остаётся', async (name, field, write) => {
    const id = await insertDeal()
    const steps = SCENARIOS.find((scenario) => scenario.name === name)?.steps() ?? []
    const a = await bulk([id], steps[0] as Step)
    const b = await bulk([id], steps[1] as Step)
    expect(outcomes(await undo(b), id)[field]).toBe('reverted')
    await write(id)
    const left = await dealOf(id)
    const report = await undo(a)
    expect(outcomes(report, id)[field]).toBe('CHANGED_AFTER')
    expect(await dealOf(id)).toEqual(left)
  })

  it('Б отменена частично — мешает только в тех сделках, которые не вернулись', async () => {
    const [part, whole] = [await insertDeal(), await insertDeal()]
    // Автор Б меняет только свои сделки; одну у него забрали — его отмена её пропустит.
    const author = await h.signIn()
    await h.addMember(project, author.id, 'manager')
    const permissions = fullPermissions()
    permissions.scopes.deals.write = 'own'
    await h.owner
      .updateTable('project_member')
      .set({ role_id: await createRole(h, project, permissions) })
      .where('user_id', '=', author.id)
      .execute()
    for (const id of [part, whole]) await setDeal(id, { owner_id: author.id })
    const a = await bulk([part, whole], ['deals.stage', { stageId: main.stages[1] }])
    const b = await bulk([part, whole], ['deals.stage', { stageId: main.stages[2] }], author)
    await setDeal(part, { owner_id: admin.id })
    const first = await undo(b, author)
    expect(outcomes(first, part)).toEqual({ запись: 'NO_PERMISSION' })
    expect(outcomes(first, whole)).toEqual({ stageId: 'reverted' })
    // Этап снова тот, что оставила А, но вернула его не отмена Б: верим её отчёту, а не совпадению.
    await setDeal(part, { stage_id: main.stages[1] })

    const report = await undo(a)

    expect(outcomes(report, part)).toEqual({ stageId: 'CHANGED_AFTER' })
    expect(outcomes(report, whole)).toEqual({ stageId: 'reverted' })
    expect((await dealOf(part)).stage).toBe(main.stages[1])
    expect((await dealOf(whole)).stage).toBe(main.stages[0])
  })

  it('ключ менял два поля, вернулось одно — другое по-прежнему мешает', async () => {
    const id = await insertDeal()
    const key = await newKey()
    const a = await bulk([id], ['deals.amount', { amount: 200, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { title: 'Від ключа', amount: 300 })
    await setDeal(id, { amount: 250 })
    expect(outcomes(await undo(key), id)).toEqual({ title: 'reverted', amount: 'CHANGED_AFTER' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'CHANGED_AFTER' })
    expect((await dealOf(id)).amount).toBe(250)
  })

  it('отмену Б остановили — Б мешает, пока её не отменят снова; вернулось то, что вернула вторая отмена', async () => {
    const ids = [await insertDeal(), await insertDeal()]
    const a = await bulk(ids, ['deals.stage', { stageId: main.stages[1] }])
    const b = await bulk(ids, ['deals.stage', { stageId: main.stages[2] }])
    const started = await undoCall<UndoStartedResponse>(b, 'undo')
    const stop = new AbortController()
    stop.abort()
    await expect(
      ops.run(started.bulkJobId, { batchSize: 1, signal: stop.signal }),
    ).rejects.toThrow()
    await withProject(h.appDb, project, (trx) =>
      failBulkJob(trx, started.bulkJobId, 'PROCESSING_FAILED'),
    )
    const stages = async () => Promise.all(ids.map(async (id) => (await dealOf(id)).stage))
    const now = await stages()
    expect(new Set(now)).toEqual(new Set([main.stages[1], main.stages[2]]))
    const back = now.indexOf(main.stages[1])
    expect((await undoCall<UndoPreview>(a, 'undo/preview')).records).toEqual({
      reverted: 0,
      skipped: 2,
    })

    await undo(b)
    const report = await undo(a)

    expect(outcomes(report, ids[back] ?? '')).toEqual({ stageId: 'CHANGED_AFTER' })
    expect(outcomes(report, ids[1 - back] ?? '')).toEqual({ stageId: 'reverted' })
  })

  // ---- Ключ API -------------------------------------------------------------------------------

  it('Б — изменения ключа за период: отменены — массовая А возвращает своё; и наоборот', async () => {
    const [id, back] = [await insertDeal(), await insertDeal()]
    const [key, first] = [await newKey(), await newKey()]
    const before = [await dealOf(id), await dealOf(back)]
    const a = await bulk([id], ['deals.stage', { stageId: main.stages[1] }])
    await toStage(key, id, 2)
    await toStage(key, id, 3)
    expect(outcomes(await undo(key), id)).toEqual({ stageId: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ stageId: 'reverted' })

    await toStage(first, back, 1)
    const b = await bulk([back], ['deals.stage', { stageId: main.stages[2] }])
    await undo(b)
    expect(outcomes(await undo(first), back)).toEqual({ stageId: 'reverted' })
    expect([await dealOf(id), await dealOf(back)]).toEqual(before)
  })

  it('А — между двумя изменениями ключа: его отмена вернула этап до А, и А своего уже не возвращает', async () => {
    const id = await insertDeal()
    const key = await newKey()
    await toStage(key, id, 1)
    const a = await bulk([id], ['deals.stage', { stageId: main.stages[0] }])
    await toStage(key, id, 2)
    expect(outcomes(await undo(key), id)).toEqual({ stageId: 'reverted' })
    expect((await dealOf(id)).stage).toBe(main.stages[0])
    expect(outcomes(await undo(a), id)).toEqual({ stageId: 'CHANGED_AFTER' })
    expect((await dealOf(id)).stage).toBe(main.stages[0])
  })

  it('участники: отмена Б вернула человека в конец списка — порядок не мешает', async () => {
    const [id, kept, added] = [await insertDeal(), await insertContact(), await insertContact()]
    const url = `/deals/${id}/participants`
    await send(admin, 'POST', url, { contactId: kept })
    const [a, b] = [await newKey(), await newKey()]
    await send(a, 'POST', url, { contactId: added })
    await send(b, 'DELETE', `${url}/${kept}`)
    await undo(b)
    expect(outcomes(await undo(a), id)).toEqual({ participants: 'reverted' })
    const rows = await h.owner
      .selectFrom('deal_participant')
      .select('contact_id')
      .where('deal_id', '=', id)
      .execute()
    expect(rows).toEqual([{ contact_id: kept }])
  })

  it('заметка: текст и корзина; текст, записанный мимо истории, остаётся', async () => {
    const id = await insertDeal()
    const notes: string[] = []
    for (let i = 0; i < 3; i++) {
      const note = await send<{ id: string }>(admin, 'POST', `/deals/${id}/notes`, {
        text: 'Від людини',
      })
      notes.push(note.id)
    }
    const [text = '', trash = '', written = ''] = notes
    const [a, b] = [await newKey(), await newKey()]
    for (const note of [text, written]) {
      await send(a, 'PATCH', `/deals/${id}/notes/${note}`, { text: 'Перший ключ' })
      await send(b, 'PATCH', `/deals/${id}/notes/${note}`, { text: 'Другий ключ' })
    }
    await send(a, 'DELETE', `/deals/${id}/notes/${trash}`)
    await send(b, 'POST', `/deals/${id}/notes/${trash}/restore`)
    await undo(b)
    await h.owner.updateTable('note').set({ text: 'Імпорт' }).where('id', '=', written).execute()

    const report = await undo(a)

    expect(outcomes(report, text)).toEqual({ text: 'reverted' })
    expect(outcomes(report, trash)).toEqual({ deletedAt: 'reverted' })
    expect(outcomes(report, written)).toEqual({ text: 'CHANGED_AFTER' })
    const rows = await h.owner
      .selectFrom('note')
      .select(['id', 'text', 'deleted_at'])
      .where('id', 'in', notes)
      .execute()
    const noteOf = (note: string) => rows.find((row) => row.id === note)
    expect(noteOf(text)?.text).toContain('Від людини')
    expect(noteOf(trash)?.deleted_at).toBeNull()
    expect(noteOf(written)?.text).toBe('Імпорт')
  })

  it('телефон, который ключ поставил, убрал и отдал другому контакту, возвращается без отказа', async () => {
    const [giver, taker] = [await insertContact(), await insertContact()]
    const [own, moved] = ['+380670000171', '+380670000172']
    await send(admin, 'PATCH', `/contacts/${giver}`, { phones: [own] })
    const [a, b] = [await newKey(), await newKey()]
    await send(a, 'PATCH', `/contacts/${giver}`, { phones: [own, moved] })
    await send(b, 'PATCH', `/contacts/${giver}`, { phones: [own] })
    await undo(b)
    await send(a, 'PATCH', `/contacts/${giver}`, { phones: [own] })
    await send(a, 'PATCH', `/contacts/${taker}`, { phones: [moved] })

    const report = await undo(a)

    expect(outcomes(report, giver)).toEqual({ phones: 'reverted' })
    expect(outcomes(report, taker)).toEqual({ phones: 'reverted' })
    expect([await phonesOf(giver), await phonesOf(taker)]).toEqual([[own], []])
  })

  // ---- Корзина, созданное, связанное ----------------------------------------------------------

  it('корзина: сделки убрала А, вернул ключ, его отменили — отмена А их возвращает', async () => {
    const id = await insertDeal()
    const key = await newKey()
    const a = await bulk([id], ['deals.trash', {}])
    await send(key, 'POST', `/deals/${id}/restore`)
    expect(outcomes(await undo(key), id)).toEqual({ deletedAt: 'reverted' })
    expect((await dealOf(id)).trashed).toBe(true)
    expect(outcomes(await undo(a), id)).toEqual({ deletedAt: 'reverted' })
    expect((await dealOf(id)).trashed).toBe(false)
  })

  it('контакт убран ключом вместе со сделкой, другой ключ вернул, его отменили — возвращаются оба', async () => {
    const person = await insertContact()
    const id = await insertDeal(person)
    const [a, b] = [await newKey(), await newKey()]
    await send(a, 'DELETE', `/contacts/${person}?deals=trash&confirm=${id}`)
    await send(b, 'POST', `/contacts/${person}/restore`)
    await undo(b)
    expect((await dealOf(id)).trashed).toBe(true)

    const report = await undo(a)

    expect(outcomes(report, person)).toEqual({ deletedAt: 'reverted' })
    expect(outcomes(report, id)).toEqual({ deletedAt: 'reverted' })
    expect((await dealOf(id)).trashed).toBe(false)
    const contact = await h.owner
      .selectFrom('contact')
      .select('deleted_at')
      .where('id', '=', person)
      .executeTakeFirstOrThrow()
    expect(contact.deleted_at).toBeNull()
  })

  it('созданное ключом: правку Б отменили — в корзину; правил человек или записали мимо истории — остаётся', async () => {
    const key = await newKey()
    const ids: string[] = []
    for (const title of ['Перша', 'Друга', 'Третя']) {
      const deal = await send<{ id: string }>(key, 'POST', '/deals', { title, pipelineId: main.id })
      ids.push(deal.id)
    }
    const [clean = '', edited = '', written = ''] = ids
    await undo(await bulk(ids, ['deals.stage', { stageId: main.stages[2] }]))
    await send(human, 'PATCH', `/deals/${edited}`, { title: 'Від людини' })
    await setDeal(written, { stage_id: main.stages[3] })

    const report = await undo(key)

    expect(outcomes(report, clean)).toEqual({ запись: 'reverted' })
    expect(outcomes(report, edited)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
    expect(outcomes(report, written)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
    const trashed = await Promise.all(ids.map(async (id) => (await dealOf(id)).trashed))
    expect(trashed).toEqual([true, false, false])
  })

  it('задачи, созданные операцией: перенос дат отменили — убираются', async () => {
    const id = await insertDeal()
    const params = { typeId, subject: 'Подзвонити', startDate: '2026-12-10' }
    const a = await bulk([id], ['deals.task', params])
    const { id: task } = await h.owner
      .selectFrom('task')
      .select('id')
      .where('deal_id', '=', id)
      .executeTakeFirstOrThrow()
    await undo(await bulk([task], ['tasks.shift', { days: 2 }]))
    expect(outcomes(await undo(a), task)).toEqual({ запись: 'reverted' })
    expect((await taskOf(task)).trashed).toBe(true)
  })

  it('задачи сделок: перешли с А и с Б — возвращаются с каждой отменой; переданная потом человеком остаётся', async () => {
    const id = await insertDeal()
    const [mate = '', next = '', third = ''] = members
    const [moving, touched, foreign] = [
      await insertTask(id),
      await insertTask(id),
      await insertTask(id, third),
    ]
    const owners = async () =>
      Promise.all([moving, touched, foreign].map(async (task) => (await taskOf(task)).owner))
    const a = await bulk([id], ['deals.assign', { ownerId: mate }])
    const b = await bulk([id], ['deals.assign', { ownerId: next }])
    expect(await owners()).toEqual([next, next, third])
    await undo(b)
    expect(await owners()).toEqual([mate, mate, third])
    await send(human, 'PATCH', `/tasks/${touched}`, { ownerId: next })
    await send(human, 'PATCH', `/tasks/${touched}`, { ownerId: mate })

    expect(outcomes(await undo(a), id)).toEqual({ ownerId: 'reverted' })

    expect(await owners()).toEqual([admin.id, mate, third])
  })

  it('перенос в другую воронку с заполнением: этап потом меняла отменённая Б — поле опустошается вместе с возвратом', async () => {
    const id = await insertDeal()
    const before = await dealOf(id)
    const target = { pipelineId: other.id, stageId: other.stages[1] }
    const a = await bulk([id], ['deals.move', { ...target, custom: { contract: 'Д-1' } }])
    await undo(await bulk([id], ['deals.stage', { stageId: other.stages[2] }]))
    expect(outcomes(await undo(a), id)).toEqual({
      'custom.contract': 'reverted',
      pipelineId: 'reverted',
      stageId: 'reverted',
    })
    const after = await dealOf(id)
    expect((after.custom as Record<string, unknown>).contract ?? null).toBeNull()
    expect({ ...after, custom: before.custom }).toEqual(before)
  })

  // Граница: у строк товаров отчёт — о строке, а история — о сделке. Товары остаются, и отчёт это
  // показывает; остальное у сделки возвращается.
  it('товары: строка А остаётся, даже если строку Б отменили, — отчёт и предпросмотр говорят об этом', async () => {
    const id = await insertDeal()
    const { title } = await dealOf(id)
    const [a, b] = [await newKey(), await newKey()]
    const add = async (key: KeyClient) => {
      const productId = await insertProduct(
        h.owner,
        { project_id: project, name: `Товар ${++counter}` },
        { UAH: 50 },
      )
      const url = `/deals/${id}/products`
      const deal = await send<Lines>(key, 'POST', url, { productId, quantity: 1 })
      return deal.products.at(-1)?.id ?? ''
    }
    await send(a, 'PATCH', `/deals/${id}`, { title: 'Від ключа' })
    const line = await add(a)
    const later = await add(b)
    expect(outcomes(await undo(b), later)).toEqual({ запись: 'reverted' })

    const report = await undo(a)

    expect(outcomes(report, line)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
    expect(outcomes(report, id)).toMatchObject({ title: 'reverted', products: 'CHANGED_AFTER' })
    expect((await dealOf(id)).title).toBe(title)
    const lines = await h.owner
      .selectFrom('deal_product')
      .select('id')
      .where('deal_id', '=', id)
      .execute()
    expect(lines).toEqual([{ id: line }])
  })
})
