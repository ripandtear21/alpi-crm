import { randomUUID } from 'node:crypto'
import type { Database } from '@alpi/db'
import { withProject } from '@alpi/db'
import { fullPermissions, ROLE_TEMPLATES } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkActionRegistry } from '../bulk/registry.ts'
import type { BulkJobDetails, BulkJobSummary } from '../bulk/routes.ts'
import { type BulkJobMessage, failBulkJob, runBulkJob } from '../bulk/runner.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import { describeOperation } from '../history/operation.ts'
import type { UndoProgress, UndoStartedResponse } from '../history/routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import { MEMBER_TRANSFER_ACTION, transferMemberRecords } from '../members/transfer-records.ts'
import { loadMemberAccess } from '../roles/access.ts'
import { TASK_BULK_REGISTRY } from '../tasks/bulk.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { deadlockOnEvents } from '../testing/deadlock.ts'
import { problemOf } from '../testing/problem.ts'
import { assignDeals, DEAL_BULK_REGISTRY } from './bulk.ts'
import { transferDeals } from './transfer.ts'

// Открытые задачи идут за сделкой (тикет crm-pipedrive-look/85): невыполненные задачи прежнего
// ответственного переходят новому на всех путях передачи, отмена массовой передачи возвращает
// именно их. На настоящем PostgreSQL, ролью приложения; фоновые задачи тест выполняет сам,
// порциями по 2. Имена и темы — вымышленные.

