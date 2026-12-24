import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fullPermissions, type UndoPreview } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../../bulk/runner.ts'
import type { ContactView } from '../../contacts/contacts.ts'
import type { DealView } from '../../deals/store.ts'
import type { FileView } from '../../files/files.ts'
import { localDiskStorage } from '../../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../../testing/api-key.ts'
import { UNDO_REGISTRY } from '../bulk-undo/registry.ts'
import type { UndoProgress } from '../routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../undo/action.ts'
import type { UndoStarted } from '../undo/engine.ts'

// «Скасувати зміни ключа» для действий, которые открыл тикет crm-integrations-api/30: файлы,
// участники и основной контакт, корзина сделок, контактов и организаций, допродажа — в том числе
// когда запись после ключа менял человек. Действия — запросами ключа, отмена — через маршруты и
// исполнитель массовых операций, на настоящем PostgreSQL ролью приложения. У каждого теста свой ключ.
// Имена — выдуманные.

const TABLES = {
  deals: 'deal',
  contacts: 'contact',
  organizations: 'organization',
  files: 'file',
} as const

describe('отмена новых действий ключа', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let root: string
  let admin: SignedInUser
  let project: string
  let role: string
  let pipeline: { id: string; stage: string }
  let actions: BulkActionRegistry
  let counter = 0
  const queued: BulkJobMessage[] = []

  async function createPipeline(isUpsell = false) {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: `u${n}`,
        name: `Воронка ${n}`,
        position: n,
        is_upsell: isUpsell,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, stage: stage.id }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_key_undo_actions')
    root = await mkdtemp(path.join(tmpdir(), 'alpi-key-undo-'))
    actions = new Map([[HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)]])
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      storage: localDiskStorage(root),
      bulk: {
        actions,
        enqueue: async (_trx, message) => {
          queued.push(message)
        },
      },
    })
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Відміна дій')).id
    role = await createRole(h, project, fullPermissions())
    pipeline = await createPipeline()
    await createPipeline(true)
  })

  afterAll(async () => {
    await h?.stop()
    if (root) await rm(root, { recursive: true, force: true })
  })

  const newKey = () => createApiKey(h, admin, project, role)

  async function contact(name = `Клієнт ${++counter}`): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: name, owner_id: admin.id })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function organization(): Promise<string> {
    const { id } = await h.owner
      .insertInto('organization')
      .values({ project_id: project, name: `Організація ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function deal(primary: string | null, values: object = {}): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stage,
        primary_contact_id: primary,
        owner_id: admin.id,
        ...values,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Запрос ключа или администратора; ответ — успех. */
  async function send<T = unknown>(
    who: KeyClient | SignedInUser,
    method: Method,
    url: string,
    body?: unknown,
  ): Promise<T> {
    const res = await who.call(app, method, `/v1${url}`, { project, body })
    const text = await res.text()
    expect(res.status, `${method} ${url}: ${text}`).toBeLessThan(300)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  /** Строки товаров и сумма сделки. */
  async function money(id: string) {
    const { amount } = await h.owner
      .selectFrom('deal')
      .select('amount')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const lines = await h.owner
      .selectFrom('deal_product')
      .select('id')
      .where('deal_id', '=', id)
      .execute()
    return { amount: Number(amount), lines: lines.length }
  }

  async function product(): Promise<string> {
    const { id } = await h.owner
      .insertInto('product')
      .values({ project_id: project, name: `Товар ${++counter}`, price_eur: '50' })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Номера (или email) живых контактов `ids`. */
  async function liveKeys(field: 'phones' | 'emails', ids: string[]): Promise<string[][]> {
    const lists: string[][] = []
    for (const id of ids) {
      if (await inTrash('contacts', id)) continue
      lists.push((await send<ContactView>(admin, 'GET', `/contacts/${id}`))[field])
    }
    return lists
  }

  /** Номера (или email) контакта `id`, в том числе из корзины. */
  async function storedKeys(field: 'phones' | 'emails', id: string): Promise<string[]> {
    if (field === 'phones') {
      const rows = await h.owner
        .selectFrom('contact_phone')
        .select('phone')
        .where('contact_id', '=', id)
        .execute()
      return rows.map((r) => r.phone)
    }
    const rows = await h.owner
      .selectFrom('contact_email')
      .select('email')
      .where('contact_id', '=', id)
      .execute()
    return rows.map((r) => r.email)
  }

  async function upload(key: KeyClient, dealId: string): Promise<string> {
    const res = await app.request(`${ORIGIN}/v1/deals/${dealId}/files?name=a.txt`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        authorization: `Bearer ${key.secret}`,
        'content-type': 'application/octet-stream',
      },
      body: 'вигаданий вміст',
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as FileView).id
  }

  const addLink = (who: KeyClient | SignedInUser, dealId: string) =>
    send<FileView>(who, 'POST', `/deals/${dealId}/files/link`, {
      name: 'Файл',
      url: 'https://files.example.com/a',
    })

  const row = (table: keyof typeof TABLES, id: string) =>
    h.owner
      .selectFrom(TABLES[table])
      .select(['deleted_at', 'deleted_by', 'deleted_by_api_key_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()

  const inTrash = async (table: keyof typeof TABLES, id: string) =>
    (await row(table, id)).deleted_at !== null

  /** Основной контакт и участники сделки. */
  async function people(id: string) {
    const { primary_contact_id } = await h.owner
      .selectFrom('deal')
      .select('primary_contact_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const participants = await h.owner
      .selectFrom('deal_participant')
      .select(['contact_id', 'role'])
      .where('deal_id', '=', id)
      .orderBy('created_at')
      .execute()
    return { primary: primary_contact_id, participants }
  }

  async function answer<T>(res: Response, status: number): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Предпросмотр и отмена всего, что сделал ключ; итоги у обоих одинаковые. */
  async function undo(key: KeyClient): Promise<UndoProgress> {
    const call = (step: 'undo' | 'undo/preview') =>
      admin.call(app, 'POST', `/v1/api-keys/${key.id}/${step}`, {
        project,
        body: {
          from: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          to: new Date(Date.now() + 60_000).toISOString(),
        },
      })
    const { changes: _, ...counts } = await answer<UndoPreview>(await call('undo/preview'), 200)
    const job = await answer<UndoStarted>(await call('undo'), 202)
    const message = queued.find((m) => m.bulkJobId === job.bulkJobId)
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 10 })
    const report = await answer<UndoProgress>(
      await admin.call(app, 'GET', `/v1/history/undos/${job.undoId}?limit=200`, { project }),
      200,
    )
    expect(report.counts).toEqual(counts)
    return report
  }

  /** Итог отмены по записи `id`: поле → «вернулось» или причина. */
  const outcomes = (report: UndoProgress, id: string) =>
    Object.fromEntries(
      report.items
        .filter((item) => item.entityId === id)
        .map((item) => [item.field ?? 'запись', item.detail ?? item.reason ?? item.outcome]),
    )

  describe('файлы', () => {
    it('приложенный файл и ссылка — в корзину, убранный возвращается, возвращённый уходит обратно', async () => {
      const key = await newKey()
      const target = await deal(await contact())
      const removed = await addLink(admin, target)
      const returned = await addLink(admin, target)
      const before = await newKey()
      await send(before, 'DELETE', `/deals/${target}/files/${returned.id}`)

      const file = await upload(key, target)
      const link = await addLink(key, target)
      await send(key, 'DELETE', `/deals/${target}/files/${removed.id}`)
      await send(key, 'POST', `/deals/${target}/files/${returned.id}/restore`)
      const report = await undo(key)

      expect(await row('files', file)).toMatchObject({
        deleted_at: expect.any(Date),
        deleted_by: admin.id,
        deleted_by_api_key_id: null,
      })
      expect(await inTrash('files', link.id)).toBe(true)
      expect(await inTrash('files', removed.id)).toBe(false)
      expect(await inTrash('files', returned.id)).toBe(true)
      expect(outcomes(report, file)).toEqual({ запись: 'reverted' })
      expect(outcomes(report, removed.id)).toEqual({ deletedAt: 'reverted' })
      expect(outcomes(report, returned.id)).toEqual({ deletedAt: 'reverted' })
      // Автор убранного файла — по-прежнему человек, файла ключа — ключ.
      const list = await send<{ data: FileView[] }>(admin, 'GET', `/deals/${target}/files`)
      expect(list.data).toEqual([removed])
    })

    it('файл, который ключ приложил и сам убрал, остаётся в корзине', async () => {
      const key = await newKey()
      const target = await deal(await contact())
      const file = await upload(key, target)
      await send(key, 'DELETE', `/deals/${target}/files/${file}`)
      await undo(key)
      expect(await inTrash('files', file)).toBe(true)
    })

    it('после ключа файл вернул человек, а убрал другой ключ — отмена его не трогает и говорит об этом', async () => {
      const key = await newKey()
      const target = await deal(await contact())
      const link = await addLink(admin, target)
      const url = `/deals/${target}/files/${link.id}`
      await send(key, 'DELETE', url)
      await send(admin, 'POST', `${url}/restore`)
      const other = await newKey()
      await send(other, 'DELETE', url)
      const report = await undo(key)
      expect(outcomes(report, link.id)).toEqual({ запись: 'TRASHED_AFTER' })
      expect(await row('files', link.id)).toMatchObject({ deleted_by_api_key_id: other.id })
    })

    it('файл ключа у сделки, созданной другим ключом: её отмена сделку не убирает', async () => {
      const [key, other] = [await newKey(), await newKey()]
      const created = await send<DealView>(key, 'POST', '/deals', {
        title: 'Від ключа',
        pipelineId: pipeline.id,
        contactId: await contact(),
      })
      await upload(other, created.id)
      const report = await undo(key)
      expect(outcomes(report, created.id)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
      expect(await inTrash('deals', created.id)).toBe(false)
    })
  })

  describe('участники и основной контакт', () => {
    it('добавленный уходит, убранный возвращается с ролью, роль — прежняя', async () => {
      const key = await newKey()
      const [primary, added, removed, renamed] = [
        await contact(),
        await contact(),
        await contact(),
        await contact(),
      ]
      const target = await deal(primary)
      const url = `/deals/${target}/participants`
      await send(admin, 'POST', url, { contactId: removed, role: 'Бухгалтер' })
      await send(admin, 'POST', url, { contactId: renamed, role: 'Керівник' })
      const before = await people(target)

      await send(key, 'POST', url, { contactId: added })
      await send(key, 'DELETE', `${url}/${removed}`)
      await send(key, 'PUT', `${url}/${renamed}`, { role: 'Помилка' })
      const report = await undo(key)

      expect(outcomes(report, target)).toEqual({ participants: 'reverted' })
      const after = await people(target)
      expect(after.primary).toBe(primary)
      expect(new Set(after.participants)).toEqual(new Set(before.participants))
    })

    it('ключ сделал участника основным — оба на прежних местах', async () => {
      const key = await newKey()
      const [primary, participant] = [await contact(), await contact()]
      const target = await deal(primary)
      const url = `/deals/${target}/participants`
      await send(admin, 'POST', url, { contactId: participant, role: 'Партнер' })
      const before = await people(target)
      await send(key, 'DELETE', `${url}/${participant}`)
      await send(key, 'PATCH', `/deals/${target}`, { primaryContactId: participant })
      await send(key, 'POST', url, { contactId: primary })

      const report = await undo(key)
      expect(outcomes(report, target)).toEqual({
        participants: 'reverted',
        primaryContactId: 'reverted',
      })
      expect(await people(target)).toEqual(before)
    })

    it('участников потом менял человек — остаются его правки', async () => {
      const key = await newKey()
      const target = await deal(await contact())
      const url = `/deals/${target}/participants`
      await send(key, 'POST', url, { contactId: await contact() })
      await send(admin, 'POST', url, { contactId: await contact(), role: 'Від людини' })
      const before = await people(target)
      const report = await undo(key)
      expect(outcomes(report, target)).toEqual({ participants: 'CHANGED_AFTER' })
      expect(await people(target)).toEqual(before)
    })

    it('убранный ключом участник сейчас в корзине — не возвращается, отчёт называет причину', async () => {
      const key = await newKey()
      const participant = await contact()
      const target = await deal(await contact())
      const url = `/deals/${target}/participants`
      await send(admin, 'POST', url, { contactId: participant })
      await send(key, 'DELETE', `${url}/${participant}`)
      await send(admin, 'DELETE', `/contacts/${participant}`)
      const report = await undo(key)
      expect(outcomes(report, target)).toEqual({ participants: 'CONTACT_NOT_FOUND' })
      expect((await people(target)).participants).toEqual([])
    })
  })

  describe('корзина', () => {
    it('убранные ключом сделка и организация возвращаются, возвращённые — снова в корзине', async () => {
      const key = await newKey()
      const company = await organization()
      const removed = await deal(await contact(), { organization_id: company })
      const returned = await deal(await contact())
      const returnedCompany = await organization()
      await send(admin, 'DELETE', `/deals/${returned}`)
      await send(admin, 'DELETE', `/organizations/${returnedCompany}`)

      await send(key, 'DELETE', `/deals/${removed}`)
      await send(key, 'DELETE', `/organizations/${company}`)
      await send(key, 'POST', `/deals/${returned}/restore`)
      await send(key, 'POST', `/organizations/${returnedCompany}/restore`)
      const report = await undo(key)

      for (const id of [removed, company, returned, returnedCompany]) {
        expect(outcomes(report, id)).toEqual({ deletedAt: 'reverted' })
      }
      expect(await inTrash('deals', removed)).toBe(false)
      expect(await inTrash('organizations', company)).toBe(false)
      expect(await row('deals', returned)).toMatchObject({ deleted_by: admin.id })
      expect(await row('organizations', returnedCompany)).toMatchObject({ deleted_by: admin.id })
      const view = await send<DealView>(admin, 'GET', `/deals/${removed}`)
      expect(view.organizationId).toBe(company)
    })

    it('контакт убран, сделка оставлена — отмена возвращает контакт в сделку', async () => {
      const key = await newKey()
      const person = await contact()
      const target = await deal(person)
      await send(key, 'DELETE', `/contacts/${person}?deals=keep`)
      expect((await people(target)).primary).toBeNull()
      const report = await undo(key)
      expect(outcomes(report, person)).toEqual({ deletedAt: 'reverted' })
      expect(outcomes(report, target)).toEqual({ primaryContactId: 'reverted' })
      expect(await inTrash('contacts', person)).toBe(false)
      expect((await people(target)).primary).toBe(person)
    })

    it('контакт убран вместе со сделками — возвращаются все', async () => {
      const key = await newKey()
      const person = await contact()
      const deals = [await deal(person), await deal(person)]
      await send(key, 'DELETE', `/contacts/${person}?deals=trash&confirm=${deals.join(',')}`)
      const report = await undo(key)
      expect(outcomes(report, person)).toEqual({ deletedAt: 'reverted' })
      for (const id of deals) {
        expect(outcomes(report, id)).toEqual({ deletedAt: 'reverted' })
        expect(await inTrash('deals', id)).toBe(false)
        expect((await people(id)).primary).toBe(person)
      }
    })

    it('ключ убрал сделку, потом её контакт — возвращаются обе записи', async () => {
      const key = await newKey()
      const person = await contact()
      const target = await deal(person)
      await send(key, 'DELETE', `/deals/${target}`)
      await send(key, 'DELETE', `/contacts/${person}`)
      const report = await undo(key)
      expect(outcomes(report, person)).toEqual({ deletedAt: 'reverted' })
      expect(outcomes(report, target)).toEqual({ deletedAt: 'reverted' })
      expect(await inTrash('contacts', person)).toBe(false)
      expect(await inTrash('deals', target)).toBe(false)
    })

    it.each(['keep', 'trash'] as const)(
      'ключ вернул контакт со сделкой (%s) — оба на прежних местах, и следующий возврат человеком снова возвращает сделку',
      async (choice) => {
        const key = await newKey()
        const person = await contact()
        const target = await deal(person)
        const query = choice === 'keep' ? 'deals=keep' : `deals=trash&confirm=${target}`
        await send(admin, 'DELETE', `/contacts/${person}?${query}`)
        await send(key, 'POST', `/contacts/${person}/restore`)
        expect((await people(target)).primary).toBe(person)

        const report = await undo(key)
        expect(outcomes(report, person)).toEqual({ deletedAt: 'reverted' })
        expect(await inTrash('contacts', person)).toBe(true)
        expect(await inTrash('deals', target)).toBe(choice === 'trash')
        if (choice === 'keep') expect((await people(target)).primary).toBeNull()

        await send(admin, 'POST', `/contacts/${person}/restore`)
        expect(await inTrash('deals', target)).toBe(false)
        expect((await people(target)).primary).toBe(person)
      },
    )

    it('человек вернул запись сам (и снова убрал) — отмена её не трогает и называет причину', async () => {
      const key = await newKey()
      const person = await contact()
      const target = await deal(person)
      const company = await organization()
      await send(key, 'DELETE', `/deals/${target}`)
      await send(key, 'DELETE', `/organizations/${company}`)
      await send(admin, 'POST', `/deals/${target}/restore`)
      await send(admin, 'POST', `/organizations/${company}/restore`)
      await send(admin, 'DELETE', `/deals/${target}`)
      const report = await undo(key)
      expect(outcomes(report, target)).toEqual({ запись: 'TRASHED_AFTER' })
      expect(outcomes(report, company)).toEqual({ deletedAt: 'CHANGED_AFTER' })
      expect(await row('deals', target)).toMatchObject({ deleted_by: admin.id })
      expect(await inTrash('organizations', company)).toBe(false)
    })

    it('сделке без контакта человек поставил другого — он остаётся, контакт возвращается', async () => {
      const key = await newKey()
      const [person, chosen] = [await contact(), await contact()]
      const target = await deal(person)
      await send(key, 'DELETE', `/contacts/${person}?deals=keep`)
      await send(admin, 'PATCH', `/deals/${target}`, { primaryContactId: chosen })
      const report = await undo(key)
      expect(outcomes(report, person)).toEqual({ deletedAt: 'reverted' })
      expect(outcomes(report, target)).toEqual({ primaryContactId: 'CHANGED_AFTER' })
      expect((await people(target)).primary).toBe(chosen)
    })
  })

  describe('перенос номера и корзина', () => {
    const VALUES = {
      phones: { moved: '+380670000101', other: '+380670000102' },
      emails: { moved: 'moved@example.com', other: 'other@example.com' },
    }

    /** Ключ переносит номер с первого контакта на второй; у первого потом правит номера человек. */
    async function moveKey(
      field: 'phones' | 'emails',
      key: KeyClient,
      from: string,
      to: string,
    ): Promise<void> {
      await send(key, 'PATCH', `/contacts/${from}`, { [field]: [] })
      await send(key, 'PATCH', `/contacts/${to}`, { [field]: [VALUES[field].moved] })
    }

    it.each(['phones', 'emails'] as const)(
      'ключ перенёс %s и убрал нового хозяина: прежнему не вернуть — остаётся у возвращённого',
      async (field) => {
        const key = await newKey()
        const [from, to] = [await contact(), await contact()]
        await send(admin, 'PATCH', `/contacts/${from}`, { [field]: [VALUES[field].moved] })
        await moveKey(field, key, from, to)
        await send(key, 'DELETE', `/contacts/${to}`)
        await send(admin, 'PATCH', `/contacts/${from}`, { [field]: [VALUES[field].other] })

        const report = await undo(key)
        expect(outcomes(report, from)).toEqual({ [field]: 'CHANGED_AFTER' })
        expect(outcomes(report, to)).toEqual({
          deletedAt: 'reverted',
          [field]: 'CONTACT_KEY_NOT_RETURNED',
        })
        expect(await liveKeys(field, [from, to])).toEqual([
          [VALUES[field].other],
          [VALUES[field].moved],
        ])
        await h.owner.deleteFrom('contact').where('id', 'in', [from, to]).execute()
      },
    )

    it.each(['phones', 'emails'] as const)(
      'никто потом не правил: %s снова у прежнего контакта, новый — без него',
      async (field) => {
        const key = await newKey()
        const [from, to] = [await contact(), await contact()]
        await send(admin, 'PATCH', `/contacts/${from}`, { [field]: [VALUES[field].moved] })
        await moveKey(field, key, from, to)
        await send(key, 'DELETE', `/contacts/${to}`)

        const report = await undo(key)
        expect(outcomes(report, from)).toEqual({ [field]: 'reverted' })
        expect(outcomes(report, to)).toEqual({ deletedAt: 'reverted', [field]: 'reverted' })
        expect(await liveKeys(field, [from, to])).toEqual([[VALUES[field].moved], []])
        await h.owner.deleteFrom('contact').where('id', 'in', [from, to]).execute()
      },
    )

    it('ключ вернул контакт из корзины и отдал ему номер: прежнему не вернуть — контакт остаётся живым', async () => {
      const key = await newKey()
      const [from, to] = [await contact(), await contact()]
      const { moved, other } = VALUES.phones
      await send(admin, 'PATCH', `/contacts/${from}`, { phones: [moved] })
      await send(admin, 'DELETE', `/contacts/${to}`)
      await send(key, 'POST', `/contacts/${to}/restore`)
      await moveKey('phones', key, from, to)
      await send(admin, 'PATCH', `/contacts/${from}`, { phones: [other] })

      const report = await undo(key)
      expect(outcomes(report, to)).toEqual({
        deletedAt: 'CONTACT_KEY_NOT_RETURNED',
        phones: 'CONTACT_KEY_NOT_RETURNED',
      })
      expect(await liveKeys('phones', [from, to])).toEqual([[other], [moved]])
      await h.owner.deleteFrom('contact').where('id', 'in', [from, to]).execute()
    })

    it.each(['phones', 'emails'] as const)(
      'ключ вернул контакт из корзины и отдал ему %s, никто потом не правил: у прежнего номер снова, контакт — в корзине без него',
      async (field) => {
        const key = await newKey()
        const [from, to] = [await contact(), await contact()]
        await send(admin, 'PATCH', `/contacts/${from}`, { [field]: [VALUES[field].moved] })
        await send(admin, 'DELETE', `/contacts/${to}`)
        await send(key, 'POST', `/contacts/${to}/restore`)
        await moveKey(field, key, from, to)

        const report = await undo(key)
        expect(outcomes(report, from)).toEqual({ [field]: 'reverted' })
        expect(outcomes(report, to)).toEqual({ deletedAt: 'reverted', [field]: 'reverted' })
        expect(await liveKeys(field, [from, to])).toEqual([[VALUES[field].moved]])
        expect(await inTrash('contacts', to)).toBe(true)
        expect(await storedKeys(field, to)).toEqual([])
        await h.owner.deleteFrom('contact').where('id', 'in', [from, to]).execute()
      },
    )

    it.each(['phones', 'emails'] as const)(
      'ключ вернул контакт из корзины и сменил его %s: контакт снова в корзине, с прежним',
      async (field) => {
        const key = await newKey()
        const id = await contact()
        const { moved, other } = VALUES[field]
        await send(admin, 'PATCH', `/contacts/${id}`, { [field]: [moved] })
        await send(admin, 'DELETE', `/contacts/${id}`)
        await send(key, 'POST', `/contacts/${id}/restore`)
        await send(key, 'PATCH', `/contacts/${id}`, { [field]: [other] })

        const report = await undo(key)
        expect(outcomes(report, id)).toEqual({ deletedAt: 'reverted', [field]: 'reverted' })
        expect(await inTrash('contacts', id)).toBe(true)
        expect(await storedKeys(field, id)).toEqual([moved])
        await h.owner.deleteFrom('contact').where('id', '=', id).execute()
      },
    )

    it('ключ вернул записи из корзины и переименовал: в корзину уходят с прежними названиями', async () => {
      const key = await newKey()
      const target = { deals: await deal(null), organizations: await organization() }
      const person = await contact('Стара назва')
      const nameOf = async () => {
        const [a, b, c] = [
          await h.owner
            .selectFrom('deal')
            .select('title as name')
            .where('id', '=', target.deals)
            .executeTakeFirstOrThrow(),
          await h.owner
            .selectFrom('organization')
            .select('name')
            .where('id', '=', target.organizations)
            .executeTakeFirstOrThrow(),
          await h.owner
            .selectFrom('contact')
            .select('first_name as name')
            .where('id', '=', person)
            .executeTakeFirstOrThrow(),
        ]
        return [a.name, b.name, c.name]
      }
      const before = await nameOf()
      for (const [url, body] of [
        [`/deals/${target.deals}`, { title: 'Від ключа' }],
        [`/organizations/${target.organizations}`, { name: 'Від ключа' }],
        [`/contacts/${person}`, { firstName: 'Від ключа' }],
      ] as const) {
        await send(admin, 'DELETE', url)
        await send(key, 'POST', `${url}/restore`)
        await send(key, 'PATCH', url, body)
      }

      const report = await undo(key)
      expect(outcomes(report, target.deals)).toEqual({ deletedAt: 'reverted', title: 'reverted' })
      expect(outcomes(report, target.organizations)).toEqual({
        deletedAt: 'reverted',
        name: 'reverted',
      })
      expect(outcomes(report, person)).toEqual({ deletedAt: 'reverted', firstName: 'reverted' })
      expect(await nameOf()).toEqual(before)
      expect(await inTrash('deals', target.deals)).toBe(true)
      expect(await inTrash('organizations', target.organizations)).toBe(true)
      expect(await inTrash('contacts', person)).toBe(true)
    })

    it.each(['phones', 'emails'] as const)(
      'ключ вернул контакт, сменил его %s и снова убрал: контакт остаётся в корзине, с прежним',
      async (field) => {
        const key = await newKey()
        const id = await contact()
        const { moved, other } = VALUES[field]
        await send(admin, 'PATCH', `/contacts/${id}`, { [field]: [moved] })
        await send(admin, 'DELETE', `/contacts/${id}`)
        await send(key, 'POST', `/contacts/${id}/restore`)
        await send(key, 'PATCH', `/contacts/${id}`, { [field]: [other] })
        await send(key, 'DELETE', `/contacts/${id}`)

        const report = await undo(key)
        expect(outcomes(report, id)).toEqual({ deletedAt: 'reverted', [field]: 'reverted' })
        expect(await inTrash('contacts', id)).toBe(true)
        expect(await storedKeys(field, id)).toEqual([moved])
        await h.owner.deleteFrom('contact').where('id', '=', id).execute()
      },
    )

    it.each([
      { field: 'phones', edited: false },
      { field: 'emails', edited: false },
      { field: 'phones', edited: true },
      { field: 'emails', edited: true },
    ] as const)(
      'ключ вернул контакт, отдал ему чужой $field и снова убрал (прежнего потом правил человек: $edited) — номер ровно у одного',
      async ({ field, edited }) => {
        const key = await newKey()
        const [from, to] = [await contact(), await contact()]
        const { moved, other } = VALUES[field]
        await send(admin, 'PATCH', `/contacts/${from}`, { [field]: [moved] })
        await send(admin, 'DELETE', `/contacts/${to}`)
        await send(key, 'POST', `/contacts/${to}/restore`)
        await moveKey(field, key, from, to)
        await send(key, 'DELETE', `/contacts/${to}`)
        if (edited) await send(admin, 'PATCH', `/contacts/${from}`, { [field]: [other] })

        const report = await undo(key)
        expect(outcomes(report, from)).toEqual({ [field]: edited ? 'CHANGED_AFTER' : 'reverted' })
        expect(outcomes(report, to)[field]).toBe(edited ? 'CONTACT_KEY_NOT_RETURNED' : 'reverted')
        expect(await inTrash('contacts', to)).toBe(true)
        expect(await storedKeys(field, from)).toEqual([edited ? other : moved])
        expect(await storedKeys(field, to)).toEqual(edited ? [moved] : [])
        await h.owner.deleteFrom('contact').where('id', 'in', [from, to]).execute()
      },
    )

    it.each([
      { edited: false, left: [[VALUES.phones.moved], [], []] },
      { edited: true, left: [[VALUES.phones.other], [], [VALUES.phones.moved]] },
    ])(
      'номер прошёл через три контакта, последнего ключ убрал (первого потом правил человек: $edited) — он у одного живого',
      async ({ edited, left }) => {
        const key = await newKey()
        const [first, middle, last] = [await contact(), await contact(), await contact()]
        await send(admin, 'PATCH', `/contacts/${first}`, { phones: [VALUES.phones.moved] })
        await moveKey('phones', key, first, middle)
        await moveKey('phones', key, middle, last)
        await send(key, 'DELETE', `/contacts/${last}`)
        if (edited) {
          await send(admin, 'PATCH', `/contacts/${first}`, { phones: [VALUES.phones.other] })
        }
        await undo(key)
        expect(await liveKeys('phones', [first, middle, last])).toEqual(left)
        await h.owner.deleteFrom('contact').where('id', 'in', [first, middle, last]).execute()
      },
    )

    it('нового хозяина номера человек слил с другим контактом: номер возвращается прежнему и остаётся у основного', async () => {
      const key = await newKey()
      const [from, to, main] = [await contact(), await contact(), await contact()]
      const { moved } = VALUES.phones
      await send(admin, 'PATCH', `/contacts/${from}`, { phones: [moved] })
      await moveKey('phones', key, from, to)
      await send(admin, 'POST', `/contacts/${main}/merge`, { merge_contact_id: to })

      const report = await undo(key)
      expect(outcomes(report, from)).toEqual({ phones: 'reverted' })
      expect(outcomes(report, to)).toEqual({ запись: 'MERGED' })
      expect(await liveKeys('phones', [from, main])).toEqual([[moved], [moved]])
    })
  })

  describe('внутри сделки, которую ключ потом убрал', () => {
    it('товар ключа и его сумма уходят, сделка возвращается', async () => {
      const key = await newKey()
      const target = await deal(await contact(), { amount: '900' })
      await send(key, 'PATCH', `/deals/${target}`, { amount: 100 })
      await send(key, 'POST', `/deals/${target}/products`, {
        productId: await product(),
        quantity: 2,
      })
      expect(await money(target)).toEqual({ amount: 100, lines: 1 })
      await send(key, 'DELETE', `/deals/${target}`)

      const report = await undo(key)
      expect(outcomes(report, target)).toMatchObject({ deletedAt: 'reverted', amount: 'reverted' })
      expect(await inTrash('deals', target)).toBe(false)
      expect(await money(target)).toEqual({ amount: 900, lines: 0 })
      expect(report.items.filter((i) => i.entityType === 'deal_product')).toMatchObject([
        { outcome: 'reverted' },
      ])
    })

    it('сделку убрали вместе с контактом — товар ключа всё равно уходит', async () => {
      const key = await newKey()
      const person = await contact()
      const target = await deal(person, { amount: '900' })
      await send(key, 'POST', `/deals/${target}/products`, {
        productId: await product(),
        quantity: 1,
      })
      await send(key, 'DELETE', `/contacts/${person}?deals=trash&confirm=${target}`)
      await undo(key)
      expect(await inTrash('deals', target)).toBe(false)
      expect(await money(target)).toEqual({ amount: 900, lines: 0 })
    })

    it('сделку убрал человек — товар ключа в ней не трогается, предпросмотр говорит то же', async () => {
      const key = await newKey()
      const target = await deal(await contact())
      await send(key, 'POST', `/deals/${target}/products`, {
        productId: await product(),
        quantity: 1,
      })
      await send(admin, 'DELETE', `/deals/${target}`)
      const report = await undo(key)
      expect(report.items.filter((i) => i.entityType === 'deal_product')).toMatchObject([
        { outcome: 'skipped', reason: 'TRASHED_AFTER' },
      ])
      expect((await money(target)).lines).toBe(1)
    })

    it('строку товара ключа правил человек, потом ключ убрал сделку — строка остаётся, сделка возвращается', async () => {
      const key = await newKey()
      const target = await deal(await contact(), { amount: '900' })
      await send(key, 'PATCH', `/deals/${target}`, { amount: 100 })
      const { products } = await send<DealView>(key, 'POST', `/deals/${target}/products`, {
        productId: await product(),
        quantity: 2,
      })
      const line = products[0]?.id ?? ''
      await send(admin, 'PUT', `/deals/${target}/products/${line}`, { quantity: 3 })
      await send(key, 'DELETE', `/deals/${target}`)

      const report = await undo(key)
      expect(outcomes(report, line)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
      expect(outcomes(report, target)).toMatchObject({
        deletedAt: 'reverted',
        amount: 'DEAL_HAS_PRODUCTS',
      })
      expect(await inTrash('deals', target)).toBe(false)
      expect(await money(target)).toEqual({ amount: 100, lines: 1 })
    })

    it('строку убирает тот, кто отменяет: так в истории сделки; наружу — одно deal.restored', async () => {
      const key = await newKey()
      const target = await deal(await contact())
      await send(key, 'POST', `/deals/${target}/products`, {
        productId: await product(),
        quantity: 2,
      })
      await send(key, 'DELETE', `/deals/${target}`)
      const events = () =>
        h.owner.selectFrom('webhook_event').select('type').where('entity_id', '=', target).execute()
      const before = await events()

      await undo(key)
      const rows = await h.owner
        .selectFrom('change_log')
        .select(['field', 'after'])
        .where('entity_id', '=', target)
        .where('actor_id', '=', admin.id)
        .orderBy('field')
        .execute()
      expect(rows).toEqual([
        { field: 'deletedAt', after: null },
        { field: 'products', after: [] },
      ])
      // Строка убрана, пока сделка в корзине: о ней скажет само возвращение.
      const after = await events()
      expect(after.map((e) => e.type).sort()).toEqual(
        [...before.map((e) => e.type), 'deal.restored'].sort(),
      )
    })

    it('созданная ключом сделка с товаром, которую он сам убрал, остаётся в корзине', async () => {
      const key = await newKey()
      const created = await send<DealView>(key, 'POST', '/deals', {
        title: 'Від ключа',
        pipelineId: pipeline.id,
      })
      await send(key, 'POST', `/deals/${created.id}/products`, {
        productId: await product(),
        quantity: 1,
      })
      await send(key, 'DELETE', `/deals/${created.id}`)
      const report = await undo(key)
      expect(outcomes(report, created.id)).toEqual({ запись: 'reverted' })
      expect(await inTrash('deals', created.id)).toBe(true)
    })

    it('заметка, файл, участник и название — всё прежнее', async () => {
      const key = await newKey()
      const target = await deal(await contact())
      const participant = await contact()
      const removed = await addLink(admin, target)
      await send(admin, 'POST', `/deals/${target}/participants`, { contactId: participant })
      const before = await people(target)
      const { title } = await send<DealView>(admin, 'GET', `/deals/${target}`)

      await send(key, 'POST', `/deals/${target}/notes`, { text: 'Від ключа' })
      const link = await addLink(key, target)
      await send(key, 'DELETE', `/deals/${target}/files/${removed.id}`)
      await send(key, 'DELETE', `/deals/${target}/participants/${participant}`)
      await send(key, 'PATCH', `/deals/${target}`, { title: 'Змінив ключ' })
      await send(key, 'DELETE', `/deals/${target}`)

      const report = await undo(key)
      expect(report.items.filter((item) => item.outcome !== 'reverted')).toEqual([])
      expect((await send<DealView>(admin, 'GET', `/deals/${target}`)).title).toBe(title)
      expect(await people(target)).toEqual(before)
      expect(await inTrash('files', link.id)).toBe(true)
      expect(await inTrash('files', removed.id)).toBe(false)
      const notes = await h.owner
        .selectFrom('note')
        .select('deleted_at')
        .where('deal_id', '=', target)
        .execute()
      expect(notes).toEqual([{ deleted_at: expect.any(Date) }])
    })

    it('ключ сменил основной контакт, убрал сделку, а потом нового — сделка возвращается с прежним', async () => {
      const key = await newKey()
      const person = await contact()
      const target = await deal(person)
      const created = await send<{ id: string }>(key, 'POST', '/contacts', { firstName: 'Новий' })
      await send(key, 'PATCH', `/deals/${target}`, { primaryContactId: created.id })
      await send(key, 'DELETE', `/deals/${target}`)
      await send(key, 'DELETE', `/contacts/${created.id}`)

      const report = await undo(key)
      expect(outcomes(report, target)).toEqual({
        deletedAt: 'reverted',
        primaryContactId: 'reverted',
      })
      expect(await inTrash('deals', target)).toBe(false)
      expect((await people(target)).primary).toBe(person)
    })
  })

  it('контакт, который ключ сам создал и убрал, не возвращается: предпросмотр не обещает его сделке', async () => {
    const key = await newKey()
    const created = await send<{ id: string }>(key, 'POST', '/contacts', { firstName: 'Новий' })
    const target = await deal(await contact())
    await send(admin, 'PATCH', `/deals/${target}`, { primaryContactId: created.id })
    await send(key, 'PATCH', `/deals/${target}`, { primaryContactId: null })
    await send(key, 'DELETE', `/contacts/${created.id}`)
    const report = await undo(key)
    expect(outcomes(report, target)).toEqual({ primaryContactId: 'CONTACT_NOT_FOUND' })
    expect(await inTrash('contacts', created.id)).toBe(true)
  })

  describe('допродажа', () => {
    it('созданная ключом сделка — в корзину, исходная не тронута', async () => {
      const key = await newKey()
      const source = await deal(await contact(), { status: 'won', won_at: new Date() })
      const upsell = await send<DealView>(key, 'POST', `/deals/${source}/upsell`, {})
      const report = await undo(key)
      expect(outcomes(report, upsell.id)).toEqual({ запись: 'reverted' })
      expect(await inTrash('deals', upsell.id)).toBe(true)
      expect(await inTrash('deals', source)).toBe(false)
      expect(outcomes(report, source)).toEqual({})
    })

    it('с ней уже работает человек — остаётся: «змінено після створення»', async () => {
      const key = await newKey()
      const source = await deal(await contact(), { status: 'won', won_at: new Date() })
      const upsell = await send<DealView>(key, 'POST', `/deals/${source}/upsell`, {})
      await send(admin, 'PATCH', `/deals/${upsell.id}`, { title: 'Працюю з клієнтом' })
      const report = await undo(key)
      expect(outcomes(report, upsell.id)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
      expect(await inTrash('deals', upsell.id)).toBe(false)
    })
  })

  // Копия и допродажа с товарами (тикет crm-deals/32): участники, товары и ссылка на исходную —
  // часть созданной ключом сделки, правками после создания они не считаются.
  describe('копия сделки и допродажа с товарами', () => {
    it('созданные ключом сделки — в корзину, исходная с участником и товаром не тронута', async () => {
      const key = await newKey()
      const source = await deal(await contact())
      await send(admin, 'POST', `/deals/${source}/participants`, { contactId: await contact() })
      await send(admin, 'POST', `/deals/${source}/products`, {
        productId: await product(),
        quantity: 2,
      })
      const before = { money: await money(source), people: await people(source) }
      const copy = await send<DealView>(key, 'POST', `/deals/${source}/duplicate`)
      expect(copy.products).toHaveLength(1)
      expect(copy.participants).toHaveLength(1)
      const upsell = await send<DealView>(key, 'POST', `/deals/${source}/upsell`, {
        withProducts: true,
      })
      const report = await undo(key)
      for (const created of [copy, upsell]) {
        expect(outcomes(report, created.id)).toEqual({ запись: 'reverted' })
        expect(await inTrash('deals', created.id)).toBe(true)
      }
      expect(outcomes(report, source)).toEqual({})
      expect(await inTrash('deals', source)).toBe(false)
      expect({ money: await money(source), people: await people(source) }).toEqual(before)
    })

    it('в копии уже работает человек — остаётся: «змінено після створення»', async () => {
      const key = await newKey()
      const source = await deal(await contact())
      const copy = await send<DealView>(key, 'POST', `/deals/${source}/duplicate`)
      await send(admin, 'PATCH', `/deals/${copy.id}`, { title: 'Працюю з копією' })
      const report = await undo(key)
      expect(outcomes(report, copy.id)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
      expect(await inTrash('deals', copy.id)).toBe(false)
    })
  })
})
