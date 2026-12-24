import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import {
  type FieldDefinitionSummary,
  type FieldEntity,
  type FieldGroupSummary,
  fullPermissions,
  type UndoPreview,
  type UndoPreviewField,
  type UndoReportItem,
  type UndoReportRow,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../../bulk/runner.ts'
import { type FieldChange, recordChanges } from '../../change-log/record.ts'
import { type ContactView, lockContactKeys } from '../../contacts/contacts.ts'
import { phoneRow } from '../../contacts/phones.ts'
import { DUPLICATE_SCAN_QUEUE } from '../../duplicates/queue.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../../testing/api-key.ts'
import { UNDO_REGISTRY } from '../bulk-undo/registry.ts'
import { closeOperation, describeOperation } from '../operation.ts'
import type { UndoProgress } from '../routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../undo/action.ts'
import type { UndoStarted } from '../undo/engine.ts'

// Отмена изменений ключа API возвращает телефоны, email и свои поля контакта, дату закрытия,
// организацию и свои поля сделки, поля организации (тикет crm-history/16) — через маршруты,
// исполнитель массовых операций и общий реестр отката, на настоящем PostgreSQL ролью приложения;
// проверки — служебным подключением. Имена, номера и адреса — выдуманные. У каждого теста свой ключ:
// периоды не смешиваются. Название, сумма и имена (тикет 15) — fields.test.ts.

const ORGANIZATIONS = [
  '00000000-0000-4000-8000-0000000016a0',
  '00000000-0000-4000-8000-0000000016a1',
  '00000000-0000-4000-8000-0000000016a2',
  '00000000-0000-4000-8000-0000000016a3',
] as const

const CONTACTS = [
  '00000000-0000-4000-8000-0000000020c0',
  '00000000-0000-4000-8000-0000000020c1',
  '00000000-0000-4000-8000-0000000020c2',
] as const

/** Участники проекта — владельцы организаций; id появляются в beforeAll. */
const OWNERS: string[] = []

/** Номер `k` контакта `n`: телефоны живых контактов не повторяются. */
const phone = (n: number, k: number) => `+38067${String(1_000_000 + n * 10 + k)}`
const email = (n: number, k: number) => `client${n}.${k}@example.com`

/** Поле: значения до ключа, два значения ключа и значение человека; `n` — номер записи. */
interface Case {
  entity: FieldEntity
  field: string
  base: (n: number) => unknown
  keyed: [(n: number) => unknown, (n: number) => unknown]
  human: (n: number) => unknown
}

const same = (value: unknown) => () => value

const ENTITY_SECTION = {
  deal: 'deals',
  contact: 'contacts',
  organization: 'organizations',
} as const

const CASES: Case[] = [
  {
    entity: 'contact',
    field: 'phones',
    // Основной — не первый по алфавиту: порядок списка виден.
    base: (n) => [phone(n, 2), phone(n, 1)],
    keyed: [(n) => [phone(n, 3)], (n) => [phone(n, 1)]],
    human: (n) => [phone(n, 1), phone(n, 4)],
  },
  {
    entity: 'contact',
    field: 'emails',
    base: (n) => [email(n, 2), email(n, 1)],
    keyed: [(n) => [email(n, 3)], (n) => [email(n, 1), email(n, 2)]],
    human: (n) => [email(n, 4)],
  },
  {
    // Должность и день рождения (тикет crm-deals/23): день возвращается без сдвига поясом.
    entity: 'contact',
    field: 'jobTitle',
    base: same('Директорка'),
    keyed: [same('Збій 1'), same(null)],
    human: same('Методистка'),
  },
  {
    entity: 'contact',
    field: 'birthday',
    base: same('1990-03-25'),
    keyed: [same('1991-01-01'), same(null)],
    human: same('1992-02-29'),
  },
  {
    entity: 'contact',
    field: 'custom.city',
    base: same('Вигадане місто'),
    keyed: [same('Збій 1'), same('Збій 2')],
    human: same('Інше місто'),
  },
  {
    entity: 'deal',
    field: 'custom.fee',
    base: same({ amount: 100.5, currency: 'EUR' }),
    keyed: [same({ amount: 1, currency: 'UAH' }), same({ amount: 2, currency: 'UAH' })],
    human: same({ amount: 300, currency: 'EUR' }),
  },
  {
    entity: 'deal',
    field: 'expectedCloseDate',
    base: same('2027-01-15'),
    keyed: [same('2027-02-01'), same(null)],
    human: same('2027-04-01'),
  },
  {
    entity: 'deal',
    field: 'organizationId',
    base: same(ORGANIZATIONS[0]),
    keyed: [same(ORGANIZATIONS[1]), same(null)],
    human: same(ORGANIZATIONS[2]),
  },
  {
    // Основной контакт (тикет crm-deals/20): ключ его заменил, потом снял.
    entity: 'deal',
    field: 'primaryContactId',
    base: same(CONTACTS[0]),
    keyed: [same(CONTACTS[1]), same(null)],
    human: same(CONTACTS[2]),
  },
  {
    // Дата создания (тикет crm-deals/28); выигрыш и проигрыш — «даты создания, выигрыша…» ниже.
    entity: 'deal',
    field: 'createdAt',
    base: same('2026-03-05T09:30:00.000Z'),
    keyed: [same('2026-04-01T08:00:00.000Z'), same('2025-01-01T08:00:00.000Z')],
    human: same('2026-05-01T08:00:00.000Z'),
  },
  {
    entity: 'organization',
    field: 'name',
    base: same('Вигадана школа'),
    keyed: [same('Збій 1'), same('Збій 2')],
    human: same('Школа людини'),
  },
  {
    entity: 'organization',
    field: 'address',
    base: same('вул. Вигадана, 1'),
    keyed: [same('Збій'), same(null)],
    human: same('вул. Інша, 2'),
  },
  {
    entity: 'organization',
    field: 'website',
    base: same('https://school.example.com'),
    keyed: [same('https://one.example.com'), same('https://two.example.com')],
    human: same('https://human.example.com'),
  },
  {
    entity: 'organization',
    field: 'ownerId',
    base: () => OWNERS[0],
    keyed: [() => OWNERS[1], same(null)],
    human: () => OWNERS[2],
  },
  {
    entity: 'organization',
    field: 'custom.founded',
    base: same('2001-09-01'),
    keyed: [same('2002-09-01'), same('2003-09-01')],
    human: same('2004-09-01'),
  },
]

describe('отмена изменений ключа: телефоны, email, свои поля, дата закрытия, организация', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let pipeline: { id: string; stages: string[] }
  let role: string
  let actions: BulkActionRegistry
  let app: ReturnType<typeof createApp>
  let counter = 0
  const queued: BulkJobMessage[] = []
  const groups = new Map<string, string>()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_key_undo_records')
    actions = new Map([[HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)]])
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      bulk: {
        actions,
        enqueue: async (_trx, message) => {
          queued.push(message)
        },
      },
      fields: {
        enqueuePurge: async () => {},
        enqueueRetype: async () => {},
        now: () => new Date(),
      },
    })
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Поля записів')).id
    role = await createRole(h, project, fullPermissions())
    for (let i = 0; i < 3; i++) {
      const owner = await h.signIn('user')
      await h.addMember(project, owner.id, 'manager')
      OWNERS.push(owner.id)
    }
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'records', name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages = await h.owner
      .insertInto('stage')
      .values(
        ['Новий лід', 'Дзвінок', 'Рахунок'].map((name, index) => ({
          project_id: project,
          pipeline_id: id,
          name,
          position: index + 1,
        })),
      )
      .returning('id')
      .execute()
    pipeline = { id, stages: stages.map((stage) => stage.id) }
    await h.owner
      .insertInto('organization')
      .values(
        ORGANIZATIONS.map((organization, index) => ({
          id: organization,
          project_id: project,
          name: `Організація ${index}`,
        })),
      )
      .execute()
    await h.owner
      .insertInto('contact')
      .values(
        CONTACTS.map((contact, index) => ({
          id: contact,
          project_id: project,
          first_name: `Основний ${index}`,
        })),
      )
      .execute()
    await createField('contact', 'city', 'text')
    await createField('deal', 'fee', 'money')
    await createField('organization', 'founded', 'date')
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  const call = async <T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    status = 200,
  ) =>
    json<T>(
      await admin.call(app, method, `/v1${path}`, {
        project,
        ...(body === undefined ? {} : { body }),
      }),
      status,
    )

  /** Группа полей `name` вида записи; по умолчанию — общая. */
  async function groupOf(entity: FieldEntity, name = 'Поля'): Promise<string> {
    const key = `${entity}:${name}`
    let id = groups.get(key)
    if (!id) {
      id = (await call<FieldGroupSummary>('POST', '/field-groups', { entity, nameUk: name }, 201))
        .id
      groups.set(key, id)
    }
    return id
  }

  async function createField(
    entity: FieldEntity,
    code: string,
    type: string,
    input: Record<string, unknown> = {},
  ): Promise<FieldDefinitionSummary> {
    const groupId = await groupOf(entity)
    return call('POST', '/fields', { groupId, nameUk: code, code, type, ...input }, 201)
  }

  const bodyOf = (field: string, value: unknown) =>
    field.startsWith('custom.')
      ? { custom: { [field.slice('custom.'.length)]: value } }
      : { [field]: value }

  async function patch(
    who: KeyClient | SignedInUser,
    entity: FieldEntity,
    id: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const res = await who.call(app, 'PATCH', `/v1/${entity}s/${id}`, { project, body })
    expect(res.status, await res.text()).toBe(200)
  }

  /** Сделка, контакт и организация с исходными значениями CASES — служебным подключением. */
  async function seed(): Promise<Record<FieldEntity, string> & { n: number }> {
    const n = ++counter
    const custom = (entity: FieldEntity) =>
      JSON.stringify(
        Object.assign(
          {},
          ...CASES.filter((c) => c.entity === entity && c.field.startsWith('custom.')).map(
            (c) => bodyOf(c.field, c.base(n)).custom,
          ),
        ),
      )
    const contact = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: 'Олена',
        job_title: 'Директорка',
        birthday: '1990-03-25',
        custom: custom('contact'),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await h.owner
      .insertInto('contact_phone')
      .values(
        [2, 1].map((k, index) => ({
          project_id: project,
          contact_id: contact.id,
          ...phoneRow(phone(n, k)),
          is_primary: index === 0,
        })),
      )
      .execute()
    await h.owner
      .insertInto('contact_email')
      .values(
        [2, 1].map((k, index) => ({
          project_id: project,
          contact_id: contact.id,
          email: email(n, k),
          is_primary: index === 0,
        })),
      )
      .execute()
    const organization = await h.owner
      .insertInto('organization')
      .values({
        project_id: project,
        name: 'Вигадана школа',
        address: 'вул. Вигадана, 1',
        website: 'https://school.example.com',
        owner_id: OWNERS[0] ?? null,
        custom: custom('organization'),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: 'Курс для Олени',
        pipeline_id: pipeline.id,
        stage_id: pipeline.stages[0] ?? '',
        owner_id: admin.id,
        primary_contact_id: CONTACTS[0],
        organization_id: ORGANIZATIONS[0],
        expected_close_date: '2027-01-15',
        created_at: '2026-03-05T09:30:00.000Z',
        custom: custom('deal'),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { deal: deal.id, contact: contact.id, organization: organization.id, n }
  }

  const newKey = () => createApiKey(h, admin, project, role)

  const row = async (table: string, id: string): Promise<Record<string, unknown>> => {
    const { rows } = await sql<{ r: Record<string, unknown> }>`
      select to_jsonb(t) as r from ${sql.table(table)} as t where id = ${id}
    `.execute(h.owner)
    return rows[0]?.r ?? {}
  }

  const keysOf = async (contactId: string, field: 'phones' | 'emails') => {
    const column = field === 'phones' ? 'phone' : 'email'
    const { rows } = await sql<{ key: string; is_primary: boolean }>`
      select ${sql.ref(column)} as key, is_primary from ${sql.table(`contact_${column}`)}
      where contact_id = ${contactId} order by is_primary desc, 1
    `.execute(h.owner)
    // Основной — ровно один и первый.
    expect(rows.map((r) => r.is_primary)).toEqual(rows.map((_, index) => index === 0))
    return rows.map((r) => r.key)
  }

  /** Значение поля сейчас — в том виде, что в ответах API. */
  async function currentOf(entity: FieldEntity, id: string, field: string): Promise<unknown> {
    if (field === 'phones' || field === 'emails') return keysOf(id, field)
    const record = await row(entity, id)
    if (field.startsWith('custom.')) {
      return (record.custom as Record<string, unknown>)[field.slice('custom.'.length)] ?? null
    }
    const value = record[field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)]
    return field.endsWith('At') && value ? new Date(String(value)).toISOString() : value
  }

  const started = () => new Date(Date.now() - 1000)
  const later = () => new Date(Date.now() + 60_000)
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20))

  const undoCall = (
    key: KeyClient,
    from: Date,
    to: Date,
    path: 'undo' | 'undo/preview',
    who = admin,
  ) =>
    who.call(app, 'POST', `/v1/api-keys/${key.id}/${path}`, {
      project,
      body: { from: from.toISOString(), to: to.toISOString() },
    })

  const preview = async (key: KeyClient, from: Date, to: Date = later()) =>
    json<UndoPreview>(await undoCall(key, from, to, 'undo/preview'))

  const start = async (key: KeyClient, from: Date, to: Date = later()) =>
    json<UndoStarted>(await undoCall(key, from, to, 'undo'), 202)

  const report = async (undoId: string, who = admin) =>
    json<UndoProgress>(
      await who.call(app, 'GET', `/v1/history/undos/${undoId}?limit=200`, { project }),
    )

  async function run(job: UndoStarted, batchSize = 10): Promise<UndoProgress> {
    const message = queued.find((m) => m.bulkJobId === job.bulkJobId)
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize })
    return report(job.undoId)
  }

  /** Отмена с проверкой, что предпросмотр обещал ровно то, что сделано. */
  async function undo(key: KeyClient, from: Date, to: Date = later()): Promise<UndoProgress> {
    const counts = await preview(key, from, to)
    const done = await run(await start(key, from, to))
    expect(done.counts.fields).toEqual(counts.fields)
    expect(done.counts.records).toEqual(counts.records)
    expect(done.counts.skipped).toEqual(counts.skipped)
    return done
  }

  const itemOf = (items: readonly UndoReportItem[], id: string, field: string | null) =>
    items.find((item) => item.entityId === id && item.field === field)

  const changeOf = (counts: UndoPreview, id: string, field: string) =>
    counts.changes?.rows.find((r) => r.entityId === id && r.field === field) as UndoPreviewField

  const historyOf = (id: string, field: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['before', 'after', 'actor_id', 'actor_api_key_id', 'operation_id'])
      .where('entity_id', '=', id)
      .where('field', '=', field)
      .orderBy('recorded_at')
      .execute()

  const refused = (detail: string) => ({ outcome: 'skipped', reason: 'REFUSED', detail })
  const reverted = { outcome: 'reverted', reason: null }

  describe.each(CASES)('$entity.$field', ({ entity, field, base, keyed, human }) => {
    it('ключ менял дважды — вернулось значение до первого изменения; предпросмотр «было — станет»; в истории — кто отменил; повтор ничего не меняет', async () => {
      const key = await newKey()
      const { n, ...ids } = await seed()
      const id = ids[entity]
      expect(await currentOf(entity, id, field)).toEqual(base(n))
      const from = started()
      await patch(key, entity, id, bodyOf(field, keyed[0](n)))
      await patch(key, entity, id, bodyOf(field, keyed[1](n)))

      const counts = await preview(key, from)
      expect(await currentOf(entity, id, field)).toEqual(keyed[1](n))
      expect(counts.fields).toEqual({ reverted: 1, skipped: 0 })
      expect(counts.changes).toEqual({
        total: 1,
        rows: [
          expect.objectContaining({
            entityType: entity,
            entityId: id,
            field,
            ...reverted,
            title: expect.any(String),
            change: { from: keyed[1](n), to: base(n) },
          }),
        ],
      })

      const job = await start(key, from)
      const done = await run(job)
      expect(await currentOf(entity, id, field)).toEqual(base(n))
      expect(itemOf(done.items, id, field)).toMatchObject(reverted)
      expect(done.counts.fields).toEqual({ reverted: 1, skipped: 0 })
      const history = await historyOf(id, field)
      expect(history).toHaveLength(3)
      expect(history.at(-1)).toEqual({
        before: keyed[1](n),
        after: base(n),
        actor_id: admin.id,
        actor_api_key_id: null,
        operation_id: job.undoId,
      })

      const again = await undoCall(key, from, later(), 'undo')
      expect((await json<{ code: string }>(again, 409)).code).toBe('NOTHING_TO_UNDO')
      await run(job)
      expect(await historyOf(id, field)).toEqual(history)
      expect(await currentOf(entity, id, field)).toEqual(base(n))
    })

    it('после ключа (и между его изменениями) меняли человек, другой ключ, он же вне периода — не тронуто, «змінено пізніше» в предпросмотре и отчёте', async () => {
      const key = await newKey()
      const other = await newKey()
      const seeds = [await seed(), await seed(), await seed(), await seed()] as const
      const [byHuman, byOther, between, bySelf] = seeds
      const set = (
        who: KeyClient | SignedInUser,
        record: (typeof seeds)[number],
        value: (n: number) => unknown,
      ) => patch(who, entity, record[entity], bodyOf(field, value(record.n)))
      const from = started()
      for (const record of seeds) await set(key, record, keyed[0])
      await set(admin, byHuman, human)
      await set(other, byOther, human)
      await set(admin, between, human)
      await set(key, between, keyed[1])
      await pause()
      const to = new Date()
      await pause()
      await set(key, bySelf, keyed[1])

      const counts = await preview(key, from, to)
      const done = await undo(key, from, to)

      const expected = [
        { record: byHuman, value: human, edit: { actorId: admin.id, apiKeyId: null } },
        { record: byOther, value: human, edit: { actorId: null, apiKeyId: other.id } },
        { record: between, value: keyed[1], edit: { actorId: admin.id, apiKeyId: null } },
        { record: bySelf, value: keyed[1], edit: { actorId: null, apiKeyId: key.id } },
      ]
      expect(done.counts.fields).toEqual({ reverted: 0, skipped: 4 })
      for (const { record, value, edit } of expected) {
        const id = record[entity]
        expect(await currentOf(entity, id, field)).toEqual(value(record.n))
        const skipped = {
          outcome: 'skipped',
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining(edit),
        }
        expect(changeOf(counts, id, field)).toMatchObject({ ...skipped, change: null })
        expect(itemOf(done.items, id, field)).toMatchObject(skipped)
      }
    })

    it('между изменениями ключа человек вернул прежнее значение — это не конфликт: отмена возвращает его', async () => {
      const key = await newKey()
      const { n, ...ids } = await seed()
      const id = ids[entity]
      const from = started()
      await patch(key, entity, id, bodyOf(field, keyed[0](n)))
      await patch(admin, entity, id, bodyOf(field, human(n)))
      await patch(admin, entity, id, bodyOf(field, base(n)))
      await patch(key, entity, id, bodyOf(field, keyed[1](n)))
      const done = await undo(key, from)
      expect(itemOf(done.items, id, field)).toMatchObject(reverted)
      expect(await currentOf(entity, id, field)).toEqual(base(n))
    })

    it('запись в корзине и запись вне прав не тронуты; в зеркале Pipedrive — 409 на предпросмотр и запуск', async () => {
      const key = await newKey()
      const [trashed, denied] = [await seed(), await seed()]
      const from = started()
      for (const record of [trashed, denied]) {
        await patch(key, entity, record[entity], bodyOf(field, keyed[0](record.n)))
      }

      const mirror = (on: boolean) =>
        h.owner
          .updateTable('project')
          .set({ pipedrive_mirror: on })
          .where('id', '=', project)
          .execute()
      await mirror(true)
      try {
        for (const path of ['undo/preview', 'undo'] as const) {
          const res = await undoCall(key, from, later(), path)
          expect((await json<{ code: string }>(res, 409)).code).toBe('PROJECT_MIRROR_READ_ONLY')
        }
      } finally {
        await mirror(false)
      }

      await sql`
        update ${sql.table(entity)} set deleted_at = now() where id = ${trashed[entity]}
      `.execute(h.owner)
      // Права отняли после запуска: у роли администратора-двойника осталось только «смотреть».
      const second = await h.signIn('user')
      await h.addMember(project, second.id, 'admin')
      const job = await json<UndoStarted>(await undoCall(key, from, later(), 'undo', second), 202)
      expect(job.preview.skipped.TRASHED_AFTER).toBe(1)
      const permissions = fullPermissions()
      permissions.actions[ENTITY_SECTION[entity]] = ['view']
      await h.owner
        .updateTable('project_member')
        .set({ role_id: await createRole(h, project, permissions) })
        .where('user_id', '=', second.id)
        .execute()
      const done = await run(job)

      expect(itemOf(done.items, denied[entity], null)).toMatchObject({ reason: 'NO_PERMISSION' })
      for (const record of [trashed, denied]) {
        expect(await currentOf(entity, record[entity], field)).toEqual(keyed[0](record.n))
        expect(await historyOf(record[entity], field)).toHaveLength(1)
      }
    })
  })

  describe('телефоны и email', () => {
    it('номер, который у контакта остался, второй раз не появляется; номер ключа убран; главный — прежний', async () => {
      const key = await newKey()
      const [added, primary] = [await seed(), await seed()]
      const from = started()
      await patch(key, 'contact', added.contact, {
        phones: [phone(added.n, 3), phone(added.n, 1), phone(added.n, 2)],
        emails: [email(added.n, 1), email(added.n, 2), email(added.n, 3)],
      })
      // Те же номера, другой только главный.
      await patch(key, 'contact', primary.contact, {
        phones: [phone(primary.n, 1), phone(primary.n, 2)],
        emails: [email(primary.n, 1), email(primary.n, 2)],
      })
      const done = await undo(key, from)
      expect(done.counts.fields).toEqual({ reverted: 4, skipped: 0 })
      for (const { contact, n } of [added, primary]) {
        expect(await keysOf(contact, 'phones')).toEqual([phone(n, 2), phone(n, 1)])
        expect(await keysOf(contact, 'emails')).toEqual([email(n, 2), email(n, 1)])
      }
    })

    it('человек добавил номер или сменил главный после ключа — номера как есть, вместе с добавленным; email, которых он не трогал, вернулись', async () => {
      const key = await newKey()
      const [added, primary] = [await seed(), await seed()]
      const from = started()
      for (const { contact, n } of [added, primary]) {
        await patch(key, 'contact', contact, {
          phones: [phone(n, 3), phone(n, 1)],
          emails: [email(n, 3)],
        })
      }
      const byHuman = {
        added: [phone(added.n, 3), phone(added.n, 1), phone(added.n, 5)],
        primary: [phone(primary.n, 1), phone(primary.n, 3)],
      }
      await patch(admin, 'contact', added.contact, { phones: byHuman.added })
      await patch(admin, 'contact', primary.contact, { phones: byHuman.primary })

      const done = await undo(key, from)

      expect(await keysOf(added.contact, 'phones')).toEqual(byHuman.added)
      expect(await keysOf(primary.contact, 'phones')).toEqual(byHuman.primary)
      for (const { contact, n } of [added, primary]) {
        expect(itemOf(done.items, contact, 'phones')).toMatchObject({ reason: 'CHANGED_AFTER' })
        expect(await keysOf(contact, 'emails')).toEqual([email(n, 2), email(n, 1)])
      }
    })

    it('формат: тот же текст номера с пробелами по краям и email в другом регистре — не правка; телефон, который человек записал иначе, — правка; негодное значение истории — причина, email вернулся', async () => {
      const key = await newKey()
      const [formatted, rewritten, broken] = [await seed(), await seed(), await seed()]
      const { n } = formatted
      const spaced = (e164: string) => `${e164.slice(3, 6)} ${e164.slice(6, 9)}-${e164.slice(9)}`
      const from = started()
      await patch(key, 'contact', formatted.contact, {
        phones: [spaced(phone(n, 3))],
        emails: [email(n, 3).toUpperCase()],
      })
      expect(await keysOf(formatted.contact, 'phones')).toEqual([spaced(phone(n, 3))])
      await patch(admin, 'contact', formatted.contact, {
        phones: [` ${spaced(phone(n, 3))} `],
        emails: [` ${email(n, 3)} `],
      })
      await patch(key, 'contact', rewritten.contact, { phones: [phone(rewritten.n, 3)] })
      await patch(admin, 'contact', rewritten.contact, { phones: [spaced(phone(rewritten.n, 3))] })
      await patch(key, 'contact', broken.contact, {
        phones: [phone(broken.n, 3)],
        emails: [email(broken.n, 3)],
      })
      await sql`
        update change_log set before = '["без цифр"]'::jsonb
        where entity_id = ${broken.contact} and field = 'phones'
      `.execute(h.owner)

      const done = await undo(key, from)

      expect(await keysOf(formatted.contact, 'phones')).toEqual([phone(n, 2), phone(n, 1)])
      expect(await keysOf(formatted.contact, 'emails')).toEqual([email(n, 2), email(n, 1)])
      expect(itemOf(done.items, rewritten.contact, 'phones')).toMatchObject({
        reason: 'CHANGED_AFTER',
      })
      expect(await keysOf(rewritten.contact, 'phones')).toEqual([spaced(phone(rewritten.n, 3))])
      expect(itemOf(done.items, broken.contact, 'phones')).toMatchObject(refused('INVALID_VALUE'))
      expect(await keysOf(broken.contact, 'phones')).toEqual([phone(broken.n, 3)])
      expect(await keysOf(broken.contact, 'emails')).toEqual([
        email(broken.n, 2),
        email(broken.n, 1),
      ])
    })

    it('номер непривычного вида возвращается с текстом, ключом и подписью, даже если он теперь есть у другого контакта', async () => {
      const key = await newKey()
      const [mine, other] = [await seed(), await seed()]
      const unusual = ['612 345 678', '2-15', '067 000 11 22 доб. 3']
      await patch(admin, 'contact', mine.contact, { phones: unusual })
      await h.owner
        .updateTable('contact_phone')
        .set({ label: 'робочий' })
        .where('contact_id', '=', mine.contact)
        .where('phone', '<>', '2-15')
        .execute()
      const stored = () =>
        h.owner
          .selectFrom('contact_phone')
          .select(['phone', 'phone_key', 'label', 'is_primary'])
          .where('contact_id', '=', mine.contact)
          .orderBy('phone')
          .execute()
      const before = await stored()
      const from = started()
      await patch(key, 'contact', mine.contact, { phones: ['2-15'] })
      await patch(key, 'contact', mine.contact, { phones: [] })
      await patch(admin, 'contact', other.contact, { phones: ['612345678', '2-15'] })

      const done = await undo(key, from)

      expect(done.counts.fields).toEqual({ reverted: 1, skipped: 0 })
      expect(await stored()).toEqual(before)
      expect(before.map((row) => row.label)).toEqual(
        before.map((row) => (row.phone === '2-15' ? null : 'робочий')),
      )
      expect(await keysOf(other.contact, 'phones')).toEqual(['612345678', '2-15'])
    })

    it('у контакта не было ни телефонов, ни email — снова нет', async () => {
      const key = await newKey()
      const { contact, n } = await seed()
      await patch(admin, 'contact', contact, { phones: [], emails: [] })
      const from = started()
      await patch(key, 'contact', contact, { phones: [phone(n, 1)], emails: [email(n, 1)] })
      const counts = await preview(key, from)
      expect(changeOf(counts, contact, 'phones').change).toEqual({ from: [phone(n, 1)], to: [] })
      await undo(key, from)
      expect(await keysOf(contact, 'phones')).toEqual([])
      expect(await keysOf(contact, 'emails')).toEqual([])
    })

    it('ключ перенёс номер на другой контакт (в обе стороны по id) и на созданный им — номер вернулся прежнему контакту и не остался у другого', async () => {
      const key = await newKey()
      const pair = [await seed(), await seed()].sort((a, b) => a.contact.localeCompare(b.contact))
      const back = [await seed(), await seed()].sort((a, b) => b.contact.localeCompare(a.contact))
      const donor = await seed()
      const from = started()
      for (const [giver, taker] of [pair, back] as (typeof pair)[]) {
        await patch(key, 'contact', giver?.contact ?? '', { phones: [] })
        await patch(key, 'contact', taker?.contact ?? '', { phones: [phone(giver?.n ?? 0, 2)] })
      }
      await patch(key, 'contact', donor.contact, { phones: [phone(donor.n, 1)] })
      const created = await json<ContactView>(
        await key.call(app, 'POST', '/v1/contacts', {
          body: { firstName: 'Марія', phones: [phone(donor.n, 2)] },
        }),
        201,
      )

      const done = await undo(key, from)

      expect(done.counts.fields).toEqual({ reverted: 5, skipped: 0 })
      for (const { contact, n } of [...pair, ...back, donor]) {
        expect(await keysOf(contact, 'phones')).toEqual([phone(n, 2), phone(n, 1)])
      }
      expect((await row('contact', created.id)).deleted_at).not.toBeNull()
    })

    it('ключ поменял номера двух контактов местами или перенёс по цепочке из трёх — номера вернулись всем, предпросмотр говорит то же', async () => {
      const key = await newKey()
      const [a, b, first, second, third] = [
        await seed(),
        await seed(),
        await seed(),
        await seed(),
        await seed(),
      ]
      const from = started()
      const set = (record: { contact: string }, phones: string[]) =>
        patch(key, 'contact', record.contact, { phones })
      await set(a, [])
      await set(b, [phone(a.n, 2)])
      await set(a, [phone(b.n, 2)])
      await set(first, [])
      await set(third, [])
      await set(second, [phone(first.n, 2)])
      await set(third, [phone(second.n, 2)])

      // undo сверяет числа предпросмотра и отчёта.
      const done = await undo(key, from)

      expect(done.counts.fields).toEqual({ reverted: 5, skipped: 0 })
      for (const { contact, n } of [a, b, first, second, third]) {
        expect(await keysOf(contact, 'phones')).toEqual([phone(n, 2), phone(n, 1)])
      }
    })

    describe('ключ перенёс номер или email на другой контакт', () => {
      const KEYS = { phones: phone, emails: email }
      type Field = keyof typeof KEYS
      const kept = refused('CONTACT_KEY_NOT_RETURNED')

      /** Отдавший и получивший: у отдавшего id меньше (`asc`) или больше. */
      async function pairOf(asc: boolean) {
        const [a, b] = [await seed(), await seed()]
        return a.contact < b.contact === asc ? { giver: a, taker: b } : { giver: b, taker: a }
      }

      const set = (who: KeyClient | SignedInUser, contact: string, field: Field, keys: string[]) =>
        patch(who, 'contact', contact, { [field]: keys })

      /** Все номера и email живых контактов: после отмены их не меньше, кроме добавленных ключом. */
      async function live(): Promise<Set<string>> {
        const { rows } = await sql<{ key: string }>`
          select k.key from (
            select contact_id, phone as key from contact_phone
            union all select contact_id, email from contact_email
          ) k join contact c on c.id = k.contact_id
          where c.deleted_at is null and c.merged_into_id is null
        `.execute(h.owner)
        return new Set(rows.map((r) => r.key))
      }

      async function expectNothingLost(before: Set<string>, byKey: readonly string[] = []) {
        const after = await live()
        expect([...before].filter((k) => !after.has(k) && !byKey.includes(k))).toEqual([])
      }

      describe.each(['phones', 'emails'] as const)('%s', (field) => {
        const of = KEYS[field]

        it.each([true, false])(
          'прежнему контакту номер не вернуть (правка человека, корзина) — у нового он остаётся, причина у обоих в предпросмотре и отчёте; порядок id: %s',
          async (asc) => {
            const key = await newKey()
            const [edited, trashed] = [await pairOf(asc), await pairOf(asc)]
            const from = started()
            for (const { giver, taker } of [edited, trashed]) {
              await set(key, giver.contact, field, [])
              await set(key, taker.contact, field, [of(giver.n, 2), of(taker.n, 7)])
            }
            await set(admin, edited.giver.contact, field, [of(edited.giver.n, 5)])
            await sql`
              update contact set deleted_at = now() where id = ${trashed.giver.contact}
            `.execute(h.owner)
            const before = await live()

            const counts = await preview(key, from)
            const done = await undo(key, from)

            const expected = [
              [edited, field, { reason: 'CHANGED_AFTER' }],
              [trashed, null, { reason: 'TRASHED_AFTER' }],
            ] as const
            for (const [{ giver, taker }, item, reason] of expected) {
              expect(await keysOf(taker.contact, field)).toEqual([of(giver.n, 2), of(taker.n, 7)])
              for (const rows of [counts.changes?.rows ?? [], done.items]) {
                expect(itemOf(rows, taker.contact, field)).toMatchObject(kept)
                expect(itemOf(rows, giver.contact, item)).toMatchObject(reason)
              }
            }
            expect(await keysOf(edited.giver.contact, field)).toEqual([of(edited.giver.n, 5)])
            await expectNothingLost(before)
          },
        )

        it.each([true, false])(
          'база отказала прежнему контакту посреди отмены — номер остался у нового, причина у обоих; порция по одной записи; порядок id: %s',
          async (asc) => {
            const key = await newKey()
            const { giver, taker } = await pairOf(asc)
            const from = started()
            await set(key, giver.contact, field, [])
            await set(key, taker.contact, field, [of(giver.n, 2)])
            const job = await start(key, from)
            const before = await live()
            await sql`
              create function test_refuse_contact() returns trigger language plpgsql as $$
              begin raise exception 'тест' using errcode = '23514'; end $$
            `.execute(h.owner)
            await sql`
              create trigger test_refuse_contact before update on contact for each row
              when (old.id = ${sql.lit(giver.contact)}::uuid)
              execute function test_refuse_contact()
            `.execute(h.owner)
            let done: UndoProgress
            try {
              done = await run(job, 1)
            } finally {
              await sql`drop function test_refuse_contact() cascade`.execute(h.owner)
            }
            expect(itemOf(done.items, giver.contact, null)).toMatchObject(refused('DB_23514'))
            expect(itemOf(done.items, taker.contact, field)).toMatchObject(kept)
            expect(done.items).toHaveLength(2)
            expect(await keysOf(taker.contact, field)).toEqual([of(giver.n, 2)])
            await expectNothingLost(before)
          },
        )

        it('по цепочке: первому не вернуть — номера остаются у обоих следующих; контакт, созданный ключом с этим номером, не уходит в корзину; номер самого ключа убран', async () => {
          const key = await newKey()
          const [first, second, third, donor, own] = [
            await seed(),
            await seed(),
            await seed(),
            await seed(),
            await seed(),
          ]
          const from = started()
          await set(key, first.contact, field, [])
          await set(key, second.contact, field, [of(first.n, 2)])
          await set(key, third.contact, field, [of(second.n, 2)])
          await set(key, donor.contact, field, [])
          const created = await json<ContactView>(
            await key.call(app, 'POST', '/v1/contacts', {
              body: { firstName: 'Марія', [field]: [of(donor.n, 2)] },
            }),
            201,
          )
          await set(key, own.contact, field, [of(own.n, 8)])
          await set(admin, first.contact, field, [of(first.n, 5)])
          await set(admin, donor.contact, field, [of(donor.n, 5)])
          const before = await live()

          const counts = await preview(key, from)
          const done = await undo(key, from)

          expect(await keysOf(second.contact, field)).toEqual([of(first.n, 2)])
          expect(await keysOf(third.contact, field)).toEqual([of(second.n, 2)])
          expect((await row('contact', created.id)).deleted_at).toBeNull()
          for (const rows of [counts.changes?.rows ?? [], done.items]) {
            expect(itemOf(rows, second.contact, field)).toMatchObject(kept)
            expect(itemOf(rows, third.contact, field)).toMatchObject(kept)
            expect(itemOf(rows, created.id, null)).toMatchObject(kept)
          }
          expect(await keysOf(own.contact, field)).toEqual([of(own.n, 2), of(own.n, 1)])
          await expectNothingLost(before, [of(own.n, 8)])
        })
      })

      it('прежний телефон есть и у третьего контакта — номера вернулись прежнему, у третьего он тоже остался', async () => {
        const key = await newKey()
        const { giver, taker } = await pairOf(true)
        const other = await seed()
        const from = started()
        await set(key, giver.contact, 'phones', [])
        await set(key, taker.contact, 'phones', [phone(giver.n, 2)])
        await set(admin, other.contact, 'phones', [phone(giver.n, 1)])
        const before = await live()
        const done = await undo(key, from)
        expect(done.counts.fields).toEqual({ reverted: 2, skipped: 0 })
        for (const { contact, n } of [giver, taker]) {
          expect(await keysOf(contact, 'phones')).toEqual([phone(n, 2), phone(n, 1)])
        }
        expect(await keysOf(other.contact, 'phones')).toEqual([phone(giver.n, 1)])
        await expectNothingLost(before)
      })

      it('один телефон был у двух контактов ещё до ключа — вернулся обоим', async () => {
        const key = await newKey()
        const { giver: first, taker: second } = await pairOf(true)
        await h.owner
          .insertInto('contact_phone')
          .values({
            project_id: project,
            contact_id: second.contact,
            ...phoneRow(phone(first.n, 2)),
            is_primary: false,
          })
          .execute()
        const from = started()
        for (const { contact } of [first, second]) {
          await patch(key, 'contact', contact, { firstName: 'Збій', phones: [] })
        }
        const done = await undo(key, from)
        expect(done.counts.fields).toEqual({ reverted: 4, skipped: 0 })
        expect(await keysOf(first.contact, 'phones')).toEqual([
          phone(first.n, 2),
          phone(first.n, 1),
        ])
        expect(await keysOf(second.contact, 'phones')).toEqual([
          phone(second.n, 2),
          ...[phone(first.n, 2), phone(second.n, 1)].sort(),
        ])
        expect((await row('contact', second.contact)).first_name).toBe('Олена')
      })

      describe('номер был общий: у мужа и жены', () => {
        /**
         * Номер `n` мужа есть и у жены, записан иначе. Ключ забирает его у мужа и ставит контакту Б —
         * живому или созданному тем же ключом.
         */
        async function moved(target: 'живой' | 'созданный', fromWife = false) {
          const key = await newKey()
          const { giver: husband, taker } = await pairOf(true)
          const wife = await seed()
          const shared = phone(husband.n, 2)
          const local = shared.replace('+38', '')
          await set(admin, wife.contact, 'phones', [local, phone(wife.n, 1)])
          const from = started()
          await set(key, husband.contact, 'phones', [phone(husband.n, 1)])
          if (fromWife) await set(key, wife.contact, 'phones', [phone(wife.n, 1)])
          let to = taker.contact
          if (target === 'живой') await set(key, to, 'phones', [shared])
          else {
            const created = await json<ContactView>(
              await key.call(app, 'POST', '/v1/contacts', {
                body: { firstName: 'Марія', phones: [shared] },
              }),
              201,
            )
            to = created.id
          }
          return { key, from, husband, wife, taker, to, shared, local }
        }

        it.each(['живой', 'созданный'] as const)(
          'мужу номер не вернуть (правка человека) — у Б (%s) он остаётся, причина в предпросмотре и отчёте; номер жены мужу его не возвращает',
          async (target) => {
            const { key, from, husband, wife, to, shared, local } = await moved(target)
            await set(admin, husband.contact, 'phones', [phone(husband.n, 5)])

            const counts = await preview(key, from)
            const done = await undo(key, from)

            const field = target === 'живой' ? 'phones' : null
            for (const rows of [counts.changes?.rows ?? [], done.items]) {
              expect(itemOf(rows, to, field)).toMatchObject(kept)
              expect(itemOf(rows, husband.contact, 'phones')).toMatchObject({
                reason: 'CHANGED_AFTER',
              })
            }
            expect(await keysOf(to, 'phones')).toEqual([shared])
            expect((await row('contact', to)).deleted_at).toBeNull()
            expect(await keysOf(husband.contact, 'phones')).toEqual([phone(husband.n, 5)])
            expect(await keysOf(wife.contact, 'phones')).toEqual([local, phone(wife.n, 1)])
          },
        )

        it('ключ забрал номер у обоих, вернуть можно только жене — у Б он остаётся', async () => {
          const { key, from, husband, wife, to, shared, local } = await moved('живой', true)
          await set(admin, husband.contact, 'phones', [phone(husband.n, 5)])
          const done = await undo(key, from)
          expect(itemOf(done.items, to, 'phones')).toMatchObject(kept)
          expect(await keysOf(to, 'phones')).toEqual([shared])
          expect(await keysOf(wife.contact, 'phones')).toEqual([local, phone(wife.n, 1)])
        })

        it.each(['отмена', 'человек'] as const)(
          'мужу номер вернул(а) %s — у Б он убран, у жены остался',
          async (who) => {
            const { key, from, husband, wife, taker, shared, local } = await moved('живой')
            if (who === 'человек') await set(admin, husband.contact, 'phones', [shared])
            await undo(key, from)
            expect(await keysOf(husband.contact, 'phones')).toContain(shared)
            expect(await keysOf(taker.contact, 'phones')).toEqual([
              phone(taker.n, 2),
              phone(taker.n, 1),
            ])
            expect(await keysOf(wife.contact, 'phones')).toEqual([local, phone(wife.n, 1)])
          },
        )
      })

      it('email теперь есть и у третьего контакта — у нового он убран: пропасть ему негде', async () => {
        const key = await newKey()
        const { giver, taker } = await pairOf(true)
        const other = await seed()
        const from = started()
        await set(key, giver.contact, 'emails', [])
        await set(key, taker.contact, 'emails', [email(giver.n, 2)])
        await set(admin, giver.contact, 'emails', [email(giver.n, 5)])
        await set(admin, other.contact, 'emails', [email(giver.n, 2)])
        const before = await live()
        await undo(key, from)
        expect(await keysOf(taker.contact, 'emails')).toEqual([
          email(taker.n, 2),
          email(taker.n, 1),
        ])
        await expectNothingLost(before)
      })

      it.each([true, false])(
        'email вернулся прежнему контакту без отметки «возможный дубль» и без события — перенос, обмен и телефон навстречу; порядок id: %s',
        async (asc) => {
          const key = await newKey()
          const [moved, swapped, crossed] = [
            await pairOf(asc),
            await pairOf(asc),
            await pairOf(asc),
          ]
          const from = started()
          await set(key, moved.giver.contact, 'emails', [])
          await set(key, moved.taker.contact, 'emails', [email(moved.giver.n, 2)])
          await set(key, swapped.giver.contact, 'emails', [])
          await set(key, swapped.taker.contact, 'emails', [email(swapped.giver.n, 2)])
          await set(key, swapped.giver.contact, 'emails', [email(swapped.taker.n, 2)])
          // Email — в одну сторону, телефон — в другую.
          await set(key, crossed.giver.contact, 'emails', [])
          await set(key, crossed.taker.contact, 'emails', [email(crossed.giver.n, 2)])
          await set(key, crossed.taker.contact, 'phones', [])
          await set(key, crossed.giver.contact, 'phones', [phone(crossed.taker.n, 2)])

          const done = await undo(key, from)

          expect(done.counts.fields.skipped).toBe(0)
          for (const { giver, taker } of [moved, swapped, crossed]) {
            for (const { contact, n } of [giver, taker]) {
              expect(await keysOf(contact, 'emails')).toEqual([email(n, 2), email(n, 1)])
              expect(await keysOf(contact, 'phones')).toEqual([phone(n, 2), phone(n, 1)])
              expect(await row('contact', contact)).toMatchObject({
                possible_duplicate: false,
                possible_duplicate_of: null,
              })
              const events = await h.owner
                .selectFrom('webhook_event')
                .select('id')
                .where('type', '=', 'contact.possible_duplicate')
                .where('entity_id', '=', contact)
                .execute()
              expect(events).toEqual([])
            }
          }
        },
      )
    })

    it('номер потом записали другому контакту — номер вернулся и остался у другого; отчёт другого контакта не называет', async () => {
      const key = await newKey()
      const [mine, other] = [await seed(), await seed()]
      const from = started()
      await patch(key, 'contact', mine.contact, { firstName: 'Збій', phones: [phone(mine.n, 1)] })
      await patch(admin, 'contact', other.contact, {
        firstName: 'Марія',
        phones: [phone(mine.n, 2)],
      })

      const counts = await preview(key, from)
      const done = await undo(key, from)

      expect(done.counts.fields).toEqual({ reverted: 2, skipped: 0 })
      expect(JSON.stringify([counts, done])).not.toMatch(new RegExp(`${other.contact}|Марія`))
      expect(await keysOf(mine.contact, 'phones')).toEqual([phone(mine.n, 2), phone(mine.n, 1)])
      expect(await keysOf(other.contact, 'phones')).toEqual([phone(mine.n, 2)])
      expect((await row('contact', mine.contact)).first_name).toBe('Олена')
    })

    it('email потом появился у другого контакта — вернулся с отметкой «возможный дубль», как при правке; поиск дублей поставлен', async () => {
      const key = await newKey()
      const [mine, other] = [await seed(), await seed()]
      const from = started()
      await patch(key, 'contact', mine.contact, { emails: [email(mine.n, 3)] })
      await patch(admin, 'contact', other.contact, { emails: [email(mine.n, 2)] })
      await sql`delete from pgboss.job where name = ${DUPLICATE_SCAN_QUEUE}`.execute(h.owner)
      await undo(key, from)
      expect(await keysOf(mine.contact, 'emails')).toEqual([email(mine.n, 2), email(mine.n, 1)])
      expect(await row('contact', mine.contact)).toMatchObject({
        possible_duplicate: true,
        possible_duplicate_of: other.contact,
      })
      const jobs = await sql<{ id: string }>`
        select data ->> 'id' as id from pgboss.job where name = ${DUPLICATE_SCAN_QUEUE}
      `.execute(h.owner)
      expect(jobs.rows).toEqual([{ id: mine.contact }])
    })
  })

  describe('свои поля', () => {
    it('поле в архиве, удалено или меняет тип, вариант списка в архиве, поле стало обязательным — причина на каждом; остальные поля вернулись', async () => {
      const key = await newKey()
      const list = (code: string) =>
        createField('deal', code, 'single_option', {
          options: [{ nameUk: 'Старий' }, { nameUk: 'Новий' }],
        })
      const archived = await createField('deal', 'was_archived', 'text')
      const deleted = await createField('deal', 'was_deleted', 'text')
      const purged = await createField('deal', 'was_purged', 'text')
      const converting = await createField('deal', 'was_converting', 'text')
      const required = await createField('deal', 'needed', 'text')
      const [gone, kept] = [await list('gone'), await list('kept')]
      const option = (field: FieldDefinitionSummary, index: number) =>
        field.options[index]?.id ?? ''
      const { deal } = await seed()
      await patch(admin, 'deal', deal, {
        custom: {
          was_archived: 'А',
          was_deleted: 'Б',
          was_purged: 'В',
          was_converting: 'Г',
          gone: option(gone, 0),
          kept: option(kept, 0),
        },
      })
      const from = started()
      const byKey = {
        was_archived: 'Збій',
        was_deleted: 'Збій',
        was_purged: 'Збій',
        was_converting: 'Збій',
        needed: 'Збій',
        gone: option(gone, 1),
        kept: option(kept, 1),
      }
      await patch(key, 'deal', deal, { title: 'Збій', custom: byKey })
      await call('POST', `/fields/${archived.id}/archive`)
      // Окончательно поле удаляют не раньше чем через 30 дней в архиве.
      await sql`
        update field_definition set archived_at = now() - interval '31 days'
        where id in (${deleted.id}, ${purged.id})
      `.execute(h.owner)
      await sql`
        update field_definition set purge_requested_at = now() where id = ${deleted.id}
      `.execute(h.owner)
      await sql`update deal set custom = custom - 'was_purged' where id = ${deal}`.execute(h.owner)
      await sql`delete from field_definition where id = ${purged.id}`.execute(h.owner)
      await sql`
        update field_definition set converting_to = 'number' where id = ${converting.id}
      `.execute(h.owner)
      await call('PUT', `/fields/${gone.id}/options/${option(gone, 0)}`, { archived: true })
      await call('PUT', `/fields/${required.id}`, { required: { mode: 'always' } })

      const counts = await preview(key, from)
      const done = await undo(key, from)

      const reasons = {
        was_archived: 'CUSTOM_FIELD_UNKNOWN',
        was_deleted: 'CUSTOM_FIELD_UNKNOWN',
        was_purged: 'CUSTOM_FIELD_UNKNOWN',
        was_converting: 'CUSTOM_FIELD_CONVERTING',
        gone: 'CUSTOM_FIELD_INVALID',
        needed: 'REQUIRED_FIELDS_MISSING',
      }
      for (const [code, detail] of Object.entries(reasons)) {
        const field = `custom.${code}`
        expect(changeOf(counts, deal, field), code).toMatchObject({
          ...refused(detail),
          change: null,
        })
        expect(itemOf(done.items, deal, field), code).toMatchObject(refused(detail))
      }
      expect(itemOf(done.items, deal, 'custom.kept')).toMatchObject(reverted)
      const record = await row('deal', deal)
      expect(record.title).toBe('Курс для Олени')
      expect(record.custom).toEqual({
        fee: { amount: 100.5, currency: 'EUR' },
        was_archived: 'Збій',
        was_deleted: 'Збій',
        was_converting: 'Збій',
        needed: 'Збій',
        gone: option(gone, 1),
        kept: option(kept, 0),
      })
      // Обязательное поле мешает правкам других тестов: снять.
      await call('PUT', `/fields/${required.id}`, { required: { mode: 'none' } })
    })

    it('поле было пустым — снова пустое; прежнего значения в истории нет — «не скасовується»', async () => {
      await createField('contact', 'hobby', 'text')
      const key = await newKey()
      const [empty, lost] = [(await seed()).contact, (await seed()).contact]
      const from = started()
      for (const id of [empty, lost]) await patch(key, 'contact', id, { custom: { hobby: 'Збій' } })
      await sql`update change_log set before = null where entity_id = ${lost}`.execute(h.owner)
      const done = await undo(key, from)
      expect((await row('contact', empty)).custom).toEqual({ city: 'Вигадане місто' })
      expect(itemOf(done.items, lost, 'custom.hobby')).toMatchObject({ reason: 'NOT_UNDOABLE' })
      expect(await currentOf('contact', lost, 'custom.hobby')).toBe('Збій')
    })

    it('значение записали мимо истории (смена типа, синхронизация) — «змінено пізніше» без автора', async () => {
      const key = await newKey()
      const { contact } = await seed()
      const from = started()
      await patch(key, 'contact', contact, { custom: { city: 'Збій' } })
      await sql`
        update contact set custom = custom || '{"city": "Із синхронізації"}' where id = ${contact}
      `.execute(h.owner)
      const done = await undo(key, from)
      expect(itemOf(done.items, contact, 'custom.city')).toMatchObject({
        reason: 'CHANGED_AFTER',
        laterEdit: null,
      })
      expect(await currentOf('contact', contact, 'custom.city')).toBe('Із синхронізації')
    })
  })

  describe('дата закрытия и итог сделки', () => {
    it('у открытой и у закрытой сделки возвращается только «дата закрытия»; итог и дата выигрыша — как есть, «не скасовується»', async () => {
      const key = await newKey()
      const [open, won, wonByKey] = [(await seed()).deal, (await seed()).deal, (await seed()).deal]
      const from = started()
      for (const id of [open, won, wonByKey]) {
        await patch(key, 'deal', id, { expectedCloseDate: '2027-03-01' })
      }
      await call('POST', `/deals/${won}/win`, {})
      await json(await key.call(app, 'POST', `/v1/deals/${wonByKey}/win`, { body: {} }))
      const before = await row('deal', wonByKey)

      const done = await undo(key, from)

      for (const id of [open, won, wonByKey]) {
        expect(await currentOf('deal', id, 'expectedCloseDate')).toBe('2027-01-15')
      }
      expect(await row('deal', open)).toMatchObject({ status: 'open', won_at: null })
      expect(await row('deal', won)).toMatchObject({ status: 'won', won_at: expect.any(String) })
      expect(await row('deal', wonByKey)).toMatchObject({ status: 'won', won_at: before.won_at })
      for (const field of ['status', 'wonAt']) {
        expect(itemOf(done.items, wonByKey, field)).toMatchObject({ reason: 'NOT_UNDOABLE' })
      }
    })
  })

  describe('даты выигрыша и проигрыша', () => {
    const [WAS, BY_KEY, BY_HUMAN] = [
      '2026-06-01T09:00:00.000Z',
      '2026-07-01T09:00:00.000Z',
      '2026-08-01T09:00:00.000Z',
    ]

    it('правка ключа возвращается, позднюю правку человека откат не трогает; сделка остаётся закрытой', async () => {
      for (const [action, field, status] of [
        ['win', 'wonAt', 'won'],
        ['lose', 'lostAt', 'lost'],
      ] as const) {
        const key = await newKey()
        const [plain, edited] = [(await seed()).deal, (await seed()).deal]
        for (const id of [plain, edited]) {
          await call('POST', `/deals/${id}/${action}`, { [field]: WAS })
        }
        const from = started()
        for (const id of [plain, edited]) await patch(key, 'deal', id, { [field]: BY_KEY })
        await patch(admin, 'deal', edited, { [field]: BY_HUMAN })

        const done = await undo(key, from)

        expect(await currentOf('deal', plain, field)).toBe(WAS)
        expect(await currentOf('deal', edited, field)).toBe(BY_HUMAN)
        expect(itemOf(done.items, plain, field)).toMatchObject(reverted)
        expect(itemOf(done.items, edited, field)).toMatchObject({ reason: 'CHANGED_AFTER' })
        for (const id of [plain, edited]) expect(await row('deal', id)).toMatchObject({ status })
        expect((await historyOf(plain, field)).at(-1)).toMatchObject({ before: BY_KEY, after: WAS })
      }
    })

    it('ключ перевёл выигранную в проигранные — ни статус, ни обе даты не возвращаются', async () => {
      const key = await newKey()
      const { deal } = await seed()
      await call('POST', `/deals/${deal}/win`, { wonAt: WAS })
      const from = started()
      await json(
        await key.call(app, 'POST', `/v1/deals/${deal}/lose`, { body: { lostAt: BY_KEY } }),
      )
      const done = await undo(key, from)
      for (const field of ['status', 'wonAt', 'lostAt']) {
        expect(itemOf(done.items, deal, field)).toMatchObject({ reason: 'NOT_UNDOABLE' })
      }
      expect(await row('deal', deal)).toMatchObject({ status: 'lost', won_at: null })
      expect(await currentOf('deal', deal, 'lostAt')).toBe(BY_KEY)
    })

    it('сделка, которую ключ создал сразу выигранной, уходит в корзину целиком', async () => {
      const key = await newKey()
      const from = started()
      const { id } = await json<{ id: string }>(
        await key.call(app, 'POST', '/v1/deals', {
          body: {
            title: 'Збій',
            pipelineId: pipeline.id,
            status: 'won',
            wonAt: WAS,
            createdAt: WAS,
          },
        }),
        201,
      )
      await undo(key, from)
      expect(await row('deal', id)).toMatchObject({ deleted_at: expect.any(String), status: 'won' })
    })
  })

  describe('организация сделки', () => {
    async function organization(name: string): Promise<string> {
      return (await call<{ id: string }>('POST', '/organizations', { name }, 201)).id
    }

    it('прежняя в корзине или удалена окончательно — один и тот же отказ без названия, организация сделки как есть, название сделки вернулось; не было организации — снова нет', async () => {
      const key = await newKey()
      const [trashed, purged] = [await organization('Перша збійна'), await organization('Друга')]
      const [a, b, none] = [(await seed()).deal, (await seed()).deal, (await seed()).deal]
      await patch(admin, 'deal', a, { organizationId: trashed })
      await patch(admin, 'deal', b, { organizationId: purged })
      await patch(admin, 'deal', none, { organizationId: null })
      const from = started()
      for (const id of [a, b, none]) {
        await patch(key, 'deal', id, { title: 'Збій', organizationId: ORGANIZATIONS[1] })
      }
      await call('DELETE', `/organizations/${trashed}`, undefined, 204)
      await sql`delete from organization where id = ${purged}`.execute(h.owner)

      const counts = await preview(key, from)
      const done = await undo(key, from)

      for (const id of [a, b]) {
        const expected = refused('ORGANIZATION_NOT_FOUND')
        expect(changeOf(counts, id, 'organizationId')).toMatchObject({ ...expected, change: null })
        expect(itemOf(done.items, id, 'organizationId')).toMatchObject(expected)
        expect(await row('deal', id)).toMatchObject({
          title: 'Курс для Олени',
          organization_id: ORGANIZATIONS[1],
        })
      }
      expect(JSON.stringify([counts, done])).not.toContain('Перша збійна')
      expect((await row('deal', none)).organization_id).toBeNull()
    })

    it('прежнюю организацию создал сам ключ — отмена убирает её в корзину, у сделки — организация до ключа', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      const created = await json<{ id: string }>(
        await key.call(app, 'POST', '/v1/organizations', { body: { name: 'Від ключа' } }),
        201,
      )
      await patch(key, 'deal', deal, { organizationId: created.id })
      await undo(key, from)
      expect((await row('deal', deal)).organization_id).toBe(ORGANIZATIONS[0])
      expect((await row('organization', created.id)).deleted_at).not.toBeNull()
    })

    it('владелец организации: вернулся; отключённый участник — причина, организация как есть', async () => {
      const key = await newKey()
      const [member, left] = [await h.signIn('user'), await h.signIn('user')]
      for (const user of [member, left]) await h.addMember(project, user.id, 'manager')
      const [a, b] = [(await seed()).organization, (await seed()).organization]
      await patch(admin, 'organization', a, { ownerId: member.id })
      await patch(admin, 'organization', b, { ownerId: left.id })
      const from = started()
      for (const id of [a, b]) await patch(key, 'organization', id, { ownerId: admin.id })
      await h.owner.deleteFrom('project_member').where('user_id', '=', left.id).execute()
      const done = await undo(key, from)
      expect((await row('organization', a)).owner_id).toBe(member.id)
      expect(itemOf(done.items, b, 'ownerId')).toMatchObject(refused('OWNER_NOT_MEMBER'))
      expect((await row('organization', b)).owner_id).toBe(admin.id)
    })
  })

  // Тикет crm-deals/20.
  describe('основной контакт сделки', () => {
    const contact = async (name: string) =>
      (await call<{ id: string }>('POST', '/contacts', { firstName: name }, 201)).id

    it('прежний в корзине или уже участник — причина, контакт как есть; прежде контакта не было — снова нет', async () => {
      const key = await newKey()
      const [trashed, participant] = [await contact('Кошик'), await contact('Учасник')]
      const [a, b, none] = [(await seed()).deal, (await seed()).deal, (await seed()).deal]
      await patch(admin, 'deal', a, { primaryContactId: trashed })
      await patch(admin, 'deal', b, { primaryContactId: participant })
      await patch(admin, 'deal', none, { primaryContactId: null })
      const from = started()
      for (const id of [a, b, none]) {
        await patch(key, 'deal', id, { primaryContactId: CONTACTS[1] })
      }
      await call('DELETE', `/contacts/${trashed}`, undefined, 204)
      await call('POST', `/deals/${b}/participants`, { contactId: participant }, 201)

      const done = await undo(key, from)

      expect(itemOf(done.items, a, 'primaryContactId')).toMatchObject(refused('CONTACT_NOT_FOUND'))
      expect(itemOf(done.items, b, 'primaryContactId')).toMatchObject(
        refused('CONTACT_IS_PARTICIPANT'),
      )
      expect(itemOf(done.items, none, 'primaryContactId')).toMatchObject(reverted)
      for (const id of [a, b]) expect((await row('deal', id)).primary_contact_id).toBe(CONTACTS[1])
      expect((await row('deal', none)).primary_contact_id).toBeNull()
    })

    it('контакт создал сам ключ: отмена убирает его в корзину без вопроса, у сделки ключа — прежний контакт, чужая сделка остаётся без контакта', async () => {
      const key = await newKey()
      const [mine, people] = [(await seed()).deal, (await seed()).deal]
      const from = started()
      const created = await json<{ id: string }>(
        await key.call(app, 'POST', '/v1/contacts', { body: { firstName: 'Від ключа' } }),
        201,
      )
      await patch(key, 'deal', mine, { primaryContactId: created.id })
      // Человек сам поставил этот контакт в другую сделку.
      await patch(admin, 'deal', people, { primaryContactId: created.id })

      await undo(key, from)

      expect((await row('contact', created.id)).deleted_at).not.toBeNull()
      expect((await row('deal', mine)).primary_contact_id).toBe(CONTACTS[0])
      expect(await row('deal', people)).toMatchObject({
        primary_contact_id: null,
        trashed_contact_id: created.id,
        deleted_at: null,
      })
    })
  })

  // Тикет 16, пункт 10: одно правило для всех полей.
  describe('человек правил между двумя изменениями ключа — его правка цела', () => {
    const conflict = () => ({
      outcome: 'skipped',
      reason: 'CHANGED_AFTER',
      laterEdit: expect.objectContaining({ actorId: admin.id, apiKeyId: null }),
    })

    it('этап, ответственный и архив сделки', async () => {
      const key = await newKey()
      const [member, second] = [await h.signIn('user'), await h.signIn('user')]
      for (const user of [member, second]) await h.addMember(project, user.id, 'manager')
      const [stage, owner, archive, free] = [
        (await seed()).deal,
        (await seed()).deal,
        (await seed()).deal,
        (await seed()).deal,
      ]
      const act = async (who: KeyClient | SignedInUser, id: string, path: string, body = {}) =>
        json(await who.call(app, 'POST', `/v1/deals/${id}/${path}`, { project, body }))
      const move = (who: KeyClient | SignedInUser, id: string, index: number) =>
        act(who, id, 'stage', { stageId: pipeline.stages[index] })
      const back = (await seed()).deal
      const rearchived = (await seed()).deal
      await act(admin, rearchived, 'archive')
      const from = started()
      // Человек вернул то, что было до ключа, — не конфликт.
      await move(key, back, 1)
      await move(admin, back, 0)
      await move(key, back, 2)
      await act(key, back, 'archive')
      await act(admin, back, 'unarchive')
      await act(key, back, 'archive')
      // Сделка была в архиве, и человек снова положил её туда: время другое, состояние то же.
      await act(key, rearchived, 'unarchive')
      await act(admin, rearchived, 'archive')
      await act(key, rearchived, 'unarchive')
      await move(key, stage, 1)
      await move(admin, stage, 2)
      await move(key, stage, 1)
      await act(key, owner, 'owner', { ownerId: second.id })
      await act(admin, owner, 'owner', { ownerId: member.id })
      await act(key, owner, 'owner', { ownerId: second.id })
      await act(admin, archive, 'archive')
      await act(key, archive, 'unarchive')
      await act(admin, archive, 'archive')
      await act(admin, archive, 'unarchive')
      await act(key, archive, 'archive')
      // Правки человека между изменениями ключа нет — поля возвращаются, как раньше.
      await move(key, free, 1)
      await move(key, free, 2)
      await act(key, free, 'archive')

      const done = await undo(key, from)

      expect(itemOf(done.items, stage, 'stageId')).toMatchObject(conflict())
      expect((await row('deal', stage)).stage_id).toBe(pipeline.stages[1])
      expect(itemOf(done.items, owner, 'ownerId')).toMatchObject(conflict())
      expect((await row('deal', owner)).owner_id).toBe(second.id)
      expect(itemOf(done.items, archive, 'archivedAt')).toMatchObject(conflict())
      expect((await row('deal', archive)).archived_at).not.toBeNull()
      for (const id of [free, back]) {
        expect(await row('deal', id)).toMatchObject({
          stage_id: pipeline.stages[0],
          archived_at: null,
        })
      }
      expect(itemOf(done.items, rearchived, 'archivedAt')).toMatchObject(reverted)
      expect((await row('deal', rearchived)).archived_at).not.toBeNull()
    })

    it('текст заметки; удалённая ключом ещё раз после возврата из корзины — снова не в корзине и с прежним текстом; удалённая позже периода — в корзине, отчёт говорит об этом и называет её сделку', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const note = async (who: 'PATCH' | 'DELETE', id: string, text?: string) => {
        const res = await key.call(app, who, `/v1/deals/${deal}/notes/${id}`, {
          ...(text === undefined ? {} : { body: { text } }),
        })
        expect(res.ok, await res.text()).toBe(true)
      }
      const create = async () =>
        (
          await json<{ id: string }>(
            await key.call(app, 'POST', `/v1/deals/${deal}/notes`, { body: { text: 'До' } }),
            201,
          )
        ).id
      const [edited, trashed, binned] = [await create(), await create(), await create()]
      await pause()
      const from = new Date()
      await pause()
      await note('PATCH', edited, 'Збій 1')
      // Чужую заметку по сессии не правят (notes.ts): правка человека — строкой истории.
      const before = String((await row('note', edited)).text)
      await withProject(h.appDb, project, async (trx) => {
        await trx.updateTable('note').set({ text: 'Людина' }).where('id', '=', edited).execute()
        await recordChanges(
          { db: trx, projectId: project, actorId: admin.id },
          { type: 'note', id: edited },
          [{ field: 'text', before, after: 'Людина' }],
        )
      })
      await note('PATCH', edited, 'Збій 2')
      await note('PATCH', trashed, 'Збій')
      await note('DELETE', trashed)
      await call('POST', `/deals/${deal}/notes/${trashed}/restore`)
      await note('DELETE', trashed)
      await note('PATCH', binned, 'Збій')
      await pause()
      const to = new Date()
      await pause()
      await note('DELETE', binned)

      const done = await undo(key, from, to)

      expect(itemOf(done.items, edited, 'text')).toMatchObject(conflict())
      expect((await row('note', edited)).text).toContain('Збій 2')
      expect(itemOf(done.items, trashed, 'deletedAt')).toMatchObject(reverted)
      expect(await row('note', trashed)).toMatchObject({
        deleted_at: null,
        text: expect.stringContaining('До'),
      })
      expect((await row('note', binned)).deleted_at).toEqual(expect.any(String))
      const item = itemOf(done.items, binned, null) as UndoReportRow
      expect(item).toMatchObject({
        reason: 'TRASHED_AFTER',
        trash: { parent: { entityType: 'deal', entityId: deal, title: 'Курс для Олени' } },
      })
      expect(done.items.filter((i) => 'trash' in i)).toEqual([item])
    })

    it('в корзине: сделка — со своим названием; кто записи не видит, того отчёт в корзину не посылает', async () => {
      const key = await newKey()
      const { deal, contact, organization } = await seed()
      const from = started()
      await patch(key, 'deal', deal, { title: 'Збій' })
      await patch(key, 'contact', contact, { firstName: 'Збій' })
      await patch(key, 'organization', organization, { name: 'Збій' })
      for (const [table, id] of [
        ['deal', deal],
        ['contact', contact],
        ['organization', organization],
      ] as const) {
        await sql`update ${sql.table(table)} set deleted_at = now() where id = ${id}`.execute(
          h.owner,
        )
      }
      // Администратор, у которого после отмены отняли роль: сделок он больше не видит.
      const second = await h.signIn('user')
      await h.addMember(project, second.id, 'admin')
      const job = await json<UndoStarted>(await undoCall(key, from, later(), 'undo', second), 202)
      const done = await run(job)
      for (const id of [deal, contact, organization]) {
        expect(itemOf(done.items, id, null)).toMatchObject({
          reason: 'TRASHED_AFTER',
          title: 'Збій',
          trash: { parent: null },
        })
      }
      const permissions = fullPermissions()
      permissions.actions.deals = []
      await h.owner
        .updateTable('project_member')
        .set({ role_id: await createRole(h, project, permissions) })
        .where('user_id', '=', second.id)
        .execute()
      const seen = await report(job.undoId, second)
      expect(itemOf(seen.items, deal, null)).not.toHaveProperty('trash')
      expect(itemOf(seen.items, contact, null)).toHaveProperty('trash')
    })
  })

  describe('чужое и скрытое не раскрыто', () => {
    /** Операция `actorId`, которая сменила поля сделки: её предпросмотр и отчёт видит не администратор. */
    async function bulkEdit(actorId: string, deal: string, changes: FieldChange[]) {
      const id = randomUUID()
      const job = await h.owner
        .insertInto('bulk_job')
        .values({
          project_id: project,
          initiator_id: actorId,
          action: 'deals.archive',
          selection: JSON.stringify({ ids: [] }),
          status: 'done',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await withProject(h.appDb, project, async (trx) => {
        await describeOperation(trx, { kind: 'bulk', id, bulkJobId: job.id, actorId })
        for (const { field, after } of changes) {
          await (field === 'organizationId'
            ? sql`update deal set organization_id = ${after} where id = ${deal}`
            : sql`
                update deal set custom = custom || ${JSON.stringify({
                  [field.slice('custom.'.length)]: after,
                })}::jsonb
                where id = ${deal}
              `
          ).execute(trx)
        }
        await recordChanges(
          { db: trx, projectId: project, actorId },
          { type: 'deal', id: deal },
          changes,
        )
        await closeOperation(trx, { id })
      })
      return id
    }

    it('скрытое ролью своё поле и организация без права «смотреть»: ни кода, ни значений, ни автора правки — в предпросмотре и отчёте; сами поля не тронуты; администратор видит', async () => {
      const groupId = await groupOf('deal', 'Закрита')
      await createField('deal', 'margin', 'text', { groupId })
      await createField('deal', 'later', 'text', { groupId })
      await createField('deal', 'open', 'text')
      const permissions = fullPermissions()
      permissions.fieldGroups = { [groupId]: 'hidden' }
      permissions.actions.organizations = []
      const user = await h.signIn('user')
      await h.owner
        .insertInto('project_member')
        .values({
          project_id: project,
          user_id: user.id,
          role_id: await createRole(h, project, permissions),
        })
        .execute()
      const { deal } = await seed()
      await patch(admin, 'deal', deal, {
        custom: { margin: 'Таємниця-1', later: 'Таємниця-1', open: 'Видно-1' },
      })
      const operation = await bulkEdit(user.id, deal, [
        { field: 'custom.margin', before: 'Таємниця-1', after: 'Таємниця-2' },
        { field: 'custom.later', before: 'Таємниця-1', after: 'Таємниця-2' },
        { field: 'custom.open', before: 'Видно-1', after: 'Видно-2' },
        { field: 'organizationId', before: ORGANIZATIONS[0], after: ORGANIZATIONS[1] },
      ])
      await patch(admin, 'deal', deal, { custom: { later: 'Таємниця-3' } })
      // До операции организации не было: поле вернётся, но нынешняя организация не названа.
      const bare = (await seed()).deal
      const cleared = await bulkEdit(user.id, bare, [
        { field: 'organizationId', before: null, after: ORGANIZATIONS[1] },
      ])
      const emptied = await json<UndoPreview>(
        await user.call(app, 'POST', `/v1/history/operations/${cleared}/undo/preview`, { project }),
      )
      expect(changeOf(emptied, bare, 'organizationId')).toMatchObject({ ...reverted, change: null })
      expect(JSON.stringify(emptied)).not.toContain(ORGANIZATIONS[1])

      const path = `/v1/history/operations/${operation}/undo`
      const counts = await json<UndoPreview>(
        await user.call(app, 'POST', `${path}/preview`, { project }),
      )
      const job = await json<UndoStarted>(await user.call(app, 'POST', path, { project }), 202)
      const seenByAdmin = await run(job)
      const seen = await report(job.undoId, user)

      const secret = new RegExp(`Таємниця|margin|later"|Організація|${ORGANIZATIONS[0].slice(-4)}`)
      expect(JSON.stringify([counts.changes, seen.items])).not.toMatch(secret)
      expect(changeOf(counts, deal, 'custom.open').change).toEqual({
        from: 'Видно-2',
        to: 'Видно-1',
      })
      expect(changeOf(counts, deal, 'organizationId').change).toBeNull()
      for (const items of [counts.changes?.rows ?? [], seen.items]) {
        const hidden = items.filter((item) => item.field === 'custom')
        expect(hidden).toHaveLength(2)
        for (const item of hidden) {
          expect(item).toMatchObject({ outcome: 'skipped', detail: null, laterEdit: null })
        }
      }
      expect(itemOf(seenByAdmin.items, deal, 'custom.margin')).toMatchObject(
        refused('CUSTOM_FIELD_UNKNOWN'),
      )
      expect(await row('deal', deal)).toMatchObject({
        organization_id: ORGANIZATIONS[1],
        custom: { margin: 'Таємниця-2', later: 'Таємниця-3', open: 'Видно-1' },
      })
    })
  })

  describe('одновременные изменения', () => {
    /** Ждать, пока чей-то запрос не встанет в ожидание блокировки. */
    async function waitForLock(): Promise<void> {
      for (let i = 0; i < 500; i++) {
        const { rows } = await sql<{ n: number }>`
          select count(*)::int as n from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()
        `.execute(h.owner)
        if ((rows[0]?.n ?? 0) > 0) return
        await pause()
      }
      throw new Error('никто не ждёт блокировку')
    }

    it('номер записывают другому контакту, пока отмена идёт: она ждёт номер и возвращает его — он у обоих', async () => {
      const key = await newKey()
      const [mine, other] = [await seed(), await seed()]
      const from = started()
      await patch(key, 'contact', mine.contact, { phones: [phone(mine.n, 1)] })
      const job = await start(key, from)
      let undone: Promise<UndoProgress> | undefined
      await withProject(h.appDb, project, async (trx) => {
        await lockContactKeys({ db: trx, projectId: project }, [phone(mine.n, 2)], [])
        undone = run(job)
        await waitForLock()
        await trx
          .insertInto('contact_phone')
          .values({
            project_id: project,
            contact_id: other.contact,
            ...phoneRow(phone(mine.n, 2)),
            is_primary: false,
          })
          .execute()
      })
      const done = await undone
      expect(done?.counts.fields).toEqual({ reverted: 1, skipped: 0 })
      expect(await keysOf(mine.contact, 'phones')).toEqual([phone(mine.n, 2), phone(mine.n, 1)])
      expect(await keysOf(other.contact, 'phones')).toContain(phone(mine.n, 2))
    })

    it('организацию удаляют: она заблокирована, потом её контакт и сделка — отмена ждёт её, не держа их, и отвечает причиной', async () => {
      const key = await newKey()
      const { deal, contact } = await seed()
      const old = (await call<{ id: string }>('POST', '/organizations', { name: 'Стара' }, 201)).id
      await patch(admin, 'deal', deal, { organizationId: old })
      const from = started()
      await patch(key, 'deal', deal, { title: 'Збій', organizationId: ORGANIZATIONS[1] })
      await patch(key, 'contact', contact, { firstName: 'Збій' })
      const job = await start(key, from)
      let undone: Promise<UndoProgress> | undefined
      await withProject(h.appDb, project, async (trx) => {
        const lock = (table: string, id: string) =>
          sql`select id from ${sql.table(table)} where id = ${id} for update`.execute(trx)
        await lock('organization', old)
        undone = run(job)
        await waitForLock()
        await lock('contact', contact)
        await lock('deal', deal)
        await trx
          .updateTable('organization')
          .set({ deleted_at: new Date() })
          .where('id', '=', old)
          .execute()
      })
      const done = await undone
      expect(itemOf(done?.items ?? [], deal, 'organizationId')).toMatchObject(
        refused('ORGANIZATION_NOT_FOUND'),
      )
      expect((await row('deal', deal)).title).toBe('Курс для Олени')
      expect((await row('contact', contact)).first_name).toBe('Олена')
    })
  })
})
