import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fullPermissions, type UndoPreview } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../../bulk/runner.ts'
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
})
