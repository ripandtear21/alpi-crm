import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import type { BoardDeal, DealsPage } from './board.ts'

// Метка следующей задачи сделки (тикет crm-tasks/07): состояние в выдаче канбана и списка,
// «сегодня» в часовом поясе проекта, сортировка и курсор «Наступна задача», фильтр по
// состоянию вместе с охватом сделок и скрытие задачи вне охвата задач. Настоящий PostgreSQL,
// API ходит ролью приложения. Имена — вымышленные.

interface Pipeline {
  id: string
  stage: string
}

interface SeedTask {
  /** YYYY-MM-DD в часовом поясе проекта; null — задача без даты. */
  date: string | null
  /** HH:MM; нет — задача на день. */
  time?: string
  owner?: string
  done?: boolean
  deleted?: boolean
}

interface SeedDeal {
  owner?: string | null
  status?: 'open' | 'won'
  tasks?: SeedTask[]
}

describe('метка следующей задачи сделки', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let colleague: SignedInUser
  let project: string
  let typeId: string
  let counter = 0

  // 2026-12-03, четверг, 12:00 по Киеву (UTC+2 зимой).
  const NOON = '2026-12-03T10:00:00Z'

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_next_task')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Метка задачі')).id
    manager = await h.signIn()
    colleague = await h.signIn()
    await h.addMember(project, manager.id, 'manager')
    await h.addMember(project, colleague.id, 'manager')
    const type = await h.owner
      .insertInto('task_type')
      .values({ project_id: project, name: 'Дзвінок мітки', icon: 'call' })
      .returning('id')
      .executeTakeFirstOrThrow()
    typeId = type.id
  })

  afterAll(async () => {
    vi.useRealTimers()
    await h?.stop()
  })

  async function createPipeline(): Promise<Pipeline> {
    counter += 1
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: `nt${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id: pipeline.id, stage: stage.id }
  }

  /** Сделки с задачами прямо в базе; id задач — по порядку `tasks` каждой сделки. */
  async function seed(
    pipeline: Pipeline,
    deals: SeedDeal[],
  ): Promise<{ id: string; tasks: string[] }[]> {
    const out: { id: string; tasks: string[] }[] = []
    for (const deal of deals) {
      counter += 1
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: project, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const status = deal.status ?? 'open'
      const row = await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: `Угода ${counter}`,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stage,
          amount: 0,
          currency: 'EUR',
          owner_id: deal.owner === undefined ? admin.id : deal.owner,
          primary_contact_id: contact.id,
          status,
          won_at: status === 'won' ? new Date() : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const tasks: string[] = []
      for (const task of deal.tasks ?? []) {
        const owner = task.owner ?? admin.id
        const inserted = await h.owner
          .insertInto('task')
          .values({
            project_id: project,
            type_id: typeId,
            subject: `Задача ${counter}`,
            start_date: task.date,
            start_time: task.time ?? null,
            end_date: task.date,
            end_time: null,
            owner_id: owner,
            deal_id: row.id,
            created_by: owner,
            done_at: task.done ? new Date() : null,
            done_by: task.done ? owner : null,
            deleted_at: task.deleted ? new Date() : null,
            deleted_by: task.deleted ? owner : null,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        tasks.push(inserted.id)
      }
      out.push({ id: row.id, tasks })
    }
    return out
  }

  /** Запрос «в момент» `now` (ISO, UTC): подменяются только часы Date. */
  async function at<T>(now: string, run: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(now))
    try {
      return await run()
    } finally {
      vi.useRealTimers()
    }
  }

  async function page(user: SignedInUser, path: string, now = NOON): Promise<DealsPage> {
    return at(now, async () => {
      const res = await user.api('GET', path, { project })
      const body = (await res.json()) as DealsPage
      expect(res.status, JSON.stringify(body)).toBe(200)
      return body
    })
  }

  /** Все сделки воронки (любой статус) по id. */
  async function byId(user: SignedInUser, pipeline: Pipeline, now = NOON) {
    const body = await page(user, `/v1/deals?pipeline=${pipeline.id}&status=any&limit=200`, now)
    return new Map(body.data.map((deal) => [deal.id, deal]))
  }

  /** id сделок воронки, у которых фильтр «Наступна задача» — `value`. */
  async function foundBy(pipeline: Pipeline, value: string, now = NOON): Promise<string[]> {
    const filter = encodeURIComponent(
      JSON.stringify({ and: [{ field: 'nextTask', op: 'eq', value }] }),
    )
    const path = `/v1/deals?pipeline=${pipeline.id}&status=any&filter=${filter}`
    return (await page(admin, path, now)).data.map((d) => d.id).sort()
  }

  const stateOf = (deals: Map<string, BoardDeal>, id: string | undefined) =>
    deals.get(id ?? '')?.nextTask?.state ?? deals.get(id ?? '')?.nextTask

  it('состояния: нет, будущая, сегодня, просрочена; выполненная и удалённая не считаются', async () => {
    const pipeline = await createPipeline()
    const [none, future, today, todayDay, overdue, passed, done, deleted, won, wonEmpty] =
      await seed(pipeline, [
        {},
        { tasks: [{ date: '2026-12-05', time: '09:00' }] },
        { tasks: [{ date: '2026-12-03', time: '15:00' }] },
        { tasks: [{ date: '2026-12-03' }] },
        { tasks: [{ date: '2026-12-02' }] },
        // Время прошло — просрочена, хотя на тот же день есть задача на день.
        { tasks: [{ date: '2026-12-03' }, { date: '2026-12-03', time: '09:30' }] },
        // Выполненная просроченная не в счёт: ближайшая — будущая.
        {
          tasks: [
            { date: '2026-12-01', done: true },
            { date: '2026-12-10', time: '10:00' },
          ],
        },
        // Удалённая (в корзине) просроченная не в счёт: задач нет.
        { tasks: [{ date: '2026-12-01', deleted: true }] },
        { status: 'won', tasks: [{ date: '2026-12-01' }] },
        { status: 'won' },
      ])
    const deals = await byId(admin, pipeline)
    expect(stateOf(deals, none?.id)).toBe('none')
    expect(stateOf(deals, future?.id)).toBe('future')
    expect(stateOf(deals, today?.id)).toBe('today')
    expect(stateOf(deals, todayDay?.id)).toBe('today')
    expect(stateOf(deals, overdue?.id)).toBe('overdue')
    expect(stateOf(deals, passed?.id)).toBe('overdue')
    expect(stateOf(deals, done?.id)).toBe('future')
    expect(stateOf(deals, deleted?.id)).toBe('none')
    expect(deals.get(won?.id ?? '')?.nextTask).toBeNull()
    expect(deals.get(wonEmpty?.id ?? '')?.nextTask).toBeNull()

    // Подробности ближайшей задачи — у того, кто её видит.
    expect(deals.get(today?.id ?? '')?.nextTask).toEqual({
      state: 'today',
      taskId: today?.tasks[0],
      startDate: '2026-12-03',
      startTime: '15:00',
      typeId,
    })
    expect(deals.get(passed?.id ?? '')?.nextTask).toMatchObject({
      taskId: passed?.tasks[1],
      startTime: '09:30',
    })
    expect(deals.get(done?.id ?? '')?.nextTask).toMatchObject({ taskId: done?.tasks[1] })
    expect(deals.get(none?.id ?? '')?.nextTask).toEqual({ state: 'none' })
  })

  it('только задачи без даты — «є задача без дати», а не «немає задач»; есть с датой — ближайшая она', async () => {
    const pipeline = await createPipeline()
    const [none, undated, both, doneOnly, won] = await seed(pipeline, [
      {},
      { tasks: [{ date: null }] },
      { tasks: [{ date: null }, { date: '2026-12-20' }] },
      {
        tasks: [
          { date: null, done: true },
          { date: null, deleted: true },
        ],
      },
      { status: 'won', tasks: [{ date: null }] },
    ])
    const deals = await byId(admin, pipeline)
    expect(deals.get(none?.id ?? '')?.nextTask).toEqual({ state: 'none' })
    expect(deals.get(undated?.id ?? '')?.nextTask).toEqual({
      state: 'undated',
      taskId: undated?.tasks[0],
      startDate: null,
      startTime: null,
      typeId,
    })
    expect(deals.get(both?.id ?? '')?.nextTask).toMatchObject({
      state: 'future',
      taskId: both?.tasks[1],
    })
    expect(deals.get(doneOnly?.id ?? '')?.nextTask).toEqual({ state: 'none' })
    expect(deals.get(won?.id ?? '')?.nextTask).toBeNull()

    const found = (value: string) => foundBy(pipeline, value)
    expect(await found('none')).toEqual([none?.id, doneOnly?.id].sort())
    expect(await found('undated')).toEqual([undated?.id])
    expect(await found('future')).toEqual([both?.id])
    // Задача без даты вне охвата задач: метка есть, подробностей нет.
    const [foreign] = await seed(pipeline, [
      { owner: manager.id, tasks: [{ date: null, owner: colleague.id }] },
    ])
    const seen = await byId(manager, pipeline)
    expect(seen.get(foreign?.id ?? '')?.nextTask).toEqual({ state: 'undated', hidden: true })
  })

  it('выдача канбана (view=kanban) отдаёт ту же метку', async () => {
    const pipeline = await createPipeline()
    const [overdue] = await seed(pipeline, [{ tasks: [{ date: '2026-11-30', time: '08:00' }] }])
    const body = await page(
      admin,
      `/v1/deals?pipeline=${pipeline.id}&stage=${pipeline.stage}&view=kanban`,
    )
    expect(body.data.find((d) => d.id === overdue?.id)?.nextTask).toMatchObject({
      state: 'overdue',
      taskId: overdue?.tasks[0],
    })
  })

  it('«сегодня» — в часовом поясе проекта: граница полуночи по Киеву', async () => {
    const pipeline = await createPipeline()
    const [dayTask, earlyNext] = await seed(pipeline, [
      { tasks: [{ date: '2026-03-10' }] },
      { tasks: [{ date: '2026-03-11', time: '00:30' }] },
    ])
    // 21:59 UTC — 23:59 по Киеву 10 марта (UTC+2 до последнего воскресенья марта).
    const before = await byId(admin, pipeline, '2026-03-10T21:59:00Z')
    expect(stateOf(before, dayTask?.id)).toBe('today')
    expect(stateOf(before, earlyNext?.id)).toBe('future')
    // 22:01 UTC — по UTC ещё 10 марта, по Киеву уже 00:01 11 марта.
    const after = await byId(admin, pipeline, '2026-03-10T22:01:00Z')
    expect(stateOf(after, dayTask?.id)).toBe('overdue')
    expect(stateOf(after, earlyNext?.id)).toBe('today')
    // Фильтр берёт пояс параметром, а не из проекта: он сходится с меткой по обе стороны полуночи.
    expect(await foundBy(pipeline, 'overdue', '2026-03-10T21:59:00Z')).toEqual([])
    expect(await foundBy(pipeline, 'overdue', '2026-03-10T22:01:00Z')).toEqual([dayTask?.id])
    expect(await foundBy(pipeline, 'today', '2026-03-10T22:01:00Z')).toEqual([earlyNext?.id])
  })

  describe('сортировка «Наступна задача» и курсор', () => {
    let pipeline: Pipeline
    let ids: Record<string, string>

    beforeAll(async () => {
      pipeline = await createPipeline()
      const deals = await seed(pipeline, [
        { tasks: [{ date: '2026-12-04', time: '10:00' }] },
        { tasks: [{ date: '2026-12-01' }] },
        // Две сделки с одинаковым началом: порядок между ними — по id, без повторов.
        { tasks: [{ date: '2026-12-03', time: '15:00' }] },
        { tasks: [{ date: '2026-12-03', time: '15:00' }] },
        {},
        {},
        // Выигранная с задачей: метки нет — в конце, как без задач.
        { status: 'won', tasks: [{ date: '2026-11-01' }] },
        { tasks: [{ date: '2026-12-20' }, { date: '2026-12-02', time: '08:00', done: true }] },
        // Только задача без даты: ближайшей даты нет — тоже в конце.
        { tasks: [{ date: null }] },
      ])
      const names = ['d04', 'd01', 'd03a', 'd03b', 'none1', 'none2', 'won', 'd20', 'undated']
      ids = Object.fromEntries(names.map((name, index) => [name, deals[index]?.id ?? '']))
    })

    /** Все сделки воронки в порядке `sort`, страницами по 2 — через курсор. */
    async function walk(sort: string): Promise<string[]> {
      const seen: string[] = []
      let cursor: string | null = null
      for (let i = 0; i < 20; i += 1) {
        const query = new URLSearchParams({
          pipeline: pipeline.id,
          status: 'any',
          sort,
          limit: '2',
        })
        if (cursor) query.set('cursor', cursor)
        const body: DealsPage = await page(admin, `/v1/deals?${query}`)
        seen.push(...body.data.map((d) => d.id))
        cursor = body.next_cursor
        if (!cursor) break
      }
      return seen
    }

    const tail = () => new Set([ids.none1, ids.none2, ids.won, ids.undated])
    const sameStart = () => [ids.d03a, ids.d03b].sort() as string[]

    it('по возрастанию: ближайшие сверху, без задач — в конце; страницы без потерь и повторов', async () => {
      const seen = await walk('nextTask:asc')
      expect(seen).toHaveLength(9)
      expect(new Set(seen).size).toBe(9)
      expect(seen.slice(0, 4)).toEqual([ids.d01, ...sameStart(), ids.d04])
      expect(seen[4]).toBe(ids.d20)
      expect(new Set(seen.slice(5))).toEqual(tail())
    })

    it('по убыванию: дальние сверху, без задач — всё равно в конце', async () => {
      const seen = await walk('nextTask:desc')
      expect(seen).toHaveLength(9)
      expect(new Set(seen).size).toBe(9)
      expect(seen.slice(0, 5)).toEqual([ids.d20, ids.d04, ...sameStart().reverse(), ids.d01])
      expect(new Set(seen.slice(5))).toEqual(tail())
    })

    it('курсор другой сортировки и негодное значение — 400', async () => {
      const bad = Buffer.from(
        JSON.stringify({ s: 'nextTask:asc', v: 'завтра', id: ids.d01 }),
      ).toString('base64url')
      const res = await at(NOON, () =>
        admin.api('GET', `/v1/deals?pipeline=${pipeline.id}&sort=nextTask:asc&cursor=${bad}`, {
          project,
        }),
      )
      expect(res.status).toBe(400)

      // Курсор страницы по возрастанию не годится для убывания.
      const first = await page(
        admin,
        `/v1/deals?pipeline=${pipeline.id}&status=any&sort=nextTask:asc&limit=2`,
      )
      expect(first.next_cursor).not.toBeNull()
      const other = await at(NOON, () =>
        admin.api(
          'GET',
          `/v1/deals?pipeline=${pipeline.id}&status=any&sort=nextTask:desc&cursor=${first.next_cursor}`,
          { project },
        ),
      )
      expect(other.status).toBe(400)
    })
  })

  it('фильтр «прострочено» — только просроченные и только в охвате сделок роли', async () => {
    const pipeline = await createPipeline()
    const [mine, mineToday, colleagues, queue, mineWon] = await seed(pipeline, [
      { owner: manager.id, tasks: [{ date: '2026-12-01', owner: manager.id }] },
      { owner: manager.id, tasks: [{ date: '2026-12-03', owner: manager.id }] },
      { owner: colleague.id, tasks: [{ date: '2026-12-01', owner: colleague.id }] },
      { owner: null, tasks: [{ date: '2026-12-02', time: '10:00', owner: manager.id }] },
      { owner: manager.id, status: 'won', tasks: [{ date: '2026-12-01', owner: manager.id }] },
    ])
    const filter = encodeURIComponent(
      JSON.stringify({ and: [{ field: 'nextTask', op: 'eq', value: 'overdue' }] }),
    )
    const body = await page(
      manager,
      `/v1/deals?pipeline=${pipeline.id}&status=any&filter=${filter}`,
    )
    const got = new Set(body.data.map((d) => d.id))
    // Своя и общей очереди — да; сегодняшняя, чужая (вне охвата «свои») и выигранная — нет.
    expect(got).toEqual(new Set([mine?.id, queue?.id]))
    expect(got.has(mineToday?.id ?? '')).toBe(false)
    expect(got.has(colleagues?.id ?? '')).toBe(false)
    expect(got.has(mineWon?.id ?? '')).toBe(false)

    // Список значений и «не»: без задач и сегодня — у своей сделки с сегодняшней задачей.
    const inFilter = encodeURIComponent(
      JSON.stringify({ and: [{ field: 'nextTask', op: 'in', value: ['today', 'none'] }] }),
    )
    const today = await page(
      manager,
      `/v1/deals?pipeline=${pipeline.id}&status=any&filter=${inFilter}`,
    )
    expect(today.data.map((d) => d.id)).toEqual([mineToday?.id])
  })

  it('неизвестное состояние в фильтре — 400', async () => {
    const filter = encodeURIComponent(
      JSON.stringify({ and: [{ field: 'nextTask', op: 'eq', value: 'tomorrow' }] }),
    )
    const res = await manager.api('GET', `/v1/deals?filter=${filter}`, { project })
    expect(res.status).toBe(400)
  })

  it('ближайшая задача вне охвата задач — hidden: true, без taskId и подробностей', async () => {
    const pipeline = await createPipeline()
    // Сделка менеджера; ближайшая задача — коллеги (у менеджера охват задач «свои»), следующая —
    // его собственная: состояние — по всем задачам, подробности — только своей.
    const [foreign, own] = await seed(pipeline, [
      {
        owner: manager.id,
        tasks: [
          { date: '2026-12-01', owner: colleague.id },
          { date: '2026-12-08', owner: manager.id },
        ],
      },
      { owner: manager.id, tasks: [{ date: '2026-12-08', time: '11:00', owner: manager.id }] },
    ])
    const deals = await byId(manager, pipeline)
    expect(deals.get(foreign?.id ?? '')?.nextTask).toEqual({ state: 'overdue', hidden: true })
    expect(deals.get(own?.id ?? '')?.nextTask).toEqual({
      state: 'future',
      taskId: own?.tasks[0],
      startDate: '2026-12-08',
      startTime: '11:00',
      typeId,
    })
    // Администратор (охват «все») видит ту же задачу коллеги.
    const asAdmin = await byId(admin, pipeline)
    expect(asAdmin.get(foreign?.id ?? '')?.nextTask).toMatchObject({
      state: 'overdue',
      taskId: foreign?.tasks[0],
    })
    // Ответ менеджеру не содержит id чужой задачи нигде.
    const raw = JSON.stringify(await page(manager, `/v1/deals?pipeline=${pipeline.id}`))
    expect(raw).not.toContain(foreign?.tasks[0])
  })
})
