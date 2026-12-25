import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactSearchPage } from '../contacts/contacts.ts'
import { likePattern } from '../contacts/http.ts'
import { hiddenAmong, liveContacts, withPhoneKey, withPhoneTail } from '../contacts/phones.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import {
  type ContactMatch,
  candidates,
  contactCandidates,
  contactsQuery,
  matchingAmong,
  parseMatch,
  rankedRows,
  setSimilarityThreshold,
  textCandidates,
  textMatch,
} from './match.ts'
import {
  dealsByNameQuery,
  dealsOfContactsQuery,
  nearestDealsByNameQuery,
  parseQuery,
  type SearchQuery,
  type SearchResponse,
} from './search.ts'

// Поиск по телефону на 150 тысячах контактов (тикет crm-deals/18): быстрый поиск,
// `GET /v1/contacts?phone=` и поиск клиента в окнах (тикет crm-deals/19) берут номера из индексов — и под row-level security роли приложения, и с
// охватом «свои». Время от машины зависит, поэтому тест проверяет план, а время печатает. Номера —
// вымышленные.

const CONTACTS = 150_000
/** Общий телефон: у стольких контактов он стоит. */
const SHARED = 2_000

describe('поиск по телефону на 150 тыс. контактов', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let project: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_phones_plan')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    project = (await h.createProject(admin, 'Обсяг телефонів')).id
    await h.addMember(project, manager.id, 'manager')
    await h.owner.transaction().execute(async (trx) => {
      // События и проверки при вставке не нужны: проверяется чтение.
      await sql`set local session_replication_role = replica`.execute(trx)
      await sql`
        insert into contact (project_id, first_name, created_at, created_by)
        select ${project}, 'Контакт ' || n, now() - n * interval '1 second', ${admin.id}
        from generate_series(1, ${CONTACTS}::int) n
      `.execute(trx)
      await sql`
        insert into contact_phone (project_id, contact_id, phone, phone_key, is_primary)
        select ${project}, id, '0' || digits, '+380' || digits, true
        from (select id, '67' || (1000000 + row_number() over (order by created_at)) as digits
          from contact where project_id = ${project}) people
      `.execute(trx)
      await sql`
        insert into contact_phone (project_id, contact_id, phone, phone_key)
        select ${project}, id, '612 345 678', '612345678'
        from contact where project_id = ${project} order by created_at limit ${SHARED}
      `.execute(trx)
      await sql`
        insert into contact_email (project_id, contact_id, email, is_primary)
        select ${project}, id, replace(lower(first_name), 'контакт ', 'client') || '@example.com', true
        from contact where project_id = ${project}
      `.execute(trx)
      await sql`
        with p as (
          insert into pipeline (project_id, code, name, position)
          values (${project}, 'main', 'Продаж', 1) returning id
        ), s as (
          insert into stage (project_id, pipeline_id, name, position)
          select ${project}, id, 'Новий', 1 from p returning id, pipeline_id
        )
        insert into deal (project_id, title, pipeline_id, stage_id, status, won_at, amount,
          owner_id, primary_contact_id, created_at)
        select ${project}, 'Курс', s.pipeline_id, s.id, 'won', now(), 0, ${admin.id}, c.id, c.created_at
        from contact c, s where c.project_id = ${project}
      `.execute(trx)
    })
    // ANALYZE берёт все строки, а не случайную их часть: по части он иногда ждёт в сто раз больше
    // найденных номеров, план читает contact целиком, и тест падал бы раз в несколько десятков.
    await sql`alter table contact_phone alter column phone_digits set statistics 10000`.execute(
      h.owner,
    )
    for (const table of ['contact', 'contact_phone', 'contact_email', 'deal']) {
      await sql`vacuum analyze ${sql.table(table)}`.execute(h.owner)
    }
  }, 300_000)

  afterAll(async () => {
    await h?.stop()
  })

  const viewer = () => ({ userId: manager.id, teamUserIds: [], pipelines: 'all' as const })

  async function expectIndex(
    index: string,
    query: (trx: Kysely<Database>) => { explain(): Promise<unknown[]> },
  ) {
    const rows = await withProject(h.appDb, project, (trx) => query(trx).explain())
    const plan = rows.map((row) => (row as { 'QUERY PLAN': string })['QUERY PLAN']).join('\n')
    expect(plan).toContain(index)
    expect(plan).not.toMatch(/Seq Scan on (contact(_phone|_email)?|deal)\b/)
  }

  it.each([
    ['полный номер', '067 107 50 00', 'contact_phone_key_idx'],
    ['часть номера', '107 50 0', 'contact_phone_trgm_idx'],
    ['четыре цифры', '7512', 'contact_phone_trgm_idx'],
  ])('быстрый поиск, %s — индекс', async (_label, q, index) => {
    for (const scope of ['all', 'own'] as const) {
      await expectIndex(index, (trx) => contactsQuery(trx, parseMatch(q), scope, viewer()))
    }
  })

  it.each([
    ['полный номер', '067 107 50 00', 'contact_phone_key_idx'],
    ['четыре цифры', '7512', 'contact_phone_trgm_idx'],
    ['email', 'client7512@', 'contact_email_trgm_idx'],
  ])('сделки по основному контакту, %s — индекс', async (_label, q, index) => {
    for (const contacts of ['all', 'own'] as const) {
      await expectIndex(index, (trx) =>
        dealsOfContactsQuery(trx, parseQuery(q), { deals: 'all', contacts }, viewer()),
      )
    }
  })

  it('поиск клиента в окнах: время по 3–4 цифрам, номеру, email и имени', async () => {
    for (const q of [
      '751',
      '7512',
      '067',
      '067 107 50 00',
      'client7512@example.com',
      'Контакт 7512',
    ]) {
      for (const [who, user] of [
        ['адміністратор', admin],
        ['менеджер', manager],
      ] as const) {
        for (const path of [
          `/v1/contacts?limit=10&q=${encodeURIComponent(q)}`,
          `/v1/search?deals_by_contact=true&q=${encodeURIComponent(q)}`,
        ]) {
          const times: number[] = []
          let found = 0
          for (let run = 0; run < 5; run += 1) {
            const started = performance.now()
            const res = await user.api('GET', path, { project })
            expect(res.status).toBe(200)
            const body = (await res.json()) as unknown[] | SearchResponse
            times.push(performance.now() - started)
            found = Array.isArray(body) ? body.length : body.deals.items.length
          }
          const median = times.sort((a, b) => a - b)[2] ?? 0
          console.info(`${who}, «${q}», ${path.split('?')[0]}: ${Math.round(median)} мс, ${found}`)
        }
      }
    }
  }, 120_000)

  it.each([
    ['ключ', 'contact_phone_key_idx', withPhoneKey('+380671075000')],
    ['последние 9 цифр', 'contact_phone_tail_idx', withPhoneTail('671075000')],
  ] as const)('?phone=, %s — индекс', async (_label, index, holders) => {
    for (const scope of ['all', 'own'] as const) {
      await expectIndex(index, (trx) =>
        liveContacts(trx)
          .selectAll('contact')
          .where('contact.id', 'in', holders)
          .where((eb) => contactScopePredicate(eb, scope, viewer()))
          .orderBy('contact.created_at')
          .limit(200),
      )
    }
  })

  it.each(['380', '67', '@example.com'])(
    'частый запрос «%s»: первые записи — те же, что у полного поиска',
    async (q) => {
      const creator = { userId: admin.id, teamUserIds: [], pipelines: 'all' as const }
      await withProject(h.appDb, project, async (trx) => {
        for (const scope of ['all', 'own'] as const) {
          const scopes = { deals: scope, contacts: scope }
          const people = (nearest: boolean) =>
            contactsQuery(trx, parseMatch(q), scope, creator, 'all', undefined, nearest).execute()
          const deals = (nearest: boolean) =>
            dealsOfContactsQuery(trx, parseQuery(q), scopes, creator, nearest).execute()
          for (const find of [people, deals]) {
            const near = await find(true)
            expect(near).toHaveLength(11)
            expect(near).toEqual(await find(false))
          }
        }
      })
    },
    120_000,
  )

  // Тикет crm-build/26: слово «Контакт» есть у каждого из 150 тысяч контактов.
  it('слово, которое есть у всех: первые записи — те же, что у полного поиска, и без него', async () => {
    const creator = { userId: admin.id, teamUserIds: [], pipelines: 'all' as const }
    const match = parseMatch('Контакт') as ContactMatch & { kind: 'text' }
    const query = parseQuery('Контакт') as SearchQuery & { kind: 'text' }
    await withProject(h.appDb, project, async (trx) => {
      for (const scope of ['all', 'own'] as const) {
        const scopes = { deals: scope, contacts: scope }
        await setSimilarityThreshold(trx, 1)
        const people = () =>
          contactsQuery(trx, match, scope, creator, 'similar', undefined, true).execute()
        const deals = async () =>
          (await nearestDealsByNameQuery(trx, 'Контакт', scopes, creator).execute(trx)).rows
        const nearPeople = await people()
        const nearDeals = await deals()
        expect(nearPeople).toHaveLength(11)
        expect(nearDeals).toHaveLength(11)
        expect(await contactsQuery(trx, match, scope, creator, 'similar').execute()).toEqual(
          nearPeople,
        )
        expect(await dealsByNameQuery(trx, query, scopes, creator, 'similar').execute()).toEqual(
          nearDeals,
        )
        // Полный поиск не понадобился: он сравнивает имена всех контактов проекта.
        const found = await rankedRows<{ id: string }>(
          trx,
          () => ({ execute: () => Promise.reject(new Error('полный поиск')) }),
          undefined,
          undefined,
          { match, find: people },
        )
        expect(found).toEqual(nearPeople)
      }
      // Чужие контакты не находятся и здесь, даже если сделки видны все.
      const scopes = { deals: 'all', contacts: 'own' } as const
      const hidden = nearestDealsByNameQuery(trx, 'Контакт', scopes, viewer())
      expect((await hidden.execute(trx)).rows).toEqual([])
      expect(
        await contactsQuery(trx, match, 'own', viewer(), 'similar', undefined, true).execute(),
      ).toEqual([])
    })
  }, 120_000)

  it('слово, которое есть у всех: «Дублі» сравнивают имена только у своих групп, итог тот же', async () => {
    await withProject(h.appDb, project, async (trx) => {
      const some = await trx.selectFrom('contact').select('id').orderBy('id').limit(300).execute()
      const ids = some.map((row) => row.id)
      for (const [q, all] of [
        ['Контакт', true],
        // Есть у контактов, чей номер начинается с единицы, — примерно у двух из пяти.
        ['т 1', false],
      ] as const) {
        const match = parseMatch(q)
        await setSimilarityThreshold(trx, 0.4)
        const usual = await trx
          .selectFrom('contact')
          .select('id')
          .where('id', 'in', ids)
          .where('id', 'in', contactCandidates(match))
          .execute()
        expect([...(await matchingAmong(trx, match, ids))].sort()).toEqual(
          usual.map((row) => row.id).sort(),
        )
        expect(usual.length).toBeGreaterThan(75)
        expect(usual.length === ids.length).toBe(all)
      }
    })
  }, 120_000)

  // У запроса из двух знаков подстрока и похожие слова ищутся порознь (тикет crm-build/26).
  it('два знака: кандидаты — те же, что по прежнему условию', async () => {
    // \u212A — знак кельвина: строчная у него тоже «k». Подстроку из середины слова находит только
    // первая половина запроса: начало слова нашли бы и похожие слова.
    const odd = [
      ...'ЇЖак|їжак|50% знижки|а_б|а\\б|Ґанок|ґАНОК|\u212Aim|Kim'.split('|'),
      ..."ЗаЇзд|Соломія|СОЛОМІЯ|МАР’ЯНА|Мар’яна|Мар'яна|Erika|ERIKA|Eri\u212Aa".split('|'),
    ]
    await h.owner
      .insertInto('contact')
      .values(odd.map((first_name) => ({ project_id: project, first_name })))
      .execute()
    await withProject(h.appDb, project, async (trx) => {
      await setSimilarityThreshold(trx, 0.4)
      const ids = async (from: ReturnType<typeof candidates>) =>
        (await sql<{ id: string }>`select id from ${from} found order by id`.execute(trx)).rows
      const counts: Record<string, number> = {}
      for (const q of 'їж|ЇЖ|ко|Ко|ґа|0%|% |а_|_б|а\\|99|ki|аї|АЇ|мІ|р’|’Я|ik|IK'.split('|')) {
        const pattern = likePattern(q)
        const usual = await ids(candidates('contact_search', textMatch(q, pattern, 'all')))
        const found = await ids(textCandidates('contact_search', q, pattern, 'all'))
        // Равенство — без вывода 150 тысяч строк.
        const same = JSON.stringify(found) === JSON.stringify(usual)
        expect(same, `«${q}»: ${found.length} и ${usual.length}`).toBe(true)
        counts[q] = found.length
      }
      expect(counts).toMatchObject({ їж: 2, ЇЖ: 2, ґа: 2, '0%': 1 })
      expect(counts).toMatchObject({ аї: 1, АЇ: 1, мІ: 2, 'р’': 2, ik: 3, IK: 3 })
      expect(counts.ко).toBeGreaterThan(0)
    })
    await h.owner
      .deleteFrom('contact')
      .where('project_id', '=', project)
      .where('first_name', 'in', odd)
      .execute()
  }, 120_000)

  it('частый запрос: свой клиент далеко в списке находится полным поиском, чужие — нет', async () => {
    const { id } = await h.owner
      .updateTable('contact')
      .set({ created_by: manager.id })
      .where('project_id', '=', project)
      .where('first_name', '=', 'Контакт 99999')
      .returning('id')
      .executeTakeFirstOrThrow()
    const near = await withProject(h.appDb, project, (trx) =>
      contactsQuery(trx, parseMatch('380'), 'own', viewer(), 'all', undefined, true).execute(),
    )
    expect(near).toEqual([])
    const res = await manager.api('GET', '/v1/contacts?q=380', { project })
    expect(await res.json()).toMatchObject([{ id }])
    const deals = await manager.api('GET', '/v1/search?deals_by_contact=true&q=380', { project })
    expect(((await deals.json()) as SearchResponse).deals.items).toEqual([])
    // Слово, которое есть у всех, — так же: полным поиском, и только свой.
    const word = encodeURIComponent('Контакт')
    const named = await manager.api('GET', `/v1/contacts?q=${word}`, { project })
    expect(await named.json()).toMatchObject([{ id }])
    const header = await manager.api('GET', `/v1/search?q=${word}`, { project })
    const { contacts } = (await header.json()) as SearchResponse
    expect(contacts).toEqual({ items: [expect.objectContaining({ id })], hasMore: false })
  }, 120_000)

  it('общий номер у тысяч контактов: ответ ограничен страницей, у чужих — только их наличие', async () => {
    const timed = async (user: SignedInUser, path: string) => {
      const started = performance.now()
      const res = await user.api('GET', path, { project })
      expect(res.status).toBe(200)
      const body: unknown = await res.json()
      console.info(`${path}: ${Math.round(performance.now() - started)} мс`)
      return body
    }
    const phone = encodeURIComponent('612 345 678')
    const all = (await timed(admin, `/v1/contacts?phone=${phone}`)) as ContactSearchPage
    expect(all.data).toHaveLength(200)
    const own = (await timed(manager, `/v1/contacts?phone=${phone}`)) as ContactSearchPage
    expect(own).toMatchObject({ data: [], outOfScope: { managerName: null }, possibleMatches: [] })
    await timed(admin, '/v1/search?q=7512')
    await timed(admin, '/v1/search?q=380')
    // То, что ищет `outOfScope`, — тоже по индексу и с пределом.
    const hidden = await withProject(h.appDb, project, (trx) =>
      hiddenAmong(
        { db: trx, scope: { read: 'own' }, viewer: viewer() },
        liveContacts(trx).where('contact.id', 'in', withPhoneKey('612345678')),
      ),
    )
    expect(hidden).toEqual({ managerName: null })
  })
})
