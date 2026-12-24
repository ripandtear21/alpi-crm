import { fullPermissions, MAX_TASK_LOCATION_LENGTH } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { TaskView } from './store.ts'

// Место задачи (тикет crm-deals/23) на настоящем PostgreSQL ролью приложения: запись, очистка,
// история, список, фильтр, ключ API, охват задач. Адреса — выдуманные.

describe('место задачи', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let stranger: SignedInUser
  let key: KeyClient
  let project: string
  let typeId: string

  async function send<T>(
    who: SignedInUser | KeyClient,
    method: Method,
    path: string,
    body?: unknown,
    status = 200,
  ): Promise<T> {
    const res = await who.api(method, path, { project, ...(body === undefined ? {} : { body }) })
    const text = await res.text()
    expect(res.status, `${method} ${path}: ${text}`).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  const create = (body: Record<string, unknown> = {}, who: SignedInUser | KeyClient = admin) =>
    send<TaskView>(who, 'POST', '/v1/tasks', { typeId, ownerId: admin.id, ...body }, 201)
  const patch = (
    id: string,
    body: Record<string, unknown>,
    who: SignedInUser | KeyClient = admin,
  ) => send<TaskView>(who, 'PATCH', `/v1/tasks/${id}`, body)

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_location')
    admin = await h.signIn('owner')
    stranger = await h.signIn()
    project = (await h.createProject(admin, 'Місце задачі')).id
    const permissions = fullPermissions()
    permissions.scopes.tasks = { read: 'own', write: 'own' }
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: stranger.id,
        role_id: await createRole(h, project, permissions),
      })
      .execute()
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
    typeId = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: project, name: 'Зустріч навчальна', icon: 'meeting' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('записать, прочитать, изменить, очистить — сессией и ключом; история', async () => {
    for (const who of [admin, key]) {
      const task = await create({ location: '  вул. Прикладна, 1 ' }, who)
      expect(task.location).toBe('вул. Прикладна, 1')
      expect((await create({}, who)).location).toBeNull()
      const link = 'https://meet.example.com/kurs'
      expect((await patch(task.id, { location: link }, who)).location).toBe(link)
      // Правка другого поля места не трогает.
      expect((await patch(task.id, { subject: 'Інша тема' }, who)).location).toBe(link)
      expect((await patch(task.id, { location: '  ' }, who)).location).toBeNull()
      await patch(task.id, { location: 'Офіс' }, who)
      expect((await patch(task.id, { location: null }, who)).location).toBeNull()
      expect((await send<TaskView>(who, 'GET', `/v1/tasks/${task.id}`)).location).toBeNull()
      const history = await h.owner
        .selectFrom('change_log')
        .select(['before', 'after'])
        .where('entity_id', '=', task.id)
        .where('field', '=', 'location')
        .orderBy('occurred_at')
        .execute()
      expect(history).toEqual([
        { before: 'вул. Прикладна, 1', after: link },
        { before: link, after: null },
        { before: null, after: 'Офіс' },
        { before: 'Офіс', after: null },
      ])
    }
  })

  it('длиннее предела — 400', async () => {
    const res = await admin.api('POST', '/v1/tasks', {
      project,
      body: { typeId, location: 'а'.repeat(MAX_TASK_LOCATION_LENGTH + 1) },
    })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toEqual(pathError('INVALID_TASK', 'location'))
  })

  it('список отдаёт место, фильтр отбирает; чужие задачи перебор места не выдаёт', async () => {
    const [school, online, none] = [
      await create({ location: 'Школа, кабінет 5' }),
      await create({ location: 'https://meet.example.com/abc' }),
      await create(),
    ]
    const names = new Map([
      [school.id, 'school'],
      [online.id, 'online'],
      [none.id, 'none'],
    ])
    const found = async (who: SignedInUser, op: string, value?: string) => {
      const filter = JSON.stringify({
        and: [{ field: 'location', op, ...(value === undefined ? {} : { value }) }],
      })
      const page = await send<{ data: TaskView[] }>(
        who,
        'GET',
        `/v1/tasks?limit=200&filter=${encodeURIComponent(filter)}`,
      )
      return page.data.flatMap((task) => names.get(task.id) ?? []).sort()
    }
    expect(await found(admin, 'contains', 'КАБІНЕТ')).toEqual(['school'])
    expect(await found(admin, 'starts_with', 'https://')).toEqual(['online'])
    expect(await found(admin, 'empty')).toEqual(['none'])
    expect(await found(admin, 'not_empty')).toEqual(['online', 'school'])
    for (const [op, value] of [
      ['contains', 'кабінет'],
      ['not_empty', undefined],
      ['empty', undefined],
      ['neq', 'x'],
    ] as const) {
      expect(await found(stranger, op, value), op).toEqual([])
    }
    const page = await send<{ data: TaskView[] }>(admin, 'GET', '/v1/tasks?limit=200')
    expect(page.data.find((task) => task.id === school.id)?.location).toBe('Школа, кабінет 5')
  })
})
