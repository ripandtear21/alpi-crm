import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { withProject } from '@alpi/db'
import {
  type EventType,
  eventBodyProblem,
  type FieldGroupSummary,
  fullPermissions,
  type IntakeSourceWithKey,
  type ProductSummary,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkJobSummary } from '../bulk/routes.ts'
import { type ChangeAuthor, type FieldChange, recordChanges } from '../change-log/record.ts'
import { LOGGED_FIELDS as CONTACT_FIELDS } from '../contacts/contacts.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { DEAL_CHANGE_REGISTRY } from '../deals/bulk-change.ts'
import type { CopiedDeal } from '../deals/deals.ts'
import { LOGGED_FIELDS as DEAL_FIELDS, type DealView } from '../deals/store.ts'
import type { FileView } from '../files/files.ts'
import type { UndoStarted } from '../history/undo/engine.ts'
import { MEMBER_TRANSFER_ACTION, transferMemberRecords } from '../members/transfer-records.ts'
import type { NoteView } from '../notes/notes.ts'
import { LOGGED_FIELDS as ORGANIZATION_FIELDS } from '../organizations/organizations.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { purgeProjectTrash, TRASH_RETENTION_DAYS } from '../trash/purge.ts'
import { ORGANIZATION_PURGER } from '../trash/purgers.ts'
import { fanoutEvent } from './fanout.ts'
import type { RecordEntity } from './pending.ts'
import { changedFields, netChanges } from './record-events.ts'

// События об изменении записей (тикет crm-integrations-api/32): одна правка — одно событие со
// списком полей без значений, каким бы путём правка ни пришла: карточка, ключ API, приём
// регистраций, массовое действие, передача записей, слияние, отмена. На настоящем PostgreSQL, API
// ходит ролью приложения. Массовые изменения сделок каждым действием — deals/bulk-change.test.ts;
// загрузка Pipedrive без событий — тесты pipedrive-sync. Все данные выдуманные.

const NEW_TYPES: EventType[] = [
  'deal.updated',
  'deal.trashed',
  'deal.restored',
  'contact.updated',
  'contact.trashed',
  'contact.restored',
  'organization.created',
  'organization.updated',
  'organization.trashed',
  'organization.restored',
  'note.created',
  'note.updated',
  'note.trashed',
  'note.restored',
  'file.created',
  'file.trashed',
  'file.restored',
]

/**
 * Поля истории, которых в `changed_fields` нет: у них своё событие (events/deal-events.ts, корзина,
 * слияние).
 */
const OWN_EVENT_FIELDS: Record<RecordEntity, readonly string[]> = {
  deal: ['pipelineId', 'stageId', 'status', 'ownerId', 'archivedAt', 'deletedAt'],
  contact: ['deletedAt'],
  organization: ['deletedAt'],
  note: ['deletedAt'],
}

/** Значения записей: ни одно не должно попасть в тело события. */
const FAKE = {
  title: 'Угода-таємниця',
  amount: 77123.45,
  firstName: 'Тихослава',
  lastName: 'Непомітна',
  phone: '+380671230032',
  email: 'tykhoslava@example.com',
  birthday: '1991-02-03',
  organization: 'Організація-невидимка',
  website: 'https://nevydymka.example.com',
  note: 'Текст, якого ніхто не чекав',
  file: 'dohovir-taiemnyi.txt',
  link: 'https://files.example.com/taiemnytsia',
  label: 'Мітка-привид',
  product: 'Курс-загадка',
  custom: 'Маржа тридцять два',
  role: 'Бухгалтерка-примара',
}

/** Событие в проверке: тип, id записи и changed_fields (нет факта — нет и третьего). */
type Sent = [type: string, id: string, fields?: string[]]

