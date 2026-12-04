import { fullPermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { ViewSettings } from './routes.ts'

// Настройки вида по сессии (тикет crm-filters/24) на настоящем PostgreSQL, API ходит ролью
// приложения: «Сортувати за» канбана запоминается за пользователем в проекте. Главное — чужой
// выбор: другой участник того же проекта и тот же пользователь в другом проекте его не видят.
// Ключ API — 403. Имена — вымышленные.

describe('настройки вида по сессии', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let mate: SignedInUser
  let projectA: string
  let projectB: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const settings = async (user: SignedInUser, project = projectA) =>
    json<ViewSettings>(await user.api('GET', '/v1/view-settings', { project }))

  const save = (user: SignedInUser, body: unknown, project = projectA) =>
    user.api('PUT', '/v1/view-settings', { project, body })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_view_settings')
    admin = await h.signIn('owner')
    mate = await h.signIn()
    projectA = (await h.createProject(admin, 'Вид А')).id
    projectB = (await h.createProject(admin, 'Вид Б')).id
    await h.addMember(projectA, mate.id, 'manager')
    await h.addMember(projectB, mate.id, 'manager')
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('строки нет — «Створено», новые сверху', async () => {
    expect(await settings(mate)).toEqual({
      dealKanbanSort: { column: 'createdAt', direction: 'desc' },
    })
  })

  it('сохранённая сортировка возвращается тому же пользователю в том же проекте; другой участник и другой проект её не видят', async () => {
    const saved = await json<ViewSettings>(
      await save(mate, { dealKanbanSort: { column: 'amount', direction: 'asc' } }),
    )
    expect(saved).toEqual({ dealKanbanSort: { column: 'amount', direction: 'asc' } })
    expect(await settings(mate)).toEqual(saved)
    // Другой участник того же проекта — по умолчанию.
    expect(await settings(admin)).toEqual({
      dealKanbanSort: { column: 'createdAt', direction: 'desc' },
    })
    // Тот же пользователь в другом проекте — по умолчанию.
    expect(await settings(mate, projectB)).toEqual({
      dealKanbanSort: { column: 'createdAt', direction: 'desc' },
    })
    // Повторное сохранение заменяет выбор, а не добавляет строку.
    await json(await save(mate, { dealKanbanSort: { column: 'owner', direction: 'desc' } }))
    expect(await settings(mate)).toEqual({
      dealKanbanSort: { column: 'owner', direction: 'desc' },
    })
    const rows = await h.owner
      .selectFrom('view_setting')
      .select(['project_id', 'user_id'])
      .where('user_id', '=', mate.id)
      .execute()
    expect(rows).toEqual([{ project_id: projectA, user_id: mate.id }])
  })

  it('каждое поле «Сортувати за» сохраняется в обе стороны', async () => {
    const columns = [
      'nextTask',
      'title',
      'amount',
      'contact',
      'organization',
      'expectedCloseDate',
      'createdAt',
      'updatedAt',
      'doneTaskCount',
      'openTaskCount',
      'productCount',
      'owner',
    ]
    for (const column of columns) {
      for (const direction of ['asc', 'desc'] as const) {
        const body = { dealKanbanSort: { column, direction } }
        expect(await json<ViewSettings>(await save(admin, body, projectB))).toEqual(body)
      }
    }
  })

  it('неверное тело — 400 INVALID_VIEW_SETTING с путём, выбор не меняется', async () => {
    await json(await save(admin, { dealKanbanSort: { column: 'title', direction: 'asc' } }))
    const bad: [unknown, string][] = [
      [null, 'dealKanbanSort'],
      [{}, 'dealKanbanSort'],
      [{ dealKanbanSort: 'title:asc' }, 'dealKanbanSort'],
      [{ dealKanbanSort: { column: 'title' } }, 'dealKanbanSort'],
      [{ dealKanbanSort: { column: 'title', direction: 'up' } }, 'dealKanbanSort'],
      // Колонка списка, но не вариант канбана; пользовательское поле.
      [{ dealKanbanSort: { column: 'wonAt', direction: 'asc' } }, 'dealKanbanSort'],
      [{ dealKanbanSort: { column: 'custom.score', direction: 'asc' } }, 'dealKanbanSort'],
    ]
    for (const [body, path] of bad) {
      const res = await save(admin, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_VIEW_SETTING', path))
    }
    expect(await settings(admin)).toEqual({
      dealKanbanSort: { column: 'title', direction: 'asc' },
    })
  })

  it('ключ API — 403 API_KEY_NOT_ALLOWED на каждом маршруте', async () => {
    const key = await createApiKey(
      h,
      admin,
      projectA,
      await createRole(h, projectA, fullPermissions()),
    )
    for (const [method, body] of [
      ['GET', undefined],
      ['PUT', { dealKanbanSort: { column: 'amount', direction: 'asc' } }],
    ] as const) {
      const res = await key.api(method, '/v1/view-settings', {
        project: projectA,
        ...(body ? { body } : {}),
      })
      expect(res.status, method).toBe(403)
      expect((await problemOf(res)).code).toBe('API_KEY_NOT_ALLOWED')
    }
  })
})
