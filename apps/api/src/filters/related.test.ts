import { withProject } from '@alpi/db'
import {
  type FilterGroup,
  type ListCount,
  parseFilter,
  ROLE_TEMPLATES,
  type RoleTemplateKey,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DealsPage } from '../deals/board.ts'
import type { TaskScopeRole } from '../tasks/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { compileFilter } from './compile.ts'

// Условия фильтра сделок по задачам и товарам (тикет crm-filters/03): сводные поля задач
// (`nextTaskDate`, `lastTaskDate`, счётчики), поля задачи `task.*`, товар `product` и поля строки
// товара `product.*`. Настоящий PostgreSQL; построитель — ролью приложения в контексте проекта
// (row-level security), API — сессией. Имена — вымышленные.

/** Часовой пояс проектов по умолчанию (migrations/0001_project_isolation.ts). */
const KYIV = 'Europe/Kyiv'

interface Pipeline {
  id: string
  stage: string
}

interface SeedTask {
  /** Начало: YYYY-MM-DD в поясе проекта. */
  date: string | null
  /** HH:MM; нет — задача на день. */
  time?: string
  type?: string
  subject?: string
  owner?: string
  /** Момент выполнения (ISO); нет — не выполнена. */
  doneAt?: string
  result?: string
  priority?: string
  deleted?: boolean
  /** Создана ключом API с этим id (автора-пользователя нет). */
  apiKey?: string
}

interface SeedLine {
  product: string
  quantity?: number
  price?: number
}

interface SeedDeal {
  owner?: string | null
  tasks?: SeedTask[]
  products?: SeedLine[]
}

interface Seeded {
  id: string
  tasks: string[]
}

