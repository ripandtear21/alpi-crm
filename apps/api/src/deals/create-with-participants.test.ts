import { randomUUID } from 'node:crypto'
import { fullPermissions, MAX_NEW_DEAL_PARTICIPANTS, type RolePermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ContactView } from '../contacts/contacts.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { deadlockOnEvents } from '../testing/deadlock.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { DealView } from './store.ts'

// Создание сделки с участниками и полной анкетой нового клиента одним запросом (тикет
// crm-deals/34) — на настоящем PostgreSQL, API ходит ролью приложения: сделка, клиент и участники
// пишутся вместе или не пишется ничего. Имена и номера — выдуманные.

describe('создание сделки с участниками', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Создаёт сделки, но менять их не может. */
  let createOnly: SignedInUser
  /** Видит и меняет только свои контакты. */
  let ownOnly: SignedInUser
  /** Видит все контакты, меняет только свои. */
  let readAll: SignedInUser
  let project: string
  let other: string
  let pipeline: string
  let key: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const contact = async (body: Record<string, unknown> = {}, inProject = project) =>
    (
      await json<ContactView>(
        await admin.api('POST', '/v1/contacts', {
          project: inProject,
          body: { firstName: 'Учасник', ...body },
        }),
        201,
      )
    ).id

  async function member(change: (p: RolePermissions) => void): Promise<SignedInUser> {
    const user = await h.signIn()
    const permissions = fullPermissions()
    change(permissions)
    const role = await createRole(h, project, permissions)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: user.id, role_id: role })
      .execute()
    return user
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_create_with_participants')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Учасники')).id
    other = (await h.createProject(admin, 'Інший проєкт')).id
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'main', name: 'Воронка', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline, name: 'Новий', position: 1 })
      .execute()
    createOnly = await member((p) => {
      p.actions.deals = ['view', 'create']
    })
    ownOnly = await member((p) => {
      p.scopes.contacts = { read: 'own', write: 'own' }
    })
    readAll = await member((p) => {
      p.scopes.contacts = { read: 'all', write: 'own' }
    })
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
  })

  afterAll(async () => {
    await h?.stop()
  })

  const create = (
    body: Record<string, unknown>,
    { as = admin, headers }: { as?: SignedInUser; headers?: Record<string, string> } = {},
  ) =>
    as.api('POST', '/v1/deals', {
      project,
      body: { title: 'Нова', pipelineId: pipeline, ...body },
      ...(headers ? { headers } : {}),
    })

  /** Сколько в проекте сделок, контактов, участников, событий и строк истории. */
  async function counts() {
    const tables = ['deal', 'contact', 'deal_participant', 'webhook_event', 'change_log'] as const
    return Promise.all(
      tables.map(async (table) => {
        const { n } = await h.owner
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('project_id', '=', project)
          .executeTakeFirstOrThrow()
        return Number(n)
      }),
    )
  }

  const NEW_CONTACT = { firstName: 'Зайва', phones: ['067 000 00 09'] }

  it('новый клиент с должностью, днём рождения и языком и два участника — одним запросом, по порядку', async () => {
    const [first, second] = [await contact(), await contact()]
    const deal = await json<DealView>(
      await create({
        contact: {
          firstName: 'Олена',
          lastName: 'Тестова',
          jobTitle: 'Директорка',
          birthday: '1990-05-17',
          language: 'uk',
        },
        participants: [{ contactId: second, role: ' Бухгалтер ' }, { contactId: first }],
      }),
      201,
    )
    expect(deal.participants).toEqual([
      { contactId: second, role: 'Бухгалтер' },
      { contactId: first, role: null },
    ])
    const read = await json<DealView>(await admin.api('GET', `/v1/deals/${deal.id}`, { project }))
    expect(read).toEqual(deal)
    expect(
      await json<ContactView>(
        await admin.api('GET', `/v1/contacts/${deal.primaryContactId}`, { project }),
      ),
    ).toMatchObject({ jobTitle: 'Директорка', birthday: '1990-05-17', language: 'uk' })
  })

  it('без `participants` и с пустым списком — сделка без участников, как раньше', async () => {
    for (const body of [{}, { participants: [] }]) {
      expect(await json<DealView>(await create(body), 201)).toMatchObject({ participants: [] })
    }
  })

  it('события — прежний deal.created, один; в истории — строка об участниках, как из карточки', async () => {
    const [primary, contactId] = [await contact(), await contact()]
    const [, , , eventsBefore = 0] = await counts()
    const deal = await json<DealView>(
      await create({ contactId: primary, participants: [{ contactId, role: 'Платник' }] }),
      201,
    )
    const [, , , eventsAfter = 0] = await counts()
    expect(eventsAfter).toBe(eventsBefore + 1)
    const events = await h.owner
      .selectFrom('webhook_event')
      .select('type')
      .where('entity_id', '=', deal.id)
      .execute()
    expect(events).toEqual([{ type: 'deal.created' }])

    const history = (id: string) =>
      h.owner
        .selectFrom('change_log')
        .select(['before', 'after', 'actor_id'])
        .where('entity_id', '=', id)
        .where('field', '=', 'participants')
        .execute()
    const plain = await json<DealView>(await create({ contactId: primary }), 201)
    expect(await history(plain.id)).toEqual([])
    await json(
      await admin.api('POST', `/v1/deals/${plain.id}/participants`, {
        project,
        body: { contactId, role: 'Платник' },
      }),
      201,
    )
    const [row, ...rest] = await history(deal.id)
    expect(rest).toEqual([])
    expect(row).toMatchObject({ after: [{ contactId, role: 'Платник' }], actor_id: admin.id })
    expect([row]).toEqual(await history(plain.id))
  })

  describe('отказ по одному участнику — нет ни сделки, ни контакта, ни участников', () => {
    const cases: [string, () => Promise<unknown>, number, string, string][] = [
      ['нет контакта', async () => ({ role: 'Х' }), 400, 'INVALID_DEAL', '1.contactId'],
      ['не id', async () => ({ contactId: 'x' }), 400, 'INVALID_DEAL', '1.contactId'],
      [
        'длинная роль',
        async () => ({ contactId: await contact(), role: 'х'.repeat(101) }),
        400,
        'INVALID_DEAL',
        '1.role',
      ],
      [
        'лишнее поле',
        async () => ({ contactId: await contact(), name: 'Х' }),
        400,
        'INVALID_DEAL',
        '1.name',
      ],
      ['не объект', async () => 'Х', 400, 'INVALID_DEAL', '1'],
      [
        'контакта нет',
        async () => ({ contactId: randomUUID() }),
        404,
        'CONTACT_NOT_FOUND',
        '1.contactId',
      ],
      [
        'контакт другого проекта',
        async () => ({ contactId: await contact({ firstName: 'Чужий' }, other) }),
        404,
        'CONTACT_NOT_FOUND',
        '1.contactId',
      ],
    ]
    it.each(cases)('%s', async (_label, person, status, code, path) => {
      const good = { contactId: await contact() }
      const bad = await person()
      const before = await counts()
      const res = await create({ contact: NEW_CONTACT, participants: [good, bad] })
      expect(res.status).toBe(status)
      expect(await problemOf(res)).toEqual(pathError(code, `participants.${path}`))
      expect(await counts()).toEqual(before)
    })

    it.each([
      ['не id', { contactId: 'x' }, 'contactId'],
      ['длинная роль', { role: 'х'.repeat(101) }, 'role'],
      ['лишнее поле', { name: 'Х' }, 'name'],
    ])('та же ошибка из карточки: %s — поле без номера участника', async (_label, wrong, path) => {
      const deal = await json<DealView>(await create({}), 201)
      const contactId = await contact()
      const before = await counts()
      const res = await admin.api('POST', `/v1/deals/${deal.id}/participants`, {
        project,
        body: { contactId, ...wrong },
      })
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_DEAL', path))
      expect(await counts()).toEqual(before)
    })

    it('контакт в корзине — 404', async () => {
      const contactId = await contact()
      const removed = await admin.api('DELETE', `/v1/contacts/${contactId}`, { project })
      expect(removed.status).toBeLessThan(300)
      const before = await counts()
      const res = await create({ contact: NEW_CONTACT, participants: [{ contactId }] })
      expect(res.status).toBe(404)
      expect(await counts()).toEqual(before)
    })

    it('основной контакт и один контакт дважды', async () => {
      const [primary, twice] = [await contact(), await contact()]
      const before = await counts()
      const asPrimary = await create({
        contactId: primary,
        participants: [{ contactId: twice }, { contactId: primary }],
      })
      expect(asPrimary.status).toBe(409)
      expect(await problemOf(asPrimary)).toEqual(
        pathError('CONTACT_IS_PRIMARY', 'participants.1.contactId'),
      )
      const repeated = await create({
        contact: NEW_CONTACT,
        participants: [{ contactId: twice }, { contactId: twice, role: 'Ще раз' }],
      })
      expect(repeated.status).toBe(409)
      expect(await problemOf(repeated)).toEqual(
        pathError('PARTICIPANT_EXISTS', 'participants.1.contactId'),
      )
      expect(await counts()).toEqual(before)
    })

    it('не список и больше предела', async () => {
      const before = await counts()
      const many = Array.from({ length: MAX_NEW_DEAL_PARTICIPANTS + 1 }, () => ({
        contactId: randomUUID(),
      }))
      for (const participants of [many, {}, null]) {
        const res = await create({ participants })
        expect(res.status).toBe(400)
        expect(await problemOf(res)).toEqual(pathError('INVALID_DEAL', 'participants'))
      }
      expect(await counts()).toEqual(before)
    })

    it.each([
      ['день рождения', { birthday: '1990-02-30' }, 'birthday'],
      ['язык', { language: 'xx' }, 'language'],
      ['должность', { jobTitle: 5 }, 'jobTitle'],
    ])('анкета нового клиента: %s — отказ называет поле', async (_label, wrong, path) => {
      const good = { contactId: await contact() }
      const before = await counts()
      const res = await create({ contact: { ...NEW_CONTACT, ...wrong }, participants: [good] })
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_CONTACT', path))
      expect(await counts()).toEqual(before)
    })
  })

  it(`${MAX_NEW_DEAL_PARTICIPANTS} участников с самыми длинными ролями — порядок сохраняется`, async () => {
    const ids = await h.owner
      .insertInto('contact')
      .values(
        Array.from({ length: MAX_NEW_DEAL_PARTICIPANTS }, () => ({
          project_id: project,
          first_name: 'Масовий',
        })),
      )
      .returning('id')
      .execute()
    const role = 'ї'.repeat(100)
    const deal = await json<DealView>(
      await key.api('POST', '/v1/deals', {
        body: {
          title: 'Велика',
          pipelineId: pipeline,
          participants: ids.map(({ id }) => ({ contactId: id, role })),
        },
      }),
      201,
    )
    expect(deal.participants).toEqual(ids.map(({ id }) => ({ contactId: id, role })))
  })

  describe('повтор и одновременные запросы', () => {
    /** Ждёт, пока кто-то встанет в очередь за блокировкой. */
    const lockWaiter = () =>
      vi.waitFor(
        async () => {
          const { rows } = await sql<{ n: number }>`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`.execute(h.owner)
          expect(rows[0]?.n).toBeGreaterThan(0)
        },
        { timeout: 10_000, interval: 20 },
      )

    it('тот же Idempotency-Key — одна сделка, один клиент, участники один раз', async () => {
      const people = [{ contactId: await contact() }, { contactId: await contact(), role: 'Мати' }]
      const body = { contact: { firstName: 'Повтор' }, participants: people }
      const [deals = 0, contacts = 0, participants = 0] = await counts()
      const headers = { 'Idempotency-Key': randomUUID() }
      const first = await json<DealView>(await create(body, { headers }), 201)
      const again = await create(body, { headers })
      expect(again.headers.get('Idempotent-Replayed')).toBe('true')
      expect(await json<DealView>(again, 201)).toEqual(first)
      const after = [deals + 1, contacts + 1, participants + 2]
      expect((await counts()).slice(0, 3)).toEqual(after)
    })

    it('контакты блокируются по id, а не в порядке запроса: слияние контактов и создание не сцепятся', async () => {
      const [low = '', high = ''] = [await contact(), await contact()].sort()
      let pending: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        const lock = (id: string) =>
          sql`select id from contact where id = ${id} for update nowait`.execute(trx)
        await lock(low)
        pending = create({ participants: [{ contactId: high }, { contactId: low }] })
        await lockWaiter()
        // Создание ждёт первый контакт и второй ещё не держит.
        await lock(high)
      })
      expect((await pending)?.status).toBe(201)
    })

    it('слияние участника с тем, чей email у нового клиента: повтор проходит, сделка и клиент одни', async () => {
      const emails = ['spilna@example.com']
      const [twin, person] = [await contact({ emails }), await contact()]
      const [deals = 0, contacts = 0, participants = 0] = await counts()
      let pending: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Взаимную блокировку замечает создание, а не эта транзакция.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        const lock = (id: string) =>
          sql`select id from contact where id = ${id} for update`.execute(trx)
        await lock(person)
        pending = create({
          contact: { firstName: 'Нова', emails },
          participants: [{ contactId: person }],
        })
        await lockWaiter()
        // Новый клиент уже держит двойника ссылкой «можливий дубль».
        await lock(twin)
      })
      const deal = await json<DealView>((await pending) as Response, 201)
      expect(deal.participants).toEqual([{ contactId: person, role: null }])
      expect(
        await json<ContactView>(
          await admin.api('GET', `/v1/contacts/${deal.primaryContactId}`, { project }),
        ),
      ).toMatchObject({ possibleDuplicateOf: twin })
      expect((await counts()).slice(0, 3)).toEqual([deals + 1, contacts + 1, participants + 1])
    })

    it('сцепились на каждой попытке — 503, не создано ничего; тот же ключ потом создаёт одну сделку', async () => {
      const before = await counts()
      const participants = [{ contactId: await contact() }]
      const [, , , events = 0] = before
      const headers = { 'Idempotency-Key': randomUUID() }
      const request = () => create({ contact: { firstName: 'Зайнята' }, participants }, { headers })
      const refused = await deadlockOnEvents(h.owner, request)
      expect(refused.status).toBe(503)
      expect(await problemOf(refused)).toEqual({ code: 'RECORDS_BUSY' })
      const [deals = 0, contacts = 0, people = 0] = before
      // Один контакт — участник, его создал сам тест.
      const left = await counts()
      expect(left.slice(0, 3)).toEqual([deals, contacts + 1, people])
      expect(left[3]).toBe(events + 1)

      await json(await request(), 201)
      expect((await counts()).slice(0, 3)).toEqual([deals + 1, contacts + 2, people + 1])
    })
  })

  describe('права', () => {
    it('без «сделки: изменять» участники — 403, а сделка без них создаётся', async () => {
      const participants = [{ contactId: await contact() }]
      const before = await counts()
      const refused = await create({ contact: NEW_CONTACT, participants }, { as: createOnly })
      expect(refused.status).toBe(403)
      expect(await problemOf(refused)).toEqual({ code: 'PERMISSION_DENIED' })
      expect(await counts()).toEqual(before)
      await json(await create({ participants: [] }, { as: createOnly }), 201)
    })

    it('контакт вне доступа — тот же отказ, что у несуществующего, без имени', async () => {
      const contactId = await contact({ firstName: 'Таємна', phones: ['067 000 00 77'] })
      const before = await counts()
      const ask = async (id: string) => {
        const res = await create(
          { contact: NEW_CONTACT, participants: [{ contactId: id }] },
          { as: ownOnly },
        )
        expect(res.status).toBe(404)
        return problemOf(res)
      }
      const hidden = await ask(contactId)
      expect(hidden).toEqual(pathError('CONTACT_NOT_FOUND', 'participants.0.contactId'))
      expect(await ask(randomUUID())).toEqual(hidden)
      expect(await counts()).toEqual(before)
    })

    it('контакт видно, а менять нельзя — 403, как в карточке', async () => {
      const contactId = await contact()
      const before = await counts()
      const res = await create({ participants: [{ contactId }] }, { as: readAll })
      expect(res.status).toBe(403)
      expect(await problemOf(res)).toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(await counts()).toEqual(before)
    })
  })
})
