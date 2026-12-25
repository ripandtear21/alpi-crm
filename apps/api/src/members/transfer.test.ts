import type { Database } from '@alpi/db'
import {
  type ClosedTransferKind,
  type MemberListEntry,
  type MemberRecords,
  ROLE_TEMPLATES,
  type RolePermissions,
  type TransferKind,
} from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkActionRegistry } from '../bulk/registry.ts'
import type { BulkJobDetails, BulkJobSummary } from '../bulk/routes.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import type { UndoProgress, UndoStartedResponse } from '../history/routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { MEMBER_TRANSFER_ACTION, transferMemberRecords } from './transfer-records.ts'

// Передача записей участника (тикет crm-build/28) на настоящем PostgreSQL: запуск — маршрутом,
// порции — исполнителем массовых операций, отмена — маршрутом истории. API ходит ролью приложения.
// Названия и имена — выдуманные.

type Table = 'deal' | 'task' | 'contact' | 'organization'
const ALL: TransferKind[] = ['deals', 'tasks', 'contacts', 'organizations']
const NONE: MemberRecords = { deals: 0, tasks: 0, contacts: 0, organizations: 0 }

describe('передача записей участника', () => {
  let h: ApiHarness
  let actions: BulkActionRegistry
  let app: ReturnType<typeof createApp>
  let admin: SignedInUser
  let project: string
  let pipeline: string
  let stage: string
  let taskType: string
  let counter = 0
  const queued: BulkJobMessage[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_member_transfer')
    actions = new Map([
      [MEMBER_TRANSFER_ACTION, transferMemberRecords],
      [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)],
    ])
    const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
      queued.push(message)
    }
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Передача записів')).id
    pipeline = await insert('pipeline', { code: 'main', name: 'Продажі', position: 1 })
    stage = await insert('stage', { pipeline_id: pipeline, name: 'Новий', position: 1 })
    const type = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', project)
      .executeTakeFirst()
    taskType = type?.id ?? (await insert('task_type', { name: 'Дзвінок', icon: 'phone', sort: 1 }))
  })

  afterAll(async () => {
    await h?.stop()
  })

  // ---- Данные --------------------------------------------------------------------------------

  /** Строка таблицы проекта служебным подключением: операций истории не оставляет. */
  async function insert(table: string, values: Record<string, unknown>): Promise<string> {
    const row = { project_id: project, ...values }
    const { rows } = await sql<{ id: string }>`
      insert into ${sql.table(table)} (${sql.join(Object.keys(row).map((k) => sql.ref(k)))})
      values (${sql.join(Object.values(row))}) returning id
    `.execute(h.owner)
    return (rows[0] as { id: string }).id
  }

  const contactOf = (ownerId: string | null) =>
    insert('contact', { first_name: `Клієнт${++counter}`, owner_id: ownerId })
  const organizationOf = (ownerId: string | null) =>
    insert('organization', { name: `Компанія ${++counter}`, owner_id: ownerId })
  const dealOf = async (ownerId: string | null, more: Record<string, unknown> = {}) =>
    insert('deal', {
      title: `Угода ${++counter}`,
      pipeline_id: pipeline,
      stage_id: stage,
      owner_id: ownerId,
      primary_contact_id: await contactOf(null),
      ...more,
    })
  const taskOf = (ownerId: string, more: Record<string, unknown> = {}) =>
    insert('task', {
      type_id: taskType,
      subject: `Справа ${++counter}`,
      start_date: '2026-12-28',
      end_date: '2026-12-28',
      owner_id: ownerId,
      created_by: ownerId,
      ...more,
    })

  async function many(count: number, make: () => Promise<string>): Promise<string[]> {
    const ids: string[] = []
    for (let i = 0; i < count; i++) ids.push(await make())
    return ids
  }

  async function newUser(role = 'manager'): Promise<SignedInUser> {
    const user = await h.signIn()
    await h.addMember(project, user.id, role)
    return user
  }

  /** Участник с правами шаблона `template`, поправленными `change`. */
  async function userWith(
    template: string,
    change: (permissions: RolePermissions) => void,
  ): Promise<SignedInUser> {
    const permissions = structuredClone(
      ROLE_TEMPLATES.find((t) => t.key === template)?.permissions,
    ) as RolePermissions
    change(permissions)
    const user = await newUser()
    await h.owner
      .updateTable('project_member')
      .set({ role_id: await createRole(h, project, permissions) })
      .where('project_id', '=', project)
      .where('user_id', '=', user.id)
      .execute()
    return user
  }

  // ---- Запросы -------------------------------------------------------------------------------

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const call = (user: SignedInUser, method: Method, path: string, body?: unknown) =>
    user.call(app, method, path, { project, ...(body === undefined ? {} : { body }) })

  const disable = (userId: string) => call(admin, 'POST', `/members/${userId}/disable`)

  const start = (
    who: SignedInUser,
    userId: string,
    kinds: TransferKind[],
    toUserIds: string[],
    closedKinds?: ClosedTransferKind[],
  ) =>
    call(who, 'POST', `/v1/members/${userId}/transfer`, {
      kinds,
      toUserIds,
      ...(closedKinds ? { closedKinds } : {}),
    })

  const run = (bulkJobId: string, options: { batchSize?: number; signal?: AbortSignal } = {}) =>
    runBulkJob(
      h.appDb,
      actions,
      queued.find((message) => message.bulkJobId === bulkJobId) as BulkJobMessage,
      { batchSize: 3, ...options },
    )

  const jobOf = async (id: string) =>
    json<BulkJobDetails>(await call(admin, 'GET', `/v1/bulk-jobs/${id}`))

  /** Передать от имени администратора и выполнить до конца. */
  async function transfer(
    userId: string,
    kinds: TransferKind[],
    toUserIds: string[],
    closedKinds?: ClosedTransferKind[],
  ) {
    const started = await start(admin, userId, kinds, toUserIds, closedKinds)
    const { id } = await json<BulkJobSummary>(started, 202)
    await run(id)
    const job = await jobOf(id)
    expect(job).toMatchObject({ status: 'done', failed: 0, errors: [] })
    return job
  }

  async function undo(bulkJobId: string): Promise<UndoProgress> {
    const operation = await h.owner
      .selectFrom('history_operation')
      .select('id')
      .where('bulk_job_id', '=', bulkJobId)
      .executeTakeFirstOrThrow()
    const path = `/v1/history/operations/${operation.id}/undo`
    const preview = await json<{ records: unknown }>(await call(admin, 'POST', `${path}/preview`))
    const started = await json<UndoStartedResponse>(await call(admin, 'POST', path), 202)
    await run(started.bulkJobId)
    const progress = await json<UndoProgress>(
      await call(admin, 'GET', `/v1/history/undos/${started.undoId}?limit=200`),
    )
    expect(progress.status).toBe('done')
    // Предпросмотр обещал ровно то, что сделано.
    expect(progress.counts.records).toEqual(preview.records)
    return progress
  }

  /** Ответственные записей `ids` в том же порядке. */
  async function owners(table: Table, ids: readonly string[]): Promise<(string | null)[]> {
    const { rows } = await sql<{ id: string; owner_id: string | null }>`
      select id, owner_id from ${sql.table(table)} where id = any(${[...ids]}::uuid[])
    `.execute(h.owner)
    return ids.map((id) => rows.find((row) => row.id === id)?.owner_id ?? null)
  }

  const historyOf = async (ids: readonly string[]) =>
    h.owner
      .selectFrom('change_log')
      .select(['entity_id', 'field', 'before', 'after', 'actor_id'])
      .where('entity_id', 'in', [...ids])
      .execute()

  async function memberOf(userId: string): Promise<MemberListEntry> {
    const list = await json<MemberListEntry[]>(await call(admin, 'GET', '/members?include=records'))
    return list.find((m) => m.userId === userId) as MemberListEntry
  }
  const recordsOf = async (userId: string) => (await memberOf(userId)).records

  // ---- Кому ----------------------------------------------------------------------------------

  const MAKERS: [TransferKind, Table, (ownerId: string) => Promise<string>][] = [
    ['deals', 'deal', (id) => dealOf(id)],
    ['tasks', 'task', (id) => taskOf(id)],
    ['contacts', 'contact', (id) => contactOf(id)],
    ['organizations', 'organization', (id) => organizationOf(id)],
  ]

  it.each(MAKERS)(
    '%s: одному, история и отмена; другие виды не тронуты',
    async (kind, table, make) => {
      const [from, to] = [await newUser(), await newUser()]
      const ids: Record<string, string> = {}
      for (const [other, , makeOther] of MAKERS) ids[other] = await makeOther(from.id)
      const own = [ids[kind] as string, ...(await many(3, () => make(from.id)))]
      await json(await disable(from.id))
      expect(await recordsOf(from.id)).toEqual({ ...allOnes(), [kind]: 4 })

      const job = await transfer(from.id, [kind], [to.id])

      expect(job).toMatchObject({ action: MEMBER_TRANSFER_ACTION, total: 4, processed: 4 })
      expect(await owners(table, own)).toEqual(own.map(() => to.id))
      expect(await recordsOf(from.id)).toEqual({ ...allOnes(), [kind]: 0 })
      const history = await historyOf(own)
      expect(history).toHaveLength(4)
      for (const row of history) {
        expect(row).toMatchObject({
          field: 'ownerId',
          before: from.id,
          after: to.id,
          actor_id: admin.id,
        })
      }

      // Отмена возвращает записи и отключённому: они снова в счётчике.
      const report = await undo(job.id)
      expect(report.counts.records).toEqual({ reverted: 4, skipped: 0 })
      expect(await owners(table, own)).toEqual(own.map(() => from.id))
      expect(await recordsOf(from.id)).toEqual({ ...allOnes(), [kind]: 4 })
    },
  )

  const allOnes = (): MemberRecords => ({ deals: 1, tasks: 1, contacts: 1, organizations: 1 })

  it.each(MAKERS)('%s: нескольким поровну', async (kind, table, make) => {
    const from = await newUser()
    const to = [await newUser(), await newUser(), await newUser()].map((u) => u.id)
    const ids = await many(7, () => make(from.id))
    await transfer(from.id, [kind], to)
    const after = await owners(table, ids)
    expect(to.map((id) => after.filter((owner) => owner === id).length).sort()).toEqual([2, 2, 3])
  })

  it('без ответственного: сделки, контакты и организации; задачам — отказ', async () => {
    const from = await newUser()
    const [deal, contact, organization, task] = [
      await dealOf(from.id),
      await contactOf(from.id),
      await organizationOf(from.id),
      await taskOf(from.id),
    ]
    const inDeal = await taskOf(from.id, { deal_id: deal })
    const refused = await start(admin, from.id, ALL, [])
    expect([refused.status, await problemOf(refused)]).toMatchObject([
      400,
      { code: 'INVALID_MEMBER', details: { path: 'toUserIds' } },
    ])
    await transfer(from.id, ['deals', 'contacts', 'organizations'], [])
    expect(await owners('deal', [deal])).toEqual([null])
    expect(await owners('contact', [contact])).toEqual([null])
    expect(await owners('organization', [organization])).toEqual([null])
    // У задачи ответственный обязателен: задача сделки, ушедшей в очередь, осталась и видна в числе.
    expect(await owners('task', [task, inDeal])).toEqual([from.id, from.id])
    expect(await recordsOf(from.id)).toEqual({ ...NONE, tasks: 2 })
  })

  it('открытые задачи идут за сделкой; закрытое, выполненное и корзина остаются', async () => {
    const [from, to, other] = [await newUser(), await newUser(), await newUser()]
    const deal = await dealOf(from.id)
    const archived = await dealOf(from.id, { archived_at: new Date() })
    const moved = await taskOf(from.id, { deal_id: deal })
    const kept = {
      deal: [
        await dealOf(from.id, { status: 'won', won_at: new Date() }),
        await dealOf(from.id, { deleted_at: new Date() }),
      ],
      task: [
        await taskOf(from.id, { deal_id: deal, done_at: new Date() }),
        await taskOf(from.id, { deleted_at: new Date() }),
      ],
      contact: [
        await insert('contact', { first_name: 'К', owner_id: from.id, deleted_at: new Date() }),
      ],
    }
    const foreign = await taskOf(other.id, { deal_id: deal })
    // Задача чужой сделки — отдельная.
    const separate = await taskOf(from.id, { deal_id: await dealOf(other.id) })
    expect(await recordsOf(from.id)).toEqual({ ...NONE, deals: 2, tasks: 1 })

    const job = await transfer(from.id, ALL, [to.id])

    expect(job.total).toBe(3)
    expect(await owners('deal', [deal, archived])).toEqual([to.id, to.id])
    expect(await owners('task', [moved, separate, foreign])).toEqual([to.id, to.id, other.id])
    for (const [table, ids] of Object.entries(kept)) {
      expect(await owners(table as Table, ids), table).toEqual(ids.map(() => from.id))
    }
    // Новому ответственному — одно уведомление на всю передачу.
    const notices = await h.owner
      .selectFrom('notification')
      .select('id')
      .where('user_id', '=', to.id)
      .execute()
    expect(notices).toHaveLength(1)

    const report = await undo(job.id)
    // Задача сделки вернулась вместе со сделкой: своей строки у неё нет.
    expect(report.counts.records).toEqual({ reverted: 3, skipped: 0 })
    expect(await owners('deal', [deal, archived])).toEqual([from.id, from.id])
    expect(await owners('task', [moved, separate])).toEqual([from.id, from.id])
  })

  it('отмена не затирает поздние правки и выполненные задачи', async () => {
    const [from, to, third] = [await newUser(), await newUser(), await newUser()]
    const contacts = await many(2, () => contactOf(from.id))
    const tasks = await many(2, () => taskOf(from.id))
    const job = await transfer(from.id, ['contacts', 'tasks'], [to.id])
    await json(await call(admin, 'PUT', `/v1/contacts/${contacts[0]}`, { ownerId: third.id }))
    await json(await call(admin, 'POST', `/v1/tasks/${tasks[0]}/complete`))

    const report = await undo(job.id)

    expect(report.counts.records).toEqual({ reverted: 2, skipped: 2 })
    expect(await owners('contact', contacts)).toEqual([third.id, from.id])
    expect(await owners('task', tasks)).toEqual([to.id, from.id])
    expect(report.items.find((item) => item.entityId === contacts[0])).toMatchObject({
      reason: 'CHANGED_AFTER',
    })
    expect(report.items.find((item) => item.entityId === tasks[0])).toMatchObject({
      reason: 'REFUSED',
      detail: 'TASK_DONE',
    })
  })

  // ---- Закрытые сделки и выполненные задачи (тикет crm-build/36) ----------------------------------

  describe('закрытые сделки и выполненные задачи', () => {
    const CLOSED: ClosedTransferKind[] = ['deals', 'tasks']
    const WON_AT = '2026-03-05T10:00:00.000Z'
    const LOST_AT = '2026-04-06T11:00:00.000Z'
    const DONE_AT = '2026-05-07T12:00:00.000Z'

    const wonOf = (ownerId: string, more: Record<string, unknown> = {}) =>
      dealOf(ownerId, {
        status: 'won',
        won_at: WON_AT,
        amount: 1500,
        amount_entered: true,
        ...more,
      })
    const lostOf = (ownerId: string, more: Record<string, unknown> = {}) =>
      dealOf(ownerId, { status: 'lost', lost_at: LOST_AT, ...more })
    const doneOf = (ownerId: string, more: Record<string, unknown> = {}) =>
      taskOf(ownerId, { done_at: DONE_AT, ...more })

    /** Выигранная сделка с двумя задачами, проигранная, отдельная выполненная задача и корзина. */
    async function closedOf(ownerId: string) {
      const won = await wonOf(ownerId)
      return {
        won,
        deals: [won, await lostOf(ownerId)],
        done: [await doneOf(ownerId, { deal_id: won }), await doneOf(ownerId)],
        /** Невыполненная задача закрытой сделки. */
        open: await taskOf(ownerId, { deal_id: won }),
        trash: {
          deal: [await wonOf(ownerId, { deleted_at: new Date() })],
          task: [await doneOf(ownerId, { deleted_at: new Date() })],
        },
      }
    }

    /** Строки таблицы целиком, без ответственного и времени правки: остальное передача не меняет. */
    async function rowsOf(table: Table, ids: readonly string[]): Promise<unknown[]> {
      const { rows } = await sql<{ row: unknown }>`
        select to_jsonb(r) - 'owner_id' - 'updated_at' as row from ${sql.table(table)} r
        where id = any(${[...ids]}::uuid[]) order by id
      `.execute(h.owner)
      expect(rows).toHaveLength(ids.length)
      return rows.map(({ row }) => row)
    }

    const noticesOf = (userId: string) =>
      h.owner
        .selectFrom('notification')
        .select(['kind', 'task_id', 'count'])
        .where('user_id', '=', userId)
        .execute()

    it('без `closedKinds` — прежняя передача: закрытое и выполненное остаётся, и у запущенной раньше', async () => {
      const [from, to] = [await newUser(), await newUser()]
      const { won, deals, done, open } = await closedOf(from.id)
      expect(await memberOf(from.id)).toMatchObject({
        records: { ...NONE, tasks: 1 },
        closedRecords: { deals: 2, tasks: 2 },
      })
      expect((await transfer(from.id, ALL, [to.id], [])).total).toBe(1)
      expect(await owners('task', [open])).toEqual([to.id])

      // Операция, которую запустили до появления поля.
      const later = await taskOf(from.id, { deal_id: won })
      const { id } = await json<BulkJobSummary>(await start(admin, from.id, ALL, [to.id]), 202)
      await sql`update bulk_job set params = params - 'closedKinds' where id = ${id}`.execute(
        h.owner,
      )
      await run(id)
      expect(await jobOf(id)).toMatchObject({ status: 'done', total: 1, failed: 0 })

      expect(await owners('task', [later, ...done])).toEqual([to.id, from.id, from.id])
      expect(await owners('deal', deals)).toEqual([from.id, from.id])
      expect((await memberOf(from.id)).closedRecords).toEqual({ deals: 2, tasks: 2 })
    })

    it('с галочкой передаются; статус, даты, сумма и этап те же; отмена возвращает всё', async () => {
      const [from, to] = [await newUser(), await newUser()]
      const { deals, done, open, trash } = await closedOf(from.id)
      await json(await disable(from.id))
      const before = [await rowsOf('deal', deals), await rowsOf('task', [...done, open])]

      const job = await transfer(from.id, ALL, [to.id], CLOSED)

      // Открытая задача закрытой сделки ушла вместе с ней: своей строки у неё нет.
      expect(job.total).toBe(4)
      expect(await owners('deal', deals)).toEqual([to.id, to.id])
      expect(await owners('task', [...done, open])).toEqual([to.id, to.id, to.id])
      expect([await rowsOf('deal', deals), await rowsOf('task', [...done, open])]).toEqual(before)
      for (const table of ['deal', 'task'] as const) {
        expect(await owners(table, trash[table]), table).toEqual([from.id])
      }
      const history = await historyOf([...deals, ...done, open])
      expect(history).toHaveLength(5)
      for (const row of history) {
        expect(row).toMatchObject({ field: 'ownerId', before: from.id, after: to.id })
      }
      expect(await memberOf(from.id)).toMatchObject({
        records: NONE,
        closedRecords: { deals: 0, tasks: 0 },
      })
      // Одно уведомление, и в нём только невыполненная задача.
      expect(await noticesOf(to.id)).toEqual([{ kind: 'task_assigned', task_id: open, count: 1 }])
      const journal = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('entity_id', '=', job.id)
        .executeTakeFirstOrThrow()
      expect(journal.details).toMatchObject({
        records: { ...NONE, tasks: 1 },
        closedRecords: { deals: 2, tasks: 2 },
      })

      const report = await undo(job.id)
      expect(report.counts.records).toEqual({ reverted: 4, skipped: 0 })
      expect(await owners('deal', deals)).toEqual([from.id, from.id])
      expect(await owners('task', [...done, open])).toEqual([from.id, from.id, from.id])
      expect([await rowsOf('deal', deals), await rowsOf('task', [...done, open])]).toEqual(before)
      expect(await noticesOf(from.id)).toEqual([{ kind: 'task_assigned', task_id: open, count: 1 }])
    })

    it('только закрытое: открытые записи остаются, уведомления о выполненных задачах нет', async () => {
      const [from, to] = [await newUser(), await newUser()]
      const kept = { deal: await dealOf(from.id), contact: await contactOf(from.id) }
      const done = [await doneOf(from.id, { deal_id: kept.deal }), await doneOf(from.id)]
      const won = await wonOf(from.id)
      const job = await transfer(from.id, [], [to.id], CLOSED)
      expect(job.total).toBe(3)
      expect(await owners('task', done)).toEqual([to.id, to.id])
      expect(await owners('deal', [won, kept.deal])).toEqual([to.id, from.id])
      expect(await owners('contact', [kept.contact])).toEqual([from.id])
      expect(await noticesOf(to.id)).toEqual([])
      await undo(job.id)
      expect(await owners('task', done)).toEqual([from.id, from.id])
      expect(await noticesOf(from.id)).toEqual([])
    })

    it('только сделки или только задачи; открытая задача непереданной закрытой сделки идёт отдельно', async () => {
      const [from, to] = [await newUser(), await newUser()]
      const { deals, done, open } = await closedOf(from.id)
      expect((await transfer(from.id, ['tasks'], [to.id], ['tasks'])).total).toBe(3)
      expect(await owners('task', [...done, open])).toEqual([to.id, to.id, to.id])
      expect(await owners('deal', deals)).toEqual([from.id, from.id])
      expect((await transfer(from.id, [], [to.id], ['deals'])).total).toBe(2)
      expect(await owners('deal', deals)).toEqual([to.id, to.id])
    })

    it('нескольким поровну; задачи закрытой сделки — тому же, кому она', async () => {
      const from = await newUser()
      const to = [await newUser(), await newUser(), await newUser()].map((u) => u.id)
      const deals = await many(7, () => wonOf(from.id))
      const done: string[] = []
      const open: string[] = []
      for (const deal_id of deals) {
        done.push(await doneOf(from.id, { deal_id }))
        open.push(await taskOf(from.id, { deal_id }))
      }
      const separate = await many(6, () => doneOf(from.id))
      await transfer(from.id, ALL, to, CLOSED)
      const each = (list: (string | null)[]) =>
        to.map((id) => list.filter((owner) => owner === id).length).sort()
      const got = await owners('deal', deals)
      expect(each(got)).toEqual([2, 2, 3])
      expect(await owners('task', done)).toEqual(got)
      expect(await owners('task', open)).toEqual(got)
      expect(each(await owners('task', separate))).toEqual([2, 2, 2])
    })

    it('открытые записи — тем же людям, что и без галочки; закрытые — поровну после них', async () => {
      const from = await newUser()
      const to = [await newUser(), await newUser(), await newUser()].map((u) => u.id)
      // Вперемежку: id случайные, и закрытые сделки стоят между открытыми.
      const open: string[] = []
      const won: string[] = []
      for (let i = 0; i < 7; i++) {
        won.push(await wonOf(from.id))
        if (i < 5) open.push(await dealOf(from.id))
      }
      const tasks = await many(4, () => taskOf(from.id))
      const contacts = await many(5, () => contactOf(from.id))
      const organizations = await many(5, () => organizationOf(from.id))
      // Без галочки она — «інша відкрита задача» и занимает место в круге, с галочкой идёт за сделкой.
      const ofWon = await taskOf(from.id, { deal_id: won[0] })
      const done = await doneOf(from.id, { deal_id: open[0] })
      const got = async () => ({
        deals: await owners('deal', open),
        tasks: await owners('task', tasks),
        contacts: await owners('contact', contacts),
        organizations: await owners('organization', organizations),
      })

      const without = await transfer(from.id, ALL, to)
      const expected = await got()
      await undo(without.id)
      expect(new Set(Object.values(await got()).flat())).toEqual(new Set([from.id]))
      await transfer(from.id, ALL, to, CLOSED)

      expect(await got()).toEqual(expected)
      const closed = await owners('deal', won)
      expect(to.map((id) => closed.filter((owner) => owner === id).length).sort()).toEqual([
        2, 2, 3,
      ])
      expect(await owners('task', [ofWon, done])).toEqual([closed[0], expected.deals[0]])
    })

    it('без ответственного: закрытые сделки — да, выполненные задачи — отказ', async () => {
      const from = await newUser()
      const { deals, done, open } = await closedOf(from.id)
      const refused = await start(admin, from.id, ['contacts'], [], CLOSED)
      expect([refused.status, await problemOf(refused)]).toMatchObject([
        400,
        { code: 'INVALID_MEMBER', details: { path: 'toUserIds' } },
      ])
      await transfer(from.id, [], [], ['deals'])
      expect(await owners('deal', deals)).toEqual([null, null])
      expect(await owners('task', [...done, open])).toEqual([from.id, from.id, from.id])
    })

    it('сделку открыли снова, пока передача шла, — она остаётся: просили только закрытые', async () => {
      const [from, to] = [await newUser(), await newUser()]
      const deals = (await many(4, () => wonOf(from.id))).sort()
      const { id } = await json<BulkJobSummary>(
        await start(admin, from.id, [], [to.id], ['deals']),
        202,
      )
      const stop = new AbortController()
      stop.abort()
      await expect(run(id, { signal: stop.signal })).rejects.toThrow('остановлен')
      const last = deals[3] as string
      await h.owner
        .updateTable('deal')
        .set({ status: 'open', won_at: null })
        .where('id', '=', last)
        .execute()
      await run(id)
      expect(await jobOf(id)).toMatchObject({ status: 'done', failed: 0 })
      expect(await owners('deal', deals)).toEqual([to.id, to.id, to.id, from.id])
    })

    it('списки по датам выигрыша и проигрыша те же, меняется только ответственный', async () => {
      const [from, to] = [await newUser(), await newUser()]
      const other = await newUser()
      for (const [i, owner] of [from, other, from].entries()) {
        await wonOf(owner.id, { won_at: `2019-02-0${i + 1}T10:00:00.000Z`, amount: 100 + i })
        await lostOf(owner.id, { lost_at: `2019-02-0${i + 1}T10:00:00.000Z` })
      }
      const list = async (field: 'wonAt' | 'lostAt') => {
        const query = new URLSearchParams({
          status: field === 'wonAt' ? 'won' : 'lost',
          filter: JSON.stringify({
            and: [
              { field, op: 'gte', value: '2019-02-01T00:00:00.000Z' },
              { field, op: 'lt', value: '2019-03-01T00:00:00.000Z' },
            ],
          }),
          sort: `${field}:desc`,
        })
        const { data } = await json<{ data: { ownerId: string; updatedAt: string }[] }>(
          await call(admin, 'GET', `/v1/deals?${query}`),
        )
        return {
          owners: data.map((deal) => deal.ownerId),
          rest: data.map(({ ownerId: _owner, updatedAt: _updated, ...deal }) => deal),
        }
      }
      const before = { won: await list('wonAt'), lost: await list('lostAt') }
      expect(before.won.owners).toEqual([from.id, other.id, from.id])
      expect(before.lost.owners).toEqual([from.id, other.id, from.id])

      await transfer(from.id, [], [to.id], ['deals'])

      for (const [name, was] of Object.entries(before)) {
        const now = await list(name === 'won' ? 'wonAt' : 'lostAt')
        expect(now.rest, name).toEqual(was.rest)
        expect(now.owners, name).toEqual([to.id, other.id, to.id])
      }
    })

    it('права — те же, что на открытые записи; неверный `closedKinds` — 400', async () => {
      const hr = await userWith('head', (permissions) => {
        Object.assign(permissions.actions, { users_roles: ['view', 'edit'], tasks: ['view'] })
        permissions.standalone = permissions.standalone.filter((p) => p !== 'transfer_deals')
      })
      const lead = await userWith('teamlead', (permissions) => {
        Object.assign(permissions.actions, { users_roles: ['view', 'edit'] })
      })
      const [from, to] = [await newUser(), await newUser()]
      const { deals, done } = await closedOf(from.id)
      for (const kind of CLOSED) {
        const res = await start(hr, from.id, ['contacts'], [to.id], [kind])
        expect([res.status, await problemOf(res)]).toEqual([
          403,
          { code: 'PERMISSION_DENIED', details: { kind } },
        ])
      }
      // Охват «команда»: чужой сотрудник и его закрытые сделки — вне её.
      expect((await start(lead, from.id, [], [lead.id], ['deals'])).status).toBe(403)
      const seen = await json<MemberListEntry[]>(
        await call(lead, 'GET', '/members?include=records'),
      )
      expect(seen.find((m) => m.userId === from.id)?.closedRecords).toEqual({ deals: 0, tasks: 0 })

      for (const closedKinds of [['contacts'], ['notes'], 'deals', null]) {
        const res = await call(admin, 'POST', `/v1/members/${from.id}/transfer`, {
          kinds: ['deals'],
          closedKinds,
          toUserIds: [to.id],
        })
        expect([res.status, await problemOf(res)]).toMatchObject([
          400,
          { code: 'INVALID_MEMBER', details: { path: 'closedKinds' } },
        ])
      }
      expect((await start(admin, from.id, [], [to.id], [])).status).toBe(400)
      expect(await owners('deal', deals)).toEqual([from.id, from.id])
      expect(await owners('task', done)).toEqual([from.id, from.id])
    })
  })

  // ---- Обрыв, повтор, две передачи -------------------------------------------------------------

  it('обрыв после первой порции и повтор: каждая запись передана один раз тому же получателю', async () => {
    const [from, one, two] = [await newUser(), await newUser(), await newUser()]
    const contacts = await many(5, () => contactOf(from.id))
    const deals = await many(4, () => dealOf(from.id))
    const { id } = await json<BulkJobSummary>(
      await start(admin, from.id, ['deals', 'contacts'], [one.id, two.id]),
      202,
    )
    expect((await memberOf(from.id)).transferJobId).toBe(id)
    // Кто, чьи записи, какие и кому — в журнале опасных действий.
    const journal = await h.owner
      .selectFrom('audit_log')
      .select(['actor_id', 'action', 'details'])
      .where('entity_id', '=', id)
      .executeTakeFirstOrThrow()
    expect(journal).toEqual({
      actor_id: admin.id,
      action: 'bulk.started',
      details: {
        action: MEMBER_TRANSFER_ACTION,
        selection: 'filter',
        fromUserId: from.id,
        toUserIds: [one.id, two.id],
        records: { deals: 4, contacts: 5 },
      },
    })
    const stop = new AbortController()
    stop.abort()
    await expect(run(id, { signal: stop.signal })).rejects.toThrow('остановлен')
    expect(await jobOf(id)).toMatchObject({ status: 'running', total: 9, processed: 3 })
    expect((await memberOf(from.id)).transferJobId).toBe(id)

    await run(id)
    await run(id)

    expect(await jobOf(id)).toMatchObject({ status: 'done', processed: 9, failed: 0 })
    expect((await memberOf(from.id)).transferJobId).toBeNull()
    expect(await recordsOf(from.id)).toEqual(NONE)
    expect(await historyOf([...contacts, ...deals])).toHaveLength(9)
    const after = [...(await owners('contact', contacts)), ...(await owners('deal', deals))]
    expect(after.filter((owner) => owner === one.id)).toHaveLength(5)
    expect(after.filter((owner) => owner === two.id)).toHaveLength(4)
  })

  it('две передачи сразу: каждая запись — у одного получателя и с одной строкой истории', async () => {
    const [from, one, two] = [await newUser(), await newUser(), await newUser()]
    const deals = await many(8, () => dealOf(from.id))
    const contacts = await many(8, () => contactOf(from.id))
    const tasks = await many(8, () => taskOf(from.id))
    const jobs = await Promise.all(
      [one, two].map(async (to) => {
        const kinds: TransferKind[] = ['deals', 'contacts', 'tasks']
        return (await json<BulkJobSummary>(await start(admin, from.id, kinds, [to.id]), 202)).id
      }),
    )
    await Promise.all(jobs.map((id) => run(id)))
    for (const id of jobs) expect(await jobOf(id)).toMatchObject({ status: 'done', failed: 0 })
    expect(await recordsOf(from.id)).toEqual(NONE)
    expect(await historyOf([...deals, ...contacts, ...tasks])).toHaveLength(24)
  })

  it('получателя отключили посреди передачи: его записи остаются у прежнего и видны в числе', async () => {
    const [from, one, two] = [await newUser(), await newUser(), await newUser()]
    await many(6, () => contactOf(from.id))
    const { id } = await json<BulkJobSummary>(
      await start(admin, from.id, ['contacts'], [one.id, two.id]),
      202,
    )
    await json(await disable(two.id))
    await run(id)
    const job = await jobOf(id)
    expect(job).toMatchObject({ status: 'done', processed: 6, failed: 3 })
    expect(new Set(job.errors.map((e) => e.code))).toEqual(new Set(['OWNER_NOT_MEMBER']))
    expect(await recordsOf(from.id)).toEqual({ ...NONE, contacts: 3 })
  })

  it('инициатора отключили посреди передачи: остальные записи не тронуты', async () => {
    const [from, to] = [await newUser(), await newUser()]
    const boss = await newUser('admin')
    await many(5, () => contactOf(from.id))
    const { id } = await json<BulkJobSummary>(
      await start(boss, from.id, ['contacts'], [to.id]),
      202,
    )
    const stop = new AbortController()
    stop.abort()
    await expect(run(id, { signal: stop.signal })).rejects.toThrow('остановлен')
    await json(await disable(boss.id))
    await run(id)
    expect(await recordsOf(from.id)).toEqual({ ...NONE, contacts: 2 })
  })

  // ---- Права ---------------------------------------------------------------------------------

  it('сделки без контакта (crm-deals/20) — в числе, передаются и возвращаются отменой', async () => {
    const [from, to] = [await newUser(), await newUser()]
    const trashed = await insert('contact', {
      first_name: 'У кошику',
      owner_id: from.id,
      deleted_at: new Date(),
    })
    const deals = [
      await dealOf(from.id, { primary_contact_id: null }),
      await dealOf(from.id, { primary_contact_id: null, trashed_contact_id: trashed }),
      await dealOf(from.id),
    ]
    await json(await disable(from.id))
    expect(await recordsOf(from.id)).toEqual({ ...NONE, deals: 3 })

    const job = await transfer(from.id, ALL, [to.id])
    expect(job.total).toBe(3)
    expect(await owners('deal', deals)).toEqual(deals.map(() => to.id))
    expect(await owners('contact', [trashed])).toEqual([from.id])
    expect(await recordsOf(from.id)).toEqual(NONE)

    expect((await undo(job.id)).counts.records).toEqual({ reverted: 3, skipped: 0 })
    expect(await owners('deal', deals)).toEqual(deals.map(() => from.id))
  })

  it('передача, отключение и удаление контакта с выбором «оставить сделки» сразу: контакт, потом сделка — без взаимной блокировки', async () => {
    const [from, to] = [await newUser(), await newUser()]
    const contact = await contactOf(from.id)
    const deal = await dealOf(from.id, { primary_contact_id: contact })
    const { id } = await json<BulkJobSummary>(
      await start(admin, from.id, ['deals', 'contacts'], [to.id]),
      202,
    )
    const waiting = (count: number) =>
      expect
        .poll(
          async () => {
            const { rows } = await sql<{ n: number }>`
              select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`.execute(h.owner)
            return rows[0]?.n
          },
          { timeout: 10_000, interval: 50 },
        )
        .toBe(count)
    let removing: Promise<Response> | undefined
    let running: Promise<unknown> | undefined
    // Контакт держит служебная транзакция: удаление и передача встают на нём, сделку не держит никто.
    await h.owner.transaction().execute(async (trx) => {
      await sql`select 1 from contact where id = ${contact} for update`.execute(trx)
      removing = call(admin, 'DELETE', `/v1/contacts/${contact}?deals=keep`)
      await waiting(1)
      running = run(id)
      await waiting(2)
      await sql`select 1 from deal where id = ${deal} for update nowait`.execute(h.owner)
      await json(await disable(from.id))
    })
    expect((await removing)?.status).toBe(204)
    await running
    expect(await jobOf(id)).toMatchObject({ status: 'done', failed: 0, errors: [] })
    const row = await h.owner
      .selectFrom('deal')
      .select(['owner_id', 'primary_contact_id', 'trashed_contact_id'])
      .where('id', '=', deal)
      .executeTakeFirst()
    expect(row).toEqual({
      owner_id: to.id,
      primary_contact_id: null,
      trashed_contact_id: contact,
    })
  })

  describe('права', () => {
    const refusal = async (res: Response) => [res.status, (await problemOf(res)).code]

    it('керівник без права на сотрудников не отключает и не передаёт', async () => {
      const [head, from, to] = [await newUser('head'), await newUser(), await newUser()]
      const deal = await dealOf(from.id)
      const off = await call(head, 'POST', `/members/${from.id}/disable`)
      expect(off.status).toBe(403)
      expect(await refusal(await start(head, from.id, ['deals'], [to.id]))).toEqual([
        403,
        'PERMISSION_DENIED',
      ])
      expect(await owners('deal', [deal])).toEqual([from.id])
      expect((await memberOf(from.id)).disabled).toBe(false)
    })

    it('право на сотрудников без права на вид записей — отказ по этому виду', async () => {
      const hr = await userWith('head', (permissions) => {
        Object.assign(permissions.actions, {
          users_roles: ['view', 'edit'],
          organizations: ['view'],
        })
        permissions.standalone = permissions.standalone.filter((p) => p !== 'transfer_deals')
      })
      const [from, to] = [await newUser(), await newUser()]
      await contactOf(from.id)
      for (const kind of ['deals', 'organizations'] as const) {
        const res = await start(hr, from.id, ['contacts', kind], [to.id])
        expect([res.status, await problemOf(res)]).toEqual([
          403,
          { code: 'PERMISSION_DENIED', details: { kind } },
        ])
      }
      await json(await start(hr, from.id, ['contacts'], [to.id]), 202)
    })

    it('число записей — только то, что смотрящий видит: вида без права нет, вне охвата — не в счёт', async () => {
      const seen = async (who: SignedInUser, userId: string) =>
        (await json<MemberListEntry[]>(await call(who, 'GET', '/members?include=records'))).find(
          (m) => m.userId === userId,
        )?.records
      const from = await newUser()
      for (const [, , make] of MAKERS) await make(from.id)

      const rolesOnly = await userWith('head', (permissions) => {
        for (const kind of ALL) permissions.actions[kind] = []
        permissions.actions.users_roles = ['view']
      })
      expect(await seen(rolesOnly, from.id)).toEqual({})

      const lead = await userWith('teamlead', (permissions) => {
        Object.assign(permissions.actions, {
          users_roles: ['view'],
          tasks: ['view'],
          organizations: [],
        })
        permissions.scopes.deals.read = 'team'
        permissions.scopes.tasks.read = 'team'
        permissions.scopes.contacts.read = 'own'
      })
      expect(await seen(lead, from.id)).toEqual({ deals: 0, tasks: 0, contacts: 0 })
      const team = await insert('team', { name: `Команда ${++counter}`, lead_user_id: null })
      await h.owner
        .insertInto('team_member')
        .values(
          [lead.id, from.id].map((userId) => ({
            project_id: project,
            team_id: team,
            user_id: userId,
          })),
        )
        .execute()
      expect(await seen(lead, from.id)).toEqual({ deals: 1, tasks: 1, contacts: 0 })
      expect(await recordsOf(from.id)).toEqual(allOnes())
    })

    it('охват «команда»: ни чужих сделок, ни получателя вне команды', async () => {
      const lead = await userWith('teamlead', (permissions) => {
        Object.assign(permissions.actions, { users_roles: ['view', 'edit'] })
      })
      const [from, to] = [await newUser(), await newUser()]
      const deal = await dealOf(from.id)
      expect(await refusal(await start(lead, from.id, ['deals'], [lead.id]))).toEqual([
        403,
        'PERMISSION_DENIED',
      ])
      expect(await refusal(await start(lead, lead.id, ['deals'], [to.id]))).toEqual([
        403,
        'PERMISSION_DENIED',
      ])
      expect(await owners('deal', [deal])).toEqual([from.id])
    })

    it('чужой проект не виден: ни участник, ни получатель, ни число', async () => {
      const other = (await h.createProject(admin, 'Інший проєкт')).id
      const both = await newUser()
      await h.addMember(other, both.id, 'manager')
      const stranger = await h.signIn()
      await h.addMember(other, stranger.id, 'manager')
      const foreign = await insert('contact', {
        project_id: other,
        first_name: 'Чужий',
        owner_id: both.id,
      })
      const own = await contactOf(both.id)
      expect(await recordsOf(both.id)).toEqual({ ...NONE, contacts: 1 })
      expect(await refusal(await start(admin, stranger.id, ['contacts'], []))).toEqual([
        404,
        'MEMBER_NOT_FOUND',
      ])
      expect(await refusal(await start(admin, both.id, ['contacts'], [stranger.id]))).toEqual([
        422,
        'OWNER_NOT_MEMBER',
      ])
      await transfer(both.id, ['contacts'], [])
      expect(await owners('contact', [own, foreign])).toEqual([null, both.id])
    })

    it('отключённому не передать; неверное тело — 400', async () => {
      const [from, gone] = [await newUser(), await newUser()]
      await json(await disable(gone.id))
      expect(await refusal(await start(admin, from.id, ['contacts'], [gone.id]))).toEqual([
        422,
        'OWNER_NOT_MEMBER',
      ])
      for (const body of [
        {},
        { kinds: [], toUserIds: [] },
        { kinds: ['notes'], toUserIds: [] },
        { kinds: ['deals'] },
        { kinds: ['deals'], toUserIds: [from.id] },
        { kinds: ['deals'], toUserIds: [5] },
      ]) {
        const res = await call(admin, 'POST', `/v1/members/${from.id}/transfer`, body)
        expect(res.status, JSON.stringify(body)).toBe(400)
      }
    })

    it('ход чужой передачи виден администратору, но не другому сотруднику', async () => {
      const hr = await userWith('head', (permissions) => {
        Object.assign(permissions.actions, { users_roles: ['view', 'edit'] })
      })
      const from = await newUser()
      await contactOf(from.id)
      const { id } = await json<BulkJobSummary>(await start(admin, from.id, ['contacts'], []), 202)
      const seen = await json<MemberListEntry[]>(await call(hr, 'GET', '/members?include=records'))
      expect(seen.find((m) => m.userId === from.id)?.transferJobId).toBeNull()
      expect((await memberOf(from.id)).transferJobId).toBe(id)
      await run(id)
    })
  })

  // ---- Списки ответственных ------------------------------------------------------------------

  it('списки ответственных: отключённый с записями — только с withDisabled и с пометкой', async () => {
    const [holder, empty] = [await newUser(), await newUser()]
    await contactOf(holder.id)
    for (const user of [holder, empty]) await json(await disable(user.id))
    for (const path of ['/v1/deals/owners?', '/v1/tasks/owners?for=filter&']) {
      const plain = await json<{ id: string }[]>(await call(admin, 'GET', path.slice(0, -1)))
      expect(plain.map((o) => o.id)).not.toContain(holder.id)
      const full = await json<{ id: string; disabled?: true }[]>(
        await call(admin, 'GET', `${path}withDisabled=true`),
      )
      expect(full.find((o) => o.id === holder.id)).toMatchObject({ disabled: true })
      expect(full.find((o) => o.id === admin.id)).not.toHaveProperty('disabled')
      expect(full.map((o) => o.id)).not.toContain(empty.id)
    }
    // Кому назначить — только действующие, даже с withDisabled.
    for (const path of ['/v1/deals/owners', '/v1/tasks/owners']) {
      const write = await json<{ id: string }[]>(
        await call(admin, 'GET', `${path}?for=write&withDisabled=true`),
      )
      expect(write.map((o) => o.id)).not.toContain(holder.id)
    }
  })

  // ---- Ключ API ------------------------------------------------------------------------------

  describe('ключ API называет отключённого ответственным', () => {
    let key: KeyClient
    let gone: SignedInUser

    beforeAll(async () => {
      const permissions = ROLE_TEMPLATES.find((t) => t.key === 'head')?.permissions
      const role = await createRole(h, project, permissions as RolePermissions)
      key = await createApiKey(h, admin, project, role)
      gone = await newUser()
      await json(await disable(gone.id))
    })

    const create = (path: string, body: unknown) => key.call(app, 'POST', path, { body })

    it('сделка с новым контактом создаётся без ответственного, в ответе — предупреждение', async () => {
      const deal = await json<{ id: string; ownerId: string | null; warnings?: string[] }>(
        await create('/v1/deals', {
          title: 'Заявка з сайту',
          pipelineId: pipeline,
          contact: { firstName: 'Олена', phones: ['+380670000128'], ownerId: gone.id },
          ownerId: gone.id,
        }),
        201,
      )
      expect(deal).toMatchObject({ ownerId: null, warnings: ['OWNER_DISABLED'] })
      expect(await owners('deal', [deal.id])).toEqual([null])
      // Предупреждение — только в ответе на создание.
      const read = await json<object>(await key.call(app, 'GET', `/v1/deals/${deal.id}`))
      expect(read).not.toHaveProperty('warnings')
    })

    it('сделка без контакта (crm-deals/20) — так же', async () => {
      const body = { title: 'Без контакту', pipelineId: pipeline, ownerId: gone.id }
      expect(await json(await create('/v1/deals', body), 201)).toMatchObject({
        ownerId: null,
        primaryContactId: null,
        warnings: ['OWNER_DISABLED'],
      })
    })

    it('контакт и организация — так же', async () => {
      const contact = await create('/v1/contacts', { firstName: 'Ірина', ownerId: gone.id })
      expect(await json(contact, 201)).toMatchObject({
        ownerId: null,
        warnings: ['OWNER_DISABLED'],
      })
      const organization = await create('/v1/organizations', { name: 'Компанія', ownerId: gone.id })
      expect(await json(organization, 201)).toMatchObject({
        ownerId: null,
        warnings: ['OWNER_DISABLED'],
      })
    })

    it('не участник — по-прежнему 422; человеку с сессией отключённого не назначить', async () => {
      const stranger = await h.signIn()
      const body = (ownerId: string) => ({
        title: 'Заявка',
        pipelineId: pipeline,
        contact: { firstName: 'Олег' },
        ownerId,
      })
      for (const res of [
        await create('/v1/deals', body(stranger.id)),
        await call(admin, 'POST', '/v1/deals', body(gone.id)),
      ]) {
        expect([res.status, (await problemOf(res)).code]).toEqual([422, 'OWNER_NOT_MEMBER'])
      }
    })
  })

  it('выгрузка, начатая до отключения, обрывается на следующей порции', async () => {
    const user = await newUser('admin')
    await many(3, () => contactOf(user.id))
    const res = await call(user, 'GET', '/v1/contacts/export.csv?columns=name&lang=uk')
    expect(res.status).toBe(200)
    // Файл ещё не читали: порции запрашиваются по мере чтения.
    await json(await disable(user.id))
    await expect(res.text()).rejects.toThrow()
  })
})
