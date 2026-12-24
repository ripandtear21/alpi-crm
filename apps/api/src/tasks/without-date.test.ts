import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sendTaskReminders } from '../notifications/reminders.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { TaskView } from './tasks.ts'

// Задача без даты (тикет crm-tasks/16) на настоящем PostgreSQL, API ходит ролью приложения:
// создание, снятие и установка даты, отказы с именем поля, история, список с группой «Без дати» в
// конце и граница страниц, периоды и просроченность, напоминание после снятия даты. Темы —
// выдуманные.

interface Page {
  data: TaskView[]
  next_cursor: string | null
}

const UNDATED = { startDate: null, startTime: null, endDate: null, endTime: null }

describe('задача без даты', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let typeId: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_without_date')
    admin = await h.signIn('owner')
    ;({ project, typeId } = await projectWithType('Без дати'))
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function projectWithType(name: string): Promise<{ project: string; typeId: string }> {
    const { id: created } = await h.createProject(admin, name)
    const { id } = await h.owner
      .insertInto('task_type')
      .values({ project_id: created, name: 'Справа (тест)', icon: 'task', sort: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { project: created, typeId: id }
  }

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const post = (body: Record<string, unknown>) =>
    admin.api('POST', '/v1/tasks', { project, body: { typeId, ...body } })
  const create = async (body: Record<string, unknown> = {}) => json<TaskView>(await post(body), 201)
  const patch = (id: string, body: Record<string, unknown>) =>
    admin.api('PATCH', `/v1/tasks/${id}`, { project, body })
  const change = async (id: string, body: Record<string, unknown>) =>
    json<TaskView>(await patch(id, body))
  const listed = async (query: string, of = project): Promise<Page> =>
    json<Page>(await admin.api('GET', `/v1/tasks?${query}`, { project: of }))
  const ids = async (query: string, of = project) =>
    (await listed(`limit=200&${query}`, of)).data.map((t) => t.id)

  it('создать без даты, поставить дату, дать время, снять дату вместе со временем', async () => {
    const task = await create({ subject: 'Колись' })
    expect(task).toMatchObject(UNDATED)
    expect(await create({ startDate: null, endDate: null })).toMatchObject(UNDATED)

    // Дата одна: конец — тот же день, задача на день.
    expect(await change(task.id, { startDate: '2026-12-10' })).toMatchObject({
      startDate: '2026-12-10',
      startTime: null,
      endDate: '2026-12-10',
      endTime: null,
    })
    await change(task.id, { startTime: '10:00', endDate: '2026-12-12', endTime: '09:00' })
    expect(await change(task.id, { startDate: null })).toMatchObject(UNDATED)

    const whole = {
      startDate: '2026-12-10',
      startTime: '10:00',
      endDate: '2026-12-10',
      endTime: '10:30',
    }
    expect(await change(task.id, whole)).toMatchObject(whole)
    // Форма снимает дату всеми четырьмя полями сразу.
    expect(await change(task.id, UNDATED)).toMatchObject(UNDATED)
    // Правка другого поля даты не трогает.
    expect(await change(task.id, { subject: 'Пізніше' })).toMatchObject(UNDATED)
  })

  it('одна дата из двух пустая и время без даты — 400 с именем поля, задача не меняется', async () => {
    const refusals: [Record<string, unknown>, string][] = [
      [{ endDate: '2026-12-10' }, 'startDate'],
      [{ startDate: null, endDate: '2026-12-10' }, 'startDate'],
      [{ startDate: '2026-12-10', endDate: null }, 'endDate'],
      [{ startTime: '10:00' }, 'startTime'],
      [{ startDate: null, endTime: '10:00' }, 'endTime'],
      [{ startDate: null, startTime: '10:00', endTime: '11:00' }, 'startTime'],
    ]
    const undated = await create()
    for (const [body, path] of refusals) {
      for (const res of [await post(body), await patch(undated.id, body)]) {
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect(await problemOf(res)).toEqual(pathError('INVALID_TASK', path))
      }
    }
    const dated = await create({ startDate: '2026-12-10', startTime: '10:00' })
    for (const [body, path] of [
      [{ endDate: null }, 'endDate'],
      [{ startDate: null, startTime: '10:00' }, 'startTime'],
    ] as const) {
      const res = await patch(dated.id, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_TASK', path))
    }
    expect(await json(await admin.api('GET', `/v1/tasks/${dated.id}`, { project }))).toEqual(dated)
  })

  it('история: снятие даты записано всеми полями «было — стало»; вернуть «было» — вернуть дату со временем', async () => {
    const before = {
      startDate: '2026-12-10',
      startTime: '10:00',
      endDate: '2026-12-11',
      endTime: '09:30',
    }
    const task = await create(before)
    await change(task.id, { startDate: null })
    const rows = await h.owner
      .selectFrom('change_log')
      .select(['field', 'before', 'after'])
      .where('entity_type', '=', 'task')
      .where('entity_id', '=', task.id)
      .where('field', 'in', Object.keys(before))
      .execute()
    expect(Object.fromEntries(rows.map((r) => [r.field, r.before]))).toEqual(before)
    expect(rows.every((r) => r.after === null)).toBe(true)

    const back = Object.fromEntries(rows.map((r) => [r.field, r.before]))
    expect(await change(task.id, back)).toMatchObject(before)
  })

  it('просроченность и периоды: без даты — никогда и ни в одном; «все» и period=undated её показывают', async () => {
    const task = await create()
    const past = await create({ startDate: '2020-01-10' })
    expect(await ids('overdue=true')).toContain(past.id)
    expect(await ids('overdue=true')).not.toContain(task.id)
    // «Не просрочена» — и задача без даты.
    expect(await ids('overdue=false')).toContain(task.id)
    for (const query of [
      'from=2000-01-01&to=2100-12-31',
      'from=2000-01-01',
      'to=2100-12-31',
      ...['today', 'tomorrow', 'this_week', 'next_week'].map((p) => `period=${p}`),
    ]) {
      expect(await ids(query), query).not.toContain(task.id)
    }
    expect(await ids('')).toContain(task.id)
    const undated = await ids('period=undated')
    expect(undated).toContain(task.id)
    expect(undated).not.toContain(past.id)

    await change(past.id, { startDate: null })
    expect(await ids('overdue=true')).not.toContain(past.id)
    await change(task.id, { startDate: '2020-01-10' })
    expect(await ids('overdue=true')).toContain(task.id)
  })

  it('напоминание: дату сняли до срока — не приходит; поставили снова — приходит о новом начале', async () => {
    const task = await create({ startDate: '2026-12-10', startTime: '10:00' })
    const reminders = async () =>
      (
        await h.owner
          .selectFrom('notification')
          .select('task_start_at')
          .where('task_id', '=', task.id)
          .where('kind', '=', 'task_reminder')
          .execute()
      ).map((r) => r.task_start_at?.toISOString())
    await change(task.id, { startDate: null })
    // 10:00 по Киеву — 08:00Z; напоминание — за 15 минут.
    await sendTaskReminders(h.appDb, new Date('2026-12-10T07:50:00Z'))
    expect(await reminders()).toEqual([])
    await change(task.id, { startDate: '2026-12-10', startTime: '11:00' })
    await sendTaskReminders(h.appDb, new Date('2026-12-10T08:50:00Z'))
    expect(await reminders()).toEqual(['2026-12-10T09:00:00.000Z'])
  })

  it('список: 120 задач, 50 из них без даты, страницами — без пропусков и повторов, без даты — в конце', async () => {
    const at = await projectWithType('Сторінки')
    // 70 задач с датой: по 10 на одно и то же начало, у половины групп — на день. Вставка
    // вперемешку: порядок создания порядку списка не помогает.
    const rows = Array.from({ length: 120 }, (_, i) => {
      const undated = i % 12 < 5
      const group = i % 7
      const date = undated ? null : `2026-12-${String(10 + group).padStart(2, '0')}`
      return {
        project_id: at.project,
        type_id: at.typeId,
        subject: `Справа ${i}`,
        start_date: date,
        end_date: date,
        start_time: undated || group % 2 === 0 ? null : '10:00',
        owner_id: admin.id,
        created_by: admin.id,
      }
    })
    expect(rows.filter((r) => r.start_date === null)).toHaveLength(50)
    await h.owner.insertInto('task').values(rows).execute()

    const whole = (await listed('limit=200', at.project)).data
    expect(whole).toHaveLength(120)
    const key = (t: TaskView) =>
      `${t.startDate === null ? 'я' : `${t.startDate} ${t.startTime ?? '00:00'}`} ${t.id}`
    expect(whole.map(key)).toEqual(whole.map(key).sort())
    expect(whole.slice(70).every((t) => t.startDate === null)).toBe(true)

    // 70 — страница кончается ровно на границе «с датой — без даты», 7 — граница внутри страницы
    // и начало страниц посреди равных начал.
    for (const limit of [7, 35, 70, 71]) {
      const seen: string[] = []
      let cursor: string | null = null
      do {
        const next: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
        const page: Page = await listed(`limit=${limit}${next}`, at.project)
        seen.push(...page.data.map((t) => t.id))
        cursor = page.next_cursor
      } while (cursor && seen.length <= 120)
      expect(seen, `по ${limit}`).toEqual(whole.map((t) => t.id))
    }
  })
})
