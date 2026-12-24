import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactListPage } from '../contacts/list.ts'
import type { OrganizationListPage } from '../organizations/list.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import type { DealOwner, DealsPage } from './board.ts'

// Откуда карточки берут имя ответственного без права «користувачі і ролі» (тикет
// crm-pipedrive-look/68): кандидаты — `GET /v1/deals/owners`, имя того, кого там нет, — строка
// списка записей, где он ответственный. Здесь — те же запросы, что шлёт клиент (deal-card-api.ts,
// custom-fields-api.tsx): имя приходит, только пока такая запись в охвате пользователя, а
// `GET /members` ему закрыт. Имена — выдуманные.

describe('имена ответственных без права «користувачі і ролі»', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let lead: SignedInUser
  let mate: SignedInUser
  let gone: SignedInUser
  let outsider: SignedInUser
  let project: string
  let otherProject: string

  async function get<T>(user: SignedInUser, path: string, inProject = project): Promise<T> {
    const res = await user.api('GET', path, { project: inProject })
    const text = await res.text()
    expect(res.status, text).toBe(200)
    return JSON.parse(text) as T
  }

  const dealOwnerName = async (user: SignedInUser, ownerId: string) => {
    const query = new URLSearchParams({
      owner: ownerId,
      status: 'any',
      archived: 'any',
      limit: '1',
    })
    const page = await get<DealsPage>(user, `/v1/deals?${query}`)
    return page.data.map((row) => row.ownerName)
  }
  const recordOwnerName = async (
    user: SignedInUser,
    entity: 'contacts' | 'organizations',
    ownerId: string,
  ) => {
    const filter = JSON.stringify({ and: [{ field: 'owner', op: 'eq', value: ownerId }] })
    const query = new URLSearchParams({ filter, limit: '1' })
    const page = await get<ContactListPage | OrganizationListPage>(
      user,
      `/v1/${entity}/list?${query}`,
    )
    return page.data.map((row) => row.ownerName)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_owner_names')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Імена А')).id
    otherProject = (await h.createProject(admin, 'Імена Б')).id
    const member = async (name: string, role: string) => {
      const user = await h.signIn()
      await h.owner.updateTable('user').set({ name }).where('id', '=', user.id).execute()
      await h.addMember(project, user.id, role)
      return user
    }
    lead = await member('Арсен Тестовий', 'teamlead')
    mate = await member('Богдана Вигадана', 'manager')
    gone = await member('Колишня Учасниця', 'manager')
    outsider = await member('Чужа Вигадана', 'manager')
    const created = await admin.api('POST', '/teams', {
      project,
      body: { name: 'Команда', leadUserId: lead.id },
    })
    expect(created.status).toBe(201)
    const { id: teamId } = (await created.json()) as { id: string }
    for (const user of [mate, gone]) {
      const res = await admin.api('PUT', `/members/${user.id}/team`, { project, body: { teamId } })
      expect(res.status).toBe(200)
    }

    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'names', name: 'Воронка', position: 90 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    /** Сделка ответственного `ownerId`; владелец её контакта — `contactOwnerId`. */
    const deal = async (ownerId: string, contactOwnerId: string | null, closed = false) => {
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: project, first_name: 'Клієнт', owner_id: contactOwnerId })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: 'Угода',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          amount: 0,
          currency: 'EUR',
          owner_id: ownerId,
          primary_contact_id: contact.id,
          status: closed ? 'won' : 'open',
          won_at: closed ? new Date() : null,
          archived_at: closed ? new Date() : null,
        })
        .execute()
    }
    // Контакт сделки `mate` числится за чужим для неё владельцем.
    await deal(mate.id, outsider.id)
    // Отключённая участница: её единственная сделка выиграна и в архиве.
    await deal(gone.id, null, true)
    await deal(outsider.id, null)
    await h.owner
      .insertInto('organization')
      .values({ project_id: project, name: 'Вигадана', owner_id: outsider.id })
      .execute()
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', project)
      .where('user_id', '=', gone.id)
      .execute()
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('тимлид: кандидаты — действующие своей команды; `GET /members` — 403', async () => {
    const owners = await get<DealOwner[]>(lead, '/v1/deals/owners')
    expect(owners).toEqual([
      { id: lead.id, name: 'Арсен Тестовий' },
      { id: mate.id, name: 'Богдана Вигадана' },
    ])
    expect((await lead.api('GET', '/members', { project })).status).toBe(403)
  })

  it('сделка: имя отключённого своей команды приходит, ответственного вне охвата — нет', async () => {
    expect(await dealOwnerName(lead, gone.id)).toEqual(['Колишня Учасниця'])
    expect(await dealOwnerName(lead, outsider.id)).toEqual([])
    expect(await dealOwnerName(mate, gone.id)).toEqual([])
  })

  it('контакт: менеджер видит имя чужого владельца своего контакта, но не всех подряд', async () => {
    expect(await recordOwnerName(mate, 'contacts', outsider.id)).toEqual(['Чужа Вигадана'])
    // Владелец без контактов в охвате менеджера — строки и имени нет.
    expect(await recordOwnerName(mate, 'contacts', lead.id)).toEqual([])
    // Владелец видит свой контакт, хотя сделка на нём чужая (тикет crm-deals/30), — и только его.
    expect(await recordOwnerName(outsider, 'contacts', outsider.id)).toEqual(['Чужа Вигадана'])
    expect(await dealOwnerName(outsider, mate.id)).toEqual([])
  })

  it('организация: охвата нет — имя владельца видно каждому, кто смотрит организации', async () => {
    expect(await recordOwnerName(mate, 'organizations', outsider.id)).toEqual(['Чужа Вигадана'])
  })

  it('изоляция: в другом проекте имени нет', async () => {
    const query = new URLSearchParams({ owner: gone.id, status: 'any', archived: 'any' })
    const page = await get<DealsPage>(admin, `/v1/deals?${query}`, otherProject)
    expect(page.data).toEqual([])
  })
})
