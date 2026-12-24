import type { SavedFilterResponse } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BoardDeal, PipelineAggregates } from '../deals/board.ts'
import type { SearchResponse } from '../search/search.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { problemOf } from '../testing/problem.ts'

// Охват «команда» у человека в двух командах (тикет crm-build/30) — через маршруты API: списки,
// счётчик, доска, выгрузка, карточка, задачи, поиск, контакты, отборы и сохранённые фильтры
// показывают записи людей всех его команд (отключённых тоже) и ничьи больше. Добавили или вывели —
// действует со следующего запроса той же сессии. Настоящий PostgreSQL, API ходит ролью приложения.
// Имена — выдуманные.

/** У каждого — по одной сделке, задаче и контакту; `queue` — сделка общей очереди. */
const PEOPLE = ['both', 'lead', 'mate', 'south', 'gone', 'loner'] as const
type Person = (typeof PEOPLE)[number]

describe('охват «команда» у человека в двух командах', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let pipeline: string
  let stage: string
  let north: string
  let south: string
  const users = {} as Record<Person, SignedInUser>
  const deals = {} as Record<Person | 'queue', string>

  const NORTH = ['lead', 'mate'] as const
  const SOUTH = ['gone', 'south'] as const

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const get = (user: SignedInUser, path: string, inProject = project) =>
    user.api('GET', path, { project: inProject })

  const change = async (payload: { add?: string[]; remove?: string[] }) =>
    json(await admin.api('POST', `/members/${users.both.id}/teams`, { project, body: payload }))

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_several_teams')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Дві команди')).id
    for (const who of PEOPLE) {
      users[who] = await h.signIn()
      // Права тимлида: охват «команда» и «общие фильтры»; выгрузку открываем отдельно.
      await h.addMember(project, users[who].id, 'teamlead')
    }
    await sql`update role set permissions = jsonb_set(permissions, '{standalone}',
      permissions->'standalone' || '["export"]') where project_id = ${project}
      and template_key = 'teamlead'`.execute(h.owner)
    north = await h.addTeam(project, 'Північ', users.lead.id, [users.mate.id])
    south = await h.addTeam(project, 'Південь', users.south.id, [users.gone.id])
    expect((await admin.api('POST', `/members/${users.gone.id}/disable`, { project })).status).toBe(
      200,
    )

    const insert = async (query: ReturnType<typeof sql<{ id: string }>>) =>
      (await query.execute(h.owner)).rows[0]?.id as string
    pipeline = await insert(sql`insert into pipeline (project_id, code, name, position)
      values (${project}, 'teams', 'Воронка', 50) returning id`)
    stage = await insert(sql`insert into stage (project_id, pipeline_id, name, position)
      values (${project}, ${pipeline}, 'Новий', 1) returning id`)
    const type = await insert(sql`insert into task_type (project_id, name, icon)
      values (${project}, 'Дзвінок (команди)', 'call') returning id`)
    for (const who of [...PEOPLE, 'queue'] as const) {
      const owner = who === 'queue' ? null : users[who].id
      const contact = await insert(sql`insert into contact (project_id, first_name)
        values (${project}, ${`Клієнт ${who}`}) returning id`)
      deals[who] = await insert(sql`
        insert into deal (project_id, title, pipeline_id, stage_id, primary_contact_id, owner_id, amount)
        values (${project}, ${`Угода ${who}`}, ${pipeline}, ${stage}, ${contact}, ${owner}, 100)
        returning id`)
      if (owner === null) continue
      await insert(sql`
        insert into task (project_id, type_id, subject, start_date, end_date, owner_id, created_by)
        values (${project}, ${type}, ${`Задача ${who}`}, '2026-12-01', '2026-12-01', ${owner},
          ${owner}) returning id`)
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Всё, что показывает API: на каждый маршрут — чьи записи видны (без «Угода », по алфавиту). */
  async function seen(user: SignedInUser): Promise<Record<string, string[]>> {
    const names = (titles: string[]) => titles.map((title) => title.split(' ')[1] ?? '').sort()
    const page = await json<{ data: BoardDeal[] }>(await get(user, '/v1/deals?limit=100'))
    const board = await json<{ data: BoardDeal[] }>(
      await get(user, `/v1/deals?view=kanban&pipeline=${pipeline}&stage=${stage}`),
    )
    const csv = await get(user, '/v1/deals/export.csv')
    expect(csv.status).toBe(200)
    const tasks = await json<{ data: { subject: string }[] }>(
      await get(user, '/v1/tasks?done=all&limit=100'),
    )
    const found = await json<SearchResponse>(
      await get(user, `/v1/search?q=${encodeURIComponent('Угода')}`),
    )
    const contacts = await json<{ data: { firstName: string }[] }>(
      await get(user, '/v1/contacts/list?limit=100'),
    )
    const cards: string[] = []
    for (const [who, id] of Object.entries(deals)) {
      const { status } = await get(user, `/v1/deals/${id}`)
      expect([200, 404]).toContain(status)
      if (status === 200) cards.push(who)
    }
    return {
      список: names(page.data.map((deal) => deal.title)),
      доска: names(board.data.map((deal) => deal.title)),
      выгрузка: [...(await csv.text()).matchAll(/Угода (\w+)/g)].map((m) => m[1] ?? '').sort(),
      карточки: cards.sort(),
      'задачи (и очередь)': [...names(tasks.data.map((task) => task.subject)), 'queue'].sort(),
      поиск: names(found.deals.items.map((deal) => deal.title)),
      контакты: names(contacts.data.map((contact) => contact.firstName)),
    }
  }

  async function sees(user: SignedInUser, whose: readonly string[]) {
    const expected = [...whose, 'queue'].sort()
    const all = await seen(user)
    expect(all).toEqual(Object.fromEntries(Object.keys(all).map((route) => [route, expected])))
    const { count } = await json<{ count: number }>(await get(user, '/v1/deals/count'))
    expect(count).toBe(expected.length)
    const { stages } = await json<PipelineAggregates>(
      await get(user, `/v1/pipelines/${pipeline}/aggregates`),
    )
    expect(stages.map((s) => s.count)).toEqual([expected.length])
  }

  it('ни одной, одна, две команды; вышел — записи команды пропали со следующего запроса', async () => {
    const { both } = users
    await sees(both, ['both'])
    await change({ add: [north] })
    await sees(both, ['both', ...NORTH])
    await change({ add: [south] })
    await sees(both, ['both', ...NORTH, ...SOUTH])
    // Его видят обе команды, а друг друга — по-прежнему нет.
    await sees(users.lead, ['both', ...NORTH])
    await sees(users.south, ['both', ...SOUTH])
    await sees(users.loner, ['loner'])

    await change({ remove: [north] })
    await sees(both, ['both', ...SOUTH])
    await sees(users.lead, NORTH)
    await change({ remove: [south] })
    await sees(both, ['both'])
    await sees(users.south, SOUTH)
  }, 120_000)

  it('команды в другом проекте видимости здесь не дают', async () => {
    const other = (await h.createProject(admin, 'Інший проєкт')).id
    await h.addMember(other, users.both.id, 'teamlead')
    await h.addMember(other, users.loner.id, 'manager')
    await h.addTeam(other, 'Північ', users.both.id, [users.loner.id])
    await sees(users.both, ['both'])
    const { data } = await json<{ data: BoardDeal[] }>(
      await get(users.both, '/v1/deals?limit=100', other),
    )
    expect(data).toEqual([])
  })

  it('отбор «відповідальний належить команді» — по любой команде человека, в пределах охвата', async () => {
    await change({ add: [north, south] })
    const inTeam = async (user: SignedInUser, team: string) => {
      const filter = encodeURIComponent(
        JSON.stringify({ and: [{ field: 'owner', op: 'in_team', value: team }] }),
      )
      const { data } = await json<{ data: BoardDeal[] }>(
        await get(user, `/v1/deals?limit=100&filter=${filter}`),
      )
      return data.map((deal) => deal.title.split(' ')[1]).sort()
    }
    for (const user of [admin, users.both]) {
      expect(await inTeam(user, north)).toEqual(['both', ...NORTH])
      expect(await inTeam(user, south)).toEqual(['both', ...SOUTH])
    }
    // Тимлиду «Північ» из «Південь» виден только общий человек.
    expect(await inTeam(users.lead, south)).toEqual(['both'])
    await change({ remove: [north, south] })
    expect(await inTeam(admin, south)).toEqual([...SOUTH])
  })

  it('фильтр команды виден и по второй команде; сохранить можно для любой своей; прежние фильтры не изменились', async () => {
    const create = (user: SignedInUser, name: string, teamId?: string) =>
      user.api('POST', '/v1/filters', {
        project,
        body: {
          type: 'deals',
          name,
          visibility: 'team',
          conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
          ...(teamId === undefined ? {} : { teamId }),
        },
      })
    const created = async (...input: Parameters<typeof create>) =>
      json<SavedFilterResponse>(await create(...input), 201)
    const visible = async (user: SignedInUser) =>
      (await json<SavedFilterResponse[]>(await get(user, '/v1/filters?type=deals')))
        .filter((filter) => filter.visibility === 'team')
        .map((filter) => filter.name)
        .sort()

    const ofNorth = await created(users.lead, 'Північні')
    const ofSouth = await created(users.south, 'Південні')
    expect([ofNorth.teamId, ofSouth.teamId]).toEqual([north, south])
    await change({ add: [south] })
    await change({ add: [north] })
    expect(await visible(users.both)).toEqual(['Південні', 'Північні'])
    expect(await visible(users.lead)).toEqual(['Північні'])
    expect((await get(users.lead, `/v1/filters/${ofSouth.id}`)).status).toBe(404)

    // Команда не названа — первая из своих (та же, что teamId); названа — любая своя.
    expect((await created(users.both, 'Перша')).teamId).toBe(south)
    const second = await created(users.both, 'Друга', north)
    expect(second.teamId).toBe(north)
    expect(await visible(users.lead)).toEqual(['Друга', 'Північні'])
    // Чужая команда — отказ, как и раньше.
    const refused = await create(users.lead, 'Чужа', south)
    expect({ status: refused.status, body: await problemOf(refused) }).toEqual({
      status: 403,
      body: { code: 'PERMISSION_DENIED' },
    })

    // Вышел из команды — её фильтр пропал сразу, свой собственный остался.
    await change({ remove: [north] })
    expect(await visible(users.both)).toEqual(['Друга', 'Перша', 'Південні'])
    expect((await get(users.both, `/v1/filters/${ofNorth.id}`)).status).toBe(404)
    // Команду удалили — её фильтры ушли вместе с ней, второй команды это не касается.
    expect((await admin.api('DELETE', `/teams/${south}`, { project })).status).toBe(204)
    expect(await visible(users.both)).toEqual(['Друга'])
    expect(await visible(users.lead)).toEqual(['Друга', 'Північні'])
  })
})
