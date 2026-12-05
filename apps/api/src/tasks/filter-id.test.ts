import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  type FilterGroup,
  fullPermissions,
  type RolePermissions,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TaskView } from './tasks.ts'

// Фильтры задач в `GET /v1/tasks` (тикет crm-filters/17; .scratch/crm-filters/spec.md, «Фильтры
// задач», «API») на настоящем PostgreSQL, API ходит ролью приложения: ключ API и сессия получают
// задачи сохранённого фильтра (`filter_id`) и фильтра `filter=`; `/v1/filters` с `type=tasks`;
// охват задач роли фильтр не расширяет; условие по сделке вне охвата сделок сделку не раскрывает;
// чужой личный фильтр и фильтр другого проекта — 404, фильтр сделок — 422; описание OpenAPI.
// Названия и имена — выдуманные.

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

interface Page {
  data: TaskView[]
  next_cursor: string | null
  unavailableConditions?: number
}

const q = (filter: FilterGroup) => encodeURIComponent(JSON.stringify(filter))

describe('фильтры задач в /v1/tasks и /v1/filters', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let colleague: SignedInUser
  let projectA: string
  let projectB: string
  let callBack: string
  let meeting: string
  let stageA: string
  let hiddenField: FieldDefinitionSummary
  /** Ключи проекта A: все права; скрытая группа полей сделки. Ключ проекта B. */
  let full: KeyClient
  let limitedFields: KeyClient
  let keyB: KeyClient
  /** Сделки проекта A: администратора («Омега») и менеджера. */
  let secretDeal: string
  let managerDeal: string
  /** Задачи проекта A. */
  const tasks = {
    managerCall: '',
    managerMeeting: '',
    managerOnSecret: '',
    colleagueCall: '',
    adminCall: '',
  }
  /** Фильтры. */
  let calls: { id: string }
  let personal: { id: string }
  let dealsFilter: SavedFilterResponse
  let withHidden: { id: string }
  let withMe: { id: string }
  let omega: { id: string }
  let filterB: { id: string }
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const asAdmin = (path: string) => admin.api('GET', path, { project: projectA })
  const asManager = (path: string) => manager.api('GET', path, { project: projectA })
  const byKey = (key: KeyClient) => (path: string) => key.api('GET', path)

  /** Все страницы выдачи `path` (с `limit`), без повторов. */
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
      ids.push(...body.data.map((t) => t.id))
      cursor = body.next_cursor
      if (cursor === null) break
    }
    expect(new Set(ids).size, 'повтор в выдаче курсора').toBe(ids.length)
    return ids.sort()
  }

  async function typeOf(projectId: string, name: string): Promise<string> {
    const row = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', projectId)
      .where('name', '=', name)
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function seedDeal(
    projectId: string,
    stage: string,
    owner: string | null,
    title: string,
    custom: Record<string, unknown> = {},
  ): Promise<string> {
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const pipeline = await h.owner
      .selectFrom('stage')
      .select('pipeline_id')
      .where('id', '=', stage)
      .executeTakeFirstOrThrow()
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title,
        pipeline_id: pipeline.pipeline_id,
        stage_id: stage,
        primary_contact_id: contact.id,
        owner_id: owner,
        amount: 100,
        custom: JSON.stringify(custom),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function seedTask(
    owner: string,
    type: string,
    options: { deal?: string; projectId?: string } = {},
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: options.projectId ?? projectA,
        type_id: type,
        subject: `Задача ${++counter}`,
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: owner,
        deal_id: options.deal ?? null,
        created_by: owner,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /**
   * Фильтр задач пользователя `user` прямо в базе (условия — уже в хранимом виде): так фильтры
   * готовы и до того, как `/v1/filters` принимает `type=tasks`; сам POST проверяет тест ключа.
   */
  async function createFilter(
    user: SignedInUser,
    projectId: string,
    body: { name: string; conditions: FilterGroup; visibility?: 'personal' | 'project' },
  ): Promise<{ id: string }> {
    return h.owner
      .insertInto('saved_filter')
      .values({
        project_id: projectId,
        entity: 'tasks',
        name: body.name,
        visibility: body.visibility ?? 'project',
        owner_id: user.id,
        filter: JSON.stringify(body.conditions),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_tasks_filter_id')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    colleague = await h.signIn()
    projectA = (await h.createProject(admin, 'Фільтри задач')).id
    projectB = (await h.createProject(admin, 'Інший проєкт')).id
    // У менеджера охват задач и сделок «свои» (шаблон роли manager).
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, colleague.id, 'manager')
    callBack = await typeOf(projectA, 'Передзвонити')
    meeting = await typeOf(projectA, 'Встреча ✅')

    const stages = new Map<string, string>()
    for (const projectId of [projectA, projectB]) {
      const p = await h.owner
        .insertInto('pipeline')
        .values({ project_id: projectId, code: 'tasks', name: 'Продаж', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const s = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: p.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.set(projectId, s.id)
    }
    stageA = stages.get(projectA) ?? ''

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
    limitedFields = await key(
      projectA,
      permissions((p) => {
        p.fieldGroups = { [hiddenGroup.id]: 'hidden' }
      }),
    )
    keyB = await key(projectB, permissions())

    secretDeal = await seedDeal(projectA, stageA, admin.id, 'Таємна угода Омега', {
      [hiddenField.code]: 'xyz',
    })
    managerDeal = await seedDeal(projectA, stageA, manager.id, 'Угода менеджера')
    tasks.managerCall = await seedTask(manager.id, callBack, { deal: managerDeal })
    tasks.managerMeeting = await seedTask(manager.id, meeting)
    // Задача менеджера на сделке администратора — вне охвата сделок менеджера.
    tasks.managerOnSecret = await seedTask(manager.id, callBack, { deal: secretDeal })
    tasks.colleagueCall = await seedTask(colleague.id, callBack)
    tasks.adminCall = await seedTask(admin.id, callBack)
    const typeB = await typeOf(projectB, 'Передзвонити')
    const dealB = await seedDeal(projectB, stages.get(projectB) ?? '', admin.id, 'Угода Б Омега')
    await seedTask(admin.id, typeB, { deal: dealB, projectId: projectB })

    const typeIs = (type: string): FilterGroup => ({
      and: [{ field: 'type', op: 'eq', value: type }],
    })
    calls = await createFilter(admin, projectA, {
      name: 'Передзвонити',
      conditions: typeIs(callBack),
    })
    personal = await createFilter(manager, projectA, {
      name: 'Мої зустрічі',
      visibility: 'personal',
      conditions: typeIs(meeting),
    })
    dealsFilter = await json<SavedFilterResponse>(
      await admin.api('POST', '/v1/filters', {
        project: projectA,
        body: {
          type: 'deals',
          name: 'Угоди',
          visibility: 'project',
          conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
        },
      }),
      201,
    )
    withHidden = await createFilter(admin, projectA, {
      name: 'Дзвінки з секретом',
      conditions: {
        and: [
          { field: 'type', op: 'eq', value: callBack },
          { field: `deal.custom.${hiddenField.id}`, op: 'contains', value: 'x' },
        ],
      },
    })
    withMe = await createFilter(admin, projectA, {
      name: 'Мої задачі',
      conditions: { and: [{ field: 'owner', op: 'eq', value: 'me' }] },
    })
    omega = await createFilter(admin, projectA, {
      name: 'Омега',
      conditions: { and: [{ field: 'deal.title', op: 'contains', value: 'Омега' }] },
    })
    filterB = await createFilter(admin, projectB, {
      name: 'Передзвонити Б',
      conditions: typeIs(typeB),
    })
  })

  afterAll(async () => {
    await h?.stop()
  })

  const allCalls = () =>
    [tasks.managerCall, tasks.managerOnSecret, tasks.colleagueCall, tasks.adminCall].sort()

  describe('ключ API и сессия', () => {
    it('GET /v1/filters?type=tasks и POST /v1/filters с type=tasks ключом; filter_id — те же задачи, что у администратора', async () => {
      const listed = await json<SavedFilterResponse[]>(
        await full.api('GET', '/v1/filters?type=tasks'),
      )
      expect(listed.map((f) => f.id)).toContain(calls.id)
      expect(listed.every((f) => f.type === 'tasks')).toBe(true)
      // Личный фильтр пользователя ключ не видит.
      expect(listed.map((f) => f.id)).not.toContain(personal.id)

      const viaKey = await allPages(byKey(full), `/v1/tasks?filter_id=${calls.id}`)
      expect(viaKey).toEqual(allCalls())
      expect(await allPages(asAdmin, `/v1/tasks?filter_id=${calls.id}`, 3)).toEqual(viaKey)
      // Экран шлёт дерево в `filter=` — та же выдача.
      const tree = { and: [{ field: 'type', op: 'eq', value: callBack }] } as FilterGroup
      expect(await allPages(asAdmin, `/v1/tasks?filter=${q(tree)}`, 50)).toEqual(viaKey)

      const created = await json<SavedFilterResponse>(
        await full.api('POST', '/v1/filters', {
          body: {
            type: 'tasks',
            name: 'Зустрічі ключа',
            visibility: 'personal',
            conditions: { and: [{ field: 'type', op: 'eq', value: meeting }] },
          },
        }),
        201,
      )
      expect(created).toMatchObject({ type: 'tasks', apiKeyId: full.id, unavailableConditions: 0 })
      expect(await allPages(byKey(full), `/v1/tasks?filter_id=${created.id}`)).toEqual([
        tasks.managerMeeting,
      ])
    })

    it('filter_id, filter= и прежние параметры списка — через «І»', async () => {
      const byOwner = await allPages(
        byKey(full),
        `/v1/tasks?filter_id=${calls.id}&owner=${manager.id}`,
      )
      expect(byOwner).toEqual([tasks.managerCall, tasks.managerOnSecret].sort())
      const withDeal = await allPages(
        byKey(full),
        `/v1/tasks?filter_id=${calls.id}&filter=${q({ and: [{ field: 'deal', op: 'not_empty' }] })}`,
      )
      expect(withDeal).toEqual([tasks.managerCall, tasks.managerOnSecret].sort())
      // Явный done — ещё одно условие через «І»: выполненных задач «Передзвонити» нет.
      const done = await allPages(byKey(full), `/v1/tasks?filter_id=${calls.id}&done=true`)
      expect(done).toEqual([])
    })

    it('без done — все задачи, и с filter_id, и без него, сессией и ключом; явный done=false — только открытые', async () => {
      // Выполненная задача администратора со своей темой: в другие проверки файла не попадает.
      const subject = 'Виконана задача 17'
      const { id: doneTask } = await h.owner
        .insertInto('task')
        .values({
          project_id: projectA,
          type_id: meeting,
          subject,
          start_date: '2026-12-01',
          end_date: '2026-12-01',
          owner_id: admin.id,
          created_by: admin.id,
          done_at: '2026-12-02T09:00:00Z',
          done_by: admin.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const doneFilter = await createFilter(admin, projectA, {
        name: 'Виконані',
        conditions: {
          and: [
            { field: 'done', op: 'eq', value: true },
            { field: 'subject', op: 'eq', value: subject },
          ],
        },
      })
      // Сохранённый фильтр без условия по `done`: ему умолчание тоже не добавляет «открытые».
      const subjectFilter = await createFilter(admin, projectA, {
        name: 'Тема 17',
        conditions: { and: [{ field: 'subject', op: 'eq', value: subject }] },
      })
      const bySubject = q({ and: [{ field: 'subject', op: 'eq', value: subject }] })
      for (const caller of [byKey(full), asAdmin]) {
        // Сохранённый фильтр по выполненным находит их без done.
        expect(await allPages(caller, `/v1/tasks?filter_id=${doneFilter.id}`)).toEqual([doneTask])
        // Явный done применяется и с filter_id.
        expect(await allPages(caller, `/v1/tasks?filter_id=${doneFilter.id}&done=false`)).toEqual(
          [],
        )
        expect(await allPages(caller, `/v1/tasks?filter_id=${doneFilter.id}&done=true`)).toEqual([
          doneTask,
        ])
        expect(await allPages(caller, `/v1/tasks?filter_id=${subjectFilter.id}`)).toEqual([
          doneTask,
        ])
        // Без filter_id умолчания «только открытые» тоже нет (решение владельца 2026-12-05):
        // без done — открытые и выполненные, и с filter=, и без фильтра.
        expect(await allPages(caller, `/v1/tasks?filter=${bySubject}`)).toEqual([doneTask])
        expect(await allPages(caller, `/v1/tasks?filter=${bySubject}&done=false`)).toEqual([])
        expect(await allPages(caller, `/v1/tasks?filter=${bySubject}&done=all`)).toEqual([doneTask])
        const plain = await allPages(caller, '/v1/tasks')
        expect(plain).toContain(doneTask)
        expect(plain).toEqual(expect.arrayContaining(allCalls()))
        const open = await allPages(caller, '/v1/tasks?done=false')
        expect(open).not.toContain(doneTask)
        expect(open).toEqual(expect.arrayContaining(allCalls()))
        expect(await allPages(caller, '/v1/tasks?done=true')).toEqual([doneTask])
      }
    })

    it('ответ с filter_id несёт unavailableConditions; без filter_id поля нет', async () => {
      const page = await json<Page>(await full.api('GET', `/v1/tasks?filter_id=${calls.id}`))
      expect(page.unavailableConditions).toBe(0)
      const plain = await json<Page>(await full.api('GET', '/v1/tasks'))
      expect(plain).not.toHaveProperty('unavailableConditions')
    })

    it('условие по полю сделки, скрытому от роли ключа, не применяется и считается в unavailableConditions', async () => {
      expect(await allPages(asAdmin, `/v1/tasks?filter_id=${withHidden.id}`)).toEqual([
        tasks.managerOnSecret,
      ])
      const page = await json<Page>(
        await limitedFields.api('GET', `/v1/tasks?filter_id=${withHidden.id}&limit=200`),
      )
      expect(page.unavailableConditions).toBe(1)
      expect(page.data.map((t) => t.id).sort()).toEqual(allCalls())
      // В `filter=` то же поле — 422, как неизвестный код.
      const res = await limitedFields.api(
        'GET',
        `/v1/tasks?filter=${q({ and: [{ field: `deal.custom.${hiddenField.code}`, op: 'empty' }] })}`,
      )
      expect(res.status).toBe(422)
      expect(await problemOf(res)).toMatchObject({ code: 'CUSTOM_FIELD_UNKNOWN' })
    })

    it('«я» в сохранённом фильтре: у ключа — 400, у пользователя — он сам', async () => {
      const res = await full.api('GET', `/v1/tasks?filter_id=${withMe.id}`)
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toMatchObject({
        code: 'INVALID_TASK',
        details: { path: 'filter_id' },
      })
      expect(await allPages(asManager, `/v1/tasks?filter_id=${withMe.id}`)).toEqual(
        [tasks.managerCall, tasks.managerMeeting, tasks.managerOnSecret].sort(),
      )
    })

    it('неверный filter= — 400 INVALID_TASK с путём', async () => {
      const res = await asAdmin(
        `/v1/tasks?filter=${q({ and: [{ field: 'task.type', op: 'empty' }] })}`,
      )
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toMatchObject({
        code: 'INVALID_TASK',
        details: { path: 'filter.and.0.field' },
      })
    })
  })

  describe('охват задач роли фильтр не расширяет', () => {
    it('менеджер с охватом задач «свои» и общим фильтром «Передзвонити» — только свои задачи', async () => {
      const ids = await allPages(asManager, `/v1/tasks?filter_id=${calls.id}`)
      expect(ids).toEqual([tasks.managerCall, tasks.managerOnSecret].sort())
      expect(ids).not.toContain(tasks.colleagueCall)
      expect(ids).not.toContain(tasks.adminCall)
    })

    it('условие по сделке вне охвата сделок не раскрывает сделку — ни название, ни id в ответе', async () => {
      // Администратор (охват сделок «все») находит задачу менеджера на сделке «Омега».
      expect(await allPages(asAdmin, `/v1/tasks?filter_id=${omega.id}`)).toEqual([
        tasks.managerOnSecret,
      ])
      // Менеджер видит саму задачу, но сделка администратора вне его охвата сделок: условие по её
      // названию не находит ничего — ни «містить», ни «не містить».
      for (const path of [
        `/v1/tasks?filter_id=${omega.id}&limit=200`,
        `/v1/tasks?limit=200&filter=${q({ and: [{ field: 'deal.title', op: 'contains', value: 'Омега' }] })}`,
        `/v1/tasks?limit=200&filter=${q({ and: [{ field: 'deal.title', op: 'starts_with', value: 'Т' }] })}`,
      ]) {
        const res = await asManager(path)
        const text = await res.text()
        expect(res.status, text).toBe(200)
        expect((JSON.parse(text) as Page).data).toEqual([])
        expect(text).not.toContain('Омега')
        expect(text).not.toContain(secretDeal)
      }
      const notOmega = await allPages(
        asManager,
        `/v1/tasks?filter=${q({ and: [{ field: 'deal.title', op: 'not_contains', value: 'Омега' }] })}`,
      )
      expect(notOmega).toEqual([tasks.managerCall])
    })
  })

  describe('видимость и форма', () => {
    it('чужой личный фильтр — 404 FILTER_NOT_FOUND: ключу, администратору и коллеге', async () => {
      for (const res of [
        await full.api('GET', `/v1/tasks?filter_id=${personal.id}`),
        await asAdmin(`/v1/tasks?filter_id=${personal.id}`),
        await colleague.api('GET', `/v1/tasks?filter_id=${personal.id}`, { project: projectA }),
      ]) {
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      }
      expect(await allPages(asManager, `/v1/tasks?filter_id=${personal.id}`)).toEqual([
        tasks.managerMeeting,
      ])
    })

    it('фильтр сделок в /v1/tasks — 422 FILTER_TYPE_MISMATCH', async () => {
      for (const res of [
        await full.api('GET', `/v1/tasks?filter_id=${dealsFilter.id}`),
        await asAdmin(`/v1/tasks?filter_id=${dealsFilter.id}`),
      ]) {
        expect(res.status).toBe(422)
        expect(await problemOf(res)).toEqual({ code: 'FILTER_TYPE_MISMATCH' })
      }
      // И наоборот: фильтр задач в /v1/deals.
      const deals = await full.api('GET', `/v1/deals?filter_id=${calls.id}`)
      expect(deals.status).toBe(422)
    })

    it('не UUID — 400 INVALID_TASK; несуществующий UUID — 404', async () => {
      const bad = await full.api('GET', '/v1/tasks?filter_id=abc')
      expect(bad.status).toBe(400)
      expect(await problemOf(bad)).toMatchObject({
        code: 'INVALID_TASK',
        details: { path: 'filter_id' },
      })
      const missing = await full.api(
        'GET',
        '/v1/tasks?filter_id=00000000-0000-4000-8000-000000000000',
      )
      expect(missing.status).toBe(404)
    })
  })

  describe('изоляция проектов', () => {
    it('фильтр задач проекта A в контексте B — 404; условие по сделке не видит сделок другого проекта', async () => {
      const res = await keyB.api('GET', `/v1/tasks?filter_id=${calls.id}`)
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      expect(
        (await admin.api('GET', `/v1/tasks?filter_id=${calls.id}`, { project: projectB })).status,
      ).toBe(404)
      expect((await full.api('GET', `/v1/tasks?filter_id=${filterB.id}`)).status).toBe(404)
      expect((await full.api('GET', `/v1/filters/${filterB.id}`)).status).toBe(404)
      expect((await keyB.api('GET', `/v1/tasks?filter_id=${omega.id}`)).status).toBe(404)
      // «Угода: назва містить Омега» в B — только задача B, сделка A не находится.
      const byTitle = await allPages(
        byKey(keyB),
        `/v1/tasks?filter=${q({ and: [{ field: 'deal.title', op: 'contains', value: 'Омега' }] })}`,
      )
      expect(byTitle).toHaveLength(1)
      expect(byTitle).not.toContain(tasks.managerOnSecret)
      // Этап проекта A в фильтре проекта B — ни одной задачи.
      const byStage = await allPages(
        byKey(keyB),
        `/v1/tasks?filter=${q({ and: [{ field: 'deal.stage', op: 'eq', value: stageA }] })}`,
      )
      expect(byStage).toEqual([])
    })
  })

  describe('описание OpenAPI', () => {
    it('описывает filter и filter_id у /tasks и type=tasks у /filters', async () => {
      const app = createApp({ auth: h.auth, db: h.appDb })
      type Parameter = {
        name: string
        in: string
        description?: string
        schema?: { enum?: string[] }
      }
      type Operation = { description?: string; parameters?: Parameter[] }
      const doc = await json<{ paths: Record<string, Record<string, Operation>> }>(
        await app.request('http://localhost/v1/openapi.json'),
      )
      const list = doc.paths['/tasks']?.get
      const filter = list?.parameters?.find((p) => p.name === 'filter')
      const filterId = list?.parameters?.find((p) => p.name === 'filter_id')
      expect(filter?.in).toBe('query')
      expect(filter?.description).toContain('deal.')
      expect(filterId?.in).toBe('query')
      const text = `${list?.description ?? ''} ${filterId?.description ?? ''}`
      expect(text).toContain('FILTER_NOT_FOUND')
      expect(text).toContain('FILTER_TYPE_MISMATCH')
      expect(text).toContain('unavailableConditions')
      const type = doc.paths['/filters']?.get?.parameters?.find((p) => p.name === 'type')
      expect(type?.schema?.enum).toContain('tasks')
      expect(type?.description ?? '').not.toContain('FILTER_TYPE_UNSUPPORTED')
    })
  })
})
