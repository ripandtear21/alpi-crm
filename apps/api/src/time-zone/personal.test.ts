import { fullPermissions, isTimeZone } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { runBulkJob } from '../bulk/runner.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { TASK_BULK_REGISTRY } from '../tasks/bulk.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { recordSql, type SqlCommand } from '../testing/sql-record.ts'

// Свой часовой пояс у сотрудника (тикет crm-build/34) на настоящем PostgreSQL: «сьогодні»,
// «прострочено», «завтра» и порядок — по дню смотрящего в списках, фильтрах, счётчиках, канбане,
// массовых операциях и выгрузке; время в ответах — часы проекта (Europe/Kyiv). «Сейчас» — по часам
// процесса: тест подменяет только Date. Записи выдуманные.

const KYIV = 'Europe/Kyiv'
const MADRID = 'Europe/Madrid'
const NEW_YORK = 'America/New_York'
const TOKYO = 'Asia/Tokyo'
/** Имена, убранные из базы поясов: Node их помнит. Какого нет и в PostgreSQL, решает его образ. */
const REMOVED = ['US/Pacific-New', 'Canada/East-Saskatchewan']

/**
 * Киев — пятница 4 грудня 00:30, Токио — 4 грудня 07:30, Мадрид — ещё 3 грудня 23:30, Нью-Йорк —
 * 3 грудня 17:30.
 */
const NOW = '2026-12-03T22:30:00.000Z'

/** Полночь 3 и 4 грудня в Киеве. */
const DAY_3 = '2026-12-02T22:00:00.000Z'
const DAY_4 = '2026-12-03T22:00:00.000Z'

/** Задачи: дата и время часами проекта; без времени — на день. По каждой — ещё и сделка. */
const TASKS = {
  день3: ['2026-12-03'],
  день4: ['2026-12-04'],
  день5: ['2026-12-05'],
  '3 22:00': ['2026-12-03', '22:00'], // Мадрид 3-го 21:00, Нью-Йорк 3-го 15:00, Токио 4-го 05:00
  '4 00:45': ['2026-12-04', '00:45'], // 3-го 23:45, 3-го 17:45, 4-го 07:45
  '4 08:00': ['2026-12-04', '08:00'], // 4-го 07:00, 4-го 01:00, 4-го 15:00
  '4 17:30': ['2026-12-04', '17:30'], // 4-го 16:30, 4-го 10:30, 5-го 00:30
  '5 03:00': ['2026-12-05', '03:00'], // 5-го 02:00, 4-го 20:00, 5-го 10:00
} as const satisfies Record<string, readonly [string, string?]>
type Name = keyof typeof TASKS

/** Что у человека «сьогодні», «завтра» и «прострочено». */
const EXPECTED: Record<string, { today: Name[]; tomorrow: Name[]; overdue: Name[] }> = {
  [KYIV]: {
    today: ['день4', '4 00:45', '4 08:00', '4 17:30'],
    tomorrow: ['день5', '5 03:00'],
    overdue: ['день3', '3 22:00'],
  },
  [MADRID]: {
    today: ['день3', '3 22:00', '4 00:45'],
    tomorrow: ['день4', '4 08:00', '4 17:30'],
    overdue: ['3 22:00'],
  },
  [NEW_YORK]: {
    today: ['день3', '3 22:00', '4 00:45'],
    tomorrow: ['день4', '4 08:00', '4 17:30', '5 03:00'],
    overdue: ['3 22:00'],
  },
  [TOKYO]: {
    today: ['день4', '3 22:00', '4 00:45', '4 08:00'],
    tomorrow: ['день5', '4 17:30', '5 03:00'],
    overdue: ['день3', '3 22:00'],
  },
}

/** Порядок задач по началу: задача на день — в полночь смотрящего. */
const TASK_ORDER: Record<string, Name[]> = {
  [KYIV]: ['день3', '3 22:00', 'день4', '4 00:45', '4 08:00', '4 17:30', 'день5', '5 03:00'],
  [NEW_YORK]: ['день3', '3 22:00', '4 00:45', 'день4', '4 08:00', '4 17:30', '5 03:00', 'день5'],
  [TOKYO]: ['день3', 'день4', '3 22:00', '4 00:45', '4 08:00', 'день5', '4 17:30', '5 03:00'],
}

/** Порядок сделок по следующей задаче: задача на день — в конце дня смотрящего. */
const DEAL_ORDER: Record<string, Name[]> = {
  [KYIV]: ['3 22:00', 'день3', '4 00:45', '4 08:00', '4 17:30', 'день4', '5 03:00', 'день5'],
  [NEW_YORK]: ['3 22:00', '4 00:45', 'день3', '4 08:00', '4 17:30', '5 03:00', 'день4', 'день5'],
  [TOKYO]: ['день3', '3 22:00', '4 00:45', '4 08:00', 'день4', '4 17:30', '5 03:00', 'день5'],
}

interface Row {
  id: string
  subject?: string
  title?: string
  startDate?: string | null
  startTime?: string | null
  overdue?: boolean
  nextTask?: { state: string } | null
  nextTaskDate?: string | null
  dealIds?: string[]
}
interface Page {
  data: Row[]
  next_cursor: string | null
}

/** Отдельное чтение пояса проекта (projectTimezone). */
const PROJECT_ZONE = /^select "timezone" from "project"/

const q = (value: unknown) => encodeURIComponent(JSON.stringify(value))
const nameOf = (row: Row) => (row.subject ?? row.title ?? '') as Name
const names = (rows: Row[]) => rows.map(nameOf)
const sorted = (list: readonly string[]) => [...list].sort()

