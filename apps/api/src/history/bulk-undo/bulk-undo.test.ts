import type { Database } from '@alpi/db'
import { withProject } from '@alpi/db'
import { ROLE_TEMPLATES, type RolePermissions, type UndoReportItem } from '@alpi/shared'
import type { Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import type { BulkJobSummary } from '../../bulk/routes.ts'
import { type BulkJobMessage, failBulkJob, runBulkJob } from '../../bulk/runner.ts'
import { DEAL_BULK_REGISTRY } from '../../deals/bulk.ts'
import { MEMBER_TRANSFER_ACTION, transferMemberRecords } from '../../members/transfer-records.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../../testing/api-harness.ts'
import { createRole } from '../../testing/api-key.ts'
import type { UndoProgress, UndoStartedResponse } from '../routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../undo/action.ts'
import { UNDO_REGISTRY } from './registry.ts'

// Откат массовых операций со сделками (тикет crm-history/04) на настоящем PostgreSQL: операция
// запускается маршрутом /v1/bulk-jobs (или передачей сделок участника), откат — маршрутами
// /v1/history, обе фоновые задачи выполняет исполнитель массовых операций. Инициатор операций —
// руководитель, откатывает — администратор: автор изменений отката отличим от инициатора.
// Названия и имена — выдуманные.
//
// Реестр — общий реестр приложения UNDO_REGISTRY, как в index.ts: действие history.undo
// получает его явно, маршруты — по умолчанию createApp (поле undo не передаётся).

it('общий реестр отката знает поля всех массовых действий сделок и поля отмены изменений ключа', () => {
  expect([...(UNDO_REGISTRY.get('deal')?.fields ?? [])].sort()).toEqual([
    'amount',
    'archivedAt',
    'createdAt',
    'currency',
    'deletedAt',
    'expectedCloseDate',
    'labels',
    'lostAt',
    'lostComment',
    'lostReasonId',
    'lostReasonText',
    'organizationId',
    'ownerId',
    'participants',
    'pipelineId',
    'primaryContactId',
    'stageId',
    'status',
    'title',
    'wonAt',
  ])
  // Только у массовых операций: ключу итог сделки, воронку и метки отмена не возвращает (crm-deals/29).
  expect([...(UNDO_REGISTRY.get('deal')?.bulkFields ?? [])].sort()).toEqual([
    'labels',
    'lostComment',
    'lostReasonId',
    'lostReasonText',
    'pipelineId',
    'status',
  ])
  // Свои поля — по началу имени (тикет crm-history/16).
  expect(UNDO_REGISTRY.get('deal')?.fields.has('custom.city')).toBe(true)
})

interface Pipeline {
  id: string
  stages: string[]
}

describe('откат массовой операции со сделками', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let head: SignedInUser
  let colleague: SignedInUser
  let projectA: string
  let pipelineA: Pipeline
  let actions: BulkActionRegistry
  let app: ReturnType<typeof createApp>
  let counter = 0
  const queued: BulkJobMessage[] = []
  const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
    queued.push(message)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_bulk_undo')
    actions = new Map([
      [MEMBER_TRANSFER_ACTION, transferMemberRecords],
      ...DEAL_BULK_REGISTRY,
      [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)],
    ])
    // Без поля undo: маршруты берут реестр по умолчанию — тот же UNDO_REGISTRY.
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Відкат масових')).id
    pipelineA = await createPipeline(projectA)
    head = await h.signIn('user')
    await h.addMember(projectA, head.id, 'head')
    colleague = await h.signIn('user')
    await h.addMember(projectA, colleague.id, 'head')
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createPipeline(projectId: string): Promise<Pipeline> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `b${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of ['Новий лід', 'Дзвінок', 'Пропозиція'].entries()) {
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
  async function seedDeals(
    count: number,
    options: { ownerId?: string | null; archived?: boolean; pipeline?: Pipeline } = {},
  ): Promise<{ id: string; contactId: string }[]> {
    const pipeline = options.pipeline ?? pipelineA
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
          pipeline_id: pipeline.id,
          stage_id: pipeline.stages[0] ?? '',
          owner_id: options.ownerId === undefined ? head.id : options.ownerId,
          primary_contact_id: contact.id,
          ...(options.archived ? { archived_at: new Date('2026-11-20T10:00:00.000Z') } : {}),
        })),
      )
      .returning(['id', 'primary_contact_id'])
      .execute()
    return rows.map((row) => ({ id: row.id, contactId: row.primary_contact_id ?? '' }))
  }

  /** Сменить роль участника проекта A служебным подключением. */
  async function setRole(userId: string, roleId: string): Promise<void> {
    await h.owner
      .updateTable('project_member')
      .set({ role_id: roleId })
      .where('project_id', '=', projectA)
      .where('user_id', '=', userId)
      .execute()
  }

  /**
   * Откат `operationId` руководителем с изменённой на время отката ролью (права шаблона «керівник»,
   * поправленные `change`); роль потом возвращается.
   */
  async function undoWithHeadRole(
    operationId: string,
    change: (permissions: RolePermissions) => void,
  ): Promise<UndoProgress> {
    const template = ROLE_TEMPLATES.find((t) => t.key === 'head')
    const permissions = structuredClone(template?.permissions) as RolePermissions
    change(permissions)
    const roleId = await createRole(h, projectA, permissions)
    const current = await h.owner
      .selectFrom('project_member')
      .select('role_id')
      .where('project_id', '=', projectA)
      .where('user_id', '=', head.id)
      .executeTakeFirstOrThrow()
    await setRole(head.id, roleId)
    try {
      return await undo(head, operationId)
    } finally {
      await setRole(head.id, current.role_id)
    }
  }

  /** Выполнить поставленную в очередь задачу `bulkJobId` до конца (порции по 4). */
  async function run(bulkJobId: string): Promise<void> {
    const message = queued.find((m) => m.bulkJobId === bulkJobId)
    expect(message, `задача ${bulkJobId} не в очереди`).toBeDefined()
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 4 })
  }

  /** Операция истории массовой операции `bulkJobId`. */
  async function operationOf(bulkJobId: string): Promise<string> {
    const row = await h.owner
      .selectFrom('history_operation')
      .select('id')
      .where('bulk_job_id', '=', bulkJobId)
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Массовая операция `action` над `ids` от имени `who`, выполненная до конца; id её операции. */
  async function bulk(
    who: SignedInUser,
    action: string,
    ids: readonly string[],
    params: Record<string, unknown> = {},
  ): Promise<string> {
    const job = await json<BulkJobSummary>(
      await who.call(app, 'POST', '/v1/bulk-jobs', {
        project: projectA,
        body: { action, selection: { ids }, params },
      }),
      202,
    )
    await run(job.id)
    return operationOf(job.id)
  }

  /** Откат операции `operationId` маршрутом от имени `who`, выполненный до конца; его отчёт. */
  async function undo(who: SignedInUser, operationId: string): Promise<UndoProgress> {
    const started = await json<UndoStartedResponse>(
      await who.call(app, 'POST', `/v1/history/operations/${operationId}/undo`, {
        project: projectA,
      }),
      202,
    )
    await run(started.bulkJobId)
    const progress = await json<UndoProgress>(
      await who.call(app, 'GET', `/v1/history/undos/${started.undoId}?limit=200`, {
        project: projectA,
      }),
    )
    expect(progress).toMatchObject({ id: started.undoId, status: 'done' })
    return progress
  }

  async function deals(ids: readonly string[]) {
    return h.owner
      .selectFrom('deal')
      .select(['id', 'stage_id', 'owner_id', 'archived_at', 'deleted_at'])
      .where('id', 'in', [...ids])
      .orderBy('id')
      .execute()
  }

  /** Строки истории отката `undoId`: сделка, поле и автор. */
  async function undoHistory(undoId: string) {
    return h.owner
      .selectFrom('change_log')
      .select(['entity_id', 'field', 'actor_id'])
      .where('operation_id', '=', undoId)
      .execute()
  }

  /** События `type` по сделкам `ids` от пользователя `actorId`. */
  async function events(type: string, ids: readonly string[], actorId: string) {
    return h.owner
      .selectFrom('webhook_event')
      .select(['entity_id', 'actor_type', 'actor_id'])
      .where('type', '=', type)
      .where('entity_id', 'in', [...ids])
      .where('actor_id', '=', actorId)
      .execute()
  }

  const reverted = (items: UndoReportItem[], field: string) =>
    items.filter((i) => i.field === field && i.outcome === 'reverted').map((i) => i.entityId)

  const sorted = (ids: readonly string[]) => [...ids].sort()

  /** Общие проверки отката 10 сделок: история от автора отката по полю `field` у каждой. */
  async function expectHistory(undoId: string, ids: readonly string[], field: string) {
    const history = await undoHistory(undoId)
    expect(sorted(history.map((r) => r.entity_id))).toEqual(sorted(ids))
    expect(new Set(history.map((r) => `${r.field}:${r.actor_id}`))).toEqual(
      new Set([`${field}:${admin.id}`]),
    )
  }

  describe('каждое действие: 10 сделок → откат → все 10 вернулись', () => {
    it('deals.archive: архив снят, история и deal.unarchived — от того, кто откатил', async () => {
      const ids = (await seedDeals(10)).map((d) => d.id)
      const op = await bulk(head, 'deals.archive', ids)
      expect((await deals(ids)).every((d) => d.archived_at !== null)).toBe(true)

      const report = await undo(admin, op)

      expect((await deals(ids)).every((d) => d.archived_at === null)).toBe(true)
      expect(sorted(reverted(report.items, 'archivedAt'))).toEqual(sorted(ids))
      expect(report.counts.records).toEqual({ reverted: 10, skipped: 0 })
      await expectHistory(report.id, ids, 'archivedAt')
      expect(await events('deal.unarchived', ids, admin.id)).toHaveLength(10)
    })

    it('deals.unarchive: архив поставлен обратно с прежним временем, deal.archived', async () => {
      const ids = (await seedDeals(10, { archived: true })).map((d) => d.id)
      const op = await bulk(head, 'deals.unarchive', ids)
      expect((await deals(ids)).every((d) => d.archived_at === null)).toBe(true)

      const report = await undo(admin, op)

      expect(
        (await deals(ids)).map((d) =>
          d.archived_at ? new Date(d.archived_at).toISOString() : null,
        ),
      ).toEqual(ids.map(() => '2026-11-20T10:00:00.000Z'))
      expect(sorted(reverted(report.items, 'archivedAt'))).toEqual(sorted(ids))
      await expectHistory(report.id, ids, 'archivedAt')
      expect(await events('deal.archived', ids, admin.id)).toHaveLength(10)
    })

    it('deals.stage: прежний этап, deal.stage_changed', async () => {
      const ids = (await seedDeals(10)).map((d) => d.id)
      const op = await bulk(head, 'deals.stage', ids, { stageId: pipelineA.stages[2] })
      expect((await deals(ids)).every((d) => d.stage_id === pipelineA.stages[2])).toBe(true)

      const report = await undo(admin, op)

      expect((await deals(ids)).every((d) => d.stage_id === pipelineA.stages[0])).toBe(true)
      expect(sorted(reverted(report.items, 'stageId'))).toEqual(sorted(ids))
      await expectHistory(report.id, ids, 'stageId')
      expect(await events('deal.stage_changed', ids, admin.id)).toHaveLength(10)
    })

    it('deals.assign: прежний ответственный, deal.owner_changed', async () => {
      const ids = (await seedDeals(10)).map((d) => d.id)
      const op = await bulk(head, 'deals.assign', ids, { ownerId: colleague.id })
      expect((await deals(ids)).every((d) => d.owner_id === colleague.id)).toBe(true)

      const report = await undo(admin, op)

      expect((await deals(ids)).every((d) => d.owner_id === head.id)).toBe(true)
      expect(sorted(reverted(report.items, 'ownerId'))).toEqual(sorted(ids))
      await expectHistory(report.id, ids, 'ownerId')
      expect(await events('deal.owner_changed', ids, admin.id)).toHaveLength(10)
    })

    it('members.transfer (передача записей участника): прежний ответственный, deal.owner_changed', async () => {
      const leaving = await h.signIn('user')
      await h.addMember(projectA, leaving.id, 'manager')
      const ids = (await seedDeals(10, { ownerId: leaving.id })).map((d) => d.id)
      const job = await json<BulkJobSummary>(
        await admin.call(app, 'POST', `/v1/members/${leaving.id}/transfer`, {
          project: projectA,
          body: { kinds: ['deals'], toUserIds: [colleague.id] },
        }),
        202,
      )
      await run(job.id)
      expect((await deals(ids)).every((d) => d.owner_id === colleague.id)).toBe(true)

      const report = await undo(admin, await operationOf(job.id))

      expect((await deals(ids)).every((d) => d.owner_id === leaving.id)).toBe(true)
      expect(sorted(reverted(report.items, 'ownerId'))).toEqual(sorted(ids))
      await expectHistory(report.id, ids, 'ownerId')
      // Передал и отменил администратор: по событию на сделку за каждое.
      expect(await events('deal.owner_changed', ids, admin.id)).toHaveLength(20)
    })

    it('members.transfer: участник уже отключён — сделки всё равно возвращаются ему', async () => {
      const gone = await h.signIn('user')
      await h.addMember(projectA, gone.id, 'manager')
      const ids = (await seedDeals(2, { ownerId: gone.id })).map((d) => d.id)
      const job = await json<BulkJobSummary>(
        await admin.call(app, 'POST', `/v1/members/${gone.id}/transfer`, {
          project: projectA,
          body: { kinds: ['deals'], toUserIds: [colleague.id] },
        }),
        202,
      )
      await run(job.id)
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('project_id', '=', projectA)
        .where('user_id', '=', gone.id)
        .execute()

      const report = await undo(admin, await operationOf(job.id))

      expect((await deals(ids)).every((d) => d.owner_id === gone.id)).toBe(true)
      expect(report.counts.records).toEqual({ reverted: 2, skipped: 0 })
    })

    it('deals.trash: сделки вернулись из корзины, история deletedAt — от того, кто откатил', async () => {
      const ids = (await seedDeals(10)).map((d) => d.id)
      const op = await bulk(head, 'deals.trash', ids)
      expect((await deals(ids)).every((d) => d.deleted_at !== null)).toBe(true)

      const report = await undo(admin, op)

      expect((await deals(ids)).every((d) => d.deleted_at === null)).toBe(true)
      expect(sorted(reverted(report.items, 'deletedAt'))).toEqual(sorted(ids))
      await expectHistory(report.id, ids, 'deletedAt')
      // Корзина и возврат — по событию на сделку от того, кто это сделал, и других нет (тикет
      // crm-integrations-api/32; прежнее «корзина событий не даёт» отменено 2026-12-24, 13.0.5).
      expect(await events('deal.trashed', ids, head.id)).toHaveLength(10)
      expect(await events('deal.restored', ids, admin.id)).toHaveLength(10)
      const any = await h.owner
        .selectFrom('webhook_event')
        .select('type')
        .where('entity_id', 'in', ids)
        .execute()
      expect(any).toHaveLength(20)
    })
  })

  describe('ответственный: права и общая очередь', () => {
    it('прежний ответственный null — сделки вернулись в общую очередь', async () => {
      const ids = (await seedDeals(3, { ownerId: null })).map((d) => d.id)
      const op = await bulk(head, 'deals.assign', ids, { ownerId: colleague.id })

      const report = await undo(admin, op)

      expect((await deals(ids)).every((d) => d.owner_id === null)).toBe(true)
      expect(sorted(reverted(report.items, 'ownerId'))).toEqual(sorted(ids))
      expect(await events('deal.owner_changed', ids, admin.id)).toHaveLength(3)
    })

    it('инициатор без права «передача сделок» откатывает свою передачу — NO_PERMISSION, сделки не тронуты', async () => {
      const ids = (await seedDeals(3)).map((d) => d.id)
      const op = await bulk(head, 'deals.assign', ids, { ownerId: colleague.id })
      // Роль руководителя без «передачи сделок»: «массовые операции» остались — откат запускается.
      const report = await undoWithHeadRole(op, (permissions) => {
        permissions.standalone = permissions.standalone.filter((p) => p !== 'transfer_deals')
      })

      expect((await deals(ids)).every((d) => d.owner_id === colleague.id)).toBe(true)
      expect(report.items).toEqual(
        ids.map(() => expect.objectContaining({ field: null, reason: 'NO_PERMISSION' })),
      )
      expect(report.counts.records).toEqual({ reverted: 0, skipped: 3 })
    })

    it('прежний ответственный вне охвата изменения того, кто откатывает, — NO_PERMISSION', async () => {
      // Сделки коллеги руководитель передал в общую очередь, потом его охват сделок стал «свои»:
      // сделки общей очереди он менять может, а вернуть их коллеге — нет.
      const ids = (await seedDeals(3, { ownerId: colleague.id })).map((d) => d.id)
      const op = await bulk(head, 'deals.assign', ids, { ownerId: null })
      const report = await undoWithHeadRole(op, (permissions) => {
        permissions.scopes.deals = { read: 'own', write: 'own' }
      })

      expect((await deals(ids)).every((d) => d.owner_id === null)).toBe(true)
      expect(report.items).toEqual(
        ids.map(() => expect.objectContaining({ field: null, reason: 'NO_PERMISSION' })),
      )
    })
  })

  describe('этап: без проверки обязательных полей; удалённый этап', () => {
    it('откат на этап с обязательным полем проходит, хотя поле пусто', async () => {
      const pipeline = await createPipeline(projectA)
      const ids = (await seedDeals(3, { pipeline })).map((d) => d.id)
      const op = await bulk(head, 'deals.stage', ids, { stageId: pipeline.stages[1] })
      // После операции поле стало обязательным с первого этапа воронки (и для всех следующих).
      const group = await json<{ id: string }>(
        await admin.call(app, 'POST', '/v1/field-groups', {
          project: projectA,
          body: { entity: 'deal', nameUk: `Група ${++counter}` },
        }),
        201,
      )
      await json(
        await admin.call(app, 'POST', '/v1/fields', {
          project: projectA,
          body: {
            groupId: group.id,
            nameUk: 'Бюджет',
            code: `budget_${++counter}`,
            type: 'text',
            required: {
              mode: 'stages',
              stages: [{ pipelineId: pipeline.id, stageId: pipeline.stages[0] }],
            },
          },
        }),
        201,
      )

      const report = await undo(admin, op)

      expect((await deals(ids)).every((d) => d.stage_id === pipeline.stages[0])).toBe(true)
      expect(sorted(reverted(report.items, 'stageId'))).toEqual(sorted(ids))
    })

    it('прежний этап удалён — сделки пропущены с REFUSED STAGE_DELETED', async () => {
      const pipeline = await createPipeline(projectA)
      const ids = (await seedDeals(2, { pipeline })).map((d) => d.id)
      const op = await bulk(head, 'deals.stage', ids, { stageId: pipeline.stages[1] })
      await h.owner
        .updateTable('stage')
        .set({ deleted_at: new Date() })
        .where('id', '=', pipeline.stages[0] ?? '')
        .execute()

      const report = await undo(admin, op)

      expect((await deals(ids)).every((d) => d.stage_id === pipeline.stages[1])).toBe(true)
      expect(report.items).toEqual(
        ids.map(() =>
          expect.objectContaining({ field: null, reason: 'REFUSED', detail: 'STAGE_DELETED' }),
        ),
      )
    })
  })

  it('снятие архива: у контакта уже есть новая открытая сделка в воронке — вернулись все', async () => {
    const seeded = await seedDeals(10)
    const ids = seeded.map((d) => d.id)
    const op = await bulk(head, 'deals.archive', ids)
    // После архива у контакта первой сделки появилась новая открытая сделка в той же воронке.
    const [twice] = seeded
    await h.owner
      .insertInto('deal')
      .values({
        project_id: projectA,
        title: `Нова угода ${++counter}`,
        pipeline_id: pipelineA.id,
        stage_id: pipelineA.stages[0] ?? '',
        owner_id: head.id,
        primary_contact_id: twice?.contactId ?? '',
      })
      .execute()

    const report = await undo(admin, op)

    expect((await deals(ids)).every((d) => d.archived_at === null)).toBe(true)
    expect(report.counts.records).toEqual({ reverted: 10, skipped: 0 })
  })

  it('восстановление из корзины сделки, окончательно удалённой после операции, — PURGED', async () => {
    const ids = (await seedDeals(10)).map((d) => d.id)
    const op = await bulk(head, 'deals.trash', ids)
    const [purged] = ids
    const res = await admin.call(app, 'DELETE', `/v1/deals/${purged}/permanent`, {
      project: projectA,
    })
    expect(res.status, await res.text()).toBe(204)

    const report = await undo(admin, op)

    expect(report.items.filter((i) => i.entityId === purged)).toEqual([
      expect.objectContaining({ field: null, outcome: 'skipped', reason: 'PURGED' }),
    ])
    const rest = ids.filter((id) => id !== purged)
    expect((await deals(rest)).every((d) => d.deleted_at === null)).toBe(true)
    expect(report.counts.records).toEqual({ reverted: 9, skipped: 1 })
  })

  it('операция, остановленная с ошибкой на половине, откатывает только сделанное', async () => {
    const ids = (await seedDeals(10)).map((d) => d.id)
    const job = await json<BulkJobSummary>(
      await head.call(app, 'POST', '/v1/bulk-jobs', {
        project: projectA,
        body: {
          action: 'deals.stage',
          selection: { ids },
          params: { stageId: pipelineA.stages[1] },
        },
      }),
      202,
    )
    // Одна порция из 5 записей, потом обработчик остановлен, и операция остановлена целиком.
    const stop = new AbortController()
    stop.abort()
    const message = queued.find((m) => m.bulkJobId === job.id) as BulkJobMessage
    await expect(
      runBulkJob(h.appDb, actions, message, { batchSize: 5, signal: stop.signal }),
    ).rejects.toThrow()
    await withProject(h.appDb, projectA, (trx) => failBulkJob(trx, job.id, 'PROCESSING_FAILED'))
    const done = (await deals(ids))
      .filter((d) => d.stage_id === pipelineA.stages[1])
      .map((d) => d.id)
    expect(done).toHaveLength(5)

    const report = await undo(admin, await operationOf(job.id))

    expect((await deals(ids)).every((d) => d.stage_id === pipelineA.stages[0])).toBe(true)
    expect(sorted(report.items.map((i) => i.entityId))).toEqual(sorted(done))
    expect(sorted(reverted(report.items, 'stageId'))).toEqual(sorted(done))
    expect(sorted((await undoHistory(report.id)).map((r) => r.entity_id))).toEqual(sorted(done))
  })
})