describe('изменившиеся поля', () => {
  const change = (field: string, before: unknown, after: unknown): FieldChange => ({
    field,
    before,
    after,
  })
  const net = (...changes: FieldChange[]) => netChanges([{ changes }])

  // Новое поле истории без места в каталоге событие молча пропустило бы — ловит этот тест.
  it.each([
    ['deal', [...DEAL_FIELDS, 'products', 'labels']],
    ['contact', CONTACT_FIELDS],
    ['organization', ORGANIZATION_FIELDS],
    ['note', ['text']],
  ] as const)('поле истории (%s) — в каталоге или у своего события', (entity, fields) => {
    const lost = fields.filter((field) => {
      if (OWN_EVENT_FIELDS[entity].includes(field)) return false
      return changedFields(entity, net(change(field, 'було', 'стало'))).names.length === 0
    })
    expect(lost).toEqual([])
  })

  it('несколько правок поля — одна, поле с прежним значением не изменилось', () => {
    const edits = [
      { changes: [change('title', 'А', 'Б'), change('amount', 1, 2)] },
      { changes: [change('title', 'Б', 'А'), change('amount', 2, 3)] },
    ]
    expect([...netChanges(edits)]).toEqual([['amount', { before: 1, after: 3 }]])
  })

  it('итог сделки забирает дату, причину и комментарий; без него они — поля сделки', () => {
    const lost = [change('lostAt', null, '2026-12-01'), change('lostComment', null, 'Навесні')]
    expect(changedFields('deal', net(change('status', 'open', 'lost'), ...lost)).names).toEqual([])
    expect(changedFields('deal', net(...lost)).names).toEqual(['lostAt', 'lostComment'])
  })

  it('отметка «возможный дубль»: появилась — своё событие, снята — поле контакта', () => {
    const names = (before: boolean, after: boolean) =>
      changedFields('contact', net(change('possibleDuplicate', before, after))).names
    expect(names(false, true)).toEqual([])
    expect(names(true, false)).toEqual(['possibleDuplicate'])
  })
})

