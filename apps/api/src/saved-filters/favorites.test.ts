import { randomUUID } from 'node:crypto'
import {
  type FilterFavoritesResponse,
  type FilterGroup,
  ROLE_TEMPLATES,
  type RolePermissions,
  type RoleTemplateKey,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// «Обране» и закреплённые фильтры сессией (тикет crm-filters/04; .scratch/crm-filters/spec.md,
// «API»; таблицы filter_favorite и filter_pin — тикет 01) на настоящем PostgreSQL, API ходит
// ролью приложения: звёздочка у фильтра, человека и команды; человек — только из «Власники»
// смотрящего; закрепить, открепить, порядок; невидимый фильтр — 404; удалённый фильтр уходит
// из закреплённых; проект B не видит «Обране» проекта A. Ключу эти маршруты закрыты — тест
// api-key.test.ts (у «Усі», тикет crm-filters/40, — здесь). Имена — выдуманные.

const OPEN: FilterGroup = { and: [{ field: 'status', op: 'eq', value: 'open' }] }

/** Права шаблона роли `key` с правкой `change`. */
function permissionsOf(
  key: RoleTemplateKey,
  change: (p: RolePermissions) => void,
): RolePermissions {
  const template = ROLE_TEMPLATES.find((t) => t.key === key)
  if (!template) throw new Error(`нет шаблона роли ${key}`)
  const permissions = structuredClone(template.permissions)
  change(permissions)
  return permissions
}

describe('«Обране» и закреплённые фильтры', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let head: SignedInUser
  /** Менеджер с охватом сделок «свои»: в «Власники» — только он сам. */
  let manager: SignedInUser
  let colleague: SignedInUser
  let projectA: string
  let projectB: string
  let teamA: string
  let shared: SavedFilterResponse
  let second: SavedFilterResponse
  let foreign: SavedFilterResponse

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  const create = async (user: SignedInUser, body: Record<string, unknown>, project = projectA) =>
    json<SavedFilterResponse>(
      await user.api('POST', '/v1/filters', {
        project,
        body: { type: 'deals', conditions: OPEN, ...body },
      }),
      201,
    )

  const call = (
    user: SignedInUser,
    method: 'GET' | 'PUT' | 'DELETE',
    path: string,
    project = projectA,
    body?: unknown,
  ) => user.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  const favorites = async (user: SignedInUser, project = projectA) =>
    json<FilterFavoritesResponse>(
      await call(user, 'GET', '/v1/filter-favorites?type=deals', project),
    )

  const pins = async (user: SignedInUser, project = projectA) =>
    (
      await json<SavedFilterResponse[]>(
        await call(user, 'GET', '/v1/filter-pins?type=deals', project),
      )
    ).map((f) => f.id)

  const flags = async (user: SignedInUser, id: string) => {
    const list = await json<SavedFilterResponse[]>(
      await call(user, 'GET', '/v1/filters?type=deals'),
    )
    const found = list.find((f) => f.id === id)
    return { favorite: found?.favorite, pinned: found?.pinned }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_filter_favorites')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Обране А')).id
    projectB = (await h.createProject(admin, 'Обране Б')).id
    head = await h.signIn()
    manager = await h.signIn()
    colleague = await h.signIn()
    await h.addMember(projectA, head.id, 'head')
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, colleague.id, 'manager')
    // Лидер команды состоит в ней (отложенная проверка team_lead_in_team) — одной транзакцией.
    teamA = await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Команда Обране', lead_user_id: head.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('project_member')
        .set({ team_id: team.id })
        .where('project_id', '=', projectA)
        .where('user_id', '=', head.id)
        .execute()
      return team.id
    })
    // Фильтр проекта сохраняет только администратор (тикет crm-filters/41).
    shared = await create(admin, { name: 'Б Спільний', visibility: 'project' })
    second = await create(admin, { name: 'А Другий', visibility: 'project' })
    foreign = await create(colleague, { name: 'Чужий особистий', visibility: 'personal' })
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('«Обране»', () => {
    it('звёздочка у фильтра: поставить, снять; в списке — favorite; чужой личный — 404', async () => {
      expect((await call(manager, 'PUT', `/v1/filters/${shared.id}/favorite`)).status).toBe(204)
      // Повтор не создаёт вторую строку.
      expect((await call(manager, 'PUT', `/v1/filters/${shared.id}/favorite`)).status).toBe(204)
      expect(await flags(manager, shared.id)).toEqual({ favorite: true, pinned: false })
      // Звёздочка своя у каждого пользователя.
      expect(await flags(colleague, shared.id)).toEqual({ favorite: false, pinned: false })
      const one = await json<SavedFilterResponse>(
        await call(manager, 'GET', `/v1/filters/${shared.id}`),
      )
      expect(one.favorite).toBe(true)
      expect((await favorites(manager)).filters.map((f) => f.id)).toEqual([shared.id])

      const hidden = await call(manager, 'PUT', `/v1/filters/${foreign.id}/favorite`)
      expect(hidden.status).toBe(404)
      expect(await problemOf(hidden)).toEqual({ code: 'FILTER_NOT_FOUND' })

      expect((await call(manager, 'DELETE', `/v1/filters/${shared.id}/favorite`)).status).toBe(204)
      expect(await flags(manager, shared.id)).toEqual({ favorite: false, pinned: false })
      expect((await favorites(manager)).filters).toEqual([])
    })

    it('человек: только из «Власники» смотрящего — вне охвата 404; команда проекта', async () => {
      // Менеджер с охватом «свои» видит во «Власники» только себя.
      expect((await call(manager, 'PUT', `/v1/filter-favorites/users/${manager.id}`)).status).toBe(
        204,
      )
      const outside = await call(manager, 'PUT', `/v1/filter-favorites/users/${colleague.id}`)
      expect(outside.status).toBe(404)
      expect(await problemOf(outside)).toEqual({ code: 'USER_NOT_FOUND' })
      // Руководитель (охват «все») отмечает любого участника.
      expect((await call(head, 'PUT', `/v1/filter-favorites/users/${colleague.id}`)).status).toBe(
        204,
      )
      expect((await call(head, 'PUT', `/v1/filter-favorites/users/${manager.id}`)).status).toBe(204)

      expect((await call(head, 'PUT', `/v1/filter-favorites/teams/${teamA}`)).status).toBe(204)
      const noTeam = await call(head, 'PUT', `/v1/filter-favorites/teams/${randomUUID()}`)
      expect(noTeam.status).toBe(404)
      expect(await problemOf(noTeam)).toEqual({ code: 'TEAM_NOT_FOUND' })

      const mine = await favorites(head)
      // По порядку отметки.
      expect(mine.users.map((u) => u.id)).toEqual([colleague.id, manager.id])
      expect(mine.users[0]).toEqual({ id: colleague.id, name: expect.any(String) })
      expect(mine.teams).toEqual([{ id: teamA, name: 'Команда Обране' }])
      expect((await favorites(manager)).users.map((u) => u.id)).toEqual([manager.id])

      expect(
        (await call(head, 'DELETE', `/v1/filter-favorites/users/${colleague.id}`)).status,
      ).toBe(204)
      expect((await call(head, 'DELETE', `/v1/filter-favorites/teams/${teamA}`)).status).toBe(204)
      const after = await favorites(head)
      expect(after.users.map((u) => u.id)).toEqual([manager.id])
      expect(after.teams).toEqual([])
    })

    it('человек во «Обране» задач — из «Власники» задач (`GET /v1/tasks/owners?for=filter`), а не сделок (crm-filters/17)', async () => {
      // Планировщик видит сделки только свои, а задачи — все.
      const planner = await h.signIn()
      await h.addMember(projectA, planner.id, 'manager')
      const role = await createRole(
        h,
        projectA,
        permissionsOf('manager', (p) => {
          p.scopes.tasks = { read: 'all', write: 'own' }
        }),
      )
      await h.owner
        .updateTable('project_member')
        .set({ role_id: role })
        .where('project_id', '=', projectA)
        .where('user_id', '=', planner.id)
        .execute()
      const owners = await json<{ id: string }[]>(
        await call(planner, 'GET', '/v1/tasks/owners?for=filter'),
      )
      expect(owners.map((o) => o.id)).toContain(colleague.id)

      // Вне «Власники» сделок — 404 без type и с type=deals; с type=tasks — можно.
      const outside = await call(planner, 'PUT', `/v1/filter-favorites/users/${colleague.id}`)
      expect(outside.status).toBe(404)
      expect(
        (await call(planner, 'PUT', `/v1/filter-favorites/users/${colleague.id}?type=deals`))
          .status,
      ).toBe(404)
      expect(
        (await call(planner, 'PUT', `/v1/filter-favorites/users/${colleague.id}?type=tasks`))
          .status,
      ).toBe(204)
      const forTasks = await json<FilterFavoritesResponse>(
        await call(planner, 'GET', '/v1/filter-favorites?type=tasks'),
      )
      expect(forTasks.users.map((u) => u.id)).toEqual([colleague.id])
      // В «Обране» сделок того же человека нет: он вне «Власники» сделок.
      expect((await favorites(planner)).users).toEqual([])
      // Менеджер (охват задач «свои») коллегу задач не отмечает.
      const managers = await call(
        manager,
        'PUT',
        `/v1/filter-favorites/users/${colleague.id}?type=tasks`,
      )
      expect(managers.status).toBe(404)
      expect(await problemOf(managers)).toEqual({ code: 'USER_NOT_FOUND' })
    })

    it('«Усі»: поставить, повтор, снять; в списке — all; своя у каждого; ключу — 403 (crm-filters/40)', async () => {
      expect((await favorites(manager)).all).toBe(false)
      expect((await call(manager, 'PUT', '/v1/filter-favorites/all')).status).toBe(204)
      // Повтор не создаёт вторую строку.
      expect((await call(manager, 'PUT', '/v1/filter-favorites/all')).status).toBe(204)
      const rows = await h.owner
        .selectFrom('filter_favorite')
        .select('id')
        .where('user_id', '=', manager.id)
        .where('kind', '=', 'all')
        .execute()
      expect(rows).toHaveLength(1)
      expect((await favorites(manager)).all).toBe(true)
      // «Усі» — одна на пользователя в проекте: и в «Обране» задач.
      const forTasks = await json<FilterFavoritesResponse>(
        await call(manager, 'GET', '/v1/filter-favorites?type=tasks'),
      )
      expect(forTasks.all).toBe(true)
      // Своя у каждого пользователя; в другом проекте — своя.
      expect((await favorites(colleague)).all).toBe(false)
      expect((await call(admin, 'PUT', '/v1/filter-favorites/all', projectB)).status).toBe(204)
      expect((await favorites(admin, projectB)).all).toBe(true)
      expect((await favorites(admin)).all).toBe(false)
      expect((await call(admin, 'DELETE', '/v1/filter-favorites/all', projectB)).status).toBe(204)
      expect((await favorites(admin, projectB)).all).toBe(false)

      // Ключу API «Обране» закрыто, как и у прочих записей.
      const key = await createApiKey(
        h,
        admin,
        projectA,
        await createRole(
          h,
          projectA,
          permissionsOf('manager', () => {}),
        ),
      )
      for (const method of ['PUT', 'DELETE'] as const) {
        const res = await key.api(method, '/v1/filter-favorites/all')
        expect(res.status, method).toBe(403)
        expect(await problemOf(res)).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
      }
      const before = await favorites(manager)
      expect(before.all).toBe(true)

      expect((await call(manager, 'DELETE', '/v1/filter-favorites/all')).status).toBe(204)
      // Снятие «Усі» не трогает остальное «Обране».
      const after = await favorites(manager)
      expect(after.users).toEqual(before.users)
      expect(after.users).not.toEqual([])
      // Повторное снятие — тоже 204.
      expect((await call(manager, 'DELETE', '/v1/filter-favorites/all')).status).toBe(204)
      expect((await favorites(manager)).all).toBe(false)
    })

    it('«Обране» и фильтры задач: фильтр задач отмечается и отдаётся с type=tasks', async () => {
      const taskFilter = await create(admin, {
        type: 'tasks',
        name: 'Дзвінки',
        visibility: 'project',
        conditions: { and: [{ field: 'done', op: 'eq', value: false }] },
      })
      expect((await call(manager, 'PUT', `/v1/filters/${taskFilter.id}/favorite`)).status).toBe(204)
      expect((await call(manager, 'PUT', `/v1/filters/${taskFilter.id}/pin`)).status).toBe(204)
      const forTasks = await json<FilterFavoritesResponse>(
        await call(manager, 'GET', '/v1/filter-favorites?type=tasks'),
      )
      expect(forTasks.filters.map((f) => f.id)).toEqual([taskFilter.id])
      const pinned = await json<SavedFilterResponse[]>(
        await call(manager, 'GET', '/v1/filter-pins?type=tasks'),
      )
      expect(pinned.map((f) => f.id)).toEqual([taskFilter.id])
      expect((await favorites(manager)).filters.map((f) => f.id)).not.toContain(taskFilter.id)
      expect((await call(manager, 'DELETE', `/v1/filters/${taskFilter.id}/pin`)).status).toBe(204)
      expect((await call(manager, 'DELETE', `/v1/filters/${taskFilter.id}/favorite`)).status).toBe(
        204,
      )
    })
  })

  describe('закреплённые', () => {
    it('закрепить, порядок, открепить; pinned в списке; чужой личный — 404; удалённый фильтр уходит', async () => {
      expect((await call(manager, 'PUT', `/v1/filters/${shared.id}/pin`)).status).toBe(204)
      expect((await call(manager, 'PUT', `/v1/filters/${second.id}/pin`)).status).toBe(204)
      expect(await pins(manager)).toEqual([shared.id, second.id])
      expect(await flags(manager, second.id)).toEqual({ favorite: false, pinned: true })
      expect(await pins(colleague)).toEqual([])

      const reordered = await json<SavedFilterResponse[]>(
        await call(manager, 'PUT', '/v1/filter-pins/order?type=deals', projectA, {
          filterIds: [second.id, shared.id],
        }),
      )
      expect(reordered.map((f) => f.id)).toEqual([second.id, shared.id])
      expect(await pins(manager)).toEqual([second.id, shared.id])
      // Не все закреплённые или чужой id — 422, порядок прежний.
      for (const filterIds of [[second.id], [second.id, shared.id, foreign.id]]) {
        const res = await call(manager, 'PUT', '/v1/filter-pins/order?type=deals', projectA, {
          filterIds,
        })
        expect(res.status).toBe(422)
        expect(await problemOf(res)).toEqual({ code: 'PIN_ORDER_MISMATCH' })
      }
      expect(await pins(manager)).toEqual([second.id, shared.id])

      const hidden = await call(manager, 'PUT', `/v1/filters/${foreign.id}/pin`)
      expect(hidden.status).toBe(404)
      expect(await problemOf(hidden)).toEqual({ code: 'FILTER_NOT_FOUND' })

      expect((await call(manager, 'DELETE', `/v1/filters/${shared.id}/pin`)).status).toBe(204)
      expect(await pins(manager)).toEqual([second.id])

      // Удалённый фильтр пропадает из закреплённых (и из «Обране»).
      const doomed = await create(manager, { name: 'Тимчасовий', visibility: 'personal' })
      expect((await call(manager, 'PUT', `/v1/filters/${doomed.id}/pin`)).status).toBe(204)
      expect((await call(manager, 'PUT', `/v1/filters/${doomed.id}/favorite`)).status).toBe(204)
      expect(await pins(manager)).toEqual([second.id, doomed.id])
      expect((await call(manager, 'DELETE', `/v1/filters/${doomed.id}`)).status).toBe(204)
      expect(await pins(manager)).toEqual([second.id])
      const left = await h.owner
        .selectFrom('filter_pin')
        .select('id')
        .where('saved_filter_id', '=', doomed.id)
        .execute()
      expect(left).toEqual([])
      expect((await favorites(manager)).filters.map((f) => f.id)).not.toContain(doomed.id)
    })
  })

  describe('изоляция проектов', () => {
    it('фильтр и «Обране» проекта A из контекста B — 404, в списках нет', async () => {
      expect((await call(admin, 'PUT', `/v1/filters/${shared.id}/favorite`)).status).toBe(204)
      expect((await call(admin, 'PUT', `/v1/filters/${shared.id}/pin`)).status).toBe(204)
      for (const path of [`/v1/filters/${shared.id}/favorite`, `/v1/filters/${shared.id}/pin`]) {
        const res = await call(admin, 'PUT', path, projectB)
        expect(res.status, path).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'FILTER_NOT_FOUND' })
      }
      // Участник проекта A и команда A в проекте B — как несуществующие.
      expect(
        (await call(admin, 'PUT', `/v1/filter-favorites/users/${manager.id}`, projectB)).status,
      ).toBe(404)
      expect(
        (await call(admin, 'PUT', `/v1/filter-favorites/teams/${teamA}`, projectB)).status,
      ).toBe(404)
      const inB = await favorites(admin, projectB)
      expect(inB).toEqual({ filters: [], users: [], teams: [], all: false })
      expect(await pins(admin, projectB)).toEqual([])
      expect((await favorites(admin)).filters.map((f) => f.id)).toEqual([shared.id])
      expect(await pins(admin)).toEqual([shared.id])
    })
  })
})
