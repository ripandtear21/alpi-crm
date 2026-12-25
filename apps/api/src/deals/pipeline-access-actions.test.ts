import { randomUUID } from 'node:crypto'
import {
  fullPermissions,
  type IntakeSourceWithKey,
  type MemberListEntry,
  type PipelineAccess,
  ROLE_TEMPLATES,
  type RolePermissions,
  type RoleSummary,
} from '@alpi/shared'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Ctx } from '../contacts/http.ts'
import { closedRefs } from '../filters/closed-refs.ts'
import type { HistoryOperationsPage, UndoStartedResponse } from '../history/routes.ts'
import { MEMBER_TRANSFER_ACTION, transferMemberRecords } from '../members/transfer-records.ts'
import { requestPipelines } from '../middleware/permissions.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { problemOf } from '../testing/problem.ts'
import { DEAL_BULK_ACTIONS, DEAL_BULK_REGISTRY } from './bulk.ts'

// Доступ роли к воронкам (тикет crm-build/33): настройка роли и действия — перенос, допродажа,
// массовые операции, передача записей, задача, контакт, ключ API, уведомления, несколько проектов.
// Все маршруты разом — deals/pipeline-access.test.ts. Данные выдуманные.

interface DealAnswer {
  id: string
  pipelineId: string
  ownerId: string | null
  warnings?: string[]
}

