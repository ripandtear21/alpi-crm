import { randomInt, randomUUID } from 'node:crypto'
import { type Database, withProject } from '@alpi/db'
import {
  type ApiKeyWithSecret,
  type FieldGroupSummary,
  fullPermissions,
  IDEMPOTENT_REPLAYED_HEADER,
  type ProblemDetails,
  type RolePermissions,
  type RoleSummary,
} from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, type KyselyPlugin, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { accessGuard } from '../auth/access-guard.ts'
import { apiKeyAuth, apiKeyRoute } from '../middleware/api-key.ts'
import { requirePermission } from '../middleware/permissions.ts'
import { projectContext } from '../middleware/project-context.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type RequestOptions,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { idempotency } from './idempotency.ts'

// Повтор по Idempotency-Key после смены прав (тикет crm-integrations-api/23) на настоящем
// PostgreSQL: сохранённый ответ 2xx — только автору, у которого сейчас не меньше прав, чем при
// первом запросе. Запросы — настоящие (создание сделки), права меняет администратор через API
// ролей. Имена и телефоны — выдуманные.

type Author = {
  /** Запрос от имени автора к приложению API. */
  api(method: Method, path: string, options?: RequestOptions): Promise<Response>
  /** Тот же автор — к проверочному набору маршрутов. */
  call(target: Target, method: Method, path: string, options?: RequestOptions): Promise<Response>
  /** Роль автора, созданная тестом. */
  roleId: string
}

/** Права роли теста: сделки и контакты целиком, охват «все». */
function dealer(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const full = fullPermissions()
  const permissions: RolePermissions = {
    ...full,
    actions: {
      ...(Object.fromEntries(
        Object.keys(full.actions).map((r) => [r, []]),
      ) as unknown as RolePermissions['actions']),
      deals: ['view', 'create', 'edit'],
      contacts: ['view', 'create', 'edit'],
    },
    standalone: ['transfer_deals'],
  }
  change(permissions)
  return permissions
}

