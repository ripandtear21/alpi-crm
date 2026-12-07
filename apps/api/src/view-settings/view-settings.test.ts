import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { type ListColumnsSetting, MAX_LIST_COLUMNS, type ViewSettings } from './routes.ts'

// Настройки вида по сессии (тикет crm-filters/24) на настоящем PostgreSQL, API ходит ролью
// приложения: «Сортувати за» канбана запоминается за пользователем в проекте. Главное — чужой
// выбор: другой участник того же проекта и тот же пользователь в другом проекте его не видят.
// Ключ API — 403. Имена — вымышленные.
// Воронка и выбор канбана (тикет crm-pipedrive-look/13) — те же правила; неизвестная, чужая или
// архивная воронка — как отсутствие значения.
// Колонки списков (тикет crm-pipedrive-look/14) — те же правила: порядок сохраняется, неизвестный
// ключ — 400, колонка поля, которого роль больше не видит, при чтении пропускается.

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

  describe('колонки списков (тикет crm-pipedrive-look/14)', () => {
    let viewer: SignedInUser
    let peer: SignedInUser
    let dealGroup: string
    let secretGroup: string
    let score: { id: string; code: string }
    let region: { id: string; code: string }
    let secret: { id: string; code: string }
    let city: { id: string; code: string }
    let counter = 0

    const columnsOf = async (user: SignedInUser, list: string, project = projectA) =>
      json<ListColumnsSetting>(
        await user.api('GET', `/v1/view-settings/columns/${list}`, { project }),
      )

    const saveColumns = (user: SignedInUser, list: string, body: unknown, project = projectA) =>
      user.api('PUT', `/v1/view-settings/columns/${list}`, { project, body })

    async function group(entity: string, name: string): Promise<string> {
      const created = await json<{ id: string }>(
        await admin.api('POST', '/v1/field-groups', {
          project: projectA,
          body: { entity, nameUk: name },
        }),
        201,
      )
      return created.id
    }

    async function field(groupId: string, code: string) {
      return json<{ id: string; code: string }>(
        await admin.api('POST', '/v1/fields', {
          project: projectA,
          body: { groupId, nameUk: `Поле ${code}`, code, type: 'text' },
        }),
        201,
      )
    }

    /** Роль участника `user` в проекте A — новая роль с правами `permissions`. */
    async function setRole(user: SignedInUser, permissions: RolePermissions) {
      counter += 1
      const role = await h.owner
        .insertInto('role')
        .values({
          project_id: projectA,
          name: `Колонки ${counter}`,
          permissions: JSON.stringify(permissions),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .updateTable('project_member')
        .set({ role_id: role.id })
        .where('project_id', '=', projectA)
        .where('user_id', '=', user.id)
        .execute()
    }

    const hiding = (groupId: string): RolePermissions => ({
      ...fullPermissions(),
      fieldGroups: { [groupId]: 'hidden' },
    })

    beforeAll(async () => {
      viewer = await h.signIn()
      peer = await h.signIn()
      for (const user of [viewer, peer]) {
        await h.addMember(projectA, user.id, 'manager')
        await h.addMember(projectB, user.id, 'manager')
      }
      dealGroup = await group('deal', 'Колонки угод')
      secretGroup = await group('deal', 'Таємні колонки')
      score = await field(dealGroup, 'col_score')
      region = await field(dealGroup, 'col_region')
      secret = await field(secretGroup, 'col_secret')
      city = await field(await group('contact', 'Колонки контактів'), 'col_city')
    })

    it('не выбирались — null у каждого списка', async () => {
      for (const list of ['deals', 'contacts', 'organizations', 'tasks']) {
        expect(await columnsOf(viewer, list), list).toEqual({ columns: null })
      }
    })

    it('наборы сохраняются и читаются в том же порядке; другой участник и другой проект их не видят', async () => {
      const deals = ['amount', `custom.${score.id}`, 'title', 'labels', `custom.${region.id}`]
      expect(await json(await saveColumns(viewer, 'deals', { columns: deals }))).toEqual({
        columns: deals,
      })
      // Порядок задач — свой, не порядок TASK_COLUMNS.
      const tasks = ['subject', 'owner', 'done', 'priority']
      await json(await saveColumns(viewer, 'tasks', { columns: tasks }))
      const contacts = ['owner', 'name', `custom.${city.id}`]
      await json(await saveColumns(viewer, 'contacts', { columns: contacts }))
      const organizations = ['website', 'name']
      await json(await saveColumns(viewer, 'organizations', { columns: organizations }))

      // «Новый браузер» того же пользователя — те же наборы с сервера.
      expect(await columnsOf(viewer, 'deals')).toEqual({ columns: deals })
      expect(await columnsOf(viewer, 'tasks')).toEqual({ columns: tasks })
      expect(await columnsOf(viewer, 'contacts')).toEqual({ columns: contacts })
      expect(await columnsOf(viewer, 'organizations')).toEqual({ columns: organizations })
      // Другой участник того же проекта и тот же пользователь в другом проекте — по умолчанию.
      expect(await columnsOf(peer, 'deals')).toEqual({ columns: null })
      expect(await columnsOf(viewer, 'deals', projectB)).toEqual({ columns: null })
      // Настройки канбана колонки не трогают.
      expect(await settings(viewer)).toEqual(DEFAULTS)
    })

    it('код поля — в ответе `custom.<id>`; запись одного списка не трогает другие; null — по умолчанию', async () => {
      await json(await saveColumns(peer, 'deals', { columns: ['title', 'stage'] }))
      await json(await saveColumns(peer, 'tasks', { columns: ['done', 'subject'] }))
      expect(
        await json(
          await saveColumns(peer, 'deals', { columns: [`custom.${score.code}`, 'title'] }),
        ),
      ).toEqual({ columns: [`custom.${score.id}`, 'title'] })
      expect(await columnsOf(peer, 'tasks')).toEqual({ columns: ['done', 'subject'] })
      // Сортировка канбана при сохранённых колонках колонки не снимает.
      await json(await save(peer, { dealKanbanSort: { column: 'amount', direction: 'asc' } }))
      expect(await columnsOf(peer, 'deals')).toEqual({ columns: [`custom.${score.id}`, 'title'] })
      expect(await json(await saveColumns(peer, 'deals', { columns: null }))).toEqual({
        columns: null,
      })
      expect(await columnsOf(peer, 'deals')).toEqual({ columns: null })
      expect(await columnsOf(peer, 'tasks')).toEqual({ columns: ['done', 'subject'] })
      expect((await settings(peer)).dealKanbanSort).toEqual({ column: 'amount', direction: 'asc' })
    })

    it('неизвестный ключ и неверная форма — 400 INVALID_VIEW_SETTING с путём, набор не меняется', async () => {
      await json(await saveColumns(peer, 'contacts', { columns: ['name', 'email'] }))
      const many = Array.from({ length: MAX_LIST_COLUMNS + 1 }, (_, i) => `custom.x${i}`)
      const bad: [string, unknown, string][] = [
        ['contacts', null, ''],
        ['contacts', ['name'], ''],
        ['contacts', {}, 'columns'],
        ['contacts', { columns: 'name' }, 'columns'],
        ['contacts', { columns: [] }, 'columns'],
        ['contacts', { columns: many }, 'columns'],
        ['contacts', { columns: ['name', 'nope'] }, 'columns.1'],
        ['contacts', { columns: ['name', 7] }, 'columns.1'],
        ['contacts', { columns: ['name', 'phone', 'name'] }, 'columns.2'],
        // Колонка другого списка: «Етап» сделки у контактов.
        ['contacts', { columns: ['stage'] }, 'columns.0'],
        // Поле другой сущности и неизвестное поле.
        ['contacts', { columns: [`custom.${score.id}`] }, 'columns.0'],
        ['contacts', { columns: ['name', 'custom.no_such_field'] }, 'columns.1'],
        ['contacts', { columns: ['name', 'custom.'] }, 'columns.1'],
        // У задач пользовательских колонок нет.
        ['tasks', { columns: ['subject', `custom.${score.id}`] }, 'columns.1'],
        ['tasks', { columns: ['title'] }, 'columns.0'],
      ]
      for (const [list, body, path] of bad) {
        const res = await saveColumns(peer, list, body)
        expect(res.status, `${list} ${JSON.stringify(body).slice(0, 120)}`).toBe(400)
        expect(await problemOf(res)).toEqual(pathError('INVALID_VIEW_SETTING', path))
      }
      expect(await columnsOf(peer, 'contacts')).toEqual({ columns: ['name', 'email'] })
      expect(await columnsOf(peer, 'tasks')).toEqual({ columns: ['done', 'subject'] })
    })

    it('поле, которое роль не видит, сохранить нельзя', async () => {
      const limited = await h.signIn()
      await h.addMember(projectA, limited.id, 'manager')
      await setRole(limited, hiding(secretGroup))
      const res = await saveColumns(limited, 'deals', { columns: ['title', `custom.${secret.id}`] })
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_VIEW_SETTING', 'columns.1'))
      expect(await columnsOf(limited, 'deals')).toEqual({ columns: null })
    })

    it('колонка поля в архиве или скрытого от роли при чтении пропускается; не осталось ни одной — null', async () => {
      const reader = await h.signIn()
      await h.addMember(projectA, reader.id, 'manager')
      const archived = await field(dealGroup, 'col_archived')
      await json(
        await saveColumns(reader, 'deals', {
          columns: [`custom.${archived.id}`, 'title', `custom.${secret.id}`, 'amount'],
        }),
      )
      await json(
        await admin.api('POST', `/v1/fields/${archived.id}/archive`, { project: projectA }),
      )
      expect(await columnsOf(reader, 'deals')).toEqual({
        columns: ['title', `custom.${secret.id}`, 'amount'],
      })
      await setRole(reader, hiding(secretGroup))
      expect(await columnsOf(reader, 'deals')).toEqual({ columns: ['title', 'amount'] })

      await setRole(reader, fullPermissions())
      await json(await saveColumns(reader, 'deals', { columns: [`custom.${secret.id}`] }))
      await setRole(reader, hiding(secretGroup))
      expect(await columnsOf(reader, 'deals')).toEqual({ columns: null })
    })

    it('колонки полей контакта и организации у сделок сохраняются и читаются обратно; скрытые от роли — нет (тикет crm-pipedrive-look/16)', async () => {
      const owner = await h.signIn()
      await h.addMember(projectA, owner.id, 'manager')
      const contactSecretGroup = await group('contact', 'Таємне контакту')
      const contactSecret = await field(contactSecretGroup, 'col_contact_secret')
      const industry = await field(await group('organization', 'Колонки організацій'), 'col_galuz')
      const saved = await json<ListColumnsSetting>(
        await saveColumns(owner, 'deals', {
          columns: [
            'title',
            'contact.phone',
            `contact.custom.${city.code}`,
            'organization.address',
            `organization.custom.${industry.id}`,
            `contact.custom.${contactSecret.id}`,
          ],
        }),
      )
      const keys = [
        'title',
        'contact.phone',
        `contact.custom.${city.id}`,
        'organization.address',
        `organization.custom.${industry.id}`,
        `contact.custom.${contactSecret.id}`,
      ]
      expect(saved).toEqual({ columns: keys })
      expect(await columnsOf(owner, 'deals')).toEqual({ columns: keys })
      // Группа контакта скрыта от роли — колонка при чтении пропускается, сохранить её нельзя.
      await setRole(owner, hiding(contactSecretGroup))
      expect(await columnsOf(owner, 'deals')).toEqual({ columns: keys.slice(0, 5) })
      const res = await saveColumns(owner, 'deals', {
        columns: ['title', `contact.custom.${contactSecret.id}`],
      })
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_VIEW_SETTING', 'columns.1'))
      // Поле контакта не колонка организации, колонки контакта сделки — не колонки контактов.
      for (const [list, columns] of [
        ['deals', [`organization.custom.${city.id}`]],
        ['contacts', ['contact.phone']],
        ['contacts', [`contact.custom.${city.id}`]],
      ] as const) {
        const bad = await saveColumns(owner, list, { columns })
        expect(bad.status, `${list} ${columns[0]}`).toBe(400)
      }
    })

    it('неизвестный список — 404', async () => {
      const res = await viewer.api('GET', '/v1/view-settings/columns/leads', { project: projectA })
      expect(res.status).toBe(404)
      const put = await saveColumns(viewer, 'leads', { columns: ['title'] })
      expect(put.status).toBe(404)
    })
  })

  it('ключ API — 403 API_KEY_NOT_ALLOWED на каждом маршруте', async () => {
    const key = await createApiKey(
      h,
      admin,
      projectA,
      await createRole(h, projectA, fullPermissions()),
    )
    for (const [method, path, body] of [
      ['GET', '/v1/view-settings', undefined],
      ['PUT', '/v1/view-settings', { dealKanbanSort: { column: 'amount', direction: 'asc' } }],
      ['GET', '/v1/view-settings/columns/deals', undefined],
      ['PUT', '/v1/view-settings/columns/tasks', { columns: ['subject'] }],
    ] as const) {
      const res = await key.api(method, path, {
        project: projectA,
        ...(body ? { body } : {}),
      })
      expect(res.status, `${method} ${path}`).toBe(403)
      expect((await problemOf(res)).code).toBe('API_KEY_NOT_ALLOWED')
    }
  })
})
