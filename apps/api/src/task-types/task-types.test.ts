import {
  createDb,
  createMigrator,
  createProject,
  type Database,
  migrateToLatest,
  withProject,
} from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { fullPermissions } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TaskTypeSummary } from './task-types.ts'

// Типы задач (тикет crm-tasks/02) — на настоящем PostgreSQL, API ходит ролью приложения.
// Маршруты /v1/... — это /api/v1/... снаружи: префикс /api снимает прокси.

/**
 * Стартовый набор владельца (тикет 02, «Что сделать», пункт 2) — буквально, посимвольно, с
 * эмодзи, в его порядке; значки — таблица spec.md «Стартовые типы задач». Список здесь, а не
 * импорт из starter.ts: ошибка в наборе не должна попасть и в ожидание.
 */
const OWNER_STARTER: [string, string][] = [
  ['КОНСУЛЬТАЦІЯ', 'bell'],
  ['Новий лід Ефір', 'meeting'],
  ['Дожим', 'tool'],
  ['Очікую оплату', 'finish'],
  ['Доплата', 'suitcase'],
  ['Мессенджер', 'bubble'],
  ["Зв'язатися", 'call'],
  ['Дізнатись рішення', 'call'],
  ['Передзвонити', 'call'],
  ['Звонок 📞', 'call'],
  ['Фоллоу-ап ⬆️', 'linegraph'],
  ['1-я Встреча 👫', 'meeting'],
  ['2-я Встреча 👫', 'meeting'],
  ['Повторная встреча 🔄', 'meeting'],
  ['Встреча не состоялась ❌', 'meeting'],
  ['Встреча ✅', 'meeting'],
  ['Задача', 'task'],
  ['Входящий звонок', 'call'],
  ['Пропущенный звонок', 'call'],
  ['Исходящий звонок', 'call'],
  ['Допродаж, переглянув повторно ефір', 'linegraph'],
  ['Повторно на вебі', 'call'],
]

