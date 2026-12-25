import { randomUUID } from 'node:crypto'
import { type Database, withProject } from '@alpi/db'
import {
  fullPermissions,
  MAX_NOTE_DEPTH,
  type Page,
  type UndoCounts,
  type UndoErrorCode,
  type UndoReportItem,
} from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../../bulk/runner.ts'
import { type ChangeAuthor, recordChanges } from '../../change-log/record.ts'
import { DEAL_BULK_REGISTRY } from '../../deals/bulk.ts'
import type { DealView } from '../../deals/store.ts'
import { withSyncProject } from '../../pipedrive-sync/context.ts'
import { loadMemberAccess } from '../../roles/access.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../../testing/api-key.ts'
import { UNDO_REGISTRY } from '../bulk-undo/registry.ts'
import { bulkOperationId, closeOperation, describeOperation } from '../operation.ts'
import type { UndoProgress } from '../routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../undo/action.ts'
import {
  PIPEDRIVE_HISTORY_DETAIL,
  planRecords,
  type UndoStarted,
  undoContext,
} from '../undo/engine.ts'
import {
  KEY_UNDO_STATEMENT_TIMEOUT,
  MERGE_ENTITY,
  previewKeyUndo,
  startKeyUndo,
} from './key-undo.ts'
import { DEAL_PRODUCT_UNDO_BASE } from './parts.ts'

// Откат изменений ключа API за период (тикет crm-history/05) через маршруты
// `/v1/api-keys/:id/undo/preview` и `/v1/api-keys/:id/undo`, исполнитель массовых операций и
// общий отчёт `GET /v1/history/undos/:id` — на настоящем PostgreSQL, ролью приложения (без
// BYPASSRLS); проверки — служебным подключением. Реестр отката — общий UNDO_REGISTRY. Названия и
// имена — выдуманные. У каждого теста свой ключ: периоды тестов не смешиваются.

