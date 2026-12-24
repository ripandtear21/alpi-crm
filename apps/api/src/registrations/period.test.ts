import { withProject } from '@alpi/db'
import { fullPermissions, type Page, type RolePermissions, type Scope } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { encodePageCursor } from '../filters/page.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { RegistrationSchema } from './openapi.ts'
import { type Reader, type RegistrationView, selectPeriod } from './registrations.ts'

// `GET /v1/registrations` (тикет crm-integrations-api/03) сессией и ключом API на настоящем
// PostgreSQL; API ходит ролью приложения, регистрации пишутся служебным подключением. Период и
// курсор (в том числе время до микросекунд), охват сделок и контактов, изоляция проектов, ошибки
// параметров, индекс и описание OpenAPI. Каждый тест берёт свои сутки, чтобы не видеть чужих
// строк. Имена, телефоны и email — выдуманные.

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

type Client = (path: string) => Promise<Response>

/** Читатель-ключ с охватом сделок `dealScope` — для проверок самого запроса. */
const readerFor = (db: Reader['db'], dealScope: Scope): Reader => ({
  db,
  viewer: { userId: null, teamUserIds: [], pipelines: 'all' },
  permissions: permissions((p) => {
    p.scopes.deals.read = dealScope
  }),
  contactScope: null,
})

