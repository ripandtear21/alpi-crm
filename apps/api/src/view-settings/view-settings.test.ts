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
// Воронка и выбор канбана (тикет crm-pipedrive-look/13) — те же правила; неизвестная, чужая или
// архивная воронка — как отсутствие значения.

const DEFAULTS: ViewSettings = {
  dealKanbanSort: { column: 'createdAt', direction: 'desc' },
  kanbanPipelineId: null,
  kanbanSelection: null,
}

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
    expect(await settings(mate)).toEqual(DEFAULTS)
  })

  it('сохранённая сортировка возвращается тому же пользователю в том же проекте; другой участник и другой проект её не видят', async () => {
    const saved = await json<ViewSettings>(
      await save(mate, { dealKanbanSort: { column: 'amount', direction: 'asc' } }),
    )
    expect(saved).toEqual({ ...DEFAULTS, dealKanbanSort: { column: 'amount', direction: 'asc' } })
    expect(await settings(mate)).toEqual(saved)
    // Другой участник того же проекта — по умолчанию.
    expect(await settings(admin)).toEqual(DEFAULTS)
    // Тот же пользователь в другом проекте — по умолчанию.
    expect(await settings(mate, projectB)).toEqual(DEFAULTS)
    // Повторное сохранение заменяет выбор, а не добавляет строку.
    await json(await save(mate, { dealKanbanSort: { column: 'owner', direction: 'desc' } }))
    expect(await settings(mate)).toEqual({
      ...DEFAULTS,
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
        expect(await json<ViewSettings>(await save(admin, body, projectB))).toEqual({
          ...DEFAULTS,
          ...body,
        })
      }
    }
  })

  it('неверное тело — 400 INVALID_VIEW_SETTING с путём, выбор не меняется', async () => {
    await json(await save(admin, { dealKanbanSort: { column: 'title', direction: 'asc' } }))
    const bad: [unknown, string][] = [
      // Тело не объект или без единой настройки — путь пустой (всё тело).
      [null, ''],
      [{}, ''],
      [{ pipeline: 'x' }, ''],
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
      ...DEFAULTS,
      dealKanbanSort: { column: 'title', direction: 'asc' },
    })
  })

  describe('воронка и выбор канбана (тикет crm-pipedrive-look/13)', () => {
    let rep: SignedInUser
    let other: SignedInUser
    let sales: string
    let upsell: string
    let foreign: string

    const pipeline = async (project: string, code: string) =>
      (
        await h.owner
          .insertInto('pipeline')
          .values({ project_id: project, code, name: `Воронка ${code}`, position: 50 })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id

    beforeAll(async () => {
      rep = await h.signIn()
      other = await h.signIn()
      for (const user of [rep, other]) {
        await h.addMember(projectA, user.id, 'manager')
        await h.addMember(projectB, user.id, 'manager')
      }
      sales = await pipeline(projectA, 'view-sales')
      upsell = await pipeline(projectA, 'view-upsell')
      foreign = await pipeline(projectB, 'view-foreign')
    })

    const selection = { filter_id: '0d9b7d62-6f4a-4a59-9d0b-0b6b8b0e1a11', closed: '1' }

    it('воронка и выбор сохраняются за пользователем в проекте; другой участник и другой проект их не видят', async () => {
      const saved = await json<ViewSettings>(
        await save(rep, { kanbanPipelineId: sales, kanbanSelection: selection }),
      )
      expect(saved).toEqual({ ...DEFAULTS, kanbanPipelineId: sales, kanbanSelection: selection })
      // «Новый браузер» того же пользователя — те же значения с сервера.
      expect(await settings(rep)).toEqual(saved)
      expect(await settings(other)).toEqual(DEFAULTS)
      expect(await settings(rep, projectB)).toEqual(DEFAULTS)
    })

    it('сохранение одной настройки не трогает остальные', async () => {
      await json(await save(rep, { dealKanbanSort: { column: 'title', direction: 'asc' } }))
      await json(await save(rep, { kanbanPipelineId: upsell }))
      expect(await settings(rep)).toEqual({
        dealKanbanSort: { column: 'title', direction: 'asc' },
        kanbanPipelineId: upsell,
        kanbanSelection: selection,
      })
      // Выбор «Усі угоди» без условий — пустой объект; null снимает значение.
      await json(await save(rep, { kanbanSelection: {} }))
      // Сортировка при сохранённой воронке воронку не снимает.
      await json(await save(rep, { dealKanbanSort: { column: 'amount', direction: 'desc' } }))
      expect(await settings(rep)).toEqual({
        dealKanbanSort: { column: 'amount', direction: 'desc' },
        kanbanPipelineId: upsell,
        kanbanSelection: {},
      })
      await json(await save(rep, { kanbanPipelineId: null, kanbanSelection: null }))
      expect(await settings(rep)).toEqual({
        ...DEFAULTS,
        dealKanbanSort: { column: 'amount', direction: 'desc' },
      })
    })

    it('воронка, ставшая архивной, читается как отсутствие значения', async () => {
      const archived = await pipeline(projectA, 'view-archived')
      await json(await save(other, { kanbanPipelineId: archived }))
      await h.owner
        .updateTable('pipeline')
        .set({ archived_at: new Date() })
        .where('id', '=', archived)
        .execute()
      expect((await settings(other)).kanbanPipelineId).toBeNull()
    })

    it('неизвестная, чужая или архивная воронка и неверный выбор — 400 с путём, сохранённое не меняется', async () => {
      await json(await save(other, { kanbanPipelineId: sales, kanbanSelection: { owner: 'me' } }))
      const archived = await pipeline(projectA, 'view-archived-2')
      await h.owner
        .updateTable('pipeline')
        .set({ archived_at: new Date() })
        .where('id', '=', archived)
        .execute()
      const bad: [unknown, string][] = [
        [{ kanbanPipelineId: 'sales' }, 'kanbanPipelineId'],
        [{ kanbanPipelineId: 42 }, 'kanbanPipelineId'],
        [{ kanbanPipelineId: '6a1f0c3e-0000-4000-8000-000000000000' }, 'kanbanPipelineId'],
        [{ kanbanPipelineId: foreign }, 'kanbanPipelineId'],
        [{ kanbanPipelineId: archived }, 'kanbanPipelineId'],
        [{ kanbanSelection: 'owner=me' }, 'kanbanSelection'],
        [{ kanbanSelection: ['me'] }, 'kanbanSelection'],
        [{ kanbanSelection: { owner: 1 } }, 'kanbanSelection'],
        [{ kanbanSelection: { stage: 'x' } }, 'kanbanSelection'],
        [{ kanbanSelection: { closed: 'yes' } }, 'kanbanSelection'],
        [{ kanbanSelection: { filter: 'x'.repeat(70_000) } }, 'kanbanSelection'],
        // Неверная часть отклоняет всё тело: верная воронка рядом не сохраняется.
        [{ kanbanPipelineId: upsell, kanbanSelection: { owner: [] } }, 'kanbanSelection'],
      ]
      for (const [body, path] of bad) {
        const res = await save(other, body)
        expect(res.status, JSON.stringify(body).slice(0, 200)).toBe(400)
        expect(await problemOf(res)).toEqual(pathError('INVALID_VIEW_SETTING', path))
      }
      expect(await settings(other)).toEqual({
        ...DEFAULTS,
        kanbanPipelineId: sales,
        kanbanSelection: { owner: 'me' },
      })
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
