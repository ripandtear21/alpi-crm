import {
  fullPermissions,
  type IntakeSourceWithKey,
  type RolePermissions,
  SCOPED_RESOURCES,
  type Scope,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { scanAllDuplicates } from '../duplicates/finder.ts'
import type { SearchResponse } from '../search/search.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import type { ContactCardView, ContactView } from './contacts.ts'

// Владелец видит свой контакт, но не чужие записи на нём (тикет crm-deals/30;
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 27): на настоящем PostgreSQL, API ходит ролью приложения.
// Каждое место, где виден контакт, проверяется трижды: владелец контакт видит, ответ не содержит
// ничего из чужой сделки, задачи, заметки и заявки, посторонний не видит контакта. Имена, номера и
// суммы — выдуманные.

const filter = (field: string, op: string, value?: unknown) =>
  encodeURIComponent(JSON.stringify({ and: [{ field, op, value }] }))

/** Все действия с охватом `scope` во всех разделах — выгрузка и корзина тоже. */
function scoped(scope: Scope): RolePermissions {
  const permissions = fullPermissions()
  for (const resource of SCOPED_RESOURCES) {
    permissions.scopes[resource] = { read: scope, write: scope }
  }
  return permissions
}

describe('охват контактов по владельцу', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Охват «свої», полные действия. */
  let owner: SignedInUser
  let colleague: SignedInUser
  let outsider: SignedInUser
  /** Охват «команда». */
  let lead: SignedInUser
  let project: string
  let otherProject: string
  let ownRole: string
  let key: KeyClient
  let place: { pipelineId: string; stageId: string }
  let taskType: string
  let sourceId: string
  /** Контакт `owner` с чужими записями на нём и второй его контакт с тем же номером. */
  let contact: ContactView
  let twin: ContactView
  /** То, чего владелец не должен видеть ни в одном ответе. */
  const secrets: string[] = []
  let counter = 0

  const PHONE = '+380501112233'
  const EMAIL = 'iryna.prykladna@example.com'

  const call = (
    user: SignedInUser,
    method: Method,
    path: string,
    body?: unknown,
    inProject = project,
  ) => user.api(method, path, { project: inProject, ...(body === undefined ? {} : { body }) })

  async function text(res: Response, status = 200): Promise<string> {
    const body = await res.text()
    expect(res.status, body).toBe(status)
    return body
  }
  const json = async <T>(res: Response, status = 200) => JSON.parse(await text(res, status)) as T

  const createContact = async (ownerId: string | null, body: Record<string, unknown> = {}) =>
    json<ContactView>(
      await call(admin, 'POST', '/v1/contacts', {
        firstName: `Клієнтка ${++counter}`,
        ownerId,
        ...body,
      }),
      201,
    )

  async function createDeal(ownerId: string, contactId: string, title: string, amount: number) {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title,
        pipeline_id: place.pipelineId,
        stage_id: place.stageId,
        primary_contact_id: contactId,
        owner_id: ownerId,
        amount,
        currency: 'EUR',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const visible = async (user: SignedInUser, id: string, inProject = project) =>
    (await call(user, 'GET', `/v1/contacts/${id}`, undefined, inProject)).status

  function expectNoSecrets(body: string, where: string) {
    for (const secret of secrets) expect(body, `${where}: ${secret}`).not.toContain(secret)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_contact_owner_scope')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Охоплення А')).id
    otherProject = (await h.createProject(admin, 'Охоплення Б')).id
    ownRole = await createRole(h, project, scoped('own'))
    const teamRole = await createRole(h, project, scoped('team'))
    const member = async (roleId: string) => {
      const user = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: project, user_id: user.id, role_id: roleId })
        .execute()
      return user
    }
    owner = await member(ownRole)
    colleague = await member(ownRole)
    outsider = await member(ownRole)
    lead = await member(teamRole)
    key = await createApiKey(h, admin, project, ownRole)

    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'own', name: 'Воронка', position: 90 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    place = { pipelineId: pipeline.id, stageId: stage.id }
    taskType = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: project, name: 'Дзвінок (охоплення)', icon: 'call' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const { source } = await json<IntakeSourceWithKey>(
      await call(admin, 'POST', '/v1/intake-sources', {
        name: 'Лендінг',
        pipelineId: pipeline.id,
      }),
      201,
    )
    sourceId = source.id

    contact = await createContact(owner.id, {
      firstName: 'Ірина',
      lastName: 'Прикладна',
      phones: [PHONE],
      emails: [EMAIL],
    })
    twin = await createContact(owner.id, { firstName: 'Ірина', lastName: 'П.', phones: [PHONE] })
    // Две чужие сделки: в одной контакт основной, в другой — участник.
    const deal = await createDeal(colleague.id, contact.id, 'Таємна угода', 777_123)
    const stranger = await createContact(null)
    const second = await createDeal(colleague.id, stranger.id, 'Прихована угода', 888_456)
    await h.owner
      .insertInto('deal_participant')
      .values({ project_id: project, deal_id: second, contact_id: contact.id })
      .execute()
    const note = await json<{ id: string }>(
      await call(colleague, 'POST', `/v1/deals/${deal}/notes`, { text: 'Таємна нотатка' }),
      201,
    )
    const task = await h.owner
      .insertInto('task')
      .values({
        project_id: project,
        type_id: taskType,
        subject: 'Таємна задача',
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: colleague.id,
        created_by: colleague.id,
        deal_id: deal,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('task_contact')
      .values({ project_id: project, task_id: task.id, contact_id: contact.id })
      .execute()
    const registration = await h.owner
      .insertInto('registration')
      .values({
        project_id: project,
        intake_source_id: sourceId,
        event_id: 'evt-secret',
        contact_id: contact.id,
        deal_id: deal,
        created_at: new Date(),
        name: 'Ірина',
        phone: PHONE,
        email: EMAIL,
        webinar: 'Таємний вебінар',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('webinar_view')
      .values([
        {
          project_id: project,
          intake_source_id: sourceId,
          event_id: 'view-secret',
          contact_id: contact.id,
          registration_id: registration.id,
          webinar: 'Таємний вебінар',
          phone: null,
          dial_code: null,
          email: null,
          phone_key: null,
          email_key: null,
        },
        {
          project_id: project,
          intake_source_id: sourceId,
          event_id: 'view-open',
          contact_id: contact.id,
          registration_id: null,
          webinar: 'Відкритий вебінар',
          phone: null,
          dial_code: null,
          email: null,
          phone_key: null,
          email_key: null,
        },
      ])
      .execute()
    // Пары дублей считает очередь — здесь её проход запускает сам тест.
    await scanAllDuplicates(h.appDb)
    secrets.push(
      ...['Таємн', 'Прихована', '777123', '888456', 'evt-secret'],
      ...[deal, second, note.id, task.id, registration.id, stranger.id],
    )
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe('каждое место: владелец видит контакт и ничего чужого, посторонний — ничего', () => {
    const places: [string, () => string][] = [
      ['список', () => '/v1/contacts/list?limit=200'],
      [
        'список со столбцами сделок и задач',
        () => '/v1/contacts/list?limit=200&columns=name,openDeals,closedDeals,nextTaskDate',
      ],
      ['отбор по владельцу', () => `/v1/contacts/list?filter=${filter('owner', 'eq', 'me')}`],
      ['выгрузка', () => '/v1/contacts/export.csv'],
      ['по номеру', () => `/v1/contacts?phone=${encodeURIComponent(PHONE)}`],
      ['по email', () => `/v1/contacts?email=${encodeURIComponent(EMAIL)}`],
      ['общий поиск', () => `/v1/search?q=${encodeURIComponent('Прикладна')}`],
      ['поиск номера', () => `/v1/search?q=${encodeURIComponent(PHONE)}`],
      ['дубли', () => '/v1/duplicates?type=contact'],
    ]
    for (const [name, path] of places) {
      it(name, async () => {
        const mine = await text(await call(owner, 'GET', path()))
        expect(mine).toContain('Прикладна')
        expectNoSecrets(mine, name)
        const foreign = await text(await call(outsider, 'GET', path()))
        expect(foreign).not.toContain('Прикладна')
        expect(foreign).not.toContain(contact.id)
        expectNoSecrets(foreign, name)
      })
    }

    it('счётчики контактов и дублей', async () => {
      const query = `/v1/contacts/count?filter=${filter('name', 'contains', 'Ірина')}`
      expect(await json(await call(owner, 'GET', query))).toMatchObject({ count: 2 })
      expect(await json(await call(outsider, 'GET', query))).toMatchObject({ count: 0 })
      const groups = '/v1/duplicates/count'
      expect(await json(await call(owner, 'GET', groups))).toEqual({ contact: 1 })
      expect(await json(await call(outsider, 'GET', groups))).toEqual({ contact: 0 })
    })

    it('поиск чужой сделки по названию — пусто, сделок и задач контакта в выдачах нет', async () => {
      const found = await json<SearchResponse>(
        await call(owner, 'GET', `/v1/search?q=${encodeURIComponent('Таємна')}`),
      )
      expect(found.deals.items).toEqual([])
      const byContact = `/v1/search?q=${encodeURIComponent(PHONE)}&deals_by_contact=true`
      const chosen = await json<SearchResponse>(await call(owner, 'GET', byContact))
      expect(chosen.deals.items).toEqual([])
      for (const path of [
        '/v1/deals?limit=200',
        `/v1/deals?filter=${filter('contact.name', 'contains', 'Прикладна')}`,
        '/v1/deals/export.csv',
        '/v1/tasks?done=all&limit=200',
      ]) {
        expectNoSecrets(await text(await call(owner, 'GET', path)), path)
      }
    })

    it('отбор контактов по чужой сделке, сумме и задаче ничего не подтверждает', async () => {
      // Администратор видит обе сделки: дороже 700 000 — у контакта и у чужого клиента.
      for (const [query, all] of [
        [filter('deal.title', 'contains', 'Таємна'), 1],
        [filter('deal.amount', 'gt', 700_000), 2],
        [filter('task.subject', 'contains', 'Таємна'), 1],
      ] as const) {
        const path = `/v1/contacts/count?filter=${query}`
        expect(await json(await call(owner, 'GET', path)), path).toMatchObject({ count: 0 })
        expect(await json(await call(admin, 'GET', path)), path).toMatchObject({ count: all })
      }
    })

    it('карточка: есть недоступные записи — без чисел и названий; у контакта без чужих записей отметки нет', async () => {
      const body = await text(await call(owner, 'GET', `/v1/contacts/${contact.id}`))
      expect(JSON.parse(body) as ContactCardView).toMatchObject({
        id: contact.id,
        hasHiddenRecords: true,
      })
      expectNoSecrets(body, 'карточка')
      const clean = await json<ContactCardView>(await call(owner, 'GET', `/v1/contacts/${twin.id}`))
      expect(clean.hasHiddenRecords).toBe(false)
      const full = await json<ContactCardView>(
        await call(admin, 'GET', `/v1/contacts/${contact.id}`),
      )
      expect(full.hasHiddenRecords).toBe(false)
      expect(await visible(outsider, contact.id)).toBe(404)
    })

    it('лента: просмотр без заявки виден, просмотр по чужой заявке, сделки и задачи — нет', async () => {
      const path = `/v1/contacts/${contact.id}/timeline?limit=200`
      const body = await text(await call(owner, 'GET', path))
      expectNoSecrets(body, 'лента')
      const views = (JSON.parse(body) as TimelinePage).data.filter(
        (item) => item.kind === 'webinar_view',
      )
      expect(views.map((item) => item.webinarView?.webinar)).toEqual(['Відкритий вебінар'])
      expect((await call(outsider, 'GET', path)).status).toBe(404)
    })

    it('заметки, файлы и заявки контакта', async () => {
      for (const part of ['notes', 'files', 'registrations']) {
        const path = `/v1/contacts/${contact.id}/${part}`
        expectNoSecrets(await text(await call(owner, 'GET', path)), path)
        expect((await call(outsider, 'GET', path)).status, path).toBe(404)
      }
    })

    it('слияние: предпросмотр говорит, что сделки есть, без числа и названий', async () => {
      const path = `/v1/contacts/${twin.id}/merge/preview`
      const body = await text(await call(owner, 'POST', path, { merge_contact_id: contact.id }))
      expect(JSON.parse(body)).toMatchObject({ deals: 0, participations: 0, dealsHidden: true })
      expectNoSecrets(body, 'слияние')
      const foreign = await call(outsider, 'POST', path, { merge_contact_id: contact.id })
      expect(foreign.status).toBe(404)
    })

    it('без права «сделки: смотреть» охват «все» ничего не открывает: сделки и заявки закрыты', async () => {
      const permissions = scoped('all')
      permissions.actions.deals = []
      const reader = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({
          project_id: project,
          user_id: reader.id,
          role_id: await createRole(h, project, permissions),
        })
        .execute()
      const path = `/v1/contacts/${contact.id}`
      const card = await json<ContactCardView>(await call(reader, 'GET', path))
      expect(card.hasHiddenRecords).toBe(true)
      const views = await json<TimelinePage>(
        await call(reader, 'GET', `${path}/timeline?type=webinar_view`),
      )
      expect(views.data.map((item) => item.webinarView?.webinar)).toEqual(['Відкритий вебінар'])
      const preview = await call(reader, 'POST', `/v1/contacts/${twin.id}/merge/preview`, {
        merge_contact_id: contact.id,
      })
      expect(await json(preview)).toMatchObject({ deals: 0, participations: 0, dealsHidden: true })
    })

    it('удаление: заявки и сделки — без чисел и названий', async () => {
      const path = `/v1/contacts/${contact.id}/removal`
      const res = await call(owner, 'GET', path)
      const body = await res.text()
      expectNoSecrets(body, 'удаление')
      if (res.status === 200) {
        expect(JSON.parse(body)).toMatchObject({ registrations: 0, registrationsHidden: true })
      }
      const refused = await call(owner, 'DELETE', `/v1/contacts/${contact.id}`)
      expectNoSecrets(await refused.text(), 'отказ в удалении')
      expect(await visible(owner, contact.id)).toBe(200)
      expect((await call(outsider, 'GET', path)).status).toBe(404)
    })

    it('корзина: владелец видит и возвращает свой контакт, посторонний — нет', async () => {
      const mine = await createContact(owner.id, { firstName: 'Кошикова' })
      expect((await call(owner, 'DELETE', `/v1/contacts/${mine.id}`)).status).toBe(204)
      const trash = '/v1/trash?type=contact&limit=200'
      expect(await text(await call(owner, 'GET', trash))).toContain(mine.id)
      expect(await text(await call(outsider, 'GET', trash))).not.toContain(mine.id)
      const restore = `/v1/contacts/${mine.id}/restore`
      expect((await call(outsider, 'POST', restore)).status).toBe(404)
      expect((await call(owner, 'POST', restore)).status).toBe(200)
    })

    it('сделки контакта закрыты по прямой ссылке', async () => {
      const deals = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('owner_id', '=', colleague.id)
        .execute()
      expect(deals).toHaveLength(2)
      for (const { id } of deals) {
        for (const part of ['', '/notes', '/timeline', '/registrations']) {
          expect((await call(owner, 'GET', `/v1/deals/${id}${part}`)).status, part).toBe(404)
        }
      }
    })

    it('ключ API владением не обладает: контакт с владельцем-человеком ключу «свої» не виден', async () => {
      expect((await key.api('GET', `/v1/contacts/${contact.id}`)).status).toBe(404)
      const body = await text(
        await key.api('GET', `/v1/contacts?email=${encodeURIComponent(EMAIL)}`),
      )
      expect(body).not.toContain(contact.id)
      expectNoSecrets(body, 'ключ')
    })
  })

  describe('изменение и смена владельца', () => {
    const patch = (user: SignedInUser, id: string, body: Record<string, unknown>) =>
      call(user, 'PATCH', `/v1/contacts/${id}`, body)

    it('владелец меняет свой контакт; смена владельца действует сразу в обе стороны', async () => {
      const { id } = await createContact(owner.id)
      expect((await patch(owner, id, { firstName: 'Змінена' })).status).toBe(200)
      expect(await visible(colleague, id)).toBe(404)

      expect((await patch(owner, id, { ownerId: colleague.id })).status).toBe(200)
      expect(await visible(owner, id)).toBe(404)
      expect(await visible(colleague, id)).toBe(200)
      expect((await patch(owner, id, { firstName: 'Пізно' })).status).toBe(404)

      expect((await patch(admin, id, { ownerId: null })).status).toBe(200)
      expect(await visible(colleague, id)).toBe(404)
    })

    it('сам себе чужой контакт не открыть: ни сменой владельца, ни слиянием', async () => {
      const foreign = await createContact(colleague.id)
      const mine = await createContact(outsider.id)
      expect((await patch(outsider, foreign.id, { ownerId: outsider.id })).status).toBe(404)
      const merge = await call(outsider, 'POST', `/v1/contacts/${mine.id}/merge`, {
        merge_contact_id: foreign.id,
      })
      expect(merge.status).toBe(404)
      const row = await h.owner
        .selectFrom('contact')
        .select(['owner_id', 'merged_into_id'])
        .where('id', '=', foreign.id)
        .executeTakeFirstOrThrow()
      expect(row).toEqual({ owner_id: colleague.id, merged_into_id: null })
      expect(await visible(outsider, foreign.id)).toBe(404)
    })

    it('права «змінювати» нет — владелец смотрит, но не меняет', async () => {
      const permissions = scoped('own')
      permissions.actions.contacts = ['view']
      const reader = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({
          project_id: project,
          user_id: reader.id,
          role_id: await createRole(h, project, permissions),
        })
        .execute()
      const { id } = await createContact(reader.id)
      expect(await visible(reader, id)).toBe(200)
      expect((await patch(reader, id, { firstName: 'Ні' })).status).toBe(403)
    })
  })

  it('команды: контакты владельцев всех своих команд, чужой команды — нет; чужая сделка закрыта', async () => {
    const [north, south, east] = [await h.signIn(), await h.signIn(), await h.signIn()]
    for (const user of [north, south, east]) await h.addMember(project, user.id)
    const contacts = new Map<SignedInUser, string>()
    for (const user of [north, south, east]) {
      contacts.set(user, (await createContact(user.id)).id)
    }
    const seen = async () =>
      Promise.all([north, south, east].map((user) => visible(lead, contacts.get(user) ?? '')))
    expect(await seen()).toEqual([404, 404, 404])
    await h.addTeam(project, 'Північ', lead.id, [north.id])
    expect(await seen()).toEqual([200, 404, 404])
    await h.addTeam(project, 'Південь', lead.id, [south.id])
    expect(await seen()).toEqual([200, 200, 404])

    const id = contacts.get(south) ?? ''
    const deal = await createDeal(east.id, id, 'Угода іншої команди', 100)
    const card = await json<ContactCardView>(await call(lead, 'GET', `/v1/contacts/${id}`))
    expect(card.hasHiddenRecords).toBe(true)
    expect((await call(lead, 'GET', `/v1/deals/${deal}`)).status).toBe(404)
  })

  it('изоляция проектов: владелец из другого проекта контакта там не видит', async () => {
    await h.addMember(otherProject, owner.id)
    expect(await visible(owner, contact.id, otherProject)).toBe(404)
    const list = await text(
      await call(owner, 'GET', '/v1/contacts/list?limit=200', undefined, otherProject),
    )
    expect(list).not.toContain(contact.id)
  })
})
