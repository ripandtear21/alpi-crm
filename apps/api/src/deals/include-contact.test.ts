import { withProject } from '@alpi/db'
import { fullPermissions, type ListCount, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { phoneRow } from '../contacts/phones.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { type BoardDeal, type DealsPage, listDealsPage } from './board.ts'

// Основной контакт с телефонами и email в строке списка сделок (`include=contact`, тикет
// crm-integrations-api/04) на настоящем PostgreSQL, API ходит ролью приложения: ключом и
// сессией. Чего роль видеть не вправе — чужой контакт, контакты без права «смотреть», контакт в
// корзине или слитый, другой проект, — того нет нигде в теле ответа, а не только в `contact`.
// Число запросов к базе не зависит от числа строк. Имена, телефоны и адреса — выдуманные.

interface Pipeline {
  id: string
  stage: string
}

interface SeededContact {
  id: string
  name: string
  phones: string[]
  emails: string[]
}

describe('include=contact в списке сделок', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  let pipelineA: Pipeline
  /** Ключ проекта A со всеми правами. */
  let full: KeyClient
  /** Охват сделок «все», контактов — «свои»: созданные ключом и из сделок общей очереди. */
  let ownContacts: KeyClient
  /** Сделки — все, права «контакты: смотреть» нет. */
  let noContacts: KeyClient
  /** Ключ проекта B со всеми правами. */
  let foreign: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createPipeline(projectId: string): Promise<Pipeline> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `inc${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, stage: stage.id }
  }

  /** Контакт с телефоном и email (или с перечисленными); первый в списке — основной. */
  async function createContact(
    options: { projectId?: string; phones?: string[]; emails?: string[] } = {},
  ): Promise<SeededContact> {
    const n = ++counter
    const projectId = options.projectId ?? projectA
    const phones = options.phones ?? [`+38067${String(n).padStart(7, '0')}`]
    const emails = options.emails ?? [`person${n}@example.com`]
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт${n}`, last_name: 'Тестовий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const [index, phone] of phones.entries()) {
      await h.owner
        .insertInto('contact_phone')
        .values({
          project_id: projectId,
          contact_id: id,
          ...phoneRow(phone),
          is_primary: index === 0,
        })
        .execute()
    }
    for (const [index, email] of emails.entries()) {
      await h.owner
        .insertInto('contact_email')
        .values({ project_id: projectId, contact_id: id, email, is_primary: index === 0 })
        .execute()
    }
    return { id, name: `Клієнт${n} Тестовий`, phones, emails }
  }

  /** Сделка в обход API; без `owner` — общая очередь. */
  async function seedDeal(options: {
    contact: string
    pipeline: Pipeline
    projectId?: string
    owner?: string
    won?: boolean
  }): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: options.projectId ?? projectA,
        title: `Угода ${String(++counter).padStart(4, '0')}`,
        pipeline_id: options.pipeline.id,
        stage_id: options.pipeline.stage,
        primary_contact_id: options.contact,
        owner_id: options.owner ?? null,
        status: options.won ? 'won' : 'open',
        won_at: options.won ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  type Get = (path: string) => Promise<Response>
  const byKey =
    (key: KeyClient): Get =>
    (path) =>
      key.api('GET', path)
  const bySession: Get = (path) => admin.api('GET', path, { project: projectA })

  /** Строки воронки: по id и всё тело ответа текстом — искать в нём утечки. */
  async function list(get: Get, pipeline: Pipeline, query = '&include=contact') {
    const res = await get(`/v1/deals?pipeline=${pipeline.id}&status=any${query}`)
    const text = await res.text()
    expect(res.status, text).toBe(200)
    const page = JSON.parse(text) as DealsPage
    return { text, data: page.data, byId: new Map(page.data.map((row) => [row.id, row])) }
  }

  /** Телефонов и email контакта в теле ответа нет ни в каком поле. */
  function expectNoKeys(text: string, contact: SeededContact) {
    for (const secret of [...contact.phones, ...contact.emails]) expect(text).not.toContain(secret)
  }

  /** Строка ответа, какой её ждём: основные — первые. */
  const contactOf = (contact: SeededContact) => ({
    id: contact.id,
    name: contact.name,
    phones: contact.phones.map((phone, index) => ({ phone, isPrimary: index === 0 })),
    emails: contact.emails.map((email, index) => ({ email, isPrimary: index === 0 })),
  })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_include_contact')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Проєкт А')).id
    projectB = (await h.createProject(admin, 'Проєкт Б')).id
    await h.addMember(projectA, manager.id)
    pipelineA = await createPipeline(projectA)
    const key = async (projectId: string, change: (p: RolePermissions) => void = () => {}) => {
      const permissions = fullPermissions()
      change(permissions)
      return createApiKey(h, admin, projectId, await createRole(h, projectId, permissions))
    }
    full = await key(projectA)
    ownContacts = await key(projectA, (p) => {
      p.scopes.contacts = { read: 'own', write: 'own' }
    })
    noContacts = await key(projectA, (p) => {
      p.actions.contacts = []
    })
    foreign = await key(projectB)
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('все телефоны и email основного контакта, основные — первыми (ключом и сессией)', async () => {
    const pipeline = await createPipeline(projectA)
    // Основные — не первые по алфавиту; остальные — по алфавиту.
    const person = await createContact({
      phones: ['+380671112233', '+380501112233', '+380631112233'],
      emails: ['olena@example.com', 'a@example.com'],
    })
    const silent = await createContact({ phones: [], emails: [] })
    // Две сделки одного человека: контакт есть у обеих.
    const open = await seedDeal({ contact: person.id, pipeline, owner: manager.id })
    const won = await seedDeal({ contact: person.id, pipeline, won: true })
    const empty = await seedDeal({ contact: silent.id, pipeline })
    for (const get of [byKey(full), bySession]) {
      const { data, byId } = await list(get, pipeline)
      expect(data).toHaveLength(3)
      expect(byId.get(open)?.contact).toEqual(contactOf(person))
      expect(byId.get(won)?.contact).toEqual(contactOf(person))
      expect(byId.get(empty)?.contact).toEqual({
        id: silent.id,
        name: silent.name,
        phones: [],
        emails: [],
      })
    }
  })

  it('контакт вне охвата контактов ключа — null; его телефона, email и имени нет во всём ответе', async () => {
    const pipeline = await createPipeline(projectA)
    const hidden = await createContact()
    const visible = await createContact()
    const hiddenDeal = await seedDeal({ contact: hidden.id, pipeline, owner: manager.id })
    const visibleDeal = await seedDeal({ contact: visible.id, pipeline })
    const { text, data, byId } = await list(byKey(ownContacts), pipeline)
    expect(data).toHaveLength(2)
    expect(byId.get(hiddenDeal)).toMatchObject({ contact: null, contactName: null })
    expect(byId.get(visibleDeal)?.contact).toEqual(contactOf(visible))
    expectNoKeys(text, hidden)
    expect(text).not.toContain(hidden.name)
  })

  it('без права «контакты: смотреть» — null у всех строк, телефонов и email нет во всём ответе', async () => {
    const pipeline = await createPipeline(projectA)
    const people = [await createContact(), await createContact()]
    await seedDeal({ contact: people[0]?.id ?? '', pipeline, owner: manager.id })
    await seedDeal({ contact: people[1]?.id ?? '', pipeline })
    const { text, data } = await list(byKey(noContacts), pipeline)
    expect(data.map((row) => row.contact)).toEqual([null, null])
    for (const person of people) expectNoKeys(text, person)
  })

  it('контакт в корзине и слитый — null, как 404 карточки контакта', async () => {
    const pipeline = await createPipeline(projectA)
    const survivor = await createContact()
    const trashed = await createContact()
    const merged = await createContact()
    const trashedDeal = await seedDeal({ contact: trashed.id, pipeline })
    const mergedDeal = await seedDeal({ contact: merged.id, pipeline })
    await h.owner
      .updateTable('contact')
      .set({ deleted_at: new Date() })
      .where('id', '=', trashed.id)
      .execute()
    await h.owner
      .updateTable('contact')
      .set({ merged_into_id: survivor.id, merged_at: new Date() })
      .where('id', '=', merged.id)
      .execute()
    for (const { id } of [trashed, merged]) {
      expect((await full.api('GET', `/v1/contacts/${id}`)).status).toBe(404)
    }
    const { text, byId } = await list(byKey(full), pipeline)
    expect(byId.get(trashedDeal)?.contact).toBeNull()
    expect(byId.get(mergedDeal)?.contact).toBeNull()
    for (const person of [trashed, merged]) expectNoKeys(text, person)
  })

  it('ключ проекта B не получает контактов проекта A, даже с тем же телефоном', async () => {
    const phone = '+380931112233'
    const pipeline = await createPipeline(projectA)
    const pipelineB = await createPipeline(projectB)
    const personA = await createContact({ phones: [phone], emails: ['a-side@example.com'] })
    const personB = await createContact({
      projectId: projectB,
      phones: [phone],
      emails: ['b-side@example.com'],
    })
    await seedDeal({ contact: personA.id, pipeline })
    const dealB = await seedDeal({
      contact: personB.id,
      pipeline: pipelineB,
      projectId: projectB,
    })
    expect((await list(byKey(foreign), pipeline)).data).toEqual([])
    const res = await foreign.api('GET', '/v1/deals?include=contact')
    const text = await res.text()
    const { data } = JSON.parse(text) as DealsPage
    expect(data.map((row) => [row.id, row.contact])).toEqual([[dealB, contactOf(personB)]])
    expect(text).not.toContain('a-side@example.com')
    expect(text).not.toContain(personA.id)
  })

  it('без include поля contact нет, а остальные поля строки от include не меняются', async () => {
    const pipeline = await createPipeline(projectA)
    const person = await createContact()
    await seedDeal({ contact: person.id, pipeline })
    for (const get of [byKey(full), bySession]) {
      const plain = await list(get, pipeline, '')
      expect(plain.data).toHaveLength(1)
      expect(plain.data[0]).not.toHaveProperty('contact')
      expectNoKeys(plain.text, person)
      const { data } = await list(get, pipeline)
      const { contact, ...rest } = data[0] as BoardDeal
      expect(contact).toEqual(contactOf(person))
      expect(rest).toEqual(plain.data[0])
    }
  })

  it('неизвестное значение include — 400 с путём к параметру', async () => {
    for (const get of [byKey(full), bySession]) {
      for (const value of ['organization', 'contact,organization', 'Contact', '']) {
        const res = await get(`/v1/deals?include=${encodeURIComponent(value)}`)
        expect([value, res.status, await problemOf(res)]).toEqual([
          value,
          400,
          pathError('INVALID_DEAL', 'include'),
        ])
      }
    }
  })

  it('канбан и счётчик include пропускают: поля contact нет', async () => {
    const pipeline = await createPipeline(projectA)
    const person = await createContact()
    await seedDeal({ contact: person.id, pipeline })
    for (const get of [byKey(full), bySession]) {
      const kanban = await list(get, pipeline, '&view=kanban&include=contact')
      expect(kanban.data).toHaveLength(1)
      expect(kanban.data[0]).not.toHaveProperty('contact')
      expectNoKeys(kanban.text, person)
      const count = await json<ListCount>(
        await get(`/v1/deals/count?pipeline=${pipeline.id}&include=contact`),
      )
      expect(count).toEqual({ count: 1, approximate: false })
    }
  })

  it('страница из 200 сделок — столько же запросов к базе, сколько из 5; без права — ни одного лишнего', async () => {
    const pipeline = await createPipeline(projectA)
    const ids = await h.owner
      .insertInto('contact')
      .values(
        Array.from({ length: 200 }, (_, i) => ({
          project_id: projectA,
          first_name: `Особа ${i}`,
        })),
      )
      .returning('id')
      .execute()
    await h.owner
      .insertInto('contact_phone')
      .values(
        ids.flatMap(({ id }, i) => [
          {
            project_id: projectA,
            contact_id: id,
            ...phoneRow(`+38050${String(i).padStart(7, '0')}`),
            is_primary: true,
          },
          {
            project_id: projectA,
            contact_id: id,
            ...phoneRow(`+38063${String(i).padStart(7, '0')}`),
            is_primary: false,
          },
        ]),
      )
      .execute()
    await h.owner
      .insertInto('deal')
      .values(
        ids.map(({ id }, i) => ({
          project_id: projectA,
          title: `Сторінка ${String(i).padStart(3, '0')}`,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stage,
          primary_contact_id: id,
          owner_id: null,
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
    const countFor = async (
      limit: number,
      includeContact: boolean,
      permissions = fullPermissions(),
    ) =>
      withProject(counting, projectA, async (trx) => {
        queries = 0
        const page = await listDealsPage(
          {
            db: trx,
            projectId: projectA,
            actorId: admin.id,
            permissions,
            scope: { read: 'all', write: 'all' },
            viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
          },
          {
            status: 'any',
            archived: 'false',
            zones: zonesOf('Europe/Kyiv', null),
            pipelineId: pipeline.id,
          },
          { limit, sort: { column: 'title', direction: 'asc' }, includeContact },
        )
        return { data: page.data, queries }
      })

    const plain = await countFor(200, false)
    const five = await countFor(5, true)
    const all = await countFor(200, true)
    expect(five.data).toHaveLength(5)
    expect(all.data).toHaveLength(200)
    for (const [i, row] of all.data.entries()) {
      expect(row.contact?.phones).toEqual([
        { phone: `+38050${String(i).padStart(7, '0')}`, isPrimary: true },
        { phone: `+38063${String(i).padStart(7, '0')}`, isPrimary: false },
      ])
    }
    expect(all.queries).toBe(five.queries)
    // Телефоны и email — два запроса на страницу сверх прежних.
    expect(all.queries).toBe(plain.queries + 2)

    // Право проверяется до запроса телефонов: без него их не читают вовсе.
    const denied = fullPermissions()
    denied.actions.contacts = []
    const without = await countFor(200, true, denied)
    expect(without.data.every((row) => row.contact === null)).toBe(true)
    expect(without.queries).toBe(plain.queries)
  }, 60_000)

  it('OpenAPI описывает include у выдачи и поле contact строки; у счётчика include нет', async () => {
    interface Document {
      paths: Record<
        string,
        Record<
          string,
          { parameters?: { name: string; description?: string; schema?: { enum?: string[] } }[] }
        >
      >
      components: {
        schemas: Record<
          string,
          { properties?: Record<string, { description?: string }>; required?: string[] }
        >
      }
    }
    const doc = await json<Document>(await h.app.request('/v1/openapi.json', {}))
    const include = (path: string) =>
      doc.paths[path]?.get?.parameters?.find((p) => p.name === 'include')
    expect(include('/deals')?.schema?.enum).toEqual(['contact'])
    expect(include('/deals')?.description).toContain('contact')
    expect(include('/deals/count')).toBeUndefined()
    const item = doc.components.schemas.DealListItem
    expect(item?.required).not.toContain('contact')
    const contact = JSON.stringify(item?.properties?.contact)
    for (const name of ['id', 'name', 'phones', 'emails', 'phone', 'email', 'isPrimary']) {
      expect(contact).toContain(`"${name}"`)
    }
    expect(contact).toContain('null')
  })

  it('курсор: вторая страница тоже с контактами', async () => {
    const people = [await createContact(), await createContact()]
    for (const person of people) await seedDeal({ contact: person.id, pipeline: pipelineA })
    const query = `/v1/deals?pipeline=${pipelineA.id}&include=contact&sort=title:asc&limit=1`
    const first = await json<DealsPage>(await full.api('GET', query))
    const second = await json<DealsPage>(
      await full.api('GET', `${query}&cursor=${encodeURIComponent(first.next_cursor ?? '')}`),
    )
    expect([...first.data, ...second.data].map((row) => row.contact?.id)).toEqual(
      people.map((person) => person.id),
    )
  })
})
