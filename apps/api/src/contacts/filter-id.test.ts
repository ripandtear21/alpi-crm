import {
  type FilterGroup,
  fullPermissions,
  type ListCount,
  type RolePermissions,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// `filter_id` в списках контактов и организаций (тикет crm-filters/05; .scratch/crm-filters/
// spec.md, «API») на настоящем PostgreSQL, API ходит ролью приложения: ключ получает страницу
// по сохранённому фильтру без `phone`/`email`/`name`, курсор проходит всю выдачу, контакт вне
// охвата роли в выдачу не попадает; экранные `/list` и `/count` берут тот же фильтр; чужой
// личный фильтр и фильтр другого проекта — 404, фильтр другой сущности — 422, «я» у ключа —
// 400. Имена и названия — выдуманные.

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

const UK: FilterGroup = { and: [{ field: 'language', op: 'eq', value: 'uk' }] }
const SCHOOLS: FilterGroup = { and: [{ field: 'name', op: 'contains', value: 'школа' }] }
const MINE: FilterGroup = { and: [{ field: 'createdBy', op: 'eq', value: 'me' }] }

interface Page {
  data: { id: string }[]
  next_cursor: string | null
  outOfScope?: unknown
  unavailableConditions?: number
}

describe('filter_id в списках контактов и организаций', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  /** Ключи проекта A: все права; охват контактов «свои». Ключ проекта B. */
  let full: KeyClient
  let ownKey: KeyClient
  let keyB: KeyClient
  let ukFilter: SavedFilterResponse
  let personal: SavedFilterResponse
  let dealsFilter: SavedFilterResponse
  let contactsMine: SavedFilterResponse
  let schoolsFilter: SavedFilterResponse
  let orgsMine: SavedFilterResponse
  let ukFilterB: SavedFilterResponse
  /** Контакты проекта A на украинском: созданные администратором, менеджером и ключом ownKey. */
  const uk = { admin: [] as string[], manager: '', key: '' }
  let ru: string
  /** Контакт менеджера на русском: в его охвате, но не в фильтре «Українською». */
  let ruManager: string
  let schools: string[]
  let otherOrganization: string
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const asAdmin = (path: string) => admin.api('GET', path, { project: projectA })
  const asManager = (path: string) => manager.api('GET', path, { project: projectA })
  const byKey = (key: KeyClient) => (path: string) => key.api('GET', path)

  /** Все страницы выдачи `path` (с `limit`), без повторов. */
  async function allPages(
    get: (path: string) => Promise<Response>,
    path: string,
    limit = 2,
  ): Promise<string[]> {
    const ids: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 100; page++) {
      const sep = path.includes('?') ? '&' : '?'
      const url = `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const body: Page = await json<Page>(await get(url))
      expect(body.data.length).toBeLessThanOrEqual(limit)
      ids.push(...body.data.map((d) => d.id))
      cursor = body.next_cursor
      if (cursor === null) break
    }
    expect(new Set(ids).size, 'повтор в выдаче курсора').toBe(ids.length)
    return ids
  }

  async function seedContact(
    projectId: string,
    language: 'uk' | 'ru',
    createdBy: string | null,
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: projectId,
        first_name: `Клієнт ${++counter}`,
        language,
        created_by: createdBy,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function seedOrganization(projectId: string, name: string): Promise<string> {
    const { id } = await h.owner
      .insertInto('organization')
      .values({ project_id: projectId, name })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createFilter(
    user: SignedInUser,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<SavedFilterResponse> {
    return json<SavedFilterResponse>(
      await user.api('POST', '/v1/filters', {
        project: projectId,
        body: { type: 'contacts', visibility: 'project', ...body },
      }),
      201,
    )
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_contacts_filter_id')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Контакти фільтром')).id
    projectB = (await h.createProject(admin, 'Інший проєкт')).id
    await h.addMember(projectA, manager.id, 'manager')

    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, permissions())
    ownKey = await key(
      projectA,
      permissions((p) => {
        p.scopes.contacts = { read: 'own', write: 'own' }
      }),
    )
    keyB = await key(projectB, permissions())

    for (let i = 0; i < 3; i++) uk.admin.push(await seedContact(projectA, 'uk', admin.id))
    uk.manager = await seedContact(projectA, 'uk', manager.id)
    ruManager = await seedContact(projectA, 'ru', manager.id)
    ru = await seedContact(projectA, 'ru', admin.id)
    const created = await json<{ id: string }>(
      await ownKey.api('POST', '/v1/contacts', {
        body: { firstName: 'Ключова', language: 'uk' },
      }),
      201,
    )
    uk.key = created.id
    await seedContact(projectB, 'uk', null)

    schools = [
      await seedOrganization(projectA, 'Перша школа'),
      await seedOrganization(projectA, 'Мовна школа'),
      await seedOrganization(projectA, 'Музична школа'),
    ]
    otherOrganization = await seedOrganization(projectA, 'Кав’ярня')
    await seedOrganization(projectB, 'Школа Б')

    ukFilter = await createFilter(admin, projectA, { name: 'Українською', conditions: UK })
    personal = await createFilter(manager, projectA, {
      name: 'Мої українською',
      visibility: 'personal',
      conditions: UK,
    })
    dealsFilter = await createFilter(admin, projectA, {
      type: 'deals',
      name: 'Програні',
      conditions: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
    })
    contactsMine = await createFilter(admin, projectA, { name: 'Мої контакти', conditions: MINE })
    schoolsFilter = await createFilter(admin, projectA, {
      type: 'organizations',
      name: 'Школи',
      conditions: SCHOOLS,
    })
    orgsMine = await createFilter(admin, projectA, {
      type: 'organizations',
      name: 'Мої організації',
      conditions: MINE,
    })
    ukFilterB = await createFilter(admin, projectB, { name: 'Українською Б', conditions: UK })
  })

  afterAll(async () => {
    await h?.stop()
  })

  const allUk = () => [...uk.admin, uk.manager, uk.key]

  describe('GET /v1/contacts?filter_id= ключом', () => {
    it('без phone и email отдаёт страницу курсора: все контакты фильтра, без повторов', async () => {
      const ids = await allPages(byKey(full), `/v1/contacts?filter_id=${ukFilter.id}`)
      // Новые сверху: контакт ключа создан последним.
      expect(ids).toEqual([uk.key, uk.manager, ...[...uk.admin].reverse()])
      expect(ids).not.toContain(ru)
      const page = await json<Page>(await full.api('GET', `/v1/contacts?filter_id=${ukFilter.id}`))
      expect(page.outOfScope).toBeNull()
      expect(page.unavailableConditions).toBe(0)
    })

    it('контакт вне охвата роли ключа в выдачу не попадает', async () => {
      const ids = await allPages(byKey(ownKey), `/v1/contacts?filter_id=${ukFilter.id}`)
      expect(ids).toEqual([uk.key])
    })

    it('вместе с phone или email — 400; без phone, email и filter_id — 400, как раньше', async () => {
      const both = await full.api('GET', `/v1/contacts?filter_id=${ukFilter.id}&phone=0670000001`)
      expect(both.status).toBe(400)
      expect((await full.api('GET', '/v1/contacts')).status).toBe(400)
    })

    it('чужой личный — 404, фильтр сделок — 422, не UUID — 400, «я» у ключа — 400', async () => {
      const hidden = await full.api('GET', `/v1/contacts?filter_id=${personal.id}`)
      expect(hidden.status).toBe(404)
      expect(await problemOf(hidden)).toEqual({ code: 'FILTER_NOT_FOUND' })
      const mismatch = await full.api('GET', `/v1/contacts?filter_id=${dealsFilter.id}`)
      expect(mismatch.status).toBe(422)
      expect(await problemOf(mismatch)).toEqual({ code: 'FILTER_TYPE_MISMATCH' })
      expect((await full.api('GET', '/v1/contacts?filter_id=abc')).status).toBe(400)
      expect((await full.api('GET', `/v1/contacts?filter_id=${contactsMine.id}`)).status).toBe(400)
    })

    it('изоляция: фильтр проекта A ключом проекта B — 404; свой фильтр B — только контакты B', async () => {
      const res = await keyB.api('GET', `/v1/contacts?filter_id=${ukFilter.id}`)
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      const ids = await allPages(byKey(keyB), `/v1/contacts?filter_id=${ukFilterB.id}`)
      expect(ids).toHaveLength(1)
      for (const id of allUk()) expect(ids).not.toContain(id)
    })
  })

  describe('экранные /v1/contacts/list и /count', () => {
    it('берут filter_id; охват менеджера «свои» — только его контакты', async () => {
      const ids = await allPages(asManager, `/v1/contacts/list?filter_id=${ukFilter.id}`)
      expect(ids).toEqual([uk.manager])
      expect(ids).not.toContain(ruManager)
      const count = await json<ListCount & { unavailableConditions?: number }>(
        await asAdmin(`/v1/contacts/count?filter_id=${ukFilter.id}`),
      )
      expect(count).toEqual({ count: allUk().length, approximate: false, unavailableConditions: 0 })
      // «я» у пользователя — он сам.
      const mine = await allPages(asAdmin, `/v1/contacts/list?filter_id=${contactsMine.id}`)
      expect(mine.sort()).toEqual([...uk.admin, ru].sort())
    })

    it('чужой личный фильтр — 404, другой проект — 404', async () => {
      expect((await asAdmin(`/v1/contacts/list?filter_id=${personal.id}`)).status).toBe(404)
      expect(
        (
          await admin.api('GET', `/v1/contacts/count?filter_id=${ukFilter.id}`, {
            project: projectB,
          })
        ).status,
      ).toBe(404)
    })
  })

  describe('организации', () => {
    it('ключ: filter_id без name отдаёт страницу курсора по названию', async () => {
      const ids = await allPages(byKey(full), `/v1/organizations?filter_id=${schoolsFilter.id}`)
      expect(ids.sort()).toEqual([...schools].sort())
      expect(ids).not.toContain(otherOrganization)
      const page = await json<Page>(
        await full.api('GET', `/v1/organizations?filter_id=${schoolsFilter.id}`),
      )
      expect(page.unavailableConditions).toBe(0)
    })

    it('вместе с name — 400; фильтр контактов — 422; «я» у ключа — 400; другой проект — 404', async () => {
      expect(
        (await full.api('GET', `/v1/organizations?filter_id=${schoolsFilter.id}&name=Школа`))
          .status,
      ).toBe(400)
      const mismatch = await full.api('GET', `/v1/organizations?filter_id=${ukFilter.id}`)
      expect(mismatch.status).toBe(422)
      expect(await problemOf(mismatch)).toEqual({ code: 'FILTER_TYPE_MISMATCH' })
      expect((await full.api('GET', `/v1/organizations?filter_id=${orgsMine.id}`)).status).toBe(400)
      const foreign = await keyB.api('GET', `/v1/organizations?filter_id=${schoolsFilter.id}`)
      expect(foreign.status).toBe(404)
      expect(await problemOf(foreign)).toEqual({ code: 'FILTER_NOT_FOUND' })
    })

    it('экранные /v1/organizations/list и /count берут filter_id', async () => {
      const ids = await allPages(asManager, `/v1/organizations/list?filter_id=${schoolsFilter.id}`)
      expect(ids.sort()).toEqual([...schools].sort())
      const count = await json<ListCount & { unavailableConditions?: number }>(
        await asAdmin(`/v1/organizations/count?filter_id=${schoolsFilter.id}`),
      )
      expect(count).toEqual({ count: schools.length, approximate: false, unavailableConditions: 0 })
    })
  })
})
