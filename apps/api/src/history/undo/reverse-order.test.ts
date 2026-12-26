import { type Database, withProject } from '@alpi/db'
import { fullPermissions, type UndoPreview } from '@alpi/shared'
import { sql, type Updateable } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import { type BulkJobMessage, failBulkJob, runBulkJob } from '../../bulk/runner.ts'
import { phoneRow } from '../../contacts/phones.ts'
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
import { UNDO_REGISTRY } from '../bulk-undo/registry.ts'
import type { UndoProgress, UndoStartedResponse } from '../routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from './action.ts'
import type { UndoEntityHandler, UndoRegistry } from './registry.ts'

// Несколько операций подряд и их отмена в разном порядке (тикет crm-history/17) на настоящем
// PostgreSQL: операция, которую саму отменили, отмене прежней не мешает, а правка человека, ключа и
// запись мимо истории — мешают. Каждая отмена сверяется со своим предпросмотром. Операции — те же, что
// у людей: массовые действия и запросы ключа API. Имена и названия — выдуманные.

type Step = readonly [action: string, params: Record<string, unknown>]

/** Что сделал ключ с `from` по `to`. */
interface Period {
  key: KeyClient
  from: Date
  to: Date
}

/** Что отменяется: массовая операция (id её задачи), всё, что сделал ключ, или его период. */
type Target = string | KeyClient | Period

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

  /** Ещё один телефон контакта мимо истории, как у синхронизации Pipedrive. */
  const addPhone = (contactId: string, phone: string) =>
    h.owner
      .insertInto('contact_phone')
      .values({ project_id: project, contact_id: contactId, ...phoneRow(phone) })
      .execute()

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
    if ('key' in target) {
      const { key, from, to } = target
      return send(who, 'POST', `/api-keys/${key.id}/${step}`, { from, to })
    }
    const to = new Date(Date.now() + 60_000)
    return send(who, 'POST', `/api-keys/${target.id}/${step}`, { from: since, to })
  }

  /** Граница между периодами ключа: запросы до неё и после неё — в разных. */
  async function mark(): Promise<Date> {
    await new Promise((resolve) => setTimeout(resolve, 20))
    const now = new Date()
    await new Promise((resolve) => setTimeout(resolve, 20))
    return now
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

  /** Отмена операции, которую остановили после первой записи. */
  async function stopUndo(target: Target): Promise<void> {
    const started = await undoCall<UndoStartedResponse>(target, 'undo')
    const stop = new AbortController()
    stop.abort()
    await expect(
      ops.run(started.bulkJobId, { batchSize: 1, signal: stop.signal }),
    ).rejects.toThrow()
    await withProject(h.appDb, project, (trx) =>
      failBulkJob(trx, started.bulkJobId, 'PROCESSING_FAILED'),
    )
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

  // Сумма и валюта возвращаются парой. А меняла только сумму: какой при ней была валюта, говорит
  // история до А, а не «было» отменённой операции.
  it('сумма и валюта: после А валюту записали мимо истории — сумма с чужой валютой не возвращается', async () => {
    const id = await insertDeal()
    for (const currency of ['EUR', 'UAH']) await send(human, 'PATCH', `/deals/${id}`, { currency })
    const a = await bulk([id], ['deals.amount', { amount: 200, currency: 'UAH' }])
    await setDeal(id, { amount: 200, currency: 'EUR' })
    const b = await bulk([id], ['deals.amount', { amount: 200, currency: 'USD' }])
    expect(outcomes(await undo(b), id)).toEqual({ currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'CHANGED_AFTER' })
    expect(await dealOf(id)).toMatchObject({ amount: 200, currency: 'EUR' })
  })

  it('сумма и валюта: операцию с валютой отменили ещё до А, потом валюту сменил человек — сумма возвращается', async () => {
    const id = await insertDeal()
    await undo(await bulk([id], ['deals.amount', { amount: 100, currency: 'EUR' }]))
    await send(human, 'PATCH', `/deals/${id}`, { currency: 'USD' })
    const a = await bulk([id], ['deals.amount', { amount: 200, currency: 'USD' }])
    await undo(await bulk([id], ['deals.amount', { amount: 300, currency: 'EUR' }]))
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'USD' })
  })

  it('сумма и валюта: ключ сменил название, человек — валюту, ключ — сумму — сумма возвращается', async () => {
    const id = await insertDeal()
    const { title } = await dealOf(id)
    const key = await newKey()
    await send(key, 'PATCH', `/deals/${id}`, { title: 'Від ключа' })
    await send(human, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    await send(key, 'PATCH', `/deals/${id}`, { amount: 200 })
    await undo(await bulk([id], ['deals.amount', { amount: 300, currency: 'USD' }]))
    expect(outcomes(await undo(key), id)).toEqual({ title: 'reverted', amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ title, amount: 100, currency: 'EUR' })
  })

  it('Б вернула этап, который был до А, а этап А потом записали мимо истории — отмена А его возвращает', async () => {
    const id = await insertDeal()
    const a = await bulk([id], ['deals.stage', { stageId: main.stages[1] }])
    const b = await bulk([id], ['deals.stage', { stageId: main.stages[0] }])
    await setDeal(id, { stage_id: main.stages[1] })
    expect(outcomes(await undo(b), id)).toEqual({ stageId: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ stageId: 'reverted' })
    expect((await dealOf(id)).stage).toBe(main.stages[0])
  })

  it('значение сейчас не прочитать из-за ошибки базы — предпросмотр и отмена доходят до конца, Б мешает', async () => {
    const id = await insertDeal()
    const a = await bulk([id], ['deals.stage', { stageId: main.stages[1] }])
    await undo(await bulk([id], ['deals.stage', { stageId: main.stages[2] }]))
    const deal = UNDO_REGISTRY.get('deal') as UndoEntityHandler
    const broken: UndoRegistry = new Map([
      ...UNDO_REGISTRY,
      [
        'deal',
        {
          ...deal,
          async current(trx) {
            await sql`select 1 / 0`.execute(trx)
            return new Map()
          },
        } satisfies UndoEntityHandler,
      ],
    ])
    const actions = new Map([[HISTORY_UNDO_ACTION, undoBulkAction(broken)]])
    const queued: BulkJobMessage[] = []
    const enqueue = async (_trx: unknown, message: BulkJobMessage) => {
      queued.push(message)
    }
    const app = createApp({ auth: h.auth, db: h.appDb, undo: broken, bulk: { actions, enqueue } })
    const url = `/v1/history/operations/${await ops.operationOf(a)}/undo`
    const call = async <T>(path: string, method: Method = 'POST') => {
      const res = await admin.call(app, method, path, { project })
      const text = await res.text()
      expect(res.status, text).toBeLessThan(300)
      return JSON.parse(text) as T
    }

    const { changes: _changes, ...counts } = await call<UndoPreview>(`${url}/preview`)
    expect(counts.records).toEqual({ reverted: 0, skipped: 1 })
    const { undoId } = await call<UndoStartedResponse>(url)
    await runBulkJob(h.appDb, actions, queued[0] as BulkJobMessage)
    const report = await call<UndoProgress>(`/v1/history/undos/${undoId}`, 'GET')

    expect(report).toMatchObject({ status: 'done', counts })
    expect(outcomes(report, id)).toEqual({ stageId: 'CHANGED_AFTER' })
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
    await stopUndo(b)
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

  // То же у полей, которые возвращаются только вместе (тикет crm-history/18): правки ключа до А и после
  // неё — в разных полях пары, и в поле, которое меняла А, строк ключа после неё нет.
  it.each<[string, object, object, string]>([
    ['сумму, после А — валюту', { amount: 150 }, { currency: 'EUR' }, 'amount'],
    ['валюту, после А — сумму', { currency: 'EUR' }, { amount: 200 }, 'currency'],
  ])(
    'сумма и валюта: ключ до А сменил %s, его отменили — отмена А значение ключа не возвращает',
    async (_name, first, second, field) => {
      const id = await insertDeal()
      const key = await newKey()
      await send(key, 'PATCH', `/deals/${id}`, first)
      const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
      await send(key, 'PATCH', `/deals/${id}`, second)
      expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
      expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })

      const report = await undo(a)

      expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
      expect(outcomes(report, id)).toEqual({ [field]: 'CHANGED_AFTER' })
    },
  )

  it.each<[string, object[], object, object, string]>([
    ['сумму', [{ amount: 200, currency: 'UAH' }], { amount: 150 }, { currency: 'EUR' }, 'amount'],
    [
      'валюту',
      [{ amount: 100, currency: 'USD' }],
      { currency: 'EUR' },
      { amount: 200 },
      'currency',
    ],
    [
      'сумму дважды',
      [
        { amount: 200, currency: 'UAH' },
        { amount: 250, currency: 'UAH' },
      ],
      { amount: 150 },
      { currency: 'EUR' },
      'amount',
    ],
  ])(
    'сумма и валюта: между ключом и А меняли %s и отменили — отмена А значение ключа не ставит',
    async (_name, nested, first, second, field) => {
      const id = await insertDeal()
      const key = await newKey()
      await send(key, 'PATCH', `/deals/${id}`, first)
      const jobs: string[] = []
      for (const params of nested) jobs.push(await bulk([id], ['deals.amount', { ...params }]))
      for (const job of jobs.reverse()) {
        expect(outcomes(await undo(job), id)).toEqual({ [field]: 'reverted' })
      }
      const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
      await send(key, 'PATCH', `/deals/${id}`, second)
      expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })

      const report = await undo(a)

      expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
      expect(outcomes(report, id)).toEqual({ [field]: 'CHANGED_AFTER' })
    },
  )

  it.each<[string, object, object, object, object]>([
    ['сумму', { amount: 150 }, { amount: 100 }, { currency: 'EUR' }, { amount: 300 }],
    ['валюту', { currency: 'EUR' }, { currency: 'UAH' }, { amount: 200 }, { currency: 'USD' }],
  ])(
    'сумма и валюта: после отмены Б ключ А ещё раз сменил %s — отмена А значение Б не ставит',
    async (_name, first, back, second, last) => {
      const id = await insertDeal()
      const [a, b] = [await newKey(), await newKey()]
      await send(b, 'PATCH', `/deals/${id}`, first)
      await send(a, 'PATCH', `/deals/${id}`, back)
      await send(b, 'PATCH', `/deals/${id}`, second)
      expect(outcomes(await undo(b), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
      await send(a, 'PATCH', `/deals/${id}`, last)
      const left = await dealOf(id)

      const report = await undo(a)

      expect(await dealOf(id)).toEqual(left)
      expect(outcomes(report, id)).toEqual({ [Object.keys(last)[0] ?? '']: 'CHANGED_AFTER' })
    },
  )

  it('сумма и валюта: А сменила валюту до правок Б, а сумму после — отмена А возвращает обе', async () => {
    const id = await insertDeal()
    const [a, b] = [await newKey(), await newKey()]
    await send(a, 'PATCH', `/deals/${id}`, { currency: 'USD' })
    await send(b, 'PATCH', `/deals/${id}`, { amount: 150 })
    await send(a, 'PATCH', `/deals/${id}`, { amount: 100 })
    await send(b, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(b), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'USD' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: отмена Б сумму не вернула — отмена А возвращает сумму Б', async () => {
    const id = await insertDeal()
    const [a, b] = [await newKey(), await newKey()]
    await send(b, 'PATCH', `/deals/${id}`, { amount: 150 })
    await send(a, 'PATCH', `/deals/${id}`, { amount: 100 })
    for (const currency of ['EUR', 'UAH']) await send(b, 'PATCH', `/deals/${id}`, { currency })
    await send(b, 'PATCH', `/deals/${id}`, { title: 'Від ключа' })
    await setDeal(id, { amount: 170 })
    expect(outcomes(await undo(b), id)).toEqual({
      title: 'reverted',
      amount: 'CHANGED_AFTER',
      currency: 'CHANGED_AFTER',
    })
    await send(a, 'PATCH', `/deals/${id}`, { amount: 300 })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 150, currency: 'UAH' })
  })

  it('сумма и валюта: между ключом и А другой ключ сменил сумму и сам вернул, его отменили — отмена А сумму не ставит', async () => {
    const id = await insertDeal()
    const [key, other] = [await newKey(), await newKey()]
    for (const [who, amount] of [
      [key, 150],
      [other, 200],
      [other, 150],
    ] as const) {
      await send(who, 'PATCH', `/deals/${id}`, { amount })
    }
    expect(outcomes(await undo(other), id)).toEqual({ amount: 'reverted' })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'CHANGED_AFTER' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: между ключом и А отмену В остановили и повторили — отмена А сумму ключа не ставит', async () => {
    const ids = [await insertDeal(), await insertDeal()]
    const key = await newKey()
    for (const id of ids) await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
    const nested = await bulk(ids, ['deals.amount', { amount: 200, currency: 'UAH' }])
    await stopUndo(nested)
    const amounts = await Promise.all(ids.map(async (id) => (await dealOf(id)).amount))
    expect([...amounts].sort()).toEqual([150, 200])
    const id = ids[amounts.indexOf(150)] ?? ''
    expect(outcomes(await undo(nested), id)).toEqual({ amount: 'CHANGED_AFTER' })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'CHANGED_AFTER' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: Б до А сама вернула исходную сумму — отмена А её возвращает', async () => {
    const id = await insertDeal()
    const [a, b] = [await newKey(), await newKey()]
    for (const [who, amount] of [
      [b, 150],
      [b, 100],
      [a, 200],
      [a, 100],
    ] as const) {
      await send(who, 'PATCH', `/deals/${id}`, { amount })
    }
    await send(b, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(b), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    await send(a, 'PATCH', `/deals/${id}`, { amount: 300 })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: отмена Б до А её сумму не вернула, раньше ту же ставил ключ — отмена А возвращает сумму Б', async () => {
    const id = await insertDeal()
    const key = await newKey()
    await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
    await send(human, 'PATCH', `/deals/${id}`, { amount: 100 })
    const b = await bulk([id], ['deals.amount', { amount: 150, currency: 'UAH' }])
    for (const currency of ['EUR', 'UAH']) {
      await send(human, 'PATCH', `/deals/${id}`, { currency })
    }
    expect(outcomes(await undo(b), id)).toEqual({ amount: 'CHANGED_AFTER' })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'USD' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 150, currency: 'UAH' })
  })

  // Ключ сам вернул прежнее значение, но после правки человека: его отмена поле пропустит, и значение
  // ключа остаётся в силе.
  it('сумма и валюта: Б вернула исходную сумму после человека, её отмена сумму пропустила — отмена А возвращает сумму Б', async () => {
    const id = await insertDeal()
    const key = await newKey()
    await send(key, 'PATCH', `/deals/${id}`, { title: 'Від ключа', amount: 150 })
    await send(human, 'PATCH', `/deals/${id}`, { amount: 170 })
    await send(key, 'PATCH', `/deals/${id}`, { amount: 100 })
    const a = await bulk([id], ['deals.amount', { amount: 300, currency: 'UAH' }])
    expect(outcomes(await undo(key), id)).toEqual({ title: 'reverted', amount: 'CHANGED_AFTER' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it.each(['после А', 'до А'])(
    'сумма и валюта: ту же сумму ставил отменённый ключ, отмена Б %s её пропустила — отмена А возвращает сумму Б',
    async (when) => {
      const id = await insertDeal()
      await setDeal(id, { amount: 120 })
      const [key, b] = [await newKey(), await newKey()]
      await send(key, 'PATCH', `/deals/${id}`, { amount: 100 })
      await send(b, 'PATCH', `/deals/${id}`, { title: 'Від ключа', amount: 150 })
      await send(human, 'PATCH', `/deals/${id}`, { amount: 170 })
      await send(b, 'PATCH', `/deals/${id}`, { amount: 100 })
      const undoB = async () =>
        expect(outcomes(await undo(b), id)).toEqual({ title: 'reverted', amount: 'CHANGED_AFTER' })
      if (when === 'до А') await undoB()
      const a = await bulk([id], ['deals.amount', { amount: 120, currency: 'UAH' }])
      await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
      if (when === 'после А') await undoB()
      expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
      expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
      expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
    },
  )

  it('сумма и валюта: Б сама сменила и вернула сумму ключа, её отмена после А сумму пропустила — отмена А возвращает сумму Б', async () => {
    const id = await insertDeal()
    await setDeal(id, { amount: 120 })
    const [key, b] = [await newKey(), await newKey()]
    await send(key, 'PATCH', `/deals/${id}`, { amount: 100 })
    await send(b, 'PATCH', `/deals/${id}`, { title: 'Від ключа', amount: 150 })
    await send(b, 'PATCH', `/deals/${id}`, { amount: 100 })
    const a = await bulk([id], ['deals.amount', { amount: 120, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(b), id)).toEqual({ title: 'reverted', amount: 'CHANGED_AFTER' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: отмена Б вернула сумму, записанную мимо истории, потом её сменила А — отмена А возвращает её', async () => {
    const id = await insertDeal()
    const [a, b] = [await newKey(), await newKey()]
    await send(human, 'PATCH', `/deals/${id}`, { amount: 90 })
    await setDeal(id, { amount: 170 })
    await send(b, 'PATCH', `/deals/${id}`, { amount: 150 })
    await send(a, 'PATCH', `/deals/${id}`, { title: 'Від ключа' })
    expect(outcomes(await undo(b), id)).toEqual({ amount: 'reverted' })
    await send(a, 'PATCH', `/deals/${id}`, { amount: 300 })
    expect(outcomes(await undo(a), id)).toEqual({ title: 'reverted', amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 170, currency: 'UAH' })
  })

  it('сумма и валюта: Б отменили до А, поздняя отмена есть только у соседней сделки — возвращаются обе', async () => {
    const [id, next] = [await insertDeal(), await insertDeal()]
    const [key, last] = [await newKey(), await newKey()]
    await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
    await send(human, 'PATCH', `/deals/${id}`, { amount: 170 })
    await send(key, 'PATCH', `/deals/${id}`, { amount: 100 })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'CHANGED_AFTER' })
    const a = await bulk([id, next], ['deals.amount', { amount: 300, currency: 'UAH' }])
    await send(last, 'PATCH', `/deals/${next}`, { currency: 'EUR' })
    expect(outcomes(await undo(last), next)).toEqual({ currency: 'reverted' })
    // Предпросмотр считает обе сделки вместе, отмена — по одной: ответ у них один.
    const report = await undo(a)
    for (const deal of [id, next]) {
      expect(outcomes(report, deal)).toEqual({ amount: 'reverted' })
      expect(await dealOf(deal)).toMatchObject({ amount: 100, currency: 'UAH' })
    }
  })

  it('сумма и валюта: отмена ключа дошла до соседней сделки уже после А — на эту сделку это не влияет', async () => {
    const ids = [await insertDeal(), await insertDeal()]
    const [key, last] = [await newKey(), await newKey()]
    for (const id of ids) {
      await send(key, 'PATCH', `/deals/${id}`, { title: 'Від ключа', amount: 150 })
    }
    const started = await undoCall<UndoStartedResponse>(key, 'undo')
    const pause = new AbortController()
    pause.abort()
    await expect(
      ops.run(started.bulkJobId, { batchSize: 1, signal: pause.signal }),
    ).rejects.toThrow()
    const amounts = await Promise.all(ids.map(async (id) => (await dealOf(id)).amount))
    expect([...amounts].sort()).toEqual([100, 150])
    const id = ids[amounts.indexOf(100)] ?? ''
    // Ту же сумму записала синхронизация: ключ к ней уже ни при чём.
    await setDeal(id, { amount: 150 })
    const a = await bulk(ids, ['deals.amount', { amount: 300, currency: 'UAH' }])
    await ops.run(started.bulkJobId, { batchSize: 1 })
    await send(last, 'PATCH', `/deals/${id}`, { title: 'Від іншого ключа' })
    expect(outcomes(await undo(last), id)).toEqual({ title: 'reverted' })
    const report = await undo(a)
    for (const deal of ids) {
      expect(outcomes(report, deal)).toEqual({ amount: 'reverted' })
      expect(await dealOf(deal)).toMatchObject({ amount: 150, currency: 'UAH' })
    }
  })

  it('сумма и валюта: отмену В остановили и не повторили, раньше ту же сумму ставил отменённый ключ — отмена А возвращает её', async () => {
    const ids = [await insertDeal(), await insertDeal()]
    const [key, last] = [await newKey(), await newKey()]
    for (const id of ids) {
      for (const amount of [150, 100]) await send(key, 'PATCH', `/deals/${id}`, { amount })
    }
    await undo(key)
    await stopUndo(await bulk(ids, ['deals.amount', { amount: 200, currency: 'UAH' }]))
    const amounts = await Promise.all(ids.map(async (id) => (await dealOf(id)).amount))
    expect([...amounts].sort()).toEqual([100, 200])
    const id = ids[amounts.indexOf(100)] ?? ''
    const a = await bulk([id], ['deals.amount', { amount: 300, currency: 'UAH' }])
    await send(last, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(last), id)).toEqual({ currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: после ключа ту же сумму поставил человек, отмену В остановили — отмена А возвращает сумму человека', async () => {
    const ids = [await insertDeal(), await insertDeal()]
    const key = await newKey()
    for (const id of ids) {
      await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
      for (const amount of [120, 150]) await send(human, 'PATCH', `/deals/${id}`, { amount })
    }
    await stopUndo(await bulk(ids, ['deals.amount', { amount: 200, currency: 'UAH' }]))
    const amounts = await Promise.all(ids.map(async (id) => (await dealOf(id)).amount))
    expect([...amounts].sort()).toEqual([150, 200])
    const id = ids[amounts.indexOf(150)] ?? ''
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 150, currency: 'UAH' })
  })

  // Б раньше ставила ту же сумму, что и ключ, но до ключа сделка уже вернулась к исходной.
  it('сумма и валюта: до ключа ту же сумму ставила Б, её отмену остановили — отмена А сумму ключа не ставит', async () => {
    const ids = [await insertDeal(), await insertDeal()]
    const key = await newKey()
    await stopUndo(await bulk(ids, ['deals.amount', { amount: 150, currency: 'UAH' }]))
    const amounts = await Promise.all(ids.map(async (id) => (await dealOf(id)).amount))
    expect([...amounts].sort()).toEqual([100, 150])
    const id = ids[amounts.indexOf(100)] ?? ''
    await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'CHANGED_AFTER' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: между правками ключа ту же сумму ставила Б, её отмену остановили — отмена А сумму ключа не ставит', async () => {
    const ids = [await insertDeal(), await insertDeal()]
    const key = await newKey()
    for (const id of ids) await send(key, 'PATCH', `/deals/${id}`, { amount: 130 })
    await stopUndo(await bulk(ids, ['deals.amount', { amount: 150, currency: 'UAH' }]))
    const amounts = await Promise.all(ids.map(async (id) => (await dealOf(id)).amount))
    expect([...amounts].sort()).toEqual([130, 150])
    const id = ids[amounts.indexOf(130)] ?? ''
    await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'CHANGED_AFTER' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: до ключа ту же сумму ставила Б, вернули её мимо истории — отмена А сумму ключа не ставит', async () => {
    const id = await insertDeal()
    const key = await newKey()
    const b = await bulk([id], ['deals.amount', { amount: 150, currency: 'UAH' }])
    await setDeal(id, { amount: 100 })
    expect(outcomes(await undo(b), id)).toEqual({ amount: 'reverted' })
    await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'CHANGED_AFTER' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  it('сумма и валюта: между правками ключа сумму поставил человек, ключ её сменил и вернул — отмена А возвращает сумму человека', async () => {
    const id = await insertDeal()
    const key = await newKey()
    await send(key, 'PATCH', `/deals/${id}`, { amount: 130 })
    await send(human, 'PATCH', `/deals/${id}`, { amount: 150 })
    for (const amount of [170, 150]) await send(key, 'PATCH', `/deals/${id}`, { amount })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 150, currency: 'UAH' })
  })

  it('статус: ключ открыл заново после человека, его отмена статус пропустила — отмена А открывает сделку', async () => {
    const id = await insertDeal()
    const key = await newKey()
    const act = (who: KeyClient | SignedInUser, action: string) =>
      send(who, 'POST', `/deals/${id}/${action}`, {})
    await send(key, 'PATCH', `/deals/${id}`, { title: 'Від ключа' })
    await act(key, 'win')
    for (const action of ['reopen', 'lose']) await act(human, action)
    await act(key, 'reopen')
    const a = await bulk([id], ['deals.lose', { lostComment: 'Масово' }])
    expect(outcomes(await undo(key), id)).toMatchObject({
      title: 'reverted',
      status: 'CHANGED_AFTER',
    })
    expect(outcomes(await undo(a), id)).toEqual({
      status: 'reverted',
      lostAt: 'reverted',
      lostComment: 'reverted',
    })
    expect(await dealOf(id)).toMatchObject({ status: 'open', won: null, lost: null, comment: null })
  })

  it('сумма и валюта: сумму до А записали мимо истории, её меняла и отменённая В — отмена А возвращает её', async () => {
    const id = await insertDeal()
    const key = await newKey()
    await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
    await setDeal(id, { amount: 170 })
    await undo(await bulk([id], ['deals.amount', { amount: 200, currency: 'UAH' }]))
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 170, currency: 'UAH' })
  })

  it('сумма и валюта: сумму до А записали мимо истории — отмена А возвращает её', async () => {
    const id = await insertDeal()
    const key = await newKey()
    await send(key, 'PATCH', `/deals/${id}`, { amount: 150 })
    await setDeal(id, { amount: 170 })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(key), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 170, currency: 'UAH' })
  })

  it.each<[string, object[], number[]]>([
    ['ключ до А менял только валюту', [{ currency: 'EUR' }, { currency: 'UAH' }], [150]],
    ['ключ до А менял и сумму', [{ amount: 130 }], [150]],
    ['ключ до А ставил ту же сумму', [{ amount: 150 }], [120, 150]],
  ])('сумма и валюта: %s, сумму сменил человек — отмена А возвращает её', async (_, edits, own) => {
    const id = await insertDeal()
    const key = await newKey()
    for (const edit of edits) await send(key, 'PATCH', `/deals/${id}`, edit)
    for (const amount of own) await send(human, 'PATCH', `/deals/${id}`, { amount })
    const a = await bulk([id], ['deals.amount', { amount: 100, currency: 'UAH' }])
    await send(key, 'PATCH', `/deals/${id}`, { currency: 'USD' })
    expect(outcomes(await undo(key), id)).toMatchObject({ currency: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 150, currency: 'UAH' })
  })

  it('сумма и валюта: А сменила сумму раньше ключа и вернула её после — отмена А возвращает сумму до А', async () => {
    const id = await insertDeal()
    const [a, b] = [await newKey(), await newKey()]
    await send(a, 'PATCH', `/deals/${id}`, { amount: 120 })
    await send(b, 'PATCH', `/deals/${id}`, { amount: 150 })
    await send(a, 'PATCH', `/deals/${id}`, { amount: 120 })
    await send(b, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(b), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ amount: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ amount: 100, currency: 'UAH' })
  })

  // Остальные группы вместе возвращает только массовая операция, а изменения ключа — каждое поле само:
  // то, что ключ менял до А, его отмена возвращает, только если он менял это поле и после неё.
  it('воронка и этап: А — между изменениями ключа, он уводил сделку в другую воронку — остаются', async () => {
    const id = await insertDeal()
    const before = await dealOf(id)
    const key = await newKey()
    await toStage(key, id, 1)
    const a = await bulk([id], ['deals.stage', { stageId: main.stages[0] }])
    for (const { id: pipelineId, stages } of [other, main]) {
      await send(key, 'POST', `/deals/${id}/move`, { pipelineId, stageId: stages[0] })
    }
    await toStage(key, id, 2)
    expect(outcomes(await undo(key), id)).toEqual({ pipelineId: 'reverted', stageId: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ stageId: 'CHANGED_AFTER' })
    expect(await dealOf(id)).toEqual(before)
  })

  it('проигрыш: комментарий ключа до А его отмена не вернула, вернула дату — отмена А возвращает комментарий', async () => {
    const id = await insertDeal()
    const lose = (lostComment: string): Step => ['deals.lose', { lostComment }]
    await bulk([id], lose('Спочатку'))
    const { lost } = await dealOf(id)
    const key = await newKey()
    await send(key, 'POST', `/deals/${id}/lose`, { lostComment: 'Від ключа' })
    const a = await bulk([id], lose('Спочатку'))
    await send(key, 'PATCH', `/deals/${id}`, { lostAt: '2026-12-01T10:00:00.000Z' })
    expect(outcomes(await undo(key), id)).toEqual({
      lostAt: 'reverted',
      lostComment: 'CHANGED_AFTER',
    })
    expect(outcomes(await undo(a), id)).toEqual({ lostComment: 'reverted' })
    expect(await dealOf(id)).toMatchObject({ lost, comment: 'Від ключа' })
  })

  // Отмена изменений ключа возвращает поля проигрыша по одному: «было» даты — с первой правки даты, а
  // не комментария.
  it('проигрыш: ключ А сменил комментарий, потом дату — отмена А возвращает дату, которую застала', async () => {
    const id = await insertDeal()
    await bulk([id], ['deals.lose', { lostAt: '2026-12-01T10:00:00.000Z' }])
    const before = await dealOf(id)
    const [a, b] = [await newKey(), await newKey()]
    const lostAt = (who: KeyClient | SignedInUser, day: number) =>
      send(who, 'PATCH', `/deals/${id}`, { lostAt: `2026-12-0${day}T10:00:00.000Z` })
    await lostAt(b, 2)
    await send(a, 'POST', `/deals/${id}/lose`, { lostComment: 'Від ключа' })
    await lostAt(human, 1)
    for (const day of [3, 1]) await lostAt(a, day)
    await lostAt(b, 4)
    expect(outcomes(await undo(b), id)).toEqual({ lostAt: 'reverted' })
    await lostAt(a, 5)
    expect(outcomes(await undo(a), id)).toEqual({
      lostAt: 'reverted',
      lostComment: 'NOT_UNDOABLE',
    })
    expect(await dealOf(id)).toEqual({ ...before, comment: 'Від ключа' })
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

  // Ключ меняет только свои заметки: А и Б — его же запросы за разные периоды.
  it('заметка: текст и созданная; текст, записанный мимо истории, остаётся', async () => {
    const url = `/deals/${await insertDeal()}/notes`
    const key = await newKey()
    const create = async () =>
      (await send<{ id: string }>(key, 'POST', url, { text: 'Спочатку' })).id
    const [text, written] = [await create(), await create()]
    const from = await mark()
    for (const id of [text, written]) await send(key, 'PATCH', `${url}/${id}`, { text: 'Перша' })
    const created = await create()
    const middle = await mark()
    for (const id of [text, written]) await send(key, 'PATCH', `${url}/${id}`, { text: 'Друга' })
    await send(key, 'DELETE', `${url}/${created}`)
    const b = await undo({ key, from: middle, to: await mark() })
    expect(b.counts.records).toEqual({ reverted: 3, skipped: 0 })
    await h.owner.updateTable('note').set({ text: 'Імпорт' }).where('id', '=', written).execute()

    const report = await undo({ key, from, to: middle })

    expect(outcomes(report, text)).toEqual({ text: 'reverted' })
    expect(outcomes(report, created)).toEqual({ запись: 'reverted' })
    expect(outcomes(report, written)).toEqual({ text: 'CHANGED_AFTER' })
    const rows = await h.owner
      .selectFrom('note')
      .select(['id', 'text', 'deleted_at'])
      .where('id', 'in', [text, created, written])
      .execute()
    const noteOf = (id: string) => rows.find((row) => row.id === id)
    expect(noteOf(text)?.text).toContain('Спочатку')
    expect(noteOf(created)?.deleted_at).not.toBeNull()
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

  it('телефон ключ перенёс к другому контакту, у того его убирала отменённая Б — возвращается прежнему', async () => {
    const [giver, taker] = [await insertContact(), await insertContact()]
    const [own, moved, extra] = ['+380670000181', '+380670000182', '+380670000183']
    await send(admin, 'PATCH', `/contacts/${giver}`, { phones: [own, moved] })
    const [a, b] = [await newKey(), await newKey()]
    await send(a, 'PATCH', `/contacts/${giver}`, { phones: [own] })
    await send(a, 'PATCH', `/contacts/${taker}`, { phones: [moved] })
    await send(b, 'PATCH', `/contacts/${taker}`, { phones: [extra] })
    await undo(b)

    const report = await undo(a)

    expect(outcomes(report, giver)).toEqual({ phones: 'reverted' })
    expect(outcomes(report, taker)).toEqual({ phones: 'reverted' })
    expect([await phonesOf(giver), await phonesOf(taker)]).toEqual([[own, moved], []])
  })

  // Прежнему номер не вернётся, поэтому и у нового его не забрать: решать надо по обоим сразу.
  it('телефон: прежнему хозяину его не вернуть, у нового его убирала отменённая Б — остаётся у нового', async () => {
    const [giver, taker] = [await insertContact(), await insertContact()]
    const [own, moved] = ['+380670000211', '+380670000212']
    const [extra, imported] = ['+380670000213', '+380670000214']
    await send(admin, 'PATCH', `/contacts/${giver}`, { phones: [own, moved] })
    const [a, b] = [await newKey(), await newKey()]
    await send(a, 'PATCH', `/contacts/${giver}`, { phones: [own] })
    await send(a, 'PATCH', `/contacts/${taker}`, { phones: [moved] })
    await send(b, 'PATCH', `/contacts/${taker}`, { phones: [extra] })
    await undo(b)
    await addPhone(giver, imported)

    const report = await undo(a)

    expect(outcomes(report, giver)).toMatchObject({ phones: 'CHANGED_AFTER' })
    expect(outcomes(report, taker)).toEqual({ phones: 'CONTACT_KEY_NOT_RETURNED' })
    expect([await phonesOf(giver), await phonesOf(taker)]).toEqual([[own, imported], [moved]])
  })

  it('телефон: у прежнего хозяина строки Б мешают, у нового нет — номер не пропадает', async () => {
    const [giver, taker] = [await insertContact(), await insertContact()]
    const [own, moved] = ['+380670000191', '+380670000192']
    const [extra, imported] = ['+380670000193', '+380670000194']
    await send(admin, 'PATCH', `/contacts/${giver}`, { phones: [own] })
    const [a, b, last] = [await newKey(), await newKey(), await newKey()]
    await send(a, 'PATCH', `/contacts/${giver}`, { phones: [own, moved] })
    await send(b, 'PATCH', `/contacts/${giver}`, { phones: [own] })
    await undo(b)
    await send(a, 'PATCH', `/contacts/${giver}`, { phones: [own] })
    await send(a, 'PATCH', `/contacts/${taker}`, { phones: [moved] })
    await send(last, 'PATCH', `/contacts/${taker}`, { phones: [extra] })
    await undo(last)
    // У прежнего хозяина значение уже не то, что оставила А, — и строки Б мешают.
    await addPhone(giver, imported)

    const report = await undo(a)

    expect(outcomes(report, giver)).toMatchObject({ phones: 'CHANGED_AFTER' })
    expect(outcomes(report, taker)).toEqual({ phones: 'CONTACT_KEY_NOT_RETURNED' })
    expect([await phonesOf(giver), await phonesOf(taker)]).toEqual([[own, imported], [moved]])
  })

  it('телефоны: основной сменили мимо истории — номера те же, но список остаётся', async () => {
    const id = await insertContact()
    const [first, second] = ['+380670000201', '+380670000202']
    const key = await newKey()
    await send(key, 'PATCH', `/contacts/${id}`, { phones: [first, second] })
    const primary = (phone: string, is_primary: boolean) =>
      h.owner
        .updateTable('contact_phone')
        .set({ is_primary })
        .where('contact_id', '=', id)
        .where('phone', '=', phone)
        .execute()
    await primary(first, false)
    await primary(second, true)
    expect(outcomes(await undo(key), id)).toEqual({ phones: 'CHANGED_AFTER' })
    expect(await phonesOf(id)).toEqual([first, second])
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

  it('созданное ключом: правки суммы и валюты вокруг его собственной отменили — в корзину', async () => {
    const [a, b] = [await newKey(), await newKey()]
    const { id } = await send<{ id: string }>(a, 'POST', '/deals', {
      title: 'Створена',
      pipelineId: main.id,
      amount: 100,
      currency: 'UAH',
    })
    await send(b, 'PATCH', `/deals/${id}`, { amount: 150 })
    await send(a, 'PATCH', `/deals/${id}`, { amount: 100 })
    await send(b, 'PATCH', `/deals/${id}`, { currency: 'EUR' })
    expect(outcomes(await undo(b), id)).toEqual({ amount: 'reverted', currency: 'reverted' })
    expect(outcomes(await undo(a), id)).toEqual({ запись: 'reverted' })
    expect((await dealOf(id)).trashed).toBe(true)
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