describe('условия по задачам и товарам сделки (crm-filters/03)', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let colleague: SignedInUser
  let projectA: string
  let projectB: string
  /** Типы задач проекта A: «Передзвонити» и «Встреча ✅». */
  let callBack: string
  let meeting: string
  /** Товары проекта A. */
  let start: string
  let pro: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_filter_related')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Задачі А')).id
    projectB = (await h.createProject(admin, 'Задачі Б')).id
    manager = await h.signIn()
    colleague = await h.signIn()
    // У менеджера охват задач «свои» (шаблон роли manager).
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, colleague.id, 'manager')
    // Стартовые типы задач проекта (migrations/0037_task_type_starter.ts).
    callBack = await typeOf(projectA, 'Передзвонити')
    meeting = await typeOf(projectA, 'Встреча ✅')
    const products = await h.owner
      .insertInto('product')
      .values([
        { project_id: projectA, name: 'START' },
        { project_id: projectA, name: 'PRO' },
      ])
      .returning('id')
      .execute()
    start = products[0]?.id ?? ''
    pro = products[1]?.id ?? ''
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** id стартового типа задач `name` проекта `projectId`. */
  async function typeOf(projectId: string, name: string): Promise<string> {
    const row = await h.owner
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', projectId)
      .where('name', '=', name)
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function createPipeline(projectId = projectA): Promise<Pipeline> {
    counter += 1
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `rt${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id: pipeline.id, stage: stage.id }
  }

  /** Сделки с задачами и строками товаров прямо в базе; id задач — по порядку `tasks`. */
  async function seed(
    pipeline: Pipeline,
    deals: SeedDeal[],
    projectId = projectA,
    typeId = callBack,
  ): Promise<Seeded[]> {
    const out: Seeded[] = []
    for (const deal of deals) {
      counter += 1
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const row = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: `Угода ${counter}`,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stage,
          amount: 0,
          currency: 'EUR',
          owner_id: deal.owner === undefined ? admin.id : deal.owner,
          primary_contact_id: contact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const tasks: string[] = []
      for (const task of deal.tasks ?? []) {
        const owner = task.owner ?? admin.id
        const inserted = await h.owner
          .insertInto('task')
          .values({
            project_id: projectId,
            type_id: task.type ?? typeId,
            subject: task.subject ?? `Задача ${counter}`,
            start_date: task.date,
            start_time: task.time ?? null,
            end_date: task.date,
            end_time: null,
            priority: task.priority ?? null,
            owner_id: owner,
            deal_id: row.id,
            created_by: task.apiKey ? null : owner,
            api_key_id: task.apiKey ?? null,
            done_at: task.doneAt ?? null,
            done_by: task.doneAt ? owner : null,
            result: task.result ?? null,
            deleted_at: task.deleted ? new Date() : null,
            deleted_by: task.deleted ? owner : null,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        tasks.push(inserted.id)
      }
      for (const line of deal.products ?? []) {
        await h.owner
          .insertInto('deal_product')
          .values({
            project_id: projectId,
            deal_id: row.id,
            product_id: line.product,
            quantity: line.quantity ?? 1,
            unit_price: line.price ?? 100,
          })
          .execute()
      }
      out.push({ id: row.id, tasks })
    }
    return out
  }

  /**
   * id сделок воронки `pipeline` по условию `condition`: parseFilter и построитель ролью
   * приложения в контексте проекта, на момент `now` в поясе проекта.
   */
  /** Охват задач пользователя `userId` с ролью по шаблону `key` (без команды). */
  function taskScope(key: RoleTemplateKey, userId: string): TaskScopeRole {
    const template = ROLE_TEMPLATES.find((t) => t.key === key)
    if (!template) throw new Error(`нет шаблона роли ${key}`)
    return {
      permissions: template.permissions,
      viewer: { userId, teamUserIds: [], pipelines: 'all' },
    }
  }

  async function matching(
    pipeline: Pipeline,
    condition: object,
    now: string,
    projectId = projectA,
    /** Кто смотрит и его охват задач; null — охват не передан. Нет — администратор. */
    who?: { actorId: string; tasks: TaskScopeRole | null },
  ): Promise<string[]> {
    const actorId = who?.actorId ?? admin.id
    const tasks = who ? who.tasks : taskScope('admin', admin.id)
    const parsed = parseFilter('deals', {
      and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }, condition],
    })
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
    if (!parsed.ok) return []
    const rows = await withProject(h.appDb, projectId, (trx) =>
      trx
        .selectFrom('deal')
        .select('deal.id')
        .where(
          compileFilter('deals', parsed.filter, {
            actorId,
            zones: zonesOf(KYIV, null),
            now: new Date(now),
            ...(tasks ? { tasks } : {}),
          }),
        )
        .execute(),
    )
    return rows.map((row) => row.id).sort()
  }

  const ids = (...deals: (Seeded | undefined)[]) => deals.map((d) => d?.id ?? '').sort()

  const q = (filter: FilterGroup) => encodeURIComponent(JSON.stringify(filter))

  /** Выдача `/v1/deals` пользователя `user` по фильтру `filter` (любой статус): тело и текст. */
  async function list(user: SignedInUser, filter: FilterGroup, project = projectA) {
    const res = await user.api('GET', `/v1/deals?status=any&limit=200&filter=${q(filter)}`, {
      project,
    })
    const text = await res.text()
    expect(res.status, text).toBe(200)
    return { body: JSON.parse(text) as DealsPage, text }
  }

  const listed = async (user: SignedInUser, filter: FilterGroup, project = projectA) =>
    (await list(user, filter, project)).body.data.map((deal) => deal.id).sort()

  describe('сводные поля задач', () => {
    /** 3 декабря 2026, четверг, 12:00 по Киеву (UTC+2). */
    const NOON = '2026-12-03T10:00:00Z'

    it('«без задач», даты и счётчики: выполненные и удалённые задачи — по своим правилам', async () => {
      const pipeline = await createPipeline()
      const [none, future, overdue, onlyDone, onlyDeleted, mixed, many] = await seed(pipeline, [
        {},
        { tasks: [{ date: '2026-12-10' }] },
        { tasks: [{ date: '2026-11-20', time: '09:00' }] },
        { tasks: [{ date: '2026-11-25', doneAt: '2026-11-26T10:00:00Z' }] },
        {
          tasks: [
            { date: '2026-12-08', deleted: true },
            { date: '2026-11-25', doneAt: '2026-11-27T10:00:00Z', deleted: true },
          ],
        },
        {
          tasks: [
            { date: '2026-11-20', doneAt: '2026-11-28T10:00:00Z' },
            { date: '2026-12-12', time: '15:00' },
            { date: '2026-12-01', deleted: true },
          ],
        },
        // Две невыполненные и две выполненные на разные дни (не по порядку) и удалённая
        // выполненная позже всех: следующая — самая ранняя, последняя — самая поздняя.
        {
          tasks: [
            { date: '2026-12-15' },
            { date: '2026-11-10', doneAt: '2026-12-01T10:00:00Z' },
            { date: '2026-12-09', time: '10:00' },
            { date: '2026-11-10', doneAt: '2026-11-24T10:00:00Z' },
            { date: '2026-11-10', doneAt: '2026-12-02T10:00:00Z', deleted: true },
          ],
        },
      ])
      const run = (condition: object) => matching(pipeline, condition, NOON)

      // «Наступна задача — порожньо»: нет невыполненных не удалённых задач с датой.
      expect(await run({ field: 'nextTaskDate', op: 'empty' })).toEqual(
        ids(none, onlyDone, onlyDeleted),
      )
      expect(await run({ field: 'nextTaskDate', op: 'not_empty' })).toEqual(
        ids(future, overdue, mixed, many),
      )
      expect(await run({ field: 'nextTaskDate', op: 'lt', value: { relative: 'now' } })).toEqual(
        ids(overdue),
      )
      expect(
        await run({ field: 'nextTaskDate', op: 'eq', value: '2026-12-10T00:00:00+02:00' }),
      ).toEqual(ids(future))
      // Следующая у mixed — 12 декабря, а не удалённая на 1 декабря и не выполненная.
      expect(
        await run({ field: 'nextTaskDate', op: 'eq', value: { relative: 'this_week' } }),
      ).toEqual([])
      expect(
        await run({ field: 'nextTaskDate', op: 'eq', value: '2026-12-12T00:00:00+02:00' }),
      ).toEqual(ids(mixed))
      // Следующая — самая ранняя из невыполненных (min), а не поздняя.
      expect(
        await run({ field: 'nextTaskDate', op: 'eq', value: '2026-12-09T00:00:00+02:00' }),
      ).toEqual(ids(many))
      expect(
        await run({ field: 'nextTaskDate', op: 'eq', value: '2026-12-15T00:00:00+02:00' }),
      ).toEqual([])

      // «Остання задача» — момент выполнения последней выполненной не удалённой.
      expect(await run({ field: 'lastTaskDate', op: 'empty' })).toEqual(
        ids(none, future, overdue, onlyDeleted),
      )
      expect(
        await run({ field: 'lastTaskDate', op: 'eq', value: '2026-11-28T00:00:00+02:00' }),
      ).toEqual(ids(mixed))
      expect(
        await run({ field: 'lastTaskDate', op: 'eq', value: { relative: 'last_week' } }),
      ).toEqual(ids(onlyDone, mixed))
      // Последняя — самая поздняя выполненная (max), удалённая не считается.
      expect(
        await run({ field: 'lastTaskDate', op: 'eq', value: '2026-12-01T00:00:00+02:00' }),
      ).toEqual(ids(many))
      expect(
        await run({ field: 'lastTaskDate', op: 'eq', value: '2026-11-24T00:00:00+02:00' }),
      ).toEqual([])
      expect(
        await run({ field: 'lastTaskDate', op: 'eq', value: '2026-12-02T00:00:00+02:00' }),
      ).toEqual([])

      // Счётчики — по не удалённым задачам.
      expect(await run({ field: 'taskCount', op: 'eq', value: 0 })).toEqual(ids(none, onlyDeleted))
      expect(await run({ field: 'taskCount', op: 'gt', value: 1 })).toEqual(ids(mixed, many))
      expect(await run({ field: 'taskCount', op: 'eq', value: 4 })).toEqual(ids(many))
      expect(await run({ field: 'doneTaskCount', op: 'gte', value: 1 })).toEqual(
        ids(onlyDone, mixed, many),
      )
      expect(await run({ field: 'doneTaskCount', op: 'eq', value: 2 })).toEqual(ids(many))
      expect(await run({ field: 'doneTaskCount', op: 'eq', value: 0 })).toEqual(
        ids(none, future, overdue, onlyDeleted),
      )
      expect(await run({ field: 'openTaskCount', op: 'eq', value: 0 })).toEqual(
        ids(none, onlyDone, onlyDeleted),
      )
      expect(await run({ field: 'openTaskCount', op: 'eq', value: 1 })).toEqual(
        ids(future, overdue, mixed),
      )
      expect(await run({ field: 'openTaskCount', op: 'eq', value: 2 })).toEqual(ids(many))
    })

    it('задача без даты: «Наступна задача — порожньо», но не «немає задач»; ближайшая — с датой (crm-tasks/16)', async () => {
      const pipeline = await createPipeline()
      const [none, undated, both] = await seed(pipeline, [
        {},
        { tasks: [{ date: null }] },
        { tasks: [{ date: null }, { date: '2026-12-10' }] },
      ])
      const run = (condition: object) => matching(pipeline, condition, NOON)
      expect(await run({ field: 'nextTaskDate', op: 'empty' })).toEqual(ids(none, undated))
      expect(await run({ field: 'nextTaskDate', op: 'not_empty' })).toEqual(ids(both))
      const day = '2026-12-15T00:00:00+02:00'
      expect(await run({ field: 'nextTaskDate', op: 'lt', value: day })).toEqual(ids(both))
      expect(await run({ field: 'nextTaskDate', op: 'gt', value: day })).toEqual([])
      expect(await run({ field: 'nextTask', op: 'eq', value: 'none' })).toEqual(ids(none))
      expect(await run({ field: 'nextTask', op: 'eq', value: 'undated' })).toEqual(ids(undated))
      expect(await run({ field: 'openTaskCount', op: 'eq', value: 0 })).toEqual(ids(none))
      // Поля самой задачи сделки: «у сделки есть задача без даты».
      expect(await run({ field: 'task.startDate', op: 'empty' })).toEqual(ids(undated, both))
    })

    it('«дата наступної задачі — сьогодні» у полуночи по Киеву: день — по поясу проекта, а не по UTC', async () => {
      // 4 декабря 2026, 00:30 по Киеву; по UTC ещё 3 декабря.
      const NOW = '2026-12-03T22:30:00.000Z'
      const pipeline = await createPipeline()
      const [yesterdayDay, todayTimed, todayDay, tomorrowEarly] = await seed(pipeline, [
        { tasks: [{ date: '2026-12-03' }] },
        { tasks: [{ date: '2026-12-04', time: '09:00' }] },
        { tasks: [{ date: '2026-12-04' }] },
        { tasks: [{ date: '2026-12-05', time: '00:15' }] },
      ])
      const run = (condition: object) => matching(pipeline, condition, NOW)
      expect(await run({ field: 'nextTaskDate', op: 'eq', value: { relative: 'today' } })).toEqual(
        ids(todayTimed, todayDay),
      )
      expect(
        await run({ field: 'nextTaskDate', op: 'eq', value: { relative: 'yesterday' } }),
      ).toEqual(ids(yesterdayDay))
      expect(
        await run({ field: 'nextTaskDate', op: 'eq', value: { relative: 'tomorrow' } }),
      ).toEqual(ids(tomorrowEarly))
      // Задача на день сегодня ещё не просрочена (как метка «сьогодні»), вчерашняя — просрочена.
      expect(await run({ field: 'nextTaskDate', op: 'lt', value: { relative: 'now' } })).toEqual(
        ids(yesterdayDay),
      )
    })
  })

  describe('поля задачи сделки', () => {
    /** 3 декабря 2026, четверг, 12:00 по Киеву; «минулий тиждень» — 23–29 ноября. */
    const NOON = '2026-12-03T10:00:00Z'

    it('«Задача: тип = Передзвонити», «виконана = так», «дата виконання — минулий тиждень»', async () => {
      const pipeline = await createPipeline()
      const [openCall, doneMeeting, deletedCall, noTasks, mixed] = await seed(pipeline, [
        { tasks: [{ date: '2026-12-10', type: callBack }] },
        // 23 ноября 00:30 по Киеву (по UTC — 22-е, позапрошлая неделя).
        { tasks: [{ date: '2026-11-20', type: meeting, doneAt: '2026-11-22T22:30:00Z' }] },
        { tasks: [{ date: '2026-12-10', type: callBack, deleted: true }] },
        {},
        {
          tasks: [
            // 30 ноября 00:30 по Киеву (по UTC — 29-е, ещё прошлая неделя): эта неделя.
            { date: '2026-11-20', type: callBack, doneAt: '2026-11-29T22:30:00Z' },
            { date: '2026-12-11', type: meeting },
          ],
        },
      ])
      const run = (condition: object) => matching(pipeline, condition, NOON)
      expect(await run({ field: 'task.type', op: 'eq', value: callBack })).toEqual(
        ids(openCall, mixed),
      )
      expect(await run({ field: 'task.done', op: 'eq', value: true })).toEqual(
        ids(doneMeeting, mixed),
      )
      expect(
        await run({ field: 'task.doneAt', op: 'eq', value: { relative: 'last_week' } }),
      ).toEqual(ids(doneMeeting))
      // «Хоча б одна задача»: «не Передзвонити» — сделки, где есть задача другого типа.
      expect(await run({ field: 'task.type', op: 'neq', value: callBack })).toEqual(
        ids(doneMeeting, mixed),
      )
      expect(await run({ field: 'task.done', op: 'eq', value: false })).toEqual(
        ids(openCall, mixed),
      )
      // Каждое условие — своя задача: у mixed «Передзвонити» выполнена, невыполненная — «Встреча ✅».
      const both = await matching(
        pipeline,
        {
          and: [
            { field: 'task.type', op: 'eq', value: callBack },
            { field: 'task.done', op: 'eq', value: false },
          ],
        },
        NOON,
      )
      expect(both).toEqual(ids(openCall, mixed))
      expect(both).not.toContain(deletedCall?.id)
      expect(both).not.toContain(noTasks?.id)
    })

    it('остальные поля: тема, ответственный, начало, конец, важность, результат, автор, создана', async () => {
      const pipeline = await createPipeline()
      // Коллега — в команде; задачу сделки c создал ключ API.
      // Руководитель команды состоит в ней: команда и участник — одной транзакцией.
      const teamId = await h.owner.transaction().execute(async (trx) => {
        const team = await trx
          .insertInto('team')
          .values({ project_id: projectA, name: 'Команда задач', lead_user_id: colleague.id })
          .returning('id')
          .executeTakeFirstOrThrow()
        await trx
          .insertInto('team_member')
          .values({ project_id: projectA, team_id: team.id, user_id: colleague.id })
          .execute()
        return team.id
      })
      const key = await h.owner
        .insertInto('api_key')
        .values({
          project_id: projectA,
          name: 'Автоматизація',
          secret_hash: '3'.repeat(64),
          secret_prefix: 'filter03',
          created_by: admin.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const [a, b, c] = await seed(pipeline, [
        {
          tasks: [
            {
              date: '2026-12-04',
              time: '09:00',
              subject: 'Відправити КП',
              owner: colleague.id,
              priority: 'high',
            },
          ],
        },
        {
          tasks: [
            {
              date: '2026-11-30',
              subject: 'Дзвінок клієнту',
              doneAt: '2026-12-01T09:00:00Z',
              result: 'connected',
            },
          ],
        },
        { tasks: [{ date: '2026-12-20', apiKey: key.id }] },
        {},
      ])
      const run = (condition: object) => matching(pipeline, condition, NOON)
      expect(await run({ field: 'task.subject', op: 'contains', value: 'кп' })).toEqual(ids(a))
      expect(await run({ field: 'task.owner', op: 'eq', value: colleague.id })).toEqual(ids(a))
      // «Я» — тот, кто смотрит (admin в matching).
      expect(await run({ field: 'task.owner', op: 'eq', value: 'me' })).toEqual(ids(b, c))
      // «Належить команді» — задача участника команды.
      expect(await run({ field: 'task.owner', op: 'in_team', value: teamId })).toEqual(ids(a))
      expect(
        await run({ field: 'task.startDate', op: 'eq', value: { relative: 'tomorrow' } }),
      ).toEqual(ids(a))
      expect(
        await run({ field: 'task.endDate', op: 'lt', value: '2026-12-01T00:00:00+02:00' }),
      ).toEqual(ids(b))
      expect(await run({ field: 'task.priority', op: 'eq', value: 'high' })).toEqual(ids(a))
      expect(await run({ field: 'task.priority', op: 'empty' })).toEqual(ids(b, c))
      expect(await run({ field: 'task.result', op: 'in', value: ['connected'] })).toEqual(ids(b))
      expect(await run({ field: 'task.createdBy', op: 'eq', value: colleague.id })).toEqual(ids(a))
      // Автор пуст — задачу создал ключ API.
      expect(await run({ field: 'task.createdBy', op: 'empty' })).toEqual(ids(c))
      // «Виконана — не є так»: есть невыполненная задача.
      expect(await run({ field: 'task.done', op: 'neq', value: true })).toEqual(ids(a, c))
      // Задачи созданы сейчас — не раньше 3 декабря 2026 (NOON).
      expect(
        await run({ field: 'task.createdAt', op: 'gte', value: { relative: 'today' } }),
      ).toEqual(ids(a, b, c))
      expect(
        await run({ field: 'task.createdAt', op: 'lt', value: '2026-01-01T00:00:00+02:00' }),
      ).toEqual([])
    })

    it('задача вне охвата задач смотрящего учитывается в условии, но ни тема, ни id задачи в ответ не попадают', async () => {
      const pipeline = await createPipeline()
      const subject = 'Таємна тема 7Q'
      // Сделка менеджера; задача на ней — коллеги (у менеджера охват задач «свои»).
      const [withForeign, without] = await seed(pipeline, [
        {
          owner: manager.id,
          tasks: [{ date: '2026-12-10', owner: colleague.id, subject, priority: 'high' }],
        },
        { owner: manager.id },
      ])
      // Ответственный, важность и счётчик — по всем задачам сделки: сделка находится, а ответ
      // не содержит ни темы, ни id задачи.
      const filter: FilterGroup = {
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline.id },
          { field: 'task.priority', op: 'eq', value: 'high' },
        ],
      }
      const { body, text } = await list(manager, filter)
      expect(body.data.map((deal) => deal.id)).toEqual([withForeign?.id])
      expect(body.data.map((deal) => deal.id)).not.toContain(without?.id)
      expect(text).not.toContain(subject)
      expect(text).not.toContain(withForeign?.tasks[0])
      const count = await manager.api('GET', `/v1/deals/count?status=any&filter=${q(filter)}`, {
        project: projectA,
      })
      expect(((await count.json()) as ListCount).count).toBe(1)
      expect(
        await listed(manager, {
          and: [
            { field: 'pipeline', op: 'eq', value: pipeline.id },
            { field: 'task.owner', op: 'eq', value: colleague.id },
          ],
        }),
      ).toEqual([withForeign?.id])
      expect(
        await listed(manager, {
          and: [
            { field: 'pipeline', op: 'eq', value: pipeline.id },
            { field: 'openTaskCount', op: 'eq', value: 1 },
          ],
        }),
      ).toEqual([withForeign?.id])
    })
  })

  describe('тема и результат задачи — только по задачам в охвате задач смотрящего', () => {
    /** 3 декабря 2026, четверг, 12:00 по Киеву. */
    const NOON = '2026-12-03T10:00:00Z'

    it('менеджер «свои» не находит сделку по теме и результату задачи коллеги, по своей — находит; без охвата — ничего', async () => {
      const pipeline = await createPipeline()
      const [foreign, own] = await seed(pipeline, [
        {
          owner: manager.id,
          tasks: [
            {
              date: '2026-11-20',
              owner: colleague.id,
              subject: 'Чужа тема 9Z',
              doneAt: '2026-11-21T10:00:00Z',
              result: 'connected',
            },
          ],
        },
        {
          owner: manager.id,
          tasks: [
            {
              date: '2026-11-20',
              owner: manager.id,
              subject: 'Своя тема 9Z',
              doneAt: '2026-11-21T10:00:00Z',
              result: 'no_answer',
            },
          ],
        },
      ])
      type Who = { actorId: string; tasks: TaskScopeRole | null }
      const asManager: Who = { actorId: manager.id, tasks: taskScope('manager', manager.id) }
      const run = (condition: object, who: Who = asManager) =>
        matching(pipeline, condition, NOON, projectA, who)

      // Менеджер: только своя задача; «починається з» по чужой теме — пусто.
      expect(await run({ field: 'task.subject', op: 'contains', value: '9z' })).toEqual(ids(own))
      expect(await run({ field: 'task.subject', op: 'starts_with', value: 'чужа' })).toEqual([])
      expect(await run({ field: 'task.subject', op: 'neq', value: 'Своя тема 9Z' })).toEqual([])
      expect(await run({ field: 'task.result', op: 'eq', value: 'connected' })).toEqual([])
      expect(await run({ field: 'task.result', op: 'eq', value: 'no_answer' })).toEqual(ids(own))
      expect(await run({ field: 'task.result', op: 'empty' })).toEqual([])
      // Прочие поля задачи — по всем задачам сделки, и чужим тоже.
      expect(await run({ field: 'task.owner', op: 'eq', value: colleague.id })).toEqual(
        ids(foreign),
      )
      // Администратор (охват «все») видит обе.
      expect(
        await run(
          { field: 'task.subject', op: 'contains', value: '9z' },
          { actorId: admin.id, tasks: taskScope('admin', admin.id) },
        ),
      ).toEqual(ids(foreign, own))
      expect(
        await run(
          { field: 'task.result', op: 'eq', value: 'connected' },
          { actorId: admin.id, tasks: taskScope('admin', admin.id) },
        ),
      ).toEqual(ids(foreign))
      // Охват задач не передан — тема и результат не находят ни одной задачи.
      const blind = { actorId: admin.id, tasks: null }
      expect(await run({ field: 'task.subject', op: 'contains', value: '9z' }, blind)).toEqual([])
      expect(await run({ field: 'task.result', op: 'eq', value: 'connected' }, blind)).toEqual([])
      expect(await run({ field: 'task.owner', op: 'eq', value: colleague.id }, blind)).toEqual(
        ids(foreign),
      )

      // Через API: перебор «тема починається з …» по счётчику не выдаёт тему чужой задачи.
      const filter: FilterGroup = {
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline.id },
          { field: 'task.subject', op: 'starts_with', value: 'Ч' },
        ],
      }
      expect(await listed(manager, filter)).toEqual([])
      const count = await manager.api('GET', `/v1/deals/count?status=any&filter=${q(filter)}`, {
        project: projectA,
      })
      expect(((await count.json()) as ListCount).count).toBe(0)

      // /v1/deals передаёт построителю охват задач смотрящего (deals/board.ts, dealsWhere):
      // менеджер находит сделку по своей задаче и не находит по задаче коллеги, администратор —
      // по любой.
      const by = (field: string, op: string, value: string): FilterGroup =>
        ({
          and: [
            { field: 'pipeline', op: 'eq', value: pipeline.id },
            { field, op, value },
          ],
        }) as FilterGroup
      expect(await listed(manager, by('task.subject', 'contains', '9z'))).toEqual(ids(own))
      expect(await listed(manager, by('task.subject', 'starts_with', 'своя'))).toEqual(ids(own))
      expect(await listed(manager, by('task.result', 'eq', 'no_answer'))).toEqual(ids(own))
      expect(await listed(manager, by('task.result', 'eq', 'connected'))).toEqual([])
      expect(await listed(admin, by('task.subject', 'contains', '9z'))).toEqual(ids(foreign, own))
      expect(await listed(admin, by('task.result', 'eq', 'connected'))).toEqual(ids(foreign))
      const ownCount = await manager.api(
        'GET',
        `/v1/deals/count?status=any&filter=${q(by('task.subject', 'contains', '9z'))}`,
        { project: projectA },
      )
      expect(((await ownCount.json()) as ListCount).count).toBe(1)
    })
  })

  describe('товары сделки', () => {
    it('«Пакет — START», «не START», «без товарів», «Товар: кількість > 1»', async () => {
      const pipeline = await createPipeline()
      const [onlyStart, onlyPro, both, empty] = await seed(pipeline, [
        { products: [{ product: start, quantity: 1, price: 900 }] },
        { products: [{ product: pro, quantity: 3, price: 1500 }] },
        {
          products: [
            { product: start, quantity: 2, price: 900 },
            { product: pro, quantity: 1, price: 1500 },
          ],
        },
        {},
      ])
      const run = (condition: object) =>
        listed(admin, {
          and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }, condition],
        } as FilterGroup)
      expect(await run({ field: 'product', op: 'in', value: [start] })).toEqual(
        ids(onlyStart, both),
      )
      // «Немає серед»: ни одной строки с этим товаром — и сделки без товаров.
      expect(await run({ field: 'product', op: 'not_in', value: [start] })).toEqual(
        ids(onlyPro, empty),
      )
      expect(await run({ field: 'product', op: 'empty' })).toEqual(ids(empty))
      // Товар — связь, как контакт: «є», «не є», «не порожньо».
      expect(await run({ field: 'product', op: 'eq', value: pro })).toEqual(ids(onlyPro, both))
      expect(await run({ field: 'product', op: 'neq', value: pro })).toEqual(ids(onlyStart, empty))
      expect(await run({ field: 'product', op: 'not_empty' })).toEqual(
        ids(onlyStart, onlyPro, both),
      )
      expect(await run({ field: 'product.quantity', op: 'gt', value: 1 })).toEqual(
        ids(onlyPro, both),
      )
      expect(await run({ field: 'product.name', op: 'eq', value: 'start' })).toEqual(
        ids(onlyStart, both),
      )
      expect(await run({ field: 'product.price', op: 'gte', value: 1000 })).toEqual(
        ids(onlyPro, both),
      )
      expect(
        await run({ field: 'product.createdAt', op: 'eq', value: { relative: 'today' } }),
      ).toEqual(ids(onlyStart, onlyPro, both))
      // Дробь — в значении условия и в строке (тикет crm-deals/22).
      const [hours, more] = await seed(pipeline, [
        { products: [{ product: start, quantity: 2.5, price: 40.55 }] },
        { products: [{ product: start, quantity: 2.500001, price: 40.56 }] },
      ])
      const line = (field: string, op: string, value: number) => run({ field, op, value })
      expect(await line('product.quantity', 'eq', 2.5)).toEqual(ids(hours))
      expect(await line('product.quantity', 'gt', 2.5)).toEqual(ids(onlyPro, more))
      expect(await line('product.quantity', 'lt', 2.5)).toEqual(ids(onlyStart, both))
      expect(await line('product.price', 'eq', 40.55)).toEqual(ids(hours))
      expect(await line('product.price', 'lte', 40.56)).toEqual(ids(hours, more))
      // Каждое условие — своя строка: у both START — 2 шт., PRO — 1 шт.
      expect(
        await run({
          and: [
            { field: 'product', op: 'in', value: [pro] },
            { field: 'product.quantity', op: 'gt', value: 1 },
          ],
        }),
      ).toEqual(ids(onlyPro, both))
    })
  })

  describe('индекс задач сделки (migrations/0041_task_deal_idx.ts)', () => {
    it('счётчики, «остання задача» и поля задачи читают задачи сделки по индексу task_deal_idx', async () => {
      const conditions: object[] = [
        { field: 'taskCount', op: 'gt', value: 0 },
        { field: 'doneTaskCount', op: 'gt', value: 0 },
        { field: 'lastTaskDate', op: 'not_empty' },
        { field: 'task.done', op: 'eq', value: true },
      ]
      for (const condition of conditions) {
        const parsed = parseFilter('deals', { and: [condition] })
        expect(parsed.ok).toBe(true)
        if (!parsed.ok) continue
        const where = compileFilter('deals', parsed.filter, {
          actorId: admin.id,
          zones: zonesOf(KYIV, null),
        })
        // Таблицы теста малы, и без запрета последовательного чтения план всегда был бы им:
        // запрет оставляет выбор между индексами — по сделке или чтением задач всего проекта.
        const plan = await h.owner.transaction().execute(async (trx) => {
          await sql`set local enable_seqscan = off`.execute(trx)
          const rows = await sql<{ 'QUERY PLAN': string }>`
            explain select deal.id from deal where ${where}
          `.execute(trx)
          return rows.rows.map((row) => row['QUERY PLAN']).join('\n')
        })
        expect(plan, JSON.stringify(condition)).toContain('task_deal_idx')
      }
    })
  })

  describe('изоляция проектов', () => {
    it('условия по задачам и товарам не видят строк другого проекта: в контексте B с id сделки A — пусто', async () => {
      const pipeline = await createPipeline()
      const [dealA] = await seed(pipeline, [
        {
          tasks: [{ date: '2026-12-10' }, { date: '2026-11-20', doneAt: '2026-11-21T10:00:00Z' }],
          products: [{ product: start, quantity: 2 }],
        },
      ])
      const conditions: object[] = [
        { field: 'taskCount', op: 'gt', value: 0 },
        { field: 'openTaskCount', op: 'gt', value: 0 },
        { field: 'doneTaskCount', op: 'gt', value: 0 },
        { field: 'nextTaskDate', op: 'not_empty' },
        { field: 'lastTaskDate', op: 'not_empty' },
        { field: 'task.done', op: 'eq', value: true },
        { field: 'task.type', op: 'eq', value: callBack },
        { field: 'product', op: 'in', value: [start] },
        { field: 'product.quantity', op: 'gt', value: 1 },
        { field: 'product.name', op: 'eq', value: 'START' },
      ]
      // Строка «сделки» с id и проектом сделки A, а запрос — в контексте A или B: подзапросы по
      // задачам и строкам товаров видят строки только своего проекта.
      async function asDealA(projectId: string, condition: object): Promise<string[]> {
        const parsed = parseFilter('deals', { and: [condition] })
        expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
        if (!parsed.ok) return []
        const where = compileFilter('deals', parsed.filter, {
          actorId: admin.id,
          zones: zonesOf(KYIV, null),
          now: new Date('2026-12-03T10:00:00Z'),
        })
        const rows = await withProject(h.appDb, projectId, (trx) =>
          sql<{ id: string }>`
            select deal.id from (
              select cast(${dealA?.id} as uuid) as id, cast(${projectA} as uuid) as project_id,
                cast(${'open'} as text) as status
            ) deal
            where ${where}
          `.execute(trx),
        )
        return rows.rows.map((row) => row.id)
      }
      for (const condition of conditions) {
        const label = JSON.stringify(condition)
        expect(await asDealA(projectA, condition), label).toEqual([dealA?.id])
        expect(await asDealA(projectB, condition), label).toEqual([])
      }

      // Через API: в проекте B условие с товаром A и по задачам не находит ничего, сделка A — не
      // в выдаче B.
      const pipelineB = await createPipeline(projectB)
      const [dealB] = await seed(
        pipelineB,
        [{ tasks: [{ date: '2026-12-10' }] }],
        projectB,
        await typeOf(projectB, 'Передзвонити'),
      )
      expect(
        await listed(admin, { and: [{ field: 'product', op: 'in', value: [start] }] }, projectB),
      ).toEqual([])
      const inB = await listed(
        admin,
        { and: [{ field: 'taskCount', op: 'gt', value: 0 }] },
        projectB,
      )
      expect(inB).toEqual([dealB?.id])
      expect(inB).not.toContain(dealA?.id)
      const inA = await listed(admin, { and: [{ field: 'taskCount', op: 'gt', value: 0 }] })
      expect(inA).toContain(dealA?.id)
      expect(inA).not.toContain(dealB?.id)
    })
  })
})
