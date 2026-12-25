import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setPipedriveMirror } from '@alpi/db'
import { fullPermissions, type IntakeSourceWithKey } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { isMirrorReadOnlyPath, MIRROR_READ_ONLY_PREFIXES } from './mirror-mode.ts'

// Режим зеркала Pipedrive (тикет crm-pipedrive-sync/04, ADR 0008) на настоящем PostgreSQL: API
// ходит ролью приложения, флаг проекта ставит служебная роль (setPipedriveMirror), проверки
// базы — служебным подключением. Запросы — сессией администратора проекта и ключом API со всеми
// правами. Названия и имена — выдуманные.

/** Изменяющие методы маршрутов Hono (`app.routes`); `ALL` — промежуточные слои `use`. */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Маршруты записи, которые зеркало не закрывает, — явный список. Новый маршрут записи, которого
 * нет ни здесь, ни в MIRROR_READ_ONLY_PREFIXES, делает тест покрытия красным: его раздел нужно
 * отнести к одному из списков осознанно.
 */
const MIRROR_WRITABLE = new Set([
  // Вход и личные настройки — вне проекта.
  'POST /auth/*',
  'PUT /me/preferences',
  // Создание проекта — вне контекста проекта, только владелец системы.
  'POST /projects',
  // Настройки проекта (тикет crm-deals/25), роли, участники, команды — их готовят к переходу.
  'PUT /project/settings',
  'POST /roles',
  'PUT /roles/:id',
  'DELETE /roles/:id',
  'POST /members',
  'POST /members/new',
  'PUT /members/:userId/role',
  'PUT /members/:userId/team',
  'POST /members/:userId/teams',
  'PUT /members/:userId/accepts-new-deals',
  'POST /members/:userId/disable',
  'POST /members/:userId/enable',
  // Временный пароль перенесённому участнику — во время зеркала (тикет crm-pipedrive-sync/06, п. 6).
  'POST /members/:userId/temporary-password',
  // Сброс входа, имя и email (тикет crm-build/31): учётная запись — не данные Pipedrive.
  'POST /members/:userId/reset-sign-in',
  'PATCH /members/me',
  'PATCH /members/:userId',
  'POST /teams',
  'PUT /teams/:id',
  'DELETE /teams/:id',
  // Результаты задач и языки контакта (тикет crm-tasks/19): из Pipedrive они не приходят.
  'POST /v1/task-results',
  'PUT /v1/task-results/:id',
  'PUT /v1/task-results/order',
  'DELETE /v1/task-results/:id',
  'POST /v1/contact-languages',
  'PUT /v1/contact-languages/:id',
  'PUT /v1/contact-languages/order',
  'DELETE /v1/contact-languages/:id',
  // Валюты проекта (тикет crm-build/38): список — свой у CRM, как и результаты задач.
  'POST /v1/currencies',
  'PUT /v1/currencies/order',
  'PUT /v1/currencies/:code',
  'DELETE /v1/currencies/:code',
  // Сохранённые фильтры, «Обране», закреплённые.
  'POST /v1/filters',
  'PATCH /v1/filters/:id',
  'DELETE /v1/filters/:id',
  'PUT /v1/filters/:id/favorite',
  'DELETE /v1/filters/:id/favorite',
  'PUT /v1/filters/:id/pin',
  'DELETE /v1/filters/:id/pin',
  'PUT /v1/filter-favorites/all',
  'DELETE /v1/filter-favorites/all',
  'PUT /v1/filter-favorites/users/:userId',
  'DELETE /v1/filter-favorites/users/:userId',
  'PUT /v1/filter-favorites/teams/:teamId',
  'DELETE /v1/filter-favorites/teams/:teamId',
  'PUT /v1/filter-pins/order',
  // Уведомления и настройки вида.
  'POST /v1/notifications/read',
  'PUT /v1/notifications/settings',
  'PUT /v1/view-settings',
  'PUT /v1/view-settings/columns/:list{deals|contacts|organizations|tasks}',
  // Ключи API (кроме отката их изменений — он в списке зеркала).
  'POST /v1/api-keys',
  'POST /v1/api-keys/:id/reissue',
  'POST /v1/api-keys/:id/revoke',
  // Адреса вебхуков CRM и их доставки.
  'POST /v1/webhook-endpoints',
  'PATCH /v1/webhook-endpoints/:id',
  'DELETE /v1/webhook-endpoints/:id',
  'POST /v1/webhook-endpoints/:id/enable',
  'POST /v1/webhook-endpoints/:id/disable',
  'POST /v1/webhook-endpoints/:id/rotate-secret',
  'POST /v1/webhook-endpoints/:id/deliveries/:deliveryId/retry',
  'POST /v1/webhook-endpoints/:id/retry-failed',
  'POST /v1/webhook-endpoints/:id/catch-up',
  // Источники регистраций и их ключи.
  'POST /v1/intake-sources',
  'PATCH /v1/intake-sources/:id',
  'POST /v1/intake-sources/:id/reissue-key',
  'POST /v1/intake-sources/:id/disable',
  'POST /v1/intake-sources/:id/enable',
  // Проблема синхронизации (тикет crm-pipedrive-sync/42): саму сделку закрытие не меняет.
  'POST /v1/pipedrive-sync/issues/:id/close',
])