describe('типы задач', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_types')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Типи А')).id
    projectB = (await h.createProject(admin, 'Типи Б')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  type Method = 'GET' | 'POST' | 'PUT' | 'PATCH'
  const as =
    (user: SignedInUser, project: string) => (method: Method, path: string, body?: unknown) =>
      user.api(method, `/v1${path}`, { project, ...(body === undefined ? {} : { body }) })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const list = async (project: string, archived = false) =>
    json<TaskTypeSummary[]>(
      await as(admin, project)('GET', archived ? '/task-types?archived=true' : '/task-types'),
    )

  async function createType(project: string, name: string, icon = 'task') {
    return json<TaskTypeSummary>(
      await as(admin, project)('POST', '/task-types', { name, icon }),
      201,
    )
  }

  describe('стартовый набор', () => {
    it('новый проект получает ровно 22 типа владельца: названия посимвольно, порядок тот же, без «1»', async () => {
      const types = await list(projectA, true)
      expect(types.map((t) => [t.name, t.icon])).toEqual(OWNER_STARTER)
      expect(types.map((t) => t.position)).toEqual(OWNER_STARTER.map((_, i) => i + 1))
      expect(types.every((t) => t.archivedAt === null)).toBe(true)
      expect(types.some((t) => t.name === '1')).toBe(false)
      // У второго проекта — свой набор, а не общий.
      const typesB = await list(projectB)
      expect(typesB.map((t) => t.name)).toEqual(OWNER_STARTER.map(([name]) => name))
      expect(typesB.map((t) => t.id).some((id) => types.some((t) => t.id === id))).toBe(false)
    })
  })

  describe('изменение', () => {
    it('добавление, переименование, значок, архив и возврат — с записью в журнал', async () => {
      const call = as(admin, projectA)
      const created = await createType(projectA, '  Обід  ', 'lunch')
      expect(created).toMatchObject({ name: 'Обід', icon: 'lunch', archivedAt: null })
      expect(created.position).toBe(OWNER_STARTER.length + 1)

      const renamed = await json<TaskTypeSummary>(
        await call('PATCH', `/task-types/${created.id}`, { name: 'Обід з клієнтом', icon: 'bell' }),
      )
      expect(renamed).toMatchObject({ name: 'Обід з клієнтом', icon: 'bell' })

      const archived = await json<TaskTypeSummary>(
        await call('PATCH', `/task-types/${created.id}`, { archived: true }),
      )
      expect(archived.archivedAt).not.toBeNull()
      const restored = await json<TaskTypeSummary>(
        await call('PATCH', `/task-types/${created.id}`, { archived: false }),
      )
      expect(restored.archivedAt).toBeNull()

      const log = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'entity_id', 'details', 'actor_id'])
        .where('project_id', '=', projectA)
        .where('entity_type', '=', 'task_type')
        .where('entity_id', '=', created.id)
        .orderBy('occurred_at')
        .execute()
      expect(log.map((r) => r.action)).toEqual([
        'task_type.created',
        'task_type.updated',
        'task_type.updated',
        'task_type.updated',
      ])
      expect(log.every((r) => r.actor_id === admin.id)).toBe(true)
      expect(log[1]?.details).toMatchObject({
        before: { name: 'Обід', icon: 'lunch' },
        after: { name: 'Обід з клієнтом', icon: 'bell' },
      })
    })

    it('архивный тип не возвращается без ?archived=true', async () => {
      const type = await createType(projectA, 'Архівний')
      await json(await as(admin, projectA)('PATCH', `/task-types/${type.id}`, { archived: true }))
      expect((await list(projectA)).some((t) => t.id === type.id)).toBe(false)
      expect((await list(projectA, true)).find((t) => t.id === type.id)?.archivedAt).toEqual(
        expect.any(String),
      )
    })

    it('дубль названия — 409 (без учёта регистра); возврат из архива при дубле — 409', async () => {
      const call = as(admin, projectA)
      const res = await call('POST', '/task-types', { name: 'задача', icon: 'task' })
      expect(res.status).toBe(409)
      expect(await problemOf(res)).toEqual({ code: 'TASK_TYPE_NAME_TAKEN' })

      const first = await createType(projectA, 'Нагадування')
      await json(await call('PATCH', `/task-types/${first.id}`, { archived: true }))
      const second = await createType(projectA, 'Нагадування')
      const restore = await call('PATCH', `/task-types/${first.id}`, { archived: false })
      expect(restore.status).toBe(409)
      expect(await problemOf(restore)).toEqual({ code: 'TASK_TYPE_NAME_TAKEN' })
      const rename = await call('PATCH', `/task-types/${second.id}`, { name: 'ДОЖИМ' })
      expect(rename.status).toBe(409)
      // В другом проекте то же название свободно.
      await createType(projectB, 'Нагадування')
    })

    it('неверный ввод — 400 с полем', async () => {
      const call = as(admin, projectA)
      const cases: [unknown, string][] = [
        [{ name: '', icon: 'task' }, 'name'],
        [{ name: 'н'.repeat(81), icon: 'task' }, 'name'],
        [{ name: 'Піца', icon: 'pizza' }, 'icon'],
        [null, 'name'],
      ]
      for (const [body, path] of cases) {
        const res = await call('POST', '/task-types', body ?? undefined)
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect((await problemOf(res)).details).toEqual({ path })
      }
      const [first] = await list(projectA)
      const bad = await call('PATCH', `/task-types/${first?.id}`, { archived: 'yes' })
      expect(bad.status).toBe(400)
      const empty = await call('PATCH', `/task-types/${first?.id}`, {})
      expect(empty.status).toBe(400)
    })

    it('порядок: PUT /task-types/order переставляет все типы, неполный список — 400', async () => {
      const call = as(admin, projectB)
      const before = await list(projectB, true)
      const ids = before.map((t) => t.id).reverse()
      const after = await json<TaskTypeSummary[]>(await call('PUT', '/task-types/order', { ids }))
      expect(after.map((t) => t.id)).toEqual(ids)
      expect(after.map((t) => t.position)).toEqual(ids.map((_, i) => i + 1))
      expect((await list(projectB, true)).map((t) => t.id)).toEqual(ids)

      const partial = await call('PUT', '/task-types/order', { ids: ids.slice(1) })
      expect(partial.status).toBe(400)
      expect(await problemOf(partial)).toEqual({ code: 'INVALID_ORDER' })
      const log = await h.owner
        .selectFrom('audit_log')
        .select('action')
        .where('project_id', '=', projectB)
        .where('action', '=', 'task_type.reordered')
        .execute()
      expect(log).toHaveLength(1)
    })
  })

  describe('права', () => {
    it('без права на справочники — 403 на изменение; чтение — по праву «задачі: бачити»', async () => {
      const manager = await h.signIn()
      await h.addMember(projectA, manager.id, 'manager')
      const call = as(manager, projectA)
      const types = await json<TaskTypeSummary[]>(await call('GET', '/task-types'))
      expect(types.length).toBeGreaterThan(0)
      const target = types[0]?.id ?? ''

      const attempts: [Method, string, unknown][] = [
        ['POST', '/task-types', { name: 'Від менеджера', icon: 'task' }],
        ['PATCH', `/task-types/${target}`, { name: 'Перейменовано менеджером' }],
        ['PATCH', `/task-types/${target}`, { archived: true }],
        ['PUT', '/task-types/order', { ids: types.map((t) => t.id) }],
      ]
      for (const [method, path, body] of attempts) {
        const res = await call(method, path, body)
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(await problemOf(res)).toMatchObject({ code: 'PERMISSION_DENIED' })
      }
      expect((await list(projectA)).find((t) => t.id === target)?.name).toBe(types[0]?.name)

      // Без права «задачі: бачити» — и чтение закрыто.
      const blind = await h.signIn()
      const permissions = fullPermissions()
      permissions.actions.tasks = []
      const role = await createRole(h, projectA, permissions)
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: blind.id, role_id: role })
        .execute()
      expect((await as(blind, projectA)('GET', '/task-types')).status).toBe(403)
    })

    it('ключ API — только чтение: GET 200, POST/PATCH/PUT — 403 API_KEY_NOT_ALLOWED', async () => {
      const role = await createRole(h, projectA, fullPermissions())
      const key = await createApiKey(h, admin, projectA, role)
      const types = await json<TaskTypeSummary[]>(await key.api('GET', '/v1/task-types'))
      expect(types.map((t) => t.name).slice(0, OWNER_STARTER.length)).toEqual(
        OWNER_STARTER.map(([name]) => name),
      )
      const archived = await json<TaskTypeSummary[]>(
        await key.api('GET', '/v1/task-types?archived=true'),
      )
      expect(archived.length).toBeGreaterThan(types.length)

      const target = types[0]?.id ?? ''
      const attempts: [Method, string, unknown][] = [
        ['POST', '/v1/task-types', { name: 'Від ключа', icon: 'task' }],
        ['PATCH', `/v1/task-types/${target}`, { name: 'Ключем' }],
        ['PUT', '/v1/task-types/order', { ids: types.map((t) => t.id) }],
      ]
      for (const [method, path, body] of attempts) {
        const res = await key.api(method, path, { body })
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(await problemOf(res)).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
      }
    })

    it('GET /v1/task-types — в описании OpenAPI с примером, изменения — нет', async () => {
      const doc = (await (await h.request('GET', '/v1/openapi.json')).json()) as {
        paths: Record<string, Record<string, { responses: Record<string, unknown> }>>
      }
      expect(Object.keys(doc.paths['/task-types'] ?? {})).toEqual(['get'])
      expect(JSON.stringify(doc.paths['/task-types']?.get?.responses['200'])).toContain('example')
      expect(doc.paths['/task-types/{id}']).toBeUndefined()
      expect(doc.paths['/task-types/order']).toBeUndefined()
    })
  })

  describe('изоляция проектов', () => {
    it('тип проекта A не виден и не меняется из контекста B (404)', async () => {
      const typeOfA = await createType(projectA, 'Тільки в А')
      expect((await list(projectB, true)).some((t) => t.id === typeOfA.id)).toBe(false)

      const fromB = as(admin, projectB)
      for (const body of [{ name: 'Захоплено з Б' }, { archived: true }, { icon: 'call' }]) {
        const res = await fromB('PATCH', `/task-types/${typeOfA.id}`, body)
        expect(res.status, JSON.stringify(body)).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'NOT_FOUND' })
      }
      // Чужой id в порядке B — отказ, а не перестановка.
      const idsB = (await list(projectB, true)).map((t) => t.id)
      const order = await fromB('PUT', '/task-types/order', { ids: [...idsB.slice(1), typeOfA.id] })
      expect(order.status).toBe(400)

      const stored = await h.owner
        .selectFrom('task_type')
        .select(['project_id', 'name', 'icon', 'archived_at', 'sort'])
        .where('id', '=', typeOfA.id)
        .executeTakeFirstOrThrow()
      expect(stored).toMatchObject({
        project_id: projectA,
        name: 'Тільки в А',
        icon: 'task',
        archived_at: null,
        sort: typeOfA.position,
      })

      // Политика RLS: в контексте B строк A нет и без фильтра в коде.
      const seen = await withProject(h.appDb, projectB, async (trx) =>
        sql<{ project_id: string }>`select project_id from task_type`.execute(trx),
      )
      expect(seen.rows.length).toBeGreaterThan(0)
      expect(seen.rows.every((r) => r.project_id === projectB)).toBe(true)
    })
  })
})

