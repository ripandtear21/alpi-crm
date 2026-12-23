import type { Database } from '@alpi/db'
import { fullPermissions, ROLE_TEMPLATES, type RolePermissions } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { deadlockOnEvents } from '../testing/deadlock.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { MAX_BULK_TASKS } from './bulk.ts'

// Массовые «виконано» и «передати» экрана «Задачі» (тикет crm-tasks/09) на настоящем
// PostgreSQL: `POST /v1/tasks/bulk` меняет все выбранные задачи одной транзакцией, пишет историю
// и событие по каждой; хотя бы одна задача вне охвата записи — 403 со списком id, и не меняется
// ни одна; больше 500 — 400. Новому ответственному — одно уведомление «вам передали N задач».
// Имена и темы — выдуманные.

const MANAGER = ROLE_TEMPLATES.find((t) => t.key === 'manager')?.permissions as RolePermissions

interface BulkResult {
  changed: string[]
}

describe('POST /v1/tasks/bulk', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Менеджер: охват задач «свои» (шаблон manager). */
  let mate: SignedInUser
  /** Второй менеджер — новый ответственный при передаче. */
  let other: SignedInUser
  /** Видит все задачи, меняет только свои. */
  let watcher: SignedInUser
  let projectA: string
  let projectB: string
  let typeA: string
  let key: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  const bulk = (user: SignedInUser, body: unknown, project = projectA) =>
    user.api('POST', '/v1/tasks/bulk', { project, body })

  let counter = 0
  async function insertTask(
    ownerId: string,
    fields: { project?: string; type?: string; done?: boolean; deleted?: boolean } = {},
  ): Promise<string> {
    counter += 1
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: fields.project ?? projectA,
        type_id: fields.type ?? typeA,
        subject: `Масова задача ${counter}`,
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: ownerId,
        created_by: ownerId,
        ...(fields.done ? { done_at: new Date('2026-12-01T10:00:00Z'), done_by: ownerId } : {}),
        ...(fields.deleted ? { deleted_at: new Date('2026-12-01T10:00:00Z') } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function taskRows(ids: string[]) {
    return h.owner
      .selectFrom('task')
      .select(['id', 'owner_id', 'done_at', 'done_by'])
      .where('id', 'in', ids)
      .orderBy('id')
      .execute()
  }

  async function historyOf(taskId: string) {
    return h.owner
      .selectFrom('change_log')
      .select(['field', 'actor_id'])
      .where('entity_type', '=', 'task')
      .where('entity_id', '=', taskId)
      .orderBy('id')
      .execute()
  }

  async function eventsOf(taskId: string) {
    return (
      await h.owner
        .selectFrom('webhook_event')
        .select(['type'])
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', taskId)
        .execute()
    ).map((e) => e.type)
  }

  async function notificationsOf(userId: string) {
    return h.owner
      .selectFrom('notification')
      .select(['kind', 'task_id', 'count', 'actor_user_id'])
      .where('project_id', '=', projectA)
      .where('user_id', '=', userId)
      .orderBy('created_at')
      .execute()
  }

  async function typeOf(projectId: string, name: string) {
    const { id } = await h.owner
      .insertInto('task_type')
      .values({ project_id: projectId, name, icon: 'call', sort: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_bulk')
    admin = await h.signIn('owner')
    mate = await h.signIn()
    other = await h.signIn()
    watcher = await h.signIn()
    projectA = (await h.createProject(admin, 'Масові дії')).id
    projectB = (await h.createProject(admin, 'Інший проєкт')).id
    await h.addMember(projectA, mate.id, 'manager')
    await h.addMember(projectA, other.id, 'manager')
    await h.addMember(projectA, watcher.id, 'manager')
    const watcherRole = await createRole(h, projectA, {
      ...MANAGER,
      scopes: { ...MANAGER.scopes, tasks: { read: 'all', write: 'own' } },
    })
    await h.owner
      .updateTable('project_member')
      .set({ role_id: watcherRole })
      .where('project_id', '=', projectA)
      .where('user_id', '=', watcher.id)
      .execute()
    typeA = await typeOf(projectA, 'Дзвінок (масово)')
    key = await createApiKey(
      h,
      admin,
      projectA,
      await createRole(h, projectA, fullPermissions()),
      'Автоматизація масових дій',
    )
  })

  beforeEach(async () => {
    await h.owner.deleteFrom('notification').where('project_id', '=', projectA).execute()
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('«виконано» отмечает все выбранные, по каждой — история и событие task.completed', async () => {
    const ids = [await insertTask(admin.id), await insertTask(mate.id), await insertTask(other.id)]
    const result = await json<BulkResult>(await bulk(admin, { ids, action: 'complete' }))
    expect([...result.changed].sort()).toEqual([...ids].sort())
    for (const row of await taskRows(ids)) {
      expect(row.done_at).not.toBeNull()
      expect(row.done_by).toBe(admin.id)
    }
    for (const id of ids) {
      expect(await historyOf(id)).toEqual([{ field: 'doneAt', actor_id: admin.id }])
      expect(await eventsOf(id)).toEqual(['task.completed'])
    }
  })

  it('уже выполненная задача не меняется: без истории и без события', async () => {
    const done = await insertTask(admin.id, { done: true })
    const open = await insertTask(admin.id)
    const result = await json<BulkResult>(
      await bulk(admin, { ids: [done, open], action: 'complete' }),
    )
    expect(result.changed).toEqual([open])
    expect(await historyOf(done)).toEqual([])
    expect(await eventsOf(done)).toEqual([])
    const [row] = await taskRows([done])
    expect(row?.done_at).toEqual(new Date('2026-12-01T10:00:00Z'))
  })

  it('«передати» меняет ответственного у всех, по каждой — история ownerId и task.updated', async () => {
    const ids = [await insertTask(admin.id), await insertTask(mate.id)]
    const result = await json<BulkResult>(
      await bulk(admin, { ids, action: 'assign', ownerId: other.id }),
    )
    expect([...result.changed].sort()).toEqual([...ids].sort())
    for (const row of await taskRows(ids)) expect(row.owner_id).toBe(other.id)
    for (const id of ids) {
      expect(await historyOf(id)).toEqual([{ field: 'ownerId', actor_id: admin.id }])
      expect(await eventsOf(id)).toEqual(['task.updated'])
    }
  })

  it('«передати» трёх задач — у нового ответственного одно уведомление «вам передали 3 задачі»', async () => {
    const ids = [await insertTask(admin.id), await insertTask(admin.id), await insertTask(mate.id)]
    await json<BulkResult>(await bulk(admin, { ids, action: 'assign', ownerId: other.id }))
    expect(await notificationsOf(other.id)).toEqual([
      { kind: 'task_assigned', task_id: null, count: 3, actor_user_id: admin.id },
    ])
    // Прежним ответственным и автору — ничего.
    expect(await notificationsOf(admin.id)).toEqual([])
    expect(await notificationsOf(mate.id)).toEqual([])
  })

  it('часть задач уже у нового ответственного — в уведомлении число реально переданных', async () => {
    const mine = await insertTask(other.id)
    const ids = [await insertTask(admin.id), mine, await insertTask(mate.id)]
    const result = await json<BulkResult>(
      await bulk(admin, { ids, action: 'assign', ownerId: other.id }),
    )
    expect([...result.changed].sort()).toEqual(ids.filter((id) => id !== mine).sort())
    expect(await historyOf(mine)).toEqual([])
    expect(await eventsOf(mine)).toEqual([])
    expect(await notificationsOf(other.id)).toEqual([
      { kind: 'task_assigned', task_id: null, count: 2, actor_user_id: admin.id },
    ])
  })

  it('повторяющиеся id — одна задача: одна запись истории и одно событие', async () => {
    const one = await insertTask(admin.id)
    const two = await insertTask(admin.id)
    const result = await json<BulkResult>(
      await bulk(admin, { ids: [one, two, one, one.toUpperCase()], action: 'complete' }),
    )
    expect([...result.changed].sort()).toEqual([one, two].sort())
    expect(await historyOf(one)).toEqual([{ field: 'doneAt', actor_id: admin.id }])
    expect(await eventsOf(one)).toEqual(['task.completed'])
  })

  it('новый ответственный не участник проекта — 422 OWNER_NOT_MEMBER, как одиночная передача', async () => {
    const stranger = await h.signIn()
    const own = await insertTask(admin.id)
    const res = await bulk(admin, { ids: [own], action: 'assign', ownerId: stranger.id })
    expect(res.status).toBe(422)
    expect(await problemOf(res)).toEqual({ code: 'OWNER_NOT_MEMBER' })
    const [row] = await taskRows([own])
    expect(row?.owner_id).toBe(admin.id)
    expect(await historyOf(own)).toEqual([])
  })

  it('задача вне охвата записи — 403 со списком id, ни одна задача не изменена', async () => {
    // Менеджер «свои»: своя задача и задача администратора (вне охвата чтения и записи).
    const own = await insertTask(mate.id)
    const foreign = await insertTask(admin.id)
    const res = await bulk(mate, { ids: [own, foreign], action: 'complete' })
    expect(res.status).toBe(403)
    expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED', details: { ids: [foreign] } })
    for (const row of await taskRows([own, foreign])) expect(row.done_at).toBeNull()
    expect(await historyOf(own)).toEqual([])
    expect(await eventsOf(own)).toEqual([])

    const assign = await bulk(mate, { ids: [own, foreign], action: 'assign', ownerId: mate.id })
    expect(assign.status).toBe(403)
    expect(await problemOf(assign)).toEqual({
      code: 'PERMISSION_DENIED',
      details: { ids: [foreign] },
    })
    const [first, second] = await taskRows([own, foreign].sort())
    expect([first?.owner_id, second?.owner_id].sort()).toEqual([admin.id, mate.id].sort())
  })

  it('видна, но не своя (охват чтения «все», записи «свои») — тоже 403, ничего не изменено', async () => {
    const own = await insertTask(watcher.id)
    const seen = await insertTask(other.id)
    const res = await bulk(watcher, { ids: [own, seen], action: 'complete' })
    expect(res.status).toBe(403)
    expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED', details: { ids: [seen] } })
    for (const row of await taskRows([own, seen])) expect(row.done_at).toBeNull()
  })

  it('несуществующая, в корзине и из другого проекта — в том же списке 403, без различий', async () => {
    const own = await insertTask(admin.id)
    const trashed = await insertTask(admin.id, { deleted: true })
    const alien = await insertTask(admin.id, {
      project: projectB,
      type: await typeOf(projectB, 'Чужий тип'),
    })
    const missing = '00000000-0000-4000-8000-000000000009'
    const res = await bulk(admin, { ids: [own, trashed, alien, missing], action: 'complete' })
    expect(res.status).toBe(403)
    const body = (await problemOf(res)) as { details: { ids: string[] } }
    expect([...body.details.ids].sort()).toEqual([trashed, alien, missing].sort())
    const [row] = await taskRows([own])
    expect(row?.done_at).toBeNull()
  })

  it('менеджер «свои» передаёт свои задачи коллеге — уведомление ему, задачи менеджеру больше не видны', async () => {
    // Тикет crm-tasks/14: ответственный — любой действующий участник проекта, охват записи
    // решает только, какие задачи можно выбрать.
    const ids = [await insertTask(mate.id), await insertTask(mate.id)]
    const res = await json<BulkResult>(
      await bulk(mate, { ids, action: 'assign', ownerId: other.id }),
    )
    expect([...res.changed].sort()).toEqual([...ids].sort())
    for (const row of await taskRows(ids)) expect(row.owner_id).toBe(other.id)
    expect(await notificationsOf(other.id)).toEqual([
      { kind: 'task_assigned', task_id: null, count: 2, actor_user_id: mate.id },
    ])
    for (const id of ids) {
      const card = await mate.api('GET', `/v1/tasks/${id}`, { project: projectA })
      expect(card.status).toBe(404)
    }
    const back = await bulk(mate, { ids, action: 'assign', ownerId: mate.id })
    expect(back.status).toBe(403)
    expect(await problemOf(back)).toEqual({ code: 'PERMISSION_DENIED', details: { ids } })
  })

  it('отключённого участника не назначить и массово — 422 OWNER_NOT_MEMBER, задачи не изменены', async () => {
    const gone = await h.signIn()
    await h.addMember(projectA, gone.id, 'manager')
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', projectA)
      .where('user_id', '=', gone.id)
      .execute()
    const own = await insertTask(mate.id)
    const res = await bulk(mate, { ids: [own], action: 'assign', ownerId: gone.id })
    expect(res.status).toBe(422)
    expect(await problemOf(res)).toEqual({ code: 'OWNER_NOT_MEMBER' })
    const [row] = await taskRows([own])
    expect(row?.owner_id).toBe(mate.id)
    expect(await historyOf(own)).toEqual([])
  })

  it('больше 500 задач — 400 по ids; пусто, без ownerId у «передати», чужое действие — 400', async () => {
    const many = Array.from(
      { length: MAX_BULK_TASKS + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    )
    expect(MAX_BULK_TASKS).toBe(500)
    const tooMany = await bulk(admin, { ids: many, action: 'complete' })
    expect(tooMany.status).toBe(400)
    expect(await problemOf(tooMany)).toEqual(pathError('INVALID_TASK', 'ids'))

    const empty = await bulk(admin, { ids: [], action: 'complete' })
    expect(empty.status).toBe(400)
    expect(await problemOf(empty)).toEqual(pathError('INVALID_TASK', 'ids'))

    const own = await insertTask(admin.id)
    const noOwner = await bulk(admin, { ids: [own], action: 'assign' })
    expect(noOwner.status).toBe(400)
    expect(await problemOf(noOwner)).toEqual(pathError('INVALID_TASK', 'ownerId'))

    const wrong = await bulk(admin, { ids: [own], action: 'delete' })
    expect(wrong.status).toBe(400)
    const [row] = await taskRows([own])
    expect(row?.done_at).toBeNull()
  })

  it.each([
    ['complete', 'doneAt', 'task.completed'],
    ['assign', 'ownerId', 'task.updated'],
  ] as const)(
    'взаимная блокировка на «%s»: вторая попытка, все задачи изменены один раз (тикет crm-build/25)',
    async (action, field, event) => {
      const ids = [await insertTask(admin.id), await insertTask(admin.id)].sort()
      let changing: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Взаимную блокировку замечает запрос, а не эта транзакция.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        const lock = (id = '') =>
          trx.selectFrom('task').select('id').where('id', '=', id).forUpdate().execute()
        await lock(ids[1])
        changing = bulk(admin, {
          ids,
          action,
          ...(action === 'assign' ? { ownerId: other.id } : {}),
        })
        await vi.waitFor(
          async () => {
            const { rows } = await sql<{ waiting: number }>`
              select count(*)::int as waiting from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
            `.execute(h.owner)
            expect(rows[0]?.waiting).toBe(1)
          },
          { timeout: 10_000, interval: 10 },
        )
        await lock(ids[0])
      })
      const result = await json<BulkResult>((await changing) as Response)
      expect([...result.changed].sort()).toEqual(ids)
      for (const id of ids) {
        expect(await historyOf(id)).toEqual([{ field, actor_id: admin.id }])
        expect(await eventsOf(id)).toEqual([event])
      }
    },
  )

  // Двое ждут запрос по очереди, каждый держит свою задачу: сцепляется и первая попытка, и повтор.
  it.each([
    ['complete', 'doneAt', 'task.completed'],
    ['assign', 'ownerId', 'task.updated'],
  ] as const)(
    'повтор «%s» сцепился с другой транзакцией: третья попытка, всё записано один раз (тикет crm-build/27)',
    async (action, field, event) => {
      const ids = [
        await insertTask(admin.id),
        await insertTask(admin.id),
        await insertTask(admin.id),
      ].sort()
      const before = await notificationsOf(other.id)
      const holders = [
        await h.owner.startTransaction().execute(),
        await h.owner.startTransaction().execute(),
      ]
      try {
        const lock = (trx: Kysely<Database>, id = '') =>
          trx.selectFrom('task').select('id').where('id', '=', id).forUpdate().execute()
        for (const [i, trx] of holders.entries()) {
          // Взаимную блокировку замечает запрос, а не эта транзакция.
          await sql`set local deadlock_timeout = '30s'`.execute(trx)
          await lock(trx, ids[i + 1])
        }
        // Две блокировки база замечает за две секунды — почти весь рабочий предел повторов: на
        // медленном компьютере третьей попытки не было бы.
        const app = createApp({ auth: h.auth, db: h.appDb, busyRetryForMs: 60_000 })
        const changing = admin.call(app, 'POST', '/v1/tasks/bulk', {
          project: projectA,
          body: { ids, action, ...(action === 'assign' ? { ownerId: other.id } : {}) },
        })
        for (const trx of holders) {
          const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)
          // Запрос держит первую задачу и ждёт задачу именно этой транзакции.
          await vi.waitFor(
            async () => {
              const waiting = await sql`
                select pid from pg_stat_activity where ${rows[0]?.pid} = any(pg_blocking_pids(pid))
              `.execute(h.owner)
              expect(waiting.rows).toHaveLength(1)
            },
            { timeout: 10_000, interval: 10 },
          )
          await lock(trx, ids[0])
          await trx.commit().execute()
        }
        const result = await json<BulkResult>(await changing)
        expect([...result.changed].sort()).toEqual(ids)
      } finally {
        for (const trx of holders) if (!trx.isCommitted) await trx.rollback().execute()
      }
      for (const id of ids) {
        expect(await historyOf(id)).toEqual([{ field, actor_id: admin.id }])
        expect(await eventsOf(id)).toEqual([event])
      }
      expect((await notificationsOf(other.id)).slice(before.length)).toEqual(
        action === 'assign'
          ? [{ kind: 'task_assigned', task_id: null, count: 3, actor_user_id: admin.id }]
          : [],
      )
    },
  )

  it.each(['complete', 'assign'] as const)(
    '«%s» сцепляется на каждой попытке: 503 RECORDS_BUSY, не записано ничего (тикет crm-build/27)',
    async (action) => {
      const ids = [await insertTask(admin.id), await insertTask(admin.id)]
      const before = await notificationsOf(other.id)
      // Событие пишется после задач и истории: отказ на нём застаёт их уже записанными.
      const res = await deadlockOnEvents(h.owner, () =>
        bulk(admin, { ids, action, ...(action === 'assign' ? { ownerId: other.id } : {}) }),
      )
      expect(res.status).toBe(503)
      expect(await problemOf(res)).toEqual({ code: 'RECORDS_BUSY' })
      for (const row of await taskRows(ids)) {
        expect(row).toMatchObject({ owner_id: admin.id, done_at: null, done_by: null })
      }
      for (const id of ids) {
        expect(await historyOf(id)).toEqual([])
        expect(await eventsOf(id)).toEqual([])
      }
      expect(await notificationsOf(other.id)).toEqual(before)
    },
  )

  it('ключ API — 403 API_KEY_NOT_ALLOWED: массовые действия только сессией', async () => {
    const own = await insertTask(admin.id)
    const res = await key.api('POST', '/v1/tasks/bulk', {
      body: { ids: [own], action: 'complete' },
    })
    expect(res.status).toBe(403)
    expect(await problemOf(res)).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
  })
})
