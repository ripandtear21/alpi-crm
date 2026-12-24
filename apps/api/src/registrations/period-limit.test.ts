import { fullPermissions, type Page, type Scope } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { RegistrationView } from './registrations.ts'

// Предел периода `GET /v1/registrations` (тикет crm-integrations-api/19): с охватом чтения сделок
// уже «все» `from` обязателен, а период — не длиннее 31 × 24 часов, на каждой странице. Сессией
// и ключом API на настоящем PostgreSQL. Прочие правила маршрута — period.test.ts.

const HOUR = 3_600_000
const LIMIT = 31 * 24 * HOUR
/** Начало периода с переходом на летнее время в Киеве (29 марта 2026) внутри первого куска. */
const START = Date.UTC(2026, 2, 10)

const iso = (ms: number) => new Date(ms).toISOString()

type Reader = 'ключ, свои' | 'ключ, команда' | 'сессия, свои' | 'сессия, команда'
type AllReader = 'ключ, все' | 'сессия, все'
const NARROW: Reader[] = ['ключ, свои', 'ключ, команда', 'сессия, свои', 'сессия, команда']
const ALL: AllReader[] = ['ключ, все', 'сессия, все']

describe('предел периода регистраций', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let source: string
  const clients = {} as Record<Reader | AllReader, (path: string) => Promise<Response>>
  /** Сделки: общей очереди, участника с охватом «свои», коллеги по команде и администратора. */
  const deals = {} as Record<'queue' | 'own' | 'mate' | 'foreign', { id: string; contact: string }>
  let counter = 0

  const request = (reader: Reader | AllReader, params: Record<string, string>) =>
    clients[reader](`/v1/registrations?${new URLSearchParams(params)}`)

  async function list(reader: Reader | AllReader, params: Record<string, string>) {
    const res = await request(reader, params)
    const text = await res.text()
    expect(res.status, `${reader}: ${text}`).toBe(200)
    const page = JSON.parse(text) as Page<RegistrationView>
    return { ids: page.data.map((row) => row.id), cursor: page.next_cursor }
  }

  async function refused(reader: Reader, params: Record<string, string>) {
    const res = await request(reader, params)
    expect(res.status, reader).toBe(400)
    expect(await problemOf(res)).toEqual(pathError('INVALID_INPUT', 'from'))
  }

  /** Все страницы выдачи подряд. */
  async function walk(reader: Reader | AllReader, params: Record<string, string>) {
    const found: string[] = []
    let cursor: string | null = null
    do {
      const page = await list(reader, { ...params, ...(cursor === null ? {} : { cursor }) })
      found.push(...page.ids)
      cursor = page.cursor
    } while (cursor !== null && found.length < 100)
    return found
  }

  async function register(deal: { id: string; contact: string }, createdAt: string) {
    const { id } = await h.owner
      .insertInto('registration')
      .values({
        project_id: project,
        intake_source_id: source,
        event_id: `limit-${++counter}`,
        contact_id: deal.contact,
        deal_id: deal.id,
        created_at: createdAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_registrations_period_limit')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Проєкт')).id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'limit', name: 'Воронка', position: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Етап 1', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const created = await admin.api('POST', '/v1/intake-sources', {
      project,
      body: { name: 'Лендінг', pipelineId: pipeline.id },
    })
    expect(created.status).toBe(201)
    source = ((await created.json()) as { source: { id: string } }).source.id

    const role = (read: Scope) => {
      const p = fullPermissions()
      p.scopes.deals = { read, write: read }
      return createRole(h, project, p)
    }
    const roles = { own: await role('own'), team: await role('team'), all: await role('all') }
    const session =
      (user: SignedInUser): ((path: string) => Promise<Response>) =>
      (path) =>
        user.api('GET', path, { project })
    const key = async (roleId: string) => {
      const client = await createApiKey(h, admin, project, roleId)
      return (path: string) => client.api('GET', path)
    }
    const member = async (roleId: string) => {
      const user = await h.signIn()
      await h.addMember(project, user.id)
      await h.owner
        .updateTable('project_member')
        .set({ role_id: roleId })
        .where('project_id', '=', project)
        .where('user_id', '=', user.id)
        .execute()
      return user
    }
    const own = await member(roles.own)
    const lead = await member(roles.team)
    const mate = await member(roles.own)
    await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: project, name: 'Північ', lead_user_id: lead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values(
          [lead.id, mate.id].map((userId) => ({
            project_id: project,
            team_id: team.id,
            user_id: userId,
          })),
        )
        .execute()
    })
    clients['ключ, свои'] = await key(roles.own)
    clients['ключ, команда'] = await key(roles.team)
    clients['ключ, все'] = await key(roles.all)
    clients['сессия, свои'] = session(own)
    clients['сессия, команда'] = session(lead)
    clients['сессия, все'] = session(admin)

    const owners = { queue: null, own: own.id, mate: mate.id, foreign: admin.id }
    for (const name of ['queue', 'own', 'mate', 'foreign'] as const) {
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: project, first_name: `Клієнт ${name}` })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: `Угода ${name}`,
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: contact.id,
          owner_id: owners[name],
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      deals[name] = { id: deal.id, contact: contact.id }
    }
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe.each(NARROW)('%s', (reader) => {
    it('без from — 400, с to и без', async () => {
      await refused(reader, {})
      await refused(reader, { to: iso(START) })
    })

    it('31 сутки ровно — 200, на миллисекунду больше — 400', async () => {
      await list(reader, { from: iso(START), to: iso(START + LIMIT) })
      await refused(reader, { from: iso(START), to: iso(START + LIMIT + 1) })
      await refused(reader, { from: iso(START - 1), to: iso(START + LIMIT) })
      // Считаются часы, а не числа на часах: по киевскому времени этот период — 31 сутки, но с
      // переходом на летнее время он на час короче предела, а на зимнее — на час длиннее.
      await list(reader, { from: '2026-03-10T00:00:00+02:00', to: '2026-04-10T00:00:00+03:00' })
      await refused(reader, { from: '2025-10-10T00:00:00+03:00', to: '2025-11-10T00:00:00+02:00' })
    })

    it('без to период — до текущего момента: from старше 31 суток — 400', async () => {
      const now = Date.now()
      await refused(reader, { from: iso(now - LIMIT - 1000) })
      await list(reader, { from: iso(now - LIMIT + 10 * 60_000) })
    })
  })

  it('следующая страница по cursor подчиняется тому же правилу', async () => {
    const start = Date.UTC(2025, 5, 1)
    const expected: string[] = []
    for (let i = 0; i < 3; i++) expected.push(await register(deals.queue, iso(start + i * HOUR)))
    const period = { from: iso(start), to: iso(start + LIMIT) }
    for (const reader of NARROW) {
      const first = await list(reader, { ...period, limit: '1' })
      expect(first.ids).toEqual(expected.slice(0, 1))
      const cursor = first.cursor ?? ''
      expect(cursor).not.toBe('')
      const next = await list(reader, { ...period, limit: '1', cursor })
      expect(next.ids).toEqual(expected.slice(1, 2))

      await refused(reader, { cursor })
      await refused(reader, { to: period.to, cursor })
      await refused(reader, { from: period.from, cursor })
      await refused(reader, { from: period.from, to: iso(start + LIMIT + 1), cursor })
    }
  })

  it('два соседних куска по 31 суткам отдают каждую регистрацию один раз', async () => {
    const edge = START + LIMIT
    const end = edge + LIMIT
    const micros = (ms: number, digits: string) => iso(ms).replace('Z', `${digits}Z`)
    // [сделка, время]: вокруг стыка и краёв, до микросекунды.
    const rows: [keyof typeof deals, string][] = [
      ['queue', iso(START)],
      ['own', iso(START + 5 * HOUR)],
      ['mate', iso(START + 6 * HOUR)],
      ['foreign', iso(START + 7 * HOUR)],
      ['queue', micros(edge - 1, '999')],
      ['queue', iso(edge)],
      ['own', iso(edge)],
      ['queue', micros(edge, '001')],
      ['mate', iso(edge + HOUR)],
      ['queue', micros(end - 1, '999')],
    ]
    const stored: { deal: keyof typeof deals; at: string; id: string }[] = []
    for (const [deal, at] of rows) stored.push({ deal, at, id: await register(deals[deal], at) })
    // Вне обоих кусков: до начала и ровно в конце.
    await register(deals.queue, micros(START - 1, '999'))
    await register(deals.queue, iso(end))

    const visible: Record<Reader | AllReader, (keyof typeof deals)[]> = {
      'ключ, свои': ['queue'],
      'ключ, команда': ['queue'],
      'сессия, свои': ['queue', 'own'],
      'сессия, команда': ['queue', 'mate'],
      'ключ, все': ['queue', 'own', 'mate', 'foreign'],
      'сессия, все': ['queue', 'own', 'mate', 'foreign'],
    }
    for (const reader of [...NARROW, ...ALL]) {
      const chunks = [
        ...(await walk(reader, { from: iso(START), to: iso(edge), limit: '2' })),
        ...(await walk(reader, { from: iso(edge), to: iso(end), limit: '2' })),
      ]
      const expected = stored.filter((row) => visible[reader].includes(row.deal))
      expect([...chunks].sort(), reader).toEqual(expected.map((row) => row.id).sort())
    }
  })

  it('с охватом «все» период любой: без from, за год, со следующей страницей', async () => {
    const start = Date.UTC(2024, 0, 1)
    const old = await register(deals.foreign, iso(start))
    const later = await register(deals.queue, iso(start + 300 * 24 * HOUR))
    const year = { from: iso(start), to: iso(start + 366 * 24 * HOUR) }
    for (const reader of ALL) {
      expect((await list(reader, {})).ids.slice(0, 2)).toEqual([old, later])
      expect((await list(reader, { to: year.to })).ids).toEqual([old, later])
      expect((await list(reader, { from: year.from })).ids.slice(0, 2)).toEqual([old, later])
      expect(await walk(reader, { ...year, limit: '1' })).toEqual([old, later])
    }
  })

  it('решает охват сделок: узкий охват контактов периода не ограничивает', async () => {
    const p = fullPermissions()
    p.scopes.contacts = { read: 'own', write: 'own' }
    const key = await createApiKey(h, admin, project, await createRole(h, project, p))
    expect((await key.api('GET', '/v1/registrations')).status).toBe(200)
  })

  it('решает охват чтения: читает «все», меняет «свои» — период любой', async () => {
    const p = fullPermissions()
    p.scopes.deals = { read: 'all', write: 'own' }
    const key = await createApiKey(h, admin, project, await createRole(h, project, p))
    expect((await key.api('GET', '/v1/registrations')).status).toBe(200)
  })

  it('отказ — до запроса регистраций: таблица заблокирована, а ответ приходит', async () => {
    await h.owner.transaction().execute(async (trx) => {
      await sql`lock table registration in access exclusive mode`.execute(trx)
      const late = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('маршрут ждёт таблицу registration')), 5_000).unref(),
      )
      for (const reader of NARROW) await Promise.race([refused(reader, {}), late])
    })
  })

  it('GET /v1/openapi.json называет предел и охват в описании маршрута', async () => {
    const doc = (await (await clients['ключ, все']('/v1/openapi.json')).json()) as {
      paths: Record<string, { get?: { description?: string } }>
    }
    const description = doc.paths['/registrations']?.get?.description ?? ''
    expect(description).toContain('31 × 24 часов')
    expect(description).toContain('«свои» или «команда»')
    expect(description).toContain('`400 INVALID_INPUT`')
  })
})