/** Приём регистраций: вне контекста проекта, отказ зеркала — в intake/auth.ts. */
const INTAKE_WRITES = new Set(['POST /intake/registrations', 'POST /intake/webinar-views'])

describe('список разделов зеркала', () => {
  it('префикс совпадает по границе сегмента, без учёта регистра и пустых сегментов', () => {
    expect(isMirrorReadOnlyPath('/v1/deals')).toBe(true)
    expect(isMirrorReadOnlyPath('/v1/deals/123/files')).toBe(true)
    expect(isMirrorReadOnlyPath('/v1/deals/')).toBe(true)
    expect(isMirrorReadOnlyPath('/v1//deals/1')).toBe(true)
    expect(isMirrorReadOnlyPath('/V1/Deals/1')).toBe(true)
    expect(isMirrorReadOnlyPath('/v1/api-keys/:id/undo/preview')).toBe(true)
    expect(isMirrorReadOnlyPath('/v1/api-keys/abc/undo')).toBe(true)
    expect(isMirrorReadOnlyPath('/v1/deals-x')).toBe(false)
    expect(isMirrorReadOnlyPath('/v1/api-keys')).toBe(false)
    expect(isMirrorReadOnlyPath('/v1/api-keys/abc/revoke')).toBe(false)
    expect(isMirrorReadOnlyPath('/v1/filters')).toBe(false)
    expect(isMirrorReadOnlyPath('/members/abc/role')).toBe(false)
  })

  it('каждый маршрут записи приложения — либо в списке зеркала, либо в явном списке разрешённых', () => {
    const app = createApp({ auth: {} as never, db: {} as never })
    const writes = [
      ...new Set(
        app.routes.filter((r) => WRITE_METHODS.has(r.method)).map((r) => `${r.method} ${r.path}`),
      ),
    ]
    const unclassified: string[] = []
    const both: string[] = []
    for (const route of writes) {
      if (INTAKE_WRITES.has(route)) continue
      const path = route.slice(route.indexOf(' ') + 1)
      const readOnly = isMirrorReadOnlyPath(path)
      const writable = MIRROR_WRITABLE.has(route)
      if (!readOnly && !writable) unclassified.push(route)
      if (readOnly && writable) both.push(route)
    }
    expect(unclassified).toEqual([])
    expect(both).toEqual([])
    // Разделы тикета закрыты: сделки, контакты, организации, задачи, заметки, файлы, товары и
    // товары сделок, воронки и этапы, поля и группы полей, корзина, массовые операции, откат
    // истории, слияния, передача сделок, «провести заново».
    for (const route of [
      'PATCH /v1/deals/:id',
      'POST /v1/contacts',
      'PATCH /v1/organizations/:id',
      'DELETE /v1/tasks/:id',
      'POST /v1/deals/:id/notes',
      'POST /v1/contacts/:id/files',
      'POST /v1/tasks/:id/files',
      'PUT /v1/products/:id',
      'POST /v1/deals/:id/products',
      'POST /v1/pipelines/:id/stages',
      'POST /v1/fields',
      'POST /v1/field-groups',
      'POST /v1/deals/:id/restore',
      'DELETE /v1/organizations/:id/permanent',
      'POST /v1/bulk-jobs',
      'POST /v1/history/operations/:id/undo',
      'POST /v1/api-keys/:id/undo',
      'POST /v1/deals/:id/merge',
      'POST /v1/merges/:id/undo',
      'POST /v1/members/:userId/transfer',
      'POST /v1/inbound/replay',
    ]) {
      expect(writes, route).toContain(route)
      expect(isMirrorReadOnlyPath(route.slice(route.indexOf(' ') + 1)), route).toBe(true)
    }
    // В явном списке нет устаревших строк: каждая — действующий маршрут.
    expect([...MIRROR_WRITABLE].filter((route) => !writes.includes(route))).toEqual([])
    expect(MIRROR_READ_ONLY_PREFIXES.length).toBeGreaterThan(0)
  })
})

