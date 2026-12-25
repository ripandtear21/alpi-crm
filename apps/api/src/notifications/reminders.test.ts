import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type ApiHarness, startApiHarness } from '../testing/api-harness.ts'
import { sendTaskReminders } from './reminders.ts'

// Напоминания о задачах (тикет crm-tasks/11) на настоящем PostgreSQL, роль приложения, время
// подменено аргументом `now`. Часовой пояс проектов — Europe/Kyiv (в декабре UTC+2): задача
// на 10:00 начинается в 08:00Z. Каждый тест — на свою дату: прогон пишет напоминания всем
// задачам, которым пора, и чужие тесты не должны попасть в окно.

const at = (iso: string) => new Date(iso)

describe('напоминания о задачах (task-reminders)', () => {
  let h: ApiHarness
  let projectA: string
  let projectB: string
  let typeA: string
  let typeB: string
  let counter = 0

  /** Участник проекта (служебной ролью); `minutes` — его настройка, нет — по умолчанию. */
  async function member(projectId: string, minutes?: number): Promise<string> {
    const id = `reminder-user-${++counter}`
    await h.owner
      .insertInto('user')
      .values({ id, name: `Нагадування ${counter}`, email: `${id}@example.test` })
      .execute()
    await h.addMember(projectId, id)
    if (minutes !== undefined) {
      await h.owner
        .insertInto('notification_setting')
        .values({ project_id: projectId, user_id: id, reminder_minutes: minutes })
        .execute()
    }
    return id
  }

  async function task(
    projectId: string,
    ownerId: string,
    date: string,
    time: string | null,
    extra: { done?: boolean; deleted?: boolean } = {},
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: projectId,
        type_id: projectId === projectA ? typeA : typeB,
        subject: `Задача ${++counter}`,
        start_date: date,
        start_time: time,
        end_date: date,
        owner_id: ownerId,
        created_by: ownerId,
        done_at: extra.done ? new Date() : null,
        deleted_at: extra.deleted ? new Date() : null,
        deleted_by: extra.deleted ? ownerId : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Напоминания задачи: кому, о каком начале, в каком проекте. */
  async function reminders(taskId: string) {
    const rows = await h.owner
      .selectFrom('notification')
      .select(['project_id', 'user_id', 'task_start_at', 'kind', 'read_at'])
      .where('task_id', '=', taskId)
      .orderBy('task_start_at')
      .execute()
    return rows.map((r) => ({
      projectId: r.project_id,
      userId: r.user_id,
      startAt: r.task_start_at?.toISOString() ?? null,
      kind: r.kind,
    }))
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_reminders')
    const admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Нагадування А')).id
    projectB = (await h.createProject(admin, 'Нагадування Б')).id
    const type = async (projectId: string) =>
      (
        await h.owner
          .insertInto('task_type')
          .values({ project_id: projectId, name: 'Дзвінок (нагадування)', icon: 'bell', sort: 100 })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    typeA = await type(projectA)
    typeB = await type(projectB)
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('задача через 10 минут при настройке 15 — одно напоминание; повторный запуск не дублирует', async () => {
    const user = await member(projectA)
    const id = await task(projectA, user, '2026-12-10', '10:00')

    // За 20 минут — рано.
    await sendTaskReminders(h.appDb, at('2026-12-10T07:40:00Z'))
    expect(await reminders(id)).toEqual([])

    await sendTaskReminders(h.appDb, at('2026-12-10T07:50:00Z'))
    const once = [
      {
        projectId: projectA,
        userId: user,
        startAt: '2026-12-10T08:00:00.000Z',
        kind: 'task_reminder',
      },
    ]
    expect(await reminders(id)).toEqual(once)

    await sendTaskReminders(h.appDb, at('2026-12-10T07:51:00Z'))
    await sendTaskReminders(h.appDb, at('2026-12-10T07:59:30Z'))
    expect(await reminders(id)).toEqual(once)
  })

  it('после переноса задачи на другое время — новое напоминание о новом начале', async () => {
    const user = await member(projectA)
    const id = await task(projectA, user, '2026-12-11', '10:00')
    await sendTaskReminders(h.appDb, at('2026-12-11T07:50:00Z'))
    expect(await reminders(id)).toHaveLength(1)

    await h.owner.updateTable('task').set({ start_time: '10:30' }).where('id', '=', id).execute()
    await sendTaskReminders(h.appDb, at('2026-12-11T08:20:00Z'))
    expect((await reminders(id)).map((r) => r.startAt)).toEqual([
      '2026-12-11T08:00:00.000Z',
      '2026-12-11T08:30:00.000Z',
    ])
  })

  it('личный пояс момент не сдвигает, и его смена второго напоминания не даёт (crm-build/34)', async () => {
    const user = await member(projectA)
    const id = await task(projectA, user, '2026-12-17', '10:00')
    const setZone = (time_zone: string) =>
      h.owner
        .insertInto('user_preference')
        .values({ user_id: user, time_zone })
        .onConflict((oc) => oc.column('user_id').doUpdateSet({ time_zone }))
        .execute()
    await setZone('Asia/Tokyo')
    // 10:00 в Токио — 01:00Z: задача на 10:00 Киева — не в это время.
    await sendTaskReminders(h.appDb, at('2026-12-17T00:50:00Z'))
    expect(await reminders(id)).toEqual([])
    await sendTaskReminders(h.appDb, at('2026-12-17T07:50:00Z'))
    await setZone('America/New_York')
    await sendTaskReminders(h.appDb, at('2026-12-17T07:55:00Z'))
    await sendTaskReminders(h.appDb, at('2026-12-17T14:50:00Z'))
    expect((await reminders(id)).map((r) => r.startAt)).toEqual(['2026-12-17T08:00:00.000Z'])
  })

  it('выполненная, в корзине, без времени и уже начавшаяся задача — без напоминания', async () => {
    const user = await member(projectA)
    const done = await task(projectA, user, '2026-12-12', '10:00', { done: true })
    const deleted = await task(projectA, user, '2026-12-12', '10:00', { deleted: true })
    const allDay = await task(projectA, user, '2026-12-12', null)
    const started = await task(projectA, user, '2026-12-12', '09:30')
    await sendTaskReminders(h.appDb, at('2026-12-12T07:50:00Z'))
    for (const id of [done, deleted, allDay, started]) {
      expect(await reminders(id)).toEqual([])
    }
  })

  it('настройка 5 — напоминание только за 5 минут; настройка 0 — в минуту начала', async () => {
    const five = await member(projectA, 5)
    const zero = await member(projectA, 0)
    const fiveTask = await task(projectA, five, '2026-12-13', '10:00')
    const zeroTask = await task(projectA, zero, '2026-12-13', '10:00')

    await sendTaskReminders(h.appDb, at('2026-12-13T07:50:00Z'))
    expect(await reminders(fiveTask)).toEqual([])
    await sendTaskReminders(h.appDb, at('2026-12-13T07:56:00Z'))
    expect(await reminders(fiveTask)).toHaveLength(1)
    expect(await reminders(zeroTask)).toEqual([])

    // Запуск раз в минуту приходит чуть позже начала: настройка 0 напоминает в эту минуту.
    await sendTaskReminders(h.appDb, at('2026-12-13T08:00:20Z'))
    expect(await reminders(zeroTask)).toHaveLength(1)
  })

  it('окно напоминания закрывается через минуту после начала: опоздавший запуск — без напоминания', async () => {
    const zero = await member(projectA, 0)
    const late = await task(projectA, zero, '2026-12-15', '10:00')
    // Начало — 08:00Z; запуск в начало + 61 с уже не напоминает.
    await sendTaskReminders(h.appDb, at('2026-12-15T08:01:01Z'))
    expect(await reminders(late)).toEqual([])
    // В начало + 59 с — ещё напоминает.
    await sendTaskReminders(h.appDb, at('2026-12-15T08:00:59Z'))
    expect(await reminders(late)).toHaveLength(1)
  })

  it('задачи блокирует по порядку id, как передача сделки: взаимной блокировки нет', async () => {
    const user = await member(projectA)
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string]
    // Строка с большим id записана первой: без сортировки она и вставлялась бы первой.
    const ids = [
      await task(projectA, user, '2026-12-16', '10:00'),
      await task(projectA, user, '2026-12-16', '10:00'),
    ]
    await h.owner
      .updateTable('task')
      .set({ id: high })
      .where('id', '=', ids[0] ?? '')
      .execute()
    await h.owner
      .updateTable('task')
      .set({ id: low })
      .where('id', '=', ids[1] ?? '')
      .execute()
    const lock = (trx: typeof h.owner, id: string) =>
      sql`select from task where id = ${id} for update nowait`.execute(trx)
    const started = await h.owner.transaction().execute(async (trx) => {
      await lock(trx, low)
      const running = sendTaskReminders(h.appDb, at('2026-12-16T07:50:00Z'))
      await vi.waitFor(
        async () => {
          const { rows } = await sql<{ n: number }>`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(h.owner)
          expect(rows[0]?.n).toBe(1)
        },
        { timeout: 20_000 },
      )
      // Запуск ждёт первую задачу и второй ещё не держит.
      await lock(trx, high)
      return { running }
    })
    await started.running
    expect(await reminders(low)).toHaveLength(1)
    expect(await reminders(high)).toHaveLength(1)
  })

  it('напоминание получает ответственный в своём проекте; отключённому участнику — нет', async () => {
    const inA = await member(projectA)
    const inB = await member(projectB)
    const gone = await member(projectA)
    const taskA = await task(projectA, inA, '2026-12-14', '10:00')
    const taskB = await task(projectB, inB, '2026-12-14', '10:00')
    const goneTask = await task(projectA, gone, '2026-12-14', '10:00')
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', projectA)
      .where('user_id', '=', gone)
      .execute()

    const written = await sendTaskReminders(h.appDb, at('2026-12-14T07:50:00Z'))
    expect(written).toBe(2)
    expect(await reminders(taskA)).toEqual([
      expect.objectContaining({ projectId: projectA, userId: inA }),
    ])
    expect(await reminders(taskB)).toEqual([
      expect.objectContaining({ projectId: projectB, userId: inB }),
    ])
    expect(await reminders(goneTask)).toEqual([])
  })
})
