import { randomUUID } from 'node:crypto'
import { setPipedriveMirror } from '@alpi/db'
import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { ContactRemoval } from '../contacts/contacts.ts'
import type { DealView } from '../deals/store.ts'
import type { OrganizationView } from '../organizations/organizations.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TrashPage } from './routes.ts'

// Корзина сделок, контактов и организаций по ключу API (тикет crm-integrations-api/30): убрать и
// вернуть — с правами роли и в проекте ключа, со сделками контакта — только явным выбором; в корзине и
// истории автор — ключ. Стереть окончательно, объединять, менять массово и управлять людьми, ролями,
// ключами и адресами событий ключ не может. Настоящий PostgreSQL, API ходит ролью приложения.
// Имена — выдуманные.

const TABLES = { deals: 'deal', contacts: 'contact', organizations: 'organization' } as const
type Section = keyof typeof TABLES
const SECTIONS = Object.keys(TABLES) as Section[]

const KEY_NAME = 'Вигадана інтеграція'

describe('корзина по ключу API', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let full: KeyClient
  /** Без «удалять» и без корзины. */
  let editor: KeyClient
  /** Видит всё, меняет только «свои» записи. */
  let narrow: KeyClient
  /** Удаляет контакты, но сделки не меняет и не удаляет. */
  let contactsOnly: KeyClient
  let keyB: KeyClient
  let secretField: string
  let withoutSecret: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const refusal = async (res: Response) => ({ status: res.status, ...(await problemOf(res)) })
  const denied = { status: 403, code: 'PERMISSION_DENIED' }

  const keyWith = async (
    project: string,
    change: (p: RolePermissions) => void = () => {},
    name?: string,
  ) => {
    const permissions = fullPermissions()
    change(permissions)
    return createApiKey(h, admin, project, await createRole(h, project, permissions), name)
  }

  /** Организация, её контакт и сделка с ними; ответственный — администратор. */
  async function records(project = projectA, custom = {}): Promise<Record<Section, string>> {
    const n = ++counter
    const organization = await h.owner
      .insertInto('organization')
      .values({ project_id: project, name: `Організація ${n}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const contact = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: `Клієнт ${n}`,
        organization_id: organization.id,
        owner_id: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `t${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${n}`,
        pipeline_id: pipeline.id,
        stage_id: stage.id,
        primary_contact_id: contact.id,
        organization_id: organization.id,
        owner_id: admin.id,
        custom: JSON.stringify(custom),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { deals: deal.id, contacts: contact.id, organizations: organization.id }
  }

  const row = (section: Section, id: string) =>
    h.owner
      .selectFrom(TABLES[section])
      .select(['deleted_at', 'deleted_by', 'deleted_by_api_key_id'])
      .where('id', '=', id)
      .executeTakeFirst()

  const dealContact = async (id: string) =>
    (
      await h.owner
        .selectFrom('deal')
        .select('primary_contact_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).primary_contact_id

  const trashedByKey = (key: KeyClient) => ({
    deleted_at: expect.any(Date),
    deleted_by: null,
    deleted_by_api_key_id: key.id,
  })
  const LIVE = { deleted_at: null, deleted_by: null, deleted_by_api_key_id: null }

  /** Адрес удаления; у контакта — с выбором, что делать со сделками. */
  const removal = (section: Section, id: string) =>
    `/v1/${section}/${id}${section === 'contacts' ? '?deals=keep' : ''}`

  const remove = async (key: KeyClient, section: Section, id: string) => {
    const res = await key.api('DELETE', removal(section, id))
    expect(res.status, await res.text()).toBe(204)
  }

  const restore = (key: KeyClient, section: Section, id: string) =>
    key.api('POST', `/v1/${section}/${id}/restore`)

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_trash_api_key')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Кошик А')).id
    projectB = (await h.createProject(admin, 'Кошик Б')).id
    const post = async <T>(path: string, body: unknown) =>
      json<T>(await admin.api('POST', `/v1${path}`, { project: projectA, body }), 201)
    const group = await post<{ id: string }>('/field-groups', { entity: 'deal', nameUk: 'Таємна' })
    const field = await post<{ code: string }>('/fields', {
      groupId: group.id,
      nameUk: 'Таємне поле',
      code: 'secret_note',
      type: 'text',
    })
    secretField = field.code
    full = await keyWith(projectA, undefined, KEY_NAME)
    editor = await keyWith(projectA, (p) => {
      for (const section of SECTIONS) p.actions[section] = ['view', 'create', 'edit']
      p.actions.trash = []
    })
    narrow = await keyWith(projectA, (p) => {
      p.scopes.deals = { read: 'all', write: 'own' }
      p.scopes.contacts = { read: 'all', write: 'own' }
    })
    contactsOnly = await keyWith(projectA, (p) => {
      p.actions.deals = ['view']
    })
    withoutSecret = await keyWith(projectA, (p) => {
      p.fieldGroups = { [group.id]: 'hidden' }
    })
    keyB = await keyWith(projectB)
  })

  afterAll(async () => {
    await h?.stop()
  })

  it.each(SECTIONS)(
    '%s: в корзину и обратно; на экране корзины и в истории автор — ключ; второй раз — отказ',
    async (section) => {
      const id = (await records())[section]
      await remove(full, section, id)
      expect(await row(section, id)).toEqual(trashedByKey(full))
      expect((await full.api('GET', `/v1/${section}/${id}`)).status).toBe(404)
      const trash = await json<TrashPage>(
        await admin.api('GET', `/v1/trash?type=${TABLES[section]}`, { project: projectA }),
      )
      expect(trash.data.find((item) => item.id === id)).toMatchObject({ deletedByName: KEY_NAME })
      expect((await full.api('DELETE', removal(section, id))).status).toBe(404)

      expect(await json(await restore(full, section, id))).toMatchObject({ id })
      expect(await row(section, id)).toEqual(LIVE)
      expect((await full.api('GET', `/v1/${section}/${id}`)).status).toBe(200)
      expect(await refusal(await restore(full, section, id))).toMatchObject({
        status: 409,
        code: 'NOT_IN_TRASH',
      })
      const history = await h.owner
        .selectFrom('change_log')
        .select(['before', 'after', 'actor_id', 'actor_api_key_id'])
        .where('entity_id', '=', id)
        .where('field', '=', 'deletedAt')
        .orderBy('recorded_at')
        .execute()
      const byKey = { actor_id: null, actor_api_key_id: full.id }
      expect(history).toEqual([
        { ...byKey, before: null, after: expect.any(String) },
        { ...byKey, before: expect.any(String), after: null },
      ])
    },
  )

  it.each(SECTIONS)(
    '%s: без права — 403, вне охвата изменения — 403, чужой проект — 404; запись на месте',
    async (section) => {
      const live = (await records())[section]
      const trashed = (await records())[section]
      await remove(full, section, trashed)
      const answers = async (key: KeyClient) => [
        await refusal(await key.api('DELETE', removal(section, live))),
        await refusal(await restore(key, section, trashed)),
      ]
      expect(await answers(editor)).toEqual([denied, denied])
      // У организаций охвата нет: право раздела — на все.
      if (section !== 'organizations') expect(await answers(narrow)).toEqual([denied, denied])
      expect((await answers(keyB)).map((a) => a.status)).toEqual([404, 404])
      expect(await row(section, live)).toEqual(LIVE)
      expect(await row(section, trashed)).toEqual(trashedByKey(full))
    },
  )

  it.each(SECTIONS)('%s: проект в зеркале — 409, ничего не изменилось', async (section) => {
    const project = (await h.createProject(admin, `Дзеркало ${section}`)).id
    const key = await keyWith(project)
    const live = (await records(project))[section]
    const trashed = (await records(project))[section]
    await remove(key, section, trashed)
    await setPipedriveMirror(h.owner, project, true)
    const mirror = { status: 409, code: 'PROJECT_MIRROR_READ_ONLY' }
    expect(await refusal(await key.api('DELETE', removal(section, live)))).toEqual(mirror)
    expect(await refusal(await restore(key, section, trashed))).toEqual(mirror)
    expect(await row(section, live)).toEqual(LIVE)
    expect(await row(section, trashed)).toEqual(trashedByKey(key))
  })

  it.each(SECTIONS)('%s: возврат с тем же Idempotency-Key — один', async (section) => {
    const id = (await records())[section]
    await remove(full, section, id)
    const headers = { 'Idempotency-Key': randomUUID() }
    const again = () => full.api('POST', `/v1/${section}/${id}/restore`, { headers })
    const first = await json(await again())
    // Между запросами запись снова убрали: повтор отдаёт прежний ответ и её не возвращает.
    await remove(full, section, id)
    const replayed = await again()
    expect(replayed.headers.get('idempotent-replayed')).toBe('true')
    expect(await json(replayed)).toEqual(first)
    expect(await row(section, id)).toEqual(trashedByKey(full))
  })

  it('возврат сделки: скрытая группа полей в ответ не попадает', async () => {
    const { deals } = await records(projectA, { [secretField]: 'таємниця-30' })
    await remove(withoutSecret, 'deals', deals)
    const back = await restore(withoutSecret, 'deals', deals)
    expect(back.status).toBe(200)
    const text = await back.text()
    expect(text).not.toContain(secretField)
    expect(text).not.toContain('таємниця-30')
  })

  describe('сделки убираемого контакта', () => {
    it('без выбора — отказ со списком; `confirm` без `deals` — 400; ничего не изменилось', async () => {
      const { contacts, deals } = await records()
      const options = await json<ContactRemoval>(
        await full.api('GET', `/v1/contacts/${contacts}/removal`),
      )
      expect(options).toEqual({
        deals: [expect.objectContaining({ id: deals })],
        choices: ['keep', 'trash'],
        registrations: 0,
        registrationsHidden: false,
      })
      expect(await refusal(await full.api('DELETE', `/v1/contacts/${contacts}`))).toMatchObject({
        status: 409,
        code: 'CONTACT_HAS_DEALS',
      })
      expect(
        await refusal(await full.api('DELETE', `/v1/contacts/${contacts}?confirm=${deals}`)),
      ).toMatchObject({ status: 400, code: 'INVALID_CONTACT' })
      expect(await row('contacts', contacts)).toEqual(LIVE)
      expect(await row('deals', deals)).toEqual(LIVE)
    })

    it('`keep` — сделка остаётся без контакта, возврат ставит его обратно', async () => {
      const { contacts, deals } = await records()
      await remove(full, 'contacts', contacts)
      expect(await row('deals', deals)).toEqual(LIVE)
      expect(await dealContact(deals)).toBeNull()
      expect(await json(await restore(full, 'contacts', contacts))).toMatchObject({
        id: contacts,
        returnedDeals: 1,
      })
      expect(await dealContact(deals)).toBe(contacts)
    })

    it('`trash` — только с точным списком; обе записи в корзине от ключа и возвращаются вместе', async () => {
      const { contacts, deals } = await records()
      const url = `/v1/contacts/${contacts}?deals=trash&confirm=`
      expect(await refusal(await full.api('DELETE', `${url}${randomUUID()}`))).toMatchObject({
        status: 409,
        code: 'CONTACT_HAS_DEALS',
      })
      expect(await row('contacts', contacts)).toEqual(LIVE)
      expect((await full.api('DELETE', `${url}${deals}`)).status).toBe(204)
      expect(await row('contacts', contacts)).toEqual(trashedByKey(full))
      expect(await row('deals', deals)).toEqual(trashedByKey(full))
      expect(await refusal(await restore(full, 'deals', deals))).toMatchObject({
        status: 409,
        code: 'CONTACT_IN_TRASH',
      })
      await json(await restore(full, 'contacts', contacts))
      expect(await row('deals', deals)).toEqual(LIVE)
      const deal = await json<DealView>(await full.api('GET', `/v1/deals/${deals}`))
      expect(deal.primaryContactId).toBe(contacts)
    })

    it('роль ключа не меняет сделки — ни один выбор не проходит', async () => {
      const { contacts, deals } = await records()
      for (const query of ['deals=keep', `deals=trash&confirm=${deals}`]) {
        const res = await contactsOnly.api('DELETE', `/v1/contacts/${contacts}?${query}`)
        expect([403, 409], query).toContain(res.status)
      }
      expect(await row('contacts', contacts)).toEqual(LIVE)
      expect(await row('deals', deals)).toEqual(LIVE)
      expect(await dealContact(deals)).toBe(contacts)
    })
  })

  it('организация в корзине: контакт и сделка остаются, после возврата связь та же', async () => {
    const { contacts, deals, organizations } = await records()
    await remove(full, 'organizations', organizations)
    expect(await row('contacts', contacts)).toEqual(LIVE)
    expect(await row('deals', deals)).toEqual(LIVE)
    const back = await json<OrganizationView>(await restore(full, 'organizations', organizations))
    expect(back.id).toBe(organizations)
    const deal = await json<DealView>(await full.api('GET', `/v1/deals/${deals}`))
    expect(deal.organizationId).toBe(organizations)
  })

  describe('ключу с полными правами закрыто', () => {
    const closed = { status: 403, code: 'API_KEY_NOT_ALLOWED' }

    it('окончательное удаление — каждый маршрут приложения', async () => {
      const app = createApp({ auth: h.auth, db: h.appDb })
      const routes = new Set(
        app.routes.filter((r) => r.path.endsWith('/permanent')).map((r) => `${r.method} ${r.path}`),
      )
      expect(routes.size).toBeGreaterThan(5)
      for (const route of routes) {
        const [method, path = ''] = route.split(' ')
        const url = path.replace(/:\w+/g, () => randomUUID())
        expect(await refusal(await full.api(method as Method, url)), route).toEqual(closed)
      }
      const ids = await records()
      for (const section of SECTIONS) {
        await remove(full, section, ids[section])
        const url = `/v1/${section}/${ids[section]}/permanent`
        expect(await refusal(await full.api('DELETE', url))).toEqual(closed)
        expect(await row(section, ids[section])).toEqual(trashedByKey(full))
      }
    })

    it('корзина целиком, люди, роли, ключи, адреса событий, объединение и массовые действия', async () => {
      const { deals, contacts, organizations } = await records()
      const requests: [Method, string, unknown?][] = [
        ['GET', '/v1/trash?type=deal'],
        ['POST', '/members', { userId: admin.id }],
        ['POST', '/members/new', { name: 'Вигадана Особа', email: 'nobody@example.com' }],
        ['PUT', `/members/${admin.id}/role`, { roleId: randomUUID() }],
        ['POST', `/members/${admin.id}/disable`],
        ['POST', '/roles', { name: 'Роль' }],
        ['POST', '/teams', { name: 'Команда' }],
        ['GET', '/v1/api-keys'],
        ['POST', '/v1/api-keys', { name: 'Ключ', roleId: randomUUID() }],
        ['POST', `/v1/api-keys/${full.id}/revoke`],
        ['POST', `/v1/api-keys/${full.id}/undo`, {}],
        ['POST', '/v1/webhook-endpoints', { url: 'https://hooks.example.com/a' }],
        ['POST', `/v1/deals/${deals}/merge`, { merge_deal_id: randomUUID() }],
        ['POST', `/v1/contacts/${contacts}/merge`, { merge_contact_id: randomUUID() }],
        ['POST', `/v1/merges/${randomUUID()}/undo`],
        ['POST', '/v1/bulk-jobs', { action: 'deals.trash', selection: { ids: [deals] } }],
        ['POST', `/v1/deals/${deals}/take`],
        ['PUT', '/project/settings', {}],
      ]
      for (const [method, url, body] of requests) {
        expect(await refusal(await full.api(method, url, { body })), `${method} ${url}`).toEqual(
          closed,
        )
      }
      for (const [section, id] of [
        ['deals', deals],
        ['contacts', contacts],
        ['organizations', organizations],
      ] as const) {
        expect(await row(section, id)).toEqual(LIVE)
      }
    })
  })
})