describe('открытые задачи идут за сделкой', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let actions: BulkActionRegistry
  let project: string
  let pipeline: string
  let stage: string
  let taskType: string
  let admin: SignedInUser
  /** Керівник: передаёт сделки, массовые операции; задачи — все. */
  let head: SignedInUser
  /** Менеджеры без команды: сделки и задачи — только свои. */
  let from: SignedInUser
  let to: SignedInUser
  let third: SignedInUser
  /** Все права на сделки, на задачи — никаких. */
  let blind: SignedInUser
  let key: KeyClient
  let counter = 0
  const queued: BulkJobMessage[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_transfer_tasks')
    actions = new Map([
      [MEMBER_TRANSFER_ACTION, transferMemberRecords],
      ...DEAL_BULK_REGISTRY,
      ...TASK_BULK_REGISTRY,
      [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)],
    ])
    const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
      queued.push(message)
    }
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Задачі за угодою')).id
    const users: SignedInUser[] = []
    for (let i = 0; i < 5; i++) users.push(await h.signIn())
    ;[head, from, to, third, blind] = users as [
      SignedInUser,
      SignedInUser,
      SignedInUser,
      SignedInUser,
      SignedInUser,
    ]
    await h.addMember(project, head.id, 'head')
    for (const user of [from, to, third]) await h.addMember(project, user.id, 'manager')
    const permissions = structuredClone(ROLE_TEMPLATES.find((t) => t.key === 'head')?.permissions)
    if (!permissions) throw new Error('нет шаблона «керівник»')
    permissions.actions.tasks = []
    permissions.scopes.tasks = { read: 'own', write: 'own' }
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: blind.id,
        role_id: await createRole(h, project, permissions),
      })
      .execute()
    // Передача записей участника — ещё и по праву «користувачі та ролі: змінювати».
    const staff = structuredClone(ROLE_TEMPLATES.find((t) => t.key === 'head')?.permissions)
    if (!staff) throw new Error('нет шаблона «керівник»')
    staff.actions.users_roles = ['view', 'edit']
    await h.owner
      .updateTable('project_member')
      .set({ role_id: await createRole(h, project, staff) })
      .where('project_id', '=', project)
      .where('user_id', '=', head.id)
      .execute()
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'tasks', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stage = (
      await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline, name: 'Новий лід', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    taskType = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: project, name: 'Дзвінок (тест)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  beforeEach(async () => {
    await h.owner.deleteFrom('notification').where('project_id', '=', project).execute()
  })

  // ---- Данные и чтение -----------------------------------------------------------------------

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const call = (user: SignedInUser, method: Method, path: string, body?: unknown) =>
    user.call(app, method, path, { project, ...(body === undefined ? {} : { body }) })

  async function dealOf(ownerId: string | null): Promise<string> {
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${counter}`,
        pipeline_id: pipeline,
        stage_id: stage,
        owner_id: ownerId,
        primary_contact_id: contact.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return deal.id
  }

  async function taskOf(
    dealId: string,
    ownerId: string,
    state: 'open' | 'done' | 'trashed' = 'open',
  ): Promise<string> {
    const task = await h.owner
      .insertInto('task')
      .values({
        project_id: project,
        type_id: taskType,
        subject: `Таємна тема ${++counter}`,
        start_date: '2026-12-28',
        end_date: '2026-12-28',
        owner_id: ownerId,
        deal_id: dealId,
        created_by: ownerId,
        done_at: state === 'done' ? new Date() : null,
        deleted_at: state === 'trashed' ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return task.id
  }

  const dealOwner = async (id: string) =>
    (
      await h.owner
        .selectFrom('deal')
        .select('owner_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).owner_id

  /** Ответственные задач `ids` в том же порядке. */
  async function owners(...ids: string[]): Promise<(string | undefined)[]> {
    const rows = await h.owner
      .selectFrom('task')
      .select(['id', 'owner_id'])
      .where('id', 'in', ids)
      .execute()
    return ids.map((id) => rows.find((row) => row.id === id)?.owner_id)
  }

  const historyOf = (taskId: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['field', 'before', 'after', 'actor_id', 'actor_api_key_id'])
      .where('entity_type', '=', 'task')
      .where('entity_id', '=', taskId)
      .orderBy('recorded_at')
      .execute()

  const eventsOf = (taskId: string) =>
    h.owner
      .selectFrom('webhook_event')
      .select(['type', 'actor_type', 'actor_id'])
      .where('entity_id', '=', taskId)
      .orderBy('created_at')
      .execute()

  const notificationsOf = (userId: string) =>
    h.owner
      .selectFrom('notification')
      .select(['kind', 'task_id', 'count', 'actor_user_id', 'actor_api_key_id'])
      .where('project_id', '=', project)
      .where('user_id', '=', userId)
      .execute()

  const assigned = (count: number, actorId: string, taskId: string | null = null) => ({
    kind: 'task_assigned',
    task_id: taskId,
    count,
    actor_user_id: actorId,
    actor_api_key_id: null,
  })

  const moved = (actorId: string, before = from.id, after = to.id) => ({
    field: 'ownerId',
    before,
    after,
    actor_id: actorId,
    actor_api_key_id: null,
  })

  // ---- Массовые операции ---------------------------------------------------------------------

  const messageOf = (bulkJobId: string) =>
    queued.find((message) => message.bulkJobId === bulkJobId) as BulkJobMessage

  const run = (bulkJobId: string, signal?: AbortSignal) =>
    runBulkJob(h.appDb, actions, messageOf(bulkJobId), {
      batchSize: 2,
      ...(signal ? { signal } : {}),
    })

  async function startBulk(who: SignedInUser, action: string, ids: string[], params = {}) {
    const body = { action, selection: { ids }, params }
    return (await json<BulkJobSummary>(await call(who, 'POST', '/v1/bulk-jobs', body), 202)).id
  }

  const startAssign = (who: SignedInUser, ids: string[], ownerId: string | null) =>
    startBulk(who, 'deals.assign', ids, { ownerId })

  /** Массовое действие с задачами — до конца; ответ — её итог с журналом ошибок. */
  async function bulkTasks(who: SignedInUser, action: string, ids: string[], params = {}) {
    const job = await startBulk(who, action, ids, params)
    await run(job)
    return call(who, 'GET', `/v1/bulk-jobs/${job}`)
  }

  async function startTransferAll(who: SignedInUser, userId: string, toUserId: string | null) {
    const path = `/v1/members/${userId}/transfer`
    const body = { kinds: ['deals'], toUserIds: toUserId === null ? [] : [toUserId] }
    return (await json<BulkJobSummary>(await call(who, 'POST', path, body), 202)).id
  }

  const operationOf = async (bulkJobId: string) =>
    (
      await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('bulk_job_id', '=', bulkJobId)
        .executeTakeFirstOrThrow()
    ).id

  async function undo(who: SignedInUser, bulkJobId: string): Promise<UndoProgress> {
    const operationId = await operationOf(bulkJobId)
    const started = await json<UndoStartedResponse>(
      await call(who, 'POST', `/v1/history/operations/${operationId}/undo`),
      202,
    )
    await run(started.bulkJobId)
    return json<UndoProgress>(
      await call(who, 'GET', `/v1/history/undos/${started.undoId}?limit=200`),
    )
  }

  // ---- Одна сделка ---------------------------------------------------------------------------

  const PATHS = [
    ['PUT', ''],
    ['POST', '/owner'],
  ] as const
  const give = (
    user: SignedInUser,
    dealId: string,
    ownerId: string | null,
    [method, action]: readonly ['PUT' | 'POST', '' | '/owner'] = PATHS[0],
  ) => call(user, method, `/v1/deals/${dealId}${action}`, { ownerId })

  describe('передача одной сделки', () => {
    it.each(PATHS)(
      '%s /v1/deals/:id%s: переходят открытые задачи прежнего ответственного, остальные — нет',
      async (...path) => {
        const deal = await dealOf(from.id)
        const [first, second] = [await taskOf(deal, from.id), await taskOf(deal, from.id)]
        const others = await taskOf(deal, third.id)
        const done = await taskOf(deal, from.id, 'done')
        const trashed = await taskOf(deal, from.id, 'trashed')
        const elsewhere = await taskOf(await dealOf(from.id), from.id)

        await json(await give(from, deal, to.id, path))

        expect(await owners(first, second)).toEqual([to.id, to.id])
        expect(await owners(others, done, trashed, elsewhere)).toEqual([
          third.id,
          from.id,
          from.id,
          from.id,
        ])
        for (const id of [first, second]) {
          expect(await historyOf(id)).toEqual([moved(from.id)])
          expect(await eventsOf(id)).toEqual([
            { type: 'task.updated', actor_type: 'user', actor_id: from.id },
          ])
        }
        for (const id of [others, done, trashed, elsewhere]) expect(await historyOf(id)).toEqual([])
        expect(await notificationsOf(to.id)).toEqual([assigned(2, from.id)])
        expect(await notificationsOf(from.id)).toEqual([])
        // Прежний ответственный задачу больше не видит, новый — видит.
        expect((await call(from, 'GET', `/v1/tasks/${first}`)).status).toBe(404)
        expect(await json(await call(to, 'GET', `/v1/tasks/${first}`))).toMatchObject({
          ownerId: to.id,
          dealId: deal,
        })
      },
    )

    it('ключ API: задачи переходят, автор истории, события и уведомления — ключ', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      await json(
        await key.call(app, 'POST', `/v1/deals/${deal}/owner`, { body: { ownerId: to.id } }),
      )
      expect(await owners(task)).toEqual([to.id])
      expect(await historyOf(task)).toEqual([
        { ...moved(from.id), actor_id: null, actor_api_key_id: key.id },
      ])
      expect(await eventsOf(task)).toEqual([
        { type: 'task.updated', actor_type: 'api_key', actor_id: key.id },
      ])
      // Одна задача — уведомление со ссылкой на неё.
      expect(await notificationsOf(to.id)).toEqual([
        { ...assigned(1, from.id, task), actor_user_id: null, actor_api_key_id: key.id },
      ])
    })

    it('без прав на задачи передающий их не видит, а задачи всё равно идут за сделкой', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      const res = await give(blind, deal, to.id)
      expect(res.status).toBe(200)
      expect(await res.text()).not.toContain('Таємна')
      expect(await owners(task)).toEqual([to.id])
      expect((await call(blind, 'GET', `/v1/tasks/${task}`)).status).toBe(403)
    })

    it('себе: задачи переходят, уведомления нет', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      await json(await give(head, deal, head.id))
      expect(await owners(task)).toEqual([head.id])
      expect(await notificationsOf(head.id)).toEqual([])
    })

    it('в общую очередь — задачи остаются; из очереди чужие задачи не переходят', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      await json(await give(head, deal, null))
      expect(await owners(task)).toEqual([from.id])
      await json(await call(to, 'POST', `/v1/deals/${deal}/take`))
      expect(await owners(task)).toEqual([from.id])
      const queuedDeal = await dealOf(null)
      const left = await taskOf(queuedDeal, from.id)
      await json(await give(head, queuedDeal, to.id))
      expect(await dealOwner(queuedDeal)).toBe(to.id)
      expect(await owners(left)).toEqual([from.id])
      expect(await historyOf(left)).toEqual([])
      expect(await notificationsOf(to.id)).toEqual([])
    })

    it('правка сделки без смены ответственного задач не трогает', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      await json(await call(from, 'PUT', `/v1/deals/${deal}`, { ownerId: from.id, title: 'Нова' }))
      expect(await historyOf(task)).toEqual([])
    })

    it('передача отклонена — задачи не тронуты', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      const res = await give(from, deal, `${randomUUID()}`)
      expect((await problemOf(res)).code).toBe('OWNER_NOT_MEMBER')
      expect(await owners(task)).toEqual([from.id])
      expect(await historyOf(task)).toEqual([])
    })
  })

  // ---- Массово -------------------------------------------------------------------------------

  describe('массовая передача', () => {
    /** Сотрудник, у которого только сделки теста, и его 5 сделок с одной задачей на каждой. */
    async function leaving(count = 5) {
      const user = await h.signIn()
      await h.addMember(project, user.id, 'manager')
      const deals: string[] = []
      const tasks: string[] = []
      for (let i = 0; i < count; i++) {
        const deal = await dealOf(user.id)
        deals.push(deal)
        tasks.push(await taskOf(deal, user.id))
      }
      return { user, deals, tasks }
    }

    it.each([
      [
        'массовая смена ответственного',
        (_: string, deals: string[]) => startAssign(head, deals, to.id),
      ],
      ['передача всех сделок участника', (userId: string) => startTransferAll(head, userId, to.id)],
    ] as const)('%s: задачи переходят, одно уведомление на операцию', async (_, start) => {
      const { user, deals, tasks } = await leaving()
      const others = await taskOf(deals[0] ?? '', third.id)
      const done = await taskOf(deals[0] ?? '', user.id, 'done')
      await run(await start(user.id, deals))
      expect(await owners(...tasks)).toEqual(tasks.map(() => to.id))
      expect(await owners(others, done)).toEqual([third.id, user.id])
      for (const id of tasks) {
        expect(await historyOf(id)).toEqual([moved(head.id, user.id)])
        expect((await eventsOf(id)).map((event) => event.type)).toEqual(['task.updated'])
      }
      expect(await notificationsOf(to.id)).toEqual([assigned(5, head.id)])
    })

    it('в общую очередь: задачи остаются у прежнего ответственного', async () => {
      const { user, tasks } = await leaving(2)
      await run(await startTransferAll(head, user.id, null))
      expect(await owners(...tasks)).toEqual([user.id, user.id])
    })

    it('обработчик остановлен и запущен снова: вторых записей и второго уведомления нет', async () => {
      const { user, deals, tasks } = await leaving()
      const job = await startAssign(head, deals, to.id)
      await expect(run(job, AbortSignal.abort())).rejects.toThrow('обработчик остановлен')
      // Операция ещё идёт: уведомление — в конце, с общим числом.
      expect(await notificationsOf(to.id)).toEqual([])
      await run(job)
      await run(job)
      for (const id of tasks) expect(await historyOf(id)).toEqual([moved(head.id, user.id)])
      expect(await notificationsOf(to.id)).toEqual([assigned(5, head.id)])
    })

    it('операция остановлена с ошибкой: уведомление — о задачах, которые успели перейти', async () => {
      const { deals } = await leaving()
      const job = await startAssign(head, deals, to.id)
      await expect(run(job, AbortSignal.abort())).rejects.toThrow()
      for (let i = 0; i < 2; i++) {
        await withProject(h.appDb, project, (trx) => failBulkJob(trx, job, 'PROCESSING_FAILED'))
      }
      expect(await notificationsOf(to.id)).toEqual([assigned(2, head.id)])
    })

    describe('отмена', () => {
      it.each([
        [
          'массовой смены ответственного',
          (_: string, deals: string[]) => startAssign(head, deals, to.id),
        ],
        [
          'передачи всех сделок участника',
          (userId: string) => startTransferAll(head, userId, to.id),
        ],
      ] as const)('%s: возвращаются только задачи операции', async (_, start) => {
        const { user, deals, tasks } = await leaving(6)
        const [plain, edited, relinked, completed, regiven, back] = tasks as [
          string,
          string,
          string,
          string,
          string,
          string,
        ]
        const [deal = ''] = deals
        const job = await start(user.id, deals)
        await run(job)
        // Поздние изменения человека и задача, которой операция не касалась.
        const own = await taskOf(deal, to.id)
        const elsewhere = await dealOf(to.id)
        await json(await call(to, 'PATCH', `/v1/tasks/${edited}`, { subject: 'Уточнити суму' }))
        await json(await call(to, 'PATCH', `/v1/tasks/${relinked}`, { dealId: elsewhere }))
        await json(await call(to, 'POST', `/v1/tasks/${completed}/complete`))
        await json(await call(to, 'PATCH', `/v1/tasks/${regiven}`, { ownerId: third.id }))
        // Отдали и вернули: последнее слово — за человеком.
        await json(await call(to, 'PATCH', `/v1/tasks/${back}`, { ownerId: third.id }))
        await json(await call(third, 'PATCH', `/v1/tasks/${back}`, { ownerId: to.id }))
        await h.owner.deleteFrom('notification').where('project_id', '=', project).execute()

        const report = await undo(admin, job)

        for (const id of deals) expect(await dealOwner(id)).toBe(user.id)
        expect(await owners(plain, edited, relinked)).toEqual([user.id, user.id, user.id])
        expect(await owners(completed, regiven, back, own)).toEqual([to.id, third.id, to.id, to.id])
        const row = await h.owner
          .selectFrom('task')
          .select(['subject', 'deal_id'])
          .where('id', 'in', [edited, relinked])
          .execute()
        expect(row.map((r) => r.subject)).toContain('Уточнити суму')
        expect(row.map((r) => r.deal_id)).toContain(elsewhere)
        expect((await historyOf(plain)).at(-1)).toEqual(moved(admin.id, to.id, user.id))
        expect((await eventsOf(plain)).at(-1)).toEqual({
          type: 'task.updated',
          actor_type: 'user',
          actor_id: admin.id,
        })
        // Отчёт — о сделках: задач в нём нет ни в строках, ни в числах.
        expect(new Set(report.items.map((item) => item.entityType))).toEqual(new Set(['deal']))
        expect(report.counts.records).toEqual({ reverted: 6, skipped: 0 })
        expect(await notificationsOf(user.id)).toEqual([assigned(3, admin.id)])
        expect(await notificationsOf(to.id)).toEqual([])
      })

      // Слитая сделка скрыта и сама не возвращается, а её задачи — уже у оставшейся
      // (тикет crm-pipedrive-look/88).
      it('сделки операции потом слили: задачи обеих возвращаются с оставшейся', async () => {
        const [kept, merged] = [await dealOf(from.id), await dealOf(from.id)]
        const [own, joined] = [await taskOf(kept, from.id), await taskOf(merged, from.id)]
        const others = await taskOf(merged, to.id)
        const bulkJobId = await startAssign(head, [kept, merged], to.id)
        await run(bulkJobId)
        expect(await owners(own, joined)).toEqual([to.id, to.id])
        await json(await call(head, 'POST', `/v1/deals/${kept}/merge`, { merge_deal_id: merged }))

        await undo(head, bulkJobId)
        expect(await dealOwner(kept)).toBe(from.id)
        expect(await owners(own, joined, others)).toEqual([from.id, from.id, to.id])
      })

      // Прежний ответственный у каждой сделки свой: задача возвращается к тому, у кого была, а не
      // к ответственному оставшейся сделки (тикет crm-pipedrive-look/86).
      it('сделки двух ответственных потом слили: задачи возвращаются каждая к своему', async () => {
        const [kept, merged] = [await dealOf(from.id), await dealOf(third.id)]
        const [own, foreign] = [await taskOf(kept, from.id), await taskOf(kept, third.id)]
        const [joined, edited, completed, regiven, back] = [
          await taskOf(merged, third.id),
          await taskOf(merged, third.id),
          await taskOf(merged, third.id),
          await taskOf(merged, third.id),
          await taskOf(merged, third.id),
        ]
        const others = await taskOf(merged, to.id)
        const bulkJobId = await startAssign(head, [kept, merged], to.id)
        await run(bulkJobId)
        expect(await owners(own, joined, foreign)).toEqual([to.id, to.id, third.id])
        await json(await call(head, 'POST', `/v1/deals/${kept}/merge`, { merge_deal_id: merged }))
        // Поздние правки человека: тема, «виконано», передача другому и передача туда и обратно.
        await json(await call(to, 'PATCH', `/v1/tasks/${edited}`, { subject: 'Уточнити адресу' }))
        await json(await call(to, 'POST', `/v1/tasks/${completed}/complete`))
        await json(await call(to, 'PATCH', `/v1/tasks/${regiven}`, { ownerId: head.id }))
        await json(await call(to, 'PATCH', `/v1/tasks/${back}`, { ownerId: head.id }))
        await json(await call(head, 'PATCH', `/v1/tasks/${back}`, { ownerId: to.id }))
        await h.owner.deleteFrom('notification').where('project_id', '=', project).execute()

        await undo(head, bulkJobId)
        expect(await dealOwner(kept)).toBe(from.id)
        expect(await owners(own, joined, edited)).toEqual([from.id, third.id, third.id])
        expect(await owners(foreign, others)).toEqual([third.id, to.id])
        expect(await owners(completed, regiven, back)).toEqual([to.id, head.id, to.id])
        expect((await historyOf(joined)).at(-1)).toEqual(moved(head.id, to.id, third.id))
        expect(await notificationsOf(from.id)).toEqual([assigned(1, head.id, own)])
        expect(await notificationsOf(third.id)).toEqual([assigned(2, head.id)])
      })

      it('оставшаяся возвращается в общую очередь: задачи второй — к своему ответственному', async () => {
        const [kept, merged] = [await dealOf(null), await dealOf(third.id)]
        const joined = await taskOf(merged, third.id)
        const bulkJobId = await startAssign(head, [kept, merged], to.id)
        await run(bulkJobId)
        await json(await call(head, 'POST', `/v1/deals/${kept}/merge`, { merge_deal_id: merged }))

        await undo(head, bulkJobId)
        expect(await dealOwner(kept)).toBeNull()
        expect(await owners(joined)).toEqual([third.id])
      })

      it('прежний ответственный второй сделки отключён: её задачи возвращаются и ему', async () => {
        const user = await h.signIn()
        await h.addMember(project, user.id, 'manager')
        const [kept, merged] = [await dealOf(from.id), await dealOf(user.id)]
        const [own, joined] = [await taskOf(kept, from.id), await taskOf(merged, user.id)]
        const bulkJobId = await startAssign(head, [kept, merged], to.id)
        await run(bulkJobId)
        await json(await call(head, 'POST', `/v1/deals/${kept}/merge`, { merge_deal_id: merged }))
        await json(await call(admin, 'POST', `/members/${user.id}/disable`))

        await undo(head, bulkJobId)
        expect(await dealOwner(kept)).toBe(from.id)
        expect(await owners(own, joined)).toEqual([from.id, user.id])
      })

      it('прежний ответственный второй сделки вне охвата откатывающего: её задачи остаются', async () => {
        const users: SignedInUser[] = []
        for (const role of ['head', 'manager', 'manager']) {
          const user = await h.signIn()
          await h.addMember(project, user.id, role)
          users.push(user)
        }
        const [lead, seller, taker] = users as [SignedInUser, SignedInUser, SignedInUser]
        const [kept, merged] = [await dealOf(seller.id), await dealOf(third.id)]
        const [own, joined] = [await taskOf(kept, seller.id), await taskOf(merged, third.id)]
        const bulkJobId = await startAssign(lead, [kept, merged], taker.id)
        await run(bulkJobId)
        await json(await call(head, 'POST', `/v1/deals/${kept}/merge`, { merge_deal_id: merged }))

        // Роль сузили до команды: третьего в ней нет, и его сделку откат тоже не вернул бы.
        const permissions = structuredClone(
          ROLE_TEMPLATES.find((t) => t.key === 'head')?.permissions,
        )
        if (!permissions) throw new Error('нет шаблона «керівник»')
        permissions.scopes.deals = { read: 'team', write: 'team' }
        await h.owner.transaction().execute(async (trx) => {
          const team = await trx
            .insertInto('team')
            .values({ project_id: project, name: 'Команда (тест)', lead_user_id: lead.id })
            .returning('id')
            .executeTakeFirstOrThrow()
          await trx
            .insertInto('team_member')
            .values(
              [lead.id, seller.id, taker.id].map((userId) => ({
                project_id: project,
                team_id: team.id,
                user_id: userId,
              })),
            )
            .execute()
        })
        await h.owner
          .updateTable('project_member')
          .set({ role_id: await createRole(h, project, permissions) })
          .where('project_id', '=', project)
          .where('user_id', '=', lead.id)
          .execute()

        await undo(lead, bulkJobId)
        expect(await dealOwner(kept)).toBe(seller.id)
        expect(await owners(own, joined)).toEqual([seller.id, taker.id])
      })

      it('сделку операции слили в чужую: задачи остаются у нового ответственного', async () => {
        const [kept, merged] = [await dealOf(third.id), await dealOf(from.id)]
        const joined = await taskOf(merged, from.id)
        const bulkJobId = await startAssign(head, [merged], to.id)
        await run(bulkJobId)
        await json(await call(head, 'POST', `/v1/deals/${kept}/merge`, { merge_deal_id: merged }))

        await undo(head, bulkJobId)
        expect(await dealOwner(kept)).toBe(third.id)
        expect(await owners(joined)).toEqual([to.id])
      })

      it('прежний ответственный отключён: сделки с задачами всё равно возвращаются ему', async () => {
        const { user, deals, tasks } = await leaving(2)
        const job = await startTransferAll(head, user.id, to.id)
        await run(job)
        await json(await call(admin, 'POST', `/members/${user.id}/disable`))
        const report = await undo(admin, job)
        expect(report.counts.records).toEqual({ reverted: 2, skipped: 0 })
        for (const id of deals) expect(await dealOwner(id)).toBe(user.id)
        expect(await owners(...tasks)).toEqual([user.id, user.id])
      })

      it('сделку потом передали третьему: отмена не трогает ни её, ни задачи', async () => {
        const { deals, tasks } = await leaving(1)
        const job = await startAssign(head, deals, to.id)
        await run(job)
        await json(await give(to, deals[0] ?? '', third.id))
        await undo(admin, job)
        expect(await dealOwner(deals[0] ?? '')).toBe(third.id)
        expect(await owners(...tasks)).toEqual([third.id])
      })

      it('одну сделку отмена пропускает: её задачи не уходят вместе с другой сделкой', async () => {
        const { user, deals, tasks } = await leaving(2)
        const job = await startAssign(head, deals, to.id)
        await run(job)
        // Сделка ушла в общую очередь, задача осталась у нового ответственного.
        await json(await give(head, deals[1] ?? '', null))
        await undo(admin, job)
        expect(await dealOwner(deals[0] ?? '')).toBe(user.id)
        expect(await dealOwner(deals[1] ?? '')).toBeNull()
        expect(await owners(...tasks)).toEqual([user.id, to.id])
      })
    })

    it('отмена изменений ключа возвращает сделку, но не задачи', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      const since = new Date(Date.now() - 1000)
      const other = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      await json(
        await other.call(app, 'POST', `/v1/deals/${deal}/owner`, { body: { ownerId: to.id } }),
      )
      const started = await json<UndoStartedResponse>(
        await call(admin, 'POST', `/v1/api-keys/${other.id}/undo`, {
          from: since.toISOString(),
          to: new Date(Date.now() + 1000).toISOString(),
        }),
        202,
      )
      await run(started.bulkJobId)
      expect(await dealOwner(deal)).toBe(from.id)
      expect(await owners(task)).toEqual([to.id])
    })
  })

  // ---- Одновременные запросы -----------------------------------------------------------------

  describe('одновременно', () => {
    /** Ждёт, пока блокировку ждут `count` запросов, — не дольше 10 секунд. */
    async function lockWaiters(count: number) {
      const deadline = Date.now() + 10_000
      for (;;) {
        const { rows } = await sql<{ waiting: number }>`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `.execute(h.owner)
        if ((rows[0]?.waiting ?? 0) >= count) return
        if (Date.now() > deadline) throw new Error('запрос не дошёл до блокировки')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    /** Порция массовой передачи: контекст, как у исполнителя. */
    async function portion(trx: Transaction<Database>, who: SignedInUser) {
      const access = await loadMemberAccess(trx, who.id)
      if (!access) throw new Error('инициатор не участник проекта')
      return {
        bulkJobId: randomUUID(),
        projectId: project,
        initiatorId: who.id,
        access,
        viewer: { userId: who.id, teamUserIds: [], pipelines: 'all' as const },
        timeZone: null,
      }
    }

    // «Виконано» сдвигает «час оновлення» сделки: меняет и задачу, и сделку. Запись задачи ждёт
    // таблицу, передача приходит, пока задача уже заблокирована.
    it.each([
      ['одиночное', (id: string) => call(from, 'POST', `/v1/tasks/${id}/complete`)],
      ['массовое', (id: string) => bulkTasks(from, 'tasks.complete', [id])],
    ] as const)(
      '%s «виконано» и передача: оба успешны, выполненная остаётся',
      async (_, complete) => {
        const deal = await dealOf(from.id)
        const [task, open] = [await taskOf(deal, from.id), await taskOf(deal, from.id)]
        let completing: Promise<Response> | undefined
        let giving: Promise<unknown> | undefined
        await h.owner.transaction().execute(async (trx) => {
          await sql`lock table task in share mode`.execute(trx)
          completing = complete(task)
          await lockWaiters(1)
          // Порцией, а не запросом: запрос повторил бы взаимную блокировку, и её не было бы видно.
          giving = withProject(h.appDb, project, async (moving) => {
            const ctx = { ...(await portion(moving, head)), params: { ownerId: to.id } }
            await assignDeals.apply(moving, deal, ctx)
          })
          await lockWaiters(2)
        })
        await json((await completing) as Response)
        await giving
        expect(await owners(task, open)).toEqual([from.id, to.id])
      },
    )

    it('правка задачи раньше передачи: правка сохраняется, задача переходит', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      let editing: Promise<Response> | undefined
      let giving: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`lock table task in share mode`.execute(trx)
        editing = call(from, 'PATCH', `/v1/tasks/${task}`, { subject: 'Уточнити', dealId: deal })
        await lockWaiters(1)
        giving = give(from, deal, to.id)
        await lockWaiters(2)
      })
      await json((await editing) as Response)
      await json((await giving) as Response)
      expect(await owners(task)).toEqual([to.id])
      expect((await historyOf(task)).map((row) => row.field)).toEqual(['subject', 'ownerId'])
    })

    it('задачу отдали третьему, пока передача ждала: она остаётся у третьего', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      let giving: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await trx.updateTable('task').set({ owner_id: third.id }).where('id', '=', task).execute()
        giving = give(from, deal, to.id)
        await lockWaiters(1)
      })
      await json((await giving) as Response)
      expect(await owners(task)).toEqual([third.id])
      expect(await notificationsOf(to.id)).toEqual([])
    })

    it('задачу привязывают к другой сделке порции: взаимной блокировки нет', async () => {
      const [first, second] = [await dealOf(from.id), await dealOf(from.id)]
      const task = await taskOf(second, from.id)
      let linking: Promise<Response> | undefined
      await withProject(h.appDb, project, async (trx) => {
        const ctx = { ...(await portion(trx, head)), params: { ownerId: to.id } }
        await assignDeals.apply(trx, first, ctx)
        linking = call(from, 'PATCH', `/v1/tasks/${task}`, { dealId: first })
        await lockWaiters(1)
        await assignDeals.apply(trx, second, ctx)
      })
      // Порция закончилась первой: задача уже не его.
      expect((await problemOf((await linking) as Response)).code).toBe('TASK_NOT_FOUND')
      expect(await owners(task)).toEqual([to.id])
    })

    /** Порция отмены операции `job` администратором, ещё не выполненной. */
    async function undoPortion(trx: Transaction<Database>, undoId: string, bulkJobId: string) {
      const action = undoBulkAction(UNDO_REGISTRY)
      const info = { bulkJobId, projectId: project, initiatorId: admin.id, params: { undoId } }
      const operation = await action.operation?.(trx, info)
      if (!operation) throw new Error('откат не описал операцию')
      await describeOperation(trx, operation)
      return { action, ctx: { ...(await portion(trx, admin)), bulkJobId, params: { undoId } } }
    }

    it.each([
      'массовая смена ответственного',
      'передача всех сделок участника',
      'отмена передачи',
    ] as const)(
      'массовое «передати» задач и порция — %s: взаимной блокировки нет',
      async (kind) => {
        const undoing = kind === 'отмена передачи'
        const deals = [await dealOf(from.id), await dealOf(from.id)]
        const pairs = [
          { deal: deals[0] ?? '', task: await taskOf(deals[0] ?? '', from.id) },
          { deal: deals[1] ?? '', task: await taskOf(deals[1] ?? '', from.id) },
        ].sort((a, b) => (a.task < b.task ? 1 : -1))
        const tasks = pairs.map((pair) => pair.task)
        // Порция идёт от задачи с большим id к меньшему, массовое «передати» — наоборот.
        const order = pairs.map((pair) => (undoing ? `deal:${pair.deal}` : pair.deal))
        let started: UndoStartedResponse | undefined
        if (undoing) {
          const job = await startAssign(head, deals, to.id)
          await run(job)
          started = await json<UndoStartedResponse>(
            await call(admin, 'POST', `/v1/history/operations/${await operationOf(job)}/undo`),
            202,
          )
        }
        const [holder, receiver] = undoing ? [to, from] : [from, to]
        let assigning: Promise<Response> | undefined
        await withProject(h.appDb, project, async (trx) => {
          const { action, ctx } = started
            ? await undoPortion(trx, started.undoId, started.bulkJobId)
            : {
                action: kind === 'массовая смена ответственного' ? assignDeals : transferDeals,
                ctx: {
                  ...(await portion(trx, head)),
                  params: { ownerId: to.id, fromUserId: from.id, toUserId: to.id },
                },
              }
          expect((await action.inScope(trx, order, ctx)).size).toBe(2)
          await action.apply(trx, order[0] ?? '', ctx)
          assigning = bulkTasks(holder, 'tasks.assign', tasks, { ownerId: third.id })
          await lockWaiters(1)
          await action.apply(trx, order[1] ?? '', ctx)
        })
        // Порция закончилась первой: задачи уже не его.
        const { errors } = await json<BulkJobDetails>((await assigning) as Response)
        expect(errors.map((e) => e.code)).toEqual(['OUT_OF_SCOPE', 'OUT_OF_SCOPE'])
        expect(await owners(...tasks)).toEqual([receiver.id, receiver.id])
      },
    )

    // Перенос из Pipedrive сначала меняет задачу, потом сделку — порядок обратный, и его код
    // тикет не трогает. База снимает одну из сцепившихся транзакций: передача повторяется сама.
    it('другой держит задачу и ждёт сделку: передача проходит со второго раза, без 500', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      let giving: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Взаимную блокировку замечает передача, а не эта транзакция.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await trx.updateTable('task').set({ note: 'x' }).where('id', '=', task).execute()
        giving = give(from, deal, to.id)
        await lockWaiters(1)
        await trx.updateTable('deal').set({ title: 'З Pipedrive' }).where('id', '=', deal).execute()
      })
      await json((await giving) as Response)
      expect(await dealOwner(deal)).toBe(to.id)
      expect(await owners(task)).toEqual([to.id])
      expect(await historyOf(task)).toEqual([moved(from.id)])
      expect(await notificationsOf(to.id)).toEqual([assigned(1, from.id, task)])
    })

    // Запись сделки ждёт организацию (внешний ключ) в своей точке сохранения: откат обязан отпустить
    // и саму сделку, взятую раньше, — иначе тот, кто её ждёт, не закончит и повтор сцепится снова.
    it('сцепились на записи самой сделки: повтор отпускает сделку, передача проходит (тикет crm-build/27)', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      const organization = await h.owner
        .insertInto('organization')
        .values({ project_id: project, name: 'ТОВ «Вигадка»' })
        .returning('id')
        .executeTakeFirstOrThrow()
      let giving: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Взаимную блокировку замечает передача, а не эта транзакция.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await trx
          .selectFrom('organization')
          .select('id')
          .where('id', '=', organization.id)
          .forUpdate()
          .execute()
        giving = call(from, 'PUT', `/v1/deals/${deal}`, {
          ownerId: to.id,
          organizationId: organization.id,
        })
        await lockWaiters(1)
        await trx.updateTable('deal').set({ title: 'З Pipedrive' }).where('id', '=', deal).execute()
      })
      await json((await giving) as Response)
      expect(await dealOwner(deal)).toBe(to.id)
      expect(await owners(task)).toEqual([to.id])
      expect(await historyOf(task)).toEqual([moved(from.id)])
      expect(await notificationsOf(to.id)).toEqual([assigned(1, from.id, task)])
    })

    // Новый основной контакт блокируется раньше сделки: откат обязан отпустить и его.
    it('сцепились на новом основном контакте: повтор отпускает контакт, передача проходит (тикет crm-build/27)', async () => {
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      // Контакт другой своей сделки: менеджер вправе его привязать.
      const { id: contactId } = await h.owner
        .selectFrom('deal')
        .select('primary_contact_id as id')
        .where('id', '=', await dealOf(from.id))
        .executeTakeFirstOrThrow()
      let giving: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Взаимную блокировку замечает передача, а не эта транзакция.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await trx.updateTable('deal').set({ title: 'З Pipedrive' }).where('id', '=', deal).execute()
        giving = call(from, 'PUT', `/v1/deals/${deal}`, {
          ownerId: to.id,
          primaryContactId: contactId,
        })
        await lockWaiters(1)
        await trx
          .updateTable('contact')
          .set({ last_name: 'З Pipedrive' })
          .where('id', '=', contactId)
          .execute()
      })
      await json((await giving) as Response)
      expect(
        await h.owner
          .selectFrom('deal')
          .select(['owner_id', 'primary_contact_id'])
          .where('id', '=', deal)
          .executeTakeFirstOrThrow(),
      ).toEqual({ owner_id: to.id, primary_contact_id: contactId })
      expect(await owners(task)).toEqual([to.id])
      expect(await historyOf(task)).toEqual([moved(from.id)])
      expect(await notificationsOf(to.id)).toEqual([assigned(1, from.id, task)])
    })

    it.each(PATHS)(
      '%s /v1/deals/:id%s сцепляется на каждой попытке: 503 RECORDS_BUSY, не записано ничего; тот же запрос потом проходит (тикет crm-build/27)',
      async (method, action) => {
        const deal = await dealOf(from.id)
        const task = await taskOf(deal, from.id)
        const request = () =>
          from.call(app, method, `/v1/deals/${deal}${action}`, {
            project,
            body: { ownerId: to.id },
            headers: { 'Idempotency-Key': `busy-${deal}` },
          })
        const res = await deadlockOnEvents(h.owner, request)
        expect(res.status).toBe(503)
        expect(await problemOf(res)).toEqual({ code: 'RECORDS_BUSY' })
        expect(await dealOwner(deal)).toBe(from.id)
        expect(await owners(task)).toEqual([from.id])
        expect(
          await h.owner
            .selectFrom('change_log')
            .select('field')
            .where('entity_type', '=', 'deal')
            .where('entity_id', '=', deal)
            .execute(),
        ).toEqual([])
        expect(await historyOf(task)).toEqual([])
        expect(await eventsOf(deal)).toEqual([])
        expect(await notificationsOf(to.id)).toEqual([])

        // Отказ не сохранён для повтора с тем же Idempotency-Key: запрос выполняется.
        await json(await request())
        expect(await dealOwner(deal)).toBe(to.id)
        expect(await owners(task)).toEqual([to.id])
        expect(await notificationsOf(to.id)).toEqual([assigned(1, from.id, task)])
      },
    )

    async function newManager() {
      const user = await h.signIn()
      await h.addMember(project, user.id, 'manager')
      return user
    }
    const disable = (userId: string) => call(admin, 'POST', `/members/${userId}/disable`)

    /** Записи операции: сколько обработано и сколько отказов. */
    const progressOf = (bulkJobId: string) =>
      h.owner
        .selectFrom('bulk_job')
        .select(['status', 'processed', 'failed'])
        .where('id', '=', bulkJobId)
        .executeTakeFirstOrThrow()

    // Другая транзакция меняет участие нового ответственного и потом пишет задачу. Порция берёт
    // участника раньше задач, поэтому просто ждёт её конца.
    it.each([
      'массовая смена ответственного',
      'передача всех сделок участника',
      'отмена передачи',
    ] as const)(
      'другой держит участника и пишет задачу другой сделки, порция — %s: перешли 2 из 2',
      async (kind) => {
        const [holder, receiver] = [await newManager(), await newManager()]
        const deals = [await dealOf(holder.id), await dealOf(holder.id)]
        const tasks: string[] = []
        for (const deal of deals) tasks.push(await taskOf(deal, holder.id))
        let job =
          kind === 'передача всех сделок участника'
            ? await startTransferAll(head, holder.id, receiver.id)
            : await startAssign(head, deals, receiver.id)
        let next = receiver
        if (kind === 'отмена передачи') {
          await run(job)
          const started = await json<UndoStartedResponse>(
            await call(admin, 'POST', `/v1/history/operations/${await operationOf(job)}/undo`),
            202,
          )
          job = started.bulkJobId
          next = holder
        }
        let running: Promise<void> | undefined
        await h.owner.transaction().execute(async (trx) => {
          // Взаимную блокировку, если она есть, замечает порция, а не эта транзакция.
          await sql`set local deadlock_timeout = '30s'`.execute(trx)
          await trx
            .updateTable('project_member')
            .set({ updated_at: sql`now()` })
            .where('project_id', '=', project)
            .where('user_id', '=', next.id)
            .execute()
          running = run(job)
          await lockWaiters(1)
          await trx
            .updateTable('task')
            .set({ note: 'x' })
            .where('id', '=', tasks[1] ?? '')
            .execute()
        })
        await running
        expect(await progressOf(job)).toEqual({ status: 'done', processed: 2, failed: 0 })
        for (const deal of deals) expect(await dealOwner(deal)).toBe(next.id)
        expect(await owners(...tasks)).toEqual([next.id, next.id])
      },
    )

    // У задач слитой сделки прежний ответственный свой (тикет crm-pipedrive-look/86): отмена берёт и
    // его раньше задач.
    it('отмена после слияния: другой держит ответственного второй сделки и пишет её задачу', async () => {
      const [holder, second, receiver] = [
        await newManager(),
        await newManager(),
        await newManager(),
      ]
      const [kept, merged] = [await dealOf(holder.id), await dealOf(second.id)]
      const [own, joined] = [await taskOf(kept, holder.id), await taskOf(merged, second.id)]
      const assigning = await startAssign(head, [kept, merged], receiver.id)
      await run(assigning)
      await json(await call(head, 'POST', `/v1/deals/${kept}/merge`, { merge_deal_id: merged }))
      const { bulkJobId } = await json<UndoStartedResponse>(
        await call(admin, 'POST', `/v1/history/operations/${await operationOf(assigning)}/undo`),
        202,
      )
      let running: Promise<void> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Взаимную блокировку, если она есть, замечает порция, а не эта транзакция.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await trx
          .updateTable('project_member')
          .set({ updated_at: sql`now()` })
          .where('project_id', '=', project)
          .where('user_id', '=', second.id)
          .execute()
        // Сделки — в разных порциях: ответственного второй порция оставшейся знает только от задачи.
        running = runBulkJob(h.appDb, actions, messageOf(bulkJobId), { batchSize: 1 })
        await lockWaiters(1)
        await trx.updateTable('task').set({ note: 'x' }).where('id', '=', joined).execute()
      })
      await running
      expect(await dealOwner(kept)).toBe(holder.id)
      expect(await owners(own, joined)).toEqual([holder.id, second.id])
    })

    it('другой держит задачу и ждёт сделку порции: порция откатывается целиком, повтор передаёт все', async () => {
      const receiver = await newManager()
      const deals = [await dealOf(from.id), await dealOf(from.id)]
      const tasks: string[] = []
      for (const deal of deals) tasks.push(await taskOf(deal, from.id))
      const job = await startAssign(head, deals, receiver.id)
      let failed: Promise<unknown> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await trx
          .updateTable('task')
          .set({ note: 'x' })
          .where('id', '=', tasks[0] ?? '')
          .execute()
        failed = run(job).catch((error: unknown) => error)
        await lockWaiters(1)
        await trx
          .updateTable('deal')
          .set({ title: 'З Pipedrive' })
          .where('id', '=', deals[0] ?? '')
          .execute()
      })
      expect(await failed).toMatchObject({ code: '40P01' })
      expect(await progressOf(job)).toEqual({ status: 'running', processed: 0, failed: 0 })
      // Так порцию повторяет очередь фоновых задач.
      await run(job)
      expect(await progressOf(job)).toEqual({ status: 'done', processed: 2, failed: 0 })
      expect(await owners(...tasks)).toEqual([receiver.id, receiver.id])
    })

    it('нового ответственного отключают раньше: 422, сделка и задачи на месте', async () => {
      const receiver = await newManager()
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      let disabling: Promise<Response> | undefined
      let giving: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`lock table audit_log in share mode`.execute(trx)
        disabling = disable(receiver.id)
        await lockWaiters(1)
        giving = give(from, deal, receiver.id)
        await lockWaiters(2)
      })
      expect((await disabling)?.status).toBe(200)
      expect((await problemOf((await giving) as Response)).code).toBe('OWNER_NOT_MEMBER')
      expect(await owners(task)).toEqual([from.id])
    })

    it('новому ответственному передают раньше: отключение ждёт, задачи — его', async () => {
      const receiver = await newManager()
      const deal = await dealOf(from.id)
      const task = await taskOf(deal, from.id)
      let disabling: Promise<Response> | undefined
      let giving: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Передача уже держит сделку и участника и ждёт запись задачи.
        await sql`lock table task in share mode`.execute(trx)
        giving = give(from, deal, receiver.id)
        await lockWaiters(1)
        disabling = disable(receiver.id)
        await Promise.race([lockWaiters(2), disabling])
      })
      await json((await giving) as Response)
      expect((await disabling)?.status).toBe(200)
      expect(await owners(task)).toEqual([receiver.id])
    })
  })
})
