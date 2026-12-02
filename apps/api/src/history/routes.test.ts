import type { Database } from '@alpi/db'
import { fullPermissions, type UndoCounts } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkActionRegistry } from '../bulk/registry.ts'
import type { BulkJobSummary } from '../bulk/routes.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { UNDO_REGISTRY } from './bulk-undo/registry.ts'
import type {
  HistoryOperationItem,
  HistoryOperationsPage,
  UndoProgress,
  UndoStartedResponse,
} from './routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from './undo/action.ts'

// Маршруты истории операций и отката массовой операции (тикет crm-history/04): список с правами
// и курсором, предпросмотр, запуск, прогресс и отчёт с курсором; права на откат чужой операции и
// закрытость маршрутов для ключа API. Названия и имена — выдуманные. Реестр отката — общий
// UNDO_REGISTRY: у действия явно, у маршрутов — по умолчанию createApp, как в index.ts.

describe('маршруты /v1/history', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let head: SignedInUser
  let colleague: SignedInUser
  let projectA: string
  let projectB: string
  let pipelineId: string
  let stages: string[]
  let key: KeyClient
  let actions: BulkActionRegistry
  let app: ReturnType<typeof createApp>
  let counter = 0
  const queued: BulkJobMessage[] = []
  const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
    queued.push(message)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_history_routes')
    actions = new Map([...DEAL_BULK_REGISTRY, [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)]])
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Історія А')).id
    projectB = (await h.createProject(admin, 'Історія Б')).id
    head = await h.signIn('user')
    await h.addMember(projectA, head.id, 'head')
    colleague = await h.signIn('user')
    await h.addMember(projectA, colleague.id, 'head')
    key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectA, code: 'hist', name: 'Воронка історії', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipelineId = pipeline.id
    stages = []
    for (const [index, name] of ['Новий лід', 'Дзвінок'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectA, pipeline_id: pipelineId, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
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
    const body = await json<{ code: string }>(res, status)
    return body.code
  }

  async function seedDeals(count: number, ownerId = head.id): Promise<string[]> {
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
          pipeline_id: pipelineId,
          stage_id: stages[0] ?? '',
          owner_id: ownerId,
          primary_contact_id: contact.id,
        })),
      )
      .returning('id')
      .execute()
    return rows.map((row) => row.id)
  }

  async function run(bulkJobId: string): Promise<void> {
    const message = queued.find((m) => m.bulkJobId === bulkJobId)
    expect(message, `задача ${bulkJobId} не в очереди`).toBeDefined()
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 2 })
  }

  /** Массовый архив `count` новых сделок от имени `who`; операция и её задача. */
  async function archive(who: SignedInUser, count = 2, ownerId = head.id) {
    const ids = await seedDeals(count, ownerId)
    const job = await json<BulkJobSummary>(
      await who.call(app, 'POST', '/v1/bulk-jobs', {
        project: projectA,
        body: { action: 'deals.archive', selection: { ids } },
      }),
      202,
    )
    await run(job.id)
    const op = await h.owner
      .selectFrom('history_operation')
      .select('id')
      .where('bulk_job_id', '=', job.id)
      .executeTakeFirstOrThrow()
    return { ids, bulkJobId: job.id, operationId: op.id }
  }

  /** Операция закончилась 31 день назад: срок отката (720 часов после конца) прошёл. */
  async function expireOperation(operationId: string): Promise<void> {
    await h.owner
      .updateTable('history_operation')
      .set({
        started_at: sql`now() - interval '31 days 1 minute'`,
        finished_at: sql`now() - interval '31 days'`,
        undo_until: sql`now() - interval '31 days' + interval '720 hours'`,
      })
      .where('id', '=', operationId)
      .execute()
  }

  const undoPath = (operationId: string) => `/v1/history/operations/${operationId}/undo`

  async function startUndo(who: SignedInUser, operationId: string): Promise<UndoStartedResponse> {
    return json<UndoStartedResponse>(
      await who.call(app, 'POST', undoPath(operationId), { project: projectA }),
      202,
    )
  }

  /** Весь список операций, который видит `who` (по страницам `limit`). */
  async function list(who: SignedInUser, limit = 200): Promise<HistoryOperationItem[]> {
    const all: HistoryOperationItem[] = []
    let cursor: string | null = null
    do {
      const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      const page: HistoryOperationsPage = await json<HistoryOperationsPage>(
        await who.call(app, 'GET', `/v1/history/operations?limit=${limit}${query}`, {
          project: projectA,
        }),
      )
      all.push(...page.data)
      cursor = page.next_cursor
    } while (cursor)
    return all
  }

  describe('ключ API', () => {
    it('ключ на /v1/history/** — 403 API_KEY_NOT_ALLOWED', async () => {
      const { operationId } = await archive(head, 1)
      const calls: [method: 'GET' | 'POST', path: string][] = [
        ['GET', '/v1/history/operations'],
        ['POST', `${undoPath(operationId)}/preview`],
        ['POST', undoPath(operationId)],
        ['GET', `/v1/history/undos/${operationId}`],
      ]
      for (const [method, path] of calls) {
        expect(await problem(await key.call(app, method, path, { project: projectA }), 403)).toBe(
          'API_KEY_NOT_ALLOWED',
        )
      }
      const undone = await h.owner
        .selectFrom('history_operation')
        .select('undone_by')
        .where('id', '=', operationId)
        .executeTakeFirstOrThrow()
      expect(undone.undone_by).toBeNull()
    })
  })

  describe('права на откат', () => {
    it('другой руководитель — 403 UNDO_FORBIDDEN на предпросмотр и запуск; его отчёт чужого отката — 404', async () => {
      const { operationId } = await archive(head)

      expect(
        await problem(
          await colleague.call(app, 'POST', `${undoPath(operationId)}/preview`, {
            project: projectA,
          }),
          403,
        ),
      ).toBe('UNDO_FORBIDDEN')
      expect(
        await problem(
          await colleague.call(app, 'POST', undoPath(operationId), { project: projectA }),
          403,
        ),
      ).toBe('UNDO_FORBIDDEN')

      // Инициатор откатывает свою операцию; отчёт его отката другому руководителю не виден.
      const started = await startUndo(head, operationId)
      expect(
        await problem(
          await colleague.call(app, 'GET', `/v1/history/undos/${started.undoId}`, {
            project: projectA,
          }),
          404,
        ),
      ).toBe('UNDO_NOT_FOUND')
      await json<UndoProgress>(
        await head.call(app, 'GET', `/v1/history/undos/${started.undoId}`, { project: projectA }),
      )
      await json<UndoProgress>(
        await admin.call(app, 'GET', `/v1/history/undos/${started.undoId}`, { project: projectA }),
      )
    })

    it('администратор откатывает чужую операцию; второй запуск — 409 OPERATION_ALREADY_UNDONE', async () => {
      const { operationId } = await archive(head)
      const started = await startUndo(admin, operationId)
      expect(started.undoId).toMatch(/^[0-9a-f-]{36}$/)
      expect(
        await problem(
          await admin.call(app, 'POST', undoPath(operationId), { project: projectA }),
          409,
        ),
      ).toBe('OPERATION_ALREADY_UNDONE')
    })

    it('операция другого проекта и запрос ключа — 404 OPERATION_NOT_FOUND', async () => {
      const { operationId } = await archive(head, 1)
      for (const path of [`${undoPath(operationId)}/preview`, undoPath(operationId)]) {
        expect(await problem(await admin.call(app, 'POST', path, { project: projectB }), 404)).toBe(
          'OPERATION_NOT_FOUND',
        )
      }
      // Отчёт отката проекта A из контекста B — как несуществующий.
      const started = await startUndo(admin, operationId)
      expect(
        await problem(
          await admin.call(app, 'GET', `/v1/history/undos/${started.undoId}`, {
            project: projectB,
          }),
          404,
        ),
      ).toBe('UNDO_NOT_FOUND')

      // Изменение по ключу — тоже операция истории, но откатывается только за период (тикет 05).
      const [dealId] = await seedDeals(1)
      const res = await key.call(app, 'PATCH', `/v1/deals/${dealId}`, {
        project: projectA,
        body: { title: 'Ключ змінив' },
      })
      expect(res.status, await res.text()).toBe(200)
      const keyOp = await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('kind', '=', 'api_key_request')
        .where('api_key_id', '=', key.id)
        .executeTakeFirstOrThrow()
      for (const path of [`${undoPath(keyOp.id)}/preview`, undoPath(keyOp.id)]) {
        expect(await problem(await admin.call(app, 'POST', path, { project: projectA }), 404)).toBe(
          'OPERATION_NOT_FOUND',
        )
      }
    })
  })

  describe('предпросмотр', () => {
    it('числа совпадают с откатом; предпросмотр ничего не пишет', async () => {
      const { operationId } = await archive(head, 3)
      const counts = await json<UndoCounts>(
        await head.call(app, 'POST', `${undoPath(operationId)}/preview`, { project: projectA }),
      )
      expect(counts.records).toEqual({ reverted: 3, skipped: 0 })
      expect(counts.fields).toEqual({ reverted: 3, skipped: 0 })
      const undos = await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('undo_of_id', '=', operationId)
        .execute()
      expect(undos).toEqual([])

      // С Idempotency-Key запрос после предпросмотра дописывает свою строку: транзакция не
      // осталась только на чтение.
      const keyed = await head.call(app, 'POST', `${undoPath(operationId)}/preview`, {
        project: projectA,
        headers: { 'Idempotency-Key': `preview-${operationId}` },
      })
      expect(await json<UndoCounts>(keyed)).toEqual(counts)

      const started = await startUndo(head, operationId)
      expect(started.preview).toEqual(counts)
    })
  })

  describe('прогресс и отчёт', () => {
    it('отчёт — страницами с курсором; итоги — по всему отчёту', async () => {
      const { ids, operationId } = await archive(head, 3)
      const started = await startUndo(head, operationId)
      const before = await json<UndoProgress>(
        await head.call(app, 'GET', `/v1/history/undos/${started.undoId}`, { project: projectA }),
      )
      expect(before).toMatchObject({
        id: started.undoId,
        actorId: head.id,
        target: { operationId },
        bulkJobId: started.bulkJobId,
        status: 'queued',
        processed: 0,
        items: [],
        next_cursor: null,
      })
      await run(started.bulkJobId)

      const first = await json<UndoProgress>(
        await head.call(app, 'GET', `/v1/history/undos/${started.undoId}?limit=2`, {
          project: projectA,
        }),
      )
      expect(first).toMatchObject({ status: 'done', total: 3, processed: 3 })
      expect(first.counts.records).toEqual({ reverted: 3, skipped: 0 })
      expect(first.items).toHaveLength(2)
      expect(first.next_cursor).not.toBeNull()
      const second = await json<UndoProgress>(
        await head.call(
          app,
          'GET',
          `/v1/history/undos/${started.undoId}?limit=2&cursor=${encodeURIComponent(first.next_cursor ?? '')}`,
          { project: projectA },
        ),
      )
      expect(second.items).toHaveLength(1)
      expect(second.next_cursor).toBeNull()
      expect([...first.items, ...second.items].map((i) => i.entityId).sort()).toEqual(
        [...ids].sort(),
      )

      expect(
        await problem(
          await head.call(app, 'GET', `/v1/history/undos/${started.undoId}?cursor=xyz`, {
            project: projectA,
          }),
          400,
        ),
      ).toBe('INVALID_HISTORY_QUERY')
      // Массовая операция — не откат: отчёта у неё нет.
      expect(
        await problem(
          await admin.call(app, 'GET', `/v1/history/undos/${operationId}`, { project: projectA }),
          404,
        ),
      ).toBe('UNDO_NOT_FOUND')
    })

    // Тикет crm-build/16: отчёт называет записи названиями, но только те, что смотрящий видит
    // сам; запись вне охвата, без права «смотреть» и удалённая окончательно — title null.
    it('строки отчёта — с названием записи; без доступа и удалённая окончательно — null', async () => {
      const own = fullPermissions()
      own.scopes.deals = { read: 'own', write: 'own' }
      own.scopes.contacts = { read: 'own', write: 'own' }
      // Без права «организации: смотреть» названия организаций нет.
      own.actions.organizations = []
      const roleId = await createRole(h, projectA, own)
      const narrow = await h.signIn('user')
      await h.addMember(projectA, narrow.id, 'head')
      await h.owner
        .updateTable('project_member')
        .set({ role_id: roleId })
        .where('project_id', '=', projectA)
        .where('user_id', '=', narrow.id)
        .execute()

      const { ids, operationId } = await archive(narrow, 4, narrow.id)
      const [visible, foreign, purged, merged] = ids as [string, string, string, string]
      const started = await startUndo(narrow, operationId)
      await run(started.bulkJobId)

      const titleOf = async (id: string) =>
        (
          await h.owner
            .selectFrom('deal')
            .select('title')
            .where('id', '=', id)
            .executeTakeFirstOrThrow()
        ).title
      const visibleTitle = await titleOf(visible)
      // Сделка перешла к коллеге — вне охвата «свои»; другая удалена окончательно.
      await h.owner
        .updateTable('deal')
        .set({ owner_id: colleague.id })
        .where('id', '=', foreign)
        .execute()
      const { primary_contact_id: visibleContact } = await h.owner
        .selectFrom('deal')
        .select('primary_contact_id')
        .where('id', '=', visible)
        .executeTakeFirstOrThrow()
      await h.owner.deleteFrom('deal').where('id', '=', purged).execute()
      // Слитая сделка скрыта для всех (тикет crm-intake/02) — и её название тоже.
      await h.owner
        .updateTable('deal')
        .set({ merged_into_id: visible, merged_at: sql`now()` })
        .where('id', '=', merged)
        .execute()

      // Контакт сделки в охвате, контакт без сделок и автора (вне охвата «свои»), организация и
      // удалённая организация — строки отчёта того же отката.
      const stray = await h.owner
        .insertInto('contact')
        .values({ project_id: projectA, first_name: 'Чужий', last_name: 'Контакт' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const organization = await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: 'ТОВ Вигадана' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const goneOrganization = '00000000-0000-4000-9300-0000000000ff'
      const extra: [string, string][] = [
        ['contact', visibleContact ?? ''],
        ['contact', stray.id],
        ['organization', organization.id],
        ['organization', goneOrganization],
      ]
      await h.owner
        .insertInto('history_undo_item')
        .values(
          extra.map(([entityType, entityId]) => ({
            project_id: projectA,
            undo_id: started.undoId,
            entity_type: entityType,
            entity_id: entityId,
            field: null,
            outcome: 'reverted' as const,
          })),
        )
        .execute()

      const report = await json<UndoProgress>(
        await narrow.call(app, 'GET', `/v1/history/undos/${started.undoId}`, { project: projectA }),
      )
      const titles = Object.fromEntries(
        report.items.map((item) => [`${item.entityType}:${item.entityId}`, item.title]),
      )
      const contactName = await h.owner
        .selectFrom('contact')
        .select(['first_name', 'last_name'])
        .where('id', '=', visibleContact ?? '')
        .executeTakeFirstOrThrow()
      expect(titles).toEqual({
        [`deal:${visible}`]: visibleTitle,
        [`deal:${foreign}`]: null,
        [`deal:${purged}`]: null,
        [`deal:${merged}`]: null,
        [`contact:${visibleContact}`]: `${contactName.first_name} ${contactName.last_name}`,
        [`contact:${stray.id}`]: null,
        [`organization:${organization.id}`]: null,
        [`organization:${goneOrganization}`]: null,
      })

      // Администратор видит всё: сделка коллеги и организация у него — с названием.
      const asAdmin = await json<UndoProgress>(
        await admin.call(app, 'GET', `/v1/history/undos/${started.undoId}`, { project: projectA }),
      )
      const adminTitle = (id: string) => asAdmin.items.find((item) => item.entityId === id)?.title
      expect(adminTitle(foreign)).toBe(await titleOf(foreign))
      expect(adminTitle(organization.id)).toBe('ТОВ Вигадана')
      expect(adminTitle(purged)).toBeNull()
      expect(adminTitle(merged)).toBeNull()

      // Роль потеряла «смотреть» сделки и контакты — названий нет, хотя охват прежний.
      const blind = structuredClone(own)
      blind.actions.deals = []
      blind.actions.contacts = []
      await h.owner
        .updateTable('role')
        .set({ permissions: JSON.stringify(blind) })
        .where('id', '=', roleId)
        .execute()
      const afterLoss = await json<UndoProgress>(
        await narrow.call(app, 'GET', `/v1/history/undos/${started.undoId}`, { project: projectA }),
      )
      expect(afterLoss.items.map((item) => item.title)).toEqual(afterLoss.items.map(() => null))
    })
  })

  describe('список операций', () => {
    it('операция, закончившаяся больше 30 дней назад, не в списке и не откатывается (409 UNDO_EXPIRED)', async () => {
      const old = await archive(head, 1)
      await h.owner
        .updateTable('bulk_job')
        .set({
          created_at: sql`now() - interval '31 days 1 minute'`,
          finished_at: sql`now() - interval '31 days'`,
        })
        .where('id', '=', old.bulkJobId)
        .execute()
      await expireOperation(old.operationId)

      expect((await list(admin)).map((op) => op.bulkJobId)).not.toContain(old.bulkJobId)
      expect(
        await problem(
          await head.call(app, 'POST', undoPath(old.operationId), { project: projectA }),
          409,
        ),
      ).toBe('UNDO_EXPIRED')
    })

    it('не-администратор видит только свои, администратор — все; новые сверху; курсор', async () => {
      const own = await archive(head, 1)
      const other = await archive(colleague, 1)

      const mine = await list(head, 1)
      expect(mine.every((op) => op.initiatorId === head.id)).toBe(true)
      expect(mine.map((op) => op.id)).toContain(own.operationId)
      expect(mine.map((op) => op.id)).not.toContain(other.operationId)

      const all = await list(admin, 2)
      expect(all.map((op) => op.id)).toEqual(
        expect.arrayContaining([own.operationId, other.operationId]),
      )
      const times = all.map((op) => op.createdAt)
      expect(times).toEqual([...times].sort().reverse())
      expect(new Set(all.map((op) => op.bulkJobId)).size).toBe(all.length)

      expect(
        await problem(
          await admin.call(app, 'GET', '/v1/history/operations?cursor=xyz', { project: projectA }),
          400,
        ),
      ).toBe('INVALID_HISTORY_QUERY')
    })

    it('undoable и причина: можно, уже откачена, откат, истёк срок, без истории, нет права', async () => {
      const fresh = await archive(head, 1)
      const undone = await archive(head, 1)
      const expired = await archive(head, 1)
      const started = await startUndo(head, undone.operationId)
      // Операция истории закончилась 31 день назад, а задача — в списке (за 30 дней).
      await expireOperation(expired.operationId)
      // Операция до выкладки эпика: задача есть, операции истории нет.
      const old = await h.owner
        .insertInto('bulk_job')
        .values({
          project_id: projectA,
          initiator_id: head.id,
          action: 'deals.archive',
          selection: JSON.stringify({ ids: [] }),
          status: 'done',
          total: 0,
          finished_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()

      const byJob = new Map((await list(head)).map((op) => [op.bulkJobId, op]))
      expect(byJob.get(fresh.bulkJobId)).toMatchObject({
        id: fresh.operationId,
        kind: 'bulk',
        action: 'deals.archive',
        initiatorId: head.id,
        status: 'done',
        total: 1,
        undoable: true,
        reason: null,
        undoneBy: null,
      })
      expect(byJob.get(undone.bulkJobId)).toMatchObject({
        undoable: false,
        reason: 'OPERATION_ALREADY_UNDONE',
        undoneBy: started.undoId,
      })
      expect(byJob.get(started.bulkJobId)).toMatchObject({
        id: started.undoId,
        kind: 'undo',
        action: HISTORY_UNDO_ACTION,
        undoOf: undone.operationId,
        undoable: false,
        reason: 'UNDO_NOT_UNDOABLE',
      })
      expect(byJob.get(expired.bulkJobId)).toMatchObject({
        undoable: false,
        reason: 'UNDO_EXPIRED',
      })
      expect(byJob.get(old.id)).toMatchObject({
        id: null,
        undoable: false,
        reason: 'NOTHING_TO_UNDO',
      })

      // Инициатор без права «массовые операции» видит свою операцию, но откатить не может.
      const manager = await h.signIn('user')
      await h.addMember(projectA, manager.id, 'head')
      const own = await archive(manager, 1)
      const managerRole = await h.owner
        .selectFrom('role')
        .select('id')
        .where('project_id', '=', projectA)
        .where('template_key', '=', 'manager')
        .executeTakeFirstOrThrow()
      await h.owner
        .updateTable('project_member')
        .set({ role_id: managerRole.id })
        .where('project_id', '=', projectA)
        .where('user_id', '=', manager.id)
        .execute()
      const managerList = await list(manager)
      expect(managerList.find((op) => op.id === own.operationId)).toMatchObject({
        undoable: false,
        reason: 'UNDO_FORBIDDEN',
      })
    })
  })
})
