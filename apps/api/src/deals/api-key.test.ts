import { randomUUID } from 'node:crypto'
import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  fullPermissions,
  type ListCount,
  type RolePermissions,
} from '@alpi/shared'
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { entityReader } from '../fields/common.ts'
import { apiKeyAuth, apiKeyRoute } from '../middleware/api-key.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import { projectContext } from '../middleware/project-context.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf, requiredErrors } from '../testing/problem.ts'
import type { DealView } from './store.ts'

// Запросы сделок по ключу API (тикет crm-api/03) на настоящем PostgreSQL, API ходит ролью
// приложения: изоляция проекта, права и охват роли ключа, «передача сделок», ADR 0003,
// обязательные поля, несколько открытых сделок, скрытые поля, автор-ключ в истории, журнале и
// событиях, закрытые для ключа маршруты, описание OpenAPI. Названия и имена — выдуманные.

/** Полные права, кроме того, что меняет `change`. */
function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

interface Pipeline {
  id: string
  stages: string[]
}

describe('запросы сделок по ключу API', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let disabledMember: SignedInUser
  let memberB: SignedInUser
  let projectA: string
  let projectB: string
  let main: Pipeline
  let other: Pipeline
  let pipelineB: Pipeline
  let reason: string
  let archivedReason: string
  let reasonB: string
  let organizationB: string
  let contactB: string
  let dealB: string
  let openGroup: FieldGroupSummary
  let hiddenField: FieldDefinitionSummary
  let readField: FieldDefinitionSummary
  /** Ключи проекта A: все права; без «передачи сделок»; только смотреть; охват «свои»; поля. */
  let full: KeyClient
  let noTransfer: KeyClient
  let viewOnly: KeyClient
  let own: KeyClient
  let limitedFields: KeyClient
  /** Ключ проекта B со всеми правами. */
  let keyB: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createPipeline(projectId: string, stages: string[]): Promise<Pipeline> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `api${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const ids: string[] = []
    for (const [index, name] of stages.entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      ids.push(stage.id)
    }
    return { id, stages: ids }
  }

  async function createReason(projectId: string, archived = false): Promise<string> {
    const n = ++counter
    const group = await h.owner
      .insertInto('lost_reason_group')
      .values({ project_id: projectId, name: `Група ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id } = await h.owner
      .insertInto('lost_reason')
      .values({
        project_id: projectId,
        group_id: group.id,
        name: `Причина ${n}`,
        archived_at: archived ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createContact(projectId = projectA): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Сделка в обход API (как старая запись): по умолчанию — в main на первом этапе, без ответственного. */
  async function seedDeal(
    options: {
      projectId?: string
      pipeline?: Pipeline
      stage?: number
      owner?: string | null
      contact?: string
      status?: 'open' | 'won' | 'lost'
      archived?: boolean
      custom?: Record<string, unknown>
    } = {},
  ): Promise<string> {
    const pipeline = options.pipeline ?? main
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: options.projectId ?? projectA,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stages[options.stage ?? 0] ?? '',
        primary_contact_id: options.contact ?? (await createContact(options.projectId)),
        owner_id: options.owner ?? null,
        status: options.status ?? 'open',
        won_at: options.status === 'won' ? new Date() : null,
        lost_at: options.status === 'lost' ? new Date() : null,
        lost_reason_id: options.status === 'lost' ? reason : null,
        archived_at: options.archived ? new Date() : null,
        custom: JSON.stringify(options.custom ?? {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function dealRow(id: string) {
    return h.owner
      .selectFrom('deal')
      .select(['stage_id', 'pipeline_id', 'status', 'amount', 'owner_id', 'archived_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async function adminCall<T>(path: string, body: unknown, status = 201): Promise<T> {
    return json<T>(await admin.api('POST', `/v1${path}`, { project: projectA, body }), status)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deals_api_key')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    disabledMember = await h.signIn()
    memberB = await h.signIn()
    projectA = (await h.createProject(admin, 'Проєкт А')).id
    projectB = (await h.createProject(admin, 'Проєкт Б')).id
    await h.addMember(projectA, manager.id)
    await h.addMember(projectA, disabledMember.id)
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', projectA)
      .where('user_id', '=', disabledMember.id)
      .execute()
    await h.addMember(projectB, memberB.id)

    main = await createPipeline(projectA, ['Новий', 'Дзвінок', 'Рішення'])
    other = await createPipeline(projectA, ['Інший новий', 'Інше рішення'])
    pipelineB = await createPipeline(projectB, ['Б новий'])
    reason = await createReason(projectA)
    archivedReason = await createReason(projectA, true)
    reasonB = await createReason(projectB)
    contactB = await createContact(projectB)
    organizationB = (
      await h.owner
        .insertInto('organization')
        .values({ project_id: projectB, name: 'Організація Б' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    dealB = await seedDeal({ projectId: projectB, pipeline: pipelineB, owner: memberB.id })

    // Поля сделок проекта A: «budget» — с этапа «Рішення» воронки main, «contract» — при
    // выигрыше в main, «curator» — пользователь; скрытая группа и группа «только чтение».
    openGroup = await adminCall<FieldGroupSummary>('/field-groups', {
      entity: 'deal',
      nameUk: 'Відкрита',
    })
    const field = (group: FieldGroupSummary, code: string, input: Record<string, unknown> = {}) =>
      adminCall<FieldDefinitionSummary>('/fields', {
        groupId: group.id,
        nameUk: `Поле ${code}`,
        code,
        type: 'text',
        ...input,
      })
    await field(openGroup, 'budget', {
      required: { mode: 'stages', stages: [{ pipelineId: main.id, stageId: main.stages[2] }] },
    })
    await field(openGroup, 'contract', {
      required: { mode: 'stages', stages: [{ pipelineId: main.id, stageId: null }] },
    })
    await field(openGroup, 'curator', { type: 'user' })
    const hiddenGroup = await adminCall<FieldGroupSummary>('/field-groups', {
      entity: 'deal',
      nameUk: 'Таємна',
    })
    hiddenField = await field(hiddenGroup, 'secret_note')
    const readGroup = await adminCall<FieldGroupSummary>('/field-groups', {
      entity: 'deal',
      nameUk: 'Лише читання',
    })
    readField = await field(readGroup, 'read_note')

    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, permissions())
    noTransfer = await key(
      projectA,
      permissions((p) => {
        p.standalone = p.standalone.filter((s) => s !== 'transfer_deals')
      }),
    )
    viewOnly = await key(
      projectA,
      permissions((p) => {
        p.actions.deals = ['view']
      }),
    )
    own = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
      }),
    )
    limitedFields = await key(
      projectA,
      permissions((p) => {
        p.fieldGroups = { [hiddenGroup.id]: 'hidden', [readGroup.id]: 'read' }
      }),
    )
    keyB = await key(projectB, permissions())
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('изоляция проектов', () => {
    it('ключ проекта B не читает и не меняет сделку проекта A — 404; список B без сделок A', async () => {
      const dealA = await seedDeal()
      expect((await keyB.api('GET', `/v1/deals/${dealA}`)).status).toBe(404)
      expect(
        (await keyB.api('PATCH', `/v1/deals/${dealA}`, { body: { title: 'Злам' } })).status,
      ).toBe(404)
      for (const [action, body] of [
        ['stage', { stageId: main.stages[1] }],
        ['win', {}],
        ['lose', { lostReasonId: reasonB }],
        ['reopen', {}],
        ['archive', {}],
        ['unarchive', {}],
        ['move', { pipelineId: pipelineB.id }],
        ['owner', { ownerId: null }],
      ] as const) {
        const res = await keyB.api('POST', `/v1/deals/${dealA}/${action}`, { body })
        expect([action, res.status]).toEqual([action, 404])
      }
      const page = await json<{ data: { id: string }[] }>(
        await keyB.api('GET', '/v1/deals?status=any&archived=any&limit=200'),
      )
      expect(page.data.map((d) => d.id)).toEqual([dealB])
      expect(await dealRow(dealA)).toMatchObject({ stage_id: main.stages[0], status: 'open' })
    })

    it('ключ проекта A не ставит этап, воронку, причину, контакт, организацию и ответственного из проекта B', async () => {
      const contact = await createContact()
      const create = (body: Record<string, unknown>) =>
        full.api('POST', '/v1/deals', {
          body: { title: 'Чужі посилання', pipelineId: main.id, contactId: contact, ...body },
        })
      const refused = async (res: Response, status: number, code: string) =>
        expect({ status: res.status, code: (await problemOf(res)).code }).toEqual({ status, code })

      await refused(await create({ pipelineId: pipelineB.id }), 404, 'PIPELINE_NOT_FOUND')
      await refused(await create({ stageId: pipelineB.stages[0] }), 404, 'STAGE_NOT_FOUND')
      await refused(await create({ contactId: contactB }), 404, 'CONTACT_NOT_FOUND')
      await refused(await create({ organizationId: organizationB }), 404, 'ORGANIZATION_NOT_FOUND')
      await refused(await create({ ownerId: memberB.id }), 422, 'OWNER_NOT_MEMBER')

      const deal = await seedDeal()
      const action = (name: string, body: Record<string, unknown>) =>
        full.api('POST', `/v1/deals/${deal}/${name}`, { body })
      await refused(await action('stage', { stageId: pipelineB.stages[0] }), 404, 'STAGE_NOT_FOUND')
      await refused(await action('move', { pipelineId: pipelineB.id }), 404, 'PIPELINE_NOT_FOUND')
      await refused(await action('lose', { lostReasonId: reasonB }), 422, 'LOST_REASON_NOT_FOUND')
      await refused(
        await action('lose', { lostReasonId: archivedReason }),
        422,
        'LOST_REASON_ARCHIVED',
      )
      await refused(await action('owner', { ownerId: memberB.id }), 422, 'OWNER_NOT_MEMBER')
      await refused(
        await full.api('PATCH', `/v1/deals/${deal}`, { body: { organizationId: organizationB } }),
        404,
        'ORGANIZATION_NOT_FOUND',
      )
      expect(await dealRow(deal)).toMatchObject({
        stage_id: main.stages[0],
        pipeline_id: main.id,
        status: 'open',
        owner_id: null,
      })
      expect(
        await h.owner
          .selectFrom('deal')
          .select('id')
          .where('title', '=', 'Чужі посилання')
          .execute(),
      ).toEqual([])
    })
  })

  describe('права и охват роли ключа', () => {
    it('без «сделки: изменять» и «создавать» — 403 на каждое изменяющее действие; читать можно', async () => {
      const deal = await seedDeal()
      expect((await viewOnly.api('GET', `/v1/deals/${deal}`)).status).toBe(200)
      const attempts: [string, Response][] = [
        [
          'create',
          await viewOnly.api('POST', '/v1/deals', {
            body: { title: 'Ні', pipelineId: main.id, contactId: await createContact() },
          }),
        ],
        ['patch', await viewOnly.api('PATCH', `/v1/deals/${deal}`, { body: { amount: 5 } })],
      ]
      for (const [action, body] of [
        ['stage', { stageId: main.stages[1] }],
        ['win', {}],
        ['lose', { lostReasonId: reason }],
        ['reopen', {}],
        ['archive', {}],
        ['unarchive', {}],
        ['move', { pipelineId: other.id }],
        ['owner', { ownerId: manager.id }],
      ] as const) {
        attempts.push([action, await viewOnly.api('POST', `/v1/deals/${deal}/${action}`, { body })])
      }
      for (const [action, res] of attempts) {
        expect([action, res.status, (await problemOf(res)).code]).toEqual([
          action,
          403,
          'PERMISSION_DENIED',
        ])
      }
      expect(await dealRow(deal)).toMatchObject({ stage_id: main.stages[0], status: 'open' })
    })

    it('проигрыш со свободной причиной и комментарием: ключ с правом — 200 и запись в истории от ключа, без права — 403', async () => {
      const deal = await seedDeal()
      const body = { lostReasonText: 'Переїхав за кордон', lostComment: 'Повернеться навесні' }

      const denied = await viewOnly.api('POST', `/v1/deals/${deal}/lose`, { body })
      expect([denied.status, (await problemOf(denied)).code]).toEqual([403, 'PERMISSION_DENIED'])
      expect(await dealRow(deal)).toMatchObject({ status: 'open' })

      const lost = await json<DealView>(await full.api('POST', `/v1/deals/${deal}/lose`, { body }))
      expect(lost).toMatchObject({
        status: 'lost',
        lostReasonId: null,
        lostReasonText: 'Переїхав за кордон',
        lostComment: 'Повернеться навесні',
      })
      expect(await json<DealView>(await full.api('GET', `/v1/deals/${deal}`))).toMatchObject({
        lostReasonText: 'Переїхав за кордон',
        lostComment: 'Повернеться навесні',
      })
      const log = await h.owner
        .selectFrom('change_log')
        .select(['field', 'after', 'actor_id', 'actor_api_key_id'])
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', deal)
        .where('field', 'in', ['lostReasonText', 'lostComment'])
        .orderBy('field')
        .execute()
      expect(log).toEqual([
        {
          field: 'lostComment',
          after: 'Повернеться навесні',
          actor_id: null,
          actor_api_key_id: full.id,
        },
        {
          field: 'lostReasonText',
          after: 'Переїхав за кордон',
          actor_id: null,
          actor_api_key_id: full.id,
        },
      ])

      // Ключ проекта B со всеми правами сделку A не проигрывает.
      const foreign = await keyB.api('POST', `/v1/deals/${deal}/reopen`, { body: {} })
      expect(foreign.status).toBe(404)
      const foreignLose = await keyB.api('POST', `/v1/deals/${deal}/lose`, { body })
      expect(foreignLose.status).toBe(404)
    })

    it('длина причины и комментария — после обрезки пробелов, как у сессии (тикет crm-pipedrive-look/47)', async () => {
      const deal = await seedDeal()
      const lost = await json<DealView>(
        await full.api('POST', `/v1/deals/${deal}/lose`, {
          body: {
            lostReasonText: ` ${'я'.repeat(200)} `,
            lostComment: `\n${'я'.repeat(2000)} `,
          },
        }),
      )
      expect(lost).toMatchObject({
        status: 'lost',
        lostReasonText: 'я'.repeat(200),
        lostComment: 'я'.repeat(2000),
      })
      // Длиннее и после обрезки — 400 INVALID_DEAL с путём к полю, как у сессии.
      for (const [body, path] of [
        [{ lostReasonText: ` ${'я'.repeat(201)} ` }, 'lostReasonText'],
        [{ lostReasonText: 'Дорого', lostComment: ` ${'я'.repeat(2001)}` }, 'lostComment'],
      ] as const) {
        const res = await full.api('POST', `/v1/deals/${deal}/lose`, { body })
        expect([path, res.status, await problemOf(res)]).toEqual([
          path,
          400,
          pathError('INVALID_DEAL', path),
        ])
      }
    })

    it('охват «свои»: ключ видит и меняет только сделки общей очереди', async () => {
      const queue = await seedDeal()
      const owned = await seedDeal({ owner: admin.id })
      const page = await json<{ data: { id: string }[] }>(
        await own.api('GET', `/v1/deals?pipeline=${main.id}&status=any&archived=any&limit=200`),
      )
      const ids = page.data.map((d) => d.id)
      expect(ids).toContain(queue)
      expect(ids).not.toContain(owned)
      expect(page.data.every((d) => (d as { ownerId?: unknown }).ownerId === null)).toBe(true)
      expect((await own.api('GET', `/v1/deals/${owned}`)).status).toBe(404)
      expect(
        (await own.api('POST', `/v1/deals/${owned}/stage`, { body: { stageId: main.stages[1] } }))
          .status,
      ).toBe(404)
      expect(
        (await own.api('POST', `/v1/deals/${queue}/stage`, { body: { stageId: main.stages[1] } }))
          .status,
      ).toBe(200)
      // Ответственного ключ с охватом «свои» назначить не может: его охват — только очередь.
      const assign = await own.api('POST', `/v1/deals/${queue}/owner`, {
        body: { ownerId: manager.id },
      })
      expect(assign.status).toBe(403)
    })

    it('назначить, сменить и снять ответственного — только с «передачей сделок», в том числе на сделке очереди', async () => {
      const queue = await seedDeal()
      const owned = await seedDeal({ owner: admin.id })
      for (const [deal, ownerId] of [
        [queue, manager.id],
        [owned, manager.id],
        [owned, null],
      ] as const) {
        const res = await noTransfer.api('POST', `/v1/deals/${deal}/owner`, { body: { ownerId } })
        expect({ status: res.status, body: await problemOf(res) }).toEqual({
          status: 403,
          body: { code: 'PERMISSION_DENIED' },
        })
      }
      const created = await noTransfer.api('POST', '/v1/deals', {
        body: {
          title: 'З відповідальним',
          pipelineId: main.id,
          contactId: await createContact(),
          ownerId: manager.id,
        },
      })
      expect(created.status).toBe(403)
      expect((await dealRow(queue)).owner_id).toBeNull()
      expect((await dealRow(owned)).owner_id).toBe(admin.id)

      // Без ответственного (по умолчанию у ключа) — сделка в общей очереди, право не нужно.
      const queued = await json<DealView>(
        await noTransfer.api('POST', '/v1/deals', {
          body: { title: 'У черзі', pipelineId: main.id, contactId: await createContact() },
        }),
        201,
      )
      expect(queued.ownerId).toBeNull()

      // С правом: назначить на сделку очереди, сменить, снять; неактивный участник — 422.
      const assigned = await json<DealView>(
        await full.api('POST', `/v1/deals/${queue}/owner`, { body: { ownerId: manager.id } }),
      )
      expect(assigned.ownerId).toBe(manager.id)
      const changed = await json<DealView>(
        await full.api('POST', `/v1/deals/${queue}/owner`, { body: { ownerId: admin.id } }),
      )
      expect(changed.ownerId).toBe(admin.id)
      const removed = await json<DealView>(
        await full.api('POST', `/v1/deals/${queue}/owner`, { body: { ownerId: null } }),
      )
      expect(removed.ownerId).toBeNull()
      const disabled = await full.api('POST', `/v1/deals/${queue}/owner`, {
        body: { ownerId: disabledMember.id },
      })
      expect({ status: disabled.status, body: await problemOf(disabled) }).toEqual({
        status: 422,
        body: { code: 'OWNER_NOT_MEMBER' },
      })
    })
  })

  describe('статус по умолчанию и счётчик у ключа (тикет crm-filters/37)', () => {
    // Решения владельца 2026-12-05 (spec.md, «API»): ключ без status получает все сделки, кроме
    // удалённых, как GET /deals Pipedrive; архивные — по-прежнему по archived (умолчание false);
    // сессия без status — только открытые. GET /v1/deals/count открыт ключу.
    let pipeline: Pipeline
    const ids = { open: '', won: '', lost: '', archived: '', deleted: '', owned: '' }
    const list = (query = '') => `/v1/deals?pipeline=${pipeline.id}&limit=200${query}`
    const count = (query = '') => `/v1/deals/count?pipeline=${pipeline.id}${query}`
    const asAdmin = (path: string) => admin.api('GET', path, { project: projectA })

    async function idsOf(res: Promise<Response>): Promise<string[]> {
      const page = await json<{ data: { id: string }[] }>(await res)
      return page.data.map((d) => d.id).sort()
    }

    async function countOf(res: Promise<Response>): Promise<ListCount> {
      return json<ListCount>(await res)
    }

    beforeAll(async () => {
      pipeline = await createPipeline(projectA, ['Перший'])
      ids.open = await seedDeal({ pipeline })
      ids.won = await seedDeal({ pipeline, status: 'won' })
      ids.lost = await seedDeal({ pipeline, status: 'lost' })
      ids.archived = await seedDeal({ pipeline, status: 'won', archived: true })
      ids.deleted = await seedDeal({ pipeline, status: 'lost' })
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: new Date() })
        .where('id', '=', ids.deleted)
        .execute()
      ids.owned = await seedDeal({ pipeline, owner: manager.id, status: 'won' })
    })

    it('ключ без status — открытые, выигранные и проигранные, без удалённых и архивных; status=open — только открытые; сессия без status — только открытые', async () => {
      const notDeleted = [ids.open, ids.won, ids.lost, ids.owned].sort()
      expect(await idsOf(full.api('GET', list()))).toEqual(notDeleted)
      expect(await idsOf(full.api('GET', list('&status=open')))).toEqual([ids.open])
      expect(await idsOf(full.api('GET', list('&status=won')))).toEqual([ids.won, ids.owned].sort())
      // Архивные — только по archived, удалённые — никогда.
      expect(await idsOf(full.api('GET', list('&archived=any')))).toEqual(
        [...notDeleted, ids.archived].sort(),
      )
      // Сессия (экраны) — как прежде.
      expect(await idsOf(asAdmin(list()))).toEqual([ids.open])
      expect(await idsOf(asAdmin(list('&status=any&archived=false')))).toEqual(notDeleted)
    })

    it('GET /v1/deals/count ключом — 200, число как у выдачи того же запроса; сессия — прежнее умолчание', async () => {
      expect(await countOf(full.api('GET', count()))).toEqual({ count: 4, approximate: false })
      expect(await countOf(full.api('GET', count('&status=open')))).toEqual({
        count: 1,
        approximate: false,
      })
      expect(await countOf(full.api('GET', count('&archived=any')))).toEqual({
        count: 5,
        approximate: false,
      })
      expect(await countOf(asAdmin(count()))).toEqual({ count: 1, approximate: false })
      // Неверный параметр — 400, как у выдачи.
      const bad = await full.api('GET', count('&status=nope'))
      expect(bad.status).toBe(400)
      expect(await problemOf(bad)).toMatchObject({
        code: 'INVALID_DEAL',
        details: { path: 'status' },
      })
    })

    it('счётчик ключа с охватом «свои» — только сделки общей очереди; без «сделки: смотреть» — 403', async () => {
      const queue = [ids.open, ids.won, ids.lost].sort()
      expect(await idsOf(own.api('GET', list()))).toEqual(queue)
      expect(await countOf(own.api('GET', count()))).toEqual({ count: 3, approximate: false })
      const blind = await createApiKey(
        h,
        admin,
        projectA,
        await createRole(
          h,
          projectA,
          permissions((p) => {
            p.actions.deals = []
          }),
        ),
      )
      for (const path of [count(), list()]) {
        const res = await blind.api('GET', path)
        expect([path, res.status, await problemOf(res)]).toEqual([
          path,
          403,
          { code: 'PERMISSION_DENIED' },
        ])
      }
    })

    it('ключ проекта B не считает сделки проекта A; его счётчик равен его выдаче', async () => {
      expect(await countOf(keyB.api('GET', count()))).toEqual({ count: 0, approximate: false })
      const idsB = await idsOf(keyB.api('GET', '/v1/deals?limit=200'))
      expect(idsB).not.toContain(ids.open)
      expect(await countOf(keyB.api('GET', '/v1/deals/count'))).toEqual({
        count: idsB.length,
        approximate: false,
      })
    })
  })

  describe('действия ключом: автор-ключ в истории, журнале и событиях', () => {
    async function keyChanges(entityId: string): Promise<string[]> {
      const rows = await h.owner
        .selectFrom('change_log')
        .select(['field', 'actor_id', 'actor_api_key_id'])
        .where('entity_id', '=', entityId)
        .execute()
      for (const row of rows) {
        expect(row).toMatchObject({ actor_id: null, actor_api_key_id: full.id })
      }
      return rows.map((r) => r.field)
    }

    it('каждое действие из списка проходит по ключу и пишет в change_log автора-ключ, в audit_log — запрос ключа', async () => {
      const created = await json<DealView>(
        await full.api('POST', '/v1/deals', {
          body: {
            title: 'Від автоматизації',
            pipelineId: main.id,
            contact: { firstName: 'Новий клієнт', phones: ['+380671112233'] },
            amount: 100,
            currency: 'UAH',
            custom: { budget: 'великий' },
          },
          headers: { 'Idempotency-Key': randomUUID() },
        }),
        201,
      )
      expect(created).toMatchObject({
        title: 'Від автоматизації',
        stageId: main.stages[0],
        ownerId: null,
        amount: 100,
        currency: 'UAH',
        createdBy: null,
      })
      const id = created.id
      const steps: [string, string, Record<string, unknown>, Record<string, unknown>][] = [
        [
          'PATCH',
          '',
          { title: 'Нова назва', expectedCloseDate: '2026-12-31' },
          { title: 'Нова назва' },
        ],
        ['POST', '/stage', { stageId: main.stages[1] }, { stageId: main.stages[1] }],
        ['POST', '/owner', { ownerId: manager.id }, { ownerId: manager.id }],
        ['POST', '/lose', { lostReasonId: reason }, { status: 'lost', lostReasonId: reason }],
        ['POST', '/reopen', {}, { status: 'open', lostReasonId: null }],
        ['POST', '/archive', {}, { archivedAt: expect.any(String) }],
        ['POST', '/unarchive', {}, { archivedAt: null }],
        [
          'POST',
          '/move',
          { pipelineId: other.id },
          { pipelineId: other.id, stageId: other.stages[0] },
        ],
        ['POST', '/win', {}, { status: 'won' }],
      ]
      for (const [method, path, body, expected] of steps) {
        const res = await full.api(method as 'POST' | 'PATCH', `/v1/deals/${id}${path}`, { body })
        expect([method, path, res.status]).toEqual([method, path, 200])
        expect(await res.json()).toMatchObject(expected)
      }
      expect(new Set(await keyChanges(id))).toEqual(
        new Set([
          'title',
          'expectedCloseDate',
          'stageId',
          'ownerId',
          'status',
          'lostReasonId',
          'lostAt',
          'archivedAt',
          'pipelineId',
          'wonAt',
        ]),
      )

      // Журнал проекта: каждый изменяющий запрос ключа — api_key.request с автором-ключом.
      const audit = await h.owner
        .selectFrom('audit_log')
        .select(['actor_id', 'actor_api_key_id', 'details'])
        .where('action', '=', 'api_key.request')
        .where('actor_api_key_id', '=', full.id)
        .execute()
      const paths = audit.map((a) => (a.details as { path: string }).path)
      for (const path of [
        '',
        '/stage',
        '/owner',
        '/lose',
        '/reopen',
        '/archive',
        '/unarchive',
        '/move',
        '/win',
      ]) {
        expect(paths).toContain(`/v1/deals/${id}${path}`)
      }
      expect(paths).toContain('/v1/deals')
    })

    it('события запроса по ключу называют автором ключ: deal.created, contact.created, deal.stage_changed', async () => {
      const created = await json<DealView>(
        await full.api('POST', '/v1/deals', {
          body: { title: 'Подія', pipelineId: main.id, contact: { firstName: 'Подієвий' } },
        }),
        201,
      )
      await json(
        await full.api('POST', `/v1/deals/${created.id}/stage`, {
          body: { stageId: main.stages[1] },
        }),
      )
      const events = await h.owner
        .selectFrom('webhook_event')
        .select(['type', 'entity_id', 'actor_type', 'actor_id', 'body'])
        .where('entity_id', 'in', [created.id, created.primaryContactId])
        .execute()
      expect(events.map((e) => e.type).sort()).toEqual([
        'contact.created',
        'deal.created',
        'deal.stage_changed',
      ])
      for (const event of events) {
        expect(event).toMatchObject({ actor_type: 'api_key', actor_id: full.id })
        expect((event.body as { data: { actor: unknown } }).data.actor).toEqual({
          type: 'api_key',
          id: full.id,
        })
      }
      // Новый контакт — тоже от ключа: автор в истории, created_by пуст.
      const contact = await h.owner
        .selectFrom('contact')
        .select('created_by')
        .where('id', '=', created.primaryContactId)
        .executeTakeFirstOrThrow()
      expect(contact.created_by).toBeNull()
    })

    it('окончательное удаление, «взять в работу», сумма по товарам, история и PUT — 403 API_KEY_NOT_ALLOWED', async () => {
      const deal = await seedDeal({ status: 'won' })
      const closed: ['GET' | 'POST' | 'PUT' | 'DELETE', string][] = [
        ['DELETE', `/v1/deals/${deal}/permanent`],
        ['POST', `/v1/deals/${deal}/take`],
        ['POST', `/v1/deals/${deal}/apply-products-total`],
        ['GET', `/v1/deals/${deal}/history`],
        ['GET', `/v1/deals/${deal}/timeline`],
        ['PUT', `/v1/deals/${deal}`],
        ['GET', '/v1/deals/owners'],
      ]
      for (const [method, path] of closed) {
        const res = await full.api(method, path, method === 'GET' ? {} : { body: {} })
        expect([method, path, res.status, (await problemOf(res)).code]).toEqual([
          method,
          path,
          403,
          'API_KEY_NOT_ALLOWED',
        ])
      }
      expect(await dealRow(deal)).toMatchObject({ status: 'won', owner_id: null })
    })
  })

  describe('участники, основной контакт и допродажа (тикет crm-integrations-api/30)', () => {
    const refusal = async (res: Response) => ({ status: res.status, ...(await problemOf(res)) })
    const denied = { status: 403, code: 'PERMISSION_DENIED' }

    async function participants(deal: string) {
      return h.owner
        .selectFrom('deal_participant')
        .select(['contact_id', 'role', 'created_by'])
        .where('deal_id', '=', deal)
        .execute()
    }

    const history = (deal: string, field: string) =>
      h.owner
        .selectFrom('change_log')
        .select(['before', 'after', 'actor_id', 'actor_api_key_id'])
        .where('entity_id', '=', deal)
        .where('field', '=', field)
        .orderBy('recorded_at')
        .execute()

    async function upsellPipeline(projectId = projectA): Promise<Pipeline> {
      const current = await h.owner
        .selectFrom('pipeline')
        .innerJoin('stage', 'stage.pipeline_id', 'pipeline.id')
        .select(['pipeline.id', 'stage.id as stage'])
        .where('pipeline.project_id', '=', projectId)
        .where('is_upsell', '=', true)
        .executeTakeFirst()
      if (current) return { id: current.id, stages: [current.stage] }
      const pipeline = await createPipeline(projectId, ['Допродаж'])
      await h.owner
        .updateTable('pipeline')
        .set({ is_upsell: true })
        .where('id', '=', pipeline.id)
        .execute()
      return pipeline
    }

    it('добавить, прочитать, сменить роль и убрать участника; в истории — прежний и новый список от ключа', async () => {
      const deal = await seedDeal()
      const contactId = await createContact()
      const url = `/v1/deals/${deal}/participants`
      const added = await json<DealView>(
        await full.api('POST', url, { body: { contactId, role: 'Бухгалтер' } }),
        201,
      )
      expect(added.participants).toEqual([{ contactId, role: 'Бухгалтер' }])
      const read = await json<DealView>(await full.api('GET', `/v1/deals/${deal}`))
      expect(read.participants).toEqual([{ contactId, role: 'Бухгалтер' }])
      const changed = await json<DealView>(
        await full.api('PUT', `${url}/${contactId}`, { body: { role: null } }),
      )
      expect(changed.participants).toEqual([{ contactId, role: null }])
      expect((await full.api('DELETE', `${url}/${contactId}`)).status).toBe(204)
      expect(await participants(deal)).toEqual([])
      const byKey = { actor_id: null, actor_api_key_id: full.id }
      const [first, second] = [[{ contactId, role: 'Бухгалтер' }], [{ contactId, role: null }]]
      expect(await history(deal, 'participants')).toEqual([
        { ...byKey, before: [], after: first },
        { ...byKey, before: first, after: second },
        { ...byKey, before: second, after: [] },
      ])
    })

    it('отказы участников: уже участник, уже основной, не участник, контакт чужого проекта, лишнее поле', async () => {
      const primary = await createContact()
      const contactId = await createContact()
      const deal = await seedDeal({ contact: primary })
      const url = `/v1/deals/${deal}/participants`
      await json(await full.api('POST', url, { body: { contactId } }), 201)
      const add = async (body: unknown) => refusal(await full.api('POST', url, { body }))
      expect(await add({ contactId })).toMatchObject({ status: 409, code: 'PARTICIPANT_EXISTS' })
      expect(await add({ contactId: primary })).toMatchObject({
        status: 409,
        code: 'CONTACT_IS_PRIMARY',
      })
      expect(await add({ contactId: contactB })).toMatchObject({
        status: 404,
        code: 'CONTACT_NOT_FOUND',
      })
      expect((await add({ contactId, note: 'x' })).status).toBe(400)
      expect(await refusal(await full.api('DELETE', `${url}/${primary}`))).toMatchObject({
        status: 404,
        code: 'PARTICIPANT_NOT_FOUND',
      })
      expect((await participants(deal)).map((p) => p.contact_id)).toEqual([contactId])
    })

    it('допродажа: новая открытая сделка в общей очереди с тем же контактом, исходная не изменилась; автор — ключ', async () => {
      const pipeline = await upsellPipeline()
      const contact = await createContact()
      const source = await seedDeal({ status: 'won', contact, owner: manager.id })
      const before = await dealRow(source)
      const deal = await json<DealView>(
        await full.api('POST', `/v1/deals/${source}/upsell`, { body: { title: 'Допродаж' } }),
        201,
      )
      expect(deal).toMatchObject({
        title: 'Допродаж',
        status: 'open',
        pipelineId: pipeline.id,
        stageId: pipeline.stages[0],
        primaryContactId: contact,
        ownerId: null,
        createdBy: null,
      })
      expect(deal.id).not.toBe(source)
      expect(await dealRow(source)).toEqual(before)
      // Без тела — название из имени клиента.
      const plain = await json<DealView>(await full.api('POST', `/v1/deals/${source}/upsell`), 201)
      expect(plain.title).toContain('допродаж')
      const created = await h.owner
        .selectFrom('webhook_event')
        .select(['type', 'actor_type', 'actor_id'])
        .where('entity_id', '=', deal.id)
        .execute()
      expect(created).toEqual([{ type: 'deal.created', actor_type: 'api_key', actor_id: full.id }])
      // Из открытой и проигранной — так же (тикет crm-deals/32).
      for (const status of ['open', 'lost'] as const) {
        const from = await seedDeal({ status, contact })
        const next = await json<DealView>(await full.api('POST', `/v1/deals/${from}/upsell`), 201)
        expect(next).toMatchObject({ status: 'open', primaryContactId: contact, ownerId: null })
      }
    })

    it('копия: та же воронка, этап и контакт, сделка — в общей очереди; автор — ключ', async () => {
      const contact = await createContact()
      const source = await seedDeal({ contact, owner: null })
      const before = await dealRow(source)
      const copy = await json<DealView & { notCopied: string[] }>(
        await full.api('POST', `/v1/deals/${source}/duplicate`),
        201,
      )
      expect(copy).toMatchObject({
        status: 'open',
        pipelineId: before.pipeline_id,
        stageId: before.stage_id,
        primaryContactId: contact,
        ownerId: null,
        createdBy: null,
        notCopied: [],
      })
      expect(await dealRow(source)).toEqual(before)
      expect(await history(copy.id, 'copiedFromDealId')).toEqual([
        { actor_id: null, actor_api_key_id: full.id, before: null, after: source },
      ])
    })

    it('повтор с тем же Idempotency-Key: второй сделки и второй строки истории нет', async () => {
      await upsellPipeline()
      const contact = await createContact()
      const source = await seedDeal({ status: 'won', contact })
      const contactId = await createContact()
      for (const [path, body] of [
        [`/v1/deals/${source}/upsell`, {}],
        [`/v1/deals/${source}/duplicate`, {}],
        [`/v1/deals/${source}/participants`, { contactId }],
      ] as const) {
        const headers = { 'Idempotency-Key': randomUUID() }
        const first = await json(await full.api('POST', path, { body, headers }), 201)
        const again = await full.api('POST', path, { body, headers })
        expect(again.headers.get('idempotent-replayed')).toBe('true')
        expect(await json(again, 201)).toEqual(first)
      }
      const deals = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('primary_contact_id', '=', contact)
        .execute()
      expect(deals).toHaveLength(3)
      expect(await history(source, 'participants')).toHaveLength(1)
    })

    /** Запросы раздела к сделке `deal` с участником `participant`. */
    const actions = (deal: string, participant: string, contactId: string) =>
      [
        ['POST', `/v1/deals/${deal}/participants`, { contactId }],
        ['PUT', `/v1/deals/${deal}/participants/${participant}`, { role: 'Керівник' }],
        ['DELETE', `/v1/deals/${deal}/participants/${participant}`, undefined],
        ['POST', `/v1/deals/${deal}/upsell`, {}],
        ['POST', `/v1/deals/${deal}/duplicate`, {}],
        ['PATCH', `/v1/deals/${deal}`, { primaryContactId: contactId }],
      ] as const

    it('без права — 403, вне охвата и в чужом проекте — 404, в зеркале — 409; ничего не изменилось', async () => {
      await upsellPipeline()
      const participant = await createContact()
      const deal = await seedDeal({ status: 'won', owner: manager.id })
      await json(
        await full.api('POST', `/v1/deals/${deal}/participants`, {
          body: { contactId: participant },
        }),
        201,
      )
      const people = await participants(deal)
      const contactId = await createContact()
      const before = await json<DealView>(await full.api('GET', `/v1/deals/${deal}`))
      const answers = async (key: KeyClient) => {
        const found: unknown[] = []
        for (const [method, path, body] of actions(deal, participant, contactId)) {
          found.push(await refusal(await key.api(method, path, { body })))
        }
        return found
      }
      expect(await answers(viewOnly)).toEqual(Array(6).fill(denied))
      const missing = Array(6).fill({ status: 404, code: 'DEAL_NOT_FOUND' })
      expect(await answers(own)).toEqual(missing)
      expect(await answers(keyB)).toEqual(missing)
      const setMirror = (pipedrive_mirror: boolean) =>
        h.owner
          .updateTable('project')
          .set({ pipedrive_mirror })
          .where('id', '=', projectA)
          .execute()
      await setMirror(true)
      try {
        const mirror = { status: 409, code: 'PROJECT_MIRROR_READ_ONLY' }
        expect(await answers(full)).toEqual(Array(6).fill(mirror))
      } finally {
        await setMirror(false)
      }
      expect(await participants(deal)).toEqual(people)
      expect(await json(await full.api('GET', `/v1/deals/${deal}`))).toEqual(before)
    })

    it('контакт вне охвата контактов ключа участником не ставится', async () => {
      const narrow = await createApiKey(
        h,
        admin,
        projectA,
        await createRole(
          h,
          projectA,
          permissions((p) => {
            p.scopes.contacts = { read: 'own', write: 'own' }
          }),
        ),
      )
      const contactId = await createContact()
      await h.owner
        .updateTable('contact')
        .set({ owner_id: manager.id })
        .where('id', '=', contactId)
        .execute()
      const deal = await seedDeal()
      const url = `/v1/deals/${deal}/participants`
      expect(await refusal(await narrow.api('POST', url, { body: { contactId } }))).toEqual({
        status: 404,
        code: 'CONTACT_NOT_FOUND',
      })
      expect(await participants(deal)).toEqual([])
    })

    it('скрытая группа полей не видна в ответах и не принимается допродажей', async () => {
      await upsellPipeline()
      const deal = await seedDeal({ status: 'won', custom: { [hiddenField.code]: 'таємниця-30' } })
      const contactId = await createContact()
      const added = await limitedFields.api('POST', `/v1/deals/${deal}/participants`, {
        body: { contactId },
      })
      expect(added.status).toBe(201)
      expect(await added.text()).not.toContain(hiddenField.code)
      expect(
        await refusal(
          await limitedFields.api('POST', `/v1/deals/${deal}/upsell`, {
            body: { custom: { [hiddenField.code]: 'злам' } },
          }),
        ),
      ).toMatchObject({ status: 422, code: 'CUSTOM_FIELD_UNKNOWN' })
    })
  })

  describe('ADR 0003: действие меняет ровно названные поля', () => {
    it('PATCH суммы не меняет этап, статус и ответственного; смена этапа — статус и сумму; выигрыш — этап', async () => {
      const deal = await seedDeal({ owner: manager.id, stage: 1 })
      const patched = await json<DealView>(
        await full.api('PATCH', `/v1/deals/${deal}`, { body: { amount: 990.5 } }),
      )
      expect(patched).toMatchObject({
        amount: 990.5,
        stageId: main.stages[1],
        status: 'open',
        ownerId: manager.id,
      })
      expect(await dealRow(deal)).toMatchObject({
        stage_id: main.stages[1],
        status: 'open',
        owner_id: manager.id,
      })

      const staged = await json<DealView>(
        await full.api('POST', `/v1/deals/${deal}/stage`, { body: { stageId: main.stages[0] } }),
      )
      expect(staged).toMatchObject({ stageId: main.stages[0], status: 'open', amount: 990.5 })

      const won = await json<DealView>(
        await full.api('POST', `/v1/deals/${deal}/win`, {
          body: { custom: { contract: 'так', budget: '1 000' } },
        }),
      )
      expect(won).toMatchObject({ status: 'won', stageId: main.stages[0], amount: 990.5 })
      expect(await dealRow(deal)).toMatchObject({ stage_id: main.stages[0], status: 'won' })
    })

    it('PATCH не меняет этап, статус, ответственного и архив — 400 на эти поля', async () => {
      const deal = await seedDeal()
      for (const body of [
        { stageId: main.stages[1] },
        { status: 'won' },
        { ownerId: manager.id },
        { archivedAt: null },
        { pipelineId: other.id },
      ]) {
        const res = await full.api('PATCH', `/v1/deals/${deal}`, { body })
        const [field = ''] = Object.keys(body)
        expect({ status: res.status, code: (await problemOf(res)).code, field }).toEqual({
          status: 400,
          code: 'INVALID_DEAL',
          field,
        })
      }
      expect(await dealRow(deal)).toMatchObject({
        stage_id: main.stages[0],
        status: 'open',
        owner_id: null,
        archived_at: null,
      })
    })
  })

  describe('обязательные поля по ключу', () => {
    it('смена этапа и выигрыш с пустым обязательным полем — 422 со списком в errors, сделка на месте; со значением в том же запросе — проходит', async () => {
      const deal = await seedDeal({ stage: 1 })
      const toStage = await full.api('POST', `/v1/deals/${deal}/stage`, {
        body: { stageId: main.stages[2] },
      })
      expect(toStage.status).toBe(422)
      const stageProblem = await problemOf(toStage)
      expect(stageProblem.code).toBe('STAGE_REQUIREMENTS_MISSING')
      expect(stageProblem.errors).toEqual(requiredErrors('budget'))

      const win = await full.api('POST', `/v1/deals/${deal}/win`, { body: {} })
      expect(win.status).toBe(422)
      const winProblem = await problemOf(win)
      expect(winProblem.code).toBe('STAGE_REQUIREMENTS_MISSING')
      expect(winProblem.errors).toEqual(expect.arrayContaining(requiredErrors('contract')))
      expect(await dealRow(deal)).toMatchObject({ stage_id: main.stages[1], status: 'open' })

      const staged = await json<DealView>(
        await full.api('POST', `/v1/deals/${deal}/stage`, {
          body: { stageId: main.stages[2], custom: { budget: '10 000' } },
        }),
      )
      expect(staged).toMatchObject({ stageId: main.stages[2], custom: { budget: '10 000' } })
      const won = await json<DealView>(
        await full.api('POST', `/v1/deals/${deal}/win`, { body: { custom: { contract: 'Д-1' } } }),
      )
      expect(won).toMatchObject({ status: 'won', custom: { budget: '10 000', contract: 'Д-1' } })
    })

    it('создание сразу на этапе и перенос в воронку с пустым обязательным полем — 422', async () => {
      const create = await full.api('POST', '/v1/deals', {
        body: {
          title: 'Одразу на рішення',
          pipelineId: main.id,
          stageId: main.stages[2],
          contactId: await createContact(),
        },
      })
      expect(create.status).toBe(422)
      expect((await problemOf(create)).errors).toEqual(requiredErrors('budget'))

      const deal = await seedDeal({ pipeline: other })
      const move = await full.api('POST', `/v1/deals/${deal}/move`, {
        body: { pipelineId: main.id, stageId: main.stages[2] },
      })
      expect(move.status).toBe(422)
      expect((await problemOf(move)).errors).toEqual(requiredErrors('budget'))
      expect(await dealRow(deal)).toMatchObject({ pipeline_id: other.id })
    })
  })

  it('создание, повторное открытие, перенос и возврат из архива при открытой сделке в воронке проходят', async () => {
    const contact = await createContact()
    await seedDeal({ contact, owner: admin.id })
    const lost = await seedDeal({ contact, status: 'lost' })
    const archived = await seedDeal({ contact, archived: true })
    const elsewhere = await seedDeal({ contact, pipeline: other })

    const attempts: [string, Response, number][] = [
      [
        'create',
        await full.api('POST', '/v1/deals', {
          body: { title: 'Друга', pipelineId: main.id, contactId: contact },
        }),
        201,
      ],
      ['reopen', await full.api('POST', `/v1/deals/${lost}/reopen`, { body: {} }), 200],
      [
        'move',
        await full.api('POST', `/v1/deals/${elsewhere}/move`, { body: { pipelineId: main.id } }),
        200,
      ],
      ['unarchive', await full.api('POST', `/v1/deals/${archived}/unarchive`, { body: {} }), 200],
    ]
    for (const [action, res, status] of attempts) {
      expect([action, res.status]).toEqual([action, status])
      expect(await res.json()).toMatchObject({
        status: 'open',
        pipelineId: main.id,
        archivedAt: null,
      })
    }
  })

  describe('пользовательские поля по ключу', () => {
    it('скрытая группа: ни кода, ни значения в ответе сделки и списка; запись — 422 как неизвестный код', async () => {
      const deal = await seedDeal({
        custom: {
          [hiddenField.code]: 'таємниця-42',
          [readField.code]: 'видно',
          budget: 'відкрито',
        },
      })
      const one = await limitedFields.api('GET', `/v1/deals/${deal}`)
      const text = await one.text()
      expect(one.status).toBe(200)
      expect(text).not.toContain(hiddenField.code)
      expect(text).not.toContain('таємниця-42')
      expect((JSON.parse(text) as DealView).custom).toEqual({
        [readField.code]: 'видно',
        budget: 'відкрито',
      })
      const list = await limitedFields.api(
        'GET',
        `/v1/deals?pipeline=${main.id}&status=any&archived=any&limit=200`,
      )
      const listText = await list.text()
      expect(list.status).toBe(200)
      expect(listText).toContain(deal)
      expect(listText).not.toContain(hiddenField.code)
      expect(listText).not.toContain('таємниця-42')

      const hidden = await limitedFields.api('PATCH', `/v1/deals/${deal}`, {
        body: { custom: { [hiddenField.code]: 'злам' } },
      })
      expect({ status: hidden.status, body: await problemOf(hidden) }).toEqual({
        status: 422,
        body: { code: 'CUSTOM_FIELD_UNKNOWN', details: { field: hiddenField.code } },
      })
      const readOnly = await limitedFields.api('PATCH', `/v1/deals/${deal}`, {
        body: { custom: { [readField.code]: 'інакше' } },
      })
      expect(readOnly.status).toBe(403)
    })

    it('«я» в filter= для ключа — 400, а не пустое значение: системное поле и поле-пользователь', async () => {
      for (const condition of [
        { field: 'owner', op: 'eq', value: 'me' },
        { field: 'owner', op: 'neq', value: 'me' },
        { field: 'custom.curator', op: 'in', value: [manager.id, 'me'] },
        { field: 'custom.curator', op: 'neq', value: 'me' },
      ]) {
        const filter = encodeURIComponent(JSON.stringify({ and: [condition] }))
        const res = await full.api('GET', `/v1/deals?filter=${filter}`)
        expect({ condition, status: res.status, code: (await problemOf(res)).code }).toEqual({
          condition,
          status: 400,
          code: 'INVALID_DEAL',
        })
      }
      // Пользователю «я» по-прежнему доступно.
      const filter = encodeURIComponent(
        JSON.stringify({ and: [{ field: 'owner', op: 'eq', value: 'me' }] }),
      )
      expect(
        (await admin.api('GET', `/v1/deals?filter=${filter}`, { project: projectA })).status,
      ).toBe(200)
    })

    it('entityReader читает роль ключа, а не сессию', async () => {
      const app = new Hono<PermissionsEnv>()
        .use('*', apiKeyAuth(h.appDb, h.auth))
        .use('*', projectContext(h.appDb))
        .get('/probe', apiKeyRoute, async (c) => {
          const permissions = await entityReader(c, 'deal')
          return c.json({ visible: permissions !== null })
        })
      const res = await full.call(app, 'GET', '/probe')
      expect(await json(res)).toEqual({ visible: true })
      const blind = await createApiKey(
        h,
        admin,
        projectA,
        await createRole(
          h,
          projectA,
          permissions((p) => {
            p.actions.deals = []
          }),
        ),
      )
      expect(await json(await blind.call(app, 'GET', '/probe'))).toEqual({ visible: false })
    })
  })

  describe('правка заметки ключом — прежний текст в истории (тикет crm-history/12)', () => {
    const noteHistory = (id: string) =>
      h.owner
        .selectFrom('change_log')
        .select(['field', 'before', 'after', 'actor_id', 'actor_api_key_id', 'operation_id'])
        .where('entity_type', '=', 'note')
        .where('entity_id', '=', id)
        .execute()

    it('ключ правит текст своей заметки — строка `text` «прежний → новый», автор — ключ, операция — этот запрос ключа; строки `updatedAt` нет', async () => {
      const deal = await seedDeal()
      const note = await json<{ id: string }>(
        await full.api('POST', `/v1/deals/${deal}/notes`, { body: { text: 'Перший текст' } }),
        201,
      )
      const res = await full.api('PATCH', `/v1/deals/${deal}/notes/${note.id}`, {
        body: { text: 'Другий текст' },
      })
      expect(await json<{ text: string }>(res)).toMatchObject({ text: 'Другий текст' })

      const rows = await noteHistory(note.id)
      expect(rows).toEqual([
        {
          field: 'text',
          before: 'Перший текст',
          after: 'Другий текст',
          actor_id: null,
          actor_api_key_id: full.id,
          operation_id: expect.any(String),
        },
      ])
      const operation = await h.owner
        .selectFrom('history_operation')
        .select(['kind', 'api_key_id', 'actor_id'])
        .where('id', '=', rows[0]?.operation_id ?? '')
        .executeTakeFirstOrThrow()
      expect(operation).toEqual({ kind: 'api_key_request', api_key_id: full.id, actor_id: null })
      // Создание заметки — другая операция того же ключа.
      const created = await h.owner
        .selectFrom('history_operation_created')
        .select('operation_id')
        .where('entity_type', '=', 'note')
        .where('entity_id', '=', note.id)
        .executeTakeFirstOrThrow()
      expect(created.operation_id).not.toBe(rows[0]?.operation_id)
    })

    it('правка заметки человеком — тоже в истории, автор — человек, операции ключа нет (тикет crm-deals/30)', async () => {
      const deal = await seedDeal()
      const note = await json<{ id: string }>(
        await admin.api('POST', `/v1/deals/${deal}/notes`, {
          project: projectA,
          body: { text: 'Від людини' },
        }),
        201,
      )
      for (const method of ['PATCH', 'PUT'] as const) {
        const res = await admin.api(method, `/v1/deals/${deal}/notes/${note.id}`, {
          project: projectA,
          body: { text: `Переписано ${method}` },
        })
        expect(res.status, await res.text()).toBe(200)
      }
      const byAdmin = {
        field: 'text',
        actor_id: admin.id,
        actor_api_key_id: null,
        operation_id: null,
      }
      const rows = await noteHistory(note.id)
      expect(rows).toHaveLength(2)
      expect(rows).toEqual(
        expect.arrayContaining([
          { ...byAdmin, before: 'Від людини', after: 'Переписано PATCH' },
          { ...byAdmin, before: 'Переписано PATCH', after: 'Переписано PUT' },
        ]),
      )
    })
  })

  describe('описание OpenAPI', () => {
    const OPEN_DEAL_ROUTES = [
      'get /deals',
      'get /deals/count',
      'post /deals',
      'get /deals/{id}',
      'patch /deals/{id}',
      'post /deals/{id}/stage',
      'post /deals/{id}/owner',
      'post /deals/{id}/win',
      'post /deals/{id}/lose',
      'post /deals/{id}/reopen',
      'post /deals/{id}/archive',
      'post /deals/{id}/unarchive',
      'post /deals/{id}/move',
      // Дни сделки на этапах (тикет crm-pipedrive-look/34): только чтение.
      'get /deals/{id}/stage-entries',
      // Непринятые значения Pipedrive (тикет crm-pipedrive-sync/45): только чтение.
      'get /deals/{id}/from-pipedrive',
      // Метки на сделке по одной (тикет crm-pipedrive-look/42).
      'put /deals/{id}/labels/{labelId}',
      'delete /deals/{id}/labels/{labelId}',
      // Корзина, участники и допродажа (тикет crm-integrations-api/30).
      'delete /deals/{id}',
      'post /deals/{id}/restore',
      'post /deals/{id}/upsell',
      // Копия сделки (тикет crm-deals/32).
      'post /deals/{id}/duplicate',
      'post /deals/{id}/participants',
      'put /deals/{id}/participants/{contactId}',
      'delete /deals/{id}/participants/{contactId}',
    ]

    it('содержит все маршруты сделок, открытые ключу, с примерами, и только их', async () => {
      const app = createApp({ auth: h.auth, db: h.appDb })
      type Operation = {
        requestBody?: { content: Record<string, { example?: unknown }> }
        responses: Record<string, { content?: Record<string, { example?: unknown }> }>
      }
      const doc = await json<{ paths: Record<string, Record<string, Operation>> }>(
        await app.request('http://localhost/v1/openapi.json'),
      )
      const routes: string[] = []
      for (const [path, methods] of Object.entries(doc.paths)) {
        // Заметки сделки открыл тикет crm-api/04: их проверяет contacts/api-key.test.ts;
        // регистрации сделки (тикет crm-intake/09) — registrations/registrations.test.ts;
        // строки товаров (тикет crm-integrations-api/02) — lines-api-key.test.ts.
        if (
          !path.startsWith('/deals') ||
          path.includes('/notes') ||
          // Файлы (тикет crm-integrations-api/30) — files/openapi.ts, contacts/api-key.test.ts.
          path.includes('/files') ||
          path.includes('/registrations') ||
          path.includes('/products')
        )
          continue
        for (const [method, operation] of Object.entries(methods)) {
          routes.push(`${method} ${path}`)
          // Удаление отвечает 204 без тела.
          if ('204' in operation.responses) continue
          const success = operation.responses['200'] ?? operation.responses['201']
          expect([method, path, success?.content?.['application/json']?.example]).toEqual([
            method,
            path,
            expect.anything(),
          ])
          if (operation.requestBody) {
            expect([
              method,
              path,
              operation.requestBody.content['application/json']?.example,
            ]).toEqual([method, path, expect.anything()])
          }
        }
      }
      expect(routes.sort()).toEqual([...OPEN_DEAL_ROUTES].sort())
    })

    // Замечания владельца после ручной приёмки (тикет crm-build/16, пункты 3 и 4): описание
    // говорит то, что API делает.
    type Described = {
      description?: string
      requestBody?: {
        content: Record<
          string,
          { schema: { properties: Record<string, { description?: string }> } }
        >
      }
    }
    async function document() {
      const app = createApp({ auth: h.auth, db: h.appDb })
      return json<{
        info: { description: string }
        paths: Record<string, Record<string, Described>>
      }>(await app.request('http://localhost/v1/openapi.json'))
    }

    it('status у /deals и /deals/count: описание говорит, что у ключа умолчание any — все, кроме удалённых (тикет crm-filters/37)', async () => {
      const app = createApp({ auth: h.auth, db: h.appDb })
      type Operation = { parameters?: { name: string; description?: string }[] }
      const doc = await json<{ paths: Record<string, Record<string, Operation>> }>(
        await app.request('http://localhost/v1/openapi.json'),
      )
      for (const path of ['/deals', '/deals/count']) {
        const operation = doc.paths[path]?.get
        const status = operation?.parameters?.find((p) => p.name === 'status')?.description
        expect([path, status]).toEqual([path, expect.stringMatching(/ключа[^.]*any/)])
        expect([path, status]).toEqual([path, expect.stringMatching(/удал/i)])
        expect(operation?.parameters?.map((p) => p.name)).toContain('filter_id')
      }
    })

    it('amount в PATCH /deals/{id} — только число: так сказано в описании, строка — 400', async () => {
      const doc = await document()
      const amount =
        doc.paths['/deals/{id}']?.patch?.requestBody?.content['application/json']?.schema.properties
          .amount
      expect(amount?.description).toMatch(/числом/)
      expect(amount?.description).toContain('"1500.00"')
      expect(amount?.description).toContain('400')

      const deal = await seedDeal()
      const res = await full.api('PATCH', `/v1/deals/${deal}`, { body: { amount: '1500.00' } })
      expect(res.status).toBe(400)
    })

    it('заметки ключом — POST /deals/{id}/notes; POST /v1/notes ключом — 403 API_KEY_NOT_ALLOWED', async () => {
      const doc = await document()
      const create = doc.paths['/deals/{id}/notes']?.post?.description ?? ''
      expect(create).toContain('POST /v1/notes')
      expect(create).toContain('API_KEY_NOT_ALLOWED')
      expect(doc.info.description).toContain('POST /v1/notes')
      expect(doc.info.description).toContain('API_KEY_NOT_ALLOWED')
      expect(doc.info.description).toContain('POST /v1/deals/{id}/notes')

      const res = await full.api('POST', '/v1/notes', { body: { text: 'Передзвонити' } })
      expect([res.status, (await problemOf(res)).code]).toEqual([403, 'API_KEY_NOT_ALLOWED'])
    })
  })
})
