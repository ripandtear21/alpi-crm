import { fullPermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type {
  MarkReadResult,
  NotificationSettings,
  NotificationsPage,
  NotificationView,
  UnreadCount,
} from './routes.ts'

// Колокольчик по сессии (тикет crm-tasks/11) на настоящем PostgreSQL, API ходит ролью
// приложения: список своих уведомлений с курсором, число непрочитанных, «прочитано», минуты
// напоминания. Главное — чужие уведомления: другой участник того же проекта их не видит и не
// отмечает, уведомления проекта A не видны в B. Ключ API — 403. Имена и темы — выдуманные.
//
// Проект А: администратор и менеджер (охват задач «свои»). Проект Б: оба. Уведомления пишет
// служебная роль напрямую — запись «призначили» и напоминаний проверяют свои тесты.

describe('колокольчик по сессии', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let mate: SignedInUser
  let projectA: string
  let projectB: string
  let typeA: string
  /** Задача менеджера в A. */
  let mateTask: string
  /** Задача администратора в A: менеджеру («свои») не видна. */
  let adminTask: string
  /** Задача менеджера в A, лежащая в корзине. */
  let trashedTask: string
  /** Уведомления менеджера в A — по порядку вставки (старые первыми). */
  const mateInA: string[] = []
  let adminInA: string
  let mateInB: string
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  async function task(projectId: string, ownerId: string, deleted = false): Promise<string> {
    const typeId =
      projectId === projectA
        ? typeA
        : (
            await h.owner
              .insertInto('task_type')
              .values({ project_id: projectId, name: `Тип ${++counter}`, icon: 'call', sort: 1 })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: projectId,
        type_id: typeId,
        subject: `Задача ${++counter}`,
        start_date: '2026-12-10',
        start_time: '10:00',
        end_date: '2026-12-10',
        owner_id: ownerId,
        created_by: ownerId,
        deleted_at: deleted ? new Date() : null,
        deleted_by: deleted ? ownerId : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Уведомление служебной ролью; время создания — по порядку вызовов (минута на каждое). */
  async function notify(
    projectId: string,
    userId: string,
    values: { kind: 'task_reminder' | 'task_assigned'; taskId: string | null; count?: number },
    actorId: string | null = null,
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('notification')
      .values({
        project_id: projectId,
        user_id: userId,
        kind: values.kind,
        task_id: values.taskId,
        count: values.count ?? 1,
        actor_user_id: values.kind === 'task_assigned' ? actorId : null,
        task_start_at: values.kind === 'task_reminder' ? new Date('2026-12-10T08:00:00Z') : null,
        created_at: new Date(Date.UTC(2026, 11, 1, 9, ++counter)),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const list = async (user: SignedInUser, query = '', project = projectA) =>
    json<NotificationsPage>(await user.api('GET', `/v1/notifications${query}`, { project }))

  const unread = async (user: SignedInUser, project = projectA) =>
    (await json<UnreadCount>(await user.api('GET', '/v1/notifications/unread-count', { project })))
      .count

  const markRead = async (user: SignedInUser, body: unknown, project = projectA) =>
    json<MarkReadResult>(await user.api('POST', '/v1/notifications/read', { project, body }))

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_notifications')
    admin = await h.signIn('owner')
    mate = await h.signIn()
    projectA = (await h.createProject(admin, 'Дзвіночок А')).id
    projectB = (await h.createProject(admin, 'Дзвіночок Б')).id
    await h.addMember(projectA, mate.id, 'manager')
    await h.addMember(projectB, mate.id, 'manager')
    typeA = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: projectA, name: 'Дзвінок (дзвіночок)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    mateTask = await task(projectA, mate.id)
    adminTask = await task(projectA, admin.id)
    trashedTask = await task(projectA, mate.id, true)

    mateInA.push(
      await notify(projectA, mate.id, { kind: 'task_assigned', taskId: mateTask }, admin.id),
    )
    mateInA.push(await notify(projectA, mate.id, { kind: 'task_reminder', taskId: mateTask }))
    mateInA.push(
      await notify(projectA, mate.id, { kind: 'task_assigned', taskId: null, count: 3 }, admin.id),
    )
    adminInA = await notify(projectA, admin.id, { kind: 'task_reminder', taskId: adminTask })
    mateInB = await notify(projectB, mate.id, {
      kind: 'task_reminder',
      taskId: await task(projectB, mate.id),
    })
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('список — только свои уведомления проекта, новые сверху, с задачей и автором', async () => {
    const page = await list(mate)
    expect(page.data.map((n) => n.id)).toEqual([...mateInA].reverse())
    expect(page.next_cursor).toBeNull()
    // Чужое уведомление того же проекта и своё уведомление проекта Б — не в списке.
    expect(page.data.map((n) => n.id)).not.toContain(adminInA)
    expect(page.data.map((n) => n.id)).not.toContain(mateInB)

    const [bulk, reminder, assigned] = page.data as [
      NotificationView,
      NotificationView,
      NotificationView,
    ]
    expect(assigned).toEqual({
      id: mateInA[0],
      kind: 'task_assigned',
      count: 1,
      deal: null,
      form: null,
      task: {
        id: mateTask,
        subject: expect.any(String),
        startDate: '2026-12-10',
        startTime: '10:00',
      },
      taskStartAt: null,
      taskDay: null,
      actor: { type: 'user', id: admin.id, name: expect.any(String) },
      createdAt: expect.any(String),
      readAt: null,
    })
    expect(reminder).toMatchObject({
      kind: 'task_reminder',
      task: { id: mateTask },
      taskStartAt: '2026-12-10T08:00:00.000Z',
      actor: null,
    })
    expect(bulk).toMatchObject({ kind: 'task_assigned', count: 3, task: null })

    // Администратор видит только своё.
    expect((await list(admin)).data.map((n) => n.id)).toEqual([adminInA])
    expect((await list(mate, '', projectB)).data.map((n) => n.id)).toEqual([mateInB])
  })

  it('курсор: страницы по limit без повторов и пропусков; неверный курсор и limit — 400', async () => {
    const first = await list(mate, '?limit=2')
    expect(first.data.map((n) => n.id)).toEqual([mateInA[2], mateInA[1]])
    expect(first.next_cursor).toEqual(expect.any(String))
    const second = await list(mate, `?limit=2&cursor=${first.next_cursor}`)
    expect(second.data.map((n) => n.id)).toEqual([mateInA[0]])
    expect(second.next_cursor).toBeNull()

    for (const [query, path] of [
      ['?cursor=not-a-cursor', 'cursor'],
      ['?limit=0', 'limit'],
      ['?limit=abc', 'limit'],
    ] as const) {
      const res = await mate.api('GET', `/v1/notifications${query}`, { project: projectA })
      expect(res.status, query).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_NOTIFICATION', path))
    }
  })

  it('дату задачи сняли: уведомление ведёт к той же задаче, а не «задачи нет» (crm-tasks/16)', async () => {
    const undated = await task(projectA, admin.id)
    await h.owner
      .updateTable('task')
      .set({ start_date: null, start_time: null, end_date: null })
      .where('id', '=', undated)
      .execute()
    const id = await notify(projectA, admin.id, { kind: 'task_reminder', taskId: undated })
    try {
      expect((await list(admin)).data.find((n) => n.id === id)?.task).toEqual({
        id: undated,
        subject: expect.any(String),
        startDate: null,
        startTime: null,
      })
    } finally {
      await h.owner.deleteFrom('notification').where('id', '=', id).execute()
    }
  })

  it('задача уведомления не показывается, если она вне охвата чтения или в корзине', async () => {
    const hidden = await notify(projectA, mate.id, { kind: 'task_reminder', taskId: adminTask })
    const trashed = await notify(projectA, mate.id, { kind: 'task_reminder', taskId: trashedTask })
    try {
      const byId = new Map((await list(mate)).data.map((n) => [n.id, n]))
      expect(byId.get(hidden)?.task).toBeNull()
      expect(byId.get(trashed)?.task).toBeNull()
      // Администратору (охват «все») та же задача видна в его уведомлении.
      expect((await list(admin)).data[0]?.task?.id).toBe(adminTask)
    } finally {
      await h.owner.deleteFrom('notification').where('id', 'in', [hidden, trashed]).execute()
    }
  })

  it('чужие уведомления: другой участник того же проекта их не видит и не отмечает прочитанными', async () => {
    // Список: ни одного чужого id ни у того, ни у другого — и в проекте Б.
    const ids = async (user: SignedInUser, project = projectA) =>
      (await list(user, '', project)).data.map((n) => n.id)
    expect(await ids(admin)).toEqual([adminInA])
    expect(await ids(mate)).not.toContain(adminInA)
    expect(await ids(mate, projectB)).toEqual([mateInB])
    expect(await ids(admin, projectB)).toEqual([])

    expect(await unread(mate)).toBe(3)
    expect(await unread(admin)).toBe(1)

    // Администратор называет id уведомлений менеджера — ничего не отмечено.
    expect(await markRead(admin, { ids: mateInA })).toEqual({ updated: 0 })
    // «Все прочитаны» администратора не трогает уведомления менеджера.
    expect(await markRead(admin, {})).toEqual({ updated: 1 })
    expect(await unread(admin)).toBe(0)
    expect(await unread(mate)).toBe(3)
    // Уведомление проекта Б по id из контекста A — тоже нет.
    expect(await markRead(mate, { ids: [mateInB] })).toEqual({ updated: 0 })
    expect(await unread(mate, projectB)).toBe(1)
  })

  it('«прочитано»: выбранные, затем все свои; повтор ничего не меняет; число падает до 0', async () => {
    expect(await markRead(mate, { ids: [mateInA[0]] })).toEqual({ updated: 1 })
    expect(await unread(mate)).toBe(2)
    const first = (await list(mate)).data.find((n) => n.id === mateInA[0])
    expect(first?.readAt).toEqual(expect.any(String))

    expect(await markRead(mate, { ids: [mateInA[0]] })).toEqual({ updated: 0 })
    expect(await markRead(mate, {})).toEqual({ updated: 2 })
    expect(await unread(mate)).toBe(0)
    // Проект Б не тронут.
    expect(await unread(mate, projectB)).toBe(1)

    for (const body of [{ ids: ['not-a-uuid'] }, { ids: 'all' }, { ids: [] }]) {
      const res = await mate.api('POST', '/v1/notifications/read', { project: projectA, body })
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_NOTIFICATION', 'ids'))
    }
  })

  it('настройки: по умолчанию 15 минут и 9 часов, свои у каждого участника и в каждом проекте', async () => {
    const settings = async (user: SignedInUser, project = projectA) =>
      json<NotificationSettings>(await user.api('GET', '/v1/notifications/settings', { project }))
    expect(await settings(mate)).toEqual({ reminderMinutes: 15, morningHour: 9 })

    const put = await mate.api('PUT', '/v1/notifications/settings', {
      project: projectA,
      body: { reminderMinutes: 5 },
    })
    const five = { reminderMinutes: 5, morningHour: 9 }
    expect(await json<NotificationSettings>(put)).toEqual(five)
    expect(await settings(mate)).toEqual(five)
    const byDefault = { reminderMinutes: 15, morningHour: 9 }
    expect(await settings(admin)).toEqual(byDefault)
    expect(await settings(mate, projectB)).toEqual(byDefault)

    // Повтор и смена — та же строка.
    for (const minutes of [0, 60]) {
      await json(
        await mate.api('PUT', '/v1/notifications/settings', {
          project: projectA,
          body: { reminderMinutes: minutes },
        }),
      )
      expect(await settings(mate)).toEqual({ reminderMinutes: minutes, morningHour: 9 })
    }
    // Час (тикет crm-tasks/18) меняется отдельно от минут; null — выключено, и это не «по умолчанию».
    for (const morningHour of [0, 23, null]) {
      const res = await mate.api('PUT', '/v1/notifications/settings', {
        project: projectA,
        body: { morningHour },
      })
      const saved = { reminderMinutes: 60, morningHour }
      expect(await json<NotificationSettings>(res)).toEqual(saved)
      expect(await settings(mate)).toEqual(saved)
    }
    // Первая правка — часом: минуты остаются по умолчанию.
    await json(
      await admin.api('PUT', '/v1/notifications/settings', {
        project: projectA,
        body: { morningHour: 7 },
      }),
    )
    expect(await settings(admin)).toEqual({ reminderMinutes: 15, morningHour: 7 })
    for (const morningHour of [24, -1, 7.5, '9']) {
      const res = await mate.api('PUT', '/v1/notifications/settings', {
        project: projectA,
        body: { reminderMinutes: 5, morningHour },
      })
      expect(res.status, String(morningHour)).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_NOTIFICATION', 'morningHour'))
    }

    for (const body of [{ reminderMinutes: 7 }, { reminderMinutes: '5' }, {}]) {
      const res = await mate.api('PUT', '/v1/notifications/settings', { project: projectA, body })
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_NOTIFICATION', 'reminderMinutes'))
    }
  })

  it('ключ API — 403 API_KEY_NOT_ALLOWED на каждом маршруте', async () => {
    const key = await createApiKey(
      h,
      admin,
      projectA,
      await createRole(h, projectA, fullPermissions()),
    )
    for (const [method, path, body] of [
      ['GET', '/v1/notifications', undefined],
      ['GET', '/v1/notifications/unread-count', undefined],
      ['POST', '/v1/notifications/read', {}],
      ['GET', '/v1/notifications/settings', undefined],
      ['PUT', '/v1/notifications/settings', { reminderMinutes: 5 }],
    ] as const) {
      const res = await key.api(method, path, { project: projectA, ...(body ? { body } : {}) })
      expect(res.status, `${method} ${path}`).toBe(403)
      expect((await problemOf(res)).code).toBe('API_KEY_NOT_ALLOWED')
    }
  })
})