describe('день смотрящего', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Тот, чей пояс меняют тесты. */
  let viewer: SignedInUser
  /** Человек без настройки. */
  let plain: SignedInUser
  let project: string
  let pipeline: string
  let stage: string
  let typeId: string
  let key: KeyClient
  /** Пояс, который знает Node и не знает база. */
  let lost: string
  const deals = new Map<string, string>()

  async function json<T>(answer: Response | Promise<Response>, status = 200): Promise<T> {
    const res = await answer
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Запрос «в момент» `now`: подменяются только часы Date. */
  async function at<T>(run: () => Promise<T>, now = NOW): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(now))
    try {
      return await run()
    } finally {
      vi.useRealTimers()
    }
  }

  /** Настройка пояса — через API, как с экрана. */
  const zone = async (timeZone: string | null, who = viewer) =>
    json(who.api('PUT', '/me/preferences', { body: { timeZone } }))

  const get = <T = Page>(
    path: string,
    who: Pick<SignedInUser, 'api'> | KeyClient = viewer,
    now = NOW,
  ) => at(() => json<T>(who.api('GET', path, { project })), now)

  /** Все страницы по `limit`; перед каждой следующей — `between`. */
  async function pages(path: string, limit: number, between: () => Promise<unknown>) {
    const rows: Row[] = []
    let page = await get(`${path}&limit=${limit}`)
    rows.push(...page.data)
    while (page.next_cursor !== null) {
      await between()
      page = await get(`${path}&limit=${limit}&cursor=${page.next_cursor}`)
      rows.push(...page.data)
    }
    return rows
  }

  async function insertTask(
    subject: string,
    [date, time]: readonly [string, string?],
    extra: { deal?: string; end?: readonly [string, string?] } = {},
  ) {
    const end = extra.end ?? [date]
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: project,
        type_id: typeId,
        subject,
        start_date: date,
        start_time: time ?? null,
        end_date: end[0],
        end_time: end[1] ?? null,
        owner_id: admin.id,
        created_by: admin.id,
        deal_id: extra.deal ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function insertContact(name: string, createdAt = new Date(NOW)) {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: name, created_at: createdAt })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function insertDeal(title: string, contact: string, fields: Record<string, unknown> = {}) {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title,
        pipeline_id: pipeline,
        stage_id: stage,
        amount: 0,
        currency: 'EUR',
        owner_id: admin.id,
        primary_contact_id: contact,
        status: 'open',
        ...fields,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    deals.set(title, id)
    return id
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_personal_time_zone')
    admin = await h.signIn('owner')
    viewer = await h.signIn()
    plain = await h.signIn()
    project = (await h.createProject(admin, 'Пояси')).id
    const { rows: unknown } = await sql<{ zone: string }>`
      select z.zone from unnest(${REMOVED.filter(isTimeZone)}::text[]) z (zone)
      where not exists (select from pg_timezone_names n where n.name = z.zone)
    `.execute(h.owner)
    if (!unknown[0]) throw new Error('нет пояса, который знает Node и не знает база')
    lost = unknown[0].zone
    for (const user of [viewer, plain]) await h.addMember(project, user.id, 'admin')
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
    typeId = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: project, name: 'Дзвінок (пояси)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'zones', name: 'Воронка', position: 50 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stage = (
      await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline, name: 'Етап', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const contact = await insertContact('Олена')
    for (const [name, start] of Object.entries(TASKS)) {
      await insertTask(name, start, { deal: await insertDeal(name, contact) })
    }
  })

  beforeEach(async () => {
    await zone(null)
  })

  afterAll(async () => {
    vi.useRealTimers()
    await h?.stop()
  })

  describe('список задач', () => {
    it.each(Object.entries(EXPECTED))(
      '%s: сьогодні, завтра, прострочено — периодом, датами и фильтром',
      async (timeZone, expected) => {
        await zone(timeZone)
        const list = async (query: string) =>
          names((await get(`/v1/tasks?limit=200&${query}`)).data)
        expect(sorted(await list('period=today'))).toEqual(sorted(expected.today))
        expect(sorted(await list('period=tomorrow'))).toEqual(sorted(expected.tomorrow))
        expect(sorted(await list('overdue=true'))).toEqual(sorted(expected.overdue))
        const rest = Object.keys(TASKS).filter((name) => !expected.overdue.includes(name as Name))
        expect(sorted(await list('overdue=false'))).toEqual(sorted(rest))
        // «З — по» — дни смотрящего: «сьогодні» у Киева и Токио — 4-е, у остальных — 3-е.
        const day = timeZone === KYIV || timeZone === TOKYO ? '2026-12-04' : '2026-12-03'
        expect(sorted(await list(`from=${day}&to=${day}`))).toEqual(sorted(expected.today))
        for (const field of ['startDate', 'endDate']) {
          // У задачи со временем без времени конца конец — в её же день.
          const relative = (value: string) =>
            `filter=${q({ and: [{ field, op: 'eq', value: { relative: value } }] })}`
          expect(sorted(await list(relative('today'))), field).toEqual(sorted(expected.today))
          expect(sorted(await list(relative('tomorrow'))), field).toEqual(sorted(expected.tomorrow))
        }
        // Точная дата в фильтре — день проекта, у всех один: клиент шлёт его полночь.
        const exact = `filter=${q({ and: [{ field: 'startDate', op: 'eq', value: DAY_4 }] })}`
        expect(sorted(await list(exact))).toEqual(sorted(EXPECTED[KYIV]?.today ?? []))
        // Отметка строки — то же условие, что `overdue=true`.
        const { data } = await get('/v1/tasks?limit=200')
        expect(sorted(names(data.filter((row) => row.overdue)))).toEqual(sorted(expected.overdue))
      },
    )

    it.each(Object.entries(TASK_ORDER))('%s: порядок по своему дню', async (timeZone, order) => {
      await zone(timeZone)
      expect(names((await get('/v1/tasks?limit=200')).data)).toEqual(order)
    })

    it('одна задача у двух людей: один момент и одна дата, время — часами проекта', async () => {
      await zone(NEW_YORK)
      const times = (page: Page) =>
        page.data
          .map((row) => [nameOf(row), row.startDate, row.startTime])
          .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
      const mine = times(await get('/v1/tasks?limit=200'))
      expect(mine).toEqual(times(await get('/v1/tasks?limit=200', plain)))
      expect(mine).toContainEqual(['4 00:45', '2026-12-04', '00:45'])
      expect(mine).toContainEqual(['день4', '2026-12-04', null])
    })

    it('дни перевода часов в Нью-Йорке и Мадриде: граница «сьогодні» — их полночь', async () => {
      // [пояс, «сейчас», в «сьогодні», мимо] — задачи часами Киева.
      const cases = [
        // США перевели часы 8 марта, Европа — ещё нет: полночь Нью-Йорка — 06:00 в Киеве.
        [NEW_YORK, '2026-03-20T15:00:00Z', ['2026-03-20', '06:30'], ['2026-03-20', '05:30']],
        // Перевела и Европа: полночь — снова 07:00.
        [NEW_YORK, '2026-04-01T15:00:00Z', ['2026-04-01', '07:30'], ['2026-04-01', '06:30']],
        // Европа вернула часы 25 октября, США — 1 ноября.
        [NEW_YORK, '2026-10-28T15:00:00Z', ['2026-10-28', '06:30'], ['2026-10-28', '05:30']],
        [NEW_YORK, '2026-11-02T15:00:00Z', ['2026-11-02', '07:30'], ['2026-11-02', '06:30']],
        // Сам день перевода: у Нью-Йорка 23 и 25 часов.
        [NEW_YORK, '2026-03-08T15:00:00Z', ['2026-03-09', '05:30'], ['2026-03-09', '06:30']],
        [NEW_YORK, '2026-11-01T15:00:00Z', ['2026-11-02', '06:30'], ['2026-11-02', '07:30']],
        // Мадрид переводит часы вместе с Киевом: разница — час и до, и после.
        [MADRID, '2026-03-29T10:00:00Z', ['2026-03-30', '00:30'], ['2026-03-30', '01:30']],
        [MADRID, '2026-10-25T10:00:00Z', ['2026-10-26', '00:30'], ['2026-10-26', '01:30']],
      ] as const
      const ids: string[] = []
      try {
        for (const [timeZone, now, inside, outside] of cases) {
          await zone(timeZone)
          const pair = [await insertTask('у дні', inside), await insertTask('поза днем', outside)]
          ids.push(...pair)
          const found = (await get('/v1/tasks?limit=200&period=today', viewer, now)).data
            .map((row) => row.id)
            .filter((id) => pair.includes(id))
          expect(found, `${timeZone} ${now}`).toEqual([pair[0]])
          await zone(null)
        }
      } finally {
        await h.owner.deleteFrom('task').where('id', 'in', ids).execute()
      }
    })

    it('пояс процесса сервера ответа не меняет', async () => {
      const before = process.env.TZ
      try {
        for (const timeZone of [KYIV, NEW_YORK]) {
          await zone(timeZone)
          for (const processZone of ['Asia/Tokyo', 'America/Los_Angeles']) {
            process.env.TZ = processZone
            for (const name of ['today', 'overdue'] as const) {
              const query = name === 'today' ? 'period=today' : 'overdue=true'
              const { data } = await get(`/v1/tasks?limit=200&${query}`)
              expect(sorted(names(data)), `${timeZone} ${processZone}`).toEqual(
                sorted(EXPECTED[timeZone]?.[name] ?? []),
              )
            }
          }
        }
      } finally {
        if (before === undefined) delete process.env.TZ
        else process.env.TZ = before
      }
    })
  })

  describe('сделки', () => {
    /** Метка следующей задачи: просрочена, сьогодні или будущая. */
    const STATES: Record<string, Record<'overdue' | 'today' | 'future', Name[]>> = {
      [KYIV]: {
        overdue: ['день3', '3 22:00'],
        today: ['день4', '4 00:45', '4 08:00', '4 17:30'],
        future: ['день5', '5 03:00'],
      },
      [NEW_YORK]: {
        overdue: ['3 22:00'],
        today: ['день3', '4 00:45'],
        future: ['день4', 'день5', '4 08:00', '4 17:30', '5 03:00'],
      },
      [TOKYO]: {
        overdue: ['день3', '3 22:00'],
        today: ['день4', '4 00:45', '4 08:00'],
        future: ['день5', '4 17:30', '5 03:00'],
      },
    }

    it.each(Object.entries(STATES))(
      '%s: метка в списке и канбане, фильтр и счётчик — об одном дне',
      async (timeZone, states) => {
        await zone(timeZone)
        const all = `pipeline=${pipeline}&limit=200`
        const list = (await get(`/v1/deals?${all}`)).data
        const board = (await get(`/v1/deals?${all}&stage=${stage}&view=kanban`)).data
        for (const [state, expected] of Object.entries(states)) {
          const labelled = (rows: Row[]) =>
            sorted(names(rows.filter((row) => row.nextTask?.state === state)))
          expect(labelled(list), state).toEqual(sorted(expected))
          expect(labelled(board), state).toEqual(sorted(expected))
          const filter = q({ and: [{ field: 'nextTask', op: 'eq', value: state }] })
          const found = await get(`/v1/deals?${all}&filter=${filter}`)
          expect(sorted(names(found.data)), state).toEqual(sorted(expected))
          const { count } = await get<{ count: number }>(
            `/v1/deals/count?pipeline=${pipeline}&filter=${filter}`,
          )
          expect(count, state).toBe(expected.length)
        }
        // «Дата наступної задачі»: относительный день — смотрящего.
        const filter = q({
          and: [{ field: 'nextTaskDate', op: 'eq', value: { relative: 'tomorrow' } }],
        })
        expect(sorted(names((await get(`/v1/deals?${all}&filter=${filter}`)).data))).toEqual(
          sorted(EXPECTED[timeZone]?.tomorrow ?? []),
        )
      },
    )

    it.each(Object.entries(DEAL_ORDER))(
      '%s: порядок по следующей задаче — по своему дню',
      async (timeZone, order) => {
        await zone(timeZone)
        const path = `/v1/deals?pipeline=${pipeline}&limit=200&sort=nextTask:`
        expect(names((await get(`${path}asc`)).data)).toEqual(order)
        expect(names((await get(`${path}desc`)).data)).toEqual([...order].reverse())
      },
    )

    it('поля самой сделки: момент — по дню смотрящего, просто дата — его сегодняшнее число, точная — у всех одна', async () => {
      const group = await json<{ id: string }>(
        admin.api('POST', '/v1/field-groups', {
          project,
          body: { entity: 'deal', nameUk: 'Пояси' },
        }),
        201,
      )
      await json(
        admin.api('POST', '/v1/fields', {
          project,
          body: { groupId: group.id, nameUk: 'День', nameRu: 'День', code: 'zday', type: 'date' },
        }),
        201,
      )
      const contact = await insertContact('Богдан', new Date('2026-12-03T22:10:00Z'))
      // 22:10Z — в Киеве уже 4-е, в Нью-Йорке ещё 3-е; 20:00Z — 3-е у обоих.
      const late = await insertDeal('пізня', contact, {
        created_at: new Date('2026-12-03T22:10:00Z'),
        expected_close_date: '2026-12-03',
        custom: JSON.stringify({ zday: '2026-12-03' }),
      })
      const early = await insertDeal('рання', contact, {
        created_at: new Date('2026-12-03T20:00:00Z'),
        expected_close_date: '2026-12-04',
        custom: JSON.stringify({ zday: '2026-12-04' }),
      })
      // День продажи, проигрыша и добавления товара — число 3 грудня по проекту; в Нью-Йорке в этот
      // момент ещё 2-е, 19:30.
      const moment = new Date('2026-12-03T00:30:00Z')
      const before = new Date('2026-12-01T10:00:00Z')
      const won = await insertDeal('виграна', contact, {
        status: 'won',
        won_at: moment,
        created_at: before,
      })
      const lost = await insertDeal('програна', contact, {
        status: 'lost',
        lost_at: moment,
        created_at: before,
      })
      const product = (
        await h.owner
          .insertInto('product')
          .values({ project_id: project, name: 'Вигаданий товар' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
      await h.owner
        .insertInto('deal_product')
        .values({
          project_id: project,
          deal_id: late,
          product_id: product,
          quantity: 1,
          unit_price: 100,
          created_at: moment,
        })
        .execute()
      const projectDays = { wonAt: won, lostAt: lost, 'product.createdAt': late }
      const found = async (condition: object) => {
        const filter = q({ and: [condition] })
        const { data } = await get(`/v1/deals?pipeline=${pipeline}&status=any&filter=${filter}`)
        return data.map((row) => row.id).filter((id) => [late, early, won, lost].includes(id))
      }
      const today = (field: string) => found({ field, op: 'eq', value: { relative: 'today' } })
      try {
        expect(await today('createdAt')).toEqual([late])
        expect(await today('expectedCloseDate')).toEqual([early])
        expect(await today('custom.zday')).toEqual([early])
        for (const field of Object.keys(projectDays)) expect(await today(field), field).toEqual([])
        await zone(NEW_YORK)
        expect(sorted(await today('createdAt'))).toEqual(sorted([late, early]))
        expect(await today('expectedCloseDate')).toEqual([late])
        expect(await today('custom.zday')).toEqual([late])
        for (const [field, id] of Object.entries(projectDays)) {
          expect(await today(field), field).toEqual([id])
        }
        for (const timeZone of [null, NEW_YORK, TOKYO]) {
          await zone(timeZone)
          expect(await found({ field: 'createdAt', op: 'eq', value: DAY_4 })).toEqual([late])
          for (const [field, id] of Object.entries(projectDays)) {
            expect(await found({ field, op: 'eq', value: DAY_3 }), field).toEqual([id])
          }
        }
      } finally {
        await h.owner.deleteFrom('deal_product').where('product_id', '=', product).execute()
        await h.owner.deleteFrom('product').where('id', '=', product).execute()
        await h.owner.deleteFrom('deal').where('id', 'in', [late, early, won, lost]).execute()
        await h.owner.deleteFrom('contact').where('id', '=', contact).execute()
      }
    })
  })

  it('«час неактивності» — в поясе проекта и у человека со своим поясом', async () => {
    const contact = await insertContact('Галина')
    await h.owner.updateTable('stage').set({ rotting_days: 3 }).where('id', '=', stage).execute()
    // Три дня назад у Киева — 12:00Z, а у Нью-Йорка, где между ними перевели часы, — 13:00Z.
    const deal = await insertDeal('забута', contact, {
      created_at: new Date('2026-03-01T10:00:00Z'),
      updated_at: new Date('2026-03-07T12:30:00Z'),
    })
    const filter = q({ and: [{ field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } }] })
    const rotten = async (now: string) =>
      (await get(`/v1/deals?pipeline=${pipeline}&filter=${filter}`, viewer, now)).data.some(
        (row) => row.id === deal,
      )
    try {
      for (const timeZone of [null, NEW_YORK]) {
        await zone(timeZone)
        expect(await rotten('2026-03-10T12:00:00Z'), String(timeZone)).toBe(false)
        expect(await rotten('2026-03-10T12:31:00Z'), String(timeZone)).toBe(true)
      }
    } finally {
      await h.owner
        .updateTable('stage')
        .set({ rotting_days: null })
        .where('id', '=', stage)
        .execute()
      await h.owner.deleteFrom('deal').where('id', '=', deal).execute()
      await h.owner.deleteFrom('contact').where('id', '=', contact).execute()
    }
  })

  it('контакты и организации: «створено сьогодні», день ближайшей задачи и счётчик', async () => {
    const early = new Date('2026-12-03T20:00:00Z')
    const contact = await insertContact('Дарина', early)
    const organization = (
      await h.owner
        .insertInto('organization')
        .values({ project_id: project, name: 'Вигадана', created_at: early })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const task = await insertTask('дзвінок', ['2026-12-05', '03:00'])
    await h.owner
      .insertInto('task_contact')
      .values({ project_id: project, task_id: task, contact_id: contact })
      .execute()
    const filter = q({ and: [{ field: 'createdAt', op: 'eq', value: { relative: 'today' } }] })
    const has = async (list: string, id: string) => ({
      listed: (await get(`/v1/${list}/list?limit=200&filter=${filter}`)).data.some(
        (row) => row.id === id,
      ),
      count: (await get<{ count: number }>(`/v1/${list}/count?filter=${filter}`)).count,
    })
    const day = async () =>
      (await get('/v1/contacts/list?limit=200&columns=nextTaskDate')).data.find(
        (row) => row.id === contact,
      )?.nextTaskDate
    try {
      const kyiv = [await has('contacts', contact), await has('organizations', organization)]
      expect(kyiv.map((found) => found.listed)).toEqual([false, false])
      expect(await day()).toBe('2026-12-05')
      await zone(NEW_YORK)
      const newYork = [await has('contacts', contact), await has('organizations', organization)]
      expect(newYork.map((found) => found.listed)).toEqual([true, true])
      expect(newYork.map(({ count }, index) => count - (kyiv[index]?.count ?? 0))).toEqual([1, 1])
      // 5-го в 03:00 по Киеву — ещё 4-е, 20:00 в Нью-Йорке.
      expect(await day()).toBe('2026-12-04')
    } finally {
      await h.owner.deleteFrom('task').where('id', '=', task).execute()
      await h.owner.deleteFrom('contact').where('id', '=', contact).execute()
      await h.owner.deleteFrom('organization').where('id', '=', organization).execute()
    }
  })

  describe('пояс сменили между страницами', () => {
    it.each([
      [NEW_YORK, TOKYO],
      [NEW_YORK, null],
      [null, NEW_YORK],
      [TOKYO, NEW_YORK],
    ])('%s → %s: список дочитывается в поясе первой страницы', async (first, then) => {
      const lists = [
        ['/v1/tasks?done=false', TASK_ORDER],
        [`/v1/deals?pipeline=${pipeline}&sort=nextTask:asc`, DEAL_ORDER],
      ] as const
      for (const [path, order] of lists) {
        await zone(first)
        expect(names(await pages(path, 3, () => zone(then)))).toEqual(order[first ?? KYIV])
      }
      // Условие «сьогодні» — того же дня, что у первой страницы.
      await zone(first)
      const today = await pages('/v1/tasks?period=today', 2, () => zone(then))
      expect(sorted(names(today))).toEqual(sorted(EXPECTED[first ?? KYIV]?.today ?? []))
      const filter = q({ and: [{ field: 'nextTask', op: 'neq', value: 'today' }] })
      await zone(first)
      const whole = names((await get(`/v1/deals?pipeline=${pipeline}&filter=${filter}`)).data)
      const parts = await pages(`/v1/deals?pipeline=${pipeline}&filter=${filter}`, 2, () =>
        zone(then),
      )
      expect(names(parts)).toEqual(whole)
    })

    it('курсор без личного пояса — прежний, без пояса; незнакомый пояс в курсоре — 400', async () => {
      const read = (cursor: string | null) =>
        JSON.parse(Buffer.from(cursor ?? '', 'base64url').toString('utf8')) as Record<
          string,
          unknown
        >
      const lists = [
        ['/v1/tasks?limit=2', 'INVALID_TASK'],
        [`/v1/deals?pipeline=${pipeline}&sort=nextTask:asc&limit=2`, 'INVALID_DEAL'],
        ['/v1/contacts/list?limit=1', 'INVALID_CONTACT'],
      ] as const
      const extra = await insertContact('Зайва')
      try {
        for (const [path, code] of lists) {
          await zone(null)
          expect(read((await get(path)).next_cursor), path).not.toHaveProperty('z')
          // Пояс, равный поясу проекта, — тоже прежний курсор.
          await zone(KYIV)
          expect(read((await get(path)).next_cursor), path).not.toHaveProperty('z')
          await zone(NEW_YORK)
          const own = read((await get(path)).next_cursor)
          expect(own.z, path).toBe(NEW_YORK)
          for (const z of ['Europe/Atlantis', lost, 'EST5EDT', "Europe/Kyiv'", 5, null]) {
            const cursor = Buffer.from(JSON.stringify({ ...own, z })).toString('base64url')
            const res = await viewer.api('GET', `${path}&cursor=${cursor}`, { project })
            expect(res.status, `${path} ${z}`).toBe(400)
            expect(await problemOf(res), path).toEqual(pathError(code, 'cursor'))
          }
        }
      } finally {
        await h.owner.deleteFrom('contact').where('id', '=', extra).execute()
      }
    })
  })

  /** Чтения, где день решает пояс. */
  const PATHS = () => {
    const today = q({ and: [{ field: 'startDate', op: 'eq', value: { relative: 'today' } }] })
    const created = q({ and: [{ field: 'createdAt', op: 'eq', value: { relative: 'today' } }] })
    const state = q({ and: [{ field: 'nextTask', op: 'eq', value: 'today' }] })
    return [
      '/v1/tasks?limit=3',
      '/v1/tasks?limit=200&period=today&overdue=false&from=2026-12-01&to=2026-12-31',
      `/v1/tasks?limit=200&filter=${today}`,
      `/v1/deals?pipeline=${pipeline}&limit=3&sort=nextTask:asc`,
      `/v1/deals?pipeline=${pipeline}&limit=200&filter=${state}`,
      `/v1/deals?pipeline=${pipeline}&stage=${stage}&view=kanban`,
      `/v1/deals/count?filter=${created}`,
      `/v1/contacts/list?limit=200&columns=nextTaskDate&filter=${created}`,
      `/v1/contacts/count?filter=${created}`,
      `/v1/organizations/list?limit=200&filter=${created}`,
      '/v1/tasks?limit=200&period=this_week',
    ]
  }

  describe('без настройки и у ключа API — всё прежнее', () => {
    it('текст команд SQL — как у пояса проекта; личный пояс лишней команды не добавляет', async () => {
      const recorder = recordSql()
      const app = createApp({ auth: h.auth, db: h.appDb.withPlugin(recorder.plugin) })
      const commands = (path: string, who: SignedInUser) =>
        recorder.during(() => at(() => json(who.call(app, 'GET', path, { project }))))
      // Параметры — с id человека: сравниваются тексты и пояса.
      // Чтение пояса проекта — не в счёт: у человека с личным поясом он уже известен.
      const texts = (list: SqlCommand[]) =>
        list.map((command) => command.sql).filter((text) => !PROJECT_ZONE.test(text))
      const zonesIn = (list: SqlCommand[]) =>
        list.flatMap(({ parameters }) => parameters).filter((v) => /^[A-Z]\w+\//.test(`${v}`))
      for (const path of PATHS()) {
        await zone(KYIV)
        const none = await commands(path, plain)
        const same = await commands(path, viewer)
        expect(texts(none), path).toEqual(texts(same))
        // Списку задач без фильтра пояс проекта отдельно не нужен, остальным — одно чтение, как прежде.
        const reads = none.filter((command) => PROJECT_ZONE.test(command.sql)).length
        const plainTasks = path.startsWith('/v1/tasks') && !path.includes('filter=')
        expect(reads, path).toBe(plainTasks ? 0 : 1)
        expect(
          zonesIn(none).filter((name) => name !== KYIV),
          path,
        ).toEqual([])
        await zone(NEW_YORK)
        const own = await commands(path, viewer)
        // Без личного пояса день периода читается отдельной командой (crm-build/26), с ним — уже известен.
        const days = path.includes('period=') ? 1 : 0
        expect(own.length, path).toBe(none.length - reads - days)
        expect(
          own.some((command) => PROJECT_ZONE.test(command.sql)),
          path,
        ).toBe(false)
      }
    })

    it('период списка задач без личного пояса — готовой датой: в условии база её не считает (crm-build/26)', async () => {
      const recorder = recordSql()
      const app = createApp({ auth: h.auth, db: h.appDb.withPlugin(recorder.plugin) })
      for (const [period, day] of [
        ['this_week', '2026-11-30'],
        ['next_week', '2026-11-30'],
        ['today', '2026-12-04'],
        ['tomorrow', '2026-12-04'],
      ]) {
        const commands = await recorder.during(() =>
          at(() =>
            json(plain.call(app, 'GET', `/v1/tasks?limit=200&period=${period}`, { project })),
          ),
        )
        const list = commands.find((command) => command.sql.includes('sort_key'))
        expect(list?.sql, period).not.toContain('date_trunc')
        // День — параметром обоих краёв периода.
        expect(
          list?.parameters.filter((value) => value === day),
          period,
        ).toHaveLength(2)
      }
    })

    it('пояс с теми же часами, но другим именем — те же строки и числа: ветка своего дня не теряет строк', async () => {
      // Бухарест и Киев переводят часы одинаково, а имена разные: SQL — ветки «свой день».
      const read = async () => {
        const answers: unknown[] = []
        for (const path of PATHS()) {
          // Курсор хранит имя пояса — сравниваются строки и счётчики.
          const { next_cursor: _, ...answer } = await get<Record<string, unknown>>(path)
          answers.push(answer)
        }
        return answers
      }
      const before = await read()
      await zone('Europe/Bucharest')
      expect(await read()).toEqual(before)
    })

    it('ответ ключа — в поясе проекта, даже если у создавшего его человека свой пояс', async () => {
      // Списки экранов контактов и организаций ключу закрыты: те же фильтры — через filter_id.
      const saved: string[] = []
      for (const type of ['contacts', 'organizations']) {
        const body = {
          type,
          name: 'Створено сьогодні',
          visibility: 'personal',
          conditions: { and: [{ field: 'createdAt', op: 'eq', value: { relative: 'today' } }] },
        }
        const { id } = await json<{ id: string }>(key.api('POST', '/v1/filters', { body }), 201)
        saved.push(`/v1/${type}?limit=200&filter_id=${id}`)
      }
      const closed = PATHS().filter((path) => /^\/v1\/(contacts|organizations)\//.test(path))
      expect(closed).toHaveLength(3)
      for (const path of closed) {
        expect((await key.api('GET', path, { project })).status, path).toBe(403)
      }
      const open = [...PATHS().filter((path) => !closed.includes(path)), ...saved]
      const read = async () => {
        const answers: unknown[] = []
        for (const path of open) answers.push(await get<unknown>(path, key))
        return answers
      }
      // Те же строки, метки и числа, что у человека без настройки, а не только неизменные.
      const view = (answer: unknown) => {
        const { data, count } = answer as { data?: Row[]; count?: number }
        return data?.map((row) => [row.id, row.overdue, row.nextTask?.state]) ?? count
      }
      // Созданы 3 грудня в 22:00 по Киеву: «сьогодні» — только для Нью-Йорка.
      const at22 = new Date('2026-12-03T20:00:00Z')
      const contact = await insertContact('Ірина', at22)
      const organization = (
        await h.owner
          .insertInto('organization')
          .values({ project_id: project, name: 'Вчорашня', created_at: at22 })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
      const before = await read()
      await zone(NEW_YORK, admin)
      try {
        expect(await read()).toEqual(before)
        for (const [index, path] of open.entries()) {
          if (saved.includes(path)) continue
          expect(view(before[index]), path).toEqual(view(await get<unknown>(path, plain)))
        }
        const created = async (who: Pick<SignedInUser, 'api'> | KeyClient, path: string) =>
          (await get(path, who)).data.map((row) => row.id)
        for (const [index, id] of [contact, organization].entries()) {
          const [type, own] = [index === 0 ? 'contacts' : 'organizations', saved[index] ?? '']
          const list = PATHS().find((path) => path.startsWith(`/v1/${type}/list`)) ?? ''
          expect(sorted(await created(key, own)), type).toEqual(sorted(await created(plain, list)))
          expect(await created(key, own), type).not.toContain(id)
          expect(await created(admin, list), type).toContain(id)
        }
        const [, today] = before as Page[]
        expect(sorted(names(today?.data ?? []))).toEqual(sorted(EXPECTED[KYIV]?.today ?? []))
        // У самого человека в это время — его день.
        const mine = await get('/v1/tasks?limit=200&period=today', admin)
        expect(sorted(names(mine.data))).toEqual(sorted(EXPECTED[NEW_YORK]?.today ?? []))
      } finally {
        await zone(null, admin)
        await h.owner.deleteFrom('contact').where('id', '=', contact).execute()
        await h.owner.deleteFrom('organization').where('id', '=', organization).execute()
      }
    })
  })

  it('сохранённый пояс, которого база не знает, — пояс проекта: списки, канбан, счётчики, выгрузка, операция', async () => {
    await h.owner
      .updateTable('user_preference')
      .set({ time_zone: lost })
      .where('user_id', '=', viewer.id)
      .execute()
    for (const path of PATHS()) expect(await get(path), path).toEqual(await get(path, plain))
    const { timeZone } = await json<{ timeZone: string | null }>(
      viewer.api('GET', '/me/preferences', { project }),
    )
    expect(timeZone).toBeNull()

    const filter = { and: [{ field: 'nextTask', op: 'eq', value: 'today' }] }
    const file = async (who: SignedInUser) => {
      const path = `/v1/deals/export.csv?pipeline=${pipeline}&columns=title,nextTask&filter=${q(filter)}`
      const res = await at(() => who.api('GET', path, { project }))
      expect(res.status).toBe(200)
      return res.text()
    }
    expect(await file(viewer)).toBe(await file(plain))

    // Операция: и пояс запуска не пишется, и записанный прежде, до переноса базы, её не роняет.
    const ops = bulkOperations(h, DEAL_BULK_REGISTRY, project)
    const { id } = await at(() =>
      json<{ id: string }>(
        viewer.call(ops.app, 'POST', '/v1/bulk-jobs', {
          project,
          body: { action: 'deals.archive', selection: { filter }, params: {} },
        }),
        202,
      ),
    )
    const job = h.owner.selectFrom('bulk_job').select('time_zone').where('id', '=', id)
    expect(await job.execute()).toEqual([{ time_zone: null }])
    await sql`update bulk_job set time_zone = ${lost} where id = ${id}`.execute(h.owner)
    await at(() => ops.run(id))
    const details = await ops.details(viewer, id)
    expect([details.status, details.failed, details.processed]).toEqual(['done', 0, 4])
    await ops.undo(viewer, id)
  })

  describe('массовая операция — в поясе запуска', () => {
    it('пояс проекта — одно чтение на порцию, а не на задачу; без своего пояса — ни одного', async () => {
      const ops = bulkOperations(h, TASK_BULK_REGISTRY, project)
      const ids: string[] = []
      for (const time of ['10:00', '11:00', '12:00', '13:00']) {
        ids.push(await insertTask(`порція ${time}`, ['2026-03-08', time]))
      }
      try {
        for (const [timeZone, reads] of [
          [NEW_YORK, 2],
          [KYIV, 2],
          [null, 0],
        ] as const) {
          await zone(timeZone)
          const { id } = await json<{ id: string }>(
            ops.launch(viewer, 'tasks.shift', ids, { days: 1 }),
            202,
          )
          const recorder = recordSql()
          const commands = await recorder.during(() =>
            runBulkJob(
              h.appDb.withPlugin(recorder.plugin),
              new Map(TASK_BULK_REGISTRY),
              { projectId: project, bulkJobId: id },
              { batchSize: 2 },
            ),
          )
          expect((await ops.details(viewer, id)).failed).toBe(0)
          expect(
            commands.filter((command) => PROJECT_ZONE.test(command.sql)),
            String(timeZone),
          ).toHaveLength(reads)
        }
      } finally {
        await h.owner.deleteFrom('task').where('id', 'in', ids).execute()
      }
    })

    it('сделки по фильтру «сьогодні»: настройку сменили после запуска — выбор прежний', async () => {
      const ops = bulkOperations(h, DEAL_BULK_REGISTRY, project)
      const filter = { and: [{ field: 'nextTask', op: 'eq', value: 'today' }] }
      const archived = async () =>
        (
          await h.owner
            .selectFrom('deal')
            .select('title')
            .where('pipeline_id', '=', pipeline)
            .where('archived_at', 'is not', null)
            .execute()
        ).map((row) => row.title)
      for (const [launched, then, expected] of [
        [NEW_YORK, TOKYO, ['день3', '4 00:45']],
        [null, NEW_YORK, ['день4', '4 00:45', '4 08:00', '4 17:30']],
        [TOKYO, null, ['день4', '4 00:45', '4 08:00']],
      ] as const) {
        await zone(launched)
        const { id } = await at(() =>
          json<{ id: string }>(
            viewer.call(ops.app, 'POST', '/v1/bulk-jobs', {
              project,
              body: { action: 'deals.archive', selection: { filter }, params: {} },
            }),
            202,
          ),
        )
        const job = await h.owner
          .selectFrom('bulk_job')
          .select('time_zone')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
        expect(job.time_zone).toBe(launched)
        await zone(then)
        await at(() => ops.run(id))
        expect(sorted(await archived()), String(launched)).toEqual(sorted(expected))
        // Отмена — по сохранённым id: пояс ни при чём.
        await zone(NEW_YORK)
        await ops.undo(viewer, id)
        expect(await archived()).toEqual([])
      }
    })

    it('дата и сдвиг задачи со временем — по часам запустившего; задачи на день — просто дата', async () => {
      const ops = bulkOperations(h, TASK_BULK_REGISTRY, project)
      const rowOf = async (id: string) =>
        (
          await sql<{ at: string }>`select concat_ws(' ', to_char(start_date, 'YYYY-MM-DD'),
              to_char(start_time, 'HH24:MI'), '-', to_char(end_date, 'YYYY-MM-DD'),
              to_char(end_time, 'HH24:MI')) as at from task where id = ${id}`.execute(h.owner)
        ).rows[0]?.at
      // 7 марта 17:45–18:15 в Нью-Йорке; 8 марта часы переводят в США, 29-го — в Европе.
      const timed = await insertTask('масова', ['2026-03-08', '00:45'], {
        end: ['2026-03-08', '01:15'],
      })
      const day = await insertTask('масова на день', ['2026-03-08'])
      const run = async (action: string, params: Record<string, unknown>) => {
        const { id } = await json<{ id: string }>(
          ops.launch(viewer, action, [timed, day], params),
          202,
        )
        // Настройку сменили до выполнения: действует пояс запуска.
        await zone(TOKYO)
        await ops.run(id)
        expect((await ops.details(viewer, id)).failed).toBe(0)
        return id
      }
      try {
        await zone(NEW_YORK)
        const shift = await run('tasks.shift', { days: 7 })
        // Там 14 марта, те же 17:45 — в Киеве ещё 14-е, 23:45.
        expect(await rowOf(timed)).toBe('2026-03-14 23:45 - 2026-03-15 00:15')
        expect(await rowOf(day)).toBe('2026-03-15 - 2026-03-15')
        await ops.undo(viewer, shift)
        expect(await rowOf(timed)).toBe('2026-03-08 00:45 - 2026-03-08 01:15')

        await zone(NEW_YORK)
        await run('tasks.date', { startDate: '2026-04-10' })
        // 10 апреля 17:45 в Нью-Йорке — 11 апреля 00:45 в Киеве.
        expect(await rowOf(timed)).toBe('2026-04-11 00:45 - 2026-04-11 01:15')
        expect(await rowOf(day)).toBe('2026-04-10 - 2026-04-10')

        await zone(null)
        await run('tasks.date', { startDate: '2026-04-20' })
        expect(await rowOf(timed)).toBe('2026-04-20 00:45 - 2026-04-20 01:15')
      } finally {
        await h.owner.deleteFrom('task').where('id', 'in', [timed, day]).execute()
      }
    })
  })

  it('выгрузка: один пояс на файл и в журнале; настройку сменили, пока файл идёт, — файл прежний', async () => {
    const filter = q({ and: [{ field: 'nextTask', op: 'eq', value: 'today' }] })
    const path = `/v1/deals/export.csv?pipeline=${pipeline}&columns=title,nextTask&sort=nextTask:asc&filter=${filter}`
    const file = (who: SignedInUser, then: () => Promise<unknown>) =>
      at(async () => {
        const res = await who.api('GET', path, { project })
        expect(res.status).toBe(200)
        await then()
        return (await res.text()).split('\r\n').filter(Boolean).slice(1)
      })
    const journal = async () =>
      (
        await h.owner
          .selectFrom('audit_log')
          .select('details')
          .where('action', '=', 'export.downloaded')
          .where('project_id', '=', project)
          .orderBy('occurred_at', 'desc')
          .limit(1)
          .executeTakeFirstOrThrow()
      ).details as Record<string, unknown>

    await zone(NEW_YORK)
    // Время задачи — часами того, кто выгружает; задача на день — просто дата.
    expect(await file(viewer, () => zone(TOKYO))).toEqual([
      '4 00:45,"сьогодні, 2026-12-03 17:45"',
      'день3,"сьогодні, 2026-12-03"',
    ])
    expect((await journal()).timeZone).toBe(NEW_YORK)

    expect(await file(plain, async () => {})).toEqual([
      '4 00:45,"сьогодні, 2026-12-04 00:45"',
      '4 08:00,"сьогодні, 2026-12-04 08:00"',
      '4 17:30,"сьогодні, 2026-12-04 17:30"',
      'день4,"сьогодні, 2026-12-04"',
    ])
    expect(await journal()).not.toHaveProperty('timeZone')
    // Ключу API выгрузка закрыта, как и была.
    expect((await key.api('GET', path, { project })).status).toBe(403)
  })
})
