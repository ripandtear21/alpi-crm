import { ROLE_TEMPLATES, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { purgeProjectTrash } from '../trash/purge.ts'
import { TRASH_PURGERS } from '../trash/purgers.ts'
import type { TaskOwner, TaskView } from './tasks.ts'

// Задачи по сессии (тикет crm-tasks/04) на настоящем PostgreSQL, API ходит ролью приложения:
// охват задач по ролям (свои, команда, все), передача и назначение ответственного, привязка к
// сделке по охвату сделок, изоляция проектов, фильтры и курсор списка, список ответственных,
// корзина «Кошик», описание OpenAPI. Все имена и темы — выдуманные.
//
// Проект А: администратор (охват «все»), тимлид и менеджер его команды «Північ», менеджер без
// команды, отключённый участник. Проект Б — свой администратор задач нет. Проект В — фильтры.

const MANAGER = ROLE_TEMPLATES.find((t) => t.key === 'manager')?.permissions as RolePermissions

interface Page<T> {
  data: T[]
  next_cursor: string | null
}

/** Дата YYYY-MM-DD в часовом поясе проекта (Europe/Kyiv по умолчанию), со сдвигом в днях. */
function kyivDate(shiftDays = 0): string {
  const now = new Date(Date.now() + shiftDays * 24 * 60 * 60 * 1000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(now)
}

describe('задачи по сессии', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let lead: SignedInUser
  let mate: SignedInUser
  let loner: SignedInUser
  let disabled: SignedInUser
  /** Участник только проекта Б: ответственным задачи проекта А его не назначить. */
  let outsider: SignedInUser
  /** Охват задач «все» на чтение, охват сделок «свои»: режим filter — по задачам. */
  let watcher: SignedInUser
  /** Охват контактов «все», но без права «контакти: бачити». */
  let blind: SignedInUser
  let projectA: string
  let projectB: string
  let projectC: string
  /** Только для теста «overdue и done»: даты от сегодняшней не пересекаются с чужими задачами. */
  let projectD: string
  let typeA: string
  let archivedTypeA: string
  let typeC: string
  let typeD: string
  let pipelineA: { id: string; stage: string }
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  async function typeOf(projectId: string, name: string, archived = false): Promise<string> {
    const { id } = await h.owner
      .insertInto('task_type')
      .values({
        project_id: projectId,
        name,
        icon: 'call',
        sort: 100 + ++counter,
        archived_at: archived ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function contact(projectId = projectA, deleted = false): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: projectId,
        first_name: `Людина ${++counter}`,
        deleted_at: deleted ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function deal(owner: string | null): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectA,
        title: `Угода ${++counter}`,
        pipeline_id: pipelineA.id,
        stage_id: pipelineA.stage,
        primary_contact_id: await contact(),
        owner_id: owner,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function taskCount(): Promise<number> {
    const row = await h.owner
      .selectFrom('task')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow()
    return Number(row.n)
  }

  /** Задача через API от имени `user`. */
  async function create(
    user: SignedInUser,
    body: Record<string, unknown>,
    project = projectA,
  ): Promise<TaskView> {
    return json<TaskView>(
      await user.api('POST', '/v1/tasks', {
        project,
        body: {
          typeId: project === projectC ? typeC : project === projectD ? typeD : typeA,
          startDate: '2026-12-10',
          ...body,
        },
      }),
      201,
    )
  }

  async function list(
    user: SignedInUser,
    query: string,
    project = projectA,
  ): Promise<Page<TaskView>> {
    return json<Page<TaskView>>(await user.api('GET', `/v1/tasks?${query}`, { project }))
  }

  /** Все страницы списка по `limit` строк. */
  async function all(user: SignedInUser, query: string, project: string, limit: number) {
    const ids: string[] = []
    let cursor: string | null = null
    for (let pages = 0; pages < 50; pages++) {
      const page: Page<TaskView> = await list(
        user,
        `${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        project,
      )
      ids.push(...page.data.map((t) => t.id))
      cursor = page.next_cursor
      if (!cursor) break
    }
    return ids
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_tasks_api')
    admin = await h.signIn('owner')
    lead = await h.signIn()
    mate = await h.signIn()
    loner = await h.signIn()
    disabled = await h.signIn()
    outsider = await h.signIn()
    watcher = await h.signIn()
    blind = await h.signIn()
    projectA = (await h.createProject(admin, 'Задачі А')).id
    projectB = (await h.createProject(admin, 'Задачі Б')).id
    projectC = (await h.createProject(admin, 'Задачі В')).id
    projectD = (await h.createProject(admin, 'Задачі Г')).id
    await h.addMember(projectA, lead.id, 'teamlead')
    await h.addMember(projectA, mate.id, 'manager')
    await h.addMember(projectA, loner.id, 'manager')
    await h.addMember(projectA, disabled.id, 'manager')
    await h.addMember(projectA, watcher.id, 'manager')
    await h.addMember(projectA, blind.id, 'manager')
    await h.addMember(projectB, outsider.id, 'manager')
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', projectA)
      .where('user_id', '=', disabled.id)
      .execute()
    // Тимлид команды — её участник: проверка базы отложена до конца транзакции.
    await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Північ', lead_user_id: lead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values(
          [lead.id, mate.id].map((userId) => ({
            project_id: projectA,
            team_id: team.id,
            user_id: userId,
          })),
        )
        .execute()
    })
    const watcherRole = await createRole(h, projectA, {
      ...MANAGER,
      actions: { ...MANAGER.actions, tasks: ['view', 'create', 'edit', 'delete'] },
      scopes: {
        ...MANAGER.scopes,
        tasks: { read: 'all', write: 'own' },
        deals: { read: 'own', write: 'own' },
        contacts: { read: 'all', write: 'own' },
      },
    })
    await h.owner
      .updateTable('project_member')
      .set({ role_id: watcherRole })
      .where('project_id', '=', projectA)
      .where('user_id', '=', watcher.id)
      .execute()

    const blindRole = await createRole(h, projectA, {
      ...MANAGER,
      actions: { ...MANAGER.actions, contacts: [] },
      scopes: { ...MANAGER.scopes, contacts: { read: 'all', write: 'all' } },
    })
    await h.owner
      .updateTable('project_member')
      .set({ role_id: blindRole })
      .where('project_id', '=', projectA)
      .where('user_id', '=', blind.id)
      .execute()
    typeA = await typeOf(projectA, 'Дзвінок (тест)')
    archivedTypeA = await typeOf(projectA, 'Старий тип', true)
    typeC = await typeOf(projectC, 'Зустріч (тест)')
    typeD = await typeOf(projectD, 'Зустріч (тест)')
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectA, code: 'tasks', name: 'Воронка задач', position: 50 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectA, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipelineA = { id: pipeline.id, stage: stage.id }
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('создание и карточка', () => {
    it('пустая тема — название типа; по умолчанию ответственный — сам, на день, busy', async () => {
      const task = await create(mate, { subject: '  ' })
      expect(task).toMatchObject({
        typeId: typeA,
        subject: 'Дзвінок (тест)',
        startDate: '2026-12-10',
        startTime: null,
        endDate: '2026-12-10',
        endTime: null,
        priority: null,
        busy: 'busy',
        ownerId: mate.id,
        dealId: null,
        contactIds: [],
        doneAt: null,
        result: null,
        createdBy: mate.id,
        createdByApiKeyId: null,
      })
      const card = await json<TaskView>(
        await mate.api('GET', `/v1/tasks/${task.id}`, { project: projectA }),
      )
      expect(card).toEqual(task)
    })

    it('архивный тип — 422, чужой тип — 404, конец раньше начала — 400', async () => {
      const archived = await mate.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: archivedTypeA, startDate: '2026-12-10' },
      })
      expect(archived.status).toBe(422)
      expect(await problemOf(archived)).toEqual({ code: 'TASK_TYPE_ARCHIVED' })
      const foreign = await mate.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeC, startDate: '2026-12-10' },
      })
      expect(foreign.status).toBe(404)
      expect(await problemOf(foreign)).toEqual({ code: 'TASK_TYPE_NOT_FOUND' })
      const backwards = await mate.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', endDate: '2026-12-09' },
      })
      expect(backwards.status).toBe(400)
      expect(await problemOf(backwards)).toEqual(pathError('INVALID_TASK', 'endDate'))
      const endTimeAlone = await mate.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', endTime: '10:00' },
      })
      expect(endTimeAlone.status).toBe(400)
      const unknownKey = await mate.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', title: 'x' },
      })
      expect(await problemOf(unknownKey)).toEqual(pathError('INVALID_TASK', 'title'))
    })

    it('люди и организация — только живые записи своего проекта', async () => {
      const [one, two] = [await contact(), await contact()]
      const task = await create(admin, { contactIds: [one, two] })
      expect([...task.contactIds].sort()).toEqual([one, two].sort())
      const before = await taskCount()
      const trashed = await contact(projectA, true)
      const res = await admin.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', contactIds: [one, trashed] },
      })
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({
        code: 'CONTACT_NOT_FOUND',
        details: { contactId: trashed },
      })
      const foreign = await admin.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', contactIds: [await contact(projectB)] },
      })
      expect(foreign.status).toBe(404)
      const organizationB = await h.owner
        .insertInto('organization')
        .values({ project_id: projectB, name: 'Організація Б' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const org = await admin.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', organizationId: organizationB.id },
      })
      expect(org.status).toBe(404)
      expect(await problemOf(org)).toEqual({ code: 'ORGANIZATION_NOT_FOUND' })
      // Ответ 4xx фиксирует транзакцию запроса: проверки идут до записи, задач не прибавилось.
      expect(await taskCount()).toBe(before)
    })
  })

  describe('люди задачи — по охвату контактов роли', () => {
    /** Контакт, созданный пользователем `user`: в его охвате контактов «свои». */
    async function contactOf(user: SignedInUser): Promise<string> {
      const { id } = await h.owner
        .insertInto('contact')
        .values({
          project_id: projectA,
          first_name: `Своя людина ${++counter}`,
          created_by: user.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }

    async function taskEvents(taskId: string): Promise<string[]> {
      const rows = await h.owner
        .selectFrom('webhook_event')
        .select('type')
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', taskId)
        .execute()
      return rows.map((r) => r.type).sort()
    }

    it('менеджер «свои»: чужой контакт — 404, как несуществующий; задача не меняется', async () => {
      const own = await contactOf(mate)
      const foreign = await contact()
      const before = await taskCount()
      const res = await mate.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', contactIds: [foreign] },
      })
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({
        code: 'CONTACT_NOT_FOUND',
        details: { contactId: foreign },
      })
      expect(await taskCount()).toBe(before)

      const task = await create(mate, { contactIds: [own] })
      expect(task.contactIds).toEqual([own])
      const patch = await mate.api('PATCH', `/v1/tasks/${task.id}`, {
        project: projectA,
        body: { subject: 'Нова тема', contactIds: [own, foreign] },
      })
      expect(patch.status).toBe(404)
      expect(await problemOf(patch)).toEqual({
        code: 'CONTACT_NOT_FOUND',
        details: { contactId: foreign },
      })
      const after = await json<TaskView>(
        await mate.api('GET', `/v1/tasks/${task.id}`, { project: projectA }),
      )
      expect(after).toEqual(task)
      expect(await taskEvents(task.id)).toEqual(['task.created'])
    })

    it('контакт в охвате чтения, но вне охвата изменения — тоже 404', async () => {
      const foreign = await contact()
      const res = await watcher.api('POST', '/v1/tasks', {
        project: projectA,
        body: {
          typeId: typeA,
          startDate: '2026-12-10',
          ownerId: watcher.id,
          contactIds: [foreign],
        },
      })
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({
        code: 'CONTACT_NOT_FOUND',
        details: { contactId: foreign },
      })
      const own = await contactOf(watcher)
      const task = await create(watcher, { ownerId: watcher.id, contactIds: [own] })
      expect(task.contactIds).toEqual([own])
    })

    it('слитый контакт не привязывается даже при охвате «все»', async () => {
      const keeper = await contact()
      const merged = await contact()
      await h.owner
        .updateTable('contact')
        .set({ merged_into_id: keeper, merged_at: new Date() })
        .where('id', '=', merged)
        .execute()
      const res = await admin.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', contactIds: [merged] },
      })
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({
        code: 'CONTACT_NOT_FOUND',
        details: { contactId: merged },
      })
    })

    it('без права «контакти: бачити» людей к задаче не привязать', async () => {
      const own = await contactOf(blind)
      const res = await blind.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', contactIds: [own] },
      })
      expect(res.status).toBe(404)
      const plain = await create(blind, {})
      expect(plain.contactIds).toEqual([])
    })

    it('контакт вне охвата чтения, но в охвате изменения — тоже 404', async () => {
      const member = await h.owner
        .selectFrom('project_member')
        .select('role_id')
        .where('project_id', '=', projectA)
        .where('user_id', '=', blind.id)
        .executeTakeFirstOrThrow()
      const wideWrite = await createRole(h, projectA, {
        ...MANAGER,
        scopes: { ...MANAGER.scopes, contacts: { read: 'own', write: 'all' } },
      })
      const setRole = (roleId: string) =>
        h.owner
          .updateTable('project_member')
          .set({ role_id: roleId })
          .where('project_id', '=', projectA)
          .where('user_id', '=', blind.id)
          .execute()
      await setRole(wideWrite)
      try {
        const foreign = await contact()
        const res = await blind.api('POST', '/v1/tasks', {
          project: projectA,
          body: { typeId: typeA, startDate: '2026-12-10', contactIds: [foreign] },
        })
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({
          code: 'CONTACT_NOT_FOUND',
          details: { contactId: foreign },
        })
        const own = await contactOf(blind)
        const task = await create(blind, { contactIds: [own] })
        expect(task.contactIds).toEqual([own])
      } finally {
        await setRole(member.role_id)
      }
    })

    it('уже привязанный человек вне охвата не мешает изменить задачу', async () => {
      const foreign = await contact()
      const task = await create(admin, { ownerId: mate.id, contactIds: [foreign] })
      const own = await contactOf(mate)
      const moved = await json<TaskView>(
        await mate.api('PATCH', `/v1/tasks/${task.id}`, {
          project: projectA,
          body: { contactIds: [foreign, own] },
        }),
      )
      expect([...moved.contactIds].sort()).toEqual([foreign, own].sort())
    })
  })

  describe('охват', () => {
    it('менеджер «свои»: чужая задача — 404 и её нет в списке; своя — видна', async () => {
      const foreign = await create(admin, { subject: 'Задача адміна', ownerId: admin.id })
      const mine = await create(loner, { subject: 'Задача самітника' })
      const res = await loner.api('GET', `/v1/tasks/${foreign.id}`, { project: projectA })
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({ code: 'TASK_NOT_FOUND' })
      const ids = await all(loner, 'done=all', projectA, 50)
      expect(ids).toContain(mine.id)
      expect(ids).not.toContain(foreign.id)
      for (const path of [`/v1/tasks/${foreign.id}`, `/v1/tasks/${foreign.id}/complete`]) {
        const write = await loner.api(path.endsWith('complete') ? 'POST' : 'PATCH', path, {
          project: projectA,
          body: path.endsWith('complete') ? {} : { subject: 'Чуже' },
        })
        expect(write.status).toBe(404)
      }
    })

    it('менеджер «свои» ставит ответственным другого участника (201) — и больше не видит задачу', async () => {
      // Тикет crm-tasks/14: ответственный — любой действующий участник проекта, как в Pipedrive.
      const given = await create(loner, { subject: 'Для колеги', ownerId: mate.id })
      expect(given.ownerId).toBe(mate.id)
      const card = await loner.api('GET', `/v1/tasks/${given.id}`, { project: projectA })
      expect(card.status).toBe(404)
      expect(await all(loner, 'done=all', projectA, 50)).not.toContain(given.id)
      const theirs = await json<TaskView>(
        await mate.api('GET', `/v1/tasks/${given.id}`, { project: projectA }),
      )
      expect(theirs.ownerId).toBe(mate.id)
    })

    it('отключённого участника и пользователя другого проекта не назначить — 422, у любой роли', async () => {
      for (const user of [loner, admin]) {
        for (const ownerId of [disabled.id, outsider.id]) {
          const res = await user.api('POST', '/v1/tasks', {
            project: projectA,
            body: { typeId: typeA, startDate: '2026-12-10', ownerId },
          })
          expect(res.status).toBe(422)
          expect(await problemOf(res)).toEqual({ code: 'OWNER_NOT_MEMBER' })
        }
      }
      const task = await create(loner, {})
      for (const ownerId of [disabled.id, outsider.id]) {
        const transfer = await loner.api('PATCH', `/v1/tasks/${task.id}`, {
          project: projectA,
          body: { ownerId },
        })
        expect(transfer.status).toBe(422)
      }
      const after = await json<TaskView>(
        await loner.api('GET', `/v1/tasks/${task.id}`, { project: projectA }),
      )
      expect(after.ownerId).toBe(loner.id)
    })

    it('сделка вне охвата сделок — 403; своя и общей очереди — можно', async () => {
      const adminDeal = await deal(admin.id)
      const res = await loner.api('POST', '/v1/tasks', {
        project: projectA,
        body: { typeId: typeA, startDate: '2026-12-10', dealId: adminDeal },
      })
      expect(res.status).toBe(403)
      expect(await problemOf(res)).toEqual(pathError('PERMISSION_DENIED', 'dealId'))
      const own = await create(loner, { dealId: await deal(loner.id) })
      expect(own.dealId).not.toBeNull()
      const queue = await create(loner, { dealId: await deal(null) })
      expect(queue.dealId).not.toBeNull()
      const relink = await loner.api('PATCH', `/v1/tasks/${own.id}`, {
        project: projectA,
        body: { dealId: adminDeal },
      })
      expect(relink.status).toBe(403)
    })

    it('задачу в охвате чтения, но не записи, не меняют, не передают, не закрывают и не удаляют — 403', async () => {
      const task = await create(admin, { subject: 'Видна, але не моя', ownerId: admin.id })
      const seen = await json<TaskView>(
        await watcher.api('GET', `/v1/tasks/${task.id}`, { project: projectA }),
      )
      expect(seen.ownerId).toBe(admin.id)
      const attempts: [Parameters<SignedInUser['api']>[0], string, unknown][] = [
        ['PATCH', `/v1/tasks/${task.id}`, { ownerId: watcher.id }],
        ['PATCH', `/v1/tasks/${task.id}`, { subject: 'Чужа тема' }],
        ['POST', `/v1/tasks/${task.id}/complete`, { result: 'completed' }],
        ['DELETE', `/v1/tasks/${task.id}`, undefined],
      ]
      for (const [method, path, body] of attempts) {
        const res = await watcher.api(method, path, {
          project: projectA,
          ...(body === undefined ? {} : { body }),
        })
        expect([method, path, res.status]).toEqual([method, path, 403])
        expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
      }
      const after = await json<TaskView>(
        await admin.api('GET', `/v1/tasks/${task.id}`, { project: projectA }),
      )
      expect(after).toEqual(task)
    })

    it('тимлид: задачу команды передаёт любому участнику — и она уходит из его охвата', async () => {
      const mates = await create(mate, { subject: 'Задача команди' })
      const seen = await json<TaskView>(
        await lead.api('GET', `/v1/tasks/${mates.id}`, { project: projectA }),
      )
      expect(seen.ownerId).toBe(mate.id)
      const moved = await json<TaskView>(
        await lead.api('PATCH', `/v1/tasks/${mates.id}`, {
          project: projectA,
          body: { ownerId: lead.id },
        }),
      )
      expect(moved.ownerId).toBe(lead.id)
      const out = await json<TaskView>(
        await lead.api('PATCH', `/v1/tasks/${mates.id}`, {
          project: projectA,
          body: { ownerId: loner.id },
        }),
      )
      expect(out.ownerId).toBe(loner.id)
      const gone = await lead.api('GET', `/v1/tasks/${mates.id}`, { project: projectA })
      expect(gone.status).toBe(404)
      const back = await lead.api('PATCH', `/v1/tasks/${mates.id}`, {
        project: projectA,
        body: { ownerId: lead.id },
      })
      expect(back.status).toBe(404)
    })

    it('менеджер «свои» передаёт свою задачу коллеге; чужую — нет (404), и вернуть переданную не может', async () => {
      const own = await create(mate, { subject: 'Передам колезі' })
      const given = await json<TaskView>(
        await mate.api('PATCH', `/v1/tasks/${own.id}`, {
          project: projectA,
          body: { ownerId: loner.id },
        }),
      )
      expect(given.ownerId).toBe(loner.id)
      const gone = await mate.api('GET', `/v1/tasks/${own.id}`, { project: projectA })
      expect(gone.status).toBe(404)
      expect(await problemOf(gone)).toEqual({ code: 'TASK_NOT_FOUND' })
      const back = await mate.api('PATCH', `/v1/tasks/${own.id}`, {
        project: projectA,
        body: { ownerId: mate.id },
      })
      expect(back.status).toBe(404)
      const foreign = await create(admin, { subject: 'Чужа для мене', ownerId: admin.id })
      const steal = await mate.api('PATCH', `/v1/tasks/${foreign.id}`, {
        project: projectA,
        body: { ownerId: mate.id },
      })
      expect(steal.status).toBe(404)
      const after = await json<TaskView>(
        await admin.api('GET', `/v1/tasks/${foreign.id}`, { project: projectA }),
      )
      expect(after.ownerId).toBe(admin.id)
    })

    it('задача в корзине — 404 в карточке и нет в списке', async () => {
      const task = await create(admin, { subject: 'Скоро в кошик' })
      await json(await admin.api('DELETE', `/v1/tasks/${task.id}`, { project: projectA }), 204)
      const res = await admin.api('GET', `/v1/tasks/${task.id}`, { project: projectA })
      expect(res.status).toBe(404)
      expect(await all(admin, 'done=all', projectA, 200)).not.toContain(task.id)
    })
  })

  it('изоляция: задача проекта A из контекста B — 404, в списке B её нет', async () => {
    const task = await create(admin, { subject: 'Задача проєкту А' })
    const res = await admin.api('GET', `/v1/tasks/${task.id}`, { project: projectB })
    expect(res.status).toBe(404)
    const patch = await admin.api('PATCH', `/v1/tasks/${task.id}`, {
      project: projectB,
      body: { subject: 'Зламати' },
    })
    expect(patch.status).toBe(404)
    expect(await all(admin, 'done=all', projectB, 200)).not.toContain(task.id)
  })

  describe('список: фильтры и курсор', () => {
    it('период пересекает задачу на несколько дней', async () => {
      const long = await create(
        admin,
        { subject: 'Довга', startDate: '2026-12-10', endDate: '2026-12-14' },
        projectC,
      )
      const ids = async (query: string) =>
        (await list(admin, `${query}&done=all`, projectC)).data.map((t) => t.id)
      expect(await ids('from=2026-12-12&to=2026-12-12')).toContain(long.id)
      expect(await ids('from=2026-12-14&to=2026-12-20')).toContain(long.id)
      expect(await ids('from=2026-12-01&to=2026-12-10')).toContain(long.id)
      expect(await ids('from=2026-12-15')).not.toContain(long.id)
      expect(await ids('to=2026-12-09')).not.toContain(long.id)
    })

    it('overdue и done дают верные наборы', async () => {
      const past = kyivDate(-2)
      const future = kyivDate(2)
      const overdueDay = await create(admin, { startDate: past }, projectD)
      const overdueTimed = await create(
        admin,
        { startDate: past, startTime: '10:00', endTime: '11:00' },
        projectD,
      )
      const upcoming = await create(admin, { startDate: future, startTime: '09:00' }, projectD)
      const done = await create(admin, { startDate: past }, projectD)
      await json(
        await admin.api('POST', `/v1/tasks/${done.id}/complete`, {
          project: projectD,
          body: { result: 'completed' },
        }),
      )
      const period = `from=${past}&to=${future}`
      const ids = async (query: string) => all(admin, `${period}&${query}`, projectD, 50)
      expect((await ids('overdue=true')).sort()).toEqual([overdueDay.id, overdueTimed.id].sort())
      // Без `done` — и выполненные (тикет crm-filters/39): выполненная не просрочена.
      expect((await ids('overdue=false')).sort()).toEqual([upcoming.id, done.id].sort())
      expect(await ids('overdue=false&done=false')).toEqual([upcoming.id])
      expect((await ids('done=false')).sort()).toEqual(
        [overdueDay.id, overdueTimed.id, upcoming.id].sort(),
      )
      expect(await ids('done=true')).toEqual([done.id])
      expect((await ids('done=all')).sort()).toEqual(
        [overdueDay.id, overdueTimed.id, upcoming.id, done.id].sort(),
      )
      // Без `done` — все задачи, открытые и выполненные (решение владельца 2026-12-05).
      expect((await ids('')).sort()).toEqual(
        [overdueDay.id, overdueTimed.id, upcoming.id, done.id].sort(),
      )
    })

    it('ответственный, тип, сделка, человек, организация', async () => {
      const person = await contact(projectC)
      const organization = await h.owner
        .insertInto('organization')
        .values({ project_id: projectC, name: 'Організація В' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const otherType = await typeOf(projectC, 'Лист (тест)')
      const linked = await create(
        admin,
        {
          startDate: '2027-01-05',
          contactIds: [person],
          organizationId: organization.id,
          typeId: otherType,
        },
        projectC,
      )
      const plain = await create(admin, { startDate: '2027-01-05' }, projectC)
      const ids = async (query: string) =>
        (await list(admin, `from=2027-01-05&to=2027-01-05&${query}`, projectC)).data.map(
          (t) => t.id,
        )
      expect(await ids(`contact=${person}`)).toEqual([linked.id])
      expect(await ids(`organization=${organization.id}`)).toEqual([linked.id])
      expect(await ids(`type=${otherType}`)).toEqual([linked.id])
      expect((await ids(`owner=${admin.id}`)).sort()).toEqual([linked.id, plain.id].sort())
      expect(await ids(`owner=${lead.id}`)).toEqual([])
      const bad = await admin.api('GET', '/v1/tasks?from=2027-13-40', { project: projectC })
      expect(bad.status).toBe(400)
      const badCursor = await admin.api('GET', '/v1/tasks?cursor=abc', { project: projectC })
      expect(badCursor.status).toBe(400)
    })

    it('сортировка по началу; курсор не теряет и не дублирует строки при равном начале', async () => {
      const day = '2027-02-01'
      const created: string[] = []
      for (const startTime of [null, '09:00', '09:00', '09:00', null, '18:30', '09:00']) {
        created.push((await create(admin, { startDate: day, startTime }, projectC)).id)
      }
      created.push((await create(admin, { startDate: '2027-02-02' }, projectC)).id)
      const query = `from=${day}&to=2027-02-02`
      const whole = (await list(admin, `${query}&limit=200`, projectC)).data
      expect(whole.map((t) => t.id).sort()).toEqual([...created].sort())
      const order = whole.map((t) => `${t.startDate} ${t.startTime ?? ''}`)
      expect(order).toEqual([...order].sort())
      // Задача на день — раньше задач со временем того же дня.
      expect(whole[0]?.startTime).toBeNull()
      expect(whole[1]?.startTime).toBeNull()
      for (const limit of [1, 2, 3]) {
        expect(await all(admin, query, projectC, limit)).toEqual(whole.map((t) => t.id))
      }
    })
  })

  describe('GET /v1/tasks/owners', () => {
    const names = (owners: TaskOwner[]) => owners.map((o) => o.id).sort()

    /** Действующие участники проекта А: без отключённого и без участника только проекта Б. */
    const activeA = () => [admin.id, lead.id, mate.id, loner.id, watcher.id, blind.id].sort()

    it('режим write у любой роли — все действующие участники проекта по имени', async () => {
      for (const user of [mate, lead, watcher, admin]) {
        const owners = await json<TaskOwner[]>(
          await user.api('GET', '/v1/tasks/owners?for=write', { project: projectA }),
        )
        expect(names(owners)).toEqual(activeA())
      }
    })

    it('режим filter — по охвату чтения задач, а не сделок; без отключённых', async () => {
      const owners = await json<TaskOwner[]>(
        await watcher.api('GET', '/v1/tasks/owners?for=filter', { project: projectA }),
      )
      expect(names(owners)).toEqual(activeA())
      // Охват чтения «свои» — в фильтре только сам: режим filter охват по-прежнему сужает.
      const own = await json<TaskOwner[]>(
        await mate.api('GET', '/v1/tasks/owners?for=filter', { project: projectA }),
      )
      expect(names(own)).toEqual([mate.id])
      const dealsOwners = await json<TaskOwner[]>(
        await watcher.api('GET', '/v1/deals/owners', { project: projectA }),
      )
      expect(names(dealsOwners)).toEqual([watcher.id])
      const bad = await watcher.api('GET', '/v1/tasks/owners?for=all', { project: projectA })
      expect(bad.status).toBe(400)
    })
  })

  describe('корзина', () => {
    it('удалённая задача — в «Кошику»; восстановить и удалить окончательно', async () => {
      const task = await create(admin, { subject: 'Задача для кошика' })
      await json(await admin.api('DELETE', `/v1/tasks/${task.id}`, { project: projectA }), 204)
      const trash = await json<{ data: { id: string; title: string; type: string }[] }>(
        await admin.api('GET', '/v1/trash?type=task', { project: projectA }),
      )
      expect(trash.data.find((item) => item.id === task.id)).toMatchObject({
        type: 'task',
        title: 'Задача для кошика',
        deletedByName: expect.any(String),
        record: null,
      })
      const restored = await json<TaskView>(
        await admin.api('POST', `/v1/tasks/${task.id}/restore`, { project: projectA, body: {} }),
      )
      expect(restored.id).toBe(task.id)
      await json(await admin.api('GET', `/v1/tasks/${task.id}`, { project: projectA }))
      const again = await admin.api('POST', `/v1/tasks/${task.id}/restore`, {
        project: projectA,
        body: {},
      })
      expect(again.status).toBe(409)
      expect(await problemOf(again)).toEqual({ code: 'NOT_IN_TRASH' })

      await json(await admin.api('DELETE', `/v1/tasks/${task.id}`, { project: projectA }), 204)
      await json(
        await admin.api('DELETE', `/v1/tasks/${task.id}/permanent`, { project: projectA }),
        204,
      )
      const gone = await h.owner
        .selectFrom('task')
        .select('id')
        .where('id', '=', task.id)
        .executeTakeFirst()
      expect(gone).toBeUndefined()
      const history = await h.owner
        .selectFrom('change_log')
        .select('id')
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', task.id)
        .execute()
      expect(history).toEqual([])
    })

    it('чужая задача в корзине не видна менеджеру «свои»', async () => {
      const task = await create(admin, { subject: 'Чужа в кошику' })
      await json(await admin.api('DELETE', `/v1/tasks/${task.id}`, { project: projectA }), 204)
      const trashRole = await createRole(h, projectA, {
        ...MANAGER,
        actions: { ...MANAGER.actions, trash: ['view', 'edit', 'delete'] },
      })
      await h.owner
        .updateTable('project_member')
        .set({ role_id: trashRole })
        .where('project_id', '=', projectA)
        .where('user_id', '=', loner.id)
        .execute()
      const trash = await json<{ data: { id: string }[] }>(
        await loner.api('GET', '/v1/trash?type=task', { project: projectA }),
      )
      expect(trash.data.map((item) => item.id)).not.toContain(task.id)
      const restore = await loner.api('POST', `/v1/tasks/${task.id}/restore`, {
        project: projectA,
        body: {},
      })
      expect(restore.status).toBe(404)
    })

    it('через 30 дней задача из корзины удаляется сама', async () => {
      const task = await create(admin, { subject: 'Стара в кошику' })
      await json(await admin.api('DELETE', `/v1/tasks/${task.id}`, { project: projectA }), 204)
      await h.owner
        .updateTable('task')
        .set({ deleted_at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
        .where('id', '=', task.id)
        .execute()
      const deleted = await purgeProjectTrash(h.appDb, projectA, TRASH_PURGERS)
      expect(deleted.task).toBeGreaterThanOrEqual(1)
      const gone = await h.owner
        .selectFrom('task')
        .select('id')
        .where('id', '=', task.id)
        .executeTakeFirst()
      expect(gone).toBeUndefined()
    })
  })

  it('GET /v1/openapi.json описывает маршруты задач и события task.*', async () => {
    const doc = (await (await h.request('GET', '/v1/openapi.json')).json()) as {
      paths: Record<string, Record<string, unknown>>
      webhooks: Record<string, unknown>
      components: { schemas: Record<string, unknown> }
    }
    const routes = Object.entries(doc.paths)
      .filter(([path]) => path.startsWith('/tasks'))
      .flatMap(([path, methods]) => Object.keys(methods).map((m) => `${m} ${path}`))
      .sort()
    expect(routes).toEqual(
      [
        'get /tasks',
        'post /tasks',
        'get /tasks/owners',
        'get /tasks/{id}',
        'patch /tasks/{id}',
        'delete /tasks/{id}',
        'post /tasks/{id}/complete',
        'post /tasks/{id}/reopen',
        // Файлы задачи (тикет crm-pipedrive-sync/46); стереть окончательно ключ не может.
        'get /tasks/{id}/files',
        'post /tasks/{id}/files',
        'post /tasks/{id}/files/link',
        'get /tasks/{id}/files/{fileId}',
        'delete /tasks/{id}/files/{fileId}',
        'post /tasks/{id}/files/{fileId}/restore',
        'get /tasks/{id}/from-pipedrive',
      ].sort(),
    )
    expect(Object.keys(doc.webhooks)).toEqual(
      expect.arrayContaining(['task.created', 'task.updated', 'task.completed', 'task.deleted']),
    )
    expect(doc.components.schemas).toHaveProperty('Task')
    expect(doc.components.schemas).toHaveProperty('EventTaskCompleted')
  })
})