describe('откат изменений ключа API за период', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let head: SignedInUser
  let projectA: string
  let projectB: string
  /** Воронка проекта A: три этапа. */
  let pipelineA: { id: string; stages: string[] }
  let pipelineB: { id: string; stages: string[] }
  let roleA: string
  let roleB: string
  let intakeSourceA: string
  let actions: BulkActionRegistry
  let app: ReturnType<typeof createApp>
  let counter = 0
  const queued: BulkJobMessage[] = []
  const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
    queued.push(message)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_key_undo')
    actions = new Map([...DEAL_BULK_REGISTRY, [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)]])
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Ключі А')).id
    projectB = (await h.createProject(admin, 'Ключі Б')).id
    head = await h.signIn('user')
    await h.addMember(projectA, head.id, 'head')
    pipelineA = await createPipeline(projectA, ['Новий лід', 'Дзвінок', 'Рахунок'])
    pipelineB = await createPipeline(projectB, ['Новий лід', 'Дзвінок'])
    roleA = await createRole(h, projectA, fullPermissions())
    roleB = await createRole(h, projectB, fullPermissions())
    const source = await h.owner
      .insertInto('intake_source')
      .values({
        project_id: projectA,
        name: `Вебінар ${++counter}`,
        pipeline_id: pipelineA.id,
        key_hash: 'c'.repeat(64),
        key_prefix: 'alpi_src_key',
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    intakeSourceA = source.id
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function problem(res: Response, status: number): Promise<string> {
    return (await json<{ code: string }>(res, status)).code
  }

  async function createPipeline(projectId: string, names: readonly string[]) {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `k${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of names.entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  const stage = (pipeline: { stages: string[] }, index: number) => pipeline.stages[index] ?? ''

  /** `count` сделок служебным подключением на первом этапе (у каждой свой контакт). */
  async function seedDeals(count: number, projectId = projectA): Promise<string[]> {
    const pipeline = projectId === projectA ? pipelineA : pipelineB
    const contacts = await h.owner
      .insertInto('contact')
      .values(
        Array.from({ length: count }, () => ({
          project_id: projectId,
          first_name: `Клієнт${++counter}`,
          last_name: 'Вигаданий',
        })),
      )
      .returning('id')
      .execute()
    const rows = await h.owner
      .insertInto('deal')
      .values(
        contacts.map((contact) => ({
          project_id: projectId,
          title: `Угода ${++counter}`,
          pipeline_id: pipeline.id,
          stage_id: stage(pipeline, 0),
          owner_id: admin.id,
          primary_contact_id: contact.id,
        })),
      )
      .returning('id')
      .execute()
    return rows.map((row) => row.id)
  }

  const period = (from: Date, to: Date) => ({ from: from.toISOString(), to: to.toISOString() })

  /** Ключ API проекта с полными правами. */
  const newKey = (projectId = projectA) =>
    createApiKey(h, admin, projectId, projectId === projectA ? roleA : roleB)

  /** Сделка ключом: новый контакт в запросе (он тоже создан ключом). */
  async function keyDeal(key: KeyClient, title = `Від ключа ${++counter}`): Promise<string> {
    const deal = await json<DealView>(
      await key.call(app, 'POST', '/v1/deals', {
        body: { title, pipelineId: pipelineA.id, contact: { firstName: `Клієнт ${++counter}` } },
      }),
      201,
    )
    return deal.id
  }

  /** Сменить этап сделки: ключом (`who` — KeyClient) или по сессии (`who` — пользователь). */
  async function changeStage(
    who: KeyClient | SignedInUser,
    dealId: string,
    stageId: string,
    projectId = projectA,
  ): Promise<void> {
    const res = await who.call(app, 'POST', `/v1/deals/${dealId}/stage`, {
      project: projectId,
      body: { stageId },
    })
    expect(res.status, await res.text()).toBe(200)
  }

  /** Заметка к сделке: ключом или по сессии. */
  async function addNote(who: KeyClient | SignedInUser, dealId: string): Promise<string> {
    const note = await json<{ id: string }>(
      await who.call(app, 'POST', `/v1/deals/${dealId}/notes`, {
        project: projectA,
        body: { text: `Дзвінок ${++counter}` },
      }),
      201,
    )
    return note.id
  }

  /** Массовая смена этапа сделки `dealId` (инициатор — администратор); id массовой задачи. */
  async function bulkStage(dealId: string, stageId: string): Promise<string> {
    const job = await json<{ id: string }>(
      await admin.call(app, 'POST', '/v1/bulk-jobs', {
        project: projectA,
        body: { action: 'deals.stage', selection: { ids: [dealId] }, params: { stageId } },
      }),
      202,
    )
    await run(job.id)
    return job.id
  }

  /** Основной контакт сделки. */
  const primaryContact = async (dealId: string) =>
    (
      await h.owner
        .selectFrom('deal')
        .select('primary_contact_id')
        .where('id', '=', dealId)
        .executeTakeFirstOrThrow()
    ).primary_contact_id ?? ''

  /**
   * Регистрация источника `intakeSourceA` у контакта (и сделки) — строкой, как её пишет приём
   * регистраций (intake/process.ts): без строки истории контакта и сделки.
   */
  async function addRegistration(contactId: string, dealId: string | null): Promise<void> {
    await h.owner
      .insertInto('registration')
      .values({
        project_id: projectA,
        intake_source_id: intakeSourceA,
        event_id: `podiya-${++counter}`,
        contact_id: contactId,
        deal_id: dealId,
      })
      .execute()
  }

  /**
   * Файл человека к записи — строкой, как её пишет загрузка по сессии (files/files.ts), без
   * операции.
   */
  async function humanFile(type: 'deal' | 'contact' | 'organization', id: string): Promise<void> {
    const fileId = randomUUID()
    await withProject(h.appDb, projectA, (trx) =>
      trx
        .insertInto('file')
        .values({
          id: fileId,
          project_id: projectA,
          deal_id: type === 'deal' ? id : null,
          contact_id: type === 'contact' ? id : null,
          organization_id: type === 'organization' ? id : null,
          name: 'договір.pdf',
          content_type: 'application/pdf',
          size: 10,
          storage_key: `${projectA}/${fileId}`,
          author_id: admin.id,
        })
        .execute(),
    )
  }

  /**
   * Запрос ключа `apiKeyId` как операция проекта A (описание до первой записи, закрытие после) —
   * для того, что ключу в API закрыто (файлы, слияния), и строк товаров без записи в истории.
   */
  async function keyOperation(
    apiKeyId: string,
    body: (trx: Transaction<Database>, author: ChangeAuthor) => Promise<void>,
  ): Promise<void> {
    const id = randomUUID()
    await withProject(h.appDb, projectA, async (trx) => {
      await describeOperation(trx, { kind: 'api_key_request', id, apiKeyId })
      await body(trx, { db: trx, projectId: projectA, actorId: null, actorApiKeyId: apiKeyId })
      await closeOperation(trx, { id })
    })
  }

  async function run(bulkJobId: string): Promise<void> {
    const message = queued.find((m) => m.bulkJobId === bulkJobId)
    expect(message, `задача ${bulkJobId} не в очереди`).toBeDefined()
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 2 })
  }

  async function preview(
    keyId: string,
    from: Date,
    to: Date,
    who: SignedInUser = admin,
    projectId = projectA,
  ): Promise<UndoCounts> {
    return json<UndoCounts>(
      await who.call(app, 'POST', `/v1/api-keys/${keyId}/undo/preview`, {
        project: projectId,
        body: period(from, to),
      }),
    )
  }

  /** Запуск отката ключа за период, выполнение задачи и отчёт. */
  async function undoKey(
    keyId: string,
    from: Date,
    to: Date,
    projectId = projectA,
  ): Promise<UndoProgress & { started: UndoStarted }> {
    const started = await json<UndoStarted>(
      await admin.call(app, 'POST', `/v1/api-keys/${keyId}/undo`, {
        project: projectId,
        body: period(from, to),
      }),
      202,
    )
    await run(started.bulkJobId)
    const report = await json<UndoProgress>(
      await admin.call(app, 'GET', `/v1/history/undos/${started.undoId}?limit=200`, {
        project: projectId,
      }),
    )
    return { ...report, started }
  }

  const itemsOf = (items: readonly UndoReportItem[], id: string) =>
    items.filter((item) => item.entityId === id)

  const dealRow = (id: string) =>
    h.owner
      .selectFrom('deal')
      .select(['stage_id', 'deleted_at', 'title', 'primary_contact_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()

  const deletedAt = async (table: 'contact' | 'organization' | 'note' | 'file', id: string) =>
    (
      await h.owner
        .selectFrom(table)
        .select('deleted_at')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).deleted_at

  const after = () => new Date(Date.now() + 60_000)

  describe('изоляция проектов', () => {
    it('ключ проекта A из контекста B — 404; откат ключа B за тот же период не трогает изменения ключа A', async () => {
      const keyA = await newKey(projectA)
      const keyB = await newKey(projectB)
      const [dealA] = await seedDeals(1, projectA)
      const [dealB] = await seedDeals(1, projectB)
      const from = new Date(Date.now() - 1000)
      await changeStage(keyA, dealA ?? '', stage(pipelineA, 1), projectA)
      await changeStage(keyB, dealB ?? '', stage(pipelineB, 1), projectB)
      const to = after()

      for (const path of [`/v1/api-keys/${keyA.id}/undo/preview`, `/v1/api-keys/${keyA.id}/undo`]) {
        expect(
          await problem(
            await admin.call(app, 'POST', path, { project: projectB, body: period(from, to) }),
            404,
          ),
        ).toBe('API_KEY_NOT_FOUND' satisfies UndoErrorCode)
      }

      const counts = await preview(keyB.id, from, to, admin, projectB)
      expect(counts.records).toEqual({ reverted: 1, skipped: 0 })
      const report = await undoKey(keyB.id, from, to, projectB)

      expect((await dealRow(dealB ?? '')).stage_id).toBe(stage(pipelineB, 0))
      expect((await dealRow(dealA ?? '')).stage_id).toBe(stage(pipelineA, 1))
      expect(report.items.map((i) => i.entityId)).toEqual([dealB])
      expect(report.target).toEqual({ apiKeyId: keyB.id, ...period(from, to) })
    })
  })

  describe('сценарий тикета', () => {
    it('созданные сделка, контакт и заметка — в корзине; этап первой сделки вернулся; вторую потом поменял человек — в отчёте', async () => {
      const key = await newKey()
      const [first, second] = await seedDeals(2)
      const from = new Date(Date.now() - 1000)
      const createdDeal = await keyDeal(key)
      const createdContact = await json<{ id: string }>(
        await key.call(app, 'POST', '/v1/contacts', { body: { firstName: 'Ключова' } }),
        201,
      )
      const note = await addNote(key, first ?? '')
      await changeStage(key, first ?? '', stage(pipelineA, 1))
      await changeStage(key, second ?? '', stage(pipelineA, 1))
      await changeStage(admin, second ?? '', stage(pipelineA, 2))
      const to = after()
      const counts = await preview(key.id, from, to)

      const report = await undoKey(key.id, from, to)

      expect(report.status).toBe('done')
      expect((await dealRow(createdDeal)).deleted_at).not.toBeNull()
      expect(await deletedAt('contact', createdContact.id)).not.toBeNull()
      expect(await deletedAt('note', note)).not.toBeNull()
      expect((await dealRow(first ?? '')).stage_id).toBe(stage(pipelineA, 0))
      expect((await dealRow(second ?? '')).stage_id).toBe(stage(pipelineA, 2))
      expect(itemsOf(report.items, second ?? '')).toEqual([
        expect.objectContaining({
          field: 'stageId',
          outcome: 'skipped',
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining({ actorId: admin.id }),
        }),
      ])
      for (const id of [createdDeal, createdContact.id, note]) {
        expect(itemsOf(report.items, id)).toEqual([
          expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
        ])
      }
      expect(report.counts).toEqual(counts)
      // События отката ключа за период: причина — откат, без одной откатываемой операции.
      const event = await h.owner
        .selectFrom('webhook_event')
        .select('body')
        .where('project_id', '=', projectA)
        .where('type', '=', 'deal.stage_changed')
        .where('entity_id', '=', first ?? '')
        .orderBy('occurred_at', 'desc')
        .orderBy('id', 'desc')
        .executeTakeFirstOrThrow()
      expect((event.body as { data: { reason?: unknown } }).data.reason).toEqual({
        type: 'undo',
        operation_id: null,
        undo_id: report.id,
      })
    })
  })

  describe('созданное и правки после создания', () => {
    it('сделку ключа потом поменял человек, другой ключ, тот же ключ после периода, массовая операция, к ней привязалась регистрация или человек добавил заметку или файл — «змінено після створення» с автором; сделка без правок — в корзине', async () => {
      const key = await newKey()
      const otherKey = await newKey()
      const from = new Date(Date.now() - 1000)
      const edited = await keyDeal(key)
      const withNote = await keyDeal(key)
      const withFile = await keyDeal(key)
      const byOtherKey = await keyDeal(key)
      const byBulk = await keyDeal(key)
      const withRegistration = await keyDeal(key)
      const laterSameKey = await keyDeal(key)
      const untouched = await keyDeal(key)
      // Две правки человека: в отчёте — время самой поздней.
      for (const title of ['Людина змінила', 'Людина змінила ще раз']) {
        const res = await admin.call(app, 'PATCH', `/v1/deals/${edited}`, {
          project: projectA,
          body: { title },
        })
        expect(res.status, await res.text()).toBe(200)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await addNote(admin, withNote)
      await humanFile('deal', withFile)
      const other = await otherKey.call(app, 'PATCH', `/v1/deals/${byOtherKey}`, {
        body: { title: 'Інший ключ змінив' },
      })
      expect(other.status, await other.text()).toBe(200)
      await bulkStage(byBulk, stage(pipelineA, 1))
      // Регистрация источника привязывается к сделке без строки истории сделки
      // (intake/process.ts): её видит только обработчик сделки (key-undo/parts.ts).
      await addRegistration(await primaryContact(withRegistration), withRegistration)
      await new Promise((resolve) => setTimeout(resolve, 20))
      const to = new Date()
      await new Promise((resolve) => setTimeout(resolve, 20))
      await changeStage(key, laterSameKey, stage(pipelineA, 1))

      const report = await undoKey(key.id, from, to)

      const human = { actorId: admin.id, apiKeyId: null, intakeSourceId: null }
      // Мягкие проверки: каждый автор в отчёте теста отдельно.
      for (const [label, id, author] of [
        ['(а) человек', edited, human],
        ['заметка человека', withNote, human],
        ['файл человека', withFile, human],
        [
          '(б) другой ключ',
          byOtherKey,
          { actorId: null, apiKeyId: otherKey.id, intakeSourceId: null },
        ],
        ['(г) массовая операция', byBulk, human],
        [
          '(д) регистрация',
          withRegistration,
          { actorId: null, apiKeyId: null, intakeSourceId: intakeSourceA },
        ],
        [
          '(в) тот же ключ после периода',
          laterSameKey,
          { actorId: null, apiKeyId: key.id, intakeSourceId: null },
        ],
      ] as const) {
        expect.soft((await dealRow(id)).deleted_at, label).toBeNull()
        expect.soft(itemsOf(report.items, id), label).toEqual([
          expect.objectContaining({
            field: null,
            outcome: 'skipped',
            reason: 'CHANGED_AFTER_CREATE',
            laterEdit: { ...author, at: expect.any(String) },
          }),
        ])
      }
      const humanEdits = await h.owner
        .selectFrom('change_log')
        .select(sql<Date>`coalesce(recorded_at, occurred_at)`.as('at'))
        .where('entity_id', '=', edited)
        .where('actor_id', '=', admin.id)
        // Сама отмена тоже пишет в сделку: контакт ключа ушёл в корзину, сделка осталась без него
        // (тикет crm-deals/20).
        .where('field', '=', 'title')
        .orderBy('at', 'asc')
        .execute()
      expect(new Set(humanEdits.map((r) => new Date(r.at).toISOString())).size).toBe(2)
      expect(itemsOf(report.items, edited)[0]?.laterEdit?.at).toBe(
        new Date(humanEdits[1]?.at ?? 0).toISOString(),
      )
      expect(await dealRow(edited)).toMatchObject({ primary_contact_id: null })
      expect((await dealRow(untouched)).deleted_at).not.toBeNull()
      expect(itemsOf(report.items, untouched)).toEqual([
        expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
      ])
    })

    it('контакт ключа: к нему привязалась регистрация, его поменял источник регистраций, другой ключ добавил заметку или человек — файл — «змінено після створення», контакт на месте; без правок — в корзине', async () => {
      const key = await newKey()
      const otherKey = await newKey()
      const from = new Date(Date.now() - 1000)
      const contactOf = async () =>
        (
          await json<{ id: string }>(
            await key.call(app, 'POST', '/v1/contacts', { body: { firstName: 'Ключова' } }),
            201,
          )
        ).id
      const registered = await contactOf()
      const bySource = await contactOf()
      const withNote = await contactOf()
      const withFile = await contactOf()
      const untouched = await contactOf()
      await addRegistration(registered, null)
      await humanFile('contact', withFile)
      await json(
        await otherKey.call(app, 'POST', `/v1/contacts/${withNote}/notes`, {
          body: { text: `Дзвінок ${++counter}` },
        }),
        201,
      )
      await withProject(h.appDb, projectA, (trx) =>
        recordChanges(
          { db: trx, projectId: projectA, actorId: null, actorIntakeSourceId: intakeSourceA },
          { type: 'contact', id: bySource },
          [{ field: 'email', before: null, after: 'dzherelo@example.com' }],
        ),
      )
      const to = after()

      const report = await undoKey(key.id, from, to)

      const source = { actorId: null, apiKeyId: null, intakeSourceId: intakeSourceA }
      for (const [label, id, author] of [
        ['регистрация', registered, source],
        ['правка источника', bySource, source],
        [
          'заметка другого ключа',
          withNote,
          { actorId: null, apiKeyId: otherKey.id, intakeSourceId: null },
        ],
        ['файл человека', withFile, { actorId: admin.id, apiKeyId: null, intakeSourceId: null }],
      ] as const) {
        expect.soft(await deletedAt('contact', id), label).toBeNull()
        expect.soft(itemsOf(report.items, id), label).toEqual([
          expect.objectContaining({
            field: null,
            outcome: 'skipped',
            reason: 'CHANGED_AFTER_CREATE',
            laterEdit: { ...author, at: expect.any(String) },
          }),
        ])
      }
      expect(await deletedAt('contact', untouched)).not.toBeNull()
      expect(itemsOf(report.items, untouched)).toEqual([
        expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
      ])
    })

    it('организация ключа: другой ключ добавил заметку или человек — файл — «змінено після створення», организация на месте; без правок — в корзине', async () => {
      const key = await newKey()
      const otherKey = await newKey()
      const from = new Date(Date.now() - 1000)
      const organizationOf = async () =>
        (
          await json<{ id: string }>(
            await key.call(app, 'POST', '/v1/organizations', {
              body: { name: `ТОВ Вигадка ${++counter}` },
            }),
            201,
          )
        ).id
      const withNote = await organizationOf()
      const withFile = await organizationOf()
      const untouched = await organizationOf()
      await json(
        await otherKey.call(app, 'POST', `/v1/organizations/${withNote}/notes`, {
          body: { text: `Дзвінок ${++counter}` },
        }),
        201,
      )
      await humanFile('organization', withFile)
      const to = after()

      const report = await undoKey(key.id, from, to)

      for (const [label, id, author] of [
        [
          'заметка другого ключа',
          withNote,
          { actorId: null, apiKeyId: otherKey.id, intakeSourceId: null },
        ],
        ['файл человека', withFile, { actorId: admin.id, apiKeyId: null, intakeSourceId: null }],
      ] as const) {
        expect.soft(await deletedAt('organization', id), label).toBeNull()
        expect.soft(itemsOf(report.items, id), label).toEqual([
          expect.objectContaining({
            field: null,
            outcome: 'skipped',
            reason: 'CHANGED_AFTER_CREATE',
            laterEdit: { ...author, at: expect.any(String) },
          }),
        ])
      }
      expect(await deletedAt('organization', untouched)).not.toBeNull()
      expect(itemsOf(report.items, untouched)).toEqual([
        expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
      ])
    })

    it('к сделке ключа другой ключ добавил заметку — «змінено після створення», заметка не тронута; заметка самого откатываемого ключа сделку не защищает — обе в корзине', async () => {
      const key = await newKey()
      const otherKey = await newKey()
      const from = new Date(Date.now() - 1000)
      const withOtherNote = await keyDeal(key)
      const withOwnNote = await keyDeal(key)
      const otherNote = await addNote(otherKey, withOtherNote)
      const ownNote = await addNote(key, withOwnNote)
      const to = after()

      const report = await undoKey(key.id, from, to)

      expect((await dealRow(withOtherNote)).deleted_at).toBeNull()
      expect(await deletedAt('note', otherNote)).toBeNull()
      expect(itemsOf(report.items, withOtherNote)).toEqual([
        expect.objectContaining({
          reason: 'CHANGED_AFTER_CREATE',
          laterEdit: {
            actorId: null,
            apiKeyId: otherKey.id,
            intakeSourceId: null,
            at: expect.any(String),
          },
        }),
      ])
      expect((await dealRow(withOwnNote)).deleted_at).not.toBeNull()
      expect(await deletedAt('note', ownNote)).not.toBeNull()
      for (const id of [withOwnNote, ownNote]) {
        expect(itemsOf(report.items, id)).toEqual([
          expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
        ])
      }
    })
  })

  describe('поля', () => {
    it('этап, который ключ менял трижды, вернулся к значению до первого изменения; изменение того же ключа после периода — конфликт', async () => {
      const key = await newKey()
      const [thrice, later] = await seedDeals(2)
      const from = new Date(Date.now() - 1000)
      await changeStage(key, thrice ?? '', stage(pipelineA, 1))
      await changeStage(key, thrice ?? '', stage(pipelineA, 2))
      await changeStage(key, thrice ?? '', stage(pipelineA, 1))
      await changeStage(key, later ?? '', stage(pipelineA, 1))
      await new Promise((resolve) => setTimeout(resolve, 20))
      const to = new Date()
      await new Promise((resolve) => setTimeout(resolve, 20))
      await changeStage(key, later ?? '', stage(pipelineA, 2))

      const report = await undoKey(key.id, from, to)

      expect((await dealRow(thrice ?? '')).stage_id).toBe(stage(pipelineA, 0))
      expect(itemsOf(report.items, thrice ?? '')).toEqual([
        expect.objectContaining({ field: 'stageId', outcome: 'reverted', reason: null }),
      ])
      expect((await dealRow(later ?? '')).stage_id).toBe(stage(pipelineA, 2))
      expect(itemsOf(report.items, later ?? '')).toEqual([
        expect.objectContaining({
          field: 'stageId',
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining({ apiKeyId: key.id, actorId: null }),
        }),
      ])
    })
  })

  describe('поля контактов и организаций', () => {
    it('поле, которое ключ менял, а человек — после, — «змінено пізніше» с автором; имя контакта и сайт организации без правки после вернулись, язык контакта — «не відкочується», по полям', async () => {
      const key = await newKey()
      const contact = await json<{ id: string }>(
        await admin.call(app, 'POST', '/v1/contacts', {
          project: projectA,
          body: { firstName: 'Олена' },
        }),
        201,
      )
      const organization = await json<{ id: string }>(
        await admin.call(app, 'POST', '/v1/organizations', {
          project: projectA,
          body: { name: 'Школа' },
        }),
        201,
      )
      const patch = async (
        who: KeyClient | SignedInUser,
        path: string,
        body: Record<string, unknown>,
      ) => {
        const res = await who.call(app, 'PATCH', path, { project: projectA, body })
        expect(res.status, await res.text()).toBe(200)
      }
      const from = new Date(Date.now() - 1000)
      await patch(key, `/v1/contacts/${contact.id}`, {
        firstName: 'Ключ',
        lastName: 'Ключ',
        language: 'ru',
      })
      await patch(key, `/v1/organizations/${organization.id}`, {
        name: 'Ключ',
        website: 'https://key.example',
      })
      await patch(admin, `/v1/contacts/${contact.id}`, { lastName: 'Людина' })
      await patch(admin, `/v1/organizations/${organization.id}`, { name: 'Людина' })
      const to = after()

      const counts = await preview(key.id, from, to)
      expect(counts.fields).toEqual({ reverted: 3, skipped: 2 })
      expect(counts.skipped.CHANGED_AFTER).toBe(2)

      const report = await undoKey(key.id, from, to)

      const changedAfter = (field: string) =>
        expect.objectContaining({
          field,
          outcome: 'skipped',
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining({ actorId: admin.id, apiKeyId: null }),
        })
      // Порядок строк отчёта — не по полю: сравнение по полю.
      const byField = (id: string) =>
        itemsOf(report.items, id).sort((a, b) => (a.field ?? '').localeCompare(b.field ?? ''))
      expect(byField(contact.id)).toEqual([
        expect.objectContaining({ field: 'firstName', outcome: 'reverted', reason: null }),
        expect.objectContaining({ field: 'language', outcome: 'reverted', reason: null }),
        changedAfter('lastName'),
      ])
      expect(byField(organization.id)).toEqual([
        changedAfter('name'),
        expect.objectContaining({ field: 'website', outcome: 'reverted', reason: null }),
      ])
    })
  })

  describe('заметки, файлы и строки товаров', () => {
    it('заметка ключа — в корзине заметок; подготовленные файл — в корзине, строка товаров — удалена', async () => {
      const key = await newKey()
      const [dealId] = await seedDeals(1)
      const product = await h.owner
        .insertInto('product')
        .values({ project_id: projectA, name: `Курс ${++counter}`, price_eur: 10 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const fileId = randomUUID()
      let lineId = ''
      const from = new Date(Date.now() - 1000)
      const note = await addNote(key, dealId ?? '')
      // Файл и строка товаров — подготовленные строки, без истории. Файл настоящим запросом ключа —
      // в actions.test.ts, строка товаров — в тестах ниже.
      await keyOperation(key.id, async (trx) => {
        await trx
          .insertInto('file')
          .values({
            id: fileId,
            project_id: projectA,
            deal_id: dealId ?? '',
            name: 'рахунок.pdf',
            content_type: 'application/pdf',
            size: 10,
            storage_key: `${projectA}/${fileId}`,
            author_id: admin.id,
          })
          .execute()
        ;({ id: lineId } = await trx
          .insertInto('deal_product')
          .values({
            project_id: projectA,
            deal_id: dealId ?? '',
            product_id: product.id,
            quantity: 2,
            unit_price: 10,
            created_by: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow())
      })
      const to = after()

      const report = await undoKey(key.id, from, to)

      expect(await deletedAt('note', note)).not.toBeNull()
      expect(await deletedAt('file', fileId)).not.toBeNull()
      const line = await h.owner
        .selectFrom('deal_product')
        .select('id')
        .where('id', '=', lineId)
        .executeTakeFirst()
      expect(line).toBeUndefined()
      for (const id of [note, fileId, lineId]) {
        expect(itemsOf(report.items, id)).toEqual([
          expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
        ])
      }
      // Строка удалена от имени того, кто откатывает, в истории сделки.
      const history = await h.owner
        .selectFrom('change_log')
        .select(['field', 'actor_id'])
        .where('entity_id', '=', dealId ?? '')
        .where('operation_id', '=', report.id)
        .execute()
      expect(history).toEqual([{ field: 'products', actor_id: admin.id }])
    })

    /** Строка товара, добавленная ключом через API в сделку, которой до него не было в периоде. */
    async function keyLine(key: KeyClient) {
      const [dealId = ''] = await seedDeals(1)
      const product = await h.owner
        .insertInto('product')
        .values({ project_id: projectA, name: `Бронь ${++counter}`, price_eur: 10 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const add = async (who: KeyClient | SignedInUser) => {
        const deal = await json<DealView>(
          await who.call(app, 'POST', `/v1/deals/${dealId}/products`, {
            project: projectA,
            body: {
              productId: product.id,
              quantity: 2.5,
              discount: 1.5,
              discountType: 'amount',
              tax: 20,
              taxMethod: 'exclusive',
              comment: 'Рядок ключа',
            },
          }),
          201,
        )
        return deal.products.at(-1)?.id ?? ''
      }
      return { dealId, lineId: await add(key), add }
    }

    const linesOf = async (dealId: string) =>
      (
        await h.owner
          .selectFrom('deal_product')
          .select('id')
          .where('deal_id', '=', dealId)
          .execute()
      ).map((line) => line.id)

    it('строка товаров, добавленная ключом через API, удалена; удаление самим откатом — не правка после: products — «не відкочується», как в предпросмотре', async () => {
      const key = await newKey()
      const from = new Date(Date.now() - 1000)
      const { dealId, lineId } = await keyLine(key)
      const to = after()
      const counts = await preview(key.id, from, to)

      const report = await undoKey(key.id, from, to)

      expect(await linesOf(dealId)).toEqual([])
      expect(itemsOf(report.items, lineId)).toEqual([
        expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
      ])
      expect(itemsOf(report.items, dealId)).toEqual([
        expect.objectContaining({
          field: 'products',
          outcome: 'skipped',
          reason: 'NOT_UNDOABLE',
          laterEdit: null,
        }),
      ])
      expect(counts.skipped).toMatchObject({ NOT_UNDOABLE: 1, CHANGED_AFTER: 0 })
      expect(report.counts).toEqual(counts)
    })

    it('после ключа строки сделки менял другой пользователь: строка ключа осталась, products — «змінено після» с этим пользователем, как в предпросмотре', async () => {
      const key = await newKey()
      const editor = await h.signIn('user')
      await h.addMember(projectA, editor.id, 'admin')
      const from = new Date(Date.now() - 1000)
      const { dealId, lineId, add } = await keyLine(key)
      const humanLine = await add(editor)
      const to = after()
      const counts = await preview(key.id, from, to)

      const report = await undoKey(key.id, from, to)

      expect((await linesOf(dealId)).sort()).toEqual([lineId, humanLine].sort())
      const laterEdit = expect.objectContaining({ actorId: editor.id, apiKeyId: null })
      expect(itemsOf(report.items, lineId)).toEqual([
        expect.objectContaining({ field: null, reason: 'CHANGED_AFTER_CREATE', laterEdit }),
      ])
      expect(itemsOf(report.items, dealId)).toEqual([
        expect.objectContaining({ field: 'products', reason: 'CHANGED_AFTER', laterEdit }),
      ])
      expect(report.counts).toEqual(counts)
    })

    it('ключ изменил скидку, налог, примечание и количество чужой строки — «не відкочується», строка как у ключа; прежние значения — в истории', async () => {
      const key = await newKey()
      const { dealId, lineId } = await keyLine(key)
      const [before] = (
        await json<DealView>(
          await admin.call(app, 'GET', `/v1/deals/${dealId}`, { project: projectA }),
        )
      ).products
      const from = new Date()
      const change = { quantity: 0.5, discount: 7, discountType: 'percentage', comment: 'Інша' }
      const changed = await json<DealView>(
        await key.call(app, 'PUT', `/v1/deals/${dealId}/products/${lineId}`, {
          project: projectA,
          body: change,
        }),
      )
      expect(changed.products[0]).toMatchObject({ ...change, tax: 20 })
      const to = after()

      const report = await undoKey(key.id, from, to)

      expect(itemsOf(report.items, dealId)).toEqual([
        expect.objectContaining({ field: 'products', outcome: 'skipped', reason: 'NOT_UNDOABLE' }),
      ])
      const now = await json<DealView>(
        await admin.call(app, 'GET', `/v1/deals/${dealId}`, { project: projectA }),
      )
      expect(now.products).toEqual(changed.products)
      const logged = await h.owner
        .selectFrom('change_log')
        .select('before')
        .where('entity_id', '=', dealId)
        .where('field', '=', 'products')
        .orderBy('occurred_at', 'desc')
        .limit(1)
        .executeTakeFirst()
      expect(logged?.before).toEqual([before])
    })

    it('строку товаров ключа человек потом менял (строки товаров сделки) — «змінено після створення», строка осталась', async () => {
      const key = await newKey()
      const [dealId] = await seedDeals(1)
      const product = await h.owner
        .insertInto('product')
        .values({ project_id: projectA, name: `Курс ${++counter}`, price_eur: 10 })
        .returning('id')
        .executeTakeFirstOrThrow()
      let lineId = ''
      const from = new Date(Date.now() - 1000)
      await keyOperation(key.id, async (trx) => {
        ;({ id: lineId } = await trx
          .insertInto('deal_product')
          .values({
            project_id: projectA,
            deal_id: dealId ?? '',
            product_id: product.id,
            quantity: 1,
            unit_price: 10,
            created_by: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow())
      })
      const res = await admin.call(app, 'PUT', `/v1/deals/${dealId}/products/${lineId}`, {
        project: projectA,
        body: { quantity: 3 },
      })
      expect(res.status, await res.text()).toBe(200)
      const to = after()

      const report = await undoKey(key.id, from, to)

      const line = await h.owner
        .selectFrom('deal_product')
        .select('quantity')
        .where('id', '=', lineId)
        .executeTakeFirst()
      expect(line).toEqual({ quantity: '3.000000' })
      expect(itemsOf(report.items, lineId)).toEqual([
        expect.objectContaining({
          reason: 'CHANGED_AFTER_CREATE',
          laterEdit: expect.objectContaining({ actorId: admin.id }),
        }),
      ])
    })

    it('строку товаров ключа защищает правка строк товаров сделки другим ключом или массовой операцией; строка в сделке ключа без чужих правок удалена, сделка — в корзине', async () => {
      const key = await newKey()
      const otherKey = await newKey()
      const [byOtherKey, byBulk] = await seedDeals(2)
      const product = await h.owner
        .insertInto('product')
        .values({ project_id: projectA, name: `Курс ${++counter}`, price_eur: 10 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const from = new Date(Date.now() - 1000)
      const keyDealId = await keyDeal(key)
      const lines: Record<string, string> = {}
      // Строки товаров — подготовленные, одной операцией ключа и без истории сделки.
      await keyOperation(key.id, async (trx) => {
        for (const dealId of [byOtherKey ?? '', byBulk ?? '', keyDealId]) {
          const line = await trx
            .insertInto('deal_product')
            .values({
              project_id: projectA,
              deal_id: dealId,
              product_id: product.id,
              quantity: 1,
              unit_price: 10,
              created_by: null,
            })
            .returning('id')
            .executeTakeFirstOrThrow()
          lines[dealId] = line.id
        }
      })
      const products = { field: 'products', before: [], after: [{ quantity: 2 }] }
      await keyOperation(otherKey.id, (_trx, author) =>
        recordChanges(author, { type: 'deal', id: byOtherKey ?? '' }, [products]),
      )
      // Массовая операция строки товаров не меняет: её строка `products` — подготовленная, в той
      // же операции, что и смена этапа.
      const jobId = await bulkStage(byBulk ?? '', stage(pipelineA, 1))
      await withProject(h.appDb, projectA, async (trx) => {
        await describeOperation(trx, {
          kind: 'bulk',
          id: await bulkOperationId(trx, jobId),
          bulkJobId: jobId,
          actorId: admin.id,
        })
        await recordChanges(
          { db: trx, projectId: projectA, actorId: admin.id },
          { type: 'deal', id: byBulk ?? '' },
          [products],
        )
      })
      const to = after()

      const report = await undoKey(key.id, from, to)

      const lineRow = (id: string | undefined) =>
        h.owner
          .selectFrom('deal_product')
          .select('id')
          .where('id', '=', id ?? '')
          .executeTakeFirst()
      for (const [label, dealId, author] of [
        [
          'другой ключ',
          byOtherKey ?? '',
          { actorId: null, apiKeyId: otherKey.id, intakeSourceId: null },
        ],
        [
          'массовая операция',
          byBulk ?? '',
          { actorId: admin.id, apiKeyId: null, intakeSourceId: null },
        ],
      ] as const) {
        expect.soft(await lineRow(lines[dealId]), label).toBeDefined()
        expect.soft(itemsOf(report.items, lines[dealId] ?? ''), label).toEqual([
          expect.objectContaining({
            field: null,
            outcome: 'skipped',
            reason: 'CHANGED_AFTER_CREATE',
            laterEdit: { ...author, at: expect.any(String) },
          }),
        ])
      }
      // Удаление строки самим откатом пишет строку `products` в историю сделки ключа — это не
      // правка после создания: сделка тоже в корзине.
      expect(await lineRow(lines[keyDealId])).toBeUndefined()
      expect((await dealRow(keyDealId)).deleted_at).not.toBeNull()
      for (const id of [lines[keyDealId] ?? '', keyDealId]) {
        expect(itemsOf(report.items, id)).toEqual([
          expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
        ])
      }
    })
  })

  describe('правки и удаления заметок ключом', () => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, 20))

    const noteRow = (id: string) =>
      h.owner
        .selectFrom('note')
        .select(['text', 'deleted_at'])
        .where('id', '=', id)
        .executeTakeFirst()

    async function editNote(key: KeyClient, dealId: string, id: string, text: string) {
      const res = await key.call(app, 'PATCH', `/v1/deals/${dealId}/notes/${id}`, {
        project: projectA,
        body: { text },
      })
      expect(res.status, await res.text()).toBe(200)
    }

    async function removeNote(key: KeyClient, dealId: string, id: string) {
      const res = await key.call(app, 'DELETE', `/v1/deals/${dealId}/notes/${id}`, {
        project: projectA,
      })
      expect(res.status, await res.text()).toBe(204)
    }

    /** Строки истории заметки `id`, записанные откатом `undoId`. */
    const undoRows = (id: string, undoId: string) =>
      h.owner
        .selectFrom('change_log')
        .select(['field', 'before', 'after', 'actor_id', 'actor_api_key_id'])
        .where('entity_type', '=', 'note')
        .where('entity_id', '=', id)
        .where('operation_id', '=', undoId)
        .execute()

    /** Заметки в ленте сделки `dealId` (не в корзине). */
    const feed = async (dealId: string) =>
      (
        await json<Page<{ id: string }>>(
          await admin.call(app, 'GET', `/v1/deals/${dealId}/notes`, { project: projectA }),
        )
      ).data.map((note) => note.id)

    // Тикет crm-history/12 пишет прежний текст заметки и кладёт удалённую ключом заметку в
    // корзину; откат возвращает поля `text` и `deletedAt` по правилу «после меняли — не трогаем»
    // (тикет crm-history/13).
    it('ключ в периоде дважды переписал свою старую заметку — текст до первой правки; в истории заметки строка `text` от администратора с операцией отката', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const note = await addNote(key, dealId)
      const original = (await noteRow(note))?.text
      await pause()
      const from = new Date()
      await pause()
      await editNote(key, dealId, note, 'Перша правка ключем')
      await editNote(key, dealId, note, 'Друга правка ключем')
      const to = after()

      const counts = await preview(key.id, from, to)
      expect(counts.records).toEqual({ reverted: 1, skipped: 0 })
      expect(counts.fields).toEqual({ reverted: 1, skipped: 0 })

      const report = await undoKey(key.id, from, to)

      expect(await noteRow(note)).toEqual({ text: original, deleted_at: null })
      expect(itemsOf(report.items, note)).toEqual([
        expect.objectContaining({ field: 'text', outcome: 'reverted', reason: null }),
      ])
      expect(await undoRows(note, report.started.undoId)).toEqual([
        {
          field: 'text',
          before: 'Друга правка ключем',
          after: original,
          actor_id: admin.id,
          actor_api_key_id: null,
        },
      ])
    })

    // Тикет crm-deals/24: таблица и 100 000 символов живут в истории целиком и возвращаются откатом.
    it('откат правки ключом возвращает длинную заметку с таблицей целиком', async () => {
      const table =
        '<table><tr><th colspan="2">Курс</th></tr><tr><td>А</td><td>300 €</td></tr></table>'
      const long = `${table}<p>${'ї'.repeat(100_000 - table.length - 7)}</p>`
      expect(long).toHaveLength(100_000)
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const note = await addNote(key, dealId)
      await editNote(key, dealId, note, long)
      await pause()
      const from = new Date()
      await pause()
      await editNote(key, dealId, note, 'коротко')
      const to = after()

      const report = await undoKey(key.id, from, to)

      expect((await noteRow(note))?.text).toBe(long)
      expect(await undoRows(note, report.started.undoId)).toEqual([
        expect.objectContaining({ field: 'text', before: 'коротко', after: long }),
      ])
      // Отчёт отката текста заметки не несёт — только поле и исход.
      expect(JSON.stringify(report.items).length).toBeLessThan(5_000)
    })

    // Тикет crm-pipedrive-look/45: note.text — HTML заметки. Строки истории до миграции 0057 —
    // простой текст; строка истории могла попасть в базу и мимо API. Откат прогоняет прежний
    // текст через ту же нормализацию, что запись заметки: простой текст — экранированный HTML с
    // <br>, HTML — sanitizeNoteHtml.
    it.each([
      ['простой текст из истории до миграции', 'a < b\nc', 'a &lt; b<br>c'],
      [
        'HTML со <script> и onclick',
        '<b onclick="x()">було</b><script>alert(1)</script>',
        '<b>було</b>',
      ],
    ])(
      'откат правки ключом: прежний текст — %s — в note.text очищенным HTML',
      async (_name, before, expected) => {
        const key = await newKey()
        const [dealId = ''] = await seedDeals(1)
        const note = await addNote(key, dealId)
        await pause()
        const from = new Date()
        await pause()
        await editNote(key, dealId, note, '<i>правка ключем</i>')
        const to = after()
        await sql`
        update change_log set before = ${JSON.stringify(before)}::jsonb
        where entity_type = 'note' and entity_id = ${note} and field = 'text'
      `.execute(h.owner)

        const report = await undoKey(key.id, from, to)

        expect(await noteRow(note)).toEqual({ text: expected, deleted_at: null })
        expect(itemsOf(report.items, note)).toEqual([
          expect.objectContaining({ field: 'text', outcome: 'reverted', reason: null }),
        ])
        expect(await undoRows(note, report.started.undoId)).toEqual([
          expect.objectContaining({
            field: 'text',
            before: '<i>правка ключем</i>',
            after: expected,
          }),
        ])
      },
    )

    // Находка max-review PR #237: откат шёл своей копией цепочки записи заметки — пять очисток
    // sanitize-html и без предела длины; «<b>»×33 333 в истории держал задание 12–15 с. Теперь
    // откат и запись — одна функция (notes/note-text.ts): вложенность глубже MAX_NOTE_DEPTH
    // отклоняется до очистки, длина очищенного HTML — сразу после единственной очистки.
    it.each([
      ['«<b>»×33 333 (~100 КБ)', '<b>'.repeat(33_333)],
      // Разбор до очистки видит CDATA так же, как sanitize-html; содержимое <iframe> она
      // разбирает ещё раз как HTML — предел держит сама очистка.
      ['<![CDATA[ и «<b>»×33 330', `<![CDATA[${'<b>'.repeat(33_330)}`],
      ['<iframe> и «<b>»×33 330', `<iframe>${'<b>'.repeat(33_330)}`],
      [
        `вложенность глубже ${MAX_NOTE_DEPTH}`,
        `${'<b>'.repeat(MAX_NOTE_DEPTH + 1)}було${'</b>'.repeat(MAX_NOTE_DEPTH + 1)}`,
      ],
      ['100 001 символ после очистки', `<b>${'x'.repeat(100_001 - 7)}</b>`],
    ])(
      'откат правки ключом: прежний текст — %s — отказ INVALID_VALUE быстро, заметка не меняется',
      async (_name, before) => {
        const key = await newKey()
        const [dealId = ''] = await seedDeals(1)
        const note = await addNote(key, dealId)
        await pause()
        const from = new Date()
        await pause()
        await editNote(key, dealId, note, '<i>правка ключем</i>')
        const to = after()
        await sql`
        update change_log set before = ${JSON.stringify(before)}::jsonb
        where entity_type = 'note' and entity_id = ${note} and field = 'text'
      `.execute(h.owner)

        const started = performance.now()
        const report = await undoKey(key.id, from, to)
        // Весь откат (запрос, задание, отчёт); бюджет — с запасом на медленный CI.
        expect(performance.now() - started).toBeLessThan(2000)

        expect(await noteRow(note)).toEqual({ text: '<i>правка ключем</i>', deleted_at: null })
        expect(itemsOf(report.items, note)).toEqual([
          expect.objectContaining({
            outcome: 'skipped',
            reason: 'REFUSED',
            detail: 'INVALID_VALUE',
          }),
        ])
      },
    )

    it('ключ в периоде удалил свою старую заметку — после отката она снова в ленте записи, не в корзине; в истории `deletedAt` от отката', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const note = await addNote(key, dealId)
      await pause()
      const from = new Date()
      await pause()
      await removeNote(key, dealId, note)
      const to = after()
      expect(await feed(dealId)).not.toContain(note)

      const report = await undoKey(key.id, from, to)

      expect(itemsOf(report.items, note)).toEqual([
        expect.objectContaining({ field: 'deletedAt', outcome: 'reverted', reason: null }),
      ])
      expect(
        await h.owner
          .selectFrom('note')
          .select(['deleted_at', 'deleted_by', 'deleted_by_api_key_id'])
          .where('id', '=', note)
          .executeTakeFirst(),
      ).toEqual({ deleted_at: null, deleted_by: null, deleted_by_api_key_id: null })
      expect(await feed(dealId)).toContain(note)
      expect(await undoRows(note, report.started.undoId)).toEqual([
        {
          field: 'deletedAt',
          before: expect.any(String),
          after: null,
          actor_id: admin.id,
          actor_api_key_id: null,
        },
      ])
    })

    it('после меняли — не трогаем, по полям: удалённую ключом заметку человек вернул из корзины, переписанную тот же ключ переписал после периода — «змінено після операції» с автором; переписанную человек потом удалил — «у кошику», стёр из корзины — «видалено остаточно»', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const restored = await addNote(key, dealId)
      const rewritten = await addNote(key, dealId)
      const erased = await addNote(key, dealId)
      const trashed = await addNote(key, dealId)
      await pause()
      const from = new Date()
      await pause()
      await removeNote(key, dealId, restored)
      await editNote(key, dealId, trashed, 'Правка перед кошиком')
      await editNote(key, dealId, rewritten, 'Правка в періоді')
      await editNote(key, dealId, erased, 'Правка перед видаленням')
      await pause()
      const to = new Date()
      await pause()
      // (а) Человек вернул заметку из корзины.
      const back = await admin.call(app, 'POST', `/v1/deals/${dealId}/notes/${restored}/restore`, {
        project: projectA,
      })
      expect(back.status, await back.text()).toBe(200)
      // (б) Тот же ключ переписал заметку после периода.
      await editNote(key, dealId, rewritten, 'Правка після періоду')
      // (в) Человек удаляет заметку в корзину (тикет crm-deals/30), а одну стирает и оттуда —
      // вместе с её историей.
      for (const path of [trashed, erased, `${erased}/permanent`]) {
        const del = await admin.call(app, 'DELETE', `/v1/deals/${dealId}/notes/${path}`, {
          project: projectA,
        })
        expect(del.status, await del.text()).toBe(204)
      }

      const report = await undoKey(key.id, from, to)

      expect.soft(itemsOf(report.items, restored)).toEqual([
        expect.objectContaining({
          field: 'deletedAt',
          outcome: 'skipped',
          reason: 'CHANGED_AFTER',
          laterEdit: {
            actorId: admin.id,
            apiKeyId: null,
            intakeSourceId: null,
            at: expect.any(String),
          },
        }),
      ])
      expect.soft((await noteRow(restored))?.deleted_at).toBeNull()
      expect.soft(itemsOf(report.items, rewritten)).toEqual([
        expect.objectContaining({
          field: 'text',
          outcome: 'skipped',
          reason: 'CHANGED_AFTER',
          laterEdit: {
            actorId: null,
            apiKeyId: key.id,
            intakeSourceId: null,
            at: expect.any(String),
          },
        }),
      ])
      expect
        .soft(await noteRow(rewritten))
        .toEqual({ text: 'Правка після періоду', deleted_at: null })
      expect(itemsOf(report.items, erased)).toEqual([
        expect.objectContaining({ field: null, outcome: 'skipped', reason: 'PURGED' }),
      ])
      expect(await noteRow(erased)).toBeUndefined()
      expect(itemsOf(report.items, trashed)).toEqual([
        expect.objectContaining({ field: null, outcome: 'skipped', reason: 'TRASHED_AFTER' }),
      ])
      expect((await noteRow(trashed))?.text).toBe('Правка перед кошиком')
      for (const id of [restored, rewritten, trashed]) {
        expect(await undoRows(id, report.started.undoId)).toEqual([])
      }
    })

    it('заметку ключ создал и переписал в периоде — в корзине, одна строка «повернуто» без строк полей; созданную в периоде и переписанную после периода — «змінено після створення»', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      await pause()
      const from = new Date()
      await pause()
      const kept = await addNote(key, dealId)
      await editNote(key, dealId, kept, 'Уточнено ключем')
      const later = await addNote(key, dealId)
      await pause()
      const to = new Date()
      await pause()
      await editNote(key, dealId, later, 'Уточнено після періоду')

      const report = await undoKey(key.id, from, to)

      expect(itemsOf(report.items, kept)).toEqual([
        expect.objectContaining({ field: null, outcome: 'reverted', reason: null }),
      ])
      expect((await noteRow(kept))?.deleted_at).not.toBeNull()
      expect(itemsOf(report.items, later)).toEqual([
        expect.objectContaining({
          field: null,
          outcome: 'skipped',
          reason: 'CHANGED_AFTER_CREATE',
          laterEdit: {
            actorId: null,
            apiKeyId: key.id,
            intakeSourceId: null,
            at: expect.any(String),
          },
        }),
      ])
      expect(await noteRow(later)).toEqual({ text: 'Уточнено після періоду', deleted_at: null })
    })

    it('заметку ключ создал и удалил в периоде — «повернуто» без действия: она в корзине, отказа обработчика нет; в предпросмотре и итоге — среди вернувшихся', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const from = new Date(Date.now() - 1000)
      const gone = await addNote(key, dealId)
      await removeNote(key, dealId, gone)
      const to = after()

      const counts = await preview(key.id, from, to)
      expect(counts.records).toEqual({ reverted: 1, skipped: 0 })
      expect(counts.skipped.TRASHED_AFTER).toBe(0)

      const report = await undoKey(key.id, from, to)

      expect(
        itemsOf(report.items, gone).map(({ field, outcome, reason }) => ({
          field,
          outcome,
          reason,
        })),
      ).toEqual([{ field: null, outcome: 'reverted', reason: null }])
      expect(report.counts.records).toEqual({ reverted: 1, skipped: 0 })
      expect(report.counts.skipped.TRASHED_AFTER).toBe(0)
      expect((await noteRow(gone))?.deleted_at).not.toBeNull()
      const errors = await h.owner
        .selectFrom('bulk_job_error')
        .select('code')
        .where('bulk_job_id', '=', report.started.bulkJobId)
        .execute()
      expect(errors).toEqual([])
    })

    it('прежние строки `updatedAt` заметки (до тикета 12, без текста) — «не відкочується» на поле, заметка не тронута', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const note = await addNote(key, dealId)
      const before = await noteRow(note)
      await pause()
      const from = new Date()
      await pause()
      // Так правку заметки ключом записывал тикет crm-history/05: время правки, без текста.
      await keyOperation(key.id, (_trx, author) =>
        recordChanges(author, { type: 'note', id: note }, [
          { field: 'updatedAt', before: null, after: new Date().toISOString() },
        ]),
      )
      const to = after()

      const report = await undoKey(key.id, from, to)

      expect(itemsOf(report.items, note)).toEqual([
        expect.objectContaining({ field: 'updatedAt', outcome: 'skipped', reason: 'NOT_UNDOABLE' }),
      ])
      expect(await noteRow(note)).toEqual(before)
    })

    it('у откатывающего после запуска нет права на сделку заметки — «немає прав», текст и корзина не тронуты', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const edited = await addNote(key, dealId)
      const removed = await addNote(key, dealId)
      await pause()
      const from = new Date()
      await pause()
      await editNote(key, dealId, edited, 'Переписано ключем')
      await removeNote(key, dealId, removed)
      const to = after()
      const second = await h.signIn('user')
      await h.addMember(projectA, second.id, 'admin')
      const started = await json<UndoStarted>(
        await second.call(app, 'POST', `/v1/api-keys/${key.id}/undo`, {
          project: projectA,
          body: period(from, to),
        }),
        202,
      )
      // Менеджер: охват сделок — свои; сделка — администратора.
      await h.owner
        .updateTable('project_member')
        .set({
          role_id: h.owner
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', projectA)
            .where('template_key', '=', 'manager'),
        })
        .where('project_id', '=', projectA)
        .where('user_id', '=', second.id)
        .execute()

      await run(started.bulkJobId)

      const report = await json<UndoProgress>(
        await second.call(app, 'GET', `/v1/history/undos/${started.undoId}?limit=200`, {
          project: projectA,
        }),
      )
      for (const id of [edited, removed]) {
        expect(itemsOf(report.items, id)).toEqual([
          expect.objectContaining({ field: null, outcome: 'skipped', reason: 'NO_PERMISSION' }),
        ])
        expect(await undoRows(id, started.undoId)).toEqual([])
      }
      expect(await noteRow(edited)).toEqual({ text: 'Переписано ключем', deleted_at: null })
      expect((await noteRow(removed))?.deleted_at).not.toBeNull()
    })

    it('вернуть заметку из корзины без права «корзина: изменять» — отказ PERMISSION_DENIED («немає прав»), заметка остаётся в корзине', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const note = await addNote(key, dealId)
      await removeNote(key, dealId, note)
      // Сделки — все права и охват «все», корзина — только смотреть.
      const full = fullPermissions()
      const roleId = await createRole(h, projectA, {
        ...full,
        actions: { ...full.actions, trash: ['view'] },
      })
      const user = await h.signIn('user')
      await h.addMember(projectA, user.id, 'manager')
      await h.owner
        .updateTable('project_member')
        .set({ role_id: roleId })
        .where('project_id', '=', projectA)
        .where('user_id', '=', user.id)
        .execute()
      const handler = UNDO_REGISTRY.get('note')

      const outcome = withProject(h.appDb, projectA, async (trx) => {
        const access = await loadMemberAccess(trx, user.id)
        if (!access) throw new Error('не участник проекта')
        const ctx = await undoContext(trx, randomUUID(), user.id, access)
        await handler?.states(trx, [note], { lock: true })
        await handler?.revert?.(trx, note, [{ field: 'deletedAt', value: null }], ctx)
      })

      await expect(outcome).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect((await noteRow(note))?.deleted_at).not.toBeNull()
    })

    it('заметку ключа стёрли окончательно не им — «видалено остаточно», не «не відкочується»', async () => {
      const key = await newKey()
      const [dealId = ''] = await seedDeals(1)
      const from = new Date(Date.now() - 1000)
      const created = await addNote(key, dealId)
      const old = await addNote(key, dealId)
      await editNote(key, dealId, old, 'Переписано ключем')
      // Окончательное удаление из корзины — не запрос ключа: строки удаления ключом нет.
      await h.owner.deleteFrom('note').where('id', 'in', [created, old]).execute()
      const to = after()

      const report = await undoKey(key.id, from, to)

      for (const id of [created, old]) {
        expect(itemsOf(report.items, id)).toEqual([
          expect.objectContaining({ field: null, outcome: 'skipped', reason: 'PURGED' }),
        ])
      }
    })

    it('правка и удаление заметки человеком — в истории под его именем, операции ключа нет (тикет crm-deals/30)', async () => {
      const [dealId = ''] = await seedDeals(1)
      const edited = await addNote(admin, dealId)
      const removed = await addNote(admin, dealId)
      const patch = await admin.call(app, 'PATCH', `/v1/deals/${dealId}/notes/${edited}`, {
        project: projectA,
        body: { text: 'Переписано людиною' },
      })
      expect(patch.status, await patch.text()).toBe(200)
      const del = await admin.call(app, 'DELETE', `/v1/deals/${dealId}/notes/${removed}`, {
        project: projectA,
      })
      expect(del.status, await del.text()).toBe(204)

      const rows = await h.owner
        .selectFrom('change_log')
        .select(['entity_id', 'field', 'actor_id', 'operation_id'])
        .where('entity_id', 'in', [edited, removed])
        .execute()
      expect(rows).toHaveLength(2)
      const byAdmin = { actor_id: admin.id, operation_id: null }
      expect(rows).toEqual(
        expect.arrayContaining([
          { ...byAdmin, entity_id: edited, field: 'text' },
          { ...byAdmin, entity_id: removed, field: 'deletedAt' },
        ]),
      )
    })
  })

  describe('слияния', () => {
    /**
     * Подготовленное слияние двух новых контактов, как его записала бы служба слияния
     * (merge/contacts.ts): строка слияния, отметка у слитого контакта, история обоих.
     */
    /** Два новых контакта служебным подключением: оставшийся и слитый. */
    async function contactPair(): Promise<{ survivor: string; merged: string }> {
      const contacts = await h.owner
        .insertInto('contact')
        .values([
          { project_id: projectA, first_name: `Основна ${++counter}`, last_name: 'Вигадана' },
          { project_id: projectA, first_name: `Дубль ${++counter}`, last_name: 'Вигадана' },
        ])
        .returning('id')
        .execute()
      return { survivor: contacts[0]?.id ?? '', merged: contacts[1]?.id ?? '' }
    }

    async function prepareMerge(
      trx: Transaction<Database>,
      author: ChangeAuthor,
      pair?: { survivor: string; merged: string },
    ): Promise<{ mergeId: string; survivor: string; merged: string }> {
      const { survivor, merged } = pair ?? (await contactPair())
      const { id: mergeId } = await trx
        .insertInto('merge_record')
        .values({
          project_id: projectA,
          entity_type: 'contact',
          survivor_id: survivor,
          merged_id: merged,
          merged_by: admin.id,
          merged_at: sql<Date>`clock_timestamp()`,
          undo_until: sql<Date>`now() + interval '30 days'`,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('contact')
        .set({ merged_into_id: survivor, merged_at: sql`clock_timestamp()` })
        .where('id', '=', merged)
        .execute()
      await recordChanges(author, { type: 'contact', id: survivor }, [
        { field: 'mergedContactId', before: null, after: merged },
      ])
      await recordChanges(author, { type: 'contact', id: merged }, [
        { field: 'mergedIntoId', before: null, after: survivor },
      ])
      return { mergeId, survivor, merged }
    }

    it('слияние с автором-ключом — в разделе слияний со ссылкой на слияние, записи не разъединены; слияние человека за тот же период — нет; раздел не входит в числа, журнал запуска совпадает с ответом', async () => {
      const key = await newKey()
      const otherKey = await newKey()
      const from = new Date(Date.now() - 1000)
      // Ту же пару раньше слил человек и откатил слияние: это слияние не ключа.
      const pair = await contactPair()
      const { id: earlier } = await h.owner
        .insertInto('merge_record')
        .values({
          project_id: projectA,
          entity_type: 'contact',
          survivor_id: pair.survivor,
          merged_id: pair.merged,
          merged_by: admin.id,
          undo_until: sql<Date>`now() + interval '30 days'`,
          undone_by: admin.id,
          undone_at: sql<Date>`now()`,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      // Слияние ключу пока закрыто (merge_record.merged_by — только пользователь): подготовленное
      // слияние в операции ключа.
      let byKey = { mergeId: '', survivor: '', merged: '' }
      await keyOperation(key.id, async (trx, author) => {
        byKey = await prepareMerge(trx, author, pair)
      })
      // Слияние человека в том же периоде — своей транзакцией, без операции; другого ключа — в
      // его операции.
      const byHuman = await withProject(h.appDb, projectA, (trx) =>
        prepareMerge(trx, { db: trx, projectId: projectA, actorId: admin.id }),
      )
      let byOtherKey = { mergeId: '' }
      await keyOperation(otherKey.id, async (trx, author) => {
        byOtherKey = await prepareMerge(trx, author)
      })
      const to = after()
      const counts = await preview(key.id, from, to)

      const report = await undoKey(key.id, from, to)

      expect(report.items.filter((i) => i.entityType === MERGE_ENTITY)).toEqual([
        {
          entityType: MERGE_ENTITY,
          entityId: byKey.mergeId,
          // У слияния названия нет (тикет crm-build/16).
          title: null,
          field: null,
          outcome: 'skipped',
          reason: 'MERGED',
          detail: null,
          laterEdit: null,
          mergedIntoId: byKey.survivor,
        },
      ])
      for (const id of [earlier, byHuman.mergeId, byOtherKey.mergeId]) {
        expect(report.items.map((i) => i.entityId)).not.toContain(id)
      }
      const contacts = await h.owner
        .selectFrom('contact')
        .select(['id', 'merged_into_id'])
        .where('id', 'in', [byKey.merged, byHuman.merged])
        .execute()
      expect(new Map(contacts.map((c) => [c.id, c.merged_into_id]))).toEqual(
        new Map([
          [byKey.merged, byKey.survivor],
          [byHuman.merged, byHuman.survivor],
        ]),
      )
      const records = await h.owner
        .selectFrom('merge_record')
        .select('undone_at')
        .where('id', 'in', [byKey.mergeId, byHuman.mergeId])
        .execute()
      expect(records).toEqual([{ undone_at: null }, { undone_at: null }])
      // Записи ключа: слитый контакт — MERGED, оставшийся — поле без отката. Строка раздела
      // слияний в числа не входит: одно слияние — один пропуск MERGED, а не два.
      expect(counts.records).toEqual({ reverted: 0, skipped: 2 })
      expect(counts.skipped.MERGED).toBe(1)
      expect(report.counts).toEqual(counts)
      expect(report.started.preview).toEqual(counts)
      const audit = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('action', '=', 'history.undo_started')
        .where('entity_id', '=', report.id)
        .executeTakeFirstOrThrow()
      expect(audit.details).toMatchObject({ preview: report.started.preview, sections: 1 })
      // Итог в журнале (и в событии operation.undone) — те же числа, без раздела слияний.
      const done = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('action', '=', 'history.undone')
        .where('entity_id', '=', report.id)
        .executeTakeFirstOrThrow()
      expect(done.details).toMatchObject({ counts: report.counts })
    })
  })

  describe('права', () => {
    it('не-администратор — 403; ключ API — 403 API_KEY_NOT_ALLOWED; ключ источника регистраций — 404', async () => {
      const key = await newKey()
      const [dealId] = await seedDeals(1)
      const from = new Date(Date.now() - 1000)
      await changeStage(key, dealId ?? '', stage(pipelineA, 1))
      const to = after()
      const body = period(from, to)
      for (const path of [`/v1/api-keys/${key.id}/undo/preview`, `/v1/api-keys/${key.id}/undo`]) {
        expect(
          await problem(await head.call(app, 'POST', path, { project: projectA, body }), 403),
        ).toBe('UNDO_FORBIDDEN' satisfies UndoErrorCode)
        expect(await problem(await key.call(app, 'POST', path, { body }), 403)).toBe(
          'API_KEY_NOT_ALLOWED',
        )
      }
      for (const path of [
        `/v1/api-keys/${intakeSourceA}/undo/preview`,
        `/v1/api-keys/${intakeSourceA}/undo`,
      ]) {
        expect(
          await problem(await admin.call(app, 'POST', path, { project: projectA, body }), 404),
        ).toBe('API_KEY_NOT_FOUND' satisfies UndoErrorCode)
      }
      expect((await dealRow(dealId ?? '')).stage_id).toBe(stage(pipelineA, 1))
      const undos = await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('kind', '=', 'undo')
        .where('undo_api_key_id', '=', key.id)
        .execute()
      expect(undos).toEqual([])
    })

    it('отозванный ключ выбирается; период проверяется', async () => {
      const key = await newKey()
      const [dealId] = await seedDeals(1)
      const from = new Date(Date.now() - 1000)
      await changeStage(key, dealId ?? '', stage(pipelineA, 1))
      const to = after()
      const revoked = await admin.call(app, 'POST', `/v1/api-keys/${key.id}/revoke`, {
        project: projectA,
      })
      expect(revoked.status, await revoked.text()).toBe(200)
      const path = `/v1/api-keys/${key.id}/undo/preview`
      for (const body of [
        {},
        { from: from.toISOString() },
        { from: 'вчора', to: to.toISOString() },
        // Без часового пояса: сервер прочёл бы время по своему поясу.
        { from: from.toISOString().replace('Z', ''), to: to.toISOString() },
        { ...period(from, to), extra: true },
        period(to, from),
      ]) {
        expect(
          await problem(await admin.call(app, 'POST', path, { project: projectA, body }), 400),
        ).toBe('INVALID_PERIOD' satisfies UndoErrorCode)
      }
      // Дня нет в календаре (тикет crm-integrations-api/28): Date молча взял бы 2 марта, и откат
      // захватил бы лишние дни. Отказ — и у предпросмотра, и у запуска.
      for (const url of [path, `/v1/api-keys/${key.id}/undo`]) {
        for (const [body, field] of [
          [{ from: '2026-02-30T00:00:00Z', to: to.toISOString() }, 'from'],
          [{ from: from.toISOString(), to: '2999-02-30T00:00:00+02:00' }, 'to'],
        ] as const) {
          const res = await admin.call(app, 'POST', url, { project: projectA, body })
          expect(res.status, field).toBe(400)
          expect(await res.json()).toMatchObject({
            code: 'INVALID_PERIOD' satisfies UndoErrorCode,
            details: { path: field },
          })
        }
      }
      const longAgo = new Date(Date.now() - 31 * 24 * 3_600_000)
      expect(
        await problem(
          await admin.call(app, 'POST', path, { project: projectA, body: period(longAgo, to) }),
          409,
        ),
      ).toBe('UNDO_EXPIRED' satisfies UndoErrorCode)

      await undoKey(key.id, from, to)

      expect((await dealRow(dealId ?? '')).stage_id).toBe(stage(pipelineA, 0))
    })
  })

  describe('права на заметки, файлы и строки товаров', () => {
    /** Заметка ключа (через API), подготовленные файл и строка товаров ключа к сделке `dealId`. */
    async function keyAttachments(key: KeyClient, dealId: string) {
      const product = await h.owner
        .insertInto('product')
        .values({ project_id: projectA, name: `Курс ${++counter}`, price_eur: 10 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const note = await addNote(key, dealId)
      const fileId = randomUUID()
      let lineId = ''
      await keyOperation(key.id, async (trx) => {
        await trx
          .insertInto('file')
          .values({
            id: fileId,
            project_id: projectA,
            deal_id: dealId,
            name: 'рахунок.pdf',
            content_type: 'application/pdf',
            size: 10,
            storage_key: `${projectA}/${fileId}`,
            author_id: admin.id,
          })
          .execute()
        ;({ id: lineId } = await trx
          .insertInto('deal_product')
          .values({
            project_id: projectA,
            deal_id: dealId,
            product_id: product.id,
            quantity: 1,
            unit_price: 10,
            created_by: null,
          })
          .returning('id')
          .executeTakeFirstOrThrow())
      })
      return [
        { entityType: 'note', entityId: note },
        { entityType: 'file', entityId: fileId },
        { entityType: 'deal_product', entityId: lineId },
      ]
    }

    /** Заметка, файл и строка товаров на месте: не в корзине, строка не удалена. */
    async function untouched(refs: readonly { entityType: string; entityId: string }[]) {
      const [note, file, line] = refs.map((r) => r.entityId)
      expect(await deletedAt('note', note ?? '')).toBeNull()
      expect(await deletedAt('file', file ?? '')).toBeNull()
      const row = await h.owner
        .selectFrom('deal_product')
        .select('id')
        .where('id', '=', line ?? '')
        .executeTakeFirst()
      expect(row).toEqual({ id: line })
    }

    it('строк товаров больше предела параметров запроса (65535) — запрос проходит, строка найдена', async () => {
      const [dealId] = await seedDeals(1)
      const refs = await keyAttachments(await newKey(), dealId ?? '')
      const line = refs.find((ref) => ref.entityType === 'deal_product')?.entityId ?? ''
      const ids = [line, ...Array.from({ length: 66_000 }, () => randomUUID())]
      const found = await withProject(h.appDb, projectA, async (trx) =>
        DEAL_PRODUCT_UNDO_BASE.states?.(trx, ids, { lock: false }),
      )
      expect([...(found ?? [])]).toEqual([[line, { kind: 'live' }]])
    }, 60_000)

    it('вне права и охвата того, кто откатывает, — пропуск NO_PERMISSION; администратору — в корзину и удалить', async () => {
      const key = await newKey()
      const [dealId] = await seedDeals(1)
      const refs = await keyAttachments(key, dealId ?? '')
      // Менеджер: сделки без «удалять», охват — свои; сделка — администратора.
      const manager = await h.signIn('user')
      await h.addMember(projectA, manager.id, 'manager')
      const ops = await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('api_key_id', '=', key.id)
        .execute()
      const plansOf = (userId: string) =>
        withProject(h.appDb, projectA, async (trx) => {
          const access = await loadMemberAccess(trx, userId)
          if (!access) throw new Error('не участник проекта')
          const ctx = await undoContext(trx, randomUUID(), userId, access)
          return planRecords(
            trx,
            UNDO_REGISTRY,
            ctx,
            ops.map((o) => o.id),
            refs,
            { lock: false },
          )
        })

      const denied = await plansOf(manager.id)
      const allowed = await plansOf(admin.id)

      expect(
        denied.map((p) => [p.ref.entityType, p.action.kind, p.items.map((i) => i.reason)]),
      ).toEqual([
        ['note', 'none', ['NO_PERMISSION']],
        ['file', 'none', ['NO_PERMISSION']],
        ['deal_product', 'none', ['NO_PERMISSION']],
      ])
      expect(allowed.map((p) => [p.ref.entityType, p.action.kind])).toEqual([
        ['note', 'trash'],
        ['file', 'trash'],
        ['deal_product', 'trash'],
      ])
    })

    it('после запуска у откатывающего отняли роль администратора — заметка, файл и строка товаров ключа не тронуты, в отчёте NO_PERMISSION', async () => {
      const key = await newKey()
      const [dealId] = await seedDeals(1)
      const from = new Date(Date.now() - 1000)
      const refs = await keyAttachments(key, dealId ?? '')
      const to = after()
      const second = await h.signIn('user')
      await h.addMember(projectA, second.id, 'admin')
      const started = await json<UndoStarted>(
        await second.call(app, 'POST', `/v1/api-keys/${key.id}/undo`, {
          project: projectA,
          body: period(from, to),
        }),
        202,
      )
      await h.owner
        .updateTable('project_member')
        .set({
          role_id: h.owner
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', projectA)
            .where('template_key', '=', 'manager'),
        })
        .where('project_id', '=', projectA)
        .where('user_id', '=', second.id)
        .execute()

      await run(started.bulkJobId)

      await untouched(refs)
      const report = await json<UndoProgress>(
        await second.call(app, 'GET', `/v1/history/undos/${started.undoId}?limit=200`, {
          project: projectA,
        }),
      )
      for (const ref of refs) {
        expect(itemsOf(report.items, ref.entityId)).toEqual([
          expect.objectContaining({ field: null, outcome: 'skipped', reason: 'NO_PERMISSION' }),
        ])
      }
      const errors = await h.owner
        .selectFrom('bulk_job_error')
        .select('code')
        .where('bulk_job_id', '=', started.bulkJobId)
        .execute()
      expect(errors).toEqual([])
    })
  })

  describe('объём', () => {
    it('операций ключа за период больше предела — 409 UNDO_TOO_LARGE с пределом, ничего не создано и не помечено; ровно предел — откатывается', async () => {
      const limited = (maxOperations: number) =>
        createApp({
          auth: h.auth,
          db: h.appDb,
          bulk: { actions, enqueue },
          keyUndoMaxOperations: maxOperations,
        })
      const two = limited(2)
      const key = await newKey()
      const [dealId] = await seedDeals(1)
      const from = new Date(Date.now() - 1000)
      await changeStage(key, dealId ?? '', stage(pipelineA, 1))
      await changeStage(key, dealId ?? '', stage(pipelineA, 2))
      await changeStage(key, dealId ?? '', stage(pipelineA, 1))
      const to = after()
      const jobsBefore = await h.owner
        .selectFrom('bulk_job')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('project_id', '=', projectA)
        .executeTakeFirstOrThrow()

      for (const path of [`/v1/api-keys/${key.id}/undo/preview`, `/v1/api-keys/${key.id}/undo`]) {
        const body = await json<{ code: string; details: unknown }>(
          await admin.call(two, 'POST', path, { project: projectA, body: period(from, to) }),
          409,
        )
        expect(body).toMatchObject({
          code: 'UNDO_TOO_LARGE' satisfies UndoErrorCode,
          details: { limit: 2, operations: 3 },
        })
      }
      const ops = await h.owner
        .selectFrom('history_operation')
        .select('undone_by')
        .where('api_key_id', '=', key.id)
        .execute()
      expect(ops).toEqual([{ undone_by: null }, { undone_by: null }, { undone_by: null }])
      const undos = await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('kind', '=', 'undo')
        .where('undo_api_key_id', '=', key.id)
        .execute()
      expect(undos).toEqual([])
      const jobsAfter = await h.owner
        .selectFrom('bulk_job')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('project_id', '=', projectA)
        .executeTakeFirstOrThrow()
      expect(jobsAfter.n).toBe(jobsBefore.n)

      const started = await json<UndoStarted>(
        await admin.call(limited(3), 'POST', `/v1/api-keys/${key.id}/undo`, {
          project: projectA,
          body: period(from, to),
        }),
        202,
      )
      await run(started.bulkJobId)
      expect((await dealRow(dealId ?? '')).stage_id).toBe(stage(pipelineA, 0))
    })

    it('предпросмотр и запуск ставят предел команды базы на свою транзакцию', async () => {
      const key = await newKey()
      const [dealId] = await seedDeals(1)
      const from = new Date(Date.now() - 1000)
      await changeStage(key, dealId ?? '', stage(pipelineA, 1))
      const request = {
        actorId: admin.id,
        target: { apiKeyId: key.id, from, to: after() },
      }
      const timeout = (trx: Transaction<Database>) =>
        sql<{ t: string }>`select current_setting('statement_timeout') as t`.execute(trx)

      const afterPreview = await withProject(h.appDb, projectA, async (trx) => {
        const result = await previewKeyUndo(trx, UNDO_REGISTRY, request)
        expect(result.ok).toBe(true)
        return (await timeout(trx)).rows[0]?.t
      })
      const afterStart = await withProject(h.appDb, projectA, async (trx) => {
        const result = await startKeyUndo(trx, UNDO_REGISTRY, request, enqueue)
        expect(result.ok).toBe(true)
        return (await timeout(trx)).rows[0]?.t
      })

      expect(afterPreview).toBe(KEY_UNDO_STATEMENT_TIMEOUT)
      expect(afterStart).toBe(KEY_UNDO_STATEMENT_TIMEOUT)
    })
  })

  describe('перенесённая история Pipedrive (crm-pipedrive-sync/19)', () => {
    it('откат ключа за период не трогает строки source = pipedrive, не считает их правками после и называет их в отчёте', async () => {
      const key = await newKey()
      const [deal] = await seedDeals(1)
      const dealId = deal ?? ''
      await h.owner
        .insertInto('external_link')
        .values({
          project_id: projectA,
          entity_type: 'deal',
          entity_id: dealId,
          source: 'pipedrive',
          external_id: `pd-undo-${++counter}`,
        })
        .execute()
      const from = new Date(Date.now() - 1000)
      await changeStage(key, dealId, stage(pipelineA, 1))
      // Время начала операции ключа — с микросекундами (Date их теряет).
      const op = await sql<{ at: string }>`
        select to_json(started_at) #>> '{}' as at from history_operation
        where api_key_id = ${key.id}
      `.execute(h.owner)
      const startedAt = op.rows[0]?.at ?? ''
      // Строки истории Pipedrive: старая смена суммы и смена этапа во время операции ключа,
      // записанная позже неё (как запишет ночная задача).
      const planted = [
        {
          occurred_at: '2024-03-01T10:00:00.000Z',
          actor_id: admin.id,
          field: 'amount',
          before: null,
          after: 1000,
        },
        {
          occurred_at: startedAt,
          actor_id: admin.id,
          field: 'stageId',
          before: stage(pipelineA, 0),
          after: stage(pipelineA, 2),
        },
      ]
      // Историю пишет только проект зеркала; откат — уже после перехода (проект вне зеркала).
      const mirror = (on: boolean) =>
        h.owner
          .updateTable('project')
          .set({ pipedrive_mirror: on })
          .where('id', '=', projectA)
          .execute()
      await mirror(true)
      await withSyncProject(h.appDb, projectA, (trx) =>
        sql`select pipedrive_replace_deal_history(${dealId}::uuid, ${JSON.stringify(planted)}::jsonb)`.execute(
          trx,
        ),
      ).finally(() => mirror(false))
      const imported = () =>
        h.owner
          .selectFrom('change_log')
          .select(['id', 'field', 'before', 'after', 'occurred_at', 'actor_id', 'operation_id'])
          .where('entity_type', '=', 'deal')
          .where('entity_id', '=', dealId)
          .where('source', '=', 'pipedrive')
          .orderBy('id')
          .execute()
      const beforeUndo = await imported()
      expect(beforeUndo).toHaveLength(2)
      const to = after()

      const report = await undoKey(key.id, from, to)

      expect(report.status).toBe('done')
      expect((await dealRow(dealId)).stage_id).toBe(stage(pipelineA, 0))
      const items = itemsOf(report.items, dealId)
      expect(items).toHaveLength(2)
      expect(items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'stageId', outcome: 'reverted', reason: null }),
          expect.objectContaining({
            field: null,
            outcome: 'skipped',
            reason: 'NOT_UNDOABLE',
            detail: PIPEDRIVE_HISTORY_DETAIL,
          }),
        ]),
      )
      expect(await imported()).toEqual(beforeUndo)
    })
  })
})