describe('повтор по Idempotency-Key и права автора', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let otherProject: string
  let pipelineId: string

  async function createPipeline(projectId: string): Promise<string> {
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `p${randomUUID().slice(0, 8)}`,
        name: `Воронка ${randomUUID()}`,
        position: randomInt(1e6),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: id, name: 'Новий', position: 1 })
      .execute()
    return id
  }

  async function createRole(permissions: RolePermissions): Promise<string> {
    const res = await admin.api('POST', '/roles', {
      project,
      body: { name: `Роль ${randomUUID()}`, permissions },
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as RoleSummary).id
  }

  async function setPermissions(roleId: string, permissions: RolePermissions) {
    const res = await admin.api('PUT', `/roles/${roleId}`, { project, body: { permissions } })
    expect(res.status).toBe(200)
  }

  async function adminRoleId(): Promise<string> {
    const { id } = await h.owner
      .selectFrom('role')
      .select('id')
      .where('project_id', '=', project)
      .where('is_admin', '=', true)
      .executeTakeFirstOrThrow()
    return id
  }

  async function sessionAuthor(
    permissions: RolePermissions,
  ): Promise<Author & { user: SignedInUser }> {
    const user = await h.signIn()
    const roleId = await createRole(permissions)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: user.id, role_id: roleId })
      .execute()
    return {
      user,
      roleId,
      api: (method, path, options = {}) => user.api(method, path, { project, ...options }),
      call: (target, method, path, options = {}) =>
        user.call(target, method, path, { project, ...options }),
    }
  }

  async function keyAuthor(permissions: RolePermissions): Promise<Author & { keyId: string }> {
    const roleId = await createRole(permissions)
    const res = await admin.api('POST', '/v1/api-keys', {
      project,
      body: { name: `Автоматизація ${randomUUID()}`, roleId },
    })
    expect(res.status).toBe(201)
    const { secret, key } = (await res.json()) as ApiKeyWithSecret
    const call: Author['call'] = async (target, method, path, options = {}) =>
      target.request(`${ORIGIN}${path}`, {
        method,
        headers: {
          origin: ORIGIN,
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
          ...options.headers,
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      })
    return {
      keyId: key.id,
      roleId,
      call,
      api: (method, path, options) => call(h.app, method, path, options),
    }
  }

  /** Создание сделки с одним и тем же значением Idempotency-Key: вызов — запрос или повтор. */
  function dealRequest(author: Author) {
    const key = randomUUID()
    const body = {
      title: `Угода ${randomUUID()}`,
      pipelineId,
      contact: { firstName: `Вигаданий ${randomUUID()}` },
    }
    return {
      key,
      body,
      send: () => author.api('POST', '/v1/deals', { body, headers: { 'Idempotency-Key': key } }),
      deals: () =>
        h.owner.selectFrom('deal').select('id').where('title', '=', body.title).execute(),
      record: () =>
        h.owner
          .selectFrom('idempotency_record')
          .selectAll()
          .where('key', '=', key)
          .executeTakeFirstOrThrow(),
    }
  }

  async function expectReplay(res: Response, saved: string) {
    expect(res.status).toBe(201)
    expect(res.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true')
    expect(await res.text()).toBe(saved)
  }

  /** 403 с обычным кодом и ничего больше: ни заголовка повтора, ни данных первого ответа. */
  async function expectDenied(res: Response) {
    expect(res.status).toBe(403)
    expect(res.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBeNull()
    const body = (await res.json()) as ProblemDetails
    expect(Object.keys(body).sort()).toEqual(['code', 'status', 'title', 'type'])
    expect(body.code).toBe('PERMISSION_DENIED')
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_idempotency_access')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Права повтору')).id
    otherProject = (await h.createProject(admin, 'Інший проєкт')).id
    pipelineId = await createPipeline(project)
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe.each([
    ['сессия', (p: RolePermissions) => sessionAuthor(p) as Promise<Author>],
    ['ключ API', (p: RolePermissions) => keyAuthor(p) as Promise<Author>],
  ])('%s', (_name, createAuthor) => {
    it('право забрали — 403 без данных первого ответа, вторая сделка не создана, запись цела; право вернули — сохранённый ответ', async () => {
      const author = await createAuthor(dealer())
      const request = dealRequest(author)
      const first = await request.send()
      expect(first.status).toBe(201)
      const saved = await first.text()
      const record = await request.record()

      await setPermissions(
        author.roleId,
        dealer((p) => {
          p.actions.deals = []
        }),
      )
      await expectDenied(await request.send())
      await expectDenied(await request.send())
      expect(await request.deals()).toHaveLength(1)
      expect(await request.record()).toEqual(record)

      await setPermissions(author.roleId, dealer())
      await expectReplay(await request.send(), saved)
      expect(await request.deals()).toHaveLength(1)
    })

    it('охват сузили с «все» до «свои» — 403; права прежние или шире — сохранённый ответ', async () => {
      const author = await createAuthor(dealer())
      const request = dealRequest(author)
      const saved = await (await request.send()).text()
      await expectReplay(await request.send(), saved)

      await setPermissions(
        author.roleId,
        dealer((p) => {
          p.scopes.deals = { read: 'own', write: 'own' }
        }),
      )
      await expectDenied(await request.send())

      await setPermissions(
        author.roleId,
        dealer((p) => {
          p.actions.tasks = ['view', 'create']
          p.actions.deals = ['view', 'create', 'edit', 'delete']
          p.standalone = ['export', 'transfer_deals']
        }),
      )
      await expectReplay(await request.send(), saved)
      expect(await request.deals()).toHaveLength(1)
    })
  })

  it('каждое право сравнивается отдельно: действие, охват чтения, охват изменения, отдельное право, группа полей', async () => {
    const groupRes = await admin.api('POST', '/v1/field-groups', {
      project,
      body: { entity: 'deal', nameUk: `Група ${randomUUID()}` },
    })
    expect(groupRes.status).toBe(201)
    const group = (await groupRes.json()) as FieldGroupSummary

    const start = dealer((p) => {
      p.scopes.deals = { read: 'team', write: 'team' }
    })
    const author = await keyAuthor(start)
    const request = dealRequest(author)
    const first = await request.send()
    expect(first.status).toBe(201)
    const saved = await first.text()

    const from = (change: (p: RolePermissions) => void) => {
      const permissions = structuredClone(start)
      change(permissions)
      return permissions
    }
    const less: [string, RolePermissions][] = [
      [
        'действие с другой частью',
        from((p) => {
          p.actions.contacts = ['view', 'create']
        }),
      ],
      [
        'охват чтения',
        from((p) => {
          p.scopes.deals.read = 'own'
        }),
      ],
      [
        'охват изменения',
        from((p) => {
          p.scopes.deals.write = 'own'
        }),
      ],
      [
        'чтение шире, изменение уже',
        from((p) => {
          p.scopes.deals = { read: 'all', write: 'own' }
        }),
      ],
      [
        'охват контактов',
        from((p) => {
          p.scopes.contacts.read = 'team'
        }),
      ],
      [
        'отдельное право',
        from((p) => {
          p.standalone = ['export']
        }),
      ],
      // У роли не было записи о группе (по умолчанию «изменять»), теперь — скрыта или чтение.
      [
        'группа полей скрыта',
        from((p) => {
          p.fieldGroups = { [group.id]: 'hidden' }
        }),
      ],
      [
        'группа полей для чтения',
        from((p) => {
          p.fieldGroups = { [group.id]: 'read' }
        }),
      ],
    ]
    for (const [name, permissions] of less) {
      await setPermissions(author.roleId, permissions)
      const res = await request.send()
      expect(res.status, name).toBe(403)
      await expectDenied(res)
    }
    const enough: RolePermissions[] = [
      from((p) => {
        p.scopes.deals.read = 'all'
      }),
      from((p) => {
        p.scopes.deals.write = 'all'
      }),
      from((p) => {
        p.fieldGroups = { [group.id]: 'edit' }
      }),
      start,
    ]
    for (const permissions of enough) {
      await setPermissions(author.roleId, permissions)
      await expectReplay(await request.send(), saved)
    }
    expect(await request.deals()).toHaveLength(1)
  })

  it('доступ к группе полей, записанный при первом запросе: сузили — 403, раскрыли — сохранённый ответ', async () => {
    const groupRes = await admin.api('POST', '/v1/field-groups', {
      project,
      body: { entity: 'deal', nameUk: `Група ${randomUUID()}` },
    })
    const group = (await groupRes.json()) as FieldGroupSummary
    const withGroup = (access: 'edit' | 'read' | 'hidden') =>
      dealer((p) => {
        p.fieldGroups = { [group.id]: access }
      })
    const author = await sessionAuthor(withGroup('read'))
    const request = dealRequest(author)
    const saved = await (await request.send()).text()

    await setPermissions(author.roleId, withGroup('hidden'))
    await expectDenied(await request.send())
    await setPermissions(author.roleId, withGroup('edit'))
    await expectReplay(await request.send(), saved)
  })

  it('роль администратора: снята — 403 даже при всех правах каталога, возвращена — сохранённый ответ; другая роль с теми же правами — сохранённый ответ', async () => {
    const author = await sessionAuthor(dealer())
    const assign = (roleId: string) =>
      h.owner
        .updateTable('project_member')
        .set({ role_id: roleId })
        .where('project_id', '=', project)
        .where('user_id', '=', author.user.id)
        .execute()

    const byRole = dealRequest(author)
    const savedByRole = await (await byRole.send()).text()
    await assign(await createRole(dealer()))
    await expectReplay(await byRole.send(), savedByRole)

    await assign(await adminRoleId())
    await expectReplay(await byRole.send(), savedByRole)
    const byAdmin = dealRequest(author)
    const savedByAdmin = await (await byAdmin.send()).text()
    await assign(await createRole(fullPermissions()))
    await expectDenied(await byAdmin.send())
    await assign(await adminRoleId())
    await expectReplay(await byAdmin.send(), savedByAdmin)
    expect(await byAdmin.deals()).toHaveLength(1)
  })

  it.each([
    ['прав нет (запись до миграции 0063)', null],
    ['права не подходят к каталогу', { isAdmin: false, permissions: { actions: { нет: [] } } }],
    ['описание неизвестного вида', { version: 2 }],
  ])(
    'запись, где %s, — 403 и роли с правами, и администратору; запрос не выполняется заново',
    async (_name, stored) => {
      const author = await sessionAuthor(dealer())
      for (const who of [author, { ...author, api: adminApi }]) {
        const request = dealRequest(who)
        expect((await request.send()).status).toBe(201)
        await h.owner
          .updateTable('idempotency_record')
          .set({ author_access: stored === null ? null : JSON.stringify(stored) })
          .where('key', '=', request.key)
          .execute()
        const record = await request.record()
        await expectDenied(await request.send())
        expect(await request.deals()).toHaveLength(1)
        expect(await request.record()).toEqual(record)
      }
    },
  )

  const adminApi: Author['api'] = (method, path, options = {}) =>
    admin.api(method, path, { project, ...options })

  it('ответ 4xx повторяется и после того, как права забрали; другой запрос с тем же значением — 422 без данных', async () => {
    const author = await keyAuthor(dealer())
    const key = randomUUID()
    const refused = (title: string) =>
      author.api('POST', '/v1/deals', {
        body: { title, pipelineId },
        headers: { 'Idempotency-Key': key },
      })
    const first = await refused('')
    expect(first.status).toBe(400)
    const saved = await first.text()
    const request = dealRequest(author)
    expect((await request.send()).status).toBe(201)

    await setPermissions(
      author.roleId,
      dealer((p) => {
        p.actions.deals = []
      }),
    )
    const again = await refused('')
    expect(again.status).toBe(400)
    expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true')
    expect(await again.text()).toBe(saved)

    const other = await author.api('POST', '/v1/deals', {
      body: { ...request.body, title: 'Інша' },
      headers: { 'Idempotency-Key': request.key },
    })
    expect(other.status).toBe(422)
    const problem = (await other.json()) as ProblemDetails
    expect(Object.keys(problem).sort()).toEqual(['code', 'status', 'title', 'type'])
    expect(problem.code).toBe('IDEMPOTENCY_KEY_REUSED')
  })

  it('параллельный повтор ждёт первого и проверяет права после ожидания: их забрали — 403', async () => {
    const author = await sessionAuthor(dealer())
    const key = randomUUID()
    let calls = 0
    let entered = () => {}
    let release = () => {}
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const probe = probeApp(h.appDb, async () => {
      calls += 1
      entered()
      await gate
    })
    const send = () =>
      author.call(probe, 'POST', '/probe', {
        body: { a: 1 },
        headers: { 'Idempotency-Key': key },
      })
    const first = send()
    let second: Promise<Response> | undefined
    try {
      await started
      second = send()
      await expect
        .poll(
          async () => {
            const { rows } = await sql<{ n: string }>`
              select count(*) as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
                and query like '%idempotency_record%'
            `.execute(h.owner)
            return Number(rows[0]?.n)
          },
          { timeout: 8000, interval: 20 },
        )
        .toBe(1)
      await setPermissions(
        author.roleId,
        dealer((p) => {
          p.actions.deals = ['view']
        }),
      )
    } finally {
      release()
    }
    expect((await first).status).toBe(201)
    await expectDenied(await (second as Promise<Response>))
    expect(calls).toBe(1)
  })

  it('отозванный ключ — 401, удалённый и отключённый участник — 403 PROJECT_FORBIDDEN: до сохранённого ответа не доходят', async () => {
    const byKey = await keyAuthor(dealer())
    const keyRequest = dealRequest(byKey)
    expect((await keyRequest.send()).status).toBe(201)
    const revoke = await admin.api('POST', `/v1/api-keys/${byKey.keyId}/revoke`, { project })
    expect(revoke.status).toBe(200)
    const revoked = await keyRequest.send()
    expect(revoked.status).toBe(401)
    expect(((await revoked.json()) as ProblemDetails).code).toBe('API_KEY_INVALID')

    const removed = await sessionAuthor(dealer())
    const disabled = await sessionAuthor(dealer())
    for (const { user, ...author } of [removed, disabled]) {
      const request = dealRequest(author)
      expect((await request.send()).status).toBe(201)
      if (user === removed.user) {
        // Участника с записями база не удаляет: сначала его записи передают другому.
        for (const table of ['deal', 'contact'] as const) {
          await h.owner
            .updateTable(table)
            .set({ owner_id: admin.id })
            .where('owner_id', '=', user.id)
            .execute()
        }
        await h.owner.deleteFrom('project_member').where('user_id', '=', user.id).execute()
      } else {
        await h.owner
          .updateTable('project_member')
          .set({ disabled_at: new Date() })
          .where('user_id', '=', user.id)
          .execute()
      }
      const res = await request.send()
      expect(res.status).toBe(403)
      const text = await res.text()
      expect((JSON.parse(text) as ProblemDetails).code).toBe('PROJECT_FORBIDDEN')
      expect(text).not.toContain(request.body.title)
      expect(await request.deals()).toHaveLength(1)
    }
  })

  it('запись другого автора и другого проекта не видна: то же значение — свой запрос, права и ответ — свои', async () => {
    const first = await sessionAuthor(dealer())
    const request = dealRequest(first)
    expect((await request.send()).status).toBe(201)

    // Автор без прав с тем же значением и телом — обычный отказ, а не чужая запись.
    const stranger = await keyAuthor(
      dealer((p) => {
        p.actions.deals = ['view']
      }),
    )
    await expectDenied(
      await stranger.api('POST', '/v1/deals', {
        body: request.body,
        headers: { 'Idempotency-Key': request.key },
      }),
    )
    expect(await request.deals()).toHaveLength(1)

    const visible = (projectId: string) =>
      withProject(h.appDb, projectId, (trx) =>
        trx
          .selectFrom('idempotency_record')
          .select(['author_type', 'author_access'])
          .where('key', '=', request.key)
          .orderBy('author_type')
          .execute(),
      )
    expect(await visible(otherProject)).toEqual([])
    expect(await visible(project)).toEqual([
      // Отказ 403 прав не хранит: он повторяется как есть.
      { author_type: 'api_key', author_access: null },
      { author_type: 'user', author_access: { isAdmin: false, permissions: dealer() } },
    ])
    const updated = await withProject(h.appDb, otherProject, (trx) =>
      trx
        .updateTable('idempotency_record')
        .set({ author_access: JSON.stringify({ isAdmin: false }) })
        .where('key', '=', request.key)
        .executeTakeFirst(),
    )
    expect(updated.numUpdatedRows).toBe(0n)
  })

  it('роль читается один раз за первый запрос, как без заголовка, и один раз за повтор', async () => {
    const author = await keyAuthor(dealer())
    let roleReads = 0
    const counter: KyselyPlugin = {
      transformQuery({ node }) {
        if (JSON.stringify(node).includes('"name":"role"')) roleReads += 1
        return node
      },
      transformResult: ({ result }) => Promise.resolve(result),
    }
    const probe = probeApp(h.appDb.withPlugin(counter))
    const count = async (headers: Record<string, string>) => {
      roleReads = 0
      const res = await author.call(probe, 'POST', '/probe', { body: { a: 1 }, headers })
      expect(res.status).toBe(201)
      return roleReads
    }
    const plain = await count({})
    expect(plain).toBeGreaterThan(0)
    const header = { 'Idempotency-Key': randomUUID() }
    expect(await count(header)).toBe(plain)
    expect(await count(header)).toBe(plain)
  })

  /** Проверочный маршрут с правом «создавать сделки» за настоящими слоями. */
  function probeApp(db: Kysely<Database>, work: () => Promise<void> = async () => {}): Target {
    const guard = accessGuard(h.auth)
    return new Hono()
      .use('*', apiKeyAuth(db, h.auth))
      .use('*', (c, next) => (c.get('apiKey' as never) ? next() : guard(c as never, next)))
      .use('*', projectContext(db))
      .use('*', idempotency())
      .post('/probe', apiKeyRoute, requirePermission('deals', 'create'), async (c) => {
        await work()
        return c.json({ n: randomInt(1e9) }, 201)
      })
  }
})
