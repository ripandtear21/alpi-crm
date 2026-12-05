import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  type FilterGroup,
  fullPermissions,
  type ListCount,
  type RolePermissions,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { BoardDeal, DealTotals, PipelineAggregates } from './board.ts'

// `filter_id` в списке сделок (тикет crm-filters/05; .scratch/crm-filters/spec.md, «API») на
// настоящем PostgreSQL, API ходит ролью приложения: ключ API и сессия получают сделки
// сохранённого фильтра, курсор проходит всю выдачу; охват роли фильтр не расширяет; чужой
// личный фильтр и фильтр другого проекта — 404, фильтр контактов — 422, не UUID — 400; условие
// по статусу снимает умолчание open; счётчик, итоги, агрегаты канбана и выгрузка берут тот же
// фильтр. Названия и имена — выдуманные.

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

const LOST_CONDITION = { field: 'status', op: 'eq', value: 'lost' } as const
const LOST: FilterGroup = { and: [LOST_CONDITION] }
const BIG: FilterGroup = { and: [{ field: 'amount', op: 'gte', value: 1000 }] }

interface Page {
  data: BoardDeal[]
  next_cursor: string | null
  unavailableConditions?: number
}

describe('filter_id в списке сделок', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let colleague: SignedInUser
  let projectA: string
  let projectB: string
  let pipeline: string
  let stage: string
  /** Причина проигрыша по проекту. */
  const reasons = new Map<string, string>()
  /** Ключи проекта A: все права; охват сделок «команда»; скрытая группа полей. */
  let full: KeyClient
  let teamKey: KeyClient
  let limitedFields: KeyClient
  /** Ключ проекта B со всеми правами. */
  let keyB: KeyClient
  /** Фильтры проекта A. */
  let allLost: SavedFilterResponse
  let big: SavedFilterResponse
  let personal: SavedFilterResponse
  let contactsFilter: SavedFilterResponse
  let withMe: SavedFilterResponse
  let withHidden: SavedFilterResponse
  /** Фильтр проекта B. */
  let filterB: SavedFilterResponse
  let hiddenField: FieldDefinitionSummary
  /** Сделки проекта A по ответственному и статусу. */
  const deals = {
    managerLost: [] as string[],
    managerOpen: [] as string[],
    colleagueLost: [] as string[],
    queueLost: [] as string[],
    queueOpen: [] as string[],
    bigOpen: [] as string[],
    bigLost: [] as string[],
  }
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const asAdmin = (path: string) => admin.api('GET', path, { project: projectA })
  const asManager = (path: string) => manager.api('GET', path, { project: projectA })
  const byKey = (key: KeyClient) => (path: string) => key.api('GET', path)

  /** Все страницы выдачи `path` (с `limit`), без повторов — проверяет и порядок курсора. */
  async function allPages(
    get: (path: string) => Promise<Response>,
    path: string,
    limit = 2,
  ): Promise<string[]> {
    const ids: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 100; page++) {
      const sep = path.includes('?') ? '&' : '?'
      const url: string = `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const body: Page = await json<Page>(await get(url))
      expect(body.data.length).toBeLessThanOrEqual(limit)
      ids.push(...body.data.map((d) => d.id))
      cursor = body.next_cursor
      if (cursor === null) break
    }
    expect(new Set(ids).size, 'повтор в выдаче курсора').toBe(ids.length)
    return ids
  }

  async function seedDeal(
    options: {
      projectId?: string
      owner?: string | null
      status?: 'open' | 'lost'
      amount?: number
      custom?: Record<string, unknown>
    } = {},
  ): Promise<string> {
    const projectId = options.projectId ?? projectA
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const target =
      projectId === projectA
        ? { pipeline, stage }
        : await h.owner
            .selectFrom('stage')
            .select(['pipeline_id as pipeline', 'id as stage'])
            .where('project_id', '=', projectId)
            .executeTakeFirstOrThrow()
    const lost = options.status === 'lost'
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: `Угода ${counter}`,
        pipeline_id: target.pipeline,
        stage_id: target.stage,
        primary_contact_id: contact.id,
        owner_id: options.owner ?? null,
        amount: options.amount ?? 100,
        status: options.status ?? 'open',
        lost_at: lost ? new Date() : null,
        lost_reason_id: lost ? (reasons.get(projectId) ?? null) : null,
        custom: JSON.stringify(options.custom ?? {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createFilter(
    user: SignedInUser,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<SavedFilterResponse> {
    return json<SavedFilterResponse>(
      await user.api('POST', '/v1/filters', {
        project: projectId,
        body: { type: 'deals', visibility: 'project', ...body },
      }),
      201,
    )
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deals_filter_id')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    colleague = await h.signIn()
    projectA = (await h.createProject(admin, 'Фільтри списку')).id
    projectB = (await h.createProject(admin, 'Інший проєкт')).id
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, colleague.id, 'manager')

    for (const projectId of [projectA, projectB]) {
      const p = await h.owner
        .insertInto('pipeline')
        .values({
          project_id: projectId,
          code: `f${projectId.slice(0, 4)}`,
          name: 'Продаж',
          position: 1,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const s = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: p.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      if (projectId === projectA) {
        pipeline = p.id
        stage = s.id
      }
      const group = await h.owner
        .insertInto('lost_reason_group')
        .values({ project_id: projectId, name: 'Причини', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const reason = await h.owner
        .insertInto('lost_reason')
        .values({ project_id: projectId, group_id: group.id, name: 'Дорого' })
        .returning('id')
        .executeTakeFirstOrThrow()
      reasons.set(projectId, reason.id)
    }

    // Поле сделки в группе, скрытой от ключа limitedFields.
    const hiddenGroup = await json<FieldGroupSummary>(
      await admin.api('POST', '/v1/field-groups', {
        project: projectA,
        body: { entity: 'deal', nameUk: 'Таємна' },
      }),
      201,
    )
    hiddenField = await json<FieldDefinitionSummary>(
      await admin.api('POST', '/v1/fields', {
        project: projectA,
        body: { groupId: hiddenGroup.id, nameUk: 'Секрет', code: 'secret_note', type: 'text' },
      }),
      201,
    )

    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, permissions())
    teamKey = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'team', write: 'team' }
      }),
    )
    limitedFields = await key(
      projectA,
      permissions((p) => {
        p.fieldGroups = { [hiddenGroup.id]: 'hidden' }
      }),
    )
    keyB = await key(projectB, permissions())

    for (let i = 0; i < 3; i++)
      deals.managerLost.push(await seedDeal({ owner: manager.id, status: 'lost' }))
    deals.managerOpen.push(await seedDeal({ owner: manager.id }))
    for (let i = 0; i < 2; i++) {
      deals.colleagueLost.push(await seedDeal({ owner: colleague.id, status: 'lost' }))
    }
    for (let i = 0; i < 2; i++) deals.queueLost.push(await seedDeal({ status: 'lost' }))
    deals.queueOpen.push(await seedDeal())
    for (let i = 0; i < 2; i++) deals.bigOpen.push(await seedDeal({ amount: 5000 }))
    deals.bigLost.push(await seedDeal({ amount: 5000, status: 'lost' }))
    await seedDeal({ projectId: projectB, status: 'lost' })

    allLost = await createFilter(admin, projectA, { name: 'Усі програні', conditions: LOST })
    big = await createFilter(admin, projectA, { name: 'Великі', conditions: BIG })
    personal = await createFilter(manager, projectA, {
      name: 'Мої програні',
      visibility: 'personal',
      conditions: LOST,
    })
    contactsFilter = await createFilter(admin, projectA, {
      type: 'contacts',
      name: 'Українською',
      conditions: { and: [{ field: 'language', op: 'eq', value: 'uk' }] },
    })
    withMe = await createFilter(admin, projectA, {
      name: 'Мої',
      conditions: { and: [{ field: 'owner', op: 'eq', value: 'me' }] },
    })
    withHidden = await createFilter(admin, projectA, {
      name: 'Програні з секретом',
      conditions: {
        and: [LOST_CONDITION, { field: `custom.${hiddenField.code}`, op: 'contains', value: 'x' }],
      },
    })
    filterB = await createFilter(admin, projectB, { name: 'Програні Б', conditions: LOST })
  })

  afterAll(async () => {
    await h?.stop()
  })

  const allLostIds = () => [
    ...deals.managerLost,
    ...deals.colleagueLost,
    ...deals.queueLost,
    ...deals.bigLost,
  ]

  describe('ключ API и сессия', () => {
    it('ключ получает те же сделки, что администратор с тем же фильтром; курсор — без потерь и повторов', async () => {
      const viaKey = await allPages(byKey(full), `/v1/deals?filter_id=${allLost.id}`)
      expect(viaKey.sort()).toEqual(allLostIds().sort())
      const bySession = await allPages(asAdmin, `/v1/deals?filter_id=${allLost.id}`, 3)
      expect(bySession.sort()).toEqual(viaKey)
      // Экран списка шлёт дерево фильтра в `filter=` со status=any — та же выдача.
      const byFilter = await allPages(
        asAdmin,
        `/v1/deals?status=any&filter=${encodeURIComponent(JSON.stringify(LOST))}`,
        50,
      )
      expect(byFilter.sort()).toEqual(viaKey)
    })

    it('filter_id и filter= вместе — оба условия через «І»', async () => {
      const ids = await allPages(
        byKey(full),
        `/v1/deals?filter_id=${allLost.id}&filter=${encodeURIComponent(JSON.stringify(BIG))}`,
      )
      expect(ids).toEqual(deals.bigLost)
    })

    it('ответ с filter_id несёт unavailableConditions; без filter_id поля нет', async () => {
      const page = await json<Page>(await full.api('GET', `/v1/deals?filter_id=${allLost.id}`))
      expect(page.unavailableConditions).toBe(0)
      const plain = await json<Page>(await full.api('GET', '/v1/deals'))
      expect(plain).not.toHaveProperty('unavailableConditions')
    })

    it('условие по полю, скрытому от роли ключа, не применяется и считается в unavailableConditions', async () => {
      const marked = await seedDeal({ status: 'lost', custom: { [hiddenField.code]: 'xyz' } })
      // Администратор видит поле: условие применено — только сделка с «x» в секрете.
      const admins = await allPages(asAdmin, `/v1/deals?filter_id=${withHidden.id}`)
      expect(admins).toEqual([marked])
      const page = await json<Page>(
        await limitedFields.api('GET', `/v1/deals?filter_id=${withHidden.id}&limit=200`),
      )
      try {
        expect(page.unavailableConditions).toBe(1)
        expect(page.data.map((d) => d.id).sort()).toEqual([...allLostIds(), marked].sort())
      } finally {
        await h.owner.deleteFrom('deal').where('id', '=', marked).execute()
      }
    })

    it('«я» в сохранённом фильтре: у ключа — 400, у пользователя — он сам', async () => {
      const res = await full.api('GET', `/v1/deals?filter_id=${withMe.id}`)
      expect(res.status).toBe(400)
      const mine = await allPages(asManager, `/v1/deals?status=any&filter_id=${withMe.id}`)
      expect(mine.sort()).toEqual([...deals.managerLost, ...deals.managerOpen].sort())
    })
  })

  describe('охват роли фильтр не расширяет', () => {
    it('менеджер с охватом «свои» и общим фильтром «Усі програні» — свои проигранные и общая очередь, без чужих', async () => {
      const ids = await allPages(asManager, `/v1/deals?filter_id=${allLost.id}`)
      expect(ids.sort()).toEqual(
        [...deals.managerLost, ...deals.queueLost, ...deals.bigLost].sort(),
      )
      for (const id of deals.colleagueLost) expect(ids).not.toContain(id)
    })

    it('ключ с охватом «команда» — только сделки общей очереди (команды у ключа нет)', async () => {
      const ids = await allPages(byKey(teamKey), `/v1/deals?filter_id=${allLost.id}`)
      expect(ids.sort()).toEqual([...deals.queueLost, ...deals.bigLost].sort())
    })
  })

  describe('видимость и форма', () => {
    it('чужой личный фильтр — 404 FILTER_NOT_FOUND: ключу, администратору и коллеге', async () => {
      for (const res of [
        await full.api('GET', `/v1/deals?filter_id=${personal.id}`),
        await asAdmin(`/v1/deals?filter_id=${personal.id}`),
        await colleague.api('GET', `/v1/deals?filter_id=${personal.id}`, { project: projectA }),
        await asAdmin(`/v1/deals/count?filter_id=${personal.id}`),
      ]) {
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      }
      // Автор свой личный фильтр видит.
      const own = await allPages(asManager, `/v1/deals?filter_id=${personal.id}`)
      expect(own.sort()).toEqual(
        [...deals.managerLost, ...deals.queueLost, ...deals.bigLost].sort(),
      )
    })

    it('личный фильтр другого ключа — 404 FILTER_NOT_FOUND; свой ключ его применяет', async () => {
      const keyPersonal = await json<SavedFilterResponse>(
        await teamKey.api('POST', '/v1/filters', {
          body: { type: 'deals', name: 'Програні ключа', visibility: 'personal', conditions: LOST },
        }),
        201,
      )
      const res = await full.api('GET', `/v1/deals?filter_id=${keyPersonal.id}`)
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      const own = await allPages(byKey(teamKey), `/v1/deals?filter_id=${keyPersonal.id}`)
      expect(own.sort()).toEqual([...deals.queueLost, ...deals.bigLost].sort())
    })

    it('фильтр контактов в /v1/deals — 422 FILTER_TYPE_MISMATCH', async () => {
      for (const res of [
        await full.api('GET', `/v1/deals?filter_id=${contactsFilter.id}`),
        await asAdmin(`/v1/deals/count?filter_id=${contactsFilter.id}`),
      ]) {
        expect(res.status).toBe(422)
        expect(await problemOf(res)).toEqual({ code: 'FILTER_TYPE_MISMATCH' })
      }
    })

    it('не UUID — 400; несуществующий UUID — 404', async () => {
      expect((await full.api('GET', '/v1/deals?filter_id=abc')).status).toBe(400)
      const count = await asAdmin('/v1/deals/count?filter_id=abc')
      expect(count.status).toBe(400)
      expect(await problemOf(count)).toMatchObject({
        code: 'INVALID_DEAL',
        details: { path: 'filter_id' },
      })
      const missing = await full.api(
        'GET',
        '/v1/deals?filter_id=00000000-0000-4000-8000-000000000000',
      )
      expect(missing.status).toBe(404)
    })
  })

  describe('изоляция проектов', () => {
    it('filter_id фильтра проекта A в контексте B — 404, и наоборот', async () => {
      const res = await keyB.api('GET', `/v1/deals?filter_id=${allLost.id}`)
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      expect(
        (await admin.api('GET', `/v1/deals?filter_id=${allLost.id}`, { project: projectB })).status,
      ).toBe(404)
      expect((await full.api('GET', `/v1/deals?filter_id=${filterB.id}`)).status).toBe(404)
      // Свой фильтр проекта B ключ B применяет: только сделка проекта B.
      const ids = await allPages(byKey(keyB), `/v1/deals?filter_id=${filterB.id}`)
      expect(ids).toHaveLength(1)
      for (const id of allLostIds()) expect(ids).not.toContain(id)
    })
  })

  describe('статус по умолчанию', () => {
    it('фильтр «Статус = Програно» без параметра status отдаёт проигранные', async () => {
      const page = await json<Page>(
        await full.api('GET', `/v1/deals?filter_id=${allLost.id}&limit=200`),
      )
      expect(page.data.every((d) => d.status === 'lost')).toBe(true)
      expect(page.data).toHaveLength(allLostIds().length)
      // То же — для дерева фильтра в `filter=` (spec.md, «Статус»).
      const viaParam = await json<Page>(
        await full.api(
          'GET',
          `/v1/deals?limit=200&filter=${encodeURIComponent(JSON.stringify(LOST))}`,
        ),
      )
      expect(viaParam.data.map((d) => d.id).sort()).toEqual(allLostIds().sort())
    })

    it('без условия по статусу: ключ — все, кроме удалённых, как администратор с status=any&archived=false; сессия — open; status= в запросе сильнее фильтра', async () => {
      // Решение владельца 2026-12-05 «а» (spec.md, «API»; тикет crm-filters/37).
      const viaKey = await allPages(byKey(full), `/v1/deals?filter_id=${big.id}`)
      expect(viaKey.sort()).toEqual([...deals.bigOpen, ...deals.bigLost].sort())
      const admins = await allPages(
        asAdmin,
        `/v1/deals?status=any&archived=false&filter_id=${big.id}`,
      )
      expect(admins.sort()).toEqual(viaKey)
      const session = await allPages(asAdmin, `/v1/deals?filter_id=${big.id}`)
      expect(session.sort()).toEqual([...deals.bigOpen].sort())
      const open = await allPages(byKey(full), `/v1/deals?status=open&filter_id=${big.id}`)
      expect(open.sort()).toEqual([...deals.bigOpen].sort())
      const openLost = await json<Page>(
        await full.api('GET', `/v1/deals?status=open&filter_id=${allLost.id}`),
      )
      expect(openLost.data).toEqual([])
    })
  })

  describe('счётчик, итоги, агрегаты канбана и выгрузка', () => {
    it('берут тот же filter_id и те же правила статуса', async () => {
      const expected = allLostIds().length
      const count = await json<ListCount & { unavailableConditions?: number }>(
        await asAdmin(`/v1/deals/count?filter_id=${allLost.id}`),
      )
      expect(count).toEqual({ count: expected, approximate: false, unavailableConditions: 0 })
      const totals = await json<DealTotals & { unavailableConditions?: number }>(
        await asAdmin(`/v1/deals/totals?filter_id=${allLost.id}`),
      )
      expect(totals.count).toBe(expected)
      expect(totals.unavailableConditions).toBe(0)
      const aggregates = await json<PipelineAggregates & { unavailableConditions?: number }>(
        await asAdmin(`/v1/pipelines/${pipeline}/aggregates?filter_id=${allLost.id}`),
      )
      expect(aggregates.stages.reduce((sum, s) => sum + s.count, 0)).toBe(expected)
      expect(aggregates.unavailableConditions).toBe(0)
      const csv = await asAdmin(
        `/v1/deals/export.csv?filter_id=${allLost.id}&columns=title&lang=uk`,
      )
      expect(csv.status).toBe(200)
      const lines = (await csv.text()).trim().split('\n')
      expect(lines).toHaveLength(expected + 1)
    })

    it('счётчик ключом (тикет crm-filters/37): с filter_id — число той же выдачи; охват «команда» — только очередь; без условия по статусу — все, кроме удалённых', async () => {
      const keyCount = async (key: KeyClient, path: string) =>
        json<ListCount & { unavailableConditions?: number }>(await key.api('GET', path))
      expect(await keyCount(full, `/v1/deals/count?filter_id=${allLost.id}`)).toEqual({
        count: allLostIds().length,
        approximate: false,
        unavailableConditions: 0,
      })
      const teamIds = await allPages(byKey(teamKey), `/v1/deals?filter_id=${allLost.id}`)
      expect((await keyCount(teamKey, `/v1/deals/count?filter_id=${allLost.id}`)).count).toBe(
        teamIds.length,
      )
      const bigIds = await allPages(byKey(full), `/v1/deals?filter_id=${big.id}`)
      expect((await keyCount(full, `/v1/deals/count?filter_id=${big.id}`)).count).toBe(
        bigIds.length,
      )
      expect(bigIds).toHaveLength(deals.bigOpen.length + deals.bigLost.length)
    })

    it('счётчик ключом: невидимый фильтр — 404 FILTER_NOT_FOUND, фильтр другого проекта — 404, фильтр контактов — 422', async () => {
      for (const [key, filter, status, code] of [
        [full, personal.id, 404, 'FILTER_NOT_FOUND'],
        [full, filterB.id, 404, 'FILTER_NOT_FOUND'],
        [keyB, allLost.id, 404, 'FILTER_NOT_FOUND'],
        [full, contactsFilter.id, 422, 'FILTER_TYPE_MISMATCH'],
      ] as const) {
        const res = await key.api('GET', `/v1/deals/count?filter_id=${filter}`)
        expect([filter, res.status, await problemOf(res)]).toEqual([filter, status, { code }])
      }
    })

    it('чужой личный фильтр в счётчике, итогах, агрегатах и выгрузке — 404', async () => {
      for (const path of [
        `/v1/deals/totals?filter_id=${personal.id}`,
        `/v1/pipelines/${pipeline}/aggregates?filter_id=${personal.id}`,
        `/v1/deals/export.csv?filter_id=${personal.id}&columns=title&lang=uk`,
      ]) {
        const res = await asAdmin(path)
        expect([path, res.status]).toEqual([path, 404])
      }
    })
  })

  describe('описание OpenAPI', () => {
    it('описывает filter_id у /deals, /contacts и /organizations и ошибки FILTER_NOT_FOUND, FILTER_TYPE_MISMATCH', async () => {
      const app = createApp({ auth: h.auth, db: h.appDb })
      type Operation = {
        description?: string
        parameters?: { name: string; in: string; description?: string }[]
      }
      const doc = await json<{ paths: Record<string, Record<string, Operation>> }>(
        await app.request('http://localhost/v1/openapi.json'),
      )
      for (const path of ['/deals', '/deals/count', '/contacts', '/organizations']) {
        const operation = doc.paths[path]?.get
        const param = operation?.parameters?.find((p) => p.name === 'filter_id')
        expect([path, param?.in]).toEqual([path, 'query'])
        const text = `${operation?.description ?? ''} ${param?.description ?? ''}`
        expect(text).toContain('FILTER_NOT_FOUND')
        expect(text).toContain('FILTER_TYPE_MISMATCH')
      }
    })
  })
})
