import { randomUUID } from 'node:crypto'
import { type Database, withProject } from '@alpi/db'
import {
  fullPermissions,
  ROLE_TEMPLATES,
  type RolePermissions,
  type UndoCounts,
  type UndoReportItem,
} from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import type { BulkJobSummary } from '../../bulk/routes.ts'
import { type BulkJobMessage, failBulkJob, runBulkJob } from '../../bulk/runner.ts'
import { type ChangeAuthor, recordChanges } from '../../change-log/record.ts'
import { DEAL_BULK_REGISTRY } from '../../deals/bulk.ts'
import type { DealView } from '../../deals/store.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../../testing/api-key.ts'
import { closeOperation, describeOperation, type UndoTarget } from '../operation.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from './action.ts'
import { previewUndo, startUndo, type UndoResult, type UndoStarted } from './engine.ts'
import {
  CONTACT_UNDO_BASE,
  DEAL_UNDO_BASE,
  ORGANIZATION_UNDO_BASE,
  RECORD_UNDO_PARTS,
} from './records.ts'
import {
  buildUndoRegistry,
  type UndoFieldValue,
  type UndoHandlerPart,
  type UndoRegistry,
} from './registry.ts'
import { undoCounts, undoItems, withoutClosedDeals } from './report.ts'

// Движок отката (тикет crm-history/03) на настоящем PostgreSQL: движок и исполнитель массовых
// операций ходят ролью приложения (член alpi_app, без BYPASSRLS), проверки — служебным
// подключением. Названия и имена — выдуманные.
//
// Тестовый обработчик — основа сделки из records.ts (корзина, восстановление, права) плюс
// тестовая часть с полями `title` и `expectedCloseDate` (поля массовых действий — тикет 04).

/** Поля тестовой части: имя в API → столбец сделки. */
const TEST_FIELDS = { title: 'title', expectedCloseDate: 'expected_close_date' } as const
type TestField = keyof typeof TEST_FIELDS

