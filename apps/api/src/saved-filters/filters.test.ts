import { randomUUID } from 'node:crypto'
import {
  type FilterGroup,
  fullPermissions,
  ROLE_TEMPLATES,
  type RolePermissions,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// API /v1/filters сессией (тикет crm-filters/04; .scratch/crm-filters/spec.md, «API») на
// настоящем PostgreSQL, API ходит ролью приложения: кто какие фильтры видит, кто меняет и
// удаляет, проект B не видит фильтров проекта A, изменение общего
// фильтра пишется в журнал проекта, маршруты — в описании OpenAPI. Имена — выдуманные.

const OPEN: FilterGroup = { and: [{ field: 'status', op: 'eq', value: 'open' }] }
const WON: FilterGroup = { and: [{ field: 'status', op: 'eq', value: 'won' }] }

describe('API /v1/filters сессией', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let head: SignedInUser
  let teamlead: SignedInUser
  /** Менеджер в команде тимлида. */
  let member: SignedInUser
  /** Менеджер вне команд. */
  let colleague: SignedInUser
  /** Менеджер другой команды. */
  let stranger: SignedInUser
  let projectA: string
  let projectB: string
  let teamA: string
  let teamB: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  async function team(projectId: string, name: string, lead: string, members: string[]) {
    return h.owner.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('team')
        .values({ project_id: projectId, name, lead_user_id: lead })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('project_member')
        .set({ team_id: row.id })
        .where('project_id', '=', projectId)
        .where('user_id', 'in', members)
        .execute()
      return row.id
    })
  }

  const create = (user: SignedInUser, body: Record<string, unknown>, project = projectA) =>
    user.api('POST', '/v1/filters', {
      project,
      body: { type: 'deals', conditions: OPEN, ...body },
    })

  const created = async (user: SignedInUser, body: Record<string, unknown>) =>
    json<SavedFilterResponse>(await create(user, body), 201)

  const list = async (user: SignedInUser, query = 'type=deals', project = projectA) =>
    json<SavedFilterResponse[]>(await user.api('GET', `/v1/filters?${query}`, { project }))

  const ids = async (user: SignedInUser, query = 'type=deals', project = projectA) =>
    (await list(user, query, project)).map((f) => f.id)

  /**
   * id стартовых фильтров сделок проекта (их создаёт триггер миграции 0042_builtin_filters) в
   * порядке списка: по названию.
   */
  async function builtins(projectId: string) {
    const rows = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', projectId)
      .where('entity', '=', 'deals')
      .where('builtin_key', 'is not', null)
      .orderBy('name')
      .orderBy('id')
      .execute()
    return rows.map((row) => row.id)
  }

  /**
   * Фильтр проекта сделок с автором `owner`, записанный прямо в базу: так он мог появиться до
   * тикета crm-filters/41, когда фильтр проекта сохранял и руководитель.
   */
  async function projectFilterOf(owner: SignedInUser, name: string) {
    const row = await h.owner
      .insertInto('saved_filter')
      .values({
        project_id: projectA,
        entity: 'deals',
        name,
        visibility: 'project',
        owner_id: owner.id,
        filter: JSON.stringify(OPEN),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** id стартового фильтра «Усі програні» проекта. */
  async function builtin(projectId: string) {
    const row = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', projectId)
      .where('entity', '=', 'deals')
      .where('builtin_key', '=', 'lost')
      .executeTakeFirstOrThrow()
    return row.id
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_saved_filters')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Фільтри А')).id
    projectB = (await h.createProject(admin, 'Фільтри Б')).id
    head = await h.signIn()
    teamlead = await h.signIn()
    member = await h.signIn()
    colleague = await h.signIn()
    stranger = await h.signIn()
    await h.addMember(projectA, head.id, 'head')
    await h.addMember(projectA, teamlead.id, 'teamlead')
    for (const user of [member, colleague, stranger]) {
      await h.addMember(projectA, user.id, 'manager')
    }
    teamA = await team(projectA, 'Команда А', teamlead.id, [teamlead.id, member.id])
    teamB = await team(projectA, 'Команда Б', stranger.id, [stranger.id])
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('видимость', () => {
    it('менеджер видит свои, своей команды, проекта и стартовые; чужие личные и фильтры чужой команды — нет, GET /:id на них — 404', async () => {
      const own = await created(member, { name: 'В Мої відкриті', visibility: 'personal' })
      const ofTeam = await created(teamlead, { name: 'В Команди', visibility: 'team' })
      const ofProject = await created(admin, { name: 'В Для всіх', visibility: 'project' })
      const ofOtherTeam = await created(head, {
        name: 'В Чужої команди',
        visibility: 'team',
        teamId: teamB,
      })
      const foreign = await created(colleague, { name: 'В Чужий', visibility: 'personal' })
      const system = await builtin(projectA)

      expect(ofTeam).toMatchObject({ visibility: 'team', teamId: teamA, ownerId: teamlead.id })
      expect(ofOtherTeam.teamId).toBe(teamB)

      // Ровно эти и в таком порядке: все по названию, стартовые не первыми (тикет 29).
      const seen = await list(member)
      expect(seen.map((f) => f.id)).toEqual([
        ofProject.id,
        ofTeam.id,
        own.id,
        ...(await builtins(projectA)),
      ])

      const mine = seen.find((f) => f.id === own.id)
      expect(mine).toEqual({
        id: own.id,
        type: 'deals',
        name: 'В Мої відкриті',
        visibility: 'personal',
        teamId: null,
        ownerId: member.id,
        apiKeyId: null,
        conditions: OPEN,
        unavailableConditions: 0,
        columns: null,
        canEdit: true,
        favorite: false,
        pinned: false,
        sourcePipedriveId: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        updatedBy: null,
        updatedByApiKeyId: null,
      })

      for (const id of [foreign.id, ofOtherTeam.id]) {
        const res = await member.api('GET', `/v1/filters/${id}`, { project: projectA })
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      }
      const one = await json<SavedFilterResponse>(
        await member.api('GET', `/v1/filters/${ofTeam.id}`, { project: projectA }),
      )
      expect(one).toMatchObject({ id: ofTeam.id, conditions: OPEN, canEdit: false })
      const sys = await json<SavedFilterResponse>(
        await member.api('GET', `/v1/filters/${system}`, { project: projectA }),
      )
      // Стартовый — без автора и без поля `builtin`; менеджер без «общих фильтров» его не меняет.
      expect(sys).toMatchObject({
        name: 'Усі програні',
        ownerId: null,
        apiKeyId: null,
        canEdit: false,
      })
      expect(sys).not.toHaveProperty('builtin')
      // Чужая команда видит свой фильтр, но не фильтр команды А.
      expect(await ids(stranger)).toContain(ofOtherTeam.id)
      expect(await ids(stranger)).not.toContain(ofTeam.id)
    })

    it('администратор без команды видит командные фильтры обеих команд и меняет их; чужие личные (пользователя и ключа) — 404 (решение «в», crm-filters/31)', async () => {
      const ofA = await created(teamlead, { name: 'А Команди А', visibility: 'team' })
      const ofB = await created(head, { name: 'А Команди Б', visibility: 'team', teamId: teamB })
      const foreign = await created(colleague, {
        name: 'А Чужий особистий',
        visibility: 'personal',
      })
      const key = await createApiKey(
        h,
        admin,
        projectA,
        await createRole(h, projectA, fullPermissions()),
      )
      const keyPersonal = await json<SavedFilterResponse>(
        await key.api('POST', '/v1/filters', {
          body: {
            type: 'deals',
            name: 'А Особистий ключа',
            visibility: 'personal',
            conditions: OPEN,
          },
        }),
        201,
      )
      const adminTeam = await h.owner
        .selectFrom('project_member')
        .select('team_id')
        .where('project_id', '=', projectA)
        .where('user_id', '=', admin.id)
        .executeTakeFirstOrThrow()
      expect(adminTeam.team_id).toBeNull()

      const seen = await list(admin)
      expect(seen.map((f) => f.id)).toEqual(expect.arrayContaining([ofA.id, ofB.id]))
      expect(seen.map((f) => f.id)).not.toContain(foreign.id)
      expect(seen.map((f) => f.id)).not.toContain(keyPersonal.id)
      expect(seen.find((f) => f.id === ofB.id)).toMatchObject({ teamId: teamB, canEdit: true })

      for (const filter of [ofA, ofB]) {
        const one = await json<SavedFilterResponse>(
          await admin.api('GET', `/v1/filters/${filter.id}`, { project: projectA }),
        )
        expect(one).toMatchObject({ id: filter.id, visibility: 'team', canEdit: true })
        const deals = await admin.api('GET', `/v1/deals?filter_id=${filter.id}`, {
          project: projectA,
        })
        expect(deals.status, await deals.clone().text()).toBe(200)
      }
      // Команда фильтра остаётся прежней: администратор меняет название, не команду.
      const renamed = await json<SavedFilterResponse>(
        await admin.api('PATCH', `/v1/filters/${ofB.id}`, {
          project: projectA,
          body: { name: 'А Команди Б (адмін)', visibility: 'team' },
        }),
      )
      expect(renamed).toMatchObject({
        name: 'А Команди Б (адмін)',
        visibility: 'team',
        teamId: teamB,
      })
      expect(
        (await admin.api('DELETE', `/v1/filters/${ofA.id}`, { project: projectA })).status,
      ).toBe(204)

      for (const id of [foreign.id, keyPersonal.id]) {
        for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
          const res = await admin.api(method, `/v1/filters/${id}`, {
            project: projectA,
            ...(method === 'PATCH' ? { body: { name: 'Не можна' } } : {}),
          })
          expect(res.status, `${method} ${id}`).toBe(404)
          expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
        }
        const deals = await admin.api('GET', `/v1/deals?filter_id=${id}`, { project: projectA })
        expect(deals.status).toBe(404)
        expect(await problemOf(deals)).toMatchObject({ code: 'FILTER_NOT_FOUND' })
      }

      // Менеджер другой команды фильтр команды Б по-прежнему не видит; ключ — тоже.
      expect((await member.api('GET', `/v1/filters/${ofB.id}`, { project: projectA })).status).toBe(
        404,
      )
      expect(
        (await member.api('GET', `/v1/deals?filter_id=${ofB.id}`, { project: projectA })).status,
      ).toBe(404)
      expect((await key.api('GET', `/v1/filters/${ofB.id}`)).status).toBe(404)
    })

    it('поиск q по названию без учёта регистра; фильтр другой сущности в списке не виден', async () => {
      // Латиница: свёртка регистра кириллицы зависит от локали базы (тестовая база — без неё).
      const deals = await created(member, { name: 'Пошук VIP угоди', visibility: 'personal' })
      const contacts = await created(member, {
        type: 'contacts',
        name: 'Пошук vip контакти',
        visibility: 'personal',
        conditions: { and: [] },
      })
      const found = await ids(member, 'type=deals&q=vIp')
      expect(found).toEqual([deals.id])
      // % и _ в поиске — буквально.
      expect(await ids(member, 'type=deals&q=%25')).toEqual([])
      expect(await ids(member, 'type=contacts')).toContain(contacts.id)
      expect(await ids(member, 'type=deals')).not.toContain(contacts.id)
    })

    it('type=tasks — фильтры задач (crm-filters/17); неизвестный type — 400 INVALID_FILTER', async () => {
      const saved = await created(member, {
        type: 'tasks',
        name: 'Передзвонити по угодах',
        visibility: 'personal',
        conditions: {
          and: [
            { field: 'done', op: 'eq', value: false },
            { field: 'deal.title', op: 'contains', value: 'Альфа' },
            { field: 'contact.language', op: 'eq', value: 'uk' },
          ],
        },
      })
      expect(saved).toMatchObject({ type: 'tasks', unavailableConditions: 0 })
      expect(await ids(member, 'type=tasks')).toEqual([saved.id])
      expect(await ids(member, 'type=deals')).not.toContain(saved.id)
      // Условие не из языка задач — 400 с путём.
      const wrong = await create(member, {
        type: 'tasks',
        name: 'Зламаний',
        visibility: 'personal',
        conditions: { and: [{ field: 'task.type', op: 'empty' }] },
      })
      expect(wrong.status).toBe(400)
      expect(await problemOf(wrong)).toMatchObject({
        code: 'INVALID_FILTER',
        details: { path: 'conditions.and.0.field' },
      })
      const unknown = await member.api('GET', '/v1/filters?type=leads', { project: projectA })
      expect(unknown.status).toBe(400)
      expect(await problemOf(unknown)).toMatchObject({
        code: 'INVALID_FILTER',
        details: { path: 'type' },
      })
    })

    it('неверное дерево условий — 400 INVALID_FILTER с путём в conditions', async () => {
      const res = await create(member, {
        name: 'Зламаний',
        visibility: 'personal',
        conditions: { and: [{ field: 'nope', op: 'eq', value: 1 }] },
      })
      expect(res.status).toBe(400)
      const body = await problemOf(res)
      expect(body).toMatchObject({ code: 'INVALID_FILTER' })
      expect(String((body.details as { path: string }).path)).toMatch(/^conditions/)
    })
  })

  describe('права изменения', () => {
    it('автор меняет и удаляет свой личный фильтр', async () => {
      const own = await created(member, { name: 'Особистий', visibility: 'personal' })
      const changed = await json<SavedFilterResponse>(
        await member.api('PATCH', `/v1/filters/${own.id}`, {
          project: projectA,
          body: { name: 'Особистий (новий)', conditions: WON },
        }),
      )
      expect(changed).toMatchObject({
        id: own.id,
        name: 'Особистий (новий)',
        conditions: WON,
        updatedBy: member.id,
        updatedByApiKeyId: null,
      })
      // Чужой личный не виден — 404 и на изменение, и на удаление.
      for (const method of ['PATCH', 'DELETE'] as const) {
        const res = await colleague.api(method, `/v1/filters/${own.id}`, {
          project: projectA,
          ...(method === 'PATCH' ? { body: { name: 'Чуже' } } : {}),
        })
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      }
      expect(
        (await member.api('DELETE', `/v1/filters/${own.id}`, { project: projectA })).status,
      ).toBe(204)
      expect((await member.api('GET', `/v1/filters/${own.id}`, { project: projectA })).status).toBe(
        404,
      )
    })

    it('общий фильтр меняет автор с «общими фильтрами» и администратор; участник без права — 403', async () => {
      const ofTeam = await created(teamlead, { name: 'Командний', visibility: 'team' })
      expect(
        (
          await teamlead.api('PATCH', `/v1/filters/${ofTeam.id}`, {
            project: projectA,
            body: { name: 'Командний (тімлід)' },
          })
        ).status,
      ).toBe(200)
      const denied = await member.api('PATCH', `/v1/filters/${ofTeam.id}`, {
        project: projectA,
        body: { name: 'Командний (менеджер)' },
      })
      expect(denied.status).toBe(403)
      expect(await problemOf(denied)).toEqual({ code: 'PERMISSION_DENIED' })
      expect(
        (await member.api('DELETE', `/v1/filters/${ofTeam.id}`, { project: projectA })).status,
      ).toBe(403)

      // Фильтр проекта, который руководитель сохранил до тикета crm-filters/41.
      const shared = { id: await projectFilterOf(head, 'Проєктний') }
      expect(
        (
          await admin.api('PATCH', `/v1/filters/${shared.id}`, {
            project: projectA,
            body: { conditions: WON },
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await colleague.api('PATCH', `/v1/filters/${shared.id}`, {
            project: projectA,
            body: { name: 'Не можна' },
          })
        ).status,
      ).toBe(403)
      expect(
        (await head.api('DELETE', `/v1/filters/${shared.id}`, { project: projectA })).status,
      ).toBe(204)
    })

    it('тимлид не сохраняет фильтр проекта и не делает свой фильтр проектным — 403', async () => {
      const res = await create(teamlead, { name: 'Для проєкту', visibility: 'project' })
      expect(res.status).toBe(403)
      expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
      const ofTeam = await created(teamlead, { name: 'Тільки команда', visibility: 'team' })
      const widen = await teamlead.api('PATCH', `/v1/filters/${ofTeam.id}`, {
        project: projectA,
        body: { visibility: 'project' },
      })
      expect(widen.status).toBe(403)
      // Чужую команду тимлид не выбирает.
      expect(
        (await create(teamlead, { name: 'Чужа', visibility: 'team', teamId: teamB })).status,
      ).toBe(403)
      // Менеджер без «общих фильтров» — ни команды, ни проекта.
      expect((await create(member, { name: 'М', visibility: 'team' })).status).toBe(403)
      expect((await create(member, { name: 'М', visibility: 'project' })).status).toBe(403)
    })

    it('видимость проекта ставит и снимает только администратор: руководитель — 403, условия своего фильтра проекта меняет (crm-filters/41)', async () => {
      // Руководитель: «общие фильтры» и охват сделок «все», но не администратор.
      const res = await create(head, { name: 'Керівника для всіх', visibility: 'project' })
      expect(res.status).toBe(403)
      expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
      const own = await created(head, { name: 'Керівника особистий', visibility: 'personal' })
      const widen = await head.api('PATCH', `/v1/filters/${own.id}`, {
        project: projectA,
        body: { visibility: 'project' },
      })
      expect(widen.status).toBe(403)
      expect(await problemOf(widen)).toEqual({ code: 'PERMISSION_DENIED' })

      // Свой фильтр проекта (сохранён до тикета): видимость не снять, название и условия — можно,
      // и с прежней видимостью в теле, как шлёт форма «Зберегти».
      const shared = await projectFilterOf(head, 'Керівника проєктний')
      for (const body of [
        { visibility: 'personal' },
        { visibility: 'team', teamId: teamA },
        { name: 'Керівника (особистий)', visibility: 'personal' },
      ]) {
        const narrow = await head.api('PATCH', `/v1/filters/${shared}`, { project: projectA, body })
        expect(narrow.status, JSON.stringify(body)).toBe(403)
        expect(await problemOf(narrow)).toEqual({ code: 'PERMISSION_DENIED' })
      }
      const kept = await json<SavedFilterResponse>(
        await head.api('PATCH', `/v1/filters/${shared}`, {
          project: projectA,
          body: { name: 'Керівника проєктний 2', conditions: WON, visibility: 'project' },
        }),
      )
      expect(kept).toMatchObject({
        name: 'Керівника проєктний 2',
        conditions: WON,
        visibility: 'project',
        ownerId: head.id,
      })

      // Тимлид меняет условия стартового фильтра проекта (как после crm-filters/31), но не делает
      // его личным или командным.
      const starter = await builtin(projectA)
      const edited = await json<SavedFilterResponse>(
        await teamlead.api('PATCH', `/v1/filters/${starter}`, {
          project: projectA,
          body: { conditions: WON, visibility: 'project' },
        }),
      )
      expect(edited).toMatchObject({ conditions: WON, visibility: 'project', ownerId: null })
      for (const visibility of ['personal', 'team']) {
        const narrow = await teamlead.api('PATCH', `/v1/filters/${starter}`, {
          project: projectA,
          body: { visibility },
        })
        expect(narrow.status, visibility).toBe(403)
      }

      // Администратор: создать фильтр проекта, перевести в project и обратно.
      const ofAdmin = await created(admin, { name: 'Адміна для всіх', visibility: 'project' })
      expect(ofAdmin).toMatchObject({ visibility: 'project', ownerId: admin.id })
      const mine = await created(admin, { name: 'Адміна особистий', visibility: 'personal' })
      const widened = await json<SavedFilterResponse>(
        await admin.api('PATCH', `/v1/filters/${mine.id}`, {
          project: projectA,
          body: { visibility: 'project' },
        }),
      )
      expect(widened.visibility).toBe('project')
      const narrowed = await json<SavedFilterResponse>(
        await admin.api('PATCH', `/v1/filters/${shared}`, {
          project: projectA,
          body: { visibility: 'personal' },
        }),
      )
      expect(narrowed).toMatchObject({ visibility: 'personal', ownerId: head.id })
      const stored = await h.owner
        .selectFrom('saved_filter')
        .select(['visibility', 'name'])
        .where('id', 'in', [own.id, starter])
        .orderBy('name')
        .execute()
      expect(stored.map((row) => row.visibility)).toEqual(['personal', 'project'])
    })

    it('автор без права «общие фильтры» свой общий фильтр больше не меняет; администратор — да', async () => {
      const head0 = ROLE_TEMPLATES.find((t) => t.key === 'head')
      const permissions = structuredClone(head0?.permissions) as RolePermissions
      const role = await h.owner
        .insertInto('role')
        .values({
          project_id: projectA,
          name: 'Аналітик',
          permissions: JSON.stringify(permissions),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const analyst = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: analyst.id, role_id: role.id })
        .execute()
      const shared = { id: await projectFilterOf(analyst, 'Аналітика') }
      const before = await json<SavedFilterResponse>(
        await analyst.api('GET', `/v1/filters/${shared.id}`, { project: projectA }),
      )
      expect(before.canEdit).toBe(true)

      permissions.standalone = permissions.standalone.filter((p) => p !== 'shared_filters')
      await h.owner
        .updateTable('role')
        .set({ permissions: JSON.stringify(permissions) })
        .where('id', '=', role.id)
        .execute()
      const res = await analyst.api('PATCH', `/v1/filters/${shared.id}`, {
        project: projectA,
        body: { name: 'Аналітика 2' },
      })
      expect(res.status).toBe(403)
      expect(
        (await admin.api('DELETE', `/v1/filters/${shared.id}`, { project: projectA })).status,
      ).toBe(204)
    })
  })

  describe('изоляция проектов', () => {
    it('фильтр проекта A из контекста проекта B — 404 и нет в списке', async () => {
      const inA = await created(admin, { name: 'Тільки А', visibility: 'project' })
      expect(await ids(admin, 'type=deals', projectB)).not.toContain(inA.id)
      for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
        const res = await admin.api(method, `/v1/filters/${inA.id}`, {
          project: projectB,
          ...(method === 'PATCH' ? { body: { name: 'Б' } } : {}),
        })
        expect(res.status, method).toBe(404)
      }
      // Чужая команда в теле — как несуществующая.
      const foreignTeam = await create(
        admin,
        { name: 'Команда А в Б', visibility: 'team', teamId: teamA },
        projectB,
      )
      expect(foreignTeam.status).toBe(422)
      expect(await problemOf(foreignTeam)).toMatchObject({ code: 'TEAM_NOT_FOUND' })
      expect(
        (await admin.api('GET', `/v1/filters/${randomUUID()}`, { project: projectA })).status,
      ).toBe(404)
    })
  })

  describe('журнал', () => {
    it('создание, изменение и удаление общего фильтра пишут журнал с автором-пользователем; личный — нет', async () => {
      const shared = await created(teamlead, { name: 'Журнал', visibility: 'team' })
      await json<SavedFilterResponse>(
        await teamlead.api('PATCH', `/v1/filters/${shared.id}`, {
          project: projectA,
          body: { name: 'Журнал 2' },
        }),
      )
      expect(
        (await teamlead.api('DELETE', `/v1/filters/${shared.id}`, { project: projectA })).status,
      ).toBe(204)
      const own = await created(member, { name: 'Без журналу', visibility: 'personal' })
      await json<SavedFilterResponse>(
        await member.api('PATCH', `/v1/filters/${own.id}`, {
          project: projectA,
          body: { name: 'Без журналу 2' },
        }),
      )

      const rows = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'actor_id', 'actor_api_key_id', 'entity_type', 'entity_id'])
        .where('entity_id', 'in', [shared.id, own.id])
        .orderBy('occurred_at')
        .orderBy('id')
        .execute()
      expect(rows).toEqual([
        {
          action: 'saved_filter.created',
          actor_id: teamlead.id,
          actor_api_key_id: null,
          entity_type: 'saved_filter',
          entity_id: shared.id,
        },
        {
          action: 'saved_filter.updated',
          actor_id: teamlead.id,
          actor_api_key_id: null,
          entity_type: 'saved_filter',
          entity_id: shared.id,
        },
        {
          action: 'saved_filter.deleted',
          actor_id: teamlead.id,
          actor_api_key_id: null,
          entity_type: 'saved_filter',
          entity_id: shared.id,
        },
      ])
    })
  })

  describe('OpenAPI', () => {
    it('GET /v1/openapi.json описывает маршруты фильтров; «Обране» и закреплённых в нём нет', async () => {
      const doc = (await (await h.request('GET', '/v1/openapi.json')).json()) as {
        paths: Record<string, Record<string, unknown>>
      }
      expect(Object.keys(doc.paths['/filters'] ?? {}).sort()).toEqual(['get', 'post'])
      expect(Object.keys(doc.paths['/filters/{id}'] ?? {}).sort()).toEqual([
        'delete',
        'get',
        'patch',
      ])
      const paths = Object.keys(doc.paths)
      // «Обране» (/filter-favorites) и закрепление фильтров — только сессией. Закрепление заметок
      // (/{deals|contacts|organizations}/{id}/notes/{noteId}/pin, тикет crm-pipedrive-look/02)
      // открыто ключу: проверка закрепления — только у путей фильтров.
      expect(
        paths.filter(
          (p) => p.includes('favorite') || (p.startsWith('/filter') && p.includes('pin')),
        ),
      ).toEqual([])
    })
  })
})