describe('регистрации за период', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Участник проекта A с ролью «сделки: свои». */
  let ownUser: SignedInUser
  let projectA: string
  let projectB: string
  let sourceA: string
  let otherSourceA: string
  let sourceB: string
  let full: KeyClient
  let ownDeals: KeyClient
  let noDeals: KeyClient
  let noContacts: KeyClient
  let ownContacts: KeyClient
  let keyB: KeyClient
  let counter = 0
  let days = 0

  /** Новые сутки: начало, конец и время внутри них — строками ISO 8601. */
  function newDay() {
    const start = Date.UTC(2026, 0, 1) + ++days * 10 * 86_400_000
    const iso = (ms: number) => new Date(start + ms).toISOString()
    return { from: iso(0), to: iso(86_400_000), at: (minutes: number) => iso(minutes * 60_000) }
  }

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Источник регистраций со своей воронкой — служебным подключением. */
  async function createSource(projectId: string): Promise<string> {
    const n = ++counter
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `rp${n}`, name: `Воронка ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Етап 1', position: 1 })
      .execute()
    const created = await json<{ source: { id: string } }>(
      await admin.api('POST', '/v1/intake-sources', {
        project: projectId,
        body: { name: `Лендінг ${n}`, pipelineId: pipeline.id },
      }),
      201,
    )
    return created.source.id
  }

  /** Сделка нового контакта; ответственный — `ownerId` (null — общая очередь). */
  async function createDeal(ownerId: string | null = admin.id, projectId = projectA) {
    const n = ++counter
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${n}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .selectFrom('stage')
      .select(['id', 'pipeline_id'])
      .where('project_id', '=', projectId)
      .orderBy('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: `Угода ${n}`,
        pipeline_id: stage.pipeline_id,
        stage_id: stage.id,
        primary_contact_id: contact.id,
        owner_id: ownerId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id: deal.id, contactId: contact.id }
  }

  /** Регистрация со всеми персональными данными, пришедшая в `createdAt`. */
  async function register(
    deal: { id: string | null; contactId: string },
    createdAt: string,
    { projectId = projectA, sourceId = sourceA } = {},
  ): Promise<string> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('registration')
      .values({
        project_id: projectId,
        intake_source_id: sourceId,
        event_id: `evt-${n}`,
        contact_id: deal.contactId,
        deal_id: deal.id,
        created_at: createdAt,
        name: 'Олена Вигадана',
        phone: '+380670000001',
        phone_raw: '067 000 00 01',
        dial_code: '+380',
        email: 'olena@example.test',
        page_url: 'https://example.test/kurs?email=olena@example.test',
        referrer: 'https://example.test/form?phone=380670000001',
        webinar: 'Вебінар 12 листопада',
        utm_source: 'facebook',
        extra: JSON.stringify({ telegram: '@olena_vyhadana' }),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const byKey =
    (key: KeyClient): Client =>
    (path) =>
      key.api('GET', path)
  const bySession =
    (user: SignedInUser, project = projectA): Client =>
    (path) =>
      user.api('GET', path, { project })

  const list = async (client: Client, params: Record<string, string>) =>
    json<Page<RegistrationView>>(await client(`/v1/registrations?${new URLSearchParams(params)}`))

  const ids = (page: Page<RegistrationView>) => page.data.map((r) => r.id)

  /** Все страницы выдачи: id каждой страницы. */
  async function walk(client: Client, params: Record<string, string>): Promise<string[][]> {
    const pages: string[][] = []
    let cursor: string | null = null
    do {
      const page = await list(client, { ...params, ...(cursor === null ? {} : { cursor }) })
      pages.push(ids(page))
      cursor = page.next_cursor
    } while (cursor !== null && pages.length < 30)
    return pages
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_registrations_period')
    admin = await h.signIn('owner')
    ownUser = await h.signIn()
    projectA = (await h.createProject(admin, 'Проєкт А')).id
    projectB = (await h.createProject(admin, 'Проєкт Б')).id
    await h.addMember(projectA, ownUser.id)
    const ownRole = await createRole(
      h,
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
      }),
    )
    await h.owner
      .updateTable('project_member')
      .set({ role_id: ownRole })
      .where('project_id', '=', projectA)
      .where('user_id', '=', ownUser.id)
      .execute()
    sourceA = await createSource(projectA)
    otherSourceA = await createSource(projectA)
    sourceB = await createSource(projectB)

    const key = async (projectId: string, change?: (p: RolePermissions) => void) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, permissions(change)))
    full = await key(projectA)
    ownDeals = await createApiKey(h, admin, projectA, ownRole)
    noDeals = await key(projectA, (p) => {
      p.actions.deals = []
    })
    noContacts = await key(projectA, (p) => {
      p.actions.contacts = []
    })
    ownContacts = await key(projectA, (p) => {
      p.scopes.contacts = { read: 'own', write: 'own' }
    })
    keyB = await key(projectB)
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe('период и курсор', () => {
    it('120 регистраций за три дня: сутки по 50 на страницу — каждая строка один раз, в порядке прихода; новая встаёт в конец', async () => {
      const day = newDay()
      const deal = await createDeal()
      // Соседние дни — по 10 строк, в том числе вплотную к краям; сам `to` в период не входит.
      for (let i = 0; i < 10; i++) {
        await register(deal, day.at(-1 - i * 60))
        await register(deal, day.at(24 * 60 + i * 60))
      }
      // Сто строк суток: пишутся вперемешку, первая — ровно в `from`.
      const inDay: { id: string; minute: number }[] = []
      for (let i = 0; i < 100; i++) {
        const minute = ((i * 37) % 100) * 10
        inDay.push({ id: await register(deal, day.at(minute)), minute })
      }
      const expected = inDay.sort((a, b) => a.minute - b.minute).map((r) => r.id)
      const period = { from: day.from, to: day.to }

      for (const client of [byKey(full), bySession(admin)]) {
        const pages = await walk(client, { ...period, limit: '50' })
        expect(pages.map((p) => p.length)).toEqual([50, 50])
        expect(pages.flat()).toEqual(expected)
      }
      // Без limit — тоже 50.
      const first = await list(byKey(full), period)
      expect(ids(first)).toEqual(expected.slice(0, 50))

      // Пришла между страницами — в конце выдачи, начатой до неё.
      const late = await register(deal, day.at(23 * 60))
      const rest = await walk(byKey(full), { ...period, cursor: first.next_cursor ?? '' })
      expect(rest).toEqual([expected.slice(50), [late]])
    })

    it('равное время и время с точностью до микросекунд: курсор не теряет и не повторяет строк', async () => {
      const day = newDay()
      const deal = await createDeal()
      const second = day.at(60).replace('.000Z', '')
      // Четыре строки одной миллисекунды: Date в JavaScript их не различает, база — различает.
      const micros = ['.123001Z', '.123002Z', '.123500Z', '.123999Z']
      const expected: string[] = []
      for (const part of micros) expected.push(await register(deal, `${second}${part}`))
      // И восемь строк одного момента: порядок между ними — по id.
      const same: string[] = []
      for (let i = 0; i < 8; i++) same.push(await register(deal, `${second}.124000Z`))
      expected.push(...same.sort())

      for (const limit of ['1', '2', '3']) {
        const pages = await walk(byKey(full), { from: day.from, to: day.to, limit })
        expect(pages.flat(), `limit=${limit}`).toEqual(expected)
      }
      // Порядок по id задаёт сам запрос, а не индекс, который выбрал планировщик.
      const rows = await withProject(h.appDb, projectA, async (db) => {
        await sql`set local enable_indexscan = off`.execute(db)
        await sql`set local enable_bitmapscan = off`.execute(db)
        return selectPeriod(readerFor(db, 'all'), { from: day.from, to: day.to }).execute()
      })
      expect(rows.map((r) => r.id)).toEqual(expected)
    })

    it('оба края необязательны; пояс в значении учитывается; createdAt строки годится как from', async () => {
      const day = newDay()
      const deal = await createDeal()
      const a = await register(deal, day.at(60))
      const b = await register(deal, day.at(120).replace('.000Z', '.000700Z'))
      const c = await register(deal, day.at(180))
      // Сутки этого теста — последние на сейчас: без верхнего края за ними строк нет.
      expect(ids(await list(byKey(full), { from: day.from }))).toEqual([a, b, c])
      const upTo = (await walk(byKey(full), { to: day.at(180), limit: '200' })).flat()
      expect(upTo.slice(-2)).toEqual([a, b])
      expect((await walk(byKey(full), { limit: '200' })).flat().slice(-3)).toEqual([a, b, c])

      // 02:00 по поясу +02:00 — полночь UTC.
      const local = `${day.from.slice(0, 10)}T03:00:00+02:00`
      expect(ids(await list(byKey(full), { from: local, to: day.at(61) }))).toEqual([a])

      // Пояс дальше ±15:59 PostgreSQL не принимает — момент всё равно тот же, а не 500.
      const far = `${new Date(Date.parse(day.from) + 23 * 3_600_000).toISOString().slice(0, 19)}+23:00`
      expect(ids(await list(byKey(full), { from: far, to: day.at(61) }))).toEqual([a])

      // Время в ответе — до миллисекунд, в базе — точнее: строка не выпадает из своего же from.
      const [, rowB] = (await list(byKey(full), { from: day.from })).data
      expect(ids(await list(byKey(full), { from: rowB?.createdAt ?? '' }))).toEqual([b, c])
    })

    it('source — только регистрации источника; источник другого проекта — пустая выдача', async () => {
      const day = newDay()
      const deal = await createDeal()
      const mine = await register(deal, day.at(1))
      const other = await register(deal, day.at(2), { sourceId: otherSourceA })
      const period = { from: day.from, to: day.to }
      expect(ids(await list(byKey(full), { ...period, source: sourceA }))).toEqual([mine])
      expect(ids(await list(byKey(full), { ...period, source: otherSourceA }))).toEqual([other])
      expect(ids(await list(byKey(full), { ...period, source: sourceB }))).toEqual([])
    })

    it('приём закончился позже соседнего: курсор строку пропускает, повтор с запасом по from — отдаёт', async () => {
      // created_at — начало транзакции приёма. Эта транзакция началась раньше соседней, а
      // зафиксирована после того, как выгрузка прошла соседнюю (описано в OpenAPI).
      const day = newDay()
      const deal = await createDeal()
      const early = await register(deal, day.at(10))
      const passed = await register(deal, day.at(12))
      const tail = await register(deal, day.at(20))
      const period = { from: day.from, to: day.to }
      const first = await list(byKey(full), { ...period, limit: '2' })
      expect(ids(first)).toEqual([early, passed])
      const late = await register(deal, day.at(11))

      const next = await list(byKey(full), { ...period, cursor: first.next_cursor ?? '' })
      expect(ids(next)).toEqual([tail])
      const again = await list(byKey(full), { from: day.at(10), to: day.to })
      expect(ids(again)).toEqual([early, late, passed, tail])
    })
  })

  describe('права, охват и персональные данные', () => {
    it('без входа — 401; ключ без «сделки: смотреть» — 403', async () => {
      expect((await h.request('GET', '/v1/registrations')).status).toBe(401)
      const res = await noDeals.api('GET', '/v1/registrations')
      expect(res.status).toBe(403)
      expect((await problemOf(res)).code).toBe('PERMISSION_DENIED')
    })

    it('охват сделок «свои»: ключ видит только общую очередь, пользователь — ещё и свои; страницы не короче limit', async () => {
      const day = newDay()
      const foreign = await createDeal(admin.id)
      const mine = await createDeal(ownUser.id)
      const queue = await createDeal(null)
      const queued: string[] = []
      const visibleToUser: string[] = []
      const everything: string[] = []
      for (let i = 0; i < 5; i++) {
        // Между видимыми — по три чужих: отбор после выборки дал бы короткие страницы.
        for (let j = 0; j < 3; j++) everything.push(await register(foreign, day.at(i * 10 + j)))
        const own = await register(mine, day.at(i * 10 + 4))
        const free = await register(queue, day.at(i * 10 + 5))
        const orphan = await register({ ...queue, id: null }, day.at(i * 10 + 6))
        queued.push(free)
        visibleToUser.push(own, free)
        everything.push(own, free, orphan)
      }
      const period = { from: day.from, to: day.to, limit: '2' }

      const keyPages = await walk(byKey(ownDeals), period)
      expect(keyPages.map((p) => p.length)).toEqual([2, 2, 1])
      expect(keyPages.flat()).toEqual(queued)
      const userPages = await walk(bySession(ownUser), period)
      expect(userPages.map((p) => p.length)).toEqual([2, 2, 2, 2, 2])
      expect(userPages.flat()).toEqual(visibleToUser)
      // Регистрации без сделки — только с охватом «все».
      expect((await walk(byKey(full), { ...period, limit: '200' })).flat()).toEqual(everything)
    })

    it('регистрации сделки в корзине и слитой сделки не видны и с охватом «все»', async () => {
      const day = newDay()
      const live = await createDeal()
      const trashed = await createDeal()
      const merged = await createDeal()
      const visible = await register(live, day.at(1))
      await register(trashed, day.at(2))
      await register(merged, day.at(3))
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: new Date() })
        .where('id', '=', trashed.id)
        .execute()
      await h.owner
        .updateTable('deal')
        .set({ merged_into_id: live.id, merged_at: new Date() })
        .where('id', '=', merged.id)
        .execute()
      expect(ids(await list(byKey(full), { from: day.from, to: day.to }))).toEqual([visible])
    })

    it('без права «контакты: смотреть» и вне охвата контактов персональных данных в ответе нет', async () => {
      const day = newDay()
      const deal = await createDeal()
      const id = await register(deal, day.at(1))
      await h.owner
        .updateTable('registration')
        .set({
          view_started_at: day.at(5),
          view_updated_at: day.at(5),
          view_minutes: 65,
          view_extra: JSON.stringify({ chat: 'olena@example.test' }),
        })
        .where('id', '=', id)
        .execute()
      const query = `/v1/registrations?${new URLSearchParams({ from: day.from, to: day.to })}`

      const [open] = (await json<Page<RegistrationView>>(await full.api('GET', query))).data
      expect(open).toMatchObject({
        name: 'Олена Вигадана',
        phone: '+380670000001',
        email: 'olena@example.test',
        extra: { telegram: '@olena_vyhadana' },
        view: { minutes: 65, extra: { chat: 'olena@example.test' } },
      })
      // Строка — та же, что у GET /v1/registrations/{id}, и ровно по схеме описания.
      expect(open).toEqual(await json(await full.api('GET', `/v1/registrations/${id}`)))
      RegistrationSchema.parse(open)

      for (const key of [noContacts, ownContacts]) {
        const res = await key.api('GET', query)
        const text = await res.text()
        expect(res.status, text).toBe(200)
        expect(text).not.toMatch(/olena|Олена|38067|067 000/i)
        const page = JSON.parse(text) as Page<RegistrationView>
        expect(page.data).toEqual([
          {
            ...open,
            name: null,
            phone: null,
            phoneRaw: null,
            dialCode: null,
            email: null,
            pageUrl: null,
            referrer: null,
            extra: {},
            view: { ...open?.view, extra: null },
          },
        ])
      }
    })

    it('охват контактов «свои» — построчно: контакт общей очереди открыт, чужой на той же странице закрыт', async () => {
      const day = newDay()
      const foreign = await register(await createDeal(), day.at(1))
      const queued = await register(await createDeal(null), day.at(2))
      const page = await list(byKey(ownContacts), { from: day.from, to: day.to })
      expect(page.data.map((r) => [r.id, r.email])).toEqual([
        [foreign, null],
        [queued, 'olena@example.test'],
      ])
    })

    it('изоляция: ключ и сессия проекта B регистраций проекта A не видят, курсор A их не открывает', async () => {
      const day = newDay()
      const dealA = await createDeal()
      const a = [await register(dealA, day.at(1)), await register(dealA, day.at(3))]
      const dealB = await createDeal(admin.id, projectB)
      const b = await register(dealB, day.at(2), { projectId: projectB, sourceId: sourceB })
      const period = { from: day.from, to: day.to }

      const pageA = await list(byKey(full), { ...period, limit: '1' })
      expect(ids(pageA)).toEqual(a.slice(0, 1))
      for (const client of [byKey(keyB), bySession(admin, projectB)]) {
        expect(ids(await list(client, period))).toEqual([b])
        expect(ids(await list(client, { ...period, source: sourceA }))).toEqual([])
        const cursor = pageA.next_cursor ?? ''
        expect(ids(await list(client, { ...period, cursor }))).toEqual([b])
      }
      expect(ids(await list(byKey(full), period))).toEqual(a)
    })
  })

  describe('ошибки параметров', () => {
    const id = '7a2c9e4b-1d6f-4b8a-9c3e-5f0d2a7b8c14'
    const cursor = (sort: string, v: string) => encodePageCursor(sort, { v, id })

    it.each([
      ['from позже to', { from: '2026-11-05T00:00:00Z', to: '2026-11-04T00:00:00Z' }, 'from'],
      ['from равен to', { from: '2026-11-04T02:00:00+02:00', to: '2026-11-04T00:00:00Z' }, 'from'],
      ['from — не момент', { from: 'вчора' }, 'from'],
      ['from — дата без времени', { from: '2026-11-04' }, 'from'],
      ['to без пояса', { to: '2026-11-04T00:00:00' }, 'to'],
      ['from — год 0', { from: '0000-01-01T00:00:00Z' }, 'from'],
      ['to — год 10000 по UTC', { to: '9999-12-31T23:59:59-10:00' }, 'to'],
      ['source — не uuid', { source: 'лендінг' }, 'source'],
      ['limit=500', { limit: '500' }, 'limit'],
      ['limit=0', { limit: '0' }, 'limit'],
      ['cursor — мусор', { cursor: 'nonsense' }, 'cursor'],
      ['пустой cursor', { cursor: '' }, 'cursor'],
      [
        'cursor списка сделки (новые сверху)',
        { cursor: cursor('createdAt:desc', '2026-11-04T00:00:00.000000Z') },
        'cursor',
      ],
      [
        'cursor с годом 0',
        { cursor: cursor('createdAt:asc', '0000-01-01T00:00:00.000000Z') },
        'cursor',
      ],
    ])('%s — 400 с path', async (_name, params, path) => {
      const res = await full.api(
        'GET',
        `/v1/registrations?${new URLSearchParams(params as Record<string, string>)}`,
      )
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_INPUT', path))
    })
  })

  it('план запроса на 10 000 регистраций — по индексу registration_created_idx, без сортировки', async () => {
    const day = newDay()
    const deal = await createDeal()
    await sql`
      insert into registration
        (project_id, intake_source_id, event_id, contact_id, deal_id, created_at)
      select ${projectA}, ${sourceA}, 'evt-bulk-' || n, ${deal.contactId}, ${deal.id},
        ${day.from}::timestamptz + n * interval '8 seconds'
      from generate_series(1, 10000) as n
    `.execute(h.owner)
    await sql`analyze registration`.execute(h.owner)
    await sql`analyze deal`.execute(h.owner)

    const after = { v: day.at(600).replace('.000Z', '.000000Z'), id: deal.id }
    for (const position of [undefined, after]) {
      // Ролью приложения и в контексте проекта: в плане участвует условие row-level security.
      const plan = await withProject(h.appDb, projectA, async (db) => {
        const query = selectPeriod(
          readerFor(db, 'own'),
          { from: day.from, to: day.to },
          position,
        ).limit(51)
        const rows = (await query.explain()) as { 'QUERY PLAN': string }[]
        return rows.map((row) => row['QUERY PLAN']).join('\n')
      })
      expect(plan).toContain('Index Scan using registration_created_idx')
      expect(plan).not.toContain('Sort')
      // Проект — первое условие индекса, а не фильтр по строкам всех проектов.
      expect(plan).toContain('Index Cond: ((project_id =')
      if (position) expect(plan).toMatch(/Index Cond: .*ROW\(created_at, id\) > ROW\(/)
    }
  })

  it('GET /v1/openapi.json описывает маршрут, его параметры и страницу Registration', async () => {
    type Parameter = {
      name: string
      in: string
      required?: boolean
      schema: { format?: string; example?: string }
    }
    const doc = await json<{
      paths: Record<
        string,
        { get?: { security: unknown; parameters: Parameter[]; responses: Record<string, unknown> } }
      >
    }>(await full.api('GET', '/v1/openapi.json'))
    const operation = doc.paths['/registrations']?.get
    expect(operation?.security).toEqual([{ bearer: [] }])
    expect(
      operation?.parameters.map((p) => [p.name, p.in, p.required ?? false, p.schema.format]).sort(),
    ).toEqual([
      ['cursor', 'query', false, undefined],
      ['from', 'query', false, 'date-time'],
      ['limit', 'query', false, undefined],
      ['source', 'query', false, 'uuid'],
      ['to', 'query', false, 'date-time'],
    ])
    // Курсор из описания — для этой выдачи, а не для списков «новые сверху».
    const example = operation?.parameters.find((p) => p.name === 'cursor')?.schema.example ?? ''
    await list(byKey(full), { cursor: example })
    expect(JSON.stringify(operation?.responses['200'])).toContain(
      '#/components/schemas/Registration',
    )
  })
})