/** Тестовая часть обработчика сделки: два поля, история — от имени откатывающего. */
const TEST_DEAL_FIELDS: UndoHandlerPart = {
  entityType: 'deal',
  fields: new Set(Object.keys(TEST_FIELDS)),
  async revert(trx, id, values, ctx) {
    const own = values.filter(
      (v): v is UndoFieldValue & { field: TestField } => v.field in TEST_FIELDS,
    )
    const before = await trx
      .selectFrom('deal')
      .select(['title', 'expected_close_date'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    await trx
      .updateTable('deal')
      .set(Object.fromEntries(own.map((v) => [TEST_FIELDS[v.field], v.value])))
      .where('id', '=', id)
      .execute()
    await recordChanges(
      { db: trx, projectId: ctx.projectId, actorId: ctx.actorId },
      { type: 'deal', id },
      own.map((v) => ({
        field: v.field,
        before: before[TEST_FIELDS[v.field]] ?? null,
        after: v.value,
      })),
    )
  },
}

/** Реестр тестов: основы записей с корзиной из records.ts и тестовая часть сделки. */
const REGISTRY: UndoRegistry = buildUndoRegistry([...RECORD_UNDO_PARTS, TEST_DEAL_FIELDS])

interface Pipeline {
  id: string
  stages: string[]
}

/** Изменение поля сделки внутри тестовой операции; `before` — что записать в историю «было». */
interface DealChange {
  dealId: string
  field: TestField
  before: string | null
  after: string | null
}

/** Автор изменений вне API: пользователь, ключ или источник регистраций. */
interface Author {
  actorId?: string
  apiKeyId?: string
  intakeSourceId?: string
}

describe('движок отката операций', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let head: SignedInUser
  let projectA: string
  let projectB: string
  let pipelineA: Pipeline
  let fullRoleA: string
  let keyA: KeyClient
  let otherKeyA: KeyClient
  let intakeSourceA: string
  let actions: BulkActionRegistry
  /** Приложение с исполнителем массовых операций: действия сделок и откат. */
  let app: ReturnType<typeof createApp>
  let counter = 0
  const queued: BulkJobMessage[] = []
  const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
    queued.push(message)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_history_undo')
    actions = new Map([...DEAL_BULK_REGISTRY, [HISTORY_UNDO_ACTION, undoBulkAction(REGISTRY)]])
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Відкат А')).id
    projectB = (await h.createProject(admin, 'Відкат Б')).id
    pipelineA = await createPipeline(projectA)
    await createPipeline(projectB)
    fullRoleA = await createRole(h, projectA, fullPermissions())
    keyA = await createApiKey(h, admin, projectA, fullRoleA)
    otherKeyA = await createApiKey(h, admin, projectA, fullRoleA)
    head = await h.signIn('user')
    await h.addMember(projectA, head.id, 'head')
    const source = await h.owner
      .insertInto('intake_source')
      .values({
        project_id: projectA,
        name: `Вебінар ${++counter}`,
        pipeline_id: pipelineA.id,
        key_hash: 'b'.repeat(64),
        key_prefix: 'alpi_src_und',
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

  async function noContent(res: Response): Promise<void> {
    expect(res.status, await res.text()).toBe(204)
  }

  async function createPipeline(projectId: string): Promise<Pipeline> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `u${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of ['Новий лід', 'Дзвінок'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  /** `count` сделок служебным подключением (у каждой свой контакт): операций не оставляют. */
  async function seedDeals(count: number, ownerId: string = admin.id) {
    const contacts = await h.owner
      .insertInto('contact')
      .values(
        Array.from({ length: count }, () => ({
          project_id: projectA,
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
          project_id: projectA,
          title: `Угода ${++counter}`,
          pipeline_id: pipelineA.id,
          stage_id: pipelineA.stages[0] ?? '',
          owner_id: ownerId,
          primary_contact_id: contact.id,
        })),
      )
      .returning(['id', 'title'])
      .execute()
    return rows
  }

  /**
   * Изменения полей сделок одной транзакцией проекта A от имени `author`. С `operation` —
   * внутри операции (описание до первой записи, закрытие после); без — ручная правка или приём
   * регистраций. Возвращает id операции.
   */
  async function changeDeals(
    author: Author,
    changes: readonly DealChange[],
    operation?: 'api_key_request' | { bulkJobId: string },
  ): Promise<string | null> {
    const id = operation ? randomUUID() : null
    await withProject(h.appDb, projectA, async (trx) => {
      if (id && operation === 'api_key_request') {
        await describeOperation(trx, {
          kind: 'api_key_request',
          id,
          apiKeyId: author.apiKeyId ?? '',
        })
      } else if (id && typeof operation === 'object') {
        await describeOperation(trx, {
          kind: 'bulk',
          id,
          bulkJobId: operation.bulkJobId,
          actorId: author.actorId ?? '',
        })
      }
      for (const change of changes) {
        await trx
          .updateTable('deal')
          .set({ [TEST_FIELDS[change.field]]: change.after })
          .where('id', '=', change.dealId)
          .execute()
        await recordChanges(
          {
            db: trx,
            projectId: projectA,
            actorId: author.actorId ?? null,
            actorApiKeyId: author.apiKeyId ?? null,
            actorIntakeSourceId: author.intakeSourceId ?? null,
          },
          { type: 'deal', id: change.dealId },
          [{ field: change.field, before: change.before, after: change.after }],
        )
      }
      if (id) await closeOperation(trx, { id })
    })
    return id
  }

  /**
   * Запрос ключа `apiKeyId` как операция (описание до первой записи, закрытие после) — для
   * действий, которых у ключа нет в API (корзина сделок): тикеты 04, 05 откатывают и их.
   */
  async function keyRequest(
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

  /** Положить сделку в корзину (`trashed`) или вернуть из неё со строкой истории `deletedAt`. */
  async function setTrash(
    trx: Transaction<Database>,
    author: ChangeAuthor,
    id: string,
    trashed: boolean,
  ): Promise<void> {
    const before = await trx
      .selectFrom('deal')
      .select('deleted_at')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const after = await trx
      .updateTable('deal')
      .set({ deleted_at: trashed ? sql`now()` : null })
      .where('id', '=', id)
      .returning('deleted_at')
      .executeTakeFirstOrThrow()
    const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null)
    await recordChanges(author, { type: 'deal', id }, [
      { field: 'deletedAt', before: iso(before.deleted_at), after: iso(after.deleted_at) },
    ])
  }

  /** Строка bulk_job закончившейся массовой операции инициатора `initiatorId`. */
  async function bulkJob(initiatorId: string): Promise<string> {
    const row = await h.owner
      .insertInto('bulk_job')
      .values({
        project_id: projectA,
        initiator_id: initiatorId,
        action: 'deals.archive',
        selection: JSON.stringify({ ids: [] }),
        status: 'done',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Пользователь проекта A со своей ролью `permissions` (её можно менять служебным подключением). */
  async function memberWithRole(permissions: RolePermissions) {
    const user = await h.signIn('user')
    const roleId = await createRole(h, projectA, permissions)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: projectA, user_id: user.id, role_id: roleId })
      .execute()
    return { user, roleId }
  }

  const headPermissions = (): RolePermissions => {
    const template = ROLE_TEMPLATES.find((t) => t.key === 'head')
    if (!template) throw new Error('нет шаблона роли «керівник»')
    return structuredClone(template.permissions)
  }

  function start(projectId: string, actorId: string, target: UndoTarget) {
    return withProject(h.appDb, projectId, (trx) =>
      startUndo(trx, REGISTRY, { actorId, target }, enqueue),
    )
  }

  function preview(projectId: string, actorId: string, target: UndoTarget) {
    return withProject(h.appDb, projectId, (trx) => previewUndo(trx, REGISTRY, { actorId, target }))
  }

  function started(result: UndoResult<UndoStarted>): UndoStarted {
    if (!result.ok) throw new Error(`откат не запущен: ${result.status} ${result.code}`)
    return result.value
  }

  /** Запуск и выполнение отката до конца (порции по 2); отчёт и числа. */
  async function undo(actorId: string, target: UndoTarget, projectId = projectA) {
    const run = started(await start(projectId, actorId, target))
    const message = queued.find((m) => m.bulkJobId === run.bulkJobId)
    expect(message).toEqual({ projectId, bulkJobId: run.bulkJobId })
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 2 })
    const job = await h.owner
      .selectFrom('bulk_job')
      .select(['status', 'action'])
      .where('id', '=', run.bulkJobId)
      .executeTakeFirstOrThrow()
    expect(job).toEqual({ status: 'done', action: HISTORY_UNDO_ACTION })
    const [items, counts] = await withProject(h.appDb, projectId, async (trx) => [
      await undoItems(trx, run.undoId),
      await undoCounts(trx, run.undoId),
    ])
    return { ...run, items: items as UndoReportItem[], counts: counts as UndoCounts }
  }

  /**
   * Точка встречи двух параллельных транзакций: `done()` — шаг сделан (`started` выполняется),
   * `release()` — можно продолжать (`wait` выполняется).
   */
  function pause() {
    let done = () => {}
    let release = () => {}
    const started = new Promise<void>((resolve) => {
      done = resolve
    })
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    return { started, wait, done: () => done(), release: () => release() }
  }

  /** Ждать (до 2 с), пока какой-то запрос базы не встанет в ожидание блокировки. */
  async function waitForLock(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and datname = current_database()
      `.execute(h.owner)
      if ((rows[0]?.n ?? 0) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  const itemsOf = (items: UndoReportItem[], entityId: string) =>
    items.filter((i) => i.entityId === entityId)

  async function deal(id: string) {
    return h.owner
      .selectFrom('deal')
      .select(['title', 'expected_close_date', 'deleted_at', 'merged_into_id'])
      .where('id', '=', id)
      .executeTakeFirst()
  }

  describe('изоляция проектов', () => {
    it('отчёт отката проекта A не виден в контексте B; откат операции A из контекста B — 404', async () => {
      const [d] = await seedDeals(1)
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        [{ dealId: d?.id ?? '', field: 'title', before: d?.title ?? '', after: 'Ключ змінив' }],
        'api_key_request',
      )
      const target = { operationId: op ?? '' }

      expect(await start(projectB, admin.id, target)).toEqual({
        ok: false,
        status: 404,
        code: 'OPERATION_NOT_FOUND',
      })
      expect(await preview(projectB, admin.id, target)).toEqual({
        ok: false,
        status: 404,
        code: 'OPERATION_NOT_FOUND',
      })

      const run = await undo(admin.id, target)
      expect(run.items.length).toBeGreaterThan(0)
      const seen = await withProject(h.appDb, projectB, (trx) =>
        trx.selectFrom('history_undo_item').select(['project_id', 'undo_id']).execute(),
      )
      expect(seen.filter((row) => row.undo_id === run.undoId)).toEqual([])
      expect(seen.every((row) => row.project_id === projectB)).toBe(true)
      const inA = await withProject(h.appDb, projectA, (trx) =>
        trx
          .selectFrom('history_undo_item')
          .select('project_id')
          .where('undo_id', '=', run.undoId)
          .execute(),
      )
      expect(inA.length).toBe(run.items.length)
    })
  })

  describe('конфликты полей', () => {
    it('поле, изменённое после операции человеком, другим ключом или источником, не тронуто и в отчёте с автором; остальные поля вернулись', async () => {
      const [byHuman, byOtherKey, bySource, untouched] = await seedDeals(4)
      const all = [byHuman, byOtherKey, bySource, untouched].map((d) => d ?? { id: '', title: '' })
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        all.flatMap((d) => [
          { dealId: d.id, field: 'title' as const, before: d.title, after: `Ключ: ${d.title}` },
          { dealId: d.id, field: 'expectedCloseDate' as const, before: null, after: '2026-12-31' },
        ]),
        'api_key_request',
      )
      const [human, otherKey, source] = all

      // После операции: человек по сессии, другой ключ, источник регистраций — только `title`.
      await json<DealView>(
        await head.api('PATCH', `/v1/deals/${human?.id}`, {
          project: projectA,
          body: { title: 'Людина виправила' },
        }),
      )
      await json<DealView>(
        await otherKeyA.api('PATCH', `/v1/deals/${otherKey?.id}`, {
          body: { title: 'Інший ключ змінив' },
        }),
      )
      await changeDeals({ intakeSourceId: intakeSourceA }, [
        { dealId: source?.id ?? '', field: 'title', before: 'x', after: 'Джерело змінило' },
      ])

      const run = await undo(admin.id, { operationId: op ?? '' })

      const expected = [
        { deal: human, title: 'Людина виправила', author: { actorId: head.id } },
        { deal: otherKey, title: 'Інший ключ змінив', author: { apiKeyId: otherKeyA.id } },
        { deal: source, title: 'Джерело змінило', author: { intakeSourceId: intakeSourceA } },
      ]
      for (const { deal: d, title, author } of expected) {
        expect(await deal(d?.id ?? '')).toMatchObject({ title, expected_close_date: null })
        const items = itemsOf(run.items, d?.id ?? '')
        expect(items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              field: 'title',
              outcome: 'skipped',
              reason: 'CHANGED_AFTER',
              laterEdit: expect.objectContaining({
                actorId: author.actorId ?? null,
                apiKeyId: author.apiKeyId ?? null,
                intakeSourceId: author.intakeSourceId ?? null,
                at: expect.any(String),
              }),
            }),
            expect.objectContaining({
              field: 'expectedCloseDate',
              outcome: 'reverted',
              reason: null,
            }),
          ]),
        )
      }
      expect(await deal(untouched?.id ?? '')).toMatchObject({
        title: untouched?.title,
        expected_close_date: null,
      })
      expect(itemsOf(run.items, untouched?.id ?? '').map((i) => [i.field, i.outcome])).toEqual(
        expect.arrayContaining([
          ['title', 'reverted'],
          ['expectedCloseDate', 'reverted'],
        ]),
      )
      expect(run.counts.fields).toEqual({ reverted: 5, skipped: 3 })
      expect(run.counts.skipped.CHANGED_AFTER).toBe(3)
    })
  })

  describe('поля значений и параллельные правки', () => {
    it('операция меняла title и custom.<код>: title вернулся, custom.<код> — NOT_UNDOABLE в отчёте; предпросмотр совпал с итогом', async () => {
      const [target] = (await seedDeals(1)).map((d) => d ?? { id: '', title: '' })
      const op = randomUUID()
      await withProject(h.appDb, projectA, async (trx) => {
        await describeOperation(trx, { kind: 'api_key_request', id: op, apiKeyId: keyA.id })
        await trx
          .updateTable('deal')
          .set({ title: 'Ключ' })
          .where('id', '=', target?.id ?? '')
          .execute()
        await recordChanges(
          { db: trx, projectId: projectA, actorId: null, actorApiKeyId: keyA.id },
          { type: 'deal', id: target?.id ?? '' },
          [
            { field: 'title', before: target?.title, after: 'Ключ' },
            { field: 'custom.budget_code', before: null, after: 'B-17' },
          ],
        )
        await closeOperation(trx, { id: op })
      })
      const counts = await preview(projectA, admin.id, { operationId: op })
      if (!counts.ok) throw new Error(`предпросмотр: ${counts.code}`)

      const run = await undo(admin.id, { operationId: op })

      expect((await deal(target?.id ?? ''))?.title).toBe(target?.title)
      const items = itemsOf(run.items, target?.id ?? '')
      expect(items).toHaveLength(2)
      expect(items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'custom.budget_code', reason: 'NOT_UNDOABLE' }),
          expect.objectContaining({ field: 'title', outcome: 'reverted', reason: null }),
        ]),
      )
      expect(run.counts.fields).toEqual({ reverted: 1, skipped: 1 })
      expect(run.counts).toEqual(counts.value)
    })

    it('ручная правка из транзакции, начатой раньше операции и записанной после неё (пока откат ждёт блокировку) — CHANGED_AFTER, поле не тронуто', async () => {
      const [target] = (await seedDeals(1)).map((d) => d ?? { id: '', title: '' })
      const id = target?.id ?? ''
      const steps = pause()
      const written = pause()
      const commit = pause()
      // Транзакция человека начата до операции: её occurred_at (now()) раньше строк операции.
      const manual = withProject(h.appDb, projectA, async (trx) => {
        await sql`select now()`.execute(trx)
        steps.done()
        await steps.wait
        await trx.updateTable('deal').set({ title: 'Людина' }).where('id', '=', id).execute()
        await recordChanges(
          { db: trx, projectId: projectA, actorId: head.id },
          { type: 'deal', id },
          [{ field: 'title', before: 'Ключ', after: 'Людина' }],
        )
        written.done()
        await commit.wait
      })
      await steps.started
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        [{ dealId: id, field: 'title', before: target?.title ?? null, after: 'Ключ' }],
        'api_key_request',
      )
      steps.release()
      await written.started
      // Откат ждёт блокировку строки сделки, которую держит правка человека.
      const running = undo(admin.id, { operationId: op ?? '' })
      await waitForLock()
      commit.release()
      await manual
      const run = await running

      expect((await deal(id))?.title).toBe('Людина')
      expect(itemsOf(run.items, id)).toEqual([
        expect.objectContaining({
          field: 'title',
          outcome: 'skipped',
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining({ actorId: head.id }),
        }),
      ])
      // Время правки в отчёте — время её записи, а не начала её транзакции: не раньше операции.
      const operation = await h.owner
        .selectFrom('history_operation')
        .select('started_at')
        .where('id', '=', op ?? '')
        .executeTakeFirstOrThrow()
      const at = itemsOf(run.items, id)[0]?.laterEdit?.at ?? ''
      expect(new Date(at).getTime()).toBeGreaterThan(new Date(operation.started_at).getTime())
    })

    it('правка человека созданной ключом сделки из транзакции, начатой раньше создания, — CHANGED_AFTER_CREATE, сделка не в корзине', async () => {
      const creator = await createApiKey(h, admin, projectA, fullRoleA)
      const from = new Date(Date.now() - 60_000)
      const steps = pause()
      let createdId = ''
      const manual = withProject(h.appDb, projectA, async (trx) => {
        await sql`select now()`.execute(trx)
        steps.done()
        await steps.wait
        await trx.updateTable('deal').set({ title: 'Людина' }).where('id', '=', createdId).execute()
        await recordChanges(
          { db: trx, projectId: projectA, actorId: head.id },
          { type: 'deal', id: createdId },
          [{ field: 'title', before: 'Від ключа', after: 'Людина' }],
        )
      })
      await steps.started
      const created = await json<DealView>(
        await creator.api('POST', '/v1/deals', {
          body: {
            title: 'Від ключа',
            pipelineId: pipelineA.id,
            contact: { firstName: `Клієнт ${++counter}` },
          },
        }),
        201,
      )
      createdId = created.id
      steps.release()
      await manual
      const to = new Date(Date.now() + 60_000)

      const run = await undo(admin.id, { apiKeyId: creator.id, from, to })

      expect((await deal(created.id))?.deleted_at).toBeNull()
      expect(itemsOf(run.items, created.id)).toEqual([
        expect.objectContaining({
          field: null,
          reason: 'CHANGED_AFTER_CREATE',
          laterEdit: expect.objectContaining({ actorId: head.id }),
        }),
      ])
    })
  })

  describe('итог операций уже равен цели', () => {
    it('ключ в периоде поменял title, положил сделку в корзину и вернул: title вернулся, deletedAt — вернувшееся без восстановления; предпросмотр совпал с итогом', async () => {
      const key = await createApiKey(h, admin, projectA, fullRoleA)
      const [target] = (await seedDeals(1)).map((d) => d ?? { id: '', title: '' })
      const id = target?.id ?? ''
      const from = new Date(Date.now() - 60_000)
      await keyRequest(key.id, async (trx, author) => {
        await trx.updateTable('deal').set({ title: 'Ключ' }).where('id', '=', id).execute()
        await recordChanges(author, { type: 'deal', id }, [
          { field: 'title', before: target?.title, after: 'Ключ' },
        ])
        await setTrash(trx, author, id, true)
      })
      await keyRequest(key.id, (trx, author) => setTrash(trx, author, id, false))
      const to = new Date(Date.now() + 60_000)
      const target2 = { apiKeyId: key.id, from, to }
      const counts = await preview(projectA, admin.id, target2)
      if (!counts.ok) throw new Error(`предпросмотр: ${counts.code}`)

      const run = await undo(admin.id, target2)

      expect(await deal(id)).toMatchObject({ title: target?.title, deleted_at: null })
      expect(
        itemsOf(run.items, id)
          .map((i) => [i.field, i.outcome, i.reason])
          .sort(),
      ).toEqual([
        ['deletedAt', 'reverted', null],
        ['title', 'reverted', null],
      ])
      expect(run.counts).toEqual(counts.value)
      // Восстанавливать было нечего: строк истории deletedAt от отката нет.
      const rows = await h.owner
        .selectFrom('change_log')
        .select('field')
        .where('operation_id', '=', run.undoId)
        .execute()
      expect(rows.map((r) => r.field)).toEqual(['title'])
    })

    it('ключ вернул сделку из корзины и снова удалил: сделка остаётся в корзине, deletedAt — вернувшееся, не «немає прав»; предпросмотр совпал с итогом', async () => {
      const key = await createApiKey(h, admin, projectA, fullRoleA)
      const [target] = (await seedDeals(1)).map((d) => d ?? { id: '', title: '' })
      const id = target?.id ?? ''
      await noContent(await admin.api('DELETE', `/v1/deals/${id}`, { project: projectA }))
      const from = new Date()
      await keyRequest(key.id, (trx, author) => setTrash(trx, author, id, false))
      await keyRequest(key.id, (trx, author) => setTrash(trx, author, id, true))
      const to = new Date(Date.now() + 60_000)
      const target2 = { apiKeyId: key.id, from, to }
      const counts = await preview(projectA, admin.id, target2)
      if (!counts.ok) throw new Error(`предпросмотр: ${counts.code}`)

      const run = await undo(admin.id, target2)

      expect((await deal(id))?.deleted_at).not.toBeNull()
      expect(itemsOf(run.items, id)).toEqual([
        expect.objectContaining({ field: 'deletedAt', outcome: 'reverted', reason: null }),
      ])
      expect(run.counts).toEqual(counts.value)
    })

    // Тикет crm-history/16, пункт 10: конфликт — только другое состояние, а не другое время.
    it('ключ удалял сделку дважды, человек между этим её вернул: откат возвращает; была в корзине и человек её вернул — остаётся в корзине, CHANGED_AFTER на сделку целиком', async () => {
      const key = await createApiKey(h, admin, projectA, fullRoleA)
      const [live, binned, again] = (await seedDeals(3)).map((d) => d.id) as [
        string,
        string,
        string,
      ]
      const byAdmin = (method: 'DELETE' | 'POST', id: string) =>
        admin.api(method, `/v1/deals/${id}${method === 'POST' ? '/restore' : ''}`, {
          project: projectA,
        })
      for (const id of [binned, again]) await noContent(await byAdmin('DELETE', id))
      const from = new Date()
      const byKey = (id: string, trashed: boolean) =>
        keyRequest(key.id, (trx, author) => setTrash(trx, author, id, trashed))
      const restore = async (id: string) => expect((await byAdmin('POST', id)).ok).toBe(true)

      await byKey(live, true)
      await restore(live)
      await byKey(live, true)
      await byKey(binned, false)
      await noContent(await byAdmin('DELETE', binned))
      await restore(binned)
      await byKey(binned, true)
      // Человек снова удалил то, что ключ достал из корзины: время удаления другое, итог тот же.
      await byKey(again, false)
      await noContent(await byAdmin('DELETE', again))
      await byKey(again, false)

      const target = { apiKeyId: key.id, from, to: new Date(Date.now() + 60_000) }
      const counts = await preview(projectA, admin.id, target)
      if (!counts.ok) throw new Error(`предпросмотр: ${counts.code}`)
      const run = await undo(admin.id, target)

      expect((await deal(live))?.deleted_at).toBeNull()
      expect((await deal(binned))?.deleted_at).not.toBeNull()
      expect((await deal(again))?.deleted_at).not.toBeNull()
      for (const id of [live, again]) {
        expect(itemsOf(run.items, id)).toEqual([
          expect.objectContaining({ field: 'deletedAt', outcome: 'reverted' }),
        ])
      }
      expect(itemsOf(run.items, binned)).toEqual([
        expect.objectContaining({
          field: null,
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining({ actorId: admin.id }),
        }),
      ])
      expect(run.counts).toEqual(counts.value)
    })

    it('поле, которое операции поменяли и вернули к прежнему значению, — вернувшееся без вызова обработчика (строки истории отката нет)', async () => {
      const [target] = (await seedDeals(1)).map((d) => d ?? { id: '', title: '' })
      const id = target?.id ?? ''
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        [
          { dealId: id, field: 'title', before: target?.title ?? null, after: 'Ключ' },
          { dealId: id, field: 'title', before: 'Ключ', after: target?.title ?? null },
          { dealId: id, field: 'expectedCloseDate', before: null, after: '2026-12-31' },
        ],
        'api_key_request',
      )

      const run = await undo(admin.id, { operationId: op ?? '' })

      expect(await deal(id)).toMatchObject({ title: target?.title, expected_close_date: null })
      expect(
        itemsOf(run.items, id)
          .map((i) => [i.field, i.outcome])
          .sort(),
      ).toEqual([
        ['expectedCloseDate', 'reverted'],
        ['title', 'reverted'],
      ])
      const rows = await h.owner
        .selectFrom('change_log')
        .select('field')
        .where('operation_id', '=', run.undoId)
        .execute()
      expect(rows.map((r) => r.field)).toEqual(['expectedCloseDate'])
    })
  })

  describe('откат ключа за период', () => {
    it('поле, которое ключ менял дважды, возвращается к значению до первого изменения; правка тем же ключом после периода — конфликт', async () => {
      const key = await createApiKey(h, admin, projectA, fullRoleA)
      const [twice, after] = (await seedDeals(2)).map((d) => d ?? { id: '', title: '' })
      const from = new Date(Date.now() - 60_000)
      for (const title of ['Перша зміна', 'Друга зміна']) {
        await json<DealView>(await key.api('PATCH', `/v1/deals/${twice?.id}`, { body: { title } }))
        await json<DealView>(await key.api('PATCH', `/v1/deals/${after?.id}`, { body: { title } }))
      }
      const to = new Date()
      await new Promise((resolve) => setTimeout(resolve, 20))
      await json<DealView>(
        await key.api('PATCH', `/v1/deals/${after?.id}`, { body: { title: 'Після періоду' } }),
      )

      const run = await undo(admin.id, { apiKeyId: key.id, from, to })

      expect((await deal(twice?.id ?? ''))?.title).toBe(twice?.title)
      expect((await deal(after?.id ?? ''))?.title).toBe('Після періоду')
      expect(itemsOf(run.items, after?.id ?? '')).toEqual([
        expect.objectContaining({
          field: 'title',
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining({ apiKeyId: key.id }),
        }),
      ])
    })
    it('операций ключа за период больше предела параметров запроса (65535): откат проходит и помечает все', async () => {
      const key = await createApiKey(h, admin, projectA, fullRoleA)
      const [target] = (await seedDeals(1)).map((d) => d ?? { id: '', title: '' })
      const from = new Date(Date.now() - 60_000)
      await json<DealView>(
        await key.api('PATCH', `/v1/deals/${target?.id}`, { body: { title: 'Ключ' } }),
      )
      // Пустые запросы ключа (без изменений) — служебным подключением, одним запросом.
      await sql`
        insert into history_operation (project_id, kind, api_key_id, started_at, finished_at,
          undo_until)
        select ${projectA}, 'api_key_request', ${key.id}, now(), now(), now() + interval '30 days'
        from generate_series(1, 66000)
      `.execute(h.owner)
      const to = new Date(Date.now() + 60_000)

      const run = await undo(admin.id, { apiKeyId: key.id, from, to })

      expect((await deal(target?.id ?? ''))?.title).toBe(target?.title)
      expect(run.counts.fields).toEqual({ reverted: 1, skipped: 0 })
      const marked = await h.owner
        .selectFrom('history_operation')
        .select(({ fn }) => fn.countAll<string>().as('n'))
        .where('api_key_id', '=', key.id)
        .where('undone_by', '=', run.undoId)
        .executeTakeFirstOrThrow()
      expect(Number(marked.n)).toBe(66001)
    }, 60_000)

    it('сделок в отчёте больше предела параметров запроса (65535), у роли список воронок: сделки закрытой воронки убраны, остальные на месте', async () => {
      const [open] = (await seedDeals(1)).map((d) => d?.id ?? '')
      const closed = await createPipeline(projectA)
      const { id: hidden } = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectA,
          title: 'Вигадана угода закритої воронки',
          pipeline_id: closed.id,
          stage_id: closed.stages[0] ?? '',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const items = [open ?? '', hidden, ...Array.from({ length: 66_000 }, () => randomUUID())].map(
        (entityId) => ({ entityType: 'deal', entityId, mergedIntoId: null }),
      )

      const left = await withProject(h.appDb, projectA, (trx) =>
        withoutClosedDeals(trx, [pipelineA.id], items),
      )

      expect(left).toHaveLength(items.length - 1)
      expect(left[0]?.entityId).toBe(open)
      expect(left.some((item) => item.entityId === hidden)).toBe(false)
    }, 60_000)
  })

  describe('созданные операцией записи', () => {
    it('созданную ключом сделку потом менял человек или другой ключ — не тронута и в отчёте с автором; без правок после создания — в корзине', async () => {
      // Свой ключ: период захватывает только операции этого теста.
      const creator = await createApiKey(h, admin, projectA, fullRoleA)
      const from = new Date(Date.now() - 60_000)
      const body = () => ({
        title: `Від автоматизації ${++counter}`,
        pipelineId: pipelineA.id,
        contact: { firstName: `Новий клієнт ${counter}` },
      })
      const humanEdited = await json<DealView>(
        await creator.api('POST', '/v1/deals', { body: body() }),
        201,
      )
      const keyEdited = await json<DealView>(
        await creator.api('POST', '/v1/deals', { body: body() }),
        201,
      )
      const untouched = await json<DealView>(
        await creator.api('POST', '/v1/deals', { body: body() }),
        201,
      )
      const contact = await json<{ id: string }>(
        await creator.api('POST', '/v1/contacts', {
          body: { firstName: `Окремий ${++counter}`, lastName: 'Вигаданий' },
        }),
        201,
      )
      const organization = await json<{ id: string }>(
        await creator.api('POST', '/v1/organizations', {
          body: { name: `ТОВ Вигадка ${++counter}` },
        }),
        201,
      )
      await json<DealView>(
        await head.api('PATCH', `/v1/deals/${humanEdited.id}`, {
          project: projectA,
          body: { title: 'Менеджер уточнив' },
        }),
      )
      await json<DealView>(
        await otherKeyA.api('PATCH', `/v1/deals/${keyEdited.id}`, {
          body: { title: 'Інша автоматизація' },
        }),
      )
      const to = new Date(Date.now() + 60_000)

      const run = await undo(admin.id, { apiKeyId: creator.id, from, to })

      expect((await deal(humanEdited.id))?.deleted_at).toBeNull()
      expect(itemsOf(run.items, humanEdited.id)).toEqual([
        expect.objectContaining({
          entityType: 'deal',
          field: null,
          outcome: 'skipped',
          reason: 'CHANGED_AFTER_CREATE',
          laterEdit: expect.objectContaining({ actorId: head.id, at: expect.any(String) }),
        }),
      ])
      // Правка другим ключом защищает так же, как правка человеком (ответ владельца 1 от
      // 2026-12-02): автор в отчёте — ключ.
      expect((await deal(keyEdited.id))?.deleted_at).toBeNull()
      expect(itemsOf(run.items, keyEdited.id)).toEqual([
        expect.objectContaining({
          entityType: 'deal',
          field: null,
          outcome: 'skipped',
          reason: 'CHANGED_AFTER_CREATE',
          laterEdit: expect.objectContaining({ actorId: null, apiKeyId: otherKeyA.id }),
        }),
      ])
      expect((await deal(untouched.id))?.deleted_at).not.toBeNull()
      expect(itemsOf(run.items, untouched.id)).toEqual([
        expect.objectContaining({
          entityType: 'deal',
          field: null,
          outcome: 'reverted',
          reason: null,
        }),
      ])
      // Контакты и организация — в корзине; у защищённых сделок контакт убран, сами они живы
      // (тикет crm-deals/20): откат контакта сделок не уносит.
      for (const [table, id] of [
        ['contact', contact.id],
        ['organization', organization.id],
        ['contact', untouched.primaryContactId ?? ''],
        ['contact', humanEdited.primaryContactId ?? ''],
        ['contact', keyEdited.primaryContactId ?? ''],
      ] as const) {
        const row = await h.owner
          .selectFrom(table)
          .select('deleted_at')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
        expect(row.deleted_at, `${table} ${id}`).not.toBeNull()
      }
      for (const kept of [humanEdited, keyEdited]) {
        const row = await h.owner
          .selectFrom('deal')
          .select(['deleted_at', 'primary_contact_id', 'trashed_contact_id'])
          .where('id', '=', kept.id)
          .executeTakeFirstOrThrow()
        expect(row).toEqual({
          deleted_at: null,
          primary_contact_id: null,
          trashed_contact_id: kept.primaryContactId,
        })
        const changes = await h.owner
          .selectFrom('change_log')
          .select(['before', 'after', 'actor_id', 'operation_id'])
          .where('entity_id', '=', kept.id)
          .where('field', '=', 'primaryContactId')
          .execute()
        expect(changes).toEqual([
          {
            before: kept.primaryContactId,
            after: null,
            actor_id: admin.id,
            operation_id: run.undoId,
          },
        ])
      }
      // Строки истории «в корзину» — от имени откатившего, с операцией отката.
      const trashRows = await h.owner
        .selectFrom('change_log')
        .select(['actor_id', 'operation_id'])
        .where('entity_id', 'in', [untouched.id, contact.id, organization.id])
        .where('field', '=', 'deletedAt')
        .execute()
      expect(trashRows).toHaveLength(3)
      expect(trashRows.every((r) => r.actor_id === admin.id && r.operation_id === run.undoId)).toBe(
        true,
      )
    })
  })

  describe('пропуски записей', () => {
    it('в корзине, окончательно удалённая и слитая пропущены с причиной и ссылкой; отказ базы на одной записи не остановил остальные', async () => {
      const [trashed, purged, merged, refused, fine, survivor] = (await seedDeals(6)).map(
        (d) => d ?? { id: '', title: '' },
      )
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        [trashed, purged, merged, refused, fine].map((d) => ({
          dealId: d?.id ?? '',
          field: 'title' as const,
          // «Было» null у сделки `refused`: вернуть его не даст NOT NULL столбца title.
          before: d === refused ? null : (d?.title ?? ''),
          after: `Ключ: ${d?.title}`,
        })),
        'api_key_request',
      )
      await noContent(await head.api('DELETE', `/v1/deals/${trashed?.id}`, { project: projectA }))
      await noContent(await admin.api('DELETE', `/v1/deals/${purged?.id}`, { project: projectA }))
      await noContent(
        await admin.api('DELETE', `/v1/deals/${purged?.id}/permanent`, { project: projectA }),
      )
      await h.owner
        .updateTable('deal')
        .set({ merged_into_id: survivor?.id ?? '', merged_at: sql`now()` })
        .where('id', '=', merged?.id ?? '')
        .execute()
      // Строка «затронутого» у окончательно удалённой осталась, её история — нет.
      const kept = await h.owner
        .selectFrom('history_operation_record')
        .select('entity_id')
        .where('operation_id', '=', op ?? '')
        .where('entity_id', '=', purged?.id ?? '')
        .execute()
      expect(kept).toHaveLength(1)

      const run = await undo(admin.id, { operationId: op ?? '' })

      const whole = (id: string | undefined) =>
        itemsOf(run.items, id ?? '').map((i) => ({
          field: i.field,
          outcome: i.outcome,
          reason: i.reason,
          mergedIntoId: i.mergedIntoId,
        }))
      expect(whole(trashed?.id)).toEqual([
        { field: null, outcome: 'skipped', reason: 'TRASHED_AFTER', mergedIntoId: null },
      ])
      expect(whole(purged?.id)).toEqual([
        { field: null, outcome: 'skipped', reason: 'PURGED', mergedIntoId: null },
      ])
      expect(whole(merged?.id)).toEqual([
        { field: null, outcome: 'skipped', reason: 'MERGED', mergedIntoId: survivor?.id },
      ])
      expect(itemsOf(run.items, refused?.id ?? '')).toEqual([
        expect.objectContaining({
          field: null,
          outcome: 'skipped',
          reason: 'REFUSED',
          // NOT NULL столбца title: SQLSTATE 23502.
          detail: 'DB_23502',
        }),
      ])
      expect((await deal(refused?.id ?? ''))?.title).toBe(`Ключ: ${refused?.title}`)
      expect(whole(fine?.id)).toEqual([
        { field: 'title', outcome: 'reverted', reason: null, mergedIntoId: null },
      ])
      expect((await deal(fine?.id ?? ''))?.title).toBe(fine?.title)
      expect((await deal(trashed?.id ?? ''))?.title).toBe(`Ключ: ${trashed?.title}`)
    })
  })

  describe('права', () => {
    it('запись вне охвата откатывающего — «немає прав», своя — вернулась', async () => {
      const { user, roleId } = await memberWithRole(headPermissions())
      const [own] = await seedDeals(1, user.id)
      const [foreign] = await seedDeals(1, admin.id)
      const job = await bulkJob(user.id)
      const op = await changeDeals(
        { actorId: user.id },
        [own, foreign].map((d) => ({
          dealId: d?.id ?? '',
          field: 'title' as const,
          before: d?.title ?? '',
          after: 'Масово змінено',
        })),
        { bulkJobId: job },
      )
      // После операции охват изменения сделок — только свои.
      const narrowed = headPermissions()
      narrowed.scopes.deals = { read: 'all', write: 'own' }
      await h.owner
        .updateTable('role')
        .set({ permissions: JSON.stringify(narrowed) })
        .where('id', '=', roleId)
        .execute()

      const run = await undo(user.id, { operationId: op ?? '' })

      expect(itemsOf(run.items, foreign?.id ?? '')).toEqual([
        expect.objectContaining({ field: null, outcome: 'skipped', reason: 'NO_PERMISSION' }),
      ])
      expect((await deal(foreign?.id ?? ''))?.title).toBe('Масово змінено')
      expect(itemsOf(run.items, own?.id ?? '')).toEqual([
        expect.objectContaining({ field: 'title', outcome: 'reverted' }),
      ])
      expect((await deal(own?.id ?? ''))?.title).toBe(own?.title)
    })

    it('чужую массовую операцию не-администратор — 403; изменения ключа не-администратор — 403; инициатор без «массовых операций» — 403', async () => {
      const { user: initiator, roleId } = await memberWithRole(headPermissions())
      const [d] = await seedDeals(1, initiator.id)
      const job = await bulkJob(initiator.id)
      const op = await changeDeals(
        { actorId: initiator.id },
        [{ dealId: d?.id ?? '', field: 'title', before: d?.title ?? '', after: 'Масово' }],
        { bulkJobId: job },
      )
      const forbidden = { ok: false, status: 403, code: 'UNDO_FORBIDDEN' }
      const bulkTarget = { operationId: op ?? '' }

      // Керівник с правом «массовые операции», но не инициатор и не администратор.
      expect(await start(projectA, head.id, bulkTarget)).toEqual(forbidden)
      expect(await preview(projectA, head.id, bulkTarget)).toEqual(forbidden)

      const keyTarget = {
        apiKeyId: keyA.id,
        from: new Date(Date.now() - 3_600_000),
        to: new Date(Date.now() + 60_000),
      }
      expect(await start(projectA, head.id, keyTarget)).toEqual(forbidden)
      expect(await preview(projectA, head.id, keyTarget)).toEqual(forbidden)
      expect(await start(projectA, initiator.id, keyTarget)).toEqual(forbidden)

      // Инициатор, у которого больше нет права «массовые операции».
      const withoutBulk = headPermissions()
      withoutBulk.standalone = withoutBulk.standalone.filter((p) => p !== 'bulk_operations')
      await h.owner
        .updateTable('role')
        .set({ permissions: JSON.stringify(withoutBulk) })
        .where('id', '=', roleId)
        .execute()
      expect(await start(projectA, initiator.id, bulkTarget)).toEqual(forbidden)

      // Ни одна попытка не оставила отката и не пометила операцию.
      const row = await h.owner
        .selectFrom('history_operation')
        .select('undone_by')
        .where('id', '=', op ?? '')
        .executeTakeFirstOrThrow()
      expect(row.undone_by).toBeNull()
      // Администратор может.
      expect((await start(projectA, admin.id, bulkTarget)).ok).toBe(true)
    })
  })

  describe('повтор, откат отката, срок', () => {
    it('второй откат — 409 OPERATION_ALREADY_UNDONE; откат отката — 409 UNDO_NOT_UNDOABLE; через 31 день — 409 UNDO_EXPIRED', async () => {
      const [d, old] = await seedDeals(2)
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        [{ dealId: d?.id ?? '', field: 'title', before: d?.title ?? '', after: 'Раз' }],
        'api_key_request',
      )
      const first = await undo(admin.id, { operationId: op ?? '' })
      expect(await start(projectA, admin.id, { operationId: op ?? '' })).toEqual({
        ok: false,
        status: 409,
        code: 'OPERATION_ALREADY_UNDONE',
      })
      expect(await start(projectA, admin.id, { operationId: first.undoId })).toEqual({
        ok: false,
        status: 409,
        code: 'UNDO_NOT_UNDOABLE',
      })

      const expired = await changeDeals(
        { apiKeyId: keyA.id },
        [{ dealId: old?.id ?? '', field: 'title', before: old?.title ?? '', after: 'Давно' }],
        'api_key_request',
      )
      // Операция закончилась 31 день назад: окно отката (конец + 720 часов) прошло вчера.
      await h.owner
        .updateTable('history_operation')
        .set({
          started_at: sql`now() - interval '31 days 1 minute'`,
          finished_at: sql`now() - interval '31 days'`,
          undo_until: sql`now() - interval '31 days' + interval '720 hours'`,
        })
        .where('id', '=', expired ?? '')
        .execute()
      expect(await start(projectA, admin.id, { operationId: expired ?? '' })).toEqual({
        ok: false,
        status: 409,
        code: 'UNDO_EXPIRED',
      })
      expect((await deal(old?.id ?? ''))?.title).toBe('Давно')
    })
  })

  describe('предпросмотр', () => {
    it('ничего не пишет и даёт те же числа, что итог отката на неизменённых данных', async () => {
      const deals = (await seedDeals(3)).map((d) => d ?? { id: '', title: '' })
      const [, conflicted] = deals
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        deals.map((d) => ({
          dealId: d.id,
          field: 'title' as const,
          before: d.title,
          after: 'Ключ',
        })),
        'api_key_request',
      )
      await json<DealView>(
        await head.api('PATCH', `/v1/deals/${conflicted?.id}`, {
          project: projectA,
          body: { title: 'Людина' },
        }),
      )
      const target = { operationId: op ?? '' }

      const before = await snapshot(h.owner)
      const counts = await preview(projectA, admin.id, target)
      expect(await snapshot(h.owner)).toEqual(before)
      if (!counts.ok) throw new Error(`предпросмотр: ${counts.code}`)
      expect(counts.value.fields).toEqual({ reverted: 2, skipped: 1 })
      expect(counts.value.skipped.CHANGED_AFTER).toBe(1)

      const run = await undo(admin.id, target)
      expect(run.counts).toEqual(counts.value)
      expect(run.preview).toEqual(counts.value)
    })
  })

  describe('история и журнал', () => {
    it('строки истории отката — с автором «кто откатил» и operation_id отката; в журнале — history.undo_started и history.undone', async () => {
      const { user } = await memberWithRole(headPermissions())
      const [d] = await seedDeals(1, user.id)
      const job = await bulkJob(user.id)
      const op = await changeDeals(
        { actorId: user.id },
        [{ dealId: d?.id ?? '', field: 'title', before: d?.title ?? '', after: 'Масово' }],
        { bulkJobId: job },
      )

      const run = await undo(admin.id, { operationId: op ?? '' })

      const rows = await h.owner
        .selectFrom('change_log')
        .select(['actor_id', 'actor_api_key_id', 'operation_id', 'field', 'before', 'after'])
        .where('entity_id', '=', d?.id ?? '')
        .where('operation_id', '=', run.undoId)
        .execute()
      expect(rows).toEqual([
        {
          actor_id: admin.id,
          actor_api_key_id: null,
          operation_id: run.undoId,
          field: 'title',
          before: 'Масово',
          after: d?.title,
        },
      ])
      const operation = await h.owner
        .selectFrom('history_operation')
        .select(['kind', 'actor_id', 'undo_of_id', 'bulk_job_id', 'finished_at'])
        .where('id', '=', run.undoId)
        .executeTakeFirstOrThrow()
      expect(operation).toMatchObject({
        kind: 'undo',
        actor_id: admin.id,
        undo_of_id: op,
        bulk_job_id: run.bulkJobId,
      })
      expect(operation.finished_at).not.toBeNull()
      const undone = await h.owner
        .selectFrom('history_operation')
        .select('undone_by')
        .where('id', '=', op ?? '')
        .executeTakeFirstOrThrow()
      expect(undone.undone_by).toBe(run.undoId)

      const audit = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'actor_id', 'entity_type', 'entity_id', 'details'])
        .where('project_id', '=', projectA)
        .where('entity_id', '=', run.undoId)
        .orderBy('occurred_at')
        .execute()
      expect(audit.map((a) => [a.action, a.actor_id, a.entity_type])).toEqual([
        ['history.undo_started', admin.id, 'history_operation'],
        ['history.undone', admin.id, 'history_operation'],
      ])
      expect(audit[0]?.details).toMatchObject({ operationId: op, preview: run.preview })
      expect(audit[1]?.details).toMatchObject({ counts: run.counts })
    })
  })
  describe('массовая операция корзины', () => {
    it('откат deals.trash возвращает сделки из корзины; восстановленную человеком не трогает', async () => {
      const [first, restoredByHuman] = (await seedDeals(2)).map((d) => d?.id ?? '')
      const job = await json<BulkJobSummary>(
        await admin.call(app, 'POST', '/v1/bulk-jobs', {
          project: projectA,
          body: { action: 'deals.trash', selection: { ids: [first, restoredByHuman] } },
        }),
        202,
      )
      const message = queued.find((m) => m.bulkJobId === job.id)
      await runBulkJob(h.appDb, actions, message as BulkJobMessage)
      const op = await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('bulk_job_id', '=', job.id)
        .executeTakeFirstOrThrow()
      await json(
        await admin.api('POST', `/v1/deals/${restoredByHuman}/restore`, { project: projectA }),
      )
      await noContent(
        await admin.api('DELETE', `/v1/deals/${restoredByHuman}`, { project: projectA }),
      )

      const run = await undo(admin.id, { operationId: op.id })

      expect((await deal(first ?? ''))?.deleted_at).toBeNull()
      expect(itemsOf(run.items, first ?? '')).toEqual([
        expect.objectContaining({ field: 'deletedAt', outcome: 'reverted' }),
      ])
      // Человек вернул из корзины и снова удалил: корзина уже не операции — пропуск целиком.
      expect((await deal(restoredByHuman ?? ''))?.deleted_at).not.toBeNull()
      expect(itemsOf(run.items, restoredByHuman ?? '')).toEqual([
        expect.objectContaining({ field: null, reason: 'TRASHED_AFTER' }),
      ])
    })
  })

  describe('права на порцию', () => {
    it('после запуска отняли право на откат или участие — записи порции в отчёте с NO_PERMISSION, журнал ошибок операции пуст', async () => {
      for (const take of ['bulk_operations', 'membership'] as const) {
        const { user, roleId } = await memberWithRole(headPermissions())
        const deals = await seedDeals(3, user.id)
        const op = await changeDeals(
          { actorId: user.id },
          deals.map((d) => ({
            dealId: d?.id ?? '',
            field: 'title' as const,
            before: d?.title ?? '',
            after: 'Масово',
          })),
          { bulkJobId: await bulkJob(user.id) },
        )
        const run = started(await start(projectA, user.id, { operationId: op ?? '' }))
        if (take === 'bulk_operations') {
          const without = headPermissions()
          without.standalone = without.standalone.filter((p) => p !== 'bulk_operations')
          await h.owner
            .updateTable('role')
            .set({ permissions: JSON.stringify(without) })
            .where('id', '=', roleId)
            .execute()
        } else {
          await h.owner
            .updateTable('project_member')
            .set({ disabled_at: sql`now()` })
            .where('user_id', '=', user.id)
            .execute()
        }
        const message = queued.find((m) => m.bulkJobId === run.bulkJobId)
        await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 2 })

        const items = await withProject(h.appDb, projectA, (trx) => undoItems(trx, run.undoId))
        expect(items.map((i) => [i.entityId, i.field, i.reason]).sort(), take).toEqual(
          deals.map((d) => [d?.id, null, 'NO_PERMISSION']).sort(),
        )
        const errors = await h.owner
          .selectFrom('bulk_job_error')
          .select('code')
          .where('bulk_job_id', '=', run.bulkJobId)
          .execute()
        expect(errors, take).toEqual([])
        for (const d of deals) expect((await deal(d?.id ?? ''))?.title).toBe('Масово')
      }
    })
  })

  describe('остановленный откат', () => {
    it('откат, остановленный целиком посреди порций, снимает undone_by; повторный откат доделывает, уже возвращённое не трогает и не дублирует', async () => {
      const deals = (await seedDeals(3)).map((d) => d ?? { id: '', title: '' })
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        deals.map((d) => ({
          dealId: d.id,
          field: 'title' as const,
          before: d.title,
          after: 'Ключ',
        })),
        'api_key_request',
      )
      const first = started(await start(projectA, admin.id, { operationId: op ?? '' }))
      // Одна порция по одной записи — и обработчик остановлен; потом очередь мёртвых задач
      // останавливает откат целиком.
      const stop = new AbortController()
      stop.abort()
      await expect(
        runBulkJob(
          h.appDb,
          actions,
          { projectId: projectA, bulkJobId: first.bulkJobId },
          { batchSize: 1, signal: stop.signal },
        ),
      ).rejects.toThrow(/обработчик остановлен/)
      const done = await withProject(h.appDb, projectA, (trx) => undoItems(trx, first.undoId))
      expect(done).toHaveLength(1)
      const [already] = done

      // Гонка: остановка ещё не зафиксирована, а новый откат уже запускают. Он ждёт блокировку
      // строки операции и видит снятую пометку — а не 409 и не вторую пометку поверх первой.
      let release = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let failed = () => {}
      const failedInTransaction = new Promise<void>((resolve) => {
        failed = resolve
      })
      const stopping = withProject(h.appDb, projectA, async (trx) => {
        await failBulkJob(trx, first.bulkJobId, 'PROCESSING_FAILED')
        failed()
        await gate
      })
      await failedInTransaction
      const restart = start(projectA, admin.id, { operationId: op ?? '' })
      await waitForLock()
      release()
      await stopping
      const again = started(await restart)
      const message = queued.find((m) => m.bulkJobId === again.bulkJobId)
      await runBulkJob(h.appDb, actions, message as BulkJobMessage)
      const second = {
        ...again,
        items: await withProject(h.appDb, projectA, (trx) => undoItems(trx, again.undoId)),
        counts: await withProject(h.appDb, projectA, (trx) => undoCounts(trx, again.undoId)),
      }

      for (const d of deals) expect((await deal(d.id))?.title).toBe(d.title)
      expect(itemsOf(second.items, already?.entityId ?? '')).toEqual([
        expect.objectContaining({
          field: 'title',
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining({ actorId: admin.id }),
        }),
      ])
      expect(second.counts.fields).toEqual({ reverted: 2, skipped: 1 })
      const rows = await h.owner
        .selectFrom('change_log')
        .select('entity_id')
        .where('field', '=', 'title')
        .where('operation_id', 'in', [first.undoId, second.undoId])
        .execute()
      expect(rows.map((r) => r.entity_id).sort()).toEqual(deals.map((d) => d.id).sort())

      // Законченный откат поздний вызов остановки не трогает: пометка остаётся.
      await withProject(h.appDb, projectA, (trx) =>
        failBulkJob(trx, second.bulkJobId, 'PROCESSING_FAILED'),
      )
      const kept = await h.owner
        .selectFrom('history_operation')
        .select('undone_by')
        .where('id', '=', op ?? '')
        .executeTakeFirstOrThrow()
      expect(kept.undone_by).toBe(second.undoId)
    })

    it('ошибка базы при расчёте записи (вне точки сохранения выполнения) — REFUSED с кодом в отчёте, журнал ошибок операции пуст, остальные записи вернулись', async () => {
      // Основа организации, у которой чтение под блокировкой падает ошибкой базы (деление на ноль).
      // Взаимная блокировка — другое: она повторяет порцию (deals/bulk-locks.test.ts).
      const failingOrganization: UndoHandlerPart = {
        ...ORGANIZATION_UNDO_BASE,
        async states(trx, ids, options) {
          if (options.lock) await sql`select 1 / 0`.execute(trx)
          return (await ORGANIZATION_UNDO_BASE.states?.(trx, ids, options)) ?? new Map()
        },
      }
      const registry = buildUndoRegistry([
        DEAL_UNDO_BASE,
        CONTACT_UNDO_BASE,
        failingOrganization,
        TEST_DEAL_FIELDS,
      ])
      const failingActions: BulkActionRegistry = new Map([
        [HISTORY_UNDO_ACTION, undoBulkAction(registry)],
      ])
      const [d] = await seedDeals(1)
      const organization = await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: `ТОВ Збій ${++counter}` })
        .returning('id')
        .executeTakeFirstOrThrow()
      const op = randomUUID()
      await withProject(h.appDb, projectA, async (trx) => {
        await describeOperation(trx, { kind: 'api_key_request', id: op, apiKeyId: keyA.id })
        const author = { db: trx, projectId: projectA, actorId: null, actorApiKeyId: keyA.id }
        await trx
          .updateTable('deal')
          .set({ title: 'Ключ' })
          .where('id', '=', d?.id ?? '')
          .execute()
        await recordChanges(author, { type: 'deal', id: d?.id ?? '' }, [
          { field: 'title', before: d?.title, after: 'Ключ' },
        ])
        await recordChanges(author, { type: 'organization', id: organization.id }, [
          { field: 'website', before: null, after: 'https://example.com' },
        ])
        await closeOperation(trx, { id: op })
      })
      const run = await withProject(h.appDb, projectA, (trx) =>
        startUndo(trx, registry, { actorId: admin.id, target: { operationId: op } }, enqueue),
      )
      const { undoId, bulkJobId } = started(run)
      await runBulkJob(h.appDb, failingActions, { projectId: projectA, bulkJobId })

      const items = await withProject(h.appDb, projectA, (trx) => undoItems(trx, undoId))
      expect(itemsOf(items, organization.id)).toEqual([
        expect.objectContaining({ field: null, reason: 'REFUSED', detail: 'DB_22012' }),
      ])
      expect(itemsOf(items, d?.id ?? '')).toEqual([
        expect.objectContaining({ field: 'title', outcome: 'reverted' }),
      ])
      expect((await deal(d?.id ?? ''))?.title).toBe(d?.title)
      const errors = await h.owner
        .selectFrom('bulk_job_error')
        .select('code')
        .where('bulk_job_id', '=', bulkJobId)
        .execute()
      expect(errors).toEqual([])
    })
  })

  describe('запуск только движком', () => {
    it('POST /v1/bulk-jobs не запускает history.undo: 400 UNKNOWN_ACTION, строки bulk_job нет', async () => {
      const [d] = await seedDeals(1)
      const jobs = () =>
        h.owner
          .selectFrom('bulk_job')
          .select('id')
          .where('action', '=', HISTORY_UNDO_ACTION)
          .execute()
      const before = await jobs()
      const res = await admin.call(app, 'POST', '/v1/bulk-jobs', {
        project: projectA,
        body: {
          action: HISTORY_UNDO_ACTION,
          selection: { ids: [`deal:${d?.id}`] },
          params: { undoId: randomUUID() },
        },
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'UNKNOWN_ACTION' })
      expect(await jobs()).toEqual(before)
    })

    it('задача history.undo с чужим откатом (в обход движка) не выполняется: ни строк отчёта, ни изменений', async () => {
      const [d] = await seedDeals(1)
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        [{ dealId: d?.id ?? '', field: 'title', before: d?.title ?? '', after: 'Підробка' }],
        'api_key_request',
      )
      const run = started(await start(projectA, admin.id, { operationId: op ?? '' }))
      // Другая задача того же инициатора с id этого отката — служебным подключением, мимо движка.
      const forged = await h.owner
        .insertInto('bulk_job')
        .values({
          project_id: projectA,
          initiator_id: admin.id,
          action: HISTORY_UNDO_ACTION,
          selection: JSON.stringify({ ids: [`deal:${d?.id}`] }),
          params: JSON.stringify({ undoId: run.undoId }),
          total: 1,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await expect(
        runBulkJob(h.appDb, actions, { projectId: projectA, bulkJobId: forged.id }),
      ).rejects.toThrow(/не принадлежит/)
      // Своя задача отката, но инициатор подменён.
      await h.owner
        .updateTable('bulk_job')
        .set({ initiator_id: head.id })
        .where('id', '=', run.bulkJobId)
        .execute()
      await expect(
        runBulkJob(h.appDb, actions, { projectId: projectA, bulkJobId: run.bulkJobId }),
      ).rejects.toThrow(/не принадлежит/)
      const items = await withProject(h.appDb, projectA, (trx) => undoItems(trx, run.undoId))
      expect(items).toEqual([])
      expect((await deal(d?.id ?? ''))?.title).toBe('Підробка')
    })

    it('history_undo_begin() без описания отката или с описанием bulk — отказ 42501, операции нет', async () => {
      const before = await h.owner
        .selectFrom('history_operation')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirstOrThrow()
      await expect(
        withProject(h.appDb, projectA, (trx) => sql`select history_undo_begin()`.execute(trx)),
      ).rejects.toMatchObject({ code: '42501' })
      const job = await bulkJob(admin.id)
      await expect(
        withProject(h.appDb, projectA, async (trx) => {
          await describeOperation(trx, {
            kind: 'bulk',
            id: randomUUID(),
            bulkJobId: job,
            actorId: admin.id,
          })
          await sql`select history_undo_begin()`.execute(trx)
        }),
      ).rejects.toMatchObject({ code: '42501' })
      const after = await h.owner
        .selectFrom('history_operation')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirstOrThrow()
      expect(after.n).toBe(before.n)
    })

    it('два одновременных запуска отката одной операции: один запущен, второй — 409 OPERATION_ALREADY_UNDONE', async () => {
      const [d] = await seedDeals(1)
      const op = await changeDeals(
        { apiKeyId: keyA.id },
        [{ dealId: d?.id ?? '', field: 'title', before: d?.title ?? '', after: 'Гонка' }],
        'api_key_request',
      )
      const target = { operationId: op ?? '' }
      // Первый запуск закончил работу, но транзакция ещё открыта; второй начинается и ждёт.
      let release = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let marked = () => {}
      const firstDone = new Promise<void>((resolve) => {
        marked = resolve
      })
      const first = withProject(h.appDb, projectA, async (trx) => {
        const result = await startUndo(trx, REGISTRY, { actorId: admin.id, target }, enqueue)
        marked()
        await gate
        return result
      })
      await firstDone
      const second = start(projectA, admin.id, target)
      // Второй ждёт блокировку строки операции (или её пометки), а не видит «ещё не откачена».
      await waitForLock()
      release()
      const results = await Promise.all([first, second])
      expect(results[0].ok).toBe(true)
      expect(results[1]).toEqual({ ok: false, status: 409, code: 'OPERATION_ALREADY_UNDONE' })
      const undos = await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('undo_of_id', '=', op ?? '')
        .execute()
      expect(undos).toHaveLength(1)
    })
  })
})

/** Сколько строк в таблицах, куда мог бы писать откат: предпросмотр не должен менять ни одну. */
async function snapshot(db: Kysely<Database>) {
  const { rows } = await sql<Record<string, number>>`
    select
      (select count(*)::int from change_log) as change_log,
      (select count(*)::int from history_operation) as history_operation,
      (select count(*)::int from history_operation where undone_by is not null) as undone,
      (select count(*)::int from history_undo_item) as history_undo_item,
      (select count(*)::int from bulk_job) as bulk_job,
      (select count(*)::int from audit_log) as audit_log,
      (select count(*)::int from deal where deleted_at is not null) as trashed
  `.execute(db)
  return rows[0]
}
