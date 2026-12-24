import { fullPermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { phoneRow } from '../contacts/phones.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { DealsPage } from './board.ts'

// Колонки `contact.phone` и `contact.email` списка сделок у контакта в корзине (тикет
// crm-integrations-api/17): null у сессии и у ключа, при любом охвате контактов. Контакт
// удаляется и восстанавливается настоящими маршрутами. Живую сделку с таким контактом API не
// оставляет (сделки уходят в корзину вместе с ним), её оставляет перенос из Pipedrive, поэтому
// основной контакт ставится сделке служебным подключением. Телефоны и email — выдуманные.

type Client = (path: string) => Promise<Response>

const COLUMNS = 'title,contact.phone,contact.email'

describe('колонки телефона и email контакта из корзины', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let clients: [name: string, client: Client][]
  let counter = 0

  const session: Client = (path) => admin.api('GET', path, { project })

  async function read(res: Response, status = 200): Promise<string> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text
  }

  /** Контакт с двумя телефонами и двумя email; `keys` — все четыре значения. */
  async function createContact() {
    const n = String(++counter).padStart(4, '0')
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт ${n}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const phones = [`+38067000${n}`, `+38050000${n}`] as const
    const emails = [`main${n}@example.com`, `extra${n}@example.com`] as const
    const row = { project_id: project, contact_id: id }
    await h.owner
      .insertInto('contact_phone')
      .values(phones.map((phone, i) => ({ ...row, ...phoneRow(phone), is_primary: i === 0 })))
      .execute()
    await h.owner
      .insertInto('contact_email')
      .values(emails.map((email, i) => ({ ...row, email, is_primary: i === 0 })))
      .execute()
    return { id, phone: phones[0], email: emails[0], keys: [...phones, ...emails] }
  }

  /**
   * Своя воронка с двумя живыми сделками общей очереди: у первой основной контакт в корзине, у
   * второй — обычный.
   */
  async function scenario() {
    const n = ++counter
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `tcc${n}`, name: `Воронка ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = async (contactId: string, title: string) => {
      const { id } = await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title,
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: contactId,
          owner_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }
    const trashed = await createContact()
    const live = await createContact()
    await read(await admin.api('DELETE', `/v1/contacts/${trashed.id}`, { project }), 204)
    return {
      trashed,
      live,
      trashedDeal: await deal(trashed.id, 'Угода 1'),
      liveDeal: await deal(live.id, 'Угода 2'),
      query: `pipeline=${pipeline.id}&sort=title:asc`,
    }
  }

  /** Телефон и email строк списка и текст ответа целиком. */
  async function list(client: Client, query: string) {
    const text = await read(await client(`/v1/deals?${query}&columns=${COLUMNS}`))
    const { data } = JSON.parse(text) as DealsPage
    return { text, rows: data.map((row) => [row.id, row.contactPhone, row.contactEmail]) }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deals_trashed_contact_columns')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Проєкт')).id
    const full = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, fullPermissions()),
    )
    // Охват контактов «свои»: контакты сделок общей очереди в него входят, и в корзине тоже.
    const own = fullPermissions()
    own.scopes.contacts = { read: 'own', write: 'own' }
    const ownContacts = await createApiKey(h, admin, project, await createRole(h, project, own))
    clients = [
      ['ключ, охват «все»', (path) => full.api('GET', path)],
      ['сессия, охват «все»', session],
      ['ключ, охват контактов «свои»', (path) => ownContacts.api('GET', path)],
    ]
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('список и канбан: у контакта в корзине null, у соседней сделки данные есть', async () => {
    const { trashed, live, trashedDeal, liveDeal, query } = await scenario()
    for (const [name, client] of clients) {
      for (const view of ['', '&view=kanban', '&include=contact']) {
        const { text, rows } = await list(client, `${query}${view}`)
        expect(rows, `${name} ${view}`).toEqual([
          [trashedDeal, null, null],
          [liveDeal, live.phone, live.email],
        ])
        for (const value of trashed.keys) expect(text, `${name} ${view}`).not.toContain(value)
      }
    }
  })

  it('после восстановления контакта данные снова видны', async () => {
    const { trashed, live, trashedDeal, liveDeal, query } = await scenario()
    await read(await admin.api('POST', `/v1/contacts/${trashed.id}/restore`, { project }))
    for (const [name, client] of clients) {
      expect((await list(client, query)).rows, name).toEqual([
        [trashedDeal, trashed.phone, trashed.email],
        [liveDeal, live.phone, live.email],
      ])
    }
  })

  it('выгрузка: колонок телефона и email у неё нет (400), в файле данных контакта нет', async () => {
    const { trashed, query } = await scenario()
    for (const column of ['contact.phone', 'contact.email']) {
      const res = await session(`/v1/deals/export.csv?${query}&columns=title,${column}`)
      expect(res.status, column).toBe(400)
      expect(await problemOf(res), column).toEqual(pathError('INVALID_DEAL', 'columns'))
    }
    const file = await read(await session(`/v1/deals/export.csv?${query}`))
    expect(file).toContain('Угода 1')
    expect(file).toContain('Угода 2')
    for (const value of trashed.keys) expect(file).not.toContain(value)
  })

  it('GET /v1/openapi.json называет корзину в описаниях contactPhone и contactEmail', async () => {
    const doc = JSON.parse(await read(await session('/v1/openapi.json'))) as {
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> }
    }
    const properties = doc.components.schemas.DealListItem?.properties
    for (const name of ['contactPhone', 'contactEmail']) {
      expect(properties?.[name], name).toMatchObject({
        description: expect.stringMatching(/контакт в корзине/),
      })
    }
  })
})