describe('события об изменении записей', () => {
  let h: ApiHarness
  let ops: ReturnType<typeof bulkOperations>
  /** Приложение с хранилищем файлов. */
  let files: Target
  let root: string
  let admin: SignedInUser
  let manager: SignedInUser
  let key: KeyClient
  let project: string
  let other: string
  let role: string
  let pipeline: { id: string; stages: string[] }
  let label: string
  let product: string
  /** Поле сделки в группе, скрытой от роли менеджера. */
  let hidden: { id: string; code: string }
  let counter = 0
  const seen = new Set<string>()
  /** Типы и тела всех событий прогона — для последней проверки. */
  const all: { type: string; body: unknown }[] = []

  async function send<T = unknown>(
    who: KeyClient | SignedInUser,
    method: Method,
    url: string,
    body?: unknown,
    app: Target = h.app,
  ): Promise<T> {
    const res = await who.call(app, method, `/v1${url}`, {
      project,
      ...(body === undefined ? {} : { body }),
    })
    const text = await res.text()
    expect(res.status, `${method} ${url}: ${text}`).toBeLessThan(300)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_record_events')
    // Порядок записи: время у событий одной транзакции одно, id случайный.
    await sql`
      alter table webhook_event add column written bigint generated always as identity
    `.execute(h.owner)
    admin = await h.signIn('owner')
    manager = await h.signIn()
    project = (await h.createProject(admin, 'Зміни А')).id
    other = (await h.createProject(admin, 'Зміни Б')).id
    ops = bulkOperations(
      h,
      [
        ...DEAL_BULK_REGISTRY,
        ...DEAL_CHANGE_REGISTRY,
        [MEMBER_TRANSFER_ACTION, transferMemberRecords],
      ],
      project,
    )
    root = await mkdtemp(path.join(tmpdir(), 'alpi-record-events-'))
    files = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(root) })
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'main', name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages = await h.owner
      .insertInto('stage')
      .values(
        [1, 2].map((position) => ({
          project_id: project,
          pipeline_id: id,
          name: `Етап ${position}`,
          position,
        })),
      )
      .returning(['id', 'position'])
      .execute()
    stages.sort((a, b) => a.position - b.position)
    pipeline = { id, stages: stages.map((stage) => stage.id) }

    label = (
      await send<{ id: string }>(admin, 'POST', '/deal-labels', {
        name: FAKE.label,
        color: 'green',
      })
    ).id
    product = (
      await send<ProductSummary>(admin, 'POST', '/products', {
        name: FAKE.product,
        prices: { EUR: 100, UAH: 4200 },
      })
    ).id
    const group = await send<FieldGroupSummary>(admin, 'POST', '/field-groups', {
      entity: 'deal',
      nameUk: 'Службове',
    })
    const field = await send<{ id: string }>(admin, 'POST', '/fields', {
      groupId: group.id,
      nameUk: 'Маржа',
      code: 'margin',
      type: 'text',
    })
    hidden = { id: field.id, code: 'margin' }

    const limited = fullPermissions()
    limited.fieldGroups[group.id] = 'hidden'
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: manager.id,
        role_id: await createRole(h, project, limited),
      })
      .execute()
    role = await createRole(h, project, fullPermissions())
    key = await createApiKey(h, admin, project, role)
  })

  afterAll(async () => {
    await h?.stop()
    if (root) await rm(root, { recursive: true, force: true })
  })

  // --- Записи — прямо в базу: истории и событий от них нет ---

  async function contact(values: object = {}): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: FAKE.firstName,
        last_name: FAKE.lastName,
        owner_id: admin.id,
        ...values,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function organization(): Promise<string> {
    const { id } = await h.owner
      .insertInto('organization')
      .values({ project_id: project, name: `${FAKE.organization} ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function deal(values: object = {}): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: FAKE.title,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stages[0] as string,
        primary_contact_id: await contact(),
        owner_id: admin.id,
        ...values,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  // --- События ---

  /** События с прошлого вызова, всех проектов, в порядке записи. */
  async function fresh() {
    const rows = await h.owner
      .selectFrom('webhook_event')
      .selectAll()
      .orderBy(sql`written`)
      .execute()
    const added = rows.filter((row) => !seen.has(row.id))
    for (const row of added) {
      seen.add(row.id)
      all.push({ type: row.type, body: row.body })
      expect(eventBodyProblem(row.body)).toBeNull()
    }
    return added
  }

  const factsOf = (row: { body: unknown }) => (row.body as { data: Record<string, unknown> }).data

  const sorted = (events: Sent[]) =>
    events.map((event) => JSON.stringify(event)).sort((a, b) => a.localeCompare(b))

  /**
   * Действие `run` даёт ровно события `expected` в любом порядке — все от автора `by`.
   * `operation.undone` в конце отмены — своё событие (history/undo): здесь не считается.
   */
  async function check(
    by: { type: 'user' | 'api_key' | 'intake_source'; id: string },
    run: () => Promise<unknown>,
    expected: Sent[],
  ) {
    await fresh()
    await run()
    const events = (await fresh()).filter((row) => row.type !== 'operation.undone')
    const sent = events.map((row): Sent => {
      const { changed_fields } = factsOf(row)
      const id = row.entity_id as string
      return changed_fields === undefined
        ? [row.type, id]
        : [row.type, id, changed_fields as string[]]
    })
    expect(sorted(sent)).toEqual(sorted(expected))
    for (const row of events) expect([row.actor_type, row.actor_id]).toEqual([by.type, by.id])
    return events
  }

  const user = (who: SignedInUser) => ({ type: 'user' as const, id: who.id })
  const apiKey = (who: KeyClient) => ({ type: 'api_key' as const, id: who.id })

  describe('сделка', () => {
    it('несколько полей одной правкой — одно событие, поля по порядку каталога; без изменений — нет', async () => {
      const id = await deal()
      const body = {
        expectedCloseDate: '2027-03-01',
        amount: FAKE.amount,
        title: `${FAKE.title} 2`,
      }
      const edited: Sent[] = [['deal.updated', id, ['title', 'amount', 'expectedCloseDate']]]
      await check(user(admin), () => send(admin, 'PUT', `/deals/${id}`, body), edited)
      await check(user(admin), () => send(admin, 'PUT', `/deals/${id}`, body), [])
    })

    it('по ключу API — автор ключ', async () => {
      const id = await deal()
      await check(
        apiKey(key),
        () => send(key, 'PATCH', `/deals/${id}`, { title: `${FAKE.title} 3` }),
        [['deal.updated', id, ['title']]],
      )
    })

    it('основной контакт, участник, метка и товар', async () => {
      const id = await deal()
      const [primary, participant] = [await contact(), await contact()]
      const people = `/deals/${id}/participants`
      await check(
        user(admin),
        () => send(admin, 'PATCH', `/deals/${id}`, { primaryContactId: primary }),
        [['deal.updated', id, ['primaryContactId']]],
      )
      const participants: Sent[] = [['deal.updated', id, ['participants']]]
      await check(
        user(admin),
        () => send(admin, 'POST', people, { contactId: participant, role: FAKE.role }),
        participants,
      )
      await check(apiKey(key), () => send(key, 'DELETE', `${people}/${participant}`), participants)
      const labels: Sent[] = [['deal.updated', id, ['labelIds']]]
      await check(user(admin), () => send(admin, 'PUT', `/deals/${id}/labels/${label}`), labels)
      await check(user(admin), () => send(admin, 'PUT', `/deals/${id}/labels/${label}`), [])
      await check(apiKey(key), () => send(key, 'DELETE', `/deals/${id}/labels/${label}`), labels)
      const line = { productId: product, quantity: 1 }
      await check(apiKey(key), () => send(key, 'POST', `/deals/${id}/products`, line), [
        ['deal.updated', id, ['products']],
      ])
    })

    it('своё поле — его id, и когда группа скрыта от роли', async () => {
      const id = await deal({ owner_id: manager.id })
      const view = await send<DealView>(manager, 'GET', `/deals/${id}`)
      expect(view.custom).not.toHaveProperty(hidden.code)
      await check(
        user(admin),
        () => send(admin, 'PATCH', `/deals/${id}`, { custom: { [hidden.code]: FAKE.custom } }),
        [['deal.updated', id, [hidden.id]]],
      )
    })

    it('этап, итог, ответственный и архив — только свои события; рядом — остальные поля', async () => {
      const id = await deal()
      const url = `/deals/${id}`
      await check(
        user(admin),
        () =>
          send(admin, 'POST', `${url}/stage`, {
            stageId: pipeline.stages[1],
            custom: { [hidden.code]: FAKE.custom },
          }),
        [
          ['deal.stage_changed', id],
          ['deal.updated', id, [hidden.id]],
        ],
      )
      await check(user(admin), () => send(admin, 'POST', `${url}/win`, {}), [['deal.won', id]])
      await check(user(admin), () => send(admin, 'POST', `${url}/reopen`), [['deal.reopened', id]])
      await check(user(admin), () => send(admin, 'POST', `${url}/owner`, { ownerId: manager.id }), [
        ['deal.owner_changed', id],
      ])
      await check(user(admin), () => send(admin, 'POST', `${url}/archive`), [['deal.archived', id]])
      await check(user(admin), () => send(admin, 'POST', `${url}/unarchive`), [
        ['deal.unarchived', id],
      ])
    })

    // Участники, метки и строка истории о прежней сделке пишутся уже после создания новой.
    it.each([
      ['копия', 'duplicate', {}],
      ['допродажа с товарами', 'upsell', { withProducts: true }],
    ])('%s — один deal.created, у исходной событий нет', async (_, action, body) => {
      const url = `/deals/${await deal({ amount: FAKE.amount })}`
      await send(admin, 'PATCH', url, { custom: { [hidden.code]: FAKE.custom } })
      await send(admin, 'POST', `${url}/participants`, {
        contactId: await contact(),
        role: FAKE.role,
      })
      await send(admin, 'PUT', `${url}/labels/${label}`)
      await send(admin, 'POST', `${url}/products`, { productId: product, quantity: 1 })
      const input = action === 'upsell' ? { ...body, pipelineId: pipeline.id } : body
      const copy = async (who: SignedInUser | KeyClient, by: Parameters<typeof check>[0]) => {
        // id новой сделки известен только из ответа.
        const expected: Sent[] = []
        const run = async () => {
          const made = await send<CopiedDeal>(who, 'POST', `${url}/${action}`, input)
          expect(made.notCopied).toEqual([])
          expect(made.products).toHaveLength(1)
          expected.push(['deal.created', made.id])
        }
        await check(by, run, expected)
      }
      await copy(admin, user(admin))
      await copy(key, apiKey(key))
    })

    it('корзина и возврат: человеком и ключом', async () => {
      const id = await deal()
      await check(user(admin), () => send(admin, 'DELETE', `/deals/${id}`), [['deal.trashed', id]])
      await check(apiKey(key), () => send(key, 'POST', `/deals/${id}/restore`), [
        ['deal.restored', id],
      ])
    })
  })

  describe('контакт', () => {
    it('правка: имя, номер, email и дата рождения — одно событие', async () => {
      const id = await contact()
      await check(
        user(admin),
        () =>
          send(admin, 'PUT', `/contacts/${id}`, {
            firstName: `${FAKE.firstName} Друга`,
            birthday: FAKE.birthday,
            phones: [FAKE.phone],
            emails: [FAKE.email],
          }),
        [['contact.updated', id, ['firstName', 'birthday', 'phones', 'emails']]],
      )
      const body = { jobTitle: 'Лікарка' }
      await check(apiKey(key), () => send(key, 'PATCH', `/contacts/${id}`, body), [
        ['contact.updated', id, ['jobTitle']],
      ])
    })

    it('в корзину без сделок и обратно: у сделки меняется основной контакт', async () => {
      const person = await contact()
      const id = await deal({ primary_contact_id: person })
      const changed: Sent = ['deal.updated', id, ['primaryContactId']]
      await check(user(admin), () => send(admin, 'DELETE', `/contacts/${person}?deals=keep`), [
        ['contact.trashed', person],
        changed,
      ])
      await check(user(admin), () => send(admin, 'POST', `/contacts/${person}/restore`), [
        ['contact.restored', person],
        changed,
      ])
    })

    it('в корзину вместе со сделками — по событию на запись', async () => {
      const person = await contact()
      const id = await deal({ primary_contact_id: person })
      await check(
        apiKey(key),
        () => send(key, 'DELETE', `/contacts/${person}?deals=trash&confirm=${id}`),
        [
          ['contact.trashed', person],
          ['deal.trashed', id],
        ],
      )
    })

    it('стёрт человеком — сделка теряет участника; сделка в корзине событий не даёт', async () => {
      const person = await contact()
      const trashed = await deal({ primary_contact_id: person })
      const id = await deal()
      await send(admin, 'POST', `/deals/${id}/participants`, { contactId: person })
      await send(admin, 'DELETE', `/contacts/${person}?deals=trash&confirm=${trashed}`)
      await check(user(admin), () => send(admin, 'DELETE', `/contacts/${person}/permanent`), [
        ['deal.updated', id, ['participants']],
      ])
    })

    it('приём регистрации дописал email известному контакту — автор источник', async () => {
      const phone = '+380671230033'
      const { id } = await send<{ id: string }>(admin, 'POST', '/contacts', {
        firstName: FAKE.firstName,
        lastName: FAKE.lastName,
        phones: [phone],
      })
      const source = await send<IntakeSourceWithKey>(admin, 'POST', '/intake-sources', {
        name: 'Вебінар змін',
        pipelineId: pipeline.id,
      })
      const register = async (event: string) => {
        const res = await h.app.request(`${ORIGIN}/intake/registrations`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${source.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ event_id: event, phone, email: 'nova.adresa@example.com' }),
        })
        expect(res.status, await res.text()).toBe(201)
        return (await fresh()).filter((row) => NEW_TYPES.includes(row.type as EventType))
      }
      await fresh()
      const first = await register('record-events-1')
      expect(first.map((row) => [row.type, row.entity_id, factsOf(row).changed_fields])).toEqual([
        ['contact.updated', id, ['emails']],
      ])
      expect(first.map((row) => [row.actor_type, row.actor_id])).toEqual([
        ['intake_source', source.source.id],
      ])
      // Второй раз дописывать нечего.
      expect(await register('record-events-2')).toEqual([])
    })
  })

  describe('организация', () => {
    it('создание, правка, корзина и возврат', async () => {
      await fresh()
      const { id } = await send<{ id: string }>(key, 'POST', '/organizations', {
        name: FAKE.organization,
        ownerId: admin.id,
      })
      const created = await fresh()
      expect(created.map((row) => [row.type, row.entity_id, row.actor_id])).toEqual([
        ['organization.created', id, key.id],
      ])
      const url = `/organizations/${id}`
      const body = { name: `${FAKE.organization} 2`, website: FAKE.website }
      await check(user(admin), () => send(admin, 'PUT', url, body), [
        ['organization.updated', id, ['name', 'website']],
      ])
      await check(apiKey(key), () => send(key, 'DELETE', url), [['organization.trashed', id]])
      await check(user(admin), () => send(admin, 'POST', `${url}/restore`), [
        ['organization.restored', id],
      ])
    })

    it('стёрта человеком — у её контакта и сделки меняется организация; очистка по сроку событий не даёт', async () => {
      const [byPerson, byTerm] = [await organization(), await organization()]
      const person = await contact({ organization_id: byPerson })
      const id = await deal({ organization_id: byPerson })
      const left = [
        await contact({ organization_id: byTerm }),
        await deal({ organization_id: byTerm }),
      ]
      for (const gone of [byPerson, byTerm]) await send(admin, 'DELETE', `/organizations/${gone}`)
      await check(
        user(admin),
        () => send(admin, 'DELETE', `/organizations/${byPerson}/permanent`),
        [
          ['contact.updated', person, ['organizationId']],
          ['deal.updated', id, ['organizationId']],
        ],
      )
      expect(await send<DealView>(admin, 'GET', `/deals/${id}`)).toMatchObject({
        organizationId: null,
      })
      const later = new Date(Date.now() + (TRASH_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000)
      const registry = new Map([['organization', ORGANIZATION_PURGER]])
      await fresh()
      const purged = await purgeProjectTrash(h.appDb, project, registry, later)
      expect(purged.organization).toBeGreaterThan(0)
      expect(await fresh()).toEqual([])
      // В истории след есть у обеих записей — без автора.
      const history = await h.owner
        .selectFrom('change_log')
        .select(['entity_id', 'field', 'before', 'after', 'actor_id'])
        .where('entity_id', 'in', left)
        .execute()
      const lost = { field: 'organizationId', before: byTerm, after: null, actor_id: null }
      expect(history).toHaveLength(left.length)
      expect(history).toEqual(
        expect.arrayContaining(left.map((entity_id) => ({ entity_id, ...lost }))),
      )
    })

    it('стёрта, а сделок больше, чем пишет один запрос, — событие о каждой', async () => {
      const company = await organization()
      const rows = await h.owner
        .insertInto('deal')
        .values(
          Array.from({ length: 501 }, () => ({
            project_id: project,
            title: FAKE.title,
            pipeline_id: pipeline.id,
            stage_id: pipeline.stages[0] as string,
            organization_id: company,
          })),
        )
        .returning('id')
        .execute()
      await send(admin, 'DELETE', `/organizations/${company}`)
      await check(
        user(admin),
        () => send(admin, 'DELETE', `/organizations/${company}/permanent`),
        rows.map(({ id }): Sent => ['deal.updated', id, ['organizationId']]),
      )
    })
  })

  describe('заметка и файл', () => {
    it('заметка сделки: создание, правка, закрепление, корзина и возврат — с id сделки', async () => {
      const id = await deal()
      await fresh()
      const note = await send<NoteView>(key, 'POST', `/deals/${id}/notes`, { text: FAKE.note })
      const url = `/deals/${id}/notes/${note.id}`
      const parent = { deal_id: id, contact_id: null, organization_id: null }
      const [created, ...rest] = await fresh()
      expect(rest).toEqual([])
      expect([created?.type, created?.entity_id, created?.actor_id]).toEqual([
        'note.created',
        note.id,
        key.id,
      ])
      const text = { text: `${FAKE.note} 2` }
      const changed = await check(user(admin), () => send(admin, 'PUT', url, text), [
        ['note.updated', note.id, ['text']],
      ])
      await check(user(admin), () => send(admin, 'PUT', url, text), [])
      const pinned: Sent[] = [['note.updated', note.id, ['pinnedAt']]]
      await check(user(admin), () => send(admin, 'PUT', `${url}/pin`), pinned)
      await check(user(admin), () => send(admin, 'DELETE', `${url}/pin`), pinned)
      const trashed = await check(user(admin), () => send(admin, 'DELETE', url), [
        ['note.trashed', note.id],
      ])
      const restored = await check(user(admin), () => send(admin, 'POST', `${url}/restore`), [
        ['note.restored', note.id],
      ])
      for (const row of [created, ...changed, ...trashed, ...restored]) {
        expect(factsOf(row as { body: unknown })).toMatchObject(parent)
      }
    })

    it('заметка контакта — с id контакта', async () => {
      const id = await contact()
      await fresh()
      await send(admin, 'POST', `/contacts/${id}/notes`, { text: FAKE.note })
      const events = await fresh()
      expect(events.map((row) => row.type)).toEqual(['note.created'])
      expect(events.map(factsOf)[0]).toMatchObject({ deal_id: null, contact_id: id })
    })

    it('файл и ссылка: добавление, корзина и возврат ключом, удаление человеком', async () => {
      const id = await deal()
      await fresh()
      const res = await files.request(`${ORIGIN}/v1/deals/${id}/files?name=${FAKE.file}`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          authorization: `Bearer ${key.secret}`,
          'content-type': 'application/octet-stream',
        },
        body: 'вигаданий вміст',
      })
      expect(res.status).toBe(201)
      const uploaded = (await res.json()) as FileView
      const link = await send<FileView>(key, 'POST', `/deals/${id}/files/link`, {
        name: FAKE.file,
        url: FAKE.link,
      })
      const created = await fresh()
      expect(new Set(created.map((row) => `${row.type} ${row.entity_id}`))).toEqual(
        new Set([`file.created ${uploaded.id}`, `file.created ${link.id}`]),
      )
      for (const row of created) {
        expect(factsOf(row)).toMatchObject({ deal_id: id, contact_id: null, organization_id: null })
      }
      await check(apiKey(key), () => send(key, 'DELETE', `/deals/${id}/files/${link.id}`), [
        ['file.trashed', link.id],
      ])
      const restore = `/deals/${id}/files/${link.id}/restore`
      const restored = await check(apiKey(key), () => send(key, 'POST', restore), [
        ['file.restored', link.id],
      ])
      expect(restored.map(factsOf)[0]).toMatchObject({ deal_id: id, contact_id: null })
      await check(
        user(admin),
        () => send(admin, 'DELETE', `/deals/${id}/files/${uploaded.id}`, undefined, files),
        [['file.trashed', uploaded.id]],
      )
    })
  })

  describe('сразу много записей', () => {
    it('массовое действие и его отмена — по событию на сделку от того, кто запустил', async () => {
      const ids = [await deal(), await deal(), await deal()]
      const updated = ids.map((id): Sent => ['deal.updated', id, ['amount', 'currency']])
      const before = await h.owner
        .selectFrom('deal')
        .select('currency')
        .where('id', 'in', ids)
        .execute()
      const currency = before[0]?.currency === 'EUR' ? 'UAH' : 'EUR'
      let job = ''
      await check(
        user(admin),
        async () => {
          const done = await ops.bulk(admin, 'deals.amount', ids, { amount: 501.5, currency })
          job = done.id
        },
        updated,
      )
      await check(user(admin), () => ops.undo(admin, job), updated)
    })

    it('массовая корзина и её отмена', async () => {
      const ids = [await deal(), await deal(), await deal()]
      let job = ''
      await check(
        user(admin),
        async () => {
          job = (await ops.bulk(admin, 'deals.trash', ids)).id
        },
        ids.map((id): Sent => ['deal.trashed', id]),
      )
      await check(
        user(admin),
        () => ops.undo(admin, job),
        ids.map((id): Sent => ['deal.restored', id]),
      )
    })

    it('передача записей участника: сделка — своё событие, контакт — владелец', async () => {
      const from = await h.signIn()
      await h.addMember(project, from.id, 'manager')
      const person = await contact({ owner_id: from.id })
      const id = await deal({ owner_id: from.id })
      await check(user(admin), async () => {
        const job = await send<BulkJobSummary>(
          admin,
          'POST',
          `/members/${from.id}/transfer`,
          { kinds: ['deals', 'contacts'], toUserIds: [admin.id] },
          ops.app,
        )
        await ops.run(job.id)
      }, [
        ['deal.owner_changed', id],
        ['contact.updated', person, ['ownerId']],
      ])
    })
  })

  describe('слияние и отмена', () => {
    /** Слияние в запись `url`; его id. */
    const mergeInto = async (url: string, body: object) =>
      (await send<{ merge: { id: string } }>(admin, 'POST', `${url}/merge`, body)).merge.id

    it('контакты: о них — contact.merged и contact.unmerged, о сделке — deal.updated', async () => {
      const [survivor, second] = [await contact(), await contact()]
      // Номер перейдёт к оставшемуся: его поля меняются, но об этом уже сказало contact.merged.
      await send(admin, 'PUT', `/contacts/${second}`, { phones: ['+380671230034'] })
      const id = await deal({ primary_contact_id: second })
      const moved: Sent = ['deal.updated', id, ['primaryContactId']]
      let merge = ''
      await check(user(admin), async () => {
        merge = await mergeInto(`/contacts/${survivor}`, { merge_contact_id: second })
      }, [['contact.merged', survivor], moved])
      await check(user(admin), () => send(admin, 'POST', `/merges/${merge}/undo`), [
        ['contact.unmerged', survivor],
        moved,
      ])
    })

    it('сделки: только deal.merged и deal.unmerged', async () => {
      const person = await contact()
      const survivor = await deal({ primary_contact_id: person })
      const second = await deal({ primary_contact_id: person, title: `${FAKE.title} 4` })
      // Метка перейдёт к оставшейся сделке — отдельного deal.updated об этом нет.
      await send(admin, 'PUT', `/deals/${second}/labels/${label}`)
      let merge = ''
      await check(user(admin), async () => {
        merge = await mergeInto(`/deals/${survivor}`, { merge_deal_id: second })
      }, [['deal.merged', survivor]])
      await check(user(admin), () => send(admin, 'POST', `/merges/${merge}/undo`), [
        ['deal.unmerged', survivor],
      ])
    })

    it('отмена изменений ключа: поля — updated, корзина — restored, созданное — trashed', async () => {
      const own = await createApiKey(h, admin, project, role)
      const id = await deal()
      const company = await organization()
      const notes = `/deals/${id}/notes`
      const links = `/deals/${id}/files/link`
      // До отменяемого периода: ключ меняет только свои заметки.
      const oldNote = await send<NoteView>(own, 'POST', notes, { text: FAKE.note })
      const oldLink = await send<FileView>(admin, 'POST', links, {
        name: FAKE.file,
        url: FAKE.link,
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const from = new Date()
      // Заметку ключ переписал и убрал: вернутся и она, и текст — одним note.restored.
      await send(own, 'PATCH', `${notes}/${oldNote.id}`, { text: `${FAKE.note} 3` })
      await send(own, 'DELETE', `${notes}/${oldNote.id}`)
      await send(own, 'DELETE', `/deals/${id}/files/${oldLink.id}`)
      await send(own, 'PATCH', `/deals/${id}`, { title: `${FAKE.title} 5`, amount: 12 })
      const note = await send<NoteView>(own, 'POST', notes, { text: FAKE.note })
      const link = await send<FileView>(own, 'POST', links, {
        name: FAKE.file,
        url: FAKE.link,
      })
      await send(own, 'DELETE', `/organizations/${company}`)
      const undo = async () => {
        const started = await send<UndoStarted>(
          admin,
          'POST',
          `/api-keys/${own.id}/undo`,
          {
            from: from.toISOString(),
            to: new Date(Date.now() + 60_000).toISOString(),
          },
          ops.app,
        )
        await ops.run(started.bulkJobId, { batchSize: 10 })
      }
      await check(user(admin), undo, [
        ['deal.updated', id, ['title', 'amount']],
        ['note.trashed', note.id],
        ['file.trashed', link.id],
        ['note.restored', oldNote.id],
        ['file.restored', oldLink.id],
        ['organization.restored', company],
      ])
      // Итог отмены — последним: сервис узнаёт о нём, когда события о записях уже записаны.
      expect(all.at(-1)?.type).toBe('operation.undone')
    })
  })

  describe('транзакция', () => {
    const edit = (db: ChangeAuthor['db'], id: string, changes: FieldChange[]) =>
      recordChanges({ db, projectId: project, actorId: admin.id }, { type: 'deal', id }, changes)
    const title = (before: string, after: string) => ({ field: 'title', before, after })

    it('отказ и откат события не оставляют', async () => {
      const id = await deal()
      await fresh()
      const refused = await admin.api('PATCH', `/v1/deals/${id}`, {
        project,
        body: {
          title: `${FAKE.title} 6`,
          primaryContactId: '00000000-0000-4000-8000-000000000000',
        },
      })
      expect(refused.status).toBeGreaterThanOrEqual(400)
      expect(refused.status).toBeLessThan(500)
      const failure = new Error('сбой после правки')
      await expect(
        withProject(h.appDb, project, async (trx) => {
          await edit(trx, id, [title('А', 'Б')])
          throw failure
        }),
      ).rejects.toBe(failure)
      expect(await fresh()).toEqual([])
    })

    it('правка записи, которая в корзине, события не даёт', async () => {
      const id = await deal()
      await send(admin, 'DELETE', `/deals/${id}`)
      await check(
        user(admin),
        () => withProject(h.appDb, project, (trx) => edit(trx, id, [title('А', 'Б')])),
        [],
      )
    })

    it('две правки одной транзакции — одно событие; откатившаяся точка сохранения и возврат значения — ни одного', async () => {
      const [id, returned] = [await deal(), await deal()]
      await check(
        user(admin),
        () =>
          withProject(h.appDb, project, async (trx) => {
            await edit(trx, id, [title('А', 'Б')])
            await edit(trx, id, [title('Б', 'В'), { field: 'amount', before: 1, after: 2 }])
            await sql`savepoint probe`.execute(trx)
            await edit(trx, id, [{ field: 'currency', before: 'EUR', after: 'UAH' }])
            await edit(trx, returned, [title('А', 'Б')])
            await sql`rollback to savepoint probe`.execute(trx)
            await edit(trx, returned, [title('А', 'Б')])
            await edit(trx, returned, [title('Б', 'А')])
          }),
        [['deal.updated', id, ['title', 'amount']]],
      )
    })
  })

  it('прежний адрес получает прежний набор, выбравший — новое событие, чужой проект — ничего', async () => {
    const endpoint = async (at: string, types: EventType[]) =>
      (
        await h.owner
          .insertInto('webhook_endpoint')
          .values({
            project_id: at,
            url: `https://hooks.example.com/${++counter}`,
            description: null,
            event_types: types,
            secret_encrypted: 'v1.test',
            previous_secret_encrypted: null,
            previous_secret_expires_at: null,
            disabled_reason: null,
            disabled_at: null,
            failing_since: null,
            last_failure_at: null,
            last_success_at: null,
            created_by: admin.id,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    const old = await endpoint(project, ['deal.created', 'deal.stage_changed'])
    const subscribed = await endpoint(project, ['deal.updated'])
    const foreign = await endpoint(other, ['deal.updated'])
    const id = await deal()
    const [event] = await check(
      user(admin),
      () => send(admin, 'PATCH', `/deals/${id}`, { title: `${FAKE.title} 7` }),
      [['deal.updated', id, ['title']]],
    )
    const eventId = event?.id as string
    expect(await fanoutEvent(h.appDb, { projectId: other, eventId })).toBe(0)
    expect(await fanoutEvent(h.appDb, { projectId: project, eventId })).toBe(1)
    const deliveries = await h.owner
      .selectFrom('webhook_delivery')
      .select('endpoint_id')
      .where('endpoint_id', 'in', [old, subscribed, foreign])
      .execute()
    expect(deliveries.map((row) => row.endpoint_id)).toEqual([subscribed])
    const visible = await withProject(h.appDb, other, (trx) =>
      trx.selectFrom('webhook_event').select('id').where('id', '=', eventId).execute(),
    )
    expect(visible).toEqual([])
  })

  it('каждый новый вид события встретился, и ни в одном теле нет значений записи', async () => {
    await fresh()
    const met = new Set(all.map(({ type }) => type))
    expect(NEW_TYPES.filter((type) => !met.has(type))).toEqual([])
    const bodies = JSON.stringify(all.map(({ body }) => body))
    for (const value of Object.values(FAKE)) expect(bodies).not.toContain(String(value))
  })
})
