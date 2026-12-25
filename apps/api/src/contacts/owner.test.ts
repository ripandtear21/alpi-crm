import { withProject } from '@alpi/db'
import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listOrganizationsPage, type OrganizationListPage } from '../organizations/list.ts'
import type { OrganizationView } from '../organizations/organizations.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { zonesOf } from '../time-zone/zones.ts'
import type { ContactView } from './contacts.ts'
import type { ContactListPage } from './list.ts'

// Владелец контакта и организации (тикет crm-pipedrive-look/46) на настоящем PostgreSQL, API
// ходит ролью приложения: владелец по умолчанию, смена с историей, проверка участия (не участник,
// отключённый, участник другого проекта — 422), права, ключ API, условие фильтра «Власник»
// (вместе с «я» у ключа — 400, не 500), слияние контактов, колонка «Власник» списка организаций
// (имя, сортировка, выгрузка, без N+1). Имена — выдуманные.

const q = (filter: unknown) => encodeURIComponent(JSON.stringify(filter))

/** Полные права, кроме того, что меняет `change`. */
function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

describe('владелец контакта и организации', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let colleague: SignedInUser
  let disabled: SignedInUser
  let viewer: SignedInUser
  let memberB: SignedInUser
  let projectA: string
  let projectB: string
  let keyA: KeyClient
  let keyB: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const call = (
    user: SignedInUser,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    path: string,
    body?: unknown,
    project = projectA,
  ) => user.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  const contact = (user: SignedInUser, body: Record<string, unknown> = {}, project = projectA) =>
    call(user, 'POST', '/v1/contacts', { firstName: `Власна ${++counter}`, ...body }, project)

  const organization = (
    user: SignedInUser,
    body: Record<string, unknown> = {},
    project = projectA,
  ) => call(user, 'POST', '/v1/organizations', { name: `Вигадана ${++counter}`, ...body }, project)

  /** Записи истории поля `field` записи `id`. */
  const history = (type: 'contact' | 'organization', id: string, field: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['before', 'after', 'actor_id', 'actor_api_key_id'])
      .where('entity_type', '=', type)
      .where('entity_id', '=', id)
      .where('field', '=', field)
      .orderBy('occurred_at')
      .execute()

  async function setName(user: SignedInUser, name: string) {
    await h.owner.updateTable('user').set({ name }).where('id', '=', user.id).execute()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_record_owner')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    colleague = await h.signIn()
    disabled = await h.signIn()
    viewer = await h.signIn()
    memberB = await h.signIn()
    projectA = (await h.createProject(admin, 'Власники А')).id
    projectB = (await h.createProject(admin, 'Власники Б')).id
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, colleague.id, 'manager')
    await h.addMember(projectA, disabled.id, 'manager')
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', projectA)
      .where('user_id', '=', disabled.id)
      .execute()
    await h.addMember(projectB, memberB.id, 'manager')
    // Только смотреть контакты и организации: без «контакти / організації: змінювати».
    const viewRole = await createRole(
      h,
      projectA,
      permissions((p) => {
        p.actions.contacts = ['view']
        p.actions.organizations = ['view']
      }),
    )
    await h.owner
      .insertInto('project_member')
      .values({ project_id: projectA, user_id: viewer.id, role_id: viewRole })
      .execute()
    await setName(manager, 'Богдана Вигадана')
    await setName(colleague, 'Арсен Тестовий')
    keyA = await createApiKey(h, admin, projectA, await createRole(h, projectA, permissions()))
    keyB = await createApiKey(h, admin, projectB, await createRole(h, projectB, permissions()))
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe('контакт: сессия', () => {
    it('созданный менеджером — его владелец; ownerId в ответе и в GET', async () => {
      const created = await json<ContactView>(await contact(manager), 201)
      expect(created.ownerId).toBe(manager.id)
      const read = await json<ContactView>(await call(manager, 'GET', `/v1/contacts/${created.id}`))
      expect(read.ownerId).toBe(manager.id)
    })

    it('POST с ownerId участника — он владелец; ownerId: null — без владельца', async () => {
      const other = await json<ContactView>(await contact(manager, { ownerId: colleague.id }), 201)
      expect(other.ownerId).toBe(colleague.id)
      const none = await json<ContactView>(await contact(manager, { ownerId: null }), 201)
      expect(none.ownerId).toBeNull()
    })

    it('PATCH с ownerId участника меняет владельца и пишет историю ownerId', async () => {
      const created = await json<ContactView>(await contact(manager), 201)
      const changed = await json<ContactView>(
        await call(manager, 'PATCH', `/v1/contacts/${created.id}`, { ownerId: colleague.id }),
      )
      expect(changed.ownerId).toBe(colleague.id)
      expect(await history('contact', created.id, 'ownerId')).toEqual([
        { before: manager.id, after: colleague.id, actor_id: manager.id, actor_api_key_id: null },
      ])
      // PUT карточки apps/web — те же правила: снять владельца.
      const cleared = await json<ContactView>(
        await call(manager, 'PUT', `/v1/contacts/${created.id}`, { ownerId: null }),
      )
      expect(cleared.ownerId).toBeNull()
      expect(await history('contact', created.id, 'ownerId')).toHaveLength(2)
    })

    it('не участник, отключённый участник и участник проекта B — 422 OWNER_NOT_MEMBER', async () => {
      const created = await json<ContactView>(await contact(manager), 201)
      for (const ownerId of ['nobody-such-user', disabled.id, memberB.id]) {
        const res = await call(manager, 'PATCH', `/v1/contacts/${created.id}`, { ownerId })
        expect(res.status, ownerId).toBe(422)
        expect(await problemOf(res)).toEqual({ code: 'OWNER_NOT_MEMBER' })
        const post = await contact(manager, { ownerId })
        expect(post.status, ownerId).toBe(422)
      }
      const read = await json<ContactView>(await call(manager, 'GET', `/v1/contacts/${created.id}`))
      expect(read.ownerId).toBe(manager.id)
      expect(await history('contact', created.id, 'ownerId')).toEqual([])
    })

    it('прежний владелец, уже отключённый, не мешает правке: PATCH с тем же ownerId — 200 без истории', async () => {
      const created = await json<ContactView>(await contact(manager), 201)
      // Владелец отключён после того, как его поставили: участие есть, но не действующее.
      await h.owner
        .updateTable('contact')
        .set({ owner_id: disabled.id })
        .where('id', '=', created.id)
        .execute()
      const same = await json<ContactView>(
        await call(manager, 'PATCH', `/v1/contacts/${created.id}`, {
          ownerId: disabled.id,
          lastName: 'Вигадана',
        }),
      )
      expect(same.ownerId).toBe(disabled.id)
      expect(same.lastName).toBe('Вигадана')
      // Правка карточки (PUT) другого поля — тоже.
      expect(
        (await call(manager, 'PUT', `/v1/contacts/${created.id}`, { language: 'uk' })).status,
      ).toBe(200)
      expect(await history('contact', created.id, 'ownerId')).toEqual([])
      // Вернуть отключённого после смены уже нельзя: проверяется изменённое значение.
      await json(
        await call(manager, 'PATCH', `/v1/contacts/${created.id}`, { ownerId: colleague.id }),
      )
      const back = await call(manager, 'PATCH', `/v1/contacts/${created.id}`, {
        ownerId: disabled.id,
      })
      expect(back.status).toBe(422)
    })

    it('ownerId не строка или пустая строка — 400 с путём ownerId', async () => {
      const created = await json<ContactView>(await contact(manager), 201)
      for (const ownerId of [42, '', 'x'.repeat(101)]) {
        const res = await call(manager, 'PATCH', `/v1/contacts/${created.id}`, { ownerId })
        expect(res.status, String(ownerId)).toBe(400)
      }
    })

    it('без права «контакти: змінювати» — 403', async () => {
      const created = await json<ContactView>(await contact(admin), 201)
      const res = await call(viewer, 'PATCH', `/v1/contacts/${created.id}`, {
        ownerId: viewer.id,
      })
      expect(res.status).toBe(403)
    })

    it('изоляция: участник проекта A не ставится владельцем контакта проекта B', async () => {
      const inB = await json<ContactView>(await contact(admin, {}, projectB), 201)
      expect(inB.ownerId).toBe(admin.id)
      const res = await call(
        admin,
        'PATCH',
        `/v1/contacts/${inB.id}`,
        { ownerId: manager.id },
        projectB,
      )
      expect(res.status).toBe(422)
      expect(await problemOf(res)).toEqual({ code: 'OWNER_NOT_MEMBER' })
      // И в обход API: составной ключ (project_id, owner_id) на project_member.
      await expect(
        h.owner
          .updateTable('contact')
          .set({ owner_id: manager.id })
          .where('id', '=', inB.id)
          .execute(),
      ).rejects.toThrow(/contact_owner_fkey/)
    })

    // Прежде владелец охвата не давал (тикет crm-pipedrive-look/46); отменено 2026-12-24, 13.0.5,
    // тикет crm-deals/30. Все места — owner-scope.test.ts.
    it('владение открывает контакт: менеджер «свої» видит созданный другим, но свой, а чужой — нет', async () => {
      const foreign = await json<ContactView>(
        await contact(colleague, { ownerId: manager.id }),
        201,
      )
      expect(foreign.ownerId).toBe(manager.id)
      const res = await call(manager, 'GET', `/v1/contacts/${foreign.id}`)
      expect(res.status).toBe(200)
      const theirs = await json<ContactView>(await contact(colleague), 201)
      expect((await call(manager, 'GET', `/v1/contacts/${theirs.id}`)).status).toBe(404)
    })
  })

  describe('контакт: ключ API', () => {
    it('без ownerId — без владельца; с ownerId — он; GET отдаёт ownerId', async () => {
      const none = await json<ContactView>(
        await keyA.api('POST', '/v1/contacts', { body: { firstName: 'Ключова' } }),
        201,
      )
      expect(none.ownerId).toBeNull()
      const owned = await json<ContactView>(
        await keyA.api('POST', '/v1/contacts', {
          body: { firstName: 'Ключова з власником', ownerId: manager.id },
        }),
        201,
      )
      expect(owned.ownerId).toBe(manager.id)
      const read = await json<ContactView>(await keyA.api('GET', `/v1/contacts/${owned.id}`))
      expect(read.ownerId).toBe(manager.id)
    })

    it('PATCH ключом меняет владельца, история — от ключа; участник B — 422', async () => {
      const created = await json<ContactView>(
        await keyA.api('POST', '/v1/contacts', { body: { firstName: 'Ключова зміна' } }),
        201,
      )
      const changed = await json<ContactView>(
        await keyA.api('PATCH', `/v1/contacts/${created.id}`, { body: { ownerId: colleague.id } }),
      )
      expect(changed.ownerId).toBe(colleague.id)
      expect(await history('contact', created.id, 'ownerId')).toEqual([
        { before: null, after: colleague.id, actor_id: null, actor_api_key_id: keyA.id },
      ])
      const foreign = await keyA.api('PATCH', `/v1/contacts/${created.id}`, {
        body: { ownerId: memberB.id },
      })
      expect(foreign.status).toBe(422)
    })

    it('ключ проекта B не меняет контакт проекта A', async () => {
      const created = await json<ContactView>(await contact(admin), 201)
      const res = await keyB.api('PATCH', `/v1/contacts/${created.id}`, {
        body: { ownerId: memberB.id },
      })
      expect(res.status).toBe(404)
      const read = await json<ContactView>(await call(admin, 'GET', `/v1/contacts/${created.id}`))
      expect(read.ownerId).toBe(admin.id)
    })

    it('OpenAPI описывает ownerId контакта и организации', async () => {
      const doc = await json<{
        components: { schemas: Record<string, { properties?: Record<string, unknown> }> }
      }>(await h.request('GET', '/v1/openapi.json'))
      expect(doc.components.schemas.Contact?.properties).toHaveProperty('ownerId')
      expect(doc.components.schemas.Organization?.properties).toHaveProperty('ownerId')
    })
  })

  describe('условие фильтра «Власник»', () => {
    /** Свои записи теста: имя начинается с `tag`. */
    let tag: string
    let mine: string
    let theirs: string
    let nobody: string
    let orgMine: string
    let orgNobody: string

    beforeAll(async () => {
      tag = `Фільтр${++counter}`
      const make = async (ownerId: string | null) =>
        (
          await json<ContactView>(
            await contact(admin, { firstName: `${tag} ${ownerId}`, ownerId }),
            201,
          )
        ).id
      mine = await make(manager.id)
      theirs = await make(colleague.id)
      nobody = await make(null)
      const org = async (ownerId: string | null) =>
        (
          await json<OrganizationView>(
            await organization(admin, { name: `${tag} ${ownerId}`, ownerId }),
            201,
          )
        ).id
      orgMine = await org(manager.id)
      orgNobody = await org(null)
    })

    const named = (condition: Record<string, unknown>) =>
      q({ and: [{ field: 'name', op: 'starts_with', value: tag }, condition] })

    async function contactIds(user: SignedInUser, condition: Record<string, unknown>) {
      const page = await json<ContactListPage>(
        await call(user, 'GET', `/v1/contacts/list?limit=200&filter=${named(condition)}`),
      )
      return page.data.map((row) => row.id).sort()
    }

    it('контакты: «Власник = я», «будь-який з A, B», «порожньо»', async () => {
      // Администратор видит все контакты проекта: «я» — это он, своих среди них нет.
      expect(await contactIds(admin, { field: 'owner', op: 'eq', value: 'me' })).toEqual([])
      expect(
        await contactIds(admin, { field: 'owner', op: 'in', value: [manager.id, colleague.id] }),
      ).toEqual([mine, theirs].sort())
      expect(await contactIds(admin, { field: 'owner', op: 'empty' })).toEqual([nobody])
      expect(await contactIds(admin, { field: 'owner', op: 'eq', value: manager.id })).toEqual([
        mine,
      ])
    })

    it('контакты: «я» у менеджера — он сам (в его охвате)', async () => {
      const own = await json<ContactView>(await contact(manager, { firstName: `${tag} свій` }), 201)
      expect(await contactIds(manager, { field: 'owner', op: 'eq', value: 'me' })).toEqual(
        // Контакт, созданный другим, но с ним во владельцах, — тоже его (тикет crm-deals/30).
        [mine, own.id].sort(),
      )
    })

    it('организации: «Власник = я» и «порожньо»', async () => {
      const ids = async (user: SignedInUser, condition: Record<string, unknown>) =>
        (
          await json<OrganizationListPage>(
            await call(user, 'GET', `/v1/organizations/list?limit=200&filter=${named(condition)}`),
          )
        ).data
          .map((row) => row.id)
          .sort()
      expect(await ids(manager, { field: 'owner', op: 'eq', value: 'me' })).toEqual([orgMine])
      expect(await ids(manager, { field: 'owner', op: 'empty' })).toEqual([orgNobody])
    })

    it('сделки: владелец основного контакта сделки — «Контакт: Власник»', async () => {
      const res = await call(
        admin,
        'GET',
        `/v1/deals?filter=${q({ and: [{ field: 'contact.owner', op: 'eq', value: manager.id }] })}`,
      )
      expect(res.status, await res.clone().text()).toBe(200)
    })

    it('«Власник = я» ключом — 400, а не 500 (у ключа «я» нет)', async () => {
      for (const type of ['contacts', 'organizations'] as const) {
        const saved = await json<{ id: string }>(
          await call(admin, 'POST', '/v1/filters', {
            type,
            visibility: 'project',
            name: `Мої ${type} ${++counter}`,
            conditions: { and: [{ field: 'owner', op: 'eq', value: 'me' }] },
          }),
          201,
        )
        const res = await keyA.api('GET', `/v1/${type}?filter_id=${saved.id}`)
        expect(res.status, type).toBe(400)
        const code = type === 'contacts' ? 'INVALID_CONTACT' : 'INVALID_ORGANIZATION'
        expect((await problemOf(res)).code, type).toBe(code)
      }
    })
  })

  describe('слияние контактов', () => {
    const merge = (survivor: string, merged: string) =>
      call(admin, 'POST', `/v1/contacts/${survivor}/merge`, { merge_contact_id: merged })

    it('пустой владелец оставшегося заполняется из второго, заполненный не меняется', async () => {
      const empty = await json<ContactView>(await contact(admin, { ownerId: null }), 201)
      const second = await json<ContactView>(await contact(admin, { ownerId: colleague.id }), 201)
      expect((await merge(empty.id, second.id)).status).toBe(200)
      const filled = await json<ContactView>(await call(admin, 'GET', `/v1/contacts/${empty.id}`))
      expect(filled.ownerId).toBe(colleague.id)
      expect(await history('contact', empty.id, 'ownerId')).toEqual([
        expect.objectContaining({ before: null, after: colleague.id }),
      ])

      const kept = await json<ContactView>(await contact(admin, { ownerId: manager.id }), 201)
      const third = await json<ContactView>(await contact(admin, { ownerId: colleague.id }), 201)
      expect((await merge(kept.id, third.id)).status).toBe(200)
      const same = await json<ContactView>(await call(admin, 'GET', `/v1/contacts/${kept.id}`))
      expect(same.ownerId).toBe(manager.id)
    })
  })

  describe('организация', () => {
    it('созданная менеджером — его владелец; PATCH меняет и пишет историю ownerId', async () => {
      const created = await json<OrganizationView>(await organization(manager), 201)
      expect(created.ownerId).toBe(manager.id)
      const changed = await json<OrganizationView>(
        await call(manager, 'PATCH', `/v1/organizations/${created.id}`, { ownerId: colleague.id }),
      )
      expect(changed.ownerId).toBe(colleague.id)
      expect(await history('organization', created.id, 'ownerId')).toEqual([
        { before: manager.id, after: colleague.id, actor_id: manager.id, actor_api_key_id: null },
      ])
    })

    it('не участник и участник проекта B — 422 OWNER_NOT_MEMBER', async () => {
      const created = await json<OrganizationView>(await organization(manager), 201)
      for (const ownerId of ['nobody-such-user', disabled.id, memberB.id]) {
        const res = await call(manager, 'PATCH', `/v1/organizations/${created.id}`, { ownerId })
        expect(res.status, ownerId).toBe(422)
        expect(await problemOf(res)).toEqual({ code: 'OWNER_NOT_MEMBER' })
        expect((await organization(manager, { ownerId })).status, ownerId).toBe(422)
      }
      const inB = await json<OrganizationView>(await organization(admin, {}, projectB), 201)
      const cross = await call(
        admin,
        'PATCH',
        `/v1/organizations/${inB.id}`,
        { ownerId: manager.id },
        projectB,
      )
      expect(cross.status).toBe(422)
    })

    it('ключом: без ownerId — пусто, с ownerId — он, ownerId в ответе', async () => {
      const none = await json<OrganizationView>(
        await keyA.api('POST', '/v1/organizations', { body: { name: 'Ключова організація' } }),
        201,
      )
      expect(none.ownerId).toBeNull()
      const owned = await json<OrganizationView>(
        await keyA.api('POST', '/v1/organizations', {
          body: { name: 'Ключова з власником', ownerId: colleague.id },
        }),
        201,
      )
      expect(owned.ownerId).toBe(colleague.id)
      const read = await json<OrganizationView>(
        await keyA.api('GET', `/v1/organizations/${owned.id}`),
      )
      expect(read.ownerId).toBe(colleague.id)
      const foreign = await keyB.api('PATCH', `/v1/organizations/${owned.id}`, {
        body: { ownerId: memberB.id },
      })
      expect(foreign.status).toBe(404)
    })

    it('прежний владелец, уже отключённый: PATCH с тем же ownerId — 200 без истории', async () => {
      const created = await json<OrganizationView>(await organization(manager), 201)
      await h.owner
        .updateTable('organization')
        .set({ owner_id: disabled.id })
        .where('id', '=', created.id)
        .execute()
      const same = await json<OrganizationView>(
        await call(manager, 'PATCH', `/v1/organizations/${created.id}`, {
          ownerId: disabled.id,
          address: 'м. Київ, вул. Вигадана, 3',
        }),
      )
      expect(same.ownerId).toBe(disabled.id)
      expect(same.address).toBe('м. Київ, вул. Вигадана, 3')
      expect(await history('organization', created.id, 'ownerId')).toEqual([])
    })

    it('без права «організації: змінювати» — 403', async () => {
      const created = await json<OrganizationView>(await organization(admin), 201)
      const res = await call(viewer, 'PATCH', `/v1/organizations/${created.id}`, {
        ownerId: viewer.id,
      })
      expect(res.status).toBe(403)
    })
  })

  describe('колонка «Власник» списка организаций', () => {
    let tag: string
    let withOwner: string
    let withColleague: string
    let withoutOwner: string

    beforeAll(async () => {
      tag = `Колонка${++counter}`
      const org = async (suffix: string, ownerId: string | null) =>
        (
          await json<OrganizationView>(
            await organization(admin, { name: `${tag} ${suffix}`, ownerId }),
            201,
          )
        ).id
      withOwner = await org('1', manager.id)
      withColleague = await org('2', colleague.id)
      withoutOwner = await org('3', null)
    })

    const filter = () => q({ and: [{ field: 'name', op: 'starts_with', value: tag }] })

    it('имя владельца в строке, пустой — null; сортировка по имени владельца', async () => {
      // Пустой владелец — как пустое поле «пользователь» (filters/custom.ts, customSortKey):
      // пустая строка, первым при «по возрастанию» и последним при «по убыванию».
      const page = await json<OrganizationListPage>(
        await call(admin, 'GET', `/v1/organizations/list?sort=owner:asc&filter=${filter()}`),
      )
      expect(page.data.map((row) => [row.id, row.ownerId, row.ownerName])).toEqual([
        [withoutOwner, null, null],
        [withColleague, colleague.id, 'Арсен Тестовий'],
        [withOwner, manager.id, 'Богдана Вигадана'],
      ])
      const desc = await json<OrganizationListPage>(
        await call(admin, 'GET', `/v1/organizations/list?sort=owner:desc&filter=${filter()}`),
      )
      expect(desc.data.map((row) => row.id)).toEqual([withOwner, withColleague, withoutOwner])
      // Курсор по имени владельца: по одной строке — те же три по порядку.
      const ids: string[] = []
      let cursor: string | null = null
      do {
        const next: OrganizationListPage = await json<OrganizationListPage>(
          await call(
            admin,
            'GET',
            `/v1/organizations/list?limit=1&sort=owner:asc&filter=${filter()}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          ),
        )
        ids.push(...next.data.map((row) => row.id))
        cursor = next.next_cursor
      } while (cursor !== null)
      expect(ids).toEqual([withoutOwner, withColleague, withOwner])
    })

    it('выгрузка CSV содержит колонку «Власник» с именем', async () => {
      const res = await call(
        admin,
        'GET',
        `/v1/organizations/export.csv?columns=name,owner&sort=name:asc&filter=${filter()}`,
      )
      expect(res.status).toBe(200)
      const lines = (await res.text()).replace(/^﻿/, '').trim().split(/\r?\n/)
      expect(lines[0]).toBe("Ім'я,Власник")
      expect(lines.slice(1)).toEqual([
        `${tag} 1,Богдана Вигадана`,
        `${tag} 2,Арсен Тестовий`,
        `${tag} 3,`,
      ])
      const ru = await call(
        admin,
        'GET',
        `/v1/organizations/export.csv?columns=owner&lang=ru&filter=${filter()}`,
      )
      expect((await ru.text()).replace(/^﻿/, '').split(/\r?\n/)[0]).toBe('Владелец')
    })

    it('страница на 50 строк — столько же запросов к базе, сколько на 5', async () => {
      const projectC = (await h.createProject(admin, 'Власники В')).id
      await h.addMember(projectC, manager.id, 'manager')
      await h.addMember(projectC, colleague.id, 'manager')
      const owners = [manager.id, colleague.id, admin.id, null]
      await h.owner
        .insertInto('organization')
        .values(
          Array.from({ length: 50 }, (_, i) => ({
            project_id: projectC,
            name: `Організація ${String(i).padStart(2, '0')}`,
            owner_id: owners[i % owners.length] ?? null,
          })),
        )
        .execute()
      let queries = 0
      const counting = h.appDb.withPlugin({
        transformQuery: (args) => {
          queries += 1
          return args.node
        },
        transformResult: async (args) => args.result,
      })
      const countFor = async (limit: number) => {
        queries = 0
        const page = await withProject(counting, projectC, (trx) =>
          listOrganizationsPage({ db: trx, permissions: fullPermissions() }, admin.id, {
            filter: undefined,
            custom: [],
            zones: zonesOf('Europe/Kyiv', null),
            sort: { column: 'owner', direction: 'asc' },
            limit,
          }),
        )
        expect(page.data).toHaveLength(limit)
        expect(page.data.filter((row) => row.ownerId !== null).every((row) => row.ownerName)).toBe(
          true,
        )
        return queries
      }
      expect(await countFor(50)).toBe(await countFor(5))
    })
  })
})
