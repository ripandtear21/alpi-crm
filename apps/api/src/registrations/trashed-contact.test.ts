import { fullPermissions, type Page } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { RegistrationSchema } from './openapi.ts'
import type { RegistrationView } from './registrations.ts'

// Регистрации контакта из корзины (тикет crm-integrations-api/16): строка отдаётся, персональные
// данные в ней пусты — у сессии и у ключа, при любом охвате контактов. Контакт удаляется и
// восстанавливается настоящими маршрутами; строки пишутся служебным подключением. Каждый тест
// берёт свои сутки, чтобы не видеть чужих строк. Имена, телефоны и email — выдуманные.

type Client = (path: string) => Promise<Response>

/** Всё, чего не должно быть в тексте ответа о контакте из корзины. */
const PERSONAL = /olena|олена|вигадана|38067|067 000|"\+380"/i

/** Девять закрытых полей: восемь на верхнем уровне и лишние ключи просмотра. */
const closed = (open: RegistrationView): RegistrationView => ({
  ...open,
  name: null,
  phone: null,
  phoneRaw: null,
  dialCode: null,
  email: null,
  pageUrl: null,
  referrer: null,
  extra: {},
  view: open.view && { ...open.view, extra: null },
})

describe('регистрации контакта из корзины', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let pipeline: string
  let stage: string
  let source: string
  /** Охваты «все» и охват контактов «свои» (сделки — все). */
  let full: KeyClient
  let ownContacts: KeyClient
  let clients: [name: string, client: Client][]
  let counter = 0
  let days = 0

  /** Новые сутки: запрос списка за них и время внутри них. */
  function newDay() {
    const start = Date.UTC(2026, 0, 1) + ++days * 86_400_000
    const iso = (ms: number) => new Date(start + ms).toISOString()
    return {
      list: `/v1/registrations?${new URLSearchParams({ from: iso(0), to: iso(86_400_000) })}`,
      at: (minutes: number) => iso(minutes * 60_000),
    }
  }

  async function read(res: Response, status = 200): Promise<string> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text
  }

  const json = async <T>(res: Response, status = 200) => JSON.parse(await read(res, status)) as T

  async function createContact(): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Живая сделка общей очереди с основным контактом `primary` и участником `participant`. */
  async function createDeal(primary: string, participant?: string): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline,
        stage_id: stage,
        primary_contact_id: primary,
        owner_id: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    if (participant !== undefined) {
      await h.owner
        .insertInto('deal_participant')
        .values({ project_id: project, deal_id: id, contact_id: participant })
        .execute()
    }
    return id
  }

  /** Регистрация со всеми персональными данными и просмотром вебинара. */
  async function register(contactId: string, dealId: string | null, at: string): Promise<string> {
    const { id } = await h.owner
      .insertInto('registration')
      .values({
        project_id: project,
        intake_source_id: source,
        event_id: `evt-${++counter}`,
        contact_id: contactId,
        deal_id: dealId,
        created_at: at,
        name: 'Олена Вигадана',
        phone: '+380670000001',
        phone_raw: '067 000 00 01',
        dial_code: '+380',
        email: 'olena@example.test',
        page_url: 'https://example.test/kurs?email=olena@example.test',
        referrer: 'https://example.test/form?phone=380670000001',
        webinar: 'Вебінар 12 листопада',
        extra: JSON.stringify({ telegram: '@olena_vyhadana' }),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .updateTable('registration')
      .set({
        view_started_at: at,
        view_updated_at: at,
        view_minutes: 65,
        view_extra: JSON.stringify({ chat: 'olena@example.test' }),
      })
      .where('id', '=', id)
      .execute()
    return id
  }

  const session = (method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) =>
    admin.api(method, path, { project, ...(body && { body }) })

  const trash = async (contactId: string) =>
    read(await session('DELETE', `/v1/contacts/${contactId}`), 204)

  const page = async (client: Client, path: string) =>
    (await json<Page<RegistrationView>>(await client(path))).data

  /**
   * Контакт без своих сделок, участник живой сделки другого контакта, и две его регистрации: без
   * сделки и в этой сделке. Участие открывает контакт и охвату «свои» (сделка — общей очереди).
   */
  async function scenario() {
    const day = newDay()
    const contact = await createContact()
    const deal = await createDeal(await createContact(), contact)
    const orphan = await register(contact, null, day.at(1))
    const ofDeal = await register(contact, deal, day.at(2))
    return { day, contact, deal, orphan, ofDeal }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_registrations_trashed_contact')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Проєкт')).id
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'trashed', name: 'Воронка', position: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stage = (
      await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline, name: 'Етап 1', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const created = await json<{ source: { id: string } }>(
      await session('POST', '/v1/intake-sources', { name: 'Лендінг', pipelineId: pipeline }),
      201,
    )
    source = created.source.id
    full = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
    const own = fullPermissions()
    own.scopes.contacts = { read: 'own', write: 'own' }
    ownContacts = await createApiKey(h, admin, project, await createRole(h, project, own))
    clients = [
      ['ключ, охват «все»', (path) => full.api('GET', path)],
      ['сессия, охват «все»', (path) => session('GET', path)],
      ['ключ, охват контактов «свои»', (path) => ownContacts.api('GET', path)],
    ]
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('список за период, регистрация по id и список сделки: строки есть, девять полей пусты', async () => {
    const { day, contact, deal, orphan, ofDeal } = await scenario()
    const paths = [
      day.list,
      `/v1/registrations/${orphan}`,
      `/v1/registrations/${ofDeal}`,
      `/v1/deals/${deal}/registrations`,
    ]
    const open = await page((path) => full.api('GET', path), day.list)
    expect(open.map((r) => r.id)).toEqual([orphan, ofDeal])
    const [first, second] = open as [RegistrationView, RegistrationView]
    // До удаления данные видны каждому: иначе проверка после него ничего бы не значила.
    for (const [name, client] of clients) {
      for (const path of paths) expect(await read(await client(path)), name).toMatch(PERSONAL)
    }

    await trash(contact)

    for (const [name, client] of clients) {
      const [list, byId, byIdOfDeal, ofDealList] = await Promise.all(
        paths.map(async (path) => {
          const text = await read(await client(path))
          expect(text, `${name}: ${path}`).not.toMatch(PERSONAL)
          return JSON.parse(text)
        }),
      )
      expect(list.data, name).toEqual([closed(first), closed(second)])
      expect(byId, name).toEqual(closed(first))
      expect(byIdOfDeal, name).toEqual(closed(second))
      expect(ofDealList.data, name).toEqual([closed(second)])
      RegistrationSchema.parse(byId)
    }
  })

  it('список контакта из корзины — 404, как несуществующий', async () => {
    const { contact, orphan, ofDeal } = await scenario()
    const path = `/v1/contacts/${contact}/registrations`
    for (const [name, client] of clients) {
      expect(
        (await page(client, path)).map((r) => r.id),
        name,
      ).toEqual([ofDeal, orphan])
    }
    await trash(contact)
    for (const [name, client] of clients) {
      const res = await client(path)
      expect(res.status, name).toBe(404)
      expect((await problemOf(res)).code, name).toBe('CONTACT_NOT_FOUND')
    }
  })

  it('на одной странице: обычный контакт отдаёт данные, контакт из корзины — нет', async () => {
    const { day, contact, deal, orphan, ofDeal } = await scenario()
    const live = await createContact()
    const ofLive = await register(live, deal, day.at(3))
    await trash(contact)
    const emails = (rows: RegistrationView[]) => rows.map((r) => [r.id, r.email])
    for (const [name, client] of clients.slice(0, 2)) {
      expect(emails(await page(client, day.list)), name).toEqual([
        [orphan, null],
        [ofDeal, null],
        [ofLive, 'olena@example.test'],
      ])
      expect(emails(await page(client, `/v1/deals/${deal}/registrations`)), name).toEqual([
        [ofLive, 'olena@example.test'],
        [ofDeal, null],
      ])
    }
  })

  it('после восстановления контакта данные снова видны целиком', async () => {
    const { day, contact } = await scenario()
    const client: Client = (path) => full.api('GET', path)
    const before = await page(client, day.list)
    await trash(contact)
    expect(await page(client, day.list)).toEqual(before.map(closed))
    await read(await session('POST', `/v1/contacts/${contact}/restore`))
    for (const [name, reader] of clients) {
      expect(await page(reader, day.list), name).toEqual(before)
    }
  })

  it('слияние: регистрации слитого — у оставшегося, и его корзина закрывает и их', async () => {
    const day = newDay()
    const [survivor, merged] = [await createContact(), await createContact()]
    const id = await register(merged, null, day.at(1))
    await read(
      await session('POST', `/v1/contacts/${survivor}/merge`, { merge_contact_id: merged }),
    )
    const client: Client = (path) => full.api('GET', path)
    const [open] = await page(client, day.list)
    expect(open).toMatchObject({ id, contactId: survivor, email: 'olena@example.test' })
    await trash(survivor)
    expect(await page(client, day.list)).toEqual([closed(open as RegistrationView)])

    // Строка, оставшаяся у самого слитого контакта (слияние таких не оставляет), закрыта.
    await h.owner
      .updateTable('registration')
      .set({ contact_id: merged })
      .where('id', '=', id)
      .execute()
    expect(await page(client, day.list)).toEqual([
      { ...closed(open as RegistrationView), contactId: merged },
    ])
  })

  it('GET /v1/openapi.json называет корзину в описаниях всех четырёх маршрутов', async () => {
    const doc = await json<{ paths: Record<string, { get?: { description?: string } }> }>(
      await full.api('GET', '/v1/openapi.json'),
    )
    for (const path of [
      '/registrations',
      '/registrations/{id}',
      '/deals/{id}/registrations',
      '/contacts/{id}/registrations',
    ]) {
      expect(doc.paths[path]?.get?.description, path).toMatch(/контакт в корзине/)
    }
  })
})
