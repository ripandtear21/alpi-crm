import { setPipedriveMirror, withProject } from '@alpi/db'
import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { phoneRow } from '../contacts/phones.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { contactsQuery, rankedRows, setSimilarityThreshold, type TextMatches } from './match.ts'
import { dealsByNameQuery, dealsQuery, parseQuery, type SearchResponse } from './search.ts'
import { visibleDeals } from './visible-deals.ts'

// Быстрый поиск (тикет crm-deals/08): телефон в любом формате, email, имя с опечаткой,
// изоляция проектов, охват роли и признак «есть ещё», архив и корзина, план запроса на
// 10 000 контактах — на настоящем PostgreSQL, API ходит ролью приложения. Имена и телефоны —
// вымышленные.

describe('быстрый поиск', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let colleague: SignedInUser
  let noRights: SignedInUser
  let projectA: string
  let projectB: string
  /** Проект только для плана запроса: 10 000 контактов. */
  let projectC: string
  const stages = new Map<string, { pipeline: string; stage: string }>()

  async function createStage(projectId: string) {
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: 'main', name: 'Продаж', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    stages.set(projectId, { pipeline: pipeline.id, stage: stage.id })
  }

  interface ContactSeed {
    firstName: string
    lastName?: string | null
    phone?: string
    email?: string
    createdBy?: string | null
    project?: string
  }

  async function contact(seed: ContactSeed): Promise<string> {
    const project = seed.project ?? projectA
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: seed.firstName,
        last_name: seed.lastName ?? null,
        created_by: seed.createdBy ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    if (seed.phone) {
      await h.owner
        .insertInto('contact_phone')
        .values({ project_id: project, contact_id: id, ...phoneRow(seed.phone), is_primary: true })
        .execute()
    }
    if (seed.email) {
      await h.owner
        .insertInto('contact_email')
        .values({ project_id: project, contact_id: id, email: seed.email, is_primary: true })
        .execute()
    }
    return id
  }

  /** Сделка `title` с ответственным `owner` (null — общая очередь) и новым контактом. */
  async function deal(title: string, owner: string | null, project = projectA): Promise<string> {
    const where = stages.get(project)
    if (!where) throw new Error('нет воронки проекта')
    const primary = await contact({ firstName: 'Клієнт', createdBy: owner, project })
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title,
        pipeline_id: where.pipeline,
        stage_id: where.stage,
        amount: 0,
        owner_id: owner,
        primary_contact_id: primary,
        created_by: owner,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function search(user: SignedInUser, q: string, project = projectA) {
    const res = await user.api('GET', `/v1/search?q=${encodeURIComponent(q)}`, { project })
    expect(res.status).toBe(200)
    return (await res.json()) as SearchResponse
  }

  const ids = (group: { items: { id: string }[] }) => group.items.map((item) => item.id)

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_search')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Пошук А')).id
    projectB = (await h.createProject(admin, 'Пошук Б')).id
    projectC = (await h.createProject(admin, 'Пошук план')).id
    manager = await h.signIn()
    colleague = await h.signIn()
    noRights = await h.signIn()
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, colleague.id, 'manager')
    const role = await h.owner
      .insertInto('role')
      .values({ project_id: projectA, name: 'Без прав', permissions: JSON.stringify({}) })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('project_member')
      .values({ project_id: projectA, user_id: noRights.id, role_id: role.id })
      .execute()
    await createStage(projectA)
    await createStage(projectB)
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('телефон, email, имя', () => {
    let target: string

    beforeAll(async () => {
      target = await contact({
        firstName: 'Ганна',
        lastName: 'Вигаданенко',
        phone: '+380671234567',
        email: 'ganna.vygadanenko@example.test',
      })
    })

    it.each([
      '0671234567',
      '067 123 45 67',
      '(067) 123-45-67',
      '+38 067 123 4567',
      '+380671234567',
    ])('находит контакт по номеру «%s»', async (q) => {
      const found = await search(admin, q)
      expect(ids(found.contacts)).toEqual([target])
      expect(found.deals.items).toEqual([])
      expect(found.organizations.items).toEqual([])
    })

    it('неполный номер ищется по цифрам внутри номера', async () => {
      expect(ids((await search(admin, '067123')).contacts)).toContain(target)
      expect(ids((await search(admin, '45 67')).contacts)).toContain(target)
      expect(ids((await search(admin, '0679999')).contacts)).not.toContain(target)
    })

    it.each(['067 123', '+38067123', '67123', '4567', '456', '00380 67 123'])(
      'часть номера «%s» находит номер, как бы он ни был записан',
      async (q) => {
        expect(ids((await search(admin, q)).contacts)).toContain(target)
      },
    )

    it('номер непривычного вида: иностранный без кода, короткий, с добавочным — целиком, частью и с пробелами', async () => {
      const abroad = await contact({ firstName: 'Іспанія', phone: '612 90 81 72' })
      const withCode = await contact({ firstName: 'Іспанія', phone: '+34 612 90 81 72' })
      const short = await contact({ firstName: 'Приймальня', phone: '8-19-03' })
      const extra = await contact({ firstName: 'Офіс', phone: '044 555 01 02 доб. 7719' })
      const found = async (q: string) => ids((await search(admin, q)).contacts).sort()
      // Без кода страны номер — часть и того, и другого: страна не угадывается.
      for (const q of ['612908172', '612 90 81 72', '90 81 72'])
        expect(await found(q), q).toEqual([abroad, withCode].sort())
      expect(await found('+34612908172')).toEqual([withCode])
      expect(await found('0034 612 90 81 72')).toEqual([withCode])
      expect(await found('81903')).toEqual([short])
      expect(await found('8 19 03')).toEqual([short])
      expect(await found('7719')).toEqual([extra])
      const ending = await contact({ firstName: 'Кінець номера', phone: '0012' })
      expect(await found('0012')).toContain(ending)
    })

    it('один номер у нескольких клиентов — находятся все', async () => {
      const both = [
        await contact({ firstName: 'Чоловік', phone: '+380631230001' }),
        await contact({ firstName: 'Дружина', phone: '063 123-00-01' }),
      ]
      expect(ids((await search(admin, '063 123 00 01')).contacts).sort()).toEqual(both.sort())
    })

    it('email — без учёта регистра, целиком и частью', async () => {
      expect(ids((await search(admin, 'Ganna.Vygadanenko@Example.TEST')).contacts)).toEqual([
        target,
      ])
      expect(ids((await search(admin, 'vygadanenko@')).contacts)).toEqual([target])
    })

    it('часть фамилии с опечаткой в одну букву (триграммы)', async () => {
      const found = await search(admin, 'Вигоданенк')
      expect(ids(found.contacts)).toEqual([target])
      expect(ids((await search(admin, 'Петренко')).contacts)).not.toContain(target)
      expect(found.contacts.items[0]).toEqual({
        id: target,
        firstName: 'Ганна',
        lastName: 'Вигаданенко',
      })
    })

    it('имя и фамилия вместе, подстрокой и без учёта регистра', async () => {
      expect(ids((await search(admin, 'ганна вигад')).contacts)).toEqual([target])
    })

    it('сделка по названию, организация по названию', async () => {
      const dealId = await deal('Сонячні панелі для Вигаданенко', null)
      const { id: orgId } = await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: 'ТОВ «Сонячний Вигадок»' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const found = await search(admin, 'сонячн')
      expect(ids(found.deals)).toEqual([dealId])
      expect(found.deals.items[0]).toMatchObject({ status: 'open', archivedAt: null })
      expect(ids(found.organizations)).toEqual([orgId])
    })
  })

  describe('номер сделки Pipedrive (тикет crm-pipedrive-sync/03)', () => {
    /** Ссылка Pipedrive сделки `dealId` — служебным подключением. */
    async function link(dealId: string, pipedriveId: string, project = projectA) {
      await h.owner
        .insertInto('external_link')
        .values({
          project_id: project,
          entity_type: 'deal',
          entity_id: dealId,
          source: 'pipedrive',
          external_id: pipedriveId,
        })
        .execute()
    }

    it('распознаёт номер: только цифры или «#» и цифры', () => {
      expect(parseQuery('12345').pipedriveId).toBe(12345)
      expect(parseQuery('#12345').pipedriveId).toBe(12345)
      expect(parseQuery('9007199254740991').pipedriveId).toBe(9007199254740991)
      for (const q of [
        '12 345',
        '+12345',
        '#',
        '##12',
        '12345a',
        'Курс 12345',
        '0',
        '9007199254740992',
      ]) {
        expect([q, parseQuery(q).pipedriveId]).toEqual([q, null])
      }
      // Цифры по-прежнему ищутся и как телефон контакта.
      expect(parseQuery('12345')).toMatchObject({ kind: 'phone-digits' })
    })

    it('«12345» и «#12345» находят сделку по номеру первой; название из цифр — текстом', async () => {
      const linked = await deal('Курс для Вигаданої', null)
      const titled = await deal('Група 12345', null)
      await link(linked, '12345')
      for (const q of ['12345', '#12345']) {
        expect([q, ids((await search(admin, q)).deals)[0]]).toEqual([q, linked])
      }
      expect(ids((await search(admin, '12345')).deals)).toEqual([linked, titled])
      // Номер ищется целиком: часть номера сделку по ссылке не находит, название — находит.
      const partial = ids((await search(admin, '123')).deals)
      expect(partial).not.toContain(linked)
      expect(partial).toContain(titled)
    })

    it('номер из другого проекта и сделка вне охвата не находятся', async () => {
      const inB = await deal('Угода Б', null, projectB)
      await link(inB, '54321', projectB)
      expect(ids((await search(admin, '54321', projectA)).deals)).toEqual([])
      expect(ids((await search(admin, '54321', projectB)).deals)).toEqual([inB])
      const foreign = await deal('Угода колеги', colleague.id)
      await link(foreign, '54322')
      expect(ids((await search(manager, '54322')).deals)).toEqual([])
      expect(ids((await search(colleague, '54322')).deals)).toEqual([foreign])
    })
  })

  it('контакт проекта Б с тем же телефоном не находится в проекте А', async () => {
    const inA = await contact({ firstName: 'Остап', phone: '+380509876543' })
    const inB = await contact({ firstName: 'Остап', phone: '+380509876543', project: projectB })
    const fromA = await search(admin, '050 987 65 43', projectA)
    expect(ids(fromA.contacts)).toEqual([inA])
    expect(ids((await search(admin, '987654', projectA)).contacts)).toEqual([inA])
    expect(ids((await search(admin, 'Остап', projectA)).contacts)).toEqual([inA])
    expect(ids((await search(admin, '050 987 65 43', projectB)).contacts)).toEqual([inB])
  })

  describe('охват «свои»', () => {
    it('чужая сделка не находится, сделка общей очереди находится; «есть ещё» без скрытого', async () => {
      const own: string[] = []
      for (let i = 0; i < 9; i++) own.push(await deal(`Квазар ${i}`, manager.id))
      const queue = await deal('Квазар черга', null)
      const foreign: string[] = []
      for (let i = 0; i < 3; i++) foreign.push(await deal(`Квазар колеги ${i}`, colleague.id))

      const found = await search(manager, 'Квазар')
      expect(ids(found.deals).sort()).toEqual([...own, queue].sort())
      expect(found.deals.hasMore).toBe(false)

      const all = await search(admin, 'Квазар')
      expect(all.deals.items).toHaveLength(10)
      expect(all.deals.hasMore).toBe(true)
      expect(ids((await search(colleague, 'Квазар')).deals).sort()).toEqual(
        [...foreign, queue].sort(),
      )
    })

    it('чужой контакт не находится и не попадает в «есть ещё»', async () => {
      const own: string[] = []
      for (let i = 0; i < 10; i++) {
        own.push(await contact({ firstName: `Ірідій${i}`, createdBy: manager.id }))
      }
      const foreign = await contact({
        firstName: 'Ірідій',
        lastName: 'Колеги',
        phone: '+380931112233',
        createdBy: colleague.id,
      })

      const found = await search(manager, 'Ірідій')
      expect(ids(found.contacts).sort()).toEqual([...own].sort())
      expect(found.contacts.hasMore).toBe(false)
      expect((await search(manager, '0931112233')).contacts.items).toEqual([])
      expect((await search(manager, '1112233')).contacts.items).toEqual([])

      expect((await search(admin, 'Ірідій')).contacts.hasMore).toBe(true)
      expect(ids((await search(colleague, '0931112233')).contacts)).toEqual([foreign])
    })
  })

  it('архивная сделка находится с отметкой, сделка и контакт в корзине — нет', async () => {
    const archived = await deal('Пульсар архівний', null)
    const trashed = await deal('Пульсар у кошику', null)
    const trashedContact = await contact({ firstName: 'Пульсар', phone: '+380661234567' })
    await h.owner
      .updateTable('deal')
      .set({ archived_at: new Date() })
      .where('id', '=', archived)
      .execute()
    await h.owner
      .updateTable('deal')
      .set({ deleted_at: new Date() })
      .where('id', '=', trashed)
      .execute()
    await h.owner
      .updateTable('contact')
      .set({ deleted_at: new Date() })
      .where('id', '=', trashedContact)
      .execute()

    const found = await search(admin, 'Пульсар')
    expect(ids(found.deals)).toEqual([archived])
    expect(found.deals.items[0]?.archivedAt).toEqual(expect.any(String))
    expect(ids(found.contacts)).not.toContain(trashedContact)
    expect((await search(admin, '0661234567')).contacts.items).toEqual([])
  })

  it('короче двух символов — пустой ответ; слишком длинный запрос — 400', async () => {
    const nothing: SearchResponse = {
      deals: { items: [], hasMore: false },
      contacts: { items: [], hasMore: false },
      organizations: { items: [], hasMore: false },
    }
    expect(await search(admin, 'Г')).toEqual(nothing)
    expect(await search(admin, '  ')).toEqual(nothing)
    const res = await admin.api('GET', `/v1/search?q=${'а'.repeat(201)}`, { project: projectA })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toEqual(pathError('INVALID_SEARCH', 'q'))
  })

  it('без права «смотреть» группа пустая', async () => {
    await contact({ firstName: 'Невидимка' })
    expect(await search(noRights, 'Невидимка')).toEqual({
      deals: { items: [], hasMore: false },
      contacts: { items: [], hasMore: false },
      organizations: { items: [], hasMore: false },
    })
  })

  describe('ключом API (тикет crm-integrations-api/31)', () => {
    const keyWith = async (change: (p: RolePermissions) => void = () => {}, project = projectA) => {
      const p = fullPermissions()
      change(p)
      return createApiKey(h, admin, project, await createRole(h, project, p))
    }
    const byKey = async (key: KeyClient, q: string, more = '') => {
      const res = await key.api('GET', `/v1/search?q=${encodeURIComponent(q)}${more}`)
      expect(res.status).toBe(200)
      return (await res.json()) as SearchResponse
    }

    it('ответ — тот же, что сессии с теми же правами: сделки, контакты, организации, телефон', async () => {
      const key = await keyWith()
      await deal('Комета угода', null)
      await contact({ firstName: 'Комета', phone: '+380507770011', email: 'kometa@example.com' })
      await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: 'Комета школа' })
        .execute()
      for (const q of ['Комета', '050 777 00 11', 'kometa@example.com', 'к']) {
        expect(await byKey(key, q), q).toEqual(await search(admin, q))
      }
      const found = await byKey(key, 'Комета')
      expect([found.deals, found.contacts, found.organizations].map((g) => g.items.length)).toEqual(
        [1, 1, 1],
      )
    })

    it('охват «свои»: чужих записей нет, общая очередь и созданный ключом контакт — есть', async () => {
      const own = await keyWith((p) => {
        p.scopes.deals.read = 'own'
        p.scopes.contacts.read = 'own'
      })
      const foreign = await deal('Метеор чужий', manager.id)
      const queue = await deal('Метеор черга', null)
      await contact({ firstName: 'Метеор', phone: '+380507770022', createdBy: manager.id })
      const created = await own.api('POST', '/v1/contacts', { body: { firstName: 'Метеор' } })
      expect(created.status).toBe(201)
      const { id } = (await created.json()) as { id: string }

      const found = await byKey(own, 'Метеор')
      expect(ids(found.deals)).toEqual([queue])
      expect(ids(found.contacts)).toEqual([id])
      expect(ids((await byKey(own, '0507770022')).contacts)).toEqual([])
      expect(ids((await search(admin, 'Метеор')).deals)).toContain(foreign)
    })

    it('без права «смотреть» группа пустая; по контакту сделку тоже не найти', async () => {
      const key = await keyWith((p) => {
        p.actions.contacts = []
        p.actions.organizations = []
      })
      const holder = await contact({ firstName: 'Болід', phone: '+380507770033' })
      const id = await deal('Болід угода', null)
      await h.owner
        .updateTable('deal')
        .set({ primary_contact_id: holder })
        .where('id', '=', id)
        .execute()
      expect(ids((await byKey(key, 'Болід')).deals)).toEqual([id])
      expect((await byKey(key, 'Болід')).contacts).toEqual({ items: [], hasMore: false })
      const nothing = { items: [], hasMore: false }
      expect(await byKey(key, '0507770033', '&deals_by_contact=true')).toEqual({
        deals: nothing,
        contacts: nothing,
        organizations: nothing,
      })
      const full = await byKey(await keyWith(), '0507770033', '&deals_by_contact=true')
      expect(full.deals.items).toEqual([
        expect.objectContaining({ id, contact: expect.objectContaining({ firstName: 'Болід' }) }),
      ])
    })

    it('ключ видит только свой проект; в зеркале поиск работает; длинный запрос — 400', async () => {
      await contact({ firstName: 'Астероїд' })
      const inB = await contact({ firstName: 'Астероїд', project: projectB })
      const keyB = await keyWith(() => {}, projectB)
      expect(ids((await byKey(keyB, 'Астероїд')).contacts)).toEqual([inB])
      await setPipedriveMirror(h.owner, projectB, true)
      try {
        expect(ids((await byKey(keyB, 'Астероїд')).contacts)).toEqual([inB])
      } finally {
        await setPipedriveMirror(h.owner, projectB, false)
      }
      const long = await keyB.api('GET', `/v1/search?q=${'а'.repeat(201)}`)
      expect(long.status).toBe(400)
      expect(await problemOf(long)).toEqual(pathError('INVALID_SEARCH', 'q'))
    })

    it('маршрут — в описании OpenAPI, с примером', async () => {
      const doc = (await (await h.request('GET', '/v1/openapi.json')).json()) as {
        paths: Record<string, Record<string, { responses: Record<string, unknown> }>>
      }
      expect(Object.keys(doc.paths['/search'] ?? {})).toEqual(['get'])
      expect(JSON.stringify(doc.paths['/search']?.get?.responses['200'])).toContain('example')
    })
  })

  it('только в контексте проекта: без заголовка — 400, чужой проект — 403', async () => {
    expect((await admin.api('GET', '/v1/search?q=Ганна')).status).toBe(400)
    expect((await manager.api('GET', '/v1/search?q=Ганна', { project: projectB })).status).toBe(403)
  })

  describe('план запроса на 10 000 контактах', () => {
    beforeAll(async () => {
      await sql`
        insert into contact (project_id, first_name, last_name)
        select ${projectC}::uuid, 'Контакт' || g, md5(g::text) from generate_series(1, 10000) g
      `.execute(h.owner)
      await sql`
        insert into contact_phone (project_id, contact_id, phone, phone_key, is_primary)
        select project_id, id, phone, phone, true
        from (select project_id, id,
            '+38067' || (1000000 + row_number() over (order by id))::text as phone
          from contact where project_id = ${projectC}::uuid) people
      `.execute(h.owner)
      // Статистика для планировщика и перенос новых строк из очереди GIN-индекса в сам индекс
      // (fastupdate): иначе план считает по несвёрнутой очереди.
      for (const table of ['contact', 'contact_phone', 'contact_email']) {
        await sql`vacuum analyze ${sql.table(table)}`.execute(h.owner)
      }
    }, 120_000)

    /** План поиска контактов ролью приложения в проекте C (охват «все»). */
    async function plan(q: string) {
      return withProject(h.appDb, projectC, async (trx) => {
        const query = contactsQuery(trx, parseQuery(q), 'all', {
          userId: admin.id,
          teamUserIds: [],
          pipelines: 'all',
        })
        const rows = await query.explain()
        const [found] = await query.execute()
        return { text: rows.map((row) => String(row['QUERY PLAN'])).join('\n'), found }
      })
    }

    it('по имени — триграммный индекс имени', async () => {
      // md5('1234') = 81dc9bdb52d04dc20036dbd8313ed055 — фамилия контакта 1234.
      const { text, found } = await plan('81dc9bdb52d')
      expect(found).toMatchObject({ first_name: 'Контакт1234' })
      expect(text).toContain('contact_trgm_idx')
      expect(text).not.toMatch(/Seq Scan on contact\b/)
    })

    it('по полному номеру — индекс номера; по части номера — триграммный индекс', async () => {
      const full = await plan('067 100 50 00')
      expect(full.found).toBeDefined()
      expect(full.text).toContain('contact_phone_key_idx')
      expect(full.text).not.toMatch(/Seq Scan on contact(_phone)?\b/)

      // Не каждый сотый номер: на границах гистограммы планировщик ждёт в сто раз больше строк.
      const part = await plan('1005043')
      expect(part.found).toBeDefined()
      expect(part.text).toContain('contact_phone_trgm_idx')
      expect(part.text).not.toMatch(/Seq Scan on contact(_phone)?\b/)
    })

    // Тикет crm-build/24: ступени похожести — только ради скорости, выдача от них не зависит.
    it('ступенями — те же записи в том же порядке, что полным поиском; частый запрос — без него', async () => {
      await h.addMember(projectC, manager.id, 'manager')
      const stageIn = async (code: string) => {
        const pipeline = await h.owner
          .insertInto('pipeline')
          .values({ project_id: projectC, code, name: code, position: 1 })
          .returning('id')
          .executeTakeFirstOrThrow()
        return h.owner
          .insertInto('stage')
          .values({ project_id: projectC, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
          .returning(['id', 'pipeline_id'])
          .executeTakeFirstOrThrow()
      }
      const stage = await stageIn('steps')
      const closed = await stageIn('closed')
      // Выигранные (открытая сделка у контакта одна); часть — менеджера и общей очереди, каждая
      // седьмая — в другой воронке.
      await sql`
        insert into deal (project_id, title, pipeline_id, stage_id, status, won_at, owner_id, primary_contact_id)
        select project_id,
          (array['Коваленко', 'Ковальчук', 'Кобра', 'Марков', 'Вебінар'])[1 + n % 5] || ' ' ||
          (array['курс', 'консультація', 'Коваленко', 'повтор'])[1 + n % 4] || ' ' || n,
          case n % 7 when 0 then ${closed.pipeline_id}::uuid else ${stage.pipeline_id}::uuid end,
          case n % 7 when 0 then ${closed.id}::uuid else ${stage.id}::uuid end, 'won', now(),
          case n % 3 when 0 then ${manager.id} when 1 then ${admin.id} end, id
        from (select id, project_id, row_number() over (order by id) as n from contact
          where project_id = ${projectC}::uuid) c
        where n <= 3000
      `.execute(h.owner)
      // Статистика таблицы, как у живой базы: без неё план выбирается наугад.
      await sql`analyze deal`.execute(h.owner)
      const queries = [
        'Коваленко',
        'ко',
        'ков',
        'валенк',
        'Ковалнко',
        'Кобра курс',
        'ов',
        'Контакт',
      ]
      const rare = ['Контакт1234', 'Ковальчук 1201', 'немає такого', '81dc9bdb52d']
      let short = 0
      for (const q of [...queries, ...rare, '#1201']) {
        for (const [scope, userId] of [
          ['all', admin.id],
          ['own', manager.id],
        ] as const) {
          await withProject(h.appDb, projectC, async (trx) => {
            const viewer = { userId, teamUserIds: [], pipelines: 'all' as const }
            const query = parseQuery(q)
            const steps: TextMatches[] = []
            for (const build of [
              (matches?: TextMatches) => dealsQuery(trx, query, scope, viewer, matches),
              (matches?: TextMatches) => contactsQuery(trx, query, scope, viewer, matches),
              // Окно слияния сделок: название или имя основного контакта (тикет crm-deals/31).
              ...(query.kind === 'text'
                ? [
                    (matches?: TextMatches) =>
                      dealsByNameQuery(
                        trx,
                        query,
                        { deals: scope, contacts: scope },
                        viewer,
                        matches,
                      ),
                  ]
                : []),
            ]) {
              const found = await rankedRows<{ id: string }>(trx, (matches) => {
                steps.push(matches)
                return build(matches)
              })
              await setSimilarityThreshold(trx, 0.4)
              const all = (await build().execute()) as { id: string }[]
              expect(found, `${q}, ${scope}`).toEqual(all)
            }
            if (steps.length < 9) short += 1

            // Тикет crm-build/33: роль со списком воронок — от видимых сделок, выдача та же.
            const listed = { ...viewer, pipelines: [stage.pipeline_id] }
            await setSimilarityThreshold(trx, 0.4)
            const few = (contacts: 'own' | 'all', byContact: boolean, limit = 3000) =>
              visibleDeals(trx, query, { deals: scope, contacts }, listed, { byContact, limit })
            const titled = await dealsQuery(trx, query, scope, listed).execute()
            expect(await few('all', false), `${q}, ${scope}, название`).toEqual(titled)
            if (query.kind === 'text') {
              for (const contacts of ['own', 'all'] as const) {
                const scopes = { deals: scope, contacts }
                const named = await dealsByNameQuery(trx, query, scopes, listed).execute()
                expect(await few(contacts, true), `${q}, ${scope}, контакты ${contacts}`).toEqual(
                  named,
                )
              }
            }
            // Видимых больше предела — ответа нет, ищет обычный запрос.
            expect(await few('all', false, 100)).toBeNull()
          })
        }
      }
      // Ступени не лишние: частые запросы хотя бы одной группы до полного поиска не дошли.
      expect(short).toBeGreaterThanOrEqual(8)
    })
  })
})