// Миграция 0037_task_type_starter на чистой базе: стартовый набор — в проекты, где типов ещё
// нет; проект со своими типами (даже только архивными) не трогается; повторный прогон не
// дублирует набор.
describe('миграция 0037_task_type_starter', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  const typesOf = (projectId: string) =>
    db
      .selectFrom('task_type')
      .select(['name', 'icon', 'sort', 'archived_at'])
      .where('project_id', '=', projectId)
      .orderBy('sort')
      .orderBy('name')
      .execute()

  it('вставляет 22 типа владельца в проект без типов и не трогает проект, где типы уже есть', async () => {
    const before = await createMigrator(db).migrateTo('0036_tasks')
    expect(before.error).toBeUndefined()
    const empty = await createProject(db, { code: 'empty', name: 'Без типів' })
    const own = await createProject(db, { code: 'own', name: 'Свої типи' })
    const archivedOnly = await createProject(db, { code: 'archived', name: 'Лише архівні' })
    await db
      .insertInto('task_type')
      .values([
        { project_id: own.id, name: 'Свій', icon: 'email', sort: 1 },
        {
          project_id: archivedOnly.id,
          name: 'Старий',
          icon: 'task',
          sort: 1,
          archived_at: new Date(),
        },
      ])
      .execute()

    const applied = await migrateToLatest(db)
    expect(applied.map((r) => [r.migrationName, r.status])).toEqual([
      ['0037_task_type_starter', 'Success'],
      ['0038_notifications', 'Success'],
      ['0039_saved_filter_model', 'Success'],
      ['0040_deal_touch', 'Success'],
      ['0041_task_deal_idx', 'Success'],
      ['0042_builtin_filters', 'Success'],
      ['0043_deal_stage_entry', 'Success'],
      ['0044_starter_filters', 'Success'],
    ])
    const starter = await typesOf(empty.id)
    expect(starter.map((t) => [t.name, t.icon])).toEqual(OWNER_STARTER)
    expect(starter.map((t) => t.sort)).toEqual(OWNER_STARTER.map((_, i) => i + 1))
    expect(starter.every((t) => t.archived_at === null)).toBe(true)
    expect((await typesOf(own.id)).map((t) => t.name)).toEqual(['Свій'])
    expect((await typesOf(archivedOnly.id)).map((t) => t.name)).toEqual(['Старий'])

    // Откат не стирает типы (их могли уже менять); повторный прогон не дублирует набор.
    const down = await createMigrator(db).migrateTo('0036_tasks')
    expect(down.error).toBeUndefined()
    await migrateToLatest(db)
    expect(await typesOf(empty.id)).toHaveLength(OWNER_STARTER.length)
    expect(await typesOf(own.id)).toHaveLength(1)
  })
})
