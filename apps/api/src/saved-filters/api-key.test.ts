import { randomUUID } from 'node:crypto'
import {
  type FilterGroup,
  fullPermissions,
  IDEMPOTENT_REPLAYED_HEADER,
  type RolePermissions,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// API /v1/filters по ключу API (тикет crm-filters/04; .scratch/crm-filters/spec.md, «Ключ API и
// видимость») на настоящем PostgreSQL, API ходит ролью приложения: ключ видит фильтры проекта и
// свои, но не личные и командные фильтры пользователей; создаёт, меняет и удаляет свои; фильтр
// проекта — только с «общими фильтрами» и охватом сделок «все»; команды у ключа нет; «я» в
// условиях ключа — 400; без права «смотреть» список — 403; «Обране» и закреплённые ключу
// закрыты; изменение фильтра ключа — в журнале с автором-ключом. Имена — выдуманные.

const OPEN: FilterGroup = { and: [{ field: 'status', op: 'eq', value: 'open' }] }

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

describe('API /v1/filters по ключу API', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let teamlead: SignedInUser
  let manager: SignedInUser
  let projectA: string
  /** Права «общие фильтры» и охват сделок «все». */
  let full: KeyClient
  /** Без «общих фильтров». */
  let plain: KeyClient
  /** «Общие фильтры», но охват сделок «команда». */
  let teamScope: KeyClient
  /** Без права «смотреть» сделки. */
  let blind: KeyClient
  let userPersonal: SavedFilterResponse
  let userTeam: SavedFilterResponse
  let userProject: SavedFilterResponse
  /** Команда тимлида и менеджера. */
  let teamId: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  const create = (client: Pick<KeyClient, 'api'>, body: Record<string, unknown>) =>
    client.api('POST', '/v1/filters', { body: { type: 'deals', conditions: OPEN, ...body } })

  const ids = async (client: KeyClient, type = 'deals') =>
    (await json<SavedFilterResponse[]>(await client.api('GET', `/v1/filters?type=${type}`))).map(
      (f) => f.id,
    )

  const userCreate = async (user: SignedInUser, body: Record<string, unknown>) =>
    json<SavedFilterResponse>(
      await user.api('POST', '/v1/filters', {
        project: projectA,
        body: { type: 'deals', conditions: OPEN, ...body },
      }),
      201,
    )

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_saved_filters_api_key')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Фільтри ключем')).id
    teamlead = await h.signIn()
    manager = await h.signIn()
    await h.addMember(projectA, teamlead.id, 'teamlead')
    await h.addMember(projectA, manager.id, 'manager')
    teamId = await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Команда ключа', lead_user_id: teamlead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values(
          [teamlead.id, manager.id].map((userId) => ({
            project_id: projectA,
            team_id: team.id,
            user_id: userId,
          })),
        )
        .execute()
      return team.id
    })
    const key = async (p: RolePermissions) =>
      createApiKey(h, admin, projectA, await createRole(h, projectA, p))
    full = await key(permissions())
    plain = await key(
      permissions((p) => {
        p.standalone = p.standalone.filter((s) => s !== 'shared_filters')
      }),
    )
    teamScope = await key(
      permissions((p) => {
        p.scopes.deals = { read: 'team', write: 'team' }
      }),
    )
    blind = await key(
      permissions((p) => {
        p.actions.deals = []
      }),
    )
    userPersonal = await userCreate(manager, {
      name: 'Особистий менеджера',
      visibility: 'personal',
    })
    userTeam = await userCreate(teamlead, { name: 'Командний', visibility: 'team' })
    userProject = await userCreate(admin, { name: 'Проєктний', visibility: 'project' })
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('ключ видит фильтры проекта и свои; личные и командные фильтры пользователей — нет', async () => {
    const own = await json<SavedFilterResponse>(
      await create(full, { name: 'Особистий ключа', visibility: 'personal' }),
      201,
    )
    expect(own).toMatchObject({
      visibility: 'personal',
      ownerId: null,
      apiKeyId: full.id,
      teamId: null,
      canEdit: true,
      conditions: OPEN,
    })
    // У ключа нет «Обране» и закреплённых — и полей нет.
    expect(own).not.toHaveProperty('favorite')
    expect(own).not.toHaveProperty('pinned')

    const seen = await ids(full)
    expect(seen).toEqual(expect.arrayContaining([own.id, userProject.id]))
    expect(seen).not.toContain(userPersonal.id)
    expect(seen).not.toContain(userTeam.id)
    for (const id of [userPersonal.id, userTeam.id]) {
      const res = await full.api('GET', `/v1/filters/${id}`)
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
    }
    // Личный фильтр ключа не видят ни другой ключ, ни пользователи проекта, даже администратор.
    expect(await ids(plain)).not.toContain(own.id)
    expect((await plain.api('GET', `/v1/filters/${own.id}`)).status).toBe(404)
    const adminList = await json<SavedFilterResponse[]>(
      await admin.api('GET', '/v1/filters?type=deals', { project: projectA }),
    )
    expect(adminList.map((f) => f.id)).not.toContain(own.id)
  })

  it('ключ с ролью администратора — по-прежнему только фильтры проекта и свои (решение «в» касается пользователей, crm-filters/31)', async () => {
    const adminRole = await h.owner
      .selectFrom('role')
      .select('id')
      .where('project_id', '=', projectA)
      .where('is_admin', '=', true)
      .executeTakeFirstOrThrow()
    const adminKey = await createApiKey(h, admin, projectA, adminRole.id)
    const seen = await ids(adminKey)
    expect(seen).toContain(userProject.id)
    expect(seen).not.toContain(userPersonal.id)
    expect(seen).not.toContain(userTeam.id)
    for (const id of [userPersonal.id, userTeam.id]) {
      expect((await adminKey.api('GET', `/v1/filters/${id}`)).status).toBe(404)
      expect((await adminKey.api('GET', `/v1/deals?filter_id=${id}`)).status).toBe(404)
    }
  })

  it('ключ меняет и удаляет свой фильтр; чужой фильтр проекта — 403', async () => {
    const own = await json<SavedFilterResponse>(
      await create(plain, { name: 'Для зміни', visibility: 'personal' }),
      201,
    )
    const changed = await json<SavedFilterResponse>(
      await plain.api('PATCH', `/v1/filters/${own.id}`, { body: { name: 'Змінений ключем' } }),
    )
    expect(changed).toMatchObject({
      name: 'Змінений ключем',
      updatedBy: null,
      updatedByApiKeyId: plain.id,
    })
    // Другой ключ чужой личный фильтр не видит.
    expect(
      (await full.api('PATCH', `/v1/filters/${own.id}`, { body: { name: 'Чужий' } })).status,
    ).toBe(404)
    const foreign = await full.api('PATCH', `/v1/filters/${userProject.id}`, {
      body: { name: 'Не мій' },
    })
    expect(foreign.status).toBe(403)
    expect(await problemOf(foreign)).toEqual({ code: 'PERMISSION_DENIED' })
    expect((await full.api('DELETE', `/v1/filters/${userProject.id}`)).status).toBe(403)
    expect((await plain.api('DELETE', `/v1/filters/${own.id}`)).status).toBe(204)
    expect((await plain.api('GET', `/v1/filters/${own.id}`)).status).toBe(404)
  })

  it('фильтр проекта — только с «общими фильтрами» и охватом сделок «все»; команда — 422 NO_TEAM', async () => {
    for (const client of [plain, teamScope]) {
      const res = await create(client, { name: 'Проєкт ключем', visibility: 'project' })
      expect(res.status).toBe(403)
      expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
    }
    const shared = await json<SavedFilterResponse>(
      await create(full, { name: 'Проєкт від ключа', visibility: 'project' }),
      201,
    )
    expect(shared).toMatchObject({ visibility: 'project', apiKeyId: full.id })
    // Фильтр ключа с видимостью «проект» видят пользователи и другие ключи.
    const managerList = await json<SavedFilterResponse[]>(
      await manager.api('GET', '/v1/filters?type=deals', { project: projectA }),
    )
    expect(managerList.find((f) => f.id === shared.id)).toMatchObject({ canEdit: false })
    expect(await ids(plain)).toContain(shared.id)

    const team = await create(full, { name: 'Команда ключем', visibility: 'team' })
    expect(team.status).toBe(422)
    expect(await problemOf(team)).toMatchObject({ code: 'NO_TEAM' })
    // Свой личный фильтр ключ без прав тоже не делает общим.
    const own = await json<SavedFilterResponse>(
      await create(plain, { name: 'Особистий plain', visibility: 'personal' }),
      201,
    )
    expect(
      (await plain.api('PATCH', `/v1/filters/${own.id}`, { body: { visibility: 'project' } }))
        .status,
    ).toBe(403)
    expect(
      (await full.api('PATCH', `/v1/filters/${shared.id}`, { body: { visibility: 'team' } }))
        .status,
    ).toBe(422)
  })

  it('фильтр ключа не становится командным и у администратора-пользователя — 422 NO_TEAM, не 500', async () => {
    const shared = await json<SavedFilterResponse>(
      await create(full, { name: 'Ключ для адміна', visibility: 'project' }),
      201,
    )
    // Администратор вправе выбрать любую команду проекта: отказ — только из-за владельца-ключа.
    for (const body of [{ visibility: 'team', teamId }, { visibility: 'team' }]) {
      const res = await admin.api('PATCH', `/v1/filters/${shared.id}`, { project: projectA, body })
      expect(res.status, JSON.stringify(body)).toBe(422)
      expect(await problemOf(res)).toMatchObject({
        code: 'NO_TEAM',
        details: { path: 'visibility' },
      })
    }
    const row = await h.owner
      .selectFrom('saved_filter')
      .select(['visibility', 'team_id'])
      .where('id', '=', shared.id)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ visibility: 'project', team_id: null })
    // Остальные изменения администратора у фильтра ключа проходят.
    expect(
      (
        await admin.api('PATCH', `/v1/filters/${shared.id}`, {
          project: projectA,
          body: { visibility: 'personal' },
        })
      ).status,
    ).toBe(200)
  })

  it('условие с «я» у ключа — 400 INVALID_FILTER', async () => {
    const res = await create(full, {
      name: 'Мої угоди',
      visibility: 'personal',
      conditions: { and: [{ field: 'owner', op: 'eq', value: 'me' }] },
    })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toMatchObject({ code: 'INVALID_FILTER' })
    const own = await json<SavedFilterResponse>(
      await create(full, { name: 'Без мене', visibility: 'personal' }),
      201,
    )
    const patch = await full.api('PATCH', `/v1/filters/${own.id}`, {
      body: { conditions: { and: [{ field: 'owner', op: 'in', value: ['me'] }] } },
    })
    expect(patch.status).toBe(400)
  })

  it('без права «смотреть» список сущности — 403', async () => {
    const list = await blind.api('GET', '/v1/filters?type=deals')
    expect(list.status).toBe(403)
    expect(await problemOf(list)).toEqual({ code: 'PERMISSION_DENIED' })
    expect((await create(blind, { name: 'Сліпий', visibility: 'personal' })).status).toBe(403)
    // Видимый ключу фильтр сделок (проекта) — тоже 403 на чтение, изменение и удаление.
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const res = await blind.api(method, `/v1/filters/${userProject.id}`, {
        ...(method === 'PATCH' ? { body: { name: 'Сліпий' } } : {}),
      })
      expect(res.status, method).toBe(403)
      expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
    }
    expect(
      (
        await h.owner
          .selectFrom('saved_filter')
          .select('name')
          .where('id', '=', userProject.id)
          .executeTakeFirstOrThrow()
      ).name,
    ).toBe('Проєктний')
    // Фильтры контактов этому ключу доступны: право смотреть контакты у него есть.
    expect((await blind.api('GET', '/v1/filters?type=contacts')).status).toBe(200)
  })

  it('фильтры задач — с правом «задачи: смотреть» (crm-filters/17)', async () => {
    const noTasks = await createApiKey(
      h,
      admin,
      projectA,
      await createRole(
        h,
        projectA,
        permissions((p) => {
          p.actions.tasks = []
        }),
      ),
    )
    const tasksFilter = {
      type: 'tasks',
      name: 'Задачі ключа',
      visibility: 'personal',
      conditions: { and: [{ field: 'done', op: 'eq', value: false }] },
    }
    const list = await noTasks.api('GET', '/v1/filters?type=tasks')
    expect(list.status).toBe(403)
    expect(await problemOf(list)).toEqual({ code: 'PERMISSION_DENIED' })
    expect((await noTasks.api('POST', '/v1/filters', { body: tasksFilter })).status).toBe(403)
    // Без права смотреть сделки фильтр задач сохраняется (условия по сделке тоже — они просто
    // не найдут ни одной сделки).
    const created = await blind.api('POST', '/v1/filters', { body: tasksFilter })
    expect(created.status).toBe(201)
  })

  it('повтор POST с тем же Idempotency-Key не создаёт второй фильтр', async () => {
    const headers = { 'Idempotency-Key': randomUUID() }
    const body = { type: 'deals', name: 'Ідемпотентний', visibility: 'personal', conditions: OPEN }
    const first = await json<SavedFilterResponse>(
      await full.api('POST', '/v1/filters', { body, headers }),
      201,
    )
    const again = await full.api('POST', '/v1/filters', { body, headers })
    expect(again.status).toBe(201)
    expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true')
    expect(((await again.json()) as SavedFilterResponse).id).toBe(first.id)
    const rows = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('name', '=', 'Ідемпотентний')
      .execute()
    expect(rows).toHaveLength(1)
  })

  it('«Обране» и закреплённые ключу закрыты — 403 API_KEY_NOT_ALLOWED', async () => {
    const calls: [string, string][] = [
      ['PUT', `/v1/filters/${userProject.id}/favorite`],
      ['DELETE', `/v1/filters/${userProject.id}/favorite`],
      ['PUT', `/v1/filters/${userProject.id}/pin`],
      ['DELETE', `/v1/filters/${userProject.id}/pin`],
      ['GET', '/v1/filter-favorites?type=deals'],
      ['PUT', `/v1/filter-favorites/users/${manager.id}`],
      ['DELETE', `/v1/filter-favorites/users/${manager.id}`],
      ['PUT', `/v1/filter-favorites/teams/${randomUUID()}`],
      ['DELETE', `/v1/filter-favorites/teams/${randomUUID()}`],
      ['GET', '/v1/filter-pins?type=deals'],
      ['PUT', '/v1/filter-pins/order?type=deals'],
    ]
    for (const [method, path] of calls) {
      const res = await full.api(method as 'GET', path, method === 'PUT' ? { body: {} } : {})
      expect(res.status, `${method} ${path}`).toBe(403)
      expect(await problemOf(res)).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
    }
  })

  it('журнал: создание, изменение и удаление фильтра ключа — с автором-ключом', async () => {
    const own = await json<SavedFilterResponse>(
      await create(plain, { name: 'Журнал ключа', visibility: 'personal' }),
      201,
    )
    await json<SavedFilterResponse>(
      await plain.api('PATCH', `/v1/filters/${own.id}`, { body: { name: 'Журнал ключа 2' } }),
    )
    expect((await plain.api('DELETE', `/v1/filters/${own.id}`)).status).toBe(204)
    const rows = await h.owner
      .selectFrom('audit_log')
      .select(['action', 'actor_id', 'actor_api_key_id'])
      .where('entity_type', '=', 'saved_filter')
      .where('entity_id', '=', own.id)
      .orderBy('occurred_at')
      .orderBy('id')
      .execute()
    expect(rows).toEqual([
      { action: 'saved_filter.created', actor_id: null, actor_api_key_id: plain.id },
      { action: 'saved_filter.updated', actor_id: null, actor_api_key_id: plain.id },
      { action: 'saved_filter.deleted', actor_id: null, actor_api_key_id: plain.id },
    ])
  })
})