describe('доступ роли к воронкам: настройка и действия', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Охват «все», роль меняет каждый тест. */
  let chief: SignedInUser
  /** Менеджер: «свои» сделки. */
  let manager: SignedInUser
  let project: string
  let roles: { chief: string; manager: string }
  let open: { id: string; stage: string }
  let closed: { id: string; stage: string; other: string }
  let taskType: string
  let bulk: ReturnType<typeof bulkOperations>
  let counter = 0

  async function json<T>(answer: Response | Promise<Response>, status = 200): Promise<T> {
    const res = await answer
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const call = (
    user: Pick<SignedInUser, 'api'>,
    method: Method,
    path: string,
    body?: unknown,
    projectId = project,
  ) => user.api(method, path, { project: projectId, ...(body === undefined ? {} : { body }) })
  const make = <T = { id: string }>(path: string, body: unknown, projectId = project) =>
    json<T>(call(admin, 'POST', path, body, projectId), 201)
  const refusal = async (res: Response) => [res.status, (await problemOf(res)).code]
  /** Маршруты вне `/v1` отвечают одним `code`, без общей части RFC 9457. */
  const roleRefusal = async (res: Response) => [
    res.status,
    ((await res.json()) as { code: string }).code,
  ]

  const managerPermissions = () => {
    const template = ROLE_TEMPLATES.find((t) => t.key === 'manager')
    if (!template) throw new Error('нет шаблона менеджера')
    return structuredClone(template.permissions)
  }

  const setPermissions = (roleId: string, permissions: unknown) =>
    h.owner
      .updateTable('role')
      .set({ permissions: JSON.stringify(permissions) })
      .where('id', '=', roleId)
      .execute()

  async function setPipelines(chiefPipelines: PipelineAccess, managerPipelines = chiefPipelines) {
    await setPermissions(roles.chief, { ...fullPermissions(), pipelines: chiefPipelines })
    await setPermissions(roles.manager, { ...managerPermissions(), pipelines: managerPipelines })
  }

  async function join(user: SignedInUser, projectId: string, permissions: RolePermissions) {
    const roleId = await createRole(h, projectId, permissions)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: projectId, user_id: user.id, role_id: roleId })
      .execute()
    return roleId
  }

  async function pipelineOf(name: string, projectId = project) {
    const { id } = await make('/v1/pipelines', { name, code: `act${++counter}` }, projectId)
    const stage = await make(`/v1/pipelines/${id}/stages`, { name: 'Перший' }, projectId)
    const other = await make(`/v1/pipelines/${id}/stages`, { name: 'Другий' }, projectId)
    return { id, stage: stage.id, other: other.id }
  }

  const contactOf = async (more: Record<string, unknown> = {}) =>
    (await make('/v1/contacts', { firstName: `Клієнт ${++counter}`, ...more })).id

  const dealOf = async (pipelineId: string, more: Record<string, unknown> = {}) =>
    (
      await make<DealAnswer>('/v1/deals', {
        title: `Угода ${++counter}`,
        pipelineId,
        contactId: await contactOf(),
        ownerId: manager.id,
        ...more,
      })
    ).id

  const dealRow = (id: string) =>
    h.owner
      .selectFrom('deal')
      .select(['pipeline_id', 'stage_id', 'owner_id', 'archived_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()

  const listed = async (user: Pick<SignedInUser, 'api'>, projectId = project) =>
    (
      await json<{ data: { id: string }[] }>(
        call(user, 'GET', '/v1/deals?limit=100', undefined, projectId),
      )
    ).data.map((deal) => deal.id)

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_pipeline_actions')
    admin = await h.signIn('owner')
    chief = await h.signIn()
    manager = await h.signIn()
    project = (await h.createProject(admin, 'Воронки ролей: дії')).id
    open = await pipelineOf('Відкрита')
    closed = await pipelineOf('Закрита')
    roles = {
      chief: await join(chief, project, fullPermissions()),
      manager: await join(manager, project, managerPermissions()),
    }
    const type = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', project)
      .executeTakeFirstOrThrow()
    taskType = type.id
    bulk = bulkOperations(
      h,
      [...DEAL_BULK_REGISTRY, [MEMBER_TRANSFER_ACTION, transferMemberRecords] as const],
      project,
    )
  })

  beforeEach(() => setPipelines([open.id]))

  afterAll(async () => {
    await h?.stop()
  })

  describe('настройка роли', () => {
    it('роль со старыми данными, без ключа `pipelines`, видит все воронки', async () => {
      const deal = await dealOf(closed.id)
      expect((await call(chief, 'GET', `/v1/deals/${deal}`)).status).toBe(404)
      const { pipelines: _none, ...old } = fullPermissions()
      await setPermissions(roles.chief, old)
      // Со следующего запроса: права читаются из базы каждый раз.
      expect((await call(chief, 'GET', `/v1/deals/${deal}`)).status).toBe(200)
      expect(await listed(chief)).toContain(deal)
      const list = await json<RoleSummary[]>(call(admin, 'GET', '/roles'))
      expect(list.find((role) => role.id === roles.chief)?.permissions.pipelines).toBe('all')
    })

    it('новой воронки роль со списком не видит, пока её не отметят', async () => {
      const added = await pipelineOf('Нова')
      const names = async () =>
        (await json<{ id: string }[]>(call(chief, 'GET', '/v1/pipelines'))).map((p) => p.id)
      expect(await names()).toEqual([open.id])
      const permissions = { ...fullPermissions(), pipelines: [open.id, added.id] }
      await json(call(admin, 'PUT', `/roles/${roles.chief}`, { permissions }))
      expect(await names()).toEqual([open.id, added.id])
    })

    it('список — хотя бы одна воронка этого проекта; запрос без него прежний не меняет', async () => {
      const put = (permissions: unknown) =>
        call(admin, 'PUT', `/roles/${roles.manager}`, { permissions })
      expect(await roleRefusal(await put({ ...managerPermissions(), pipelines: [] }))).toEqual([
        400,
        'INVALID_ROLE',
      ])
      expect(
        await roleRefusal(await put({ ...managerPermissions(), pipelines: [randomUUID()] })),
      ).toEqual([422, 'PIPELINE_NOT_FOUND'])
      const { pipelines: _none, ...rest } = managerPermissions()
      const saved = await json<RoleSummary>(put(rest))
      expect(saved.permissions.pipelines).toEqual([open.id])
    })

    it('закрытую себе воронку роль не откроет ни себе, ни другой роли; убрать может', async () => {
      const put = (roleId: string, pipelines: PipelineAccess) =>
        call(chief, 'PUT', `/roles/${roleId}`, {
          permissions: { ...managerPermissions(), pipelines },
        })
      expect(await roleRefusal(await put(roles.chief, 'all'))).toEqual([403, 'OWN_ROLE'])
      for (const wider of ['all', [open.id, closed.id]] as const) {
        expect(
          await roleRefusal(await put(roles.manager, wider === 'all' ? 'all' : [...wider])),
        ).toEqual([403, 'EXCEEDS_OWN_PERMISSIONS'])
      }
      await setPipelines([open.id], [open.id, closed.id])
      await json(put(roles.manager, [open.id, closed.id]))
      await json(put(roles.manager, [open.id]))
    })
  })

  it('роли нет — ни одной воронки, а не «все»', async () => {
    const deal = await dealOf(open.id)
    const values: Record<string, unknown> = {
      actor: { type: 'user', userId: `nobody-${randomUUID()}` },
      db: h.owner,
    }
    const noRole = { get: (name: string) => values[name], set: () => {} } as unknown as Ctx
    expect(await requestPipelines(noRole)).toEqual([])
    const refs = await closedRefs(noRole, [
      {
        and: [
          { field: 'pipeline', op: 'eq', value: open.id },
          { field: 'stage', op: 'eq', value: open.stage },
          { field: 'deal', op: 'eq', value: deal },
        ],
      },
    ])
    expect([...refs].sort()).toEqual([open.id, open.stage, deal].sort())
  })

  it('поле: те же воронки в другом порядке — не правка чужого', async () => {
    const second = await pipelineOf('Відкрита друга')
    await setPipelines([open.id, second.id])
    const group = await make('/v1/field-groups', {
      entity: 'deal',
      nameUk: 'Група',
      nameRu: 'Группа',
    })
    const field = await make('/v1/fields', {
      groupId: group.id,
      type: 'text',
      nameUk: 'Бюджет',
      nameRu: 'Бюджет',
      pipelines: [open.id, second.id, closed.id],
      required: {
        mode: 'stages',
        stages: [open, second, closed].map(({ id, stage }) => ({ pipelineId: id, stageId: stage })),
      },
    })
    const path = `/v1/fields/${field.id}`
    const before = await json<Record<string, unknown>>(call(admin, 'GET', path))
    const stages = [second, open].map(({ id, stage }) => ({ pipelineId: id, stageId: stage }))
    const same = { pipelines: [second.id, open.id], required: { mode: 'stages', stages } }
    expect(await json(call(chief, 'PUT', path, { nameUk: 'Кошторис', ...same }))).toMatchObject({
      nameUk: 'Кошторис',
    })
    expect(await json(call(admin, 'GET', path))).toEqual({ ...before, nameUk: 'Кошторис' })
    // Список короче — уже правка, а целиком поле роль не видит.
    expect(await refusal(await call(chief, 'PUT', path, { pipelines: [open.id] }))).toEqual([
      403,
      'EXCEEDS_OWN_PERMISSIONS',
    ])
    // Дальше сделки создаются без этого поля.
    await json(call(admin, 'PUT', path, { required: { mode: 'none' } }))
  })

  it('журнал: запрос ключа о закрытой сделке скрыт, как бы ни прислали её id', async () => {
    const deal = await dealOf(closed.id)
    const key = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, fullPermissions()),
    )
    const sent = await key.api('PATCH', `/v1/deals/${deal.toUpperCase()}`, { body: { amount: 7 } })
    expect(sent.status).toBe(200)
    const log = async (user: SignedInUser) =>
      (
        await (await call(user, 'GET', '/audit?limit=100&action=api_key.request')).text()
      ).toLowerCase()
    expect(await log(admin)).toContain(deal)
    expect(await log(chief)).not.toContain(deal)
  })

  it('отмена операции: ответ запуска — как предпросмотр, без закрытых; итог операции везде один', async () => {
    const [visible, moved] = [await dealOf(open.id), await dealOf(open.id)]
    const job = await bulk.bulk(chief, DEAL_BULK_ACTIONS.archive, [visible, moved])
    expect(job.errors).toEqual([])
    // Сделка ушла в закрытую воронку уже после операции.
    await json(call(admin, 'POST', `/v1/deals/${moved}/move`, { pipelineId: closed.id }))
    const path = `/v1/history/operations/${await bulk.operationOf(job.id)}/undo`
    const ask = <T>(address: string, status: number) =>
      json<T>(chief.call(bulk.app, 'POST', address, { project }), status)
    const preview = await ask<UndoStartedResponse['preview']>(`${path}/preview`, 200)
    expect(preview.records.reverted + preview.records.skipped).toBe(1)
    const started = await ask<UndoStartedResponse>(path, 202)
    expect(started.preview).toEqual({
      records: preview.records,
      fields: preview.fields,
      skipped: preview.skipped,
    })

    await bulk.run(started.bulkJobId)
    const report = await json<{ total: number; processed: number; counts: typeof preview }>(
      call(chief, 'GET', `/v1/history/undos/${started.undoId}`),
    )
    expect(report.counts.records).toEqual(preview.records)
    const operations = await json<HistoryOperationsPage>(
      call(chief, 'GET', '/v1/history/operations'),
    )
    const listed = operations.data.find((item) => item.bulkJobId === started.bulkJobId)
    const task = await bulk.details(chief, started.bulkJobId)
    for (const { total, processed } of [report, listed ?? report, task]) {
      expect([total, processed]).toEqual([2, 2])
    }
    expect(listed?.id).toBe(started.undoId)
  })

  it('обязательные поля закрытой воронки: перенос с `fill` — 404, контакт не меняется', async () => {
    const required = `/v1/pipelines/${closed.id}/required-fields`
    const rules = [{ field: 'contactPhone', stageId: closed.stage }]
    await json(call(admin, 'PUT', required, { rules }))
    const contact = await contactOf({ ownerId: manager.id })
    const hidden = await dealOf(open.id, { contactId: contact })
    const deal = await dealOf(open.id, { contactId: contact })
    await json(
      call(admin, 'POST', `/v1/deals/${hidden}/move`, {
        pipelineId: closed.id,
        stageId: closed.other,
        fill: { contactPhone: '+380700000021' },
      }),
    )
    const phones = async () =>
      (await json<{ phones: string[] }>(call(admin, 'GET', `/v1/contacts/${contact}`))).phones
    const before = await phones()
    const fill = { contactPhone: '+380700000022' }
    for (const [path, body, code] of [
      ['stage', { stageId: closed.stage, fill }, 'DEAL_NOT_FOUND'],
      ['win', { fill }, 'DEAL_NOT_FOUND'],
    ] as const) {
      expect([
        path,
        await refusal(await call(chief, 'POST', `/v1/deals/${hidden}/${path}`, body)),
      ]).toEqual([path, [404, code]])
    }
    const move = await call(chief, 'POST', `/v1/deals/${deal}/move`, {
      pipelineId: closed.id,
      stageId: closed.stage,
      fill,
    })
    expect(await refusal(move)).toEqual([404, 'PIPELINE_NOT_FOUND'])
    expect(await phones()).toEqual(before)
    expect((await dealRow(deal)).pipeline_id).toBe(open.id)
    await json(call(admin, 'PUT', required, { rules: [] }))
  })

  it('в каждом проекте действует роль этого проекта', async () => {
    const second = (await h.createProject(admin, 'Другий проєкт')).id
    const other = await pipelineOf('Інша закрита', second)
    await join(manager, second, { ...managerPermissions(), pipelines: 'all' })
    const there = await make<DealAnswer>(
      '/v1/deals',
      {
        title: 'Угода другого проєкту',
        pipelineId: other.id,
        contactId: (await make('/v1/contacts', { firstName: 'Інший' }, second)).id,
        ownerId: manager.id,
      },
      second,
    )
    const here = await dealOf(closed.id)
    expect(await listed(manager, second)).toEqual([there.id])
    expect(await listed(manager)).not.toContain(here)
    expect((await call(manager, 'GET', `/v1/deals/${here}`)).status).toBe(404)
  })

  it('ключ API работает по своей роли', async () => {
    const deal = await dealOf(closed.id)
    const visible = await dealOf(open.id)
    const key = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, { ...fullPermissions(), pipelines: [open.id] }),
    )
    const ids = await listed(key)
    expect(ids).toContain(visible)
    expect(ids).not.toContain(deal)
    for (const [method, path, body] of [
      ['GET', `/v1/deals/${deal}`, undefined],
      ['PATCH', `/v1/deals/${deal}`, { title: 'Інша' }],
      ['POST', `/v1/deals/${visible}/move`, { pipelineId: closed.id }],
    ] as const) {
      expect((await key.api(method, path, body ? { body } : {})).status).toBe(404)
    }
    expect((await dealRow(visible)).pipeline_id).toBe(open.id)
  })

  it('перенос и допродажа: нужны обе воронки', async () => {
    const deal = await dealOf(open.id)
    const move = (who: SignedInUser) =>
      call(who, 'POST', `/v1/deals/${deal}/move`, { pipelineId: closed.id })
    expect(await refusal(await move(chief))).toEqual([404, 'PIPELINE_NOT_FOUND'])
    await json(call(admin, 'POST', `/v1/deals/${deal}/win`, {}))
    const upsell = (body: unknown) => call(chief, 'POST', `/v1/deals/${deal}/upsell`, body)
    expect(await refusal(await upsell({ pipelineId: closed.id }))).toEqual([
      404,
      'PIPELINE_NOT_FOUND',
    ])
    // Воронка допродаж проекта закрыта роли — для неё её нет.
    await json(call(admin, 'PUT', `/v1/pipelines/${closed.id}`, { isUpsell: true }))
    expect(await refusal(await upsell({}))).toEqual([422, 'UPSELL_PIPELINE_MISSING'])
    await setPipelines('all')
    const created = await json<DealAnswer>(upsell({}), 201)
    expect(created.pipelineId).toBe(closed.id)
    await json(call(admin, 'PUT', `/v1/pipelines/${closed.id}`, { isUpsell: false }))
    await json(move(chief))
    expect((await dealRow(deal)).pipeline_id).toBe(closed.id)
  })

  it('копия и допродажа: закрытая исходная — 404, копия встаёт только в открытую воронку', async () => {
    const copy = (who: SignedInUser, id: string) =>
      call(who, 'POST', `/v1/deals/${id}/duplicate`, {})
    const hidden = await dealOf(closed.id)
    expect(await refusal(await copy(chief, hidden))).toEqual([404, 'DEAL_NOT_FOUND'])
    expect(
      await refusal(
        await call(chief, 'POST', `/v1/deals/${hidden}/upsell`, { pipelineId: open.id }),
      ),
    ).toEqual([404, 'DEAL_NOT_FOUND'])

    const visible = await dealOf(open.id)
    expect((await json<DealAnswer>(copy(chief, visible), 201)).pipelineId).toBe(open.id)

    // Воронка исходной в архиве: другую берём только из открытых роли.
    const old = await pipelineOf('Стара')
    const inOld = await dealOf(old.id)
    await json(call(admin, 'PUT', `/v1/pipelines/${old.id}`, { archived: true }))
    await setPipelines([old.id])
    expect(await refusal(await copy(chief, inOld))).toEqual([422, 'PIPELINE_ARCHIVED'])
    await setPipelines([old.id, closed.id])
    expect(await json(copy(chief, inOld), 201)).toMatchObject({
      pipelineId: closed.id,
      notCopied: ['pipeline'],
    })

    // Ответственный исходной воронки не видит: копия — на нём, ответ предупреждает.
    await setPipelines([closed.id], [open.id])
    expect(await json(copy(chief, hidden), 201)).toMatchObject({
      ownerId: manager.id,
      warnings: ['OWNER_PIPELINE_HIDDEN'],
    })
  })

  it('лента не ссылается на сделку закрытой воронки: копия, допродажа и слияние', async () => {
    const source = await dealOf(closed.id)
    const contact = await contactOf()
    const links = async (id: string) =>
      (
        await json<{ data: { change?: { field: string } }[] }>(
          call(chief, 'GET', `/v1/deals/${id}/timeline?type=change&limit=200`),
        )
      ).data.flatMap(({ change }) => (change?.field.includes('Deal') ? [change.field] : []))
    const made = async (path: string, body: unknown) =>
      (await make<DealAnswer>(`/v1/deals/${source}/${path}`, body)).id
    const copied = await made('duplicate', {})
    await json(call(admin, 'POST', `/v1/deals/${copied}/move`, { pipelineId: open.id }))
    const upsold = await made('upsell', { pipelineId: open.id })
    const survivor = await dealOf(open.id, { contactId: contact })
    const merged = await dealOf(open.id, { contactId: contact })
    await json(call(admin, 'POST', `/v1/deals/${survivor}/merge`, { merge_deal_id: merged }))
    await h.owner
      .updateTable('deal')
      .set({ pipeline_id: closed.id, stage_id: closed.stage })
      .where('id', '=', merged)
      .execute()

    for (const [id, field] of [
      [copied, 'copiedFromDealId'],
      [upsold, 'upsellOfDealId'],
      [survivor, 'mergedDealId'],
    ] as const) {
      await setPipelines([open.id])
      expect(await links(id)).toEqual([])
      await setPipelines([open.id, closed.id])
      expect(await links(id)).toEqual([field])
    }
  })

  it('массовое действие: закрытая сделка — как несуществующая, отбор её не берёт', async () => {
    const [visible, hidden, none] = [await dealOf(open.id), await dealOf(closed.id), randomUUID()]
    const job = await bulk.bulk(chief, DEAL_BULK_ACTIONS.archive, [visible, hidden, none])
    const [first, second, ...rest] = job.errors
    expect(rest).toEqual([])
    expect([first?.recordId, second?.recordId].sort()).toEqual([hidden, none].sort())
    expect(first?.title).toBeNull()
    expect({ ...first, recordId: '', position: 0 }).toEqual({
      ...second,
      recordId: '',
      position: 0,
    })
    expect((await dealRow(visible)).archived_at).not.toBeNull()
    expect((await dealRow(hidden)).archived_at).toBeNull()

    // Этап закрытой воронки.
    const deal = await dealOf(open.id)
    const staged = await bulk.bulk(chief, DEAL_BULK_ACTIONS.stage, [deal], {
      stageId: closed.stage,
    })
    expect(staged.errors.map((error) => error.code)).toEqual(['STAGE_NOT_FOUND'])

    // По фильтру: в операции только видимые сделки.
    const started = await json<{ id: string }>(
      bulk.launch(
        chief,
        DEAL_BULK_ACTIONS.archive,
        [],
        {},
        {
          body: {
            action: DEAL_BULK_ACTIONS.archive,
            selection: { filter: { and: [{ field: 'owner', op: 'eq', value: manager.id }] } },
          },
        },
      ),
      202,
    )
    await bulk.run(started.id)
    const done = await json<{ total: number; errors: unknown[] }>(
      call(chief, 'GET', `/v1/bulk-jobs/${started.id}`),
    )
    expect(done.errors).toEqual([])
    expect((await dealRow(hidden)).archived_at).toBeNull()
  })

  it('передача записей участника: закрытые тому, кто передаёт, остаются и в числа не входят', async () => {
    const leaving = await h.signIn()
    await join(leaving, project, { ...managerPermissions(), pipelines: [open.id] })
    const visible = await dealOf(open.id, { ownerId: leaving.id })
    const hidden = await dealOf(closed.id, { ownerId: leaving.id })
    const started = await json<{ id: string }>(
      chief.call(bulk.app, 'POST', `/v1/members/${leaving.id}/transfer`, {
        project,
        body: { kinds: ['deals'], toUserIds: [manager.id] },
      }),
      202,
    )
    await bulk.run(started.id)
    const job = await json<{ total: number; failed: number }>(
      call(chief, 'GET', `/v1/bulk-jobs/${started.id}`),
    )
    expect([job.total, job.failed]).toEqual([1, 0])
    expect((await dealRow(visible)).owner_id).toBe(manager.id)
    expect((await dealRow(hidden)).owner_id).toBe(leaving.id)
  })

  it('передача закрытых сделок и выполненных задач (тикет crm-build/36): чужая воронка не видна и не тронута', async () => {
    const leaving = await h.signIn()
    await join(leaving, project, { ...managerPermissions(), pipelines: [open.id] })
    const wonIn = (pipelineId: string, ownerId = leaving.id) =>
      dealOf(pipelineId, { ownerId, status: 'won' })
    const doneOf = async (dealId: string | null) => {
      const { id } = await make('/v1/tasks', {
        typeId: taskType,
        subject: 'Рахунок',
        ownerId: leaving.id,
        startDate: '2026-01-10',
        ...(dealId === null ? {} : { dealId }),
      })
      await json(call(admin, 'POST', `/v1/tasks/${id}/complete`, {}))
      return id
    }
    const [visible, hidden] = [await wonIn(open.id), await wonIn(closed.id)]
    const tasks = {
      moved: [await doneOf(visible), await doneOf(null)],
      // Сделка другого человека в той же воронке — задача её называла бы.
      kept: [await doneOf(hidden), await doneOf(await wonIn(closed.id, manager.id))],
    }
    const numbers = async (user: SignedInUser) =>
      (await json<MemberListEntry[]>(call(user, 'GET', '/members?include=records'))).find(
        (member) => member.userId === leaving.id,
      )?.closedRecords
    expect(await numbers(admin)).toEqual({ deals: 2, tasks: 4 })
    expect(await numbers(chief)).toEqual({ deals: 1, tasks: 2 })

    const started = await json<{ id: string }>(
      chief.call(bulk.app, 'POST', `/v1/members/${leaving.id}/transfer`, {
        project,
        body: { kinds: [], closedKinds: ['deals', 'tasks'], toUserIds: [manager.id] },
      }),
      202,
    )
    await bulk.run(started.id)
    expect(await json(call(chief, 'GET', `/v1/bulk-jobs/${started.id}`))).toMatchObject({
      total: 3,
      failed: 0,
    })
    expect((await dealRow(visible)).owner_id).toBe(manager.id)
    expect((await dealRow(hidden)).owner_id).toBe(leaving.id)
    const ownersOf = async (ids: string[]) =>
      (await h.owner.selectFrom('task').select('owner_id').where('id', 'in', ids).execute()).map(
        (task) => task.owner_id,
      )
    expect(await ownersOf(tasks.moved)).toEqual([manager.id, manager.id])
    expect(await ownersOf(tasks.kept)).toEqual([leaving.id, leaving.id])
  })

  it('задача закрытой сделки видна исполнителю без сделки; правка связь не стирает', async () => {
    const deal = await dealOf(closed.id, { title: 'Прихована назва' })
    const task = await make('/v1/tasks', {
      typeId: taskType,
      subject: 'Передзвонити',
      ownerId: manager.id,
      dealId: deal,
      startDate: '2030-01-10',
    })
    const card = await json<{ dealId: string | null; subject: string }>(
      call(manager, 'GET', `/v1/tasks/${task.id}`),
    )
    expect([card.subject, card.dealId]).toEqual(['Передзвонити', null])
    const list = await (await call(manager, 'GET', '/v1/tasks?include=names')).text()
    expect(list).toContain(task.id)
    expect(list).not.toContain(deal)
    expect(list).not.toContain('Прихована назва')

    await json(call(manager, 'PATCH', `/v1/tasks/${task.id}`, { subject: 'Лист', dealId: null }))
    await json(call(manager, 'POST', `/v1/tasks/${task.id}/complete`, {}))
    const row = await h.owner
      .selectFrom('task')
      .select(['subject', 'deal_id'])
      .where('id', '=', task.id)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ subject: 'Лист', deal_id: deal })
  })

  it('контакт: сделка закрытой воронки его не открывает; карточка говорит о закрытых записях', async () => {
    const contact = await contactOf({ ownerId: null })
    const deal = await dealOf(closed.id, { contactId: contact })
    expect((await call(manager, 'GET', `/v1/contacts/${contact}`)).status).toBe(404)
    const card = await call(chief, 'GET', `/v1/contacts/${contact}`)
    const text = await card.text()
    expect(card.status, text).toBe(200)
    expect(JSON.parse(text)).toMatchObject({ hasHiddenRecords: true })
    expect(text).not.toContain(deal)

    await setPipelines('all')
    expect((await call(manager, 'GET', `/v1/contacts/${contact}`)).status).toBe(200)
    expect(await json(call(chief, 'GET', `/v1/contacts/${contact}`))).toMatchObject({
      hasHiddenRecords: false,
    })
  })

  it('уведомления о закрытой сделке не видны и не считаются, пока воронку не откроют', async () => {
    const deal = await dealOf(closed.id)
    const source = await make<IntakeSourceWithKey>('/v1/intake-sources', {
      name: 'Джерело',
      pipelineId: closed.id,
    })
    const registration = await h.owner
      .insertInto('registration')
      .values({
        project_id: project,
        intake_source_id: source.source.id,
        event_id: `evt-${randomUUID()}`,
        contact_id: await contactOf(),
        deal_id: deal,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const unread = async () =>
      (await json<{ count: number }>(call(manager, 'GET', '/v1/notifications/unread-count'))).count
    const texts = async () => (await call(manager, 'GET', '/v1/notifications')).text()
    const read = async (body: { ids?: string[] }) =>
      (await json<{ updated: number }>(call(manager, 'POST', '/v1/notifications/read', body)))
        .updated
    await read({})
    const { id } = await h.owner
      .insertInto('notification')
      .values({
        project_id: project,
        user_id: manager.id,
        kind: 'repeat_registration',
        registration_id: registration.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    expect(await unread()).toBe(0)
    expect(await texts()).not.toContain(deal)
    // «Позначити все прочитаним» о ней не говорит и её не гасит — ни разом, ни по id.
    expect(await read({})).toBe(0)
    expect(await read({ ids: [id] })).toBe(0)
    await setPipelines('all')
    expect(await unread()).toBe(1)
    expect(await texts()).toContain(deal)
    expect(await read({ ids: [id] })).toBe(1)
    expect(await unread()).toBe(0)
  })

  it('назначить ответственного, которому воронка закрыта, можно: ответ предупреждает', async () => {
    const deal = await dealOf(closed.id, { ownerId: null })
    const assign = (ownerId: string | null) =>
      json<DealAnswer>(call(admin, 'POST', `/v1/deals/${deal}/owner`, { ownerId }))
    expect(await assign(manager.id)).toMatchObject({
      ownerId: manager.id,
      warnings: ['OWNER_PIPELINE_HIDDEN'],
    })
    expect((await call(manager, 'GET', `/v1/deals/${deal}`)).status).toBe(404)
    expect((await assign(null)).warnings).toBeUndefined()
    await setPipelines([open.id], 'all')
    expect((await assign(manager.id)).warnings).toBeUndefined()

    await setPipelines([open.id])
    const created = await make<DealAnswer>('/v1/deals', {
      title: 'Угода з попередженням',
      pipelineId: closed.id,
      contactId: await contactOf(),
      ownerId: manager.id,
    })
    expect(created.warnings).toEqual(['OWNER_PIPELINE_HIDDEN'])

    // Ответственный из обязательных полей этапа, выигрыша и переноса (тикет crm-fields/11).
    for (const [from, path, body] of [
      [closed, 'stage', { stageId: closed.other }],
      [closed, 'win', {}],
      [open, 'move', { pipelineId: closed.id }],
    ] as const) {
      const free = await dealOf(from.id, { ownerId: null })
      const answer = await json<DealAnswer>(
        call(admin, 'POST', `/v1/deals/${free}/${path}`, {
          ...body,
          fill: { ownerId: manager.id },
        }),
      )
      expect([path, answer.ownerId, answer.warnings]).toEqual([
        path,
        manager.id,
        ['OWNER_PIPELINE_HIDDEN'],
      ])
    }
  })

  it('предупреждения о контакте и о сделке — в одном ответе', async () => {
    const gone = await h.signIn()
    await join(gone, project, managerPermissions())
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', project)
      .where('user_id', '=', gone.id)
      .execute()
    const key = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, fullPermissions()),
    )
    const answer = await json<DealAnswer>(
      key.api('POST', '/v1/deals', {
        body: {
          title: 'Угода з ключа',
          pipelineId: closed.id,
          contact: { firstName: 'Новий', ownerId: gone.id },
          ownerId: manager.id,
        },
      }),
      201,
    )
    expect([...(answer.warnings ?? [])].sort()).toEqual(['OWNER_DISABLED', 'OWNER_PIPELINE_HIDDEN'])
  })
})
