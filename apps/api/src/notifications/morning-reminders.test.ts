import { randomUUID } from 'node:crypto'
import { fullPermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import { sendMorningReminders, sendTaskReminders } from './reminders.ts'
import type { NotificationsPage } from './routes.ts'

// Утреннее напоминание о задачах без времени (тикет crm-tasks/18) на настоящем PostgreSQL, роль
// приложения, время подменено аргументом `now`. Пояс проектов — Europe/Kyiv: в декабре UTC+2, утро по
// умолчанию (9:00) — 07:00Z. У каждого теста свои люди: запуск разбирает день всем, чей час наступил.

describe('утреннее напоминание о задачах без времени (task-reminders)', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  const types = new Map<string, string>()
  let counter = 0

  const run = (iso: string) => sendMorningReminders(h.appDb, new Date(iso))

  /** Участник проекта (служебной ролью); `hour` — его час, null — выключено, нет — по умолчанию. */
  async function member(hour?: number | null, projectId = projectA): Promise<string> {
    const id = `morning-user-${++counter}`
    await h.owner
      .insertInto('user')
      .values({ id, name: `Ранок ${counter}`, email: `${id}@example.test` })
      .execute()
    await h.addMember(projectId, id)
    if (hour !== undefined) await setHour(id, hour, projectId)
    return id
  }

  const setHour = (userId: string, hour: number | null, projectId = projectA) =>
    h.owner
      .insertInto('notification_setting')
      .values({ project_id: projectId, user_id: userId, morning_hour: hour })
      .onConflict((oc) => oc.columns(['project_id', 'user_id']).doUpdateSet({ morning_hour: hour }))
      .execute()

  async function task(
    ownerId: string,
    date: string | null,
    extra: { time?: string; done?: boolean; deleted?: boolean; endDate?: string } = {},
    projectId = projectA,
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: projectId,
        type_id: types.get(projectId) ?? '',
        subject: `Задача ${++counter}`,
        start_date: date,
        start_time: extra.time ?? null,
        end_date: extra.endDate ?? date,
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

  async function tasks(ownerId: string, date: string, count: number): Promise<string[]> {
    const ids: string[] = []
    for (let i = 0; i < count; i++) ids.push(await task(ownerId, date))
    return ids
  }

  /** Утренние уведомления человека: [день, задача или null, счётчик]. */
  async function mornings(userId: string, projectId = projectA) {
    const { rows } = await sql<{ day: string; task: string | null; count: number }>`
      select to_char(task_day, 'YYYY-MM-DD') as day, task_id as task, count
      from notification
      where kind = 'task_morning' and user_id = ${userId} and project_id = ${projectId}
      order by task_day, task_id
    `.execute(h.owner)
    return rows.map((row) => [row.day, row.task, row.count])
  }

  /** Те же строки для задач `ids` — по одной на задачу. */
  const each = (day: string, ids: string[]) => [...ids].sort().map((id) => [day, id, 1])

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_morning_reminders')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Ранок А')).id
    projectB = (await h.createProject(admin, 'Ранок Б')).id
    for (const project_id of [projectA, projectB]) {
      const { id } = await h.owner
        .insertInto('task_type')
        .values({ project_id, name: 'Дзвінок (ранок)', icon: 'bell', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
      types.set(project_id, id)
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('по умолчанию — в 9:00 по поясу проекта, один раз; свой час — в свой', async () => {
    const byDefault = await member()
    const late = await member(11)
    const midnight = await member(0)
    const [a, b, c] = [
      await task(byDefault, '2026-12-10'),
      await task(late, '2026-12-10'),
      await task(midnight, '2026-12-10'),
    ]

    await run('2026-12-09T22:00:00Z') // 00:00 десятого
    expect(await mornings(midnight)).toEqual(each('2026-12-10', [c]))
    await run('2026-12-10T06:59:59Z')
    expect(await mornings(byDefault)).toEqual([])
    await run('2026-12-10T07:00:00Z')
    expect(await mornings(byDefault)).toEqual(each('2026-12-10', [a]))
    expect(await mornings(late)).toEqual([])
    await run('2026-12-10T09:00:00Z')
    expect(await mornings(late)).toEqual(each('2026-12-10', [b]))

    await run('2026-12-10T07:01:00Z')
    await run('2026-12-10T21:59:00Z')
    expect(await mornings(byDefault)).toHaveLength(1)
    expect(await mornings(late)).toHaveLength(1)
    expect(await mornings(midnight)).toHaveLength(1)
  })

  it('выключено — ничего весь день', async () => {
    const off = await member(null)
    await task(off, '2026-12-10')
    await run('2026-12-10T07:00:00Z')
    await run('2026-12-10T21:59:00Z')
    expect(await mornings(off)).toEqual([])
  })

  it('пять задач — пять уведомлений, шесть — одно с числом', async () => {
    const five = await member()
    const six = await member()
    const ids = await tasks(five, '2026-12-10', 5)
    await tasks(six, '2026-12-10', 6)
    await run('2026-12-10T07:00:00Z')
    expect(await mornings(five)).toEqual(each('2026-12-10', ids))
    expect(await mornings(six)).toEqual([['2026-12-10', null, 6]])
  })

  it('выполненная, удалённая, без даты, просроченная, завтрашняя, со временем и чужая — ни уведомления, ни в числе', async () => {
    const user = await member()
    const mate = await member()
    const others = async () => {
      await task(user, '2026-12-10', { done: true })
      await task(user, '2026-12-10', { deleted: true })
      await task(user, null)
      await task(user, '2026-12-09')
      // Началась вчера, идёт до завтра: день задачи — вчера.
      await task(user, '2026-12-09', { endDate: '2026-12-11' })
      await task(user, '2026-12-11')
      await task(user, '2026-12-10', { time: '18:00' })
      await task(mate, '2026-12-10')
    }
    await others()
    await run('2026-12-10T07:00:00Z')
    expect(await mornings(user)).toEqual([])

    const counted = await member()
    await tasks(counted, '2026-12-10', 6)
    await h.owner
      .updateTable('task')
      .set({ owner_id: counted })
      .where('owner_id', '=', user)
      .execute()
    await run('2026-12-10T07:01:00Z')
    expect(await mornings(counted)).toEqual([['2026-12-10', null, 6]])
  })

  it('отключённый, заблокированный и без права видеть задачи — ничего; право вернули — напоминание приходит', async () => {
    const disabled = await member()
    const banned = await member()
    const blind = await member()
    for (const user of [disabled, banned, blind]) await task(user, '2026-12-10')
    const memberOf = (userId: string) =>
      h.owner
        .updateTable('project_member')
        .where('project_id', '=', projectA)
        .where('user_id', '=', userId)
    await memberOf(disabled).set({ disabled_at: new Date() }).execute()
    await h.owner.updateTable('user').set({ banned: true }).where('id', '=', banned).execute()
    const permissions = fullPermissions()
    const role = await createRole(h, projectA, {
      ...permissions,
      actions: { ...permissions.actions, tasks: [] },
    })
    const { role_id: previous } = await h.owner
      .selectFrom('project_member')
      .select('role_id')
      .where('project_id', '=', projectA)
      .where('user_id', '=', blind)
      .executeTakeFirstOrThrow()
    await memberOf(blind).set({ role_id: role }).execute()

    await run('2026-12-10T07:00:00Z')
    for (const user of [disabled, banned, blind]) expect(await mornings(user)).toEqual([])
    await memberOf(blind).set({ role_id: previous }).execute()
    await run('2026-12-10T07:05:00Z')
    expect(await mornings(blind)).toHaveLength(1)
  })

  it('перенесли на другой день — в тот день снова; сменили час или включили заново в тот же день — второго нет', async () => {
    const user = await member()
    const id = await task(user, '2026-12-10')
    await run('2026-12-10T07:00:00Z')
    await setHour(user, 11)
    await run('2026-12-10T09:00:00Z')
    await setHour(user, null)
    await run('2026-12-10T09:01:00Z')
    await setHour(user, 9)
    await run('2026-12-10T10:00:00Z')
    expect(await mornings(user)).toEqual(each('2026-12-10', [id]))

    await h.owner
      .updateTable('task')
      .set({ start_date: '2026-12-11', end_date: '2026-12-11' })
      .where('id', '=', id)
      .execute()
    await run('2026-12-11T06:59:00Z')
    expect(await mornings(user)).toHaveLength(1)
    await run('2026-12-11T07:00:00Z')
    expect(await mornings(user)).toEqual([
      ['2026-12-10', id, 1],
      ['2026-12-11', id, 1],
    ])
  })

  it('задача появилась после утра — в этот день не напоминает, даже если утром задач не было', async () => {
    const user = await member()
    await run('2026-12-10T07:00:00Z')
    await tasks(user, '2026-12-10', 7)
    await run('2026-12-10T07:01:00Z')
    expect(await mornings(user)).toEqual([])
  })

  it('сменили ответственного: напоминание — тому, чья задача в его час; прежнему второго нет', async () => {
    const [before, early] = [await member(), await member()]
    const later = await member(11)
    const id = await task(before, '2026-12-10')
    const give = (owner_id: string) =>
      h.owner.updateTable('task').set({ owner_id }).where('id', '=', id).execute()
    await give(early)
    await run('2026-12-10T07:00:00Z')
    expect(await mornings(before)).toEqual([])
    expect(await mornings(early)).toEqual(each('2026-12-10', [id]))
    await give(later)
    await run('2026-12-10T09:00:00Z')
    expect(await mornings(later)).toEqual(each('2026-12-10', [id]))
    expect(await mornings(early)).toHaveLength(1)
  })

  it('сервер стоял в этот час — приходит после запуска; наступил другой день — уже нет', async () => {
    const [sameDay, nextDay] = [await member(), await member()]
    const id = await task(sameDay, '2026-12-12')
    await run('2026-12-12T21:59:00Z') // 23:59
    expect(await mornings(sameDay)).toEqual(each('2026-12-12', [id]))
    await task(nextDay, '2026-12-13')
    await run('2026-12-14T07:00:00Z')
    expect(await mornings(nextDay)).toEqual([])
  })

  it('два запуска одновременно: второй ждёт строку настройки и второго напоминания не пишет', async () => {
    const [one, many] = [await member(9), await member()]
    const id = await task(one, '2026-12-15')
    await tasks(many, '2026-12-15', 6)
    /** Сколько запросов ждут чужую блокировку. */
    const waiting = async () =>
      Number(
        (
          await sql<{ n: string }>`
            select count(*) as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(h.owner)
        ).rows[0]?.n,
      )
    // Пока строка занята, оба запуска успевают прочитать «день ещё не отмечен».
    const runs = await h.owner.transaction().execute(async (trx) => {
      await sql`select from notification_setting where user_id = ${one} for update`.execute(trx)
      const started = [run('2026-12-15T07:00:00Z'), run('2026-12-15T07:00:00Z')]
      await vi.waitFor(async () => expect(await waiting()).toBe(2), { timeout: 20_000 })
      return started
    })
    await Promise.all(runs)
    expect(await mornings(one)).toEqual(each('2026-12-15', [id]))
    expect(await mornings(many)).toEqual([['2026-12-15', null, 6]])
  })

  it('задачи блокирует по порядку id, как передача сделки: взаимной блокировки нет', async () => {
    const user = await member()
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string]
    // Строка с большим id записана первой: без сортировки она и вставлялась бы первой.
    const ids = [await task(user, '2026-12-16'), await task(user, '2026-12-16')]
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
      const running = run('2026-12-16T07:00:00Z')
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
    expect(await mornings(user)).toHaveLength(2)
  })

  it('переход на летнее время и обратно: 9:00 — по часам; пропавший час — в следующий; повторившийся — один раз', async () => {
    const autumn = await member(3)
    const id = await task(autumn, '2026-10-25')
    // 25.10.2026 в Киеве 03:00–03:59 дважды: сначала UTC+3, потом UTC+2.
    await run('2026-10-24T23:59:00Z')
    expect(await mornings(autumn)).toEqual([])
    await run('2026-10-25T00:00:00Z')
    await run('2026-10-25T01:00:00Z')
    expect(await mornings(autumn)).toEqual(each('2026-10-25', [id]))

    // 28.03.2027 после 02:59 сразу 04:00.
    const [spring, nine] = [await member(3), await member()]
    const [lost, usual] = [await task(spring, '2027-03-28'), await task(nine, '2027-03-28')]
    await run('2027-03-28T00:59:00Z')
    expect(await mornings(spring)).toEqual([])
    await run('2027-03-28T01:00:00Z')
    expect(await mornings(spring)).toEqual(each('2027-03-28', [lost]))
    await run('2027-03-28T05:59:00Z')
    expect(await mornings(nine)).toEqual([])
    await run('2027-03-28T06:00:00Z')
    expect(await mornings(nine)).toEqual(each('2027-03-28', [usual]))
  })

  it('проекты раздельно: у каждого свой пояс, свой час и свои задачи одного человека', async () => {
    await h.owner
      .updateTable('project')
      .set({ timezone: 'America/New_York' })
      .where('id', '=', projectB)
      .execute()
    const user = await member(8)
    await h.addMember(projectB, user)
    const inA = await task(user, '2027-04-05')
    const inB = await task(user, '2027-04-05', {}, projectB)
    await run('2027-04-05T05:00:00Z') // Киев — 08:00, Нью-Йорк — 01:00
    expect(await mornings(user)).toEqual(each('2027-04-05', [inA]))
    await run('2027-04-05T12:59:00Z') // Киев — 15:59, Нью-Йорк — 08:59
    expect(await mornings(user, projectB)).toEqual([])
    await run('2027-04-05T13:00:00Z') // Нью-Йорк — 09:00
    expect(await mornings(user, projectB)).toEqual(each('2027-04-05', [inB]))
    expect(await mornings(user)).toHaveLength(1)
  })

  describe('личный пояс (тикет crm-build/34)', () => {
    const setZone = (userId: string, time_zone: string | null) =>
      h.owner
        .insertInto('user_preference')
        .values({ user_id: userId, time_zone })
        .onConflict((oc) => oc.column('user_id').doUpdateSet({ time_zone }))
        .execute()

    it('день и час — получателя: свои 9:00, и летом, и зимой; у соседа без пояса — проекта', async () => {
      const [newYork, plain] = [await member(), await member()]
      await setZone(newYork, 'America/New_York')
      // США переводят часы 14 марта 2027: 9:00 — 14:00Z до перевода и 13:00Z после.
      const days = ['2027-03-13', '2027-03-15'] as const
      const mine = [await task(newYork, days[0]), await task(newYork, days[1])]
      const his = await task(plain, days[0])
      await run('2027-03-13T07:00:00Z') // Киев — 09:00
      expect(await mornings(plain)).toEqual(each(days[0], [his]))
      expect(await mornings(newYork)).toEqual([])
      await run('2027-03-13T13:59:00Z')
      expect(await mornings(newYork)).toEqual([])
      await run('2027-03-13T14:00:00Z')
      expect(await mornings(newYork)).toEqual(each(days[0], [mine[0] ?? '']))
      await run('2027-03-15T12:59:00Z')
      expect(await mornings(newYork)).toHaveLength(1)
      await run('2027-03-15T13:00:00Z')
      expect(await mornings(newYork)).toEqual([
        ...each(days[0], [mine[0] ?? '']),
        ...each(days[1], [mine[1] ?? '']),
      ])
    })

    it('пояс, которого база не знает: сосед напоминание получает, сам человек — в 9:00 проекта', async () => {
      const [lost, plain, madrid] = [await member(), await member(), await member()]
      await setZone(lost, 'Mars/Olympus')
      await setZone(madrid, 'Europe/Madrid')
      const day = '2027-01-20'
      const ids = new Map<string, string>()
      for (const user of [lost, plain, madrid]) ids.set(user, await task(user, day))
      const of = (user: string) => each(day, [ids.get(user) ?? ''])
      await run('2027-01-20T06:59:00Z')
      expect(await mornings(lost)).toEqual([])
      await run('2027-01-20T07:00:00Z') // Киев — 09:00, Мадрид — 08:00
      expect(await mornings(lost)).toEqual(of(lost))
      expect(await mornings(plain)).toEqual(of(plain))
      expect(await mornings(madrid)).toEqual([])
      await run('2027-01-20T08:00:00Z')
      expect(await mornings(madrid)).toEqual(of(madrid))
      // Напоминанию к часу личный пояс не нужен вовсе.
      await task(lost, day, { time: '11:00' })
      expect(await sendTaskReminders(h.appDb, new Date('2027-01-20T09:00:00Z'))).toBe(1)
    })

    it('смена пояса в тот же день: Токио → Нью-Йорк — второго за день нет, следующий день приходит', async () => {
      const user = await member()
      await setZone(user, 'Asia/Tokyo')
      const [first, second] = [await task(user, '2027-06-10'), await task(user, '2027-06-11')]
      // Вчерашняя: в Нью-Йорке её день ещё идёт, но день назад не возвращается.
      await task(user, '2027-06-09')
      await run('2027-06-10T00:00:00Z') // Токио — 09:00 десятого
      expect(await mornings(user)).toEqual(each('2027-06-10', [first]))
      await setZone(user, 'America/New_York')
      await run('2027-06-10T00:01:00Z') // Нью-Йорк — 20:01 девятого
      await run('2027-06-10T13:00:00Z') // Нью-Йорк — 09:00 десятого
      await run('2027-06-10T20:00:00Z')
      expect(await mornings(user)).toEqual(each('2027-06-10', [first]))
      await run('2027-06-11T13:00:00Z')
      expect(await mornings(user)).toEqual([
        ...each('2027-06-10', [first]),
        ...each('2027-06-11', [second]),
      ])
    })

    it('Нью-Йорк → Токио — сразу за новый день, один раз; закончившийся день не догоняется', async () => {
      const [told, late] = [await member(), await member()]
      const ids = new Map<string, string[]>()
      for (const user of [told, late]) {
        await setZone(user, 'America/New_York')
        ids.set(user, [await task(user, '2027-06-14'), await task(user, '2027-06-15')])
      }
      const of = (user: string, index: number) => [ids.get(user)?.[index] ?? '']
      await run('2027-06-14T12:59:00Z') // Нью-Йорк — 08:59 четырнадцатого
      await setZone(late, 'Asia/Tokyo') // там уже 21:59 — его час прошёл, день ещё идёт
      await run('2027-06-14T13:00:00Z')
      expect(await mornings(told)).toEqual(each('2027-06-14', of(told, 0)))
      expect(await mornings(late)).toEqual(each('2027-06-14', of(late, 0)))
      await setZone(told, 'Asia/Tokyo')
      await run('2027-06-15T01:00:00Z') // Токио — 10:00 пятнадцатого, Нью-Йорк — 21:00 ещё 14-го
      await run('2027-06-15T13:00:00Z')
      for (const user of [told, late]) {
        expect(await mornings(user)).toEqual([
          ...each('2027-06-14', of(user, 0)),
          ...each('2027-06-15', of(user, 1)),
        ])
      }

      // До девяти утра в Нью-Йорке уехал туда, где день уже закончился: за него не приходит.
      const passed = await member()
      await setZone(passed, 'America/Los_Angeles')
      await task(passed, '2027-06-17')
      await run('2027-06-17T15:30:00Z') // Лос-Анджелес — 08:30 семнадцатого, Токио — 00:30 18-го
      await setZone(passed, 'Asia/Tokyo')
      await run('2027-06-17T16:00:00Z')
      await run('2027-06-18T00:00:00Z')
      expect(await mornings(passed)).toEqual([])
    })
  })

  it('в колокольчике: день и задача или число; задача ушла другому — её нет', async () => {
    const reader = await h.signIn()
    await h.addMember(projectA, reader.id, 'manager')
    const list = async () => {
      const res = await reader.api('GET', '/v1/notifications', { project: projectA })
      expect(res.status).toBe(200)
      return ((await res.json()) as NotificationsPage).data
    }
    const id = await task(reader.id, '2027-05-10')
    await run('2027-05-10T06:00:00Z')
    expect(await list()).toEqual([
      expect.objectContaining({
        kind: 'task_morning',
        count: 1,
        taskDay: '2027-05-10',
        task: { id, subject: expect.any(String), startDate: '2027-05-10', startTime: null },
        taskStartAt: null,
        actor: null,
        readAt: null,
      }),
    ])
    await h.owner.updateTable('task').set({ owner_id: admin.id }).where('id', '=', id).execute()
    expect((await list())[0]?.task).toBeNull()

    await tasks(reader.id, '2027-05-11', 6)
    await run('2027-05-11T06:00:00Z')
    expect((await list())[0]).toMatchObject({
      kind: 'task_morning',
      count: 6,
      taskDay: '2027-05-11',
      task: null,
    })
  })
})