/** Записи проекта, на которых идут запросы одного прогона. */
interface Fixture {
  deal: string
  /** Сделка в корзине: её восстанавливают. */
  trashed: string
  task: string
}

describe('режим зеркала Pipedrive', () => {
  let h: ApiHarness
  let app: Target
  let storageRoot: string
  let admin: SignedInUser
  /** Проект в зеркале и обычный проект. */
  let mirror: string
  let plain: string
  let mirrorKey: KeyClient
  let plainKey: KeyClient
  let mirrorFixture: Fixture
  let counter = 0

  /** Запрос сессией администратора к приложению теста. */
  const session = (project: string) => (method: Method, url: string, body?: unknown) =>
    admin.call(app, method, url, { project, ...(body === undefined ? {} : { body }) })
  /** Тот же запрос ключом API. */
  const byKey = (key: KeyClient) => (method: Method, url: string, body?: unknown) =>
    key.call(app, method, url, body === undefined ? {} : { body })

  async function json<T>(res: Response, status: number): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Воронка с одним этапом — служебным подключением. */
  async function createPipeline(projectId: string) {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `mirror${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: id, name: 'Перший', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { pipelineId: id, stageId: stage.id }
  }

  /** Сделка с новым контактом через API. */
  async function createDeal(projectId: string) {
    const send = session(projectId)
    const contact = await json<{ id: string }>(
      await send('POST', '/v1/contacts', { firstName: `Клієнт ${++counter}` }),
      201,
    )
    const deal = await json<{ id: string }>(
      await send('POST', '/v1/deals', {
        title: `Угода ${++counter}`,
        ...(await createPipeline(projectId)),
        contactId: contact.id,
      }),
      201,
    )
    return deal.id
  }

  /** Сделка, сделка в корзине и задача сделки — сессией, пока проект не в зеркале. */
  async function createFixture(projectId: string): Promise<Fixture> {
    const send = session(projectId)
    const deal = await createDeal(projectId)
    const trashed = await createDeal(projectId)
    expect((await send('DELETE', `/v1/deals/${trashed}`)).status).toBe(204)
    const type = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', projectId)
      .executeTakeFirstOrThrow()
    const task = await json<{ id: string }>(
      await send('POST', '/v1/tasks', { typeId: type.id, startDate: '2026-12-10', dealId: deal }),
      201,
    )
    return { deal, trashed, task: task.id }
  }

  /** Загрузка файла к сделке: тело — байты, не JSON. */
  function upload(client: Target, sendFile: (target: Target) => Promise<Response>) {
    const target: Target = {
      request: (input, init) => {
        const headers = new Headers(init.headers)
        headers.set('content-type', 'application/octet-stream')
        return client.request(input, { ...init, headers, body: 'вміст файлу' })
      },
    }
    return sendFile(target)
  }

  /** Запросы пункта «Done when»: изменение сделки, контакт, задача, файл, массовая, корзина. */
  function writes(f: Fixture) {
    return [
      {
        name: 'PATCH /v1/deals/:id',
        method: 'PATCH',
        url: `/v1/deals/${f.deal}`,
        body: { title: 'Змінена' },
      },
      {
        name: 'POST /v1/contacts',
        method: 'POST',
        url: '/v1/contacts',
        body: { firstName: 'Новий' },
      },
      { name: 'DELETE /v1/tasks/:id', method: 'DELETE', url: `/v1/tasks/${f.task}` },
      {
        name: 'файл сделки',
        method: 'POST',
        url: `/v1/deals/${f.deal}/files?name=mirror.txt`,
        file: true,
      },
      {
        name: 'массовая операция',
        method: 'POST',
        url: '/v1/bulk-jobs',
        body: { action: 'deals.archive', selection: { ids: [f.deal] } },
      },
      { name: 'восстановление из корзины', method: 'POST', url: `/v1/deals/${f.trashed}/restore` },
    ] as const satisfies readonly {
      name: string
      method: Method
      url: string
      body?: unknown
      file?: true
    }[]
  }

  type Write = ReturnType<typeof writes>[number]

  function sendWrite(w: Write, actor: { session: SignedInUser; project: string } | KeyClient) {
    if ('file' in w) {
      return upload(app, (target) =>
        'session' in actor
          ? actor.session.call(target, w.method, w.url, { project: actor.project })
          : actor.call(target, w.method, w.url),
      )
    }
    const body = 'body' in w ? w.body : undefined
    return 'session' in actor
      ? session(actor.project)(w.method, w.url, body)
      : byKey(actor)(w.method, w.url, body)
  }

  /** Всё, что запросы могли бы изменить в проекте, — служебным подключением. */
  async function snapshot(projectId: string) {
    const [deals, contacts, tasks, files, bulkJobs, audit, changes] = await Promise.all([
      h.owner
        .selectFrom('deal')
        .select(['id', 'title', 'updated_at', 'deleted_at', 'archived_at'])
        .where('project_id', '=', projectId)
        .orderBy('id')
        .execute(),
      h.owner.selectFrom('contact').select('id').where('project_id', '=', projectId).execute(),
      h.owner
        .selectFrom('task')
        .select(['id', 'deleted_at'])
        .where('project_id', '=', projectId)
        .orderBy('id')
        .execute(),
      h.owner.selectFrom('file').select('id').where('project_id', '=', projectId).execute(),
      h.owner.selectFrom('bulk_job').select('id').where('project_id', '=', projectId).execute(),
      h.owner.selectFrom('audit_log').select('id').where('project_id', '=', projectId).execute(),
      h.owner.selectFrom('change_log').select('id').where('project_id', '=', projectId).execute(),
    ])
    return {
      deals,
      contacts: contacts.length,
      tasks,
      files: files.length,
      bulkJobs: bulkJobs.length,
      audit: audit.length,
      changes: changes.length,
    }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_mirror_mode')
    storageRoot = await mkdtemp(path.join(tmpdir(), 'alpi-mirror-'))
    // Очередь не нужна: массовая операция только ставится, выполнять её тест не ждёт.
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      storage: localDiskStorage(storageRoot),
      bulk: { actions: new Map(DEAL_BULK_REGISTRY), enqueue: async () => {} },
    })
    admin = await h.signIn('owner')
    mirror = (await h.createProject(admin, 'Дзеркало')).id
    plain = (await h.createProject(admin, 'Звичайний')).id
    mirrorKey = await createApiKey(h, admin, mirror, await createRole(h, mirror, fullPermissions()))
    plainKey = await createApiKey(h, admin, plain, await createRole(h, plain, fullPermissions()))
    mirrorFixture = await createFixture(mirror)
    await setPipedriveMirror(h.owner, mirror, true)
  })

  afterAll(async () => {
    await h?.stop()
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true })
  })

  describe('проект в зеркале', () => {
    it('сессия администратора: запись в сделки, контакты, задачи, файлы, массовую операцию и корзину — 409, база не изменилась', async () => {
      const before = await snapshot(mirror)
      for (const w of writes(mirrorFixture)) {
        const res = await sendWrite(w, { session: admin, project: mirror })
        expect(res.status, w.name).toBe(409)
        expect(res.headers.get('content-type'), w.name).toContain('application/problem+json')
        expect(await problemOf(res), w.name).toEqual({ code: 'PROJECT_MIRROR_READ_ONLY' })
      }
      expect(await snapshot(mirror)).toEqual(before)
    })

    it('ключ API: изменение сделки, контакт и задача — 409; файл и корзина — тоже 409; массовая операция закрыта ключу при любой роли — 403; база не изменилась', async () => {
      const before = await snapshot(mirror)
      const answers: Record<string, unknown> = {}
      for (const w of writes(mirrorFixture)) {
        const res = await sendWrite(w, mirrorKey)
        answers[w.name] = { status: res.status, ...(await problemOf(res)) }
      }
      const mirrorRefusal = { status: 409, code: 'PROJECT_MIRROR_READ_ONLY' }
      // Маршрут без отметки apiKeyRoute отвечает ключу 403 раньше контекста проекта (api-key.ts):
      // и вне зеркала (тест «проект не в зеркале» ниже).
      const keyRefusal = { status: 403, code: 'API_KEY_NOT_ALLOWED' }
      expect(answers).toEqual({
        'PATCH /v1/deals/:id': mirrorRefusal,
        'POST /v1/contacts': mirrorRefusal,
        'DELETE /v1/tasks/:id': mirrorRefusal,
        'файл сделки': mirrorRefusal,
        'массовая операция': keyRefusal,
        'восстановление из корзины': mirrorRefusal,
      })
      expect(await snapshot(mirror)).toEqual(before)
    })

    it('обход пути не проходит: регистр, лишняя косая черта, кодирование', async () => {
      const send = session(mirror)
      const before = await snapshot(mirror)
      for (const url of [
        `/v1/deals/${mirrorFixture.deal}/`,
        `/v1//deals/${mirrorFixture.deal}`,
        `/v1/%64eals/${mirrorFixture.deal}`,
        `/V1/DEALS/${mirrorFixture.deal}`,
      ]) {
        const res = await send('PATCH', url, { title: 'Обхід' })
        expect([404, 409], url).toContain(res.status)
      }
      expect(await snapshot(mirror)).toEqual(before)
    })

    it('отказ не запоминается по Idempotency-Key: после выхода из зеркала тот же ключ проходит', async () => {
      const project = (await h.createProject(admin, 'Тимчасове дзеркало')).id
      const deal = await createDeal(project)
      await setPipedriveMirror(h.owner, project, true)
      const headers = { 'Idempotency-Key': `mirror-${++counter}` }
      const patch = () =>
        admin.call(app, 'PATCH', `/v1/deals/${deal}`, {
          project,
          body: { title: 'Після переходу' },
          headers,
        })
      expect((await patch()).status).toBe(409)
      await setPipedriveMirror(h.owner, project, false)
      expect((await patch()).status).toBe(200)
    })

    it('фильтр, роль участника и ключ API — изменяются; чтение разделов — 200', async () => {
      const send = session(mirror)
      const filter = await send('POST', '/v1/filters', {
        type: 'deals',
        name: 'Відкриті',
        visibility: 'personal',
        conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
      })
      expect(filter.status, await filter.clone().text()).toBe(201)

      const member = await h.signIn()
      await h.addMember(mirror, member.id, 'manager')
      const head = await h.owner
        .selectFrom('role')
        .select('id')
        .where('project_id', '=', mirror)
        .where('template_key', '=', 'head')
        .executeTakeFirstOrThrow()
      const role = await send('PUT', `/members/${member.id}/role`, { roleId: head.id })
      expect(role.status, await role.clone().text()).toBe(200)

      // createApiKey сам проверяет 201.
      await createApiKey(h, admin, mirror, await createRole(h, mirror, fullPermissions()))

      for (const url of [
        '/project',
        '/project/access',
        '/roles',
        '/members',
        '/teams',
        '/v1/deals',
        '/v1/deals/count',
        `/v1/deals/${mirrorFixture.deal}`,
        `/v1/deals/${mirrorFixture.deal}/notes`,
        `/v1/deals/${mirrorFixture.deal}/files`,
        `/v1/deals/${mirrorFixture.deal}/timeline`,
        '/v1/contacts',
        '/v1/organizations',
        '/v1/tasks',
        '/v1/products',
        '/v1/pipelines',
        '/v1/lost-reasons',
        '/v1/deal-labels',
        '/v1/task-types',
        '/v1/task-results',
        '/v1/contact-languages',
        '/v1/currencies',
        '/v1/fields?entity=deal',
        '/v1/field-groups?entity=deal',
        '/v1/trash?type=deal',
        '/v1/bulk-jobs',
        '/v1/history/operations',
        '/v1/duplicates?type=contact',
        '/v1/filters?type=deals',
        '/v1/api-keys',
        '/v1/webhook-endpoints',
        '/v1/intake-sources',
      ]) {
        const res = await send('GET', url)
        expect(res.status, `${url}: ${await res.clone().text()}`).toBe(200)
      }
    })

    it('регистрация и просмотр вебинара в источник проекта в зеркале — 409, во входящих нет строки; после выхода из зеркала — приняты', async () => {
      const project = (await h.createProject(admin, 'Дзеркало заявок')).id
      const { pipelineId } = await createPipeline(project)
      // Источник регистраций — раздел, который готовят к переходу: в зеркале создаётся.
      await setPipedriveMirror(h.owner, project, true)
      const source = await json<IntakeSourceWithKey>(
        await session(project)('POST', '/v1/intake-sources', { name: 'Лендінг', pipelineId }),
        201,
      )
      const intake = (url: string, body: unknown) =>
        app.request(`${ORIGIN}${url}`, {
          method: 'POST',
          headers: {
            origin: ORIGIN,
            authorization: `Bearer ${source.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        })
      const registration = {
        event_id: `mirror-${++counter}`,
        name: 'Вигадана Особа',
        email: `mirror-${counter}@example.test`,
        form: 'Вебінар',
      }
      const inbound = () =>
        h.owner
          .selectFrom('inbound_request')
          .select('id')
          .where('project_id', '=', project)
          .execute()
      const contacts = () =>
        h.owner.selectFrom('contact').select('id').where('project_id', '=', project).execute()

      const refused = await intake('/intake/registrations', registration)
      expect(refused.status).toBe(409)
      expect(await problemOf(refused)).toEqual({ code: 'PROJECT_MIRROR_READ_ONLY' })
      const webinar = await intake('/intake/webinar-views', {
        event_id: `mirror-view-${counter}`,
        email: registration.email,
        webinar: 'Вебінар',
      })
      expect(webinar.status).toBe(409)
      expect(await problemOf(webinar)).toEqual({ code: 'PROJECT_MIRROR_READ_ONLY' })
      expect(await inbound()).toEqual([])
      expect(await contacts()).toEqual([])
      // Неверный ключ — тот же 401, что вне зеркала: ответ не выдаёт режим проекта.
      const wrongKey = await app.request(`${ORIGIN}/intake/registrations`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          authorization: 'Bearer nope',
          'content-type': 'application/json',
        },
        body: JSON.stringify(registration),
      })
      expect(wrongKey.status).toBe(401)

      await setPipedriveMirror(h.owner, project, false)
      const accepted = await intake('/intake/registrations', registration)
      expect(accepted.status, await accepted.clone().text()).toBe(201)
      expect(await inbound()).toHaveLength(1)
    })

    it('GET /project отдаёт pipedriveMirror', async () => {
      const inMirror = await json<{ pipedriveMirror: boolean }>(
        await session(mirror)('GET', '/project'),
        200,
      )
      expect(inMirror.pipedriveMirror).toBe(true)
      const notInMirror = await json<{ pipedriveMirror: boolean }>(
        await session(plain)('GET', '/project'),
        200,
      )
      expect(notInMirror.pipedriveMirror).toBe(false)
    })
  })

  describe('проект не в зеркале', () => {
    async function runAll(send: (w: Write) => Promise<Response>, f: Fixture) {
      const statuses: Record<string, number> = {}
      for (const w of writes(f)) {
        const res = await send(w)
        statuses[w.name] = res.status
        expect(res.status, `${w.name}: ${await res.clone().text()}`).not.toBe(409)
      }
      return statuses
    }

    it('сессия администратора: те же запросы проходят', async () => {
      const f = await createFixture(plain)
      const statuses = await runAll((w) => sendWrite(w, { session: admin, project: plain }), f)
      expect(statuses).toEqual({
        'PATCH /v1/deals/:id': 200,
        'POST /v1/contacts': 201,
        'DELETE /v1/tasks/:id': 204,
        'файл сделки': 201,
        'массовая операция': 202,
        'восстановление из корзины': 200,
      })
    })

    it('ключ API: те же запросы проходят; массовая операция закрыта ключу и вне зеркала', async () => {
      const f = await createFixture(plain)
      const statuses = await runAll((w) => sendWrite(w, plainKey), f)
      expect(statuses).toEqual({
        'PATCH /v1/deals/:id': 200,
        'POST /v1/contacts': 201,
        'DELETE /v1/tasks/:id': 204,
        'файл сделки': 201,
        'массовая операция': 403,
        'восстановление из корзины': 200,
      })
    })
  })
})
