import { randomUUID } from 'node:crypto'
import {
  type DealCopyPart,
  type DealLabelSummary,
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  fullPermissions,
  type ProductSummary,
  type RolePermissions,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { DealView } from './store.ts'

// Копия сделки «Дублювати» и допродажа из любой сделки (тикет crm-deals/32) — на настоящем
// PostgreSQL, API ходит ролью приложения: что копируется и чего в копии нет, права того, кто
// копирует, архивное и удалённое, повтор запроса. Имена, номера и названия — выдуманные.

type Copy = DealView & { notCopied: DealCopyPart[] }

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

describe('копия сделки и допродажа', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Обычный менеджер: сделки и контакты — свои, передавать сделки не может. */
  let manager: SignedInUser
  let project: string
  let other: string
  let main: { id: string; stages: string[] }
  let upsell: { id: string; stages: string[] }
  let label: DealLabelSummary
  let secondLabel: DealLabelSummary
  let secretGroup: string
  let readGroup: string
  let single: FieldDefinitionSummary
  let multi: FieldDefinitionSummary
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const send = async <T>(path: string, body: unknown, inProject = project) =>
    json<T>(await admin.api('POST', `/v1${path}`, { project: inProject, body }), 201)

  async function createPipeline({ isUpsell = false, inProject = '' } = {}) {
    counter += 1
    const projectId = inProject || project
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `p${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
        is_upsell: isUpsell,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of ['Новий', 'У роботі', 'Домовились'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  /** Участник проекта со своей ролью. */
  async function member(change: (p: RolePermissions) => void): Promise<SignedInUser> {
    const user = await h.signIn()
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: user.id,
        role_id: await createRole(h, project, permissions(change)),
      })
      .execute()
    return user
  }

  /** Контакт: охват «свои» открывает его автору `author` и владельцу `owner`. */
  async function contact(author = admin.id, owner: string | null = null): Promise<string> {
    counter += 1
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: `Клієнт ${counter}`,
        created_by: author,
        owner_id: owner,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function organization(): Promise<string> {
    counter += 1
    const { id } = await h.owner
      .insertInto('organization')
      .values({ project_id: project, name: `Організація ${counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function product(): Promise<ProductSummary> {
    counter += 1
    return send('/products', { name: `Курс ${counter}`, prices: { EUR: 100, UAH: 4200 } })
  }

  const archiveProduct = async (id: string) =>
    json(await admin.api('PUT', `/v1/products/${id}`, { project, body: { archived: true } }))

  const field = (groupId: string, code: string, type: string, input: object = {}) =>
    send<FieldDefinitionSummary>('/fields', { groupId, nameUk: code, code, type, ...input })

  /** Сделка администратора со значениями `body`. */
  const deal = (body: Record<string, unknown> = {}) =>
    send<DealView>('/deals', { title: 'Навчання', pipelineId: main.id, ...body })

  const act = (
    as: SignedInUser,
    id: string,
    action: 'duplicate' | 'upsell',
    body: unknown = {},
    headers?: Record<string, string>,
  ) =>
    as.api('POST', `/v1/deals/${id}/${action}`, { project, body, ...(headers ? { headers } : {}) })

  const duplicate = async (id: string, as = admin) =>
    json<Copy>(await act(as, id, 'duplicate'), 201)

  const read = async (id: string, as = admin) =>
    json<DealView>(await as.api('GET', `/v1/deals/${id}`, { project }))

  const row = (id: string) =>
    h.owner.selectFrom('deal').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

  async function dealCount(): Promise<number> {
    const { n } = await h.owner
      .selectFrom('deal')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('project_id', '=', project)
      .executeTakeFirstOrThrow()
    return Number(n)
  }

  const events = (id: string) =>
    h.owner
      .selectFrom('webhook_event')
      .select(['type', 'actor_type', 'actor_id'])
      .where('entity_id', '=', id)
      .execute()

  const link = (id: string, name: 'copiedFromDealId' | 'upsellOfDealId') =>
    h.owner
      .selectFrom('change_log')
      .select(['before', 'after', 'actor_id', 'actor_api_key_id'])
      .where('entity_id', '=', id)
      .where('field', '=', name)
      .execute()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_duplicate_deal')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Копія угоди')).id
    other = (await h.createProject(admin, 'Інший проєкт')).id
    main = await createPipeline()
    upsell = await createPipeline({ isUpsell: true })
    manager = await member((p) => {
      p.scopes.deals = { read: 'own', write: 'own' }
      p.scopes.contacts = { read: 'own', write: 'own' }
      p.standalone = []
    })
    label = await send('/deal-labels', { name: 'VIP', color: 'green' })
    secondLabel = await send('/deal-labels', { name: 'Повторний', color: 'red' })
    const group = async (nameUk: string) =>
      (await send<FieldGroupSummary>('/field-groups', { entity: 'deal', nameUk })).id
    const open = await group('Анкета')
    secretGroup = await group('Службове')
    readGroup = await group('Лише перегляд')
    await field(open, 'lead_source', 'text')
    await field(open, 'curator', 'user')
    single = await field(open, 'format', 'single_option', {
      options: [{ nameUk: 'Групові' }, { nameUk: 'Індивідуальні' }],
    })
    multi = await field(open, 'days', 'multi_option', {
      options: [{ nameUk: 'Понеділок' }, { nameUk: 'Середа' }, { nameUk: 'Пʼятниця' }],
    })
    await field(secretGroup, 'margin', 'text')
    await field(readGroup, 'contract_no', 'text')
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('что копируется', () => {
    it('все поля, участники с ролями, метки и товары; копия открыта, исходная не изменилась', async () => {
      const [primary, second, third] = [await contact(), await contact(), await contact()]
      const organizationId = await organization()
      const [course, booking] = [await product(), await product()]
      const custom = {
        lead_source: 'Сайт',
        curator: manager.id,
        format: single.options[0]?.id,
        days: [multi.options[0]?.id, multi.options[2]?.id],
        margin: '15',
        contract_no: '42',
      }
      const created = await deal({
        title: 'Навчання групи',
        stageId: main.stages[1],
        contactId: primary,
        organizationId,
        ownerId: manager.id,
        amount: 777.5,
        currency: 'UAH',
        expectedCloseDate: '2027-02-01',
        labelIds: [label.id, secondLabel.id],
        custom,
        products: [
          {
            productId: course.id,
            quantity: 2.5,
            unitPrice: 90,
            discount: 10,
            discountType: 'amount',
            tax: 20,
            taxMethod: 'exclusive',
            comment: 'Перша група',
          },
          { productId: booking.id, quantity: 1, discount: 50 },
        ],
      })
      // Порядок участников — порядок добавления, не порядок id.
      for (const [contactId, role] of [
        [third, 'Бухгалтер'],
        [second, null],
      ]) {
        await send(`/deals/${created.id}/participants`, { contactId, role })
      }
      const source = await read(created.id)
      const before = await row(source.id)

      const copy = await duplicate(source.id)
      const {
        id,
        createdAt,
        updatedAt,
        stageChangedAt,
        createdBy,
        products,
        notCopied,
        ...copied
      } = copy
      const {
        id: sourceId,
        createdAt: _created,
        updatedAt: _updated,
        stageChangedAt: _moved,
        createdBy: _author,
        products: sourceProducts,
        ...expected
      } = source
      expect(copied).toEqual(expected)
      expect(copied).toMatchObject({
        title: 'Навчання групи',
        status: 'open',
        stageId: main.stages[1],
        primaryContactId: primary,
        organizationId,
        ownerId: manager.id,
        amount: 777.5,
        currency: 'UAH',
        expectedCloseDate: '2027-02-01',
        custom,
        participants: [
          { contactId: third, role: 'Бухгалтер' },
          { contactId: second, role: null },
        ],
      })
      expect(copied.labelIds).toHaveLength(2)
      const withoutIds = (rows: DealView['products']) =>
        rows.map(({ id: _id, createdAt: _at, ...line }) => line)
      expect(products).toHaveLength(2)
      expect(withoutIds(products)).toEqual(withoutIds(sourceProducts))
      expect(id).not.toBe(sourceId)
      expect(createdBy).toBe(admin.id)
      expect(notCopied).toEqual([])
      expect(await read(id)).toMatchObject({ ...copied, createdAt, updatedAt, stageChangedAt })

      expect(await read(source.id)).toEqual(source)
      expect(await row(source.id)).toEqual(before)
    })

    it('история начинается ссылкой на исходную, событие `deal.created` одно', async () => {
      const source = await deal({ contactId: await contact(), labelIds: [label.id] })
      const eventsBefore = await events(source.id)
      const copy = await duplicate(source.id)
      expect(await link(copy.id, 'copiedFromDealId')).toEqual([
        { before: null, after: source.id, actor_id: admin.id, actor_api_key_id: null },
      ])
      expect(await events(copy.id)).toEqual([
        { type: 'deal.created', actor_type: 'user', actor_id: admin.id },
      ])
      expect(await events(source.id)).toEqual(eventsBefore)
      expect(await link(source.id, 'copiedFromDealId')).toEqual([])
    })
  })

  describe('что не копируется', () => {
    it('заметки, файлы, задачи, заявки, просмотры вебинаров, связь с Pipedrive', async () => {
      const contactId = await contact()
      const source = await deal({ contactId })
      const own = { project_id: project, deal_id: source.id }
      await h.owner
        .insertInto('note')
        .values({ ...own, text: 'Вигадана нотатка', author_id: admin.id })
        .execute()
      await h.owner
        .insertInto('file')
        .values({
          ...own,
          id: randomUUID(),
          name: 'a.txt',
          content_type: 'text/plain',
          size: 1,
          storage_key: `${project}/${randomUUID()}`,
          author_id: admin.id,
        })
        .execute()
      const type = await h.owner
        .insertInto('task_type')
        .values({ project_id: project, name: 'Дзвінок для копії', icon: 'call' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('task')
        .values({
          ...own,
          type_id: type.id,
          subject: 'Подзвонити',
          owner_id: admin.id,
          busy: 'busy',
          created_by: admin.id,
        })
        .execute()
      const intake = await h.owner
        .insertInto('intake_source')
        .values({
          project_id: project,
          name: 'Форма',
          pipeline_id: main.id,
          key_hash: 'd'.repeat(64),
          key_prefix: 'd'.repeat(12),
          created_by: admin.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const registration = await h.owner
        .insertInto('registration')
        .values({
          ...own,
          intake_source_id: intake.id,
          event_id: 'event-1',
          contact_id: contactId,
          registered_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('webinar_view')
        .values({
          project_id: project,
          intake_source_id: intake.id,
          contact_id: contactId,
          registration_id: registration.id,
          webinar: 'Вигаданий вебінар',
        })
        .execute()
      await h.owner
        .insertInto('external_link')
        .values({
          project_id: project,
          entity_type: 'deal',
          entity_id: source.id,
          source: 'pipedrive',
          external_id: '900001',
        })
        .execute()
      await h.owner
        .insertInto('pipedrive_unmapped')
        .values({
          project_id: project,
          entity_type: 'deal',
          entity_id: '900001',
          data: JSON.stringify({ origin: 'Import' }),
        })
        .execute()

      const copy = await duplicate(source.id)
      // Это не «скопировано не всё»: заметки и прочее остаются у исходной по правилу.
      expect(copy.notCopied).toEqual([])
      const tables = ['note', 'file', 'task', 'registration'] as const
      const attached = async (id: string) =>
        Promise.all(
          tables.map(async (table) => {
            const rows = await h.owner
              .selectFrom(table)
              .select('id')
              .where('deal_id', '=', id)
              .execute()
            return rows.length
          }),
        )
      expect(await attached(copy.id)).toEqual([0, 0, 0, 0])
      expect(await attached(source.id)).toEqual([1, 1, 1, 1])
      const views = await h.owner
        .selectFrom('webinar_view')
        .select('registration_id')
        .where('project_id', '=', project)
        .execute()
      expect(views).toEqual([{ registration_id: registration.id }])
      const links = await h.owner
        .selectFrom('external_link')
        .select('entity_id')
        .where('project_id', '=', project)
        .where('entity_type', '=', 'deal')
        .execute()
      expect(links).toEqual([{ entity_id: source.id }])
      const unmapped = await h.owner
        .selectFrom('pipedrive_unmapped')
        .select('entity_id')
        .where('project_id', '=', project)
        .execute()
      expect(unmapped).toEqual([{ entity_id: '900001' }])
    })

    it('итог, его даты и причина, отметка архива: копия выигранной и проигранной — открытая', async () => {
      const won = await deal({ contactId: await contact() })
      const lost = await deal({ contactId: await contact() })
      const past = new Date('2026-01-15T10:00:00Z')
      await h.owner
        .updateTable('deal')
        .set({ status: 'won', won_at: past, archived_at: past, stage_changed_at: past })
        .where('id', '=', won.id)
        .execute()
      await h.owner
        .updateTable('deal')
        .set({
          status: 'lost',
          lost_at: past,
          lost_reason_text: 'Переїзд',
          lost_comment: 'Вигаданий коментар',
        })
        .where('id', '=', lost.id)
        .execute()
      for (const source of [won, lost]) {
        const before = await row(source.id)
        const copy = await duplicate(source.id)
        expect(copy).toMatchObject({
          status: 'open',
          wonAt: null,
          lostAt: null,
          lostReasonId: null,
          lostReasonText: null,
          lostComment: null,
          archivedAt: null,
        })
        expect(new Date(copy.stageChangedAt).getTime()).toBeGreaterThan(past.getTime())
        expect(new Date(copy.createdAt).getTime()).toBeGreaterThan(past.getTime())
        expect(await row(source.id)).toEqual(before)
      }
    })
  })

  describe('права того, кто копирует', () => {
    it('скрытая группа и группа «только чтение»: значений в копии нет, ответ их не называет', async () => {
      const limited = await member((p) => {
        p.fieldGroups = { [secretGroup]: 'hidden', [readGroup]: 'read' }
      })
      const source = await deal({
        custom: { lead_source: 'Сайт', margin: 'таємниця-15', contract_no: 'договір-42' },
      })
      const res = await act(limited, source.id, 'duplicate')
      const text = await res.text()
      expect(res.status, text).toBe(201)
      const copy = JSON.parse(text) as Copy
      expect(copy.notCopied).toEqual(['fields'])
      for (const hidden of ['margin', 'таємниця-15', 'договір-42']) {
        expect(text).not.toContain(hidden)
      }
      // И в базе: администратор видит всё — в копии только открытое поле.
      expect((await read(copy.id)).custom).toEqual({ lead_source: 'Сайт' })
      expect((await read(source.id)).custom).toEqual(source.custom)
    })

    it('чужой ответственный без права передавать сделки — им становится копирующий', async () => {
      const colleague = await member((p) => {
        p.standalone = []
      })
      for (const ownerId of [manager.id, null]) {
        const source = await deal({ ownerId })
        const copy = await duplicate(source.id, colleague)
        expect(copy).toMatchObject({ ownerId: colleague.id, notCopied: ['owner'] })
        expect((await read(source.id)).ownerId).toBe(ownerId)
      }
      // Свою сделку копирует на себя, говорить не о чем.
      const mine = await deal({ ownerId: colleague.id })
      expect(await duplicate(mine.id, colleague)).toMatchObject({
        ownerId: colleague.id,
        notCopied: [],
      })
    })

    it('отключённый ответственный не переносится', async () => {
      const gone = await member(() => {})
      const source = await deal({ ownerId: gone.id })
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('user_id', '=', gone.id)
        .execute()
      expect(await duplicate(source.id)).toMatchObject({ ownerId: admin.id, notCopied: ['owner'] })
    })

    it('охват «свои»: своя копируется, чужая — 404', async () => {
      const source = await deal({ ownerId: manager.id, contactId: await contact(manager.id) })
      expect(await duplicate(source.id, manager)).toMatchObject({
        ownerId: manager.id,
        notCopied: [],
      })
      const foreign = await deal()
      const before = await dealCount()
      for (const action of ['duplicate', 'upsell'] as const) {
        const hidden = await act(manager, foreign.id, action)
        expect(hidden.status).toBe(404)
        expect(await problemOf(hidden)).toEqual({ code: 'DEAL_NOT_FOUND' })
      }
      expect(await dealCount()).toBe(before)
    })

    it('сделку видно, а менять нельзя: копия и допродажа создаются, исходная прежняя', async () => {
      const reader = await member((p) => {
        p.scopes.deals = { read: 'all', write: 'own' }
      })
      const contactId = await contact()
      const products = [{ productId: (await product()).id, quantity: 1 }]
      const { id } = await deal({ contactId, products })
      await send(`/deals/${id}/participants`, { contactId: await contact() })
      const edit = await reader.api('PATCH', `/v1/deals/${id}`, { project, body: { title: 'Х' } })
      expect(edit.status).toBe(403)
      const before = await read(id)

      // Чужого ответственного поставить нельзя: новая сделка была бы вне его охвата изменения.
      const copy = await duplicate(id, reader)
      expect(copy).toMatchObject({
        primaryContactId: contactId,
        ownerId: reader.id,
        participants: before.participants,
        products: [{ quantity: 1 }],
        notCopied: ['owner'],
      })
      const made = await json<Copy>(await act(reader, id, 'upsell', { withProducts: true }), 201)
      expect(made).toMatchObject({ primaryContactId: contactId, ownerId: reader.id, notCopied: [] })
      expect(made.products).toHaveLength(1)
      expect(await read(id)).toEqual(before)
    })

    it.each([
      ['не видит', { read: 'own', write: 'own' }],
      ['видит, но не вправе ставить', { read: 'all', write: 'own' }],
    ] as const)(
      'контакт, которого копирующий %s, копия и допродажа ему не открывают',
      async (_label, scope) => {
        const narrow = await member((p) => {
          p.scopes.deals = { read: 'all', write: 'own' }
          p.scopes.contacts = scope
        })
        const [primary, person, own] = [await contact(), await contact(), await contact(narrow.id)]
        const source = await deal({ contactId: primary })
        for (const contactId of [person, own]) {
          await send(`/deals/${source.id}/participants`, { contactId })
        }
        const statuses = async () => {
          const found: number[] = []
          for (const id of [primary, person]) {
            const seen = await narrow.api('GET', `/v1/contacts/${id}`, { project })
            const body = { firstName: 'Інший' }
            const changed = await narrow.api('PATCH', `/v1/contacts/${id}`, { project, body })
            found.push(seen.status, changed.status)
          }
          return found
        }
        const before = await statuses()
        expect(before).toEqual(scope.read === 'all' ? [200, 403, 200, 403] : [404, 404, 404, 404])

        expect(await duplicate(source.id, narrow)).toMatchObject({
          primaryContactId: null,
          participants: [{ contactId: own, role: null }],
          notCopied: ['contact', 'participants', 'owner'],
        })
        const refused = await act(narrow, source.id, 'upsell')
        expect(refused.status).toBe(scope.read === 'all' ? 403 : 404)
        expect(await statuses()).toEqual(before)
      },
    )

    // Владелец видит свой контакт и без сделок (тикет crm-deals/30).
    it('контакт открыт копирующему только как владельцу: в копии и допродаже он есть', async () => {
      const holder = await member((p) => {
        p.scopes.deals = { read: 'all', write: 'own' }
        p.scopes.contacts = { read: 'own', write: 'own' }
      })
      const [primary, person] = [
        await contact(admin.id, holder.id),
        await contact(admin.id, holder.id),
      ]
      const source = await deal({ contactId: primary })
      await send(`/deals/${source.id}/participants`, { contactId: person })
      expect(await duplicate(source.id, holder)).toMatchObject({
        primaryContactId: primary,
        participants: [{ contactId: person, role: null }],
        notCopied: ['owner'],
      })
      const made = await json<Copy>(await act(holder, source.id, 'upsell'), 201)
      expect(made.primaryContactId).toBe(primary)

      // Та же роль, но не владелец: контактов в копии нет.
      const next = await member((p) => {
        p.scopes.deals = { read: 'all', write: 'own' }
        p.scopes.contacts = { read: 'own', write: 'own' }
      })
      expect(await duplicate(source.id, next)).toMatchObject({
        primaryContactId: null,
        participants: [],
        notCopied: ['contact', 'participants', 'owner'],
      })
    })

    it('чужой проект, корзина и несуществующая — 404; лишнее поле в теле — 400', async () => {
      const elsewhere = await createPipeline({ inProject: other })
      const alien = await send<DealView>(
        '/deals',
        { title: 'Чужа', pipelineId: elsewhere.id },
        other,
      )
      const trashed = await deal()
      expect((await admin.api('DELETE', `/v1/deals/${trashed.id}`, { project })).status).toBe(204)
      const before = await dealCount()
      for (const id of [alien.id, trashed.id, randomUUID(), 'не-id']) {
        const res = await act(admin, id, 'duplicate')
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'DEAL_NOT_FOUND' })
      }
      const source = await deal()
      const extra = await act(admin, source.id, 'duplicate', { title: 'Інша' })
      expect(extra.status).toBe(400)
      expect((await problemOf(extra)).code).toMatch(/^INVALID_/)
      expect(await dealCount()).toBe(before + 1)
    })

    it('роль без права «создавать» — 403; без «изменять» — копия без участников и товаров', async () => {
      const noCreate = await member((p) => {
        p.actions.deals = ['view', 'edit']
      })
      const createOnly = await member((p) => {
        p.actions.deals = ['view', 'create']
      })
      const source = await deal({ products: [{ productId: (await product()).id, quantity: 1 }] })
      await send(`/deals/${source.id}/participants`, { contactId: await contact() })
      const before = await dealCount()
      for (const action of ['duplicate', 'upsell'] as const) {
        const res = await act(noCreate, source.id, action)
        expect(res.status).toBe(403)
        expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
      }
      expect(await dealCount()).toBe(before)
      expect(await duplicate(source.id, createOnly)).toMatchObject({
        participants: [],
        products: [],
        notCopied: ['participants', 'products'],
      })
    })

    describe('ключ API', () => {
      const keyWith = async (change: (p: RolePermissions) => void = () => {}): Promise<KeyClient> =>
        createApiKey(h, admin, project, await createRole(h, project, permissions(change)))

      it('полная роль — с ответственным; без «передачи сделок» — в общую очередь', async () => {
        const source = await deal({ ownerId: manager.id, contactId: await contact() })
        const url = `/v1/deals/${source.id}/duplicate`
        const full = await keyWith()
        const copy = await json<Copy>(await full.api('POST', url, { body: {} }), 201)
        expect(copy).toMatchObject({ ownerId: manager.id, createdBy: null, notCopied: [] })
        expect(await link(copy.id, 'copiedFromDealId')).toEqual([
          { before: null, after: source.id, actor_id: null, actor_api_key_id: full.id },
        ])
        expect(await events(copy.id)).toEqual([
          { type: 'deal.created', actor_type: 'api_key', actor_id: full.id },
        ])
        const plain = await keyWith((p) => {
          p.standalone = []
        })
        expect(await json<Copy>(await plain.api('POST', url), 201)).toMatchObject({
          ownerId: null,
          notCopied: ['owner'],
        })
      })

      it('скрытая группа, охват и право «создавать» — как у роли ключа', async () => {
        const source = await deal({ custom: { margin: 'таємниця-15' }, ownerId: null })
        const url = `/v1/deals/${source.id}/duplicate`
        const blind = await keyWith((p) => {
          p.fieldGroups = { [secretGroup]: 'hidden' }
        })
        const res = await blind.api('POST', url)
        const text = await res.text()
        expect(res.status, text).toBe(201)
        expect(text).not.toContain('таємниця-15')
        expect((JSON.parse(text) as Copy).notCopied).toEqual(['fields'])
        const noCreate = await keyWith((p) => {
          p.actions.deals = ['view', 'edit']
        })
        expect((await noCreate.api('POST', url)).status).toBe(403)
        const own = await keyWith((p) => {
          p.scopes.deals = { read: 'own', write: 'own' }
        })
        const foreign = await deal({ ownerId: manager.id })
        expect((await own.api('POST', `/v1/deals/${foreign.id}/duplicate`)).status).toBe(404)
      })
    })
  })

  describe('архивное и удалённое', () => {
    const update = (table: 'pipeline' | 'field_option', id: string) =>
      h.owner.updateTable(table).set({ archived_at: new Date() }).where('id', '=', id).execute()

    it('удалённый этап — первый этап той же воронки', async () => {
      const pipeline = await createPipeline()
      const source = await deal({ pipelineId: pipeline.id, stageId: pipeline.stages[2] })
      // Этап удаляют, когда открытых сделок на нём нет: такая сделка закрыта.
      await h.owner
        .updateTable('deal')
        .set({ status: 'won', won_at: new Date() })
        .where('id', '=', source.id)
        .execute()
      await h.owner
        .updateTable('stage')
        .set({ deleted_at: new Date() })
        .where('id', '=', pipeline.stages[2] ?? '')
        .execute()
      expect(await duplicate(source.id)).toMatchObject({
        pipelineId: pipeline.id,
        stageId: pipeline.stages[0],
        status: 'open',
        notCopied: ['stage'],
      })
    })

    it('архивная воронка — первая действующая обычная воронка проекта', async () => {
      const pipeline = await createPipeline()
      const source = await deal({ pipelineId: pipeline.id, stageId: pipeline.stages[1] })
      await update('pipeline', pipeline.id)
      expect(await duplicate(source.id)).toMatchObject({
        pipelineId: main.id,
        stageId: main.stages[0],
        notCopied: ['pipeline'],
      })
    })

    it('архивный товар и вариант поля, отключённый участник в поле: остальное скопировано', async () => {
      const [live, old] = [await product(), await product()]
      const gone = await member(() => {})
      const created = await field(
        (await send<FieldGroupSummary>('/field-groups', { entity: 'deal', nameUk: 'Архівне' })).id,
        'level',
        'single_option',
        { options: [{ nameUk: 'Початковий' }] },
      )
      const days = await field(created.groupId, 'visit_days', 'multi_option', {
        options: [{ nameUk: 'Субота' }, { nameUk: 'Неділя' }],
      })
      const [saturday, sunday] = days.options.map((option) => option.id)
      const source = await deal({
        custom: {
          lead_source: 'Сайт',
          level: created.options[0]?.id,
          visit_days: [saturday, sunday],
          curator: gone.id,
        },
        products: [
          { productId: old.id, quantity: 1 },
          { productId: live.id, quantity: 2 },
        ],
      })
      await archiveProduct(old.id)
      await update('field_option', created.options[0]?.id ?? '')
      await update('field_option', saturday ?? '')
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('user_id', '=', gone.id)
        .execute()
      const copy = await duplicate(source.id)
      expect(copy).toMatchObject({
        custom: { lead_source: 'Сайт', visit_days: [sunday] },
        products: [{ productId: live.id, quantity: 2 }],
        notCopied: ['products', 'fieldValues'],
      })
      expect(Object.keys(copy.custom).sort()).toEqual(['lead_source', 'visit_days'])
      expect(copy.products).toHaveLength(1)
    })

    it('старые значения полей, которые сейчас не ввести, копируются как записаны', async () => {
      const group = await send<FieldGroupSummary>('/field-groups', {
        entity: 'deal',
        nameUk: 'Дати',
      })
      await field(group.id, 'start_day', 'date')
      await field(group.id, 'period', 'date_range')
      const source = await deal()
      const stranger = await h.signIn()
      const old = {
        lead_source: 'я'.repeat(600),
        start_day: '0026-05-01',
        period: { from: '0026-05-01', to: '0026-05-09' },
        // Порядок вариантов — как записан, не как в справочнике.
        days: [multi.options[2]?.id, multi.options[0]?.id],
      }
      await h.owner
        .updateTable('deal')
        .set({
          expected_close_date: '0026-06-01',
          custom: JSON.stringify({ ...old, curator: stranger.id }),
        })
        .where('id', '=', source.id)
        .execute()
      const entered = await admin.api('POST', '/v1/deals', {
        project,
        body: { title: 'Нова', pipelineId: main.id, custom: { start_day: old.start_day } },
      })
      expect(entered.status).toBe(422)

      const copy = await duplicate(source.id)
      // Чужой участник в поле — единственное, чего в копии нет.
      expect(copy.notCopied).toEqual(['fieldValues'])
      expect(copy.expectedCloseDate).toBe('0026-06-01')
      expect(copy.custom).toEqual(old)
      expect((await row(copy.id)).custom).toEqual(old)
    })

    it('архивное поле в копию не попадает', async () => {
      const group = await send<FieldGroupSummary>('/field-groups', {
        entity: 'deal',
        nameUk: 'Старе',
      })
      const old = await field(group.id, 'old_code', 'text')
      const source = await deal({ custom: { old_code: 'x' } })
      await h.owner
        .updateTable('field_definition')
        .set({ archived_at: new Date() })
        .where('id', '=', old.id)
        .execute()
      const copy = await duplicate(source.id)
      expect(copy.notCopied).toEqual(['fields'])
      expect((await row(copy.id)).custom).toEqual({})
    })

    it('контакт, организация и участник в корзине: копия без них, и это названо', async () => {
      const [primary, person, organizationId] = [
        await contact(),
        await contact(),
        await organization(),
      ]
      const source = await deal({ contactId: primary, organizationId })
      await send(`/deals/${source.id}/participants`, { contactId: person })
      // Контакт — тем же действием, что в интерфейсе: сделка остаётся без него.
      const removed = await admin.api('DELETE', `/v1/contacts/${primary}?deals=keep`, { project })
      expect(removed.status).toBe(204)
      await h.owner
        .updateTable('contact')
        .set({ deleted_at: new Date() })
        .where('id', '=', person)
        .execute()
      await h.owner
        .updateTable('organization')
        .set({ deleted_at: new Date() })
        .where('id', '=', organizationId)
        .execute()
      expect(await duplicate(source.id)).toMatchObject({
        primaryContactId: null,
        organizationId: null,
        participants: [],
        notCopied: ['contact', 'organization', 'participants'],
      })
    })

    it('удалённая метка: копия создаётся с остальными', async () => {
      const temporary = await send<DealLabelSummary>('/deal-labels', {
        name: 'Тимчасова',
        color: 'red',
      })
      const source = await deal({ labelIds: [label.id, temporary.id] })
      const res = await admin.api('DELETE', `/v1/deal-labels/${temporary.id}`, { project })
      expect(res.status).toBeLessThan(300)
      expect(await duplicate(source.id)).toMatchObject({ labelIds: [label.id], notCopied: [] })
    })

    it('скидка, которая больше не помещается в строку, копируется как есть', async () => {
      const course = await product()
      const source = await deal({
        products: [{ productId: course.id, quantity: 1, discount: 80, discountType: 'amount' }],
      })
      await h.owner
        .updateTable('deal_product')
        .set({ unit_price: '50' })
        .where('deal_id', '=', source.id)
        .execute()
      const copy = await duplicate(source.id)
      expect(copy.products).toMatchObject([{ unitPrice: 50, discount: 80, discountType: 'amount' }])
      expect(copy.productsTotal).toBe((await read(source.id)).productsTotal)
    })
  })

  it('обязательное поле не заполнено: новую сделку не создать, а копия создаётся', async () => {
    const pipeline = await createPipeline()
    const source = await deal({ pipelineId: pipeline.id, contactId: await contact() })
    const group = await send<FieldGroupSummary>('/field-groups', {
      entity: 'deal',
      nameUk: 'Обовʼязкове',
    })
    await field(group.id, 'must_have', 'text', {
      pipelines: [pipeline.id],
      required: { mode: 'always' },
    })
    const plain = await admin.api('POST', '/v1/deals', {
      project,
      body: { title: 'Нова', pipelineId: pipeline.id, contactId: await contact() },
    })
    expect(plain.status).toBe(422)
    expect(await duplicate(source.id)).toMatchObject({ pipelineId: pipeline.id, notCopied: [] })
  })

  describe('повтор запроса', () => {
    it.each(['duplicate', 'upsell'] as const)(
      '%s с тем же Idempotency-Key, подряд и одновременно, — одна сделка',
      async (action) => {
        const source = await deal({
          contactId: await contact(),
          products: [{ productId: (await product()).id, quantity: 1 }],
        })
        const body = action === 'upsell' ? { withProducts: true } : {}
        const before = await dealCount()
        const headers = { 'Idempotency-Key': randomUUID() }
        const first = await json<Copy>(await act(admin, source.id, action, body, headers), 201)
        const again = await act(admin, source.id, action, body, headers)
        expect(again.headers.get('Idempotent-Replayed')).toBe('true')
        expect(await json<Copy>(again, 201)).toEqual(first)
        expect(await events(first.id)).toHaveLength(1)
        expect(await dealCount()).toBe(before + 1)

        const pairHeaders = { 'Idempotency-Key': randomUUID() }
        const pair = await Promise.all([
          act(admin, source.id, action, body, pairHeaders),
          act(admin, source.id, action, body, pairHeaders),
        ])
        const [x, y] = await Promise.all(pair.map((res) => json<Copy>(res, 201)))
        expect(x?.id).toBe(y?.id)
        expect(await dealCount()).toBe(before + 2)
      },
    )
  })

  describe('допродажа из любой сделки', () => {
    const setStatus = (id: string, status: 'won' | 'lost') =>
      h.owner
        .updateTable('deal')
        .set(status === 'won' ? { status, won_at: new Date() } : { status, lost_at: new Date() })
        .where('id', '=', id)
        .execute()

    it.each(['open', 'won', 'lost'] as const)(
      'из сделки «%s»: без товаров по умолчанию, с товарами — по запросу',
      async (status) => {
        const contactId = await contact()
        const organizationId = await organization()
        const course = await product()
        const { id } = await deal({
          contactId,
          organizationId,
          amount: 900,
          currency: 'UAH',
          products: [
            {
              productId: course.id,
              quantity: 2,
              unitPrice: 300,
              discount: 10,
              tax: 20,
              taxMethod: 'inclusive',
              comment: 'Друга група',
            },
          ],
        })
        if (status !== 'open') await setStatus(id, status)
        const source = await read(id)

        for (const body of [{}, { withProducts: false }]) {
          const plain = await json<Copy>(await act(admin, id, 'upsell', body), 201)
          expect(plain).toMatchObject({
            status: 'open',
            pipelineId: upsell.id,
            stageId: upsell.stages[0],
            primaryContactId: contactId,
            organizationId,
            ownerId: admin.id,
            amount: 0,
            currency: 'EUR',
            products: [],
            notCopied: [],
          })
        }

        const full = await json<Copy>(
          await act(admin, id, 'upsell', { withProducts: true, pipelineId: main.id }),
          201,
        )
        expect(full).toMatchObject({
          status: 'open',
          pipelineId: main.id,
          stageId: main.stages[0],
          // Сумма — отдельное действие «Підставити» (ADR 0003), валюта — цен строк.
          amount: 0,
          currency: 'UAH',
          productsTotal: source.productsTotal,
          products: [
            {
              productId: course.id,
              quantity: 2,
              unitPrice: 300,
              discount: 10,
              tax: 20,
              taxMethod: 'inclusive',
              comment: 'Друга група',
            },
          ],
          notCopied: [],
        })
        expect(await link(full.id, 'upsellOfDealId')).toEqual([
          { before: null, after: id, actor_id: admin.id, actor_api_key_id: null },
        ])
        expect(await events(full.id)).toEqual([
          { type: 'deal.created', actor_type: 'user', actor_id: admin.id },
        ])
        expect(await read(id)).toEqual(source)
      },
    )

    it('архивный товар не переносится и назван; `withProducts` — только да или нет', async () => {
      const [live, old] = [await product(), await product()]
      const source = await deal({
        products: [
          { productId: live.id, quantity: 1 },
          { productId: old.id, quantity: 1 },
        ],
      })
      await archiveProduct(old.id)
      const made = await json<Copy>(
        await act(admin, source.id, 'upsell', { withProducts: true }),
        201,
      )
      expect(made.products.map((line) => line.productId)).toEqual([live.id])
      expect(made.notCopied).toEqual(['products'])
      const bad = await act(admin, source.id, 'upsell', { withProducts: 'так' })
      expect(bad.status).toBe(400)
      expect(await problemOf(bad)).toEqual(pathError('INVALID_DEAL', 'withProducts'))
    })

    it.each(['open', 'won', 'lost'] as const)(
      'организация сделки «%s» в корзине: допродажа без неё, и это названо',
      async (status) => {
        const [contactId, organizationId] = [await contact(), await organization()]
        const [live, old] = [await product(), await product()]
        const source = await deal({
          contactId,
          organizationId,
          products: [
            { productId: live.id, quantity: 1 },
            { productId: old.id, quantity: 1 },
          ],
        })
        // Без контакта название допродажи берётся у организации, а её нет — у самой сделки.
        const alone = await deal({ title: 'Навчання команди', organizationId })
        if (status !== 'open') {
          await setStatus(source.id, status)
          await setStatus(alone.id, status)
        }
        await archiveProduct(old.id)
        await h.owner
          .updateTable('organization')
          .set({ deleted_at: new Date() })
          .where('id', '=', organizationId)
          .execute()

        expect(await json<Copy>(await act(admin, source.id, 'upsell'), 201)).toMatchObject({
          primaryContactId: contactId,
          organizationId: null,
          notCopied: ['organization'],
        })
        const full = await act(admin, source.id, 'upsell', { withProducts: true })
        expect(await json<Copy>(full, 201)).toMatchObject({
          organizationId: null,
          products: [{ productId: live.id }],
          notCopied: ['organization', 'products'],
        })
        expect(await json<Copy>(await act(admin, alone.id, 'upsell'), 201)).toMatchObject({
          title: 'Навчання команди — допродаж',
          organizationId: null,
          notCopied: ['organization'],
        })
        expect((await row(source.id)).organization_id).toBe(organizationId)
      },
    )

    it('без права «изменять» с товарами — 403, без них — создаётся', async () => {
      const createOnly = await member((p) => {
        p.actions.deals = ['view', 'create']
      })
      const source = await deal({ products: [{ productId: (await product()).id, quantity: 1 }] })
      const before = await dealCount()
      const refused = await act(createOnly, source.id, 'upsell', { withProducts: true })
      expect(refused.status).toBe(403)
      expect(await problemOf(refused)).toEqual({ code: 'PERMISSION_DENIED' })
      expect(await dealCount()).toBe(before)
      const plain = await json<Copy>(await act(createOnly, source.id, 'upsell'), 201)
      expect(plain).toMatchObject({ ownerId: createOnly.id, products: [], notCopied: [] })
    })
  })
})
