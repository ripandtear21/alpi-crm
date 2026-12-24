import { type FieldDefinitionSummary, type FieldGroupSummary, fullPermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { phoneRow } from '../contacts/phones.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'

// Условия фильтров не проверяют данные контакта из корзины (тикет crm-integrations-api/17):
// адрес страницы его регистрации, где бывают email и телефон, и поля `contact.*` сделки. Иначе
// перебор «містить …» по счётчику списка восстановил бы их по частям. Контакт удаляется и
// восстанавливается настоящими маршрутами. Имена, телефоны и адреса — выдуманные.

type Client = (path: string) => Promise<Response>

interface Condition {
  field: string
  op: string
  value?: unknown
}

const q = (filter: unknown) => encodeURIComponent(JSON.stringify(filter))
const sorted = (...ids: string[]) => ids.sort()

describe('условия по данным контакта из корзины', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let source: string
  let clients: [name: string, client: Client][]
  /** Ключ с охватом контактов «свои»: контакт чужой сделки ему не виден. */
  let ownContacts: Client
  let counter = 0

  const session: Client = (path) => admin.api('GET', path, { project })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function trash(contactId: string) {
    const res = await admin.api('DELETE', `/v1/contacts/${contactId}`, { project })
    expect(res.status, await res.text()).toBe(204)
  }

  const restore = async (contactId: string) =>
    json(await admin.api('POST', `/v1/contacts/${contactId}/restore`, { project }))

  async function createPipeline() {
    const n = ++counter
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `ftc${n}`, name: `Воронка ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id: pipeline.id, stage: stage.id }
  }

  async function createOrganization(): Promise<string> {
    const { id } = await h.owner
      .insertInto('organization')
      .values({ project_id: project, name: `Вигадка ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createContact(custom: Record<string, string> = {}): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: `Клієнт ${++counter}`,
        custom: JSON.stringify(custom),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Живая сделка; без `owner` — общей очереди: её контакты входят в охват «свои». */
  async function createDeal(
    pipeline: { id: string; stage: string },
    contact: string,
    options: { owner?: string; organization?: string } = {},
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stage,
        primary_contact_id: contact,
        organization_id: options.organization ?? null,
        owner_id: options.owner ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function register(contact: string, deal: string, pageUrl: string | null) {
    await h.owner
      .insertInto('registration')
      .values({
        project_id: project,
        intake_source_id: source,
        event_id: `evt-${++counter}`,
        contact_id: contact,
        deal_id: deal,
        form: 'Вебінар',
        page_url: pageUrl,
      })
      .execute()
  }

  /** id строк списка `path` по условиям `and`; у сделок — тех же, что насчитал счётчик. */
  async function found(client: Client, path: string, ...and: Condition[]): Promise<string[]> {
    const filter = q({ and })
    const { data } = await json<{ data: { id: string }[] }>(
      await client(`${path}?limit=100&filter=${filter}`),
    )
    if (path === '/v1/deals') {
      const { count } = await json<{ count: number }>(
        await client(`/v1/deals/count?filter=${filter}`),
      )
      expect(count, JSON.stringify(and)).toBe(data.length)
    }
    return data.map((row) => row.id).sort()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_filters_trashed_contact')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Проєкт')).id
    const created = await json<{ source: { id: string } }>(
      await admin.api('POST', '/v1/intake-sources', {
        project,
        body: { name: 'Лендінг', pipelineId: (await createPipeline()).id },
      }),
      201,
    )
    source = created.source.id
    const group = await json<FieldGroupSummary>(
      await admin.api('POST', '/v1/field-groups', {
        project,
        body: { entity: 'contact', nameUk: "Зв'язок" },
      }),
      201,
    )
    for (const [code, type] of [
      ['tel', 'phone'],
      ['mail', 'email'],
    ]) {
      await json<FieldDefinitionSummary>(
        await admin.api('POST', '/v1/fields', {
          project,
          body: { groupId: group.id, nameUk: `Поле ${code}`, code, type },
        }),
        201,
      )
    }
    const full = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, fullPermissions()),
    )
    const own = fullPermissions()
    own.scopes.contacts = { read: 'own', write: 'own' }
    const ownKey = await createApiKey(h, admin, project, await createRole(h, project, own))
    ownContacts = (path) => ownKey.api('GET', path)
    clients = [
      ['ключ, охват «все»', (path) => full.api('GET', path)],
      ['сессия, охват «все»', session],
      ['ключ, охват контактов «свои»', ownContacts],
    ]
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe('registration.pageUrl', () => {
    const URL_OF = (name: string) => `https://example.com/kurs?email=${name}@example.com`
    const page = (op: string, value?: string): Condition => ({
      field: 'registration.pageUrl',
      op,
      ...(value === undefined ? {} : { value }),
    })

    /**
     * Три живые сделки обычных контактов: в первой — регистрация человека `person` с адресом, во
     * второй — его же без адреса, в третьей — регистрация её основного контакта. Человек —
     * участник первых двух сделок, поэтому удаляется без них.
     */
    async function scenario() {
      const pipeline = await createPipeline()
      const person = await createContact()
      const open = async (organization: string) => {
        const contact = await createContact()
        return {
          contact,
          deal: await createDeal(pipeline, contact, { organization }),
          organization,
        }
      }
      const withUrl = await open(await createOrganization())
      const withoutUrl = await open(await createOrganization())
      const live = await open(await createOrganization())
      for (const { deal } of [withUrl, withoutUrl]) {
        await h.owner
          .insertInto('deal_participant')
          .values({ project_id: project, deal_id: deal, contact_id: person })
          .execute()
      }
      await register(person, withUrl.deal, URL_OF('olena'))
      await register(person, withoutUrl.deal, null)
      await register(live.contact, live.deal, URL_OF('petro'))
      const deals = (client: Client, condition: Condition) =>
        found(client, '/v1/deals', { field: 'pipeline', op: 'eq', value: pipeline.id }, condition)
      return { person, withUrl, withoutUrl, live, deals }
    }

    it('сделка не находится по адресу ни «містить», ни «не …»; «порожньо» не отличает закрытый адрес от пустого', async () => {
      const { person, withUrl, withoutUrl, live, deals } = await scenario()
      const [a, b, c] = [withUrl.deal, withoutUrl.deal, live.deal]
      // Условие, сделки до удаления человека, сделки после.
      const cases: [Condition, string[], string[]][] = [
        [page('contains', 'email=olena@'), [a], []],
        [page('starts_with', 'https://example.com/kurs?email=o'), [a], []],
        [page('eq', URL_OF('olena')), [a], []],
        [page('contains', 'email='), [a, c], [c]],
        [page('not_contains', 'zzz'), [a, c], [c]],
        [page('neq', 'https://example.com/'), [a, c], [c]],
        [page('not_empty'), [a, c], [c]],
        [page('empty'), [b], [a, b]],
        // Остальные поля регистрации не закрываются.
        [{ field: 'registration.form', op: 'eq', value: 'Вебінар' }, [a, b, c], [a, b, c]],
      ]
      const check = async (expected: (row: (typeof cases)[number]) => string[], when: string) => {
        for (const row of cases) {
          for (const [name, client] of clients) {
            expect(
              await deals(client, row[0]),
              `${when}, ${name}: ${JSON.stringify(row[0])}`,
            ).toEqual(sorted(...expected(row)))
          }
        }
      }
      await check((row) => row[1], 'до удаления')
      await trash(person)
      await check((row) => row[2], 'в корзине')
      await restore(person)
      await check((row) => row[1], 'после восстановления')
    })

    it('deal.registration.pageUrl в фильтрах контактов и организаций — то же', async () => {
      const { person, withUrl, live } = await scenario()
      const condition = (value: string): Condition => ({
        field: 'deal.registration.pageUrl',
        op: 'contains',
        value,
      })
      // Адреса всех тестов файла одинаковы, поэтому сверяются только строки этого сценария.
      const check = async (olena: boolean, when: string) => {
        for (const [path, key] of [
          ['/v1/contacts/list', 'contact'],
          ['/v1/organizations/list', 'organization'],
        ] as const) {
          const hidden = await found(session, path, condition('email=olena@'))
          expect(hidden.includes(withUrl[key]), `${when}: ${path}`).toBe(olena)
          expect(await found(session, path, condition('email=petro@')), when).toContain(live[key])
        }
      }
      await check(true, 'до удаления')
      await trash(person)
      await check(false, 'в корзине')
      await restore(person)
      await check(true, 'после восстановления')
    })
  })

  describe('поля contact.*', () => {
    it('телефон и email контакта: контакт в корзине не отвечает ни одному оператору, и «немає» тоже', async () => {
      const pipeline = await createPipeline()
      const keyed = async (phone: string, email: string) => {
        const contact_id = await createContact()
        const row = { project_id: project, contact_id, is_primary: true }
        await h.owner
          .insertInto('contact_phone')
          .values({ ...row, ...phoneRow(phone) })
          .execute()
        await h.owner
          .insertInto('contact_email')
          .values({ ...row, email })
          .execute()
        return contact_id
      }
      const person = await keyed('+380670001122', 'olena@example.com')
      const nameless = await createContact()
      const live = await keyed('+380670003344', 'petro@example.com')
      const bare = await createContact()
      await trash(person)
      await trash(nameless)
      // Живую сделку на контакте в корзине оставляет только перенос из Pipedrive. Сделки — общей
      // очереди: их контакты в охвате у всех трёх клиентов, поэтому скрывает их только корзина.
      const a = await createDeal(pipeline, person)
      const b = await createDeal(pipeline, nameless)
      const c = await createDeal(pipeline, live)
      const d = await createDeal(pipeline, bare)
      // Условие, сделки при контактах в корзине, сделки после восстановления.
      const cases: [Condition, string[], string[]][] = [
        [{ field: 'contact.phone', op: 'contains', value: '38067000' }, [c], [a, c]],
        [{ field: 'contact.phone', op: 'contains', value: '+380 (67) 000-11-22' }, [], [a]],
        [{ field: 'contact.phone', op: 'not_empty' }, [c], [a, c]],
        [{ field: 'contact.phone', op: 'empty' }, [d], [b, d]],
        [{ field: 'contact.email', op: 'contains', value: '@example.com' }, [c], [a, c]],
        [{ field: 'contact.email', op: 'eq', value: 'olena@example.com' }, [], [a]],
        [{ field: 'contact.email', op: 'not_empty' }, [c], [a, c]],
        [{ field: 'contact.email', op: 'empty' }, [d], [b, d]],
      ]
      const check = async (expected: (row: (typeof cases)[number]) => string[], when: string) => {
        for (const row of cases) {
          for (const [name, client] of clients) {
            const pipelineIs = { field: 'pipeline', op: 'eq', value: pipeline.id }
            expect(
              await found(client, '/v1/deals', pipelineIs, row[0]),
              `${when}, ${name}: ${JSON.stringify(row[0])}`,
            ).toEqual(sorted(...expected(row)))
          }
        }
      }
      await check((row) => row[1], 'в корзине')
      await restore(person)
      await restore(nameless)
      await check((row) => row[2], 'после восстановления')
    })

    it('свои поля «телефон» и «email»: контакт в корзине не отвечает ни одному оператору, как контакт вне охвата', async () => {
      const pipeline = await createPipeline()
      const person = await createContact({ tel: '+380670001122', mail: 'olena@example.com' })
      const alien = await createContact({ tel: '+380670003344', mail: 'petro@example.com' })
      const deals = (client: Client, condition: Condition) =>
        found(client, '/v1/deals', { field: 'pipeline', op: 'eq', value: pipeline.id }, condition)
      await trash(person)
      // Живую сделку на контакте в корзине оставляет только перенос из Pipedrive.
      const ofPerson = await createDeal(pipeline, person)
      const ofAlien = await createDeal(pipeline, alien, { owner: admin.id })
      const cases: [Condition, string[]][] = [
        [{ field: 'contact.custom.tel', op: 'contains', value: '000' }, [ofPerson, ofAlien]],
        [{ field: 'contact.custom.tel', op: 'eq', value: '+380670001122' }, [ofPerson]],
        [{ field: 'contact.custom.mail', op: 'starts_with', value: 'olena' }, [ofPerson]],
        [{ field: 'contact.custom.mail', op: 'neq', value: 'a@example.com' }, [ofPerson, ofAlien]],
        [{ field: 'contact.custom.mail', op: 'not_empty' }, [ofPerson, ofAlien]],
        [{ field: 'contact.custom.mail', op: 'empty' }, []],
      ]
      for (const [condition, all] of cases) {
        const label = JSON.stringify(condition)
        const withoutPerson = all.filter((id) => id !== ofPerson)
        expect(await deals(session, condition), label).toEqual(withoutPerson)
        // Контакт чужой сделки вне охвата «свои», контакт в корзине — в охвате: пусто у обоих.
        expect(await deals(ownContacts, condition), label).toEqual([])
      }
      await restore(person)
      for (const [condition, all] of cases) {
        const label = `после восстановления: ${JSON.stringify(condition)}`
        expect(await deals(session, condition), label).toEqual(sorted(...all))
        expect(await deals(ownContacts, condition), label).toEqual(
          all.filter((id) => id === ofPerson),
        )
      }
    })
  })
})
