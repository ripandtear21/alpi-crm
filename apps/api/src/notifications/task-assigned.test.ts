import { fullPermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskView } from '../tasks/tasks.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { notifyTaskAssignment } from './notifications.ts'
import type { NotificationsPage } from './routes.ts'

// «Вам призначили задачу» (тикет crm-tasks/11) на настоящем PostgreSQL: создание задачи на
// другого и передача (смена ответственного) сессией и ключом API пишут одно уведомление новому
// ответственному той же транзакцией; себе — нет; изменение без смены ответственного и отказ
// запроса — нет. Массовая передача (тикет 09) — одно уведомление «вам передали N задач».
// Имена и темы — выдуманные.

describe('уведомление «вам призначили задачу»', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let mate: SignedInUser
  let projectA: string
  let typeA: string
  let key: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  /** Уведомления получателя в базе — служебной ролью, по порядку записи. */
  async function notificationsOf(userId: string) {
    return h.owner
      .selectFrom('notification')
      .select(['kind', 'task_id', 'count', 'actor_user_id', 'actor_api_key_id', 'read_at'])
      .where('project_id', '=', projectA)
      .where('user_id', '=', userId)
      .orderBy('created_at')
      .orderBy('id')
      .execute()
  }

  async function clear() {
    await h.owner.deleteFrom('notification').where('project_id', '=', projectA).execute()
  }

  const create = async (client: SignedInUser | KeyClient, body: Record<string, unknown>) =>
    json<TaskView>(
      await client.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', startTime: '10:00', ...body },
      }),
      201,
    )

  const patch = async (
    client: SignedInUser | KeyClient,
    id: string,
    body: Record<string, unknown>,
    status = 200,
  ) =>
    json<TaskView>(
      await client.api('PATCH', `/v1/tasks/${id}`, { project: projectA, body }),
      status,
    )

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_assigned')
    admin = await h.signIn('owner')
    mate = await h.signIn()
    projectA = (await h.createProject(admin, 'Призначення')).id
    await h.addMember(projectA, mate.id, 'manager')
    typeA = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: projectA, name: 'Дзвінок (призначення)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    key = await createApiKey(
      h,
      admin,
      projectA,
      await createRole(h, projectA, fullPermissions()),
      'Автоматизація призначень',
    )
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('создание задачи на другого — одно уведомление ему; на себя — нет', async () => {
    await clear()
    const own = await create(mate, { subject: 'Своя' })
    expect(own.ownerId).toBe(mate.id)
    const self = await create(admin, { subject: 'На себе', ownerId: admin.id })
    expect(await notificationsOf(mate.id)).toEqual([])
    expect(await notificationsOf(admin.id)).toEqual([])

    const given = await create(admin, { subject: 'Для колеги', ownerId: mate.id })
    expect(await notificationsOf(mate.id)).toEqual([
      {
        kind: 'task_assigned',
        task_id: given.id,
        count: 1,
        actor_user_id: admin.id,
        actor_api_key_id: null,
        read_at: null,
      },
    ])
    expect(await notificationsOf(admin.id)).toEqual([])
    expect(self.id).not.toBe(given.id)
  })

  it('передача задачи другому — уведомление; изменение без смены ответственного и передача себе — нет', async () => {
    await clear()
    const created = await create(admin, { subject: 'Передам', ownerId: admin.id })
    await patch(admin, created.id, { subject: 'Передам завтра', startTime: '11:00' })
    expect(await notificationsOf(mate.id)).toEqual([])

    await patch(admin, created.id, { ownerId: mate.id })
    expect(await notificationsOf(mate.id)).toEqual([
      expect.objectContaining({
        kind: 'task_assigned',
        task_id: created.id,
        actor_user_id: admin.id,
      }),
    ])
    // Повтор того же ответственного — не передача.
    await patch(admin, created.id, { ownerId: mate.id, note: 'Без змін власника' })
    expect(await notificationsOf(mate.id)).toHaveLength(1)
    // Администратор забирает задачу себе — себе уведомления нет.
    await patch(admin, created.id, { ownerId: admin.id })
    expect(await notificationsOf(admin.id)).toEqual([])
  })

  it('отказ запроса — без уведомления (ответ 4xx фиксирует транзакцию запроса)', async () => {
    await clear()
    const res = await admin.api('POST', '/v1/tasks', {
      project: projectA,
      body: {
        typeId: typeA,
        startDate: '2026-12-10',
        ownerId: mate.id,
        dealId: crypto.randomUUID(),
      },
    })
    expect(res.status).toBe(403)
    expect(await notificationsOf(mate.id)).toEqual([])
  })

  it('ключ API: создание и передача — уведомление с автором-ключом; получатель видит имя ключа', async () => {
    await clear()
    const created = await create(key, { subject: 'Від автоматизації', ownerId: mate.id })
    expect(await notificationsOf(mate.id)).toEqual([
      {
        kind: 'task_assigned',
        task_id: created.id,
        count: 1,
        actor_user_id: null,
        actor_api_key_id: key.id,
        read_at: null,
      },
    ])
    await patch(key, created.id, { ownerId: admin.id })
    expect(await notificationsOf(admin.id)).toEqual([
      expect.objectContaining({ task_id: created.id, actor_api_key_id: key.id }),
    ])

    const page = await json<NotificationsPage>(
      await mate.api('GET', '/v1/notifications', { project: projectA }),
    )
    expect(page.data[0]?.actor).toEqual({
      type: 'api_key',
      id: key.id,
      name: 'Автоматизація призначень',
    })
  })

  it('notifyTaskAssignment: несколько задач — одно уведомление «вам передали N задач»; себе и пусто — ничего', async () => {
    await clear()
    const a = await create(admin, { subject: 'Масова 1', ownerId: mate.id })
    const b = await create(admin, { subject: 'Масова 2', ownerId: mate.id })
    await clear()
    const write = (assignment: Parameters<typeof notifyTaskAssignment>[1]) =>
      h.owner.transaction().execute((trx) => notifyTaskAssignment(trx, assignment))
    const base = { projectId: projectA, actorId: admin.id, actorApiKeyId: null }
    await write({ ...base, recipientId: mate.id, taskIds: [a.id, b.id] })
    await write({ ...base, recipientId: mate.id, taskIds: [] })
    await write({ ...base, recipientId: admin.id, taskIds: [a.id] })
    expect(await notificationsOf(mate.id)).toEqual([
      {
        kind: 'task_assigned',
        task_id: null,
        count: 2,
        actor_user_id: admin.id,
        actor_api_key_id: null,
        read_at: null,
      },
    ])
    expect(await notificationsOf(admin.id)).toEqual([])
  })
})
