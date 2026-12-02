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
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../../bulk/runner.ts'
import { recordChanges } from '../../change-log/record.ts'
import type { DealView } from '../../deals/store.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../../testing/api-key.ts'
import { closeOperation, describeOperation, type UndoTarget } from '../operation.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from './action.ts'
import { previewUndo, startUndo, type UndoResult, type UndoStarted } from './engine.ts'
import { DEAL_UNDO, UNDO_HANDLERS } from './records.ts'
import type { UndoEntityHandler, UndoFieldValue, UndoRegistry } from './registry.ts'
import { undoCounts, undoItems } from './report.ts'

// Движок отката (тикет crm-history/03) на настоящем PostgreSQL: движок и исполнитель массовых
// операций ходят ролью приложения (член alpi_app, без BYPASSRLS), проверки — служебным
// подключением. Названия и имена — выдуманные.
//
// Тестовый обработчик — сделка с корзиной и восстановлением из records.ts плюс поля `title` и
// `expectedCloseDate` (их движок тикета 03 не знает: поля массовых действий — тикет 04).

/** Поля тестового обработчика: имя в API → столбец сделки. */
const TEST_FIELDS = { title: 'title', expectedCloseDate: 'expected_close_date' } as const
type TestField = keyof typeof TEST_FIELDS

const TEST_DEAL: UndoEntityHandler = {
  ...DEAL_UNDO,
  fields: new Set([...DEAL_UNDO.fields, ...Object.keys(TEST_FIELDS)]),
  async revert(trx, id, values, ctx) {
    const own = values.filter(
      (v): v is UndoFieldValue & { field: TestField } => v.field in TEST_FIELDS,
    )
    const rest = values.filter((v) => !(v.field in TEST_FIELDS))
    if (rest.length > 0) await DEAL_UNDO.revert?.(trx, id, rest, ctx)
    if (own.length === 0) return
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

/** Реестр тестов: записи с корзиной из records.ts, сделка — с тестовыми полями. */
const REGISTRY: UndoRegistry = new Map([...UNDO_HANDLERS, ['deal', TEST_DEAL]])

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
  let keyA: KeyClient
  let otherKeyA: KeyClient
  let intakeSourceA: string
  let actions: BulkActionRegistry
  let counter = 0
  const queued: BulkJobMessage[] = []
  const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
    queued.push(message)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_history_undo')
    actions = new Map([[HISTORY_UNDO_ACTION, undoBulkAction(REGISTRY)]])
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Відкат А')).id
    projectB = (await h.createProject(admin, 'Відкат Б')).id
    pipelineA = await createPipeline(projectA)
    await createPipeline(projectB)
    const fullRole = await createRole(h, projectA, fullPermissions())
    keyA = await createApiKey(h, admin, projectA, fullRole)
    otherKeyA = await createApiKey(h, admin, projectA, fullRole)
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

  describe('созданные операцией записи', () => {
    it('созданная ключом сделка, которую потом руками менял человек, не тронута и в отчёте; которую менял только другой ключ — в корзине', async () => {
      const from = new Date(Date.now() - 60_000)
      const body = () => ({
        title: `Від автоматизації ${++counter}`,
        pipelineId: pipelineA.id,
        contact: { firstName: `Новий клієнт ${counter}` },
      })
      const humanEdited = await json<DealView>(
        await keyA.api('POST', '/v1/deals', { body: body() }),
        201,
      )
      const keyEdited = await json<DealView>(
        await keyA.api('POST', '/v1/deals', { body: body() }),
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

      const run = await undo(admin.id, { apiKeyId: keyA.id, from, to })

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
      expect((await deal(keyEdited.id))?.deleted_at).not.toBeNull()
      expect(itemsOf(run.items, keyEdited.id)).toEqual([
        expect.objectContaining({
          entityType: 'deal',
          field: null,
          outcome: 'reverted',
          reason: null,
        }),
      ])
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
        expect.objectContaining({ field: null, outcome: 'skipped', reason: 'REFUSED' }),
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
