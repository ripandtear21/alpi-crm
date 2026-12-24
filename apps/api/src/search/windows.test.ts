import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactView } from '../contacts/contacts.ts'
import { phoneRow } from '../contacts/phones.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { SearchResponse } from './search.ts'

// Поиск клиента в окнах (тикет crm-deals/19): новая сделка и слияние контактов —
// `GET /v1/contacts?q=`, слияние сделок — `GET /v1/search?deals_by_contact=true`. По имени, телефону и
// email; клиент вне охвата не находится, и о нём ничего не видно. Имена и номера вымышленные.

describe('поиск клиента в окнах', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  /** Видит все сделки, а контакты — только свои. */
  let mixed: SignedInUser
  /** Видит все сделки, контактов не видит. */
  let dealsOnly: SignedInUser
  let project: string
  let other: string
  let where: { pipeline_id: string; stage_id: string }
  let mine: string
  let foreign: string
  let myDeal: string
  let foreignDeal: string

  async function contact(
    firstName: string,
    phones: string[],
    { email, owner, inProject = project }: { email?: string; owner?: string; inProject?: string },
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: inProject, first_name: firstName, created_by: owner ?? null })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const [index, phone] of phones.entries()) {
      await h.owner
        .insertInto('contact_phone')
        .values({
          project_id: inProject,
          contact_id: id,
          ...phoneRow(phone),
          is_primary: index === 0,
        })
        .execute()
    }
    if (email) {
      await h.owner
        .insertInto('contact_email')
        .values({ project_id: inProject, contact_id: id, email, is_primary: true })
        .execute()
    }
    return id
  }

  async function deal(title: string, contactId: string | null, owner: string): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title,
        ...where,
        amount: 0,
        owner_id: owner,
        primary_contact_id: contactId,
        created_by: owner,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function member(permissions: object): Promise<SignedInUser> {
    const user = await h.signIn()
    const role = await h.owner
      .insertInto('role')
      .values({
        project_id: project,
        name: `Роль ${user.id}`,
        permissions: JSON.stringify(permissions),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: user.id, role_id: role.id })
      .execute()
    return user
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_search_windows')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Вікна')).id
    other = (await h.createProject(admin, 'Інший проєкт')).id
    manager = await h.signIn()
    await h.addMember(project, manager.id, 'manager')
    mixed = await member({
      actions: { deals: ['view'], contacts: ['view'] },
      scopes: {
        deals: { read: 'all', write: 'own' },
        contacts: { read: 'own', write: 'own' },
      },
    })
    dealsOnly = await member({
      actions: { deals: ['view'] },
      scopes: { deals: { read: 'all', write: 'own' } },
    })
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'main', name: 'Продаж', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    where = { pipeline_id: pipeline.id, stage_id: stage.id }

    mine = await contact('Ганна', ['044 555 01 02', '067 123 45 67'], {
      email: 'ganna@example.com',
      owner: manager.id,
    })
    foreign = await contact('Чужа', ['+380671234999'], {
      email: 'foreign@example.com',
      owner: admin.id,
    })
    await contact('Сусід', ['+380671234567'], { email: 'ganna@example.com', inProject: other })
    myDeal = await deal('Курс малювання', mine, manager.id)
    foreignDeal = await deal('Курс співу', foreign, admin.id)
  }, 120_000)

  afterAll(async () => {
    await h?.stop()
  })

  async function contacts(user: SignedInUser, q: string, extra = '') {
    const path = `/v1/contacts?limit=10&q=${encodeURIComponent(q)}${extra}`
    const res = await user.api('GET', path, { project })
    expect(res.status).toBe(200)
    return (await res.json()) as ContactView[]
  }

  async function search(user: SignedInUser, q: string, byContact = true) {
    const flag = byContact ? '&deals_by_contact=true' : ''
    const res = await user.api('GET', `/v1/search?q=${encodeURIComponent(q)}${flag}`, { project })
    expect(res.status).toBe(200)
    return ((await res.json()) as SearchResponse).deals
  }

  const ids = (rows: { id: string }[]) => rows.map((row) => row.id)

  it.each([
    ['часть номера', '067 123 45'],
    ['номер в другой записи', '+38 (067) 123-45-67'],
    ['вторая запись контакта', '555 01'],
    ['email', 'Ganna@Example.com'],
    ['часть email', 'ganna@'],
  ])('%s: контакт и его сделка находятся', async (_label, q) => {
    const [found, ...rest] = await contacts(manager, q)
    expect(rest).toEqual([])
    expect(found).toMatchObject({ id: mine, phones: ['044 555 01 02', '067 123 45 67'] })
    const deals = await search(manager, q)
    expect(deals).toEqual({
      items: [
        {
          id: myDeal,
          title: 'Курс малювання',
          status: 'open',
          archivedAt: null,
          contact: {
            firstName: 'Ганна',
            lastName: null,
            phones: ['044 555 01 02', '067 123 45 67'],
            emails: ['ganna@example.com'],
          },
        },
      ],
      hasMore: false,
    })
  })

  it('по имени — часть, опечатка; сделка — по названию', async () => {
    expect(ids(await contacts(manager, 'ганн'))).toEqual([mine])
    expect(ids(await contacts(manager, 'Г'))).toEqual([mine])
    expect(ids((await search(manager, 'малюв')).items)).toEqual([myDeal])
  })

  it('слияние сделок: сделка находится и по имени клиента, чужая — нет (тикет crm-deals/31)', async () => {
    for (const q of ['ганн', 'Гана']) {
      expect((await search(manager, q)).items, q).toMatchObject([
        { id: myDeal, contact: { firstName: 'Ганна' } },
      ])
    }
    expect(ids((await search(admin, 'чужа')).items)).toEqual([foreignDeal])
    // Чужая сделка менеджеру не видна; чужой клиент видной сделки по имени её не находит.
    for (const user of [manager, mixed, dealsOnly]) {
      expect(await search(user, 'чужа')).toEqual({ items: [], hasMore: false })
    }
    // Шапке клиента показывает своя группа: там поиск сделок прежний.
    expect((await search(admin, 'ганн', false)).items).toEqual([])
  })

  it('слияние сделок: выше — где имя или название похоже больше; сделка по «#номеру» — первой', async () => {
    const named = await contact('Орхідея', [], { owner: manager.id })
    const byName = await deal('Без назви', named, manager.id)
    const byTitle = await deal('Орхідейний сад', null, manager.id)
    const both = await deal('Орхідея — курс', named, manager.id)
    expect(ids((await search(manager, 'Орхідея')).items)).toEqual([byName, both, byTitle])
    const numbered = await deal('Лист 4455', null, manager.id)
    const linked = await deal('За номером', null, manager.id)
    await h.owner
      .insertInto('external_link')
      .values({
        project_id: project,
        entity_type: 'deal',
        entity_id: linked,
        source: 'pipedrive',
        external_id: '4455',
      })
      .execute()
    expect(ids((await search(manager, '#4455')).items)).toEqual([linked, numbered])
  })

  it('клиент вне охвата не находится и не считается — ни по номеру, ни по email', async () => {
    // Часть номера есть у обоих клиентов: администратор видит двоих, менеджер — своего.
    expect(ids(await contacts(admin, '067 1234')).sort()).toEqual([mine, foreign].sort())
    expect(ids((await search(admin, '067 1234')).items).sort()).toEqual(
      [myDeal, foreignDeal].sort(),
    )
    expect(ids(await contacts(manager, '067 1234'))).toEqual([mine])
    expect(await search(manager, '067 1234')).toMatchObject({
      items: [{ id: myDeal }],
      hasMore: false,
    })
    for (const q of ['+380671234999', '4999', 'foreign@example.com']) {
      expect(await contacts(manager, q), q).toEqual([])
      expect(await search(manager, q), q).toEqual({ items: [], hasMore: false })
    }
  })

  it('сделка видна, а её клиент — нет: по номеру она не находится, номера в ответе нет', async () => {
    for (const user of [mixed, dealsOnly]) {
      for (const q of ['+380671234999', '4999', 'foreign@example.com'])
        expect(await search(user, q), q).toEqual({ items: [], hasMore: false })
      expect((await search(user, 'співу')).items).toMatchObject([
        { id: foreignDeal, contact: null },
      ])
    }
  })

  it('без `deals_by_contact` поиск прежний: сделок по номеру нет, контакта в ответе нет', async () => {
    expect((await search(admin, '067 123 45 67', false)).items).toEqual([])
    const [found] = (await search(admin, 'співу', false)).items
    expect(found).not.toHaveProperty('contact')
  })

  it('слияние сделок: в ответе только сделки — контактов и организаций нет', async () => {
    for (const q of ['Ганна', '067 123 45 67']) {
      const path = `/v1/search?deals_by_contact=true&q=${encodeURIComponent(q)}`
      const body = (await (await admin.api('GET', path, { project })).json()) as SearchResponse
      expect(ids(body.deals.items), q).toEqual([myDeal])
      const none = { items: [], hasMore: false }
      expect(body, q).toMatchObject({ contacts: none, organizations: none })
    }
  })

  it('сделка без контакта находится по названию и по номеру Pipedrive, контакт — null; чужая — нет', async () => {
    const title = 'Франчайзі 90210'
    const own = await deal(title, null, manager.id)
    const alien = await deal(`${title} чужа`, null, admin.id)
    const linked = await deal('Лише назва', null, manager.id)
    await h.owner
      .insertInto('external_link')
      .values({
        project_id: project,
        entity_type: 'deal',
        entity_id: linked,
        source: 'pipedrive',
        external_id: '777001',
      })
      .execute()
    for (const byContact of [true, false]) {
      const found = { id: own, title, status: 'open', archivedAt: null }
      for (const q of ['франчайзі', '90210']) {
        const all = (await search(admin, q, byContact)).items
        expect(ids(all).sort(), q).toEqual([own, alien].sort())
        expect(await search(manager, q, byContact), q).toEqual({
          items: [byContact ? { ...found, contact: null } : found],
          hasMore: false,
        })
      }
      expect(ids((await search(manager, '777001', byContact)).items)).toEqual([linked])
    }
  })

  it('organizationId и limit действуют вместе с q', async () => {
    const organization = await h.owner
      .insertInto('organization')
      .values({ project_id: project, name: 'ТОВ Вигадане' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const extra = `&organizationId=${organization.id}`
    expect(await contacts(admin, '067 1234', extra)).toEqual([])
    await h.owner
      .updateTable('contact')
      .set({ organization_id: organization.id })
      .where('id', '=', mine)
      .execute()
    expect(ids(await contacts(admin, '067 1234', extra))).toEqual([mine])
    const one = await admin.api('GET', '/v1/contacts?limit=1&q=1234', { project })
    expect(await one.json()).toHaveLength(1)
  })

  it('длиннее 200 знаков — 400, как у быстрого поиска', async () => {
    const res = await admin.api('GET', `/v1/contacts?q=${'1'.repeat(201)}`, { project })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toEqual(pathError('INVALID_CONTACT', 'q'))
  })
})
