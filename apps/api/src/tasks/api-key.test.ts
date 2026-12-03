import { randomUUID } from 'node:crypto'
import { fullPermissions, IDEMPOTENT_REPLAYED_HEADER, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { TaskOwner, TaskView } from './tasks.ts'

// Задачи по ключу API (тикет crm-tasks/04) на настоящем PostgreSQL, API ходит ролью приложения:
// сценарий автоматизации (создать к сделке с двумя людьми, перенести время, закрыть с
// результатом, открыть снова, удалить) с историей, где автор — ключ; повтор по Idempotency-Key;
// ключ с охватом «свои» и «команда» задач не видит и никого не назначает (решение ключей API
// для сделок, тикет crm-api/01); маршруты корзины ключу закрыты. Имена и темы — выдуманные.

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

describe('задачи по ключу API', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let typeA: string
  let dealA: string
  let people: [string, string]
  let full: KeyClient
  let own: KeyClient
  let team: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  async function contact(): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: projectA, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** История задачи: поле, было, стало и автор. */
  async function history(taskId: string) {
    return (
      h.owner
        .selectFrom('change_log')
        .select(['field', 'before', 'after', 'actor_id', 'actor_api_key_id'])
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', taskId)
        // Строки одного запроса — с одним временем (now() транзакции): внутри — по имени поля.
        .orderBy('occurred_at')
        .orderBy('field')
        .execute()
    )
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_tasks_api_key')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Задачі ключем')).id
    await h.addMember(projectA, manager.id, 'manager')
    const type = await h.owner
      .insertInto('task_type')
      .values({ project_id: projectA, name: 'Дзвінок (ключ)', icon: 'call', sort: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    typeA = type.id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectA, code: 'keytasks', name: 'Воронка', position: 50 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectA, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    people = [await contact(), await contact()]
    dealA = (
      await h.owner
        .insertInto('deal')
        .values({
          project_id: projectA,
          title: 'Угода для ключа',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: people[0],
          owner_id: manager.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const key = async (p: RolePermissions) =>
      createApiKey(h, admin, projectA, await createRole(h, projectA, p))
    full = await key(permissions())
    own = await key(
      permissions((p) => {
        p.scopes.tasks = { read: 'own', write: 'own' }
      }),
    )
    team = await key(
      permissions((p) => {
        p.scopes.tasks = { read: 'team', write: 'team' }
      }),
    )
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('сценарий: создать к сделке с двумя людьми, перенести, закрыть, открыть, удалить', async () => {
    const created = await json<TaskView>(
      await full.api('POST', '/v1/tasks', {
        body: {
          typeId: typeA,
          subject: 'Передзвонити після вебінару',
          startDate: '2026-12-10',
          startTime: '10:00',
          endTime: '10:30',
          priority: 'high',
          ownerId: manager.id,
          dealId: dealA,
          contactIds: people,
        },
      }),
      201,
    )
    expect(created).toMatchObject({
      typeId: typeA,
      subject: 'Передзвонити після вебінару',
      startDate: '2026-12-10',
      startTime: '10:00',
      endDate: '2026-12-10',
      endTime: '10:30',
      priority: 'high',
      busy: 'busy',
      ownerId: manager.id,
      dealId: dealA,
      doneAt: null,
      result: null,
      createdBy: null,
      createdByApiKeyId: full.id,
    })
    expect([...created.contactIds].sort()).toEqual([...people].sort())
    const id = created.id

    const moved = await json<TaskView>(
      await full.api('PATCH', `/v1/tasks/${id}`, {
        body: { startTime: '15:00', endTime: '15:45' },
      }),
    )
    expect(moved).toMatchObject({ startTime: '15:00', endTime: '15:45', startDate: '2026-12-10' })
    expect(await history(id)).toEqual([
      {
        field: 'endTime',
        before: '10:30',
        after: '15:45',
        actor_id: null,
        actor_api_key_id: full.id,
      },
      {
        field: 'startTime',
        before: '10:00',
        after: '15:00',
        actor_id: null,
        actor_api_key_id: full.id,
      },
    ])

    const done = await json<TaskView>(
      await full.api('POST', `/v1/tasks/${id}/complete`, { body: { result: 'connected' } }),
    )
    expect(done).toMatchObject({ result: 'connected', doneBy: null })
    expect(done.doneAt).toEqual(expect.any(String))

    const reopened = await json<TaskView>(
      await full.api('POST', `/v1/tasks/${id}/reopen`, { body: {} }),
    )
    expect(reopened).toMatchObject({ doneAt: null, doneBy: null, result: null })

    await json(await full.api('DELETE', `/v1/tasks/${id}`), 204)
    const gone = await full.api('GET', `/v1/tasks/${id}`)
    expect(gone.status).toBe(404)

    const fields = (await history(id)).map((row) => row.field)
    expect(fields).toEqual([
      'endTime',
      'startTime',
      'doneAt',
      'result',
      'doneAt',
      'result',
      'deletedAt',
    ])
    for (const row of await history(id)) {
      expect(row).toMatchObject({ actor_id: null, actor_api_key_id: full.id })
    }
    const row = await h.owner
      .selectFrom('task')
      .select(['api_key_id', 'created_by', 'deleted_by', 'deleted_by_api_key_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({
      api_key_id: full.id,
      created_by: null,
      deleted_by: null,
      deleted_by_api_key_id: full.id,
    })
    // Каждое изменение ключа — в журнале проекта с автором-ключом.
    const audit = await h.owner
      .selectFrom('audit_log')
      .select(['details'])
      .where('action', '=', 'api_key.request')
      .where('actor_api_key_id', '=', full.id)
      .execute()
    const methods = audit.map((a) => (a.details as { method: string }).method)
    expect(methods).toEqual(expect.arrayContaining(['POST', 'PATCH', 'DELETE']))
  })

  it('без ответственного ключу — 400: у ключа нет «себя»', async () => {
    const res = await full.api('POST', '/v1/tasks', {
      body: { typeId: typeA, startDate: '2026-12-10' },
    })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toEqual(pathError('INVALID_TASK', 'ownerId'))
  })

  it('повтор с тем же Idempotency-Key не создаёт вторую задачу', async () => {
    const headers = { 'Idempotency-Key': randomUUID() }
    const body = { typeId: typeA, startDate: '2026-12-11', ownerId: manager.id }
    const first = await json<TaskView>(await full.api('POST', '/v1/tasks', { body, headers }), 201)
    const again = await full.api('POST', '/v1/tasks', { body, headers })
    expect(again.status).toBe(201)
    expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true')
    expect(((await again.json()) as TaskView).id).toBe(first.id)
    const rows = await h.owner
      .selectFrom('task')
      .select('id')
      .where('start_date', '=', '2026-12-11')
      .execute()
    expect(rows).toHaveLength(1)
  })

  it('ключ с охватом «свои» или «команда» задач не видит и не меняет, но назначает ответственным любого действующего участника', async () => {
    // Решение владельца 2026-12-03 (тикет crm-tasks/14): ключ — то же правило, что у сессии.
    const task = await json<TaskView>(
      await full.api('POST', '/v1/tasks', {
        body: { typeId: typeA, startDate: '2026-12-12', ownerId: manager.id },
      }),
      201,
    )
    const stranger = await h.signIn()
    for (const key of [own, team]) {
      const page = await json<{ data: TaskView[] }>(await key.api('GET', '/v1/tasks?done=all'))
      expect(page.data).toEqual([])
      const card = await key.api('GET', `/v1/tasks/${task.id}`)
      expect(card.status).toBe(404)
      const change = await key.api('PATCH', `/v1/tasks/${task.id}`, {
        body: { ownerId: admin.id },
      })
      expect(change.status).toBe(404)
      const owners = await json<TaskOwner[]>(await key.api('GET', '/v1/tasks/owners?for=write'))
      expect(owners.map((o) => o.id).sort()).toEqual([admin.id, manager.id].sort())
      const filter = await json<TaskOwner[]>(await key.api('GET', '/v1/tasks/owners?for=filter'))
      expect(filter).toEqual([])
      const created = await json<TaskView>(
        await key.api('POST', '/v1/tasks', {
          body: { typeId: typeA, startDate: '2026-12-12', ownerId: manager.id },
        }),
        201,
      )
      expect(created.ownerId).toBe(manager.id)
      expect((await key.api('GET', `/v1/tasks/${created.id}`)).status).toBe(404)
      const outside = await key.api('POST', '/v1/tasks', {
        body: { typeId: typeA, startDate: '2026-12-12', ownerId: stranger.id },
      })
      expect(outside.status).toBe(422)
      expect(await problemOf(outside)).toEqual({ code: 'OWNER_NOT_MEMBER' })
    }
    const [after] = await h.owner
      .selectFrom('task')
      .select('owner_id')
      .where('id', '=', task.id)
      .execute()
    expect(after?.owner_id).toBe(manager.id)
  })

  it('корзина задач ключу закрыта: восстановить и удалить окончательно — только сессией', async () => {
    const task = await json<TaskView>(
      await full.api('POST', '/v1/tasks', {
        body: { typeId: typeA, startDate: '2026-12-13', ownerId: manager.id },
      }),
      201,
    )
    await json(await full.api('DELETE', `/v1/tasks/${task.id}`), 204)
    const restore = await full.api('POST', `/v1/tasks/${task.id}/restore`, { body: {} })
    expect(restore.status).toBe(403)
    expect(await problemOf(restore)).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
    const purge = await full.api('DELETE', `/v1/tasks/${task.id}/permanent`)
    expect(purge.status).toBe(403)
  })
})
