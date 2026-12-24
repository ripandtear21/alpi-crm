import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { createLoadContext, LOAD_ENTITIES } from './entities.ts'
import { loadFailures, loadReviews, loadSummary, renderLoadReport } from './load.ts'
import { loadArchive } from './load-archive.ts'
import {
  checkLists,
  REASONS,
  reasonOf,
  SEVERAL_COPIES,
  STUB_LEFT,
  USER_DELETED,
  WRONG_PROJECT,
} from './load-check.ts'
import { deal, LOAD_TOKEN } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { skipPipeline } from './routes.ts'
import { readSyncStatus } from './status.ts'
import { lead } from './sync-fake.ts'
import { dbContent } from './testing/db-content.ts'
import {
  type Base,
  load,
  loadBench,
  NOW,
  openBase,
  type State,
  setSettings,
  stopAt,
  syncOptions,
} from './testing/load-bench.ts'
import { oldNoReason, oldStub } from './testing/old-load.ts'
import { openIssueLines, recordSets } from './testing/record-sets.ts'

// Что первичная загрузка говорит о незаписанном (тикет crm-pipedrive-sync/31): причины сверки, список
// воронок «не переносить», итог до сброса состояния, дочитанные сделки.

const T3 = '2025-05-03T10:45:00Z'
const T4 = '2026-01-10T10:00:00Z'
const NO_ROUTE_DEAL = { pipeline_id: 9, stage_id: 91, products_count: 1 }

loadBench()

const loaded = async (base: Base, extra?: Parameters<typeof load>[1]) => {
  const result = await load(base, extra)
  if (!result) throw new Error('загрузка не закончилась')
  return result
}
const recordsText = async (base: Base) => (await recordSets(base.owner)).join('\n')
const issuesText = async (base: Base) => (await openIssueLines(base.owner)).join('\n')

describe('воронка, которую решено не переносить', () => {
  /** Открытая сделка 1060 воронки 9 с товаром, задачей и заметкой, и закрытая 1061. */
  const withPipeline9 = (state: State) => {
    state.deals.set(1060, deal(60, { ...NO_ROUTE_DEAL, status: 'open', person_id: 901 }))
    state.deals.set(1061, deal(61, { ...NO_ROUTE_DEAL, products_count: 0, person_id: 901 }))
    state.dealProducts.set(7060, { ...state.dealProducts.get(7001), id: 7060, deal_id: 1060 })
    state.activities.set(3060, { ...state.activities.get(3001), id: 3060, deal_id: 1060 })
    state.notes.set(4060, { ...state.notes.get(4002), id: 4060, deal_id: 1060 })
  }
  const LINE = (word: string) => `Воронка 9 ${word}: открытых сделок 1 — не перенесены`

  it('без маршрута — потеря с id воронки; в списке — ни потери, ни проблемы, но число в итоге; опрос и сверка — то же', async () => {
    const base = await openBase('skip', withPipeline9)
    const before = await loaded(base)
    expect(loadFailures(before)).toContain(`${LINE('без маршрута')}: route set или route skip`)
    expect(loadFailures(before).join('\n')).toContain('NO_ROUTE — 1 (id 1060)')
    expect(loadReviews(before).join('\n')).toContain('NO_ROUTE — 1 (id 1061)')
    expect(await issuesText(base)).toContain('deal 1060 NO_ROUTE блокирует')

    await skipPipeline(base.app, 9)
    const after = await loaded(base)
    expect([loadFailures(after), loadReviews(after)]).toEqual([[], []])
    expect(loadSummary(after)).toContain(LINE('в списке «не переносить»'))
    expect(renderLoadReport(after)).toContain(`- ${LINE('в списке «не переносить»')}.`)
    const quiet = async () => {
      expect(await issuesText(base)).not.toMatch(/NO_ROUTE|PENDING_LINK/)
      expect(await recordsText(base)).not.toMatch(/ (1060|1061|3060|3061|4060|4061)/)
    }
    await quiet()

    // Опрос: сама сделка изменилась; у неизменённой сделки 1061 — новые задача и заметка.
    const { fake } = base
    fake.change('deals', 1060, { title: 'Змінена', update_time: T4 })
    fake.change('activities', 3060, { subject: 'Змінена', update_time: T4 })
    fake.state.activities.set(3061, {
      ...fake.state.activities.get(3060),
      id: 3061,
      deal_id: 1061,
    })
    fake.state.notes.set(4061, {
      ...fake.state.notes.get(4060),
      id: 4061,
      deal_id: 1061,
      update_time: '2026-01-10 10:00:00',
    })
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    await quiet()
    expect((await runReconcile(syncOptions(base))).status).toBe('done')
    await quiet()
    const alpi = base.projects.find((p) => p.code === 'alpi')?.id ?? ''
    const status = await readSyncStatus(base.app, alpi, { systemOwner: true, now: NOW })
    expect(status.account?.unroutedRows).toEqual([])
  })

  it('воронка и в маршрутах, и в списке: загрузка не начинается', async () => {
    const base = await openBase('skip_and_route', () => {})
    await base.owner
      .insertInto('pipedrive_pipeline_skip')
      .values({ pipedrive_pipeline_id: 2 })
      .execute()
    await expect(load(base)).rejects.toThrow(/^У воронок 2 есть маршрут, и они же в списке/)
    expect(base.fake.requests).toEqual([])
    expect(await base.owner.selectFrom('pipedrive_cursor').selectAll().execute()).toEqual([])
  })
})

describe('причины сверки', () => {
  it('задача удалённой пользователем персоны и живой организации — не «удалил пользователь»', async () => {
    const task = { deal_id: null, lead_id: null, participants: [] }
    const base = await openBase('half_deleted', (state) => {
      const [first] = state.activities.values()
      state.activities.set(3070, { ...first, ...task, id: 3070, person_id: 911, org_id: 801 })
      state.activities.set(3071, { ...first, ...task, id: 3071, person_id: 911, org_id: null })
    })
    await loaded(base)
    await sql`
      update contact set deleted_at = now(), deleted_by = (select id from "user" limit 1)
      where id in (select entity_id::uuid from external_link
        where entity_type = 'contact' and external_id = '911')
    `.execute(base.owner)
    await sql`
      update task set deleted_at = now()
      where id in (select entity_id::uuid from external_link
        where entity_type = 'task' and external_id in ('3070', '3071'))
    `.execute(base.owner)
    const result = await loaded(base)
    expect(loadFailures(result).join('\n')).toMatch(
      /activities: в корзине CRM, а в Pipedrive жива — 1 \(id 3070\)/,
    )
    expect(loadSummary(result).join('\n')).toMatch(
      /activities: её запись удалил пользователь CRM — \d+ \(id .*3071/,
    )
  })

  it('сделка с проблемой ушла в воронку «не переносить» — её проблемы закрыты', async () => {
    const base = await openBase('skipped_issue', (state) => {
      const extra = { status: 'open', person_id: 901, currency: 'XXX', products_count: 1 }
      state.deals.set(1060, deal(60, extra))
      state.dealProducts.set(7060, { ...state.dealProducts.get(7001), id: 7060, deal_id: 1060 })
      state.activities.set(3060, { ...state.activities.get(3001), id: 3060, deal_id: 1060 })
    })
    expect(loadFailures(await loaded(base)).join('\n')).toContain('UNKNOWN_CURRENCY — 1 (id 1060)')
    await skipPipeline(base.app, 9)
    base.fake.change('deals', 1060, { pipeline_id: 9, stage_id: 91, update_time: T4 })
    const result = await loaded(base)
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    expect(await issuesText(base)).not.toMatch(/ (1060|3060) /)
  })

  it('ответственного дочитанной сделки нет в выгруженных пользователях — поможет новая загрузка', async () => {
    const franch = { status: 'open', pipeline_id: 2, stage_id: 21 }
    const base = await openBase('unlisted_owner', (state) => {
      state.byId.set('deals/1099', deal(99, { ...franch, person_id: 901, owner_id: 699 }))
      state.activities.set(3099, { ...state.activities.get(3001), id: 3099, deal_id: 1099 })
    })
    const failures = loadFailures(await loaded(base))
    expect(failures.join('\n')).toMatch(
      /deals: ответственного нет в списке пользователей — 1 \(id 1099\).*новая загрузка: да/,
    )
    base.fake.state.users.push({
      id: 699,
      name: 'Новий',
      email: 'novyi@example.test',
      active_flag: true,
    })
    const again = await loaded(base)
    expect([loadFailures(again), loadReviews(again)]).toEqual([[], []])
  })

  it('список закрыт: у каждой причины есть уровень, у показанной — что сделать; неизвестная — потеря', () => {
    for (const [name, { open, other, retry, fix }] of Object.entries(REASONS)) {
      expect(open === null, name).toBe(other === null)
      if (open !== null) expect([fix, retry], name).not.toContain('')
    }
    expect(reasonOf('NEW_CODE')).toMatchObject({ open: 'loss', other: 'loss' })
    expect(reasonOf('constructor')).toMatchObject({ open: 'loss', other: 'loss' })
  })

  it('корзина CRM: удалил пользователь — справка, убрала синхронизация — потеря, пока не вернут', async () => {
    const base = await openBase('trash', (state) => {
      // Задачи сделки 1001 в CRM ещё нет: её появление — после удаления сделки пользователем.
      state.activities.delete(3001)
    })
    await loaded(base)
    const { id: user } = await base.owner
      .selectFrom('user')
      .select('id')
      .limit(1)
      .executeTakeFirstOrThrow()
    const trash = (id: number, by: string | null, at: Date | null) =>
      sql`
        update deal set deleted_at = ${at}, deleted_by = ${by}
        where id = (select entity_id::uuid from external_link
          where entity_type = 'deal' and external_id = ${String(id)})
      `.execute(base.owner)
    await trash(1001, user, NOW)
    await trash(1002, null, NOW)
    base.fake.state.activities.set(3060, {
      ...base.fake.state.activities.get(3002),
      id: 3060,
      deal_id: 1001,
    })
    const result = await loaded(base)
    const failures = loadFailures(result)
    expect(failures[0]).toMatch(
      /^Не записано, deals: в корзине CRM, а в Pipedrive жива — 1 \(id 1002\)/,
    )
    // Задача и заметка сделки 1002 — потеря вместе с ней, сделки 1001 — справка, как она сама.
    expect(failures.slice(1).map((line) => line.replace(/\)\..*$/, ')'))).toEqual([
      'Не записано, activities: PENDING_LINK — 1 (id 3002)',
      'Не записано, notes: PENDING_LINK — 1 (id 4002)',
    ])
    expect(loadReviews(result)).toEqual([
      expect.stringContaining('deal_products: PENDING_LINK — 1 (id 7002)'),
    ])
    const summary = loadSummary(result).join('\n')
    expect(summary).toContain(`deals: ${USER_DELETED} — 1 (id 1001)`)
    expect(summary).toContain('notes: её запись удалил пользователь CRM — 1 (id 4001)')
    expect(summary).toContain('activities: её запись удалил пользователь CRM — 1 (id 3060)')

    await trash(1002, null, null)
    expect(loadFailures(await loaded(base))).toEqual([])
  })

  it('заметку удалил пользователь, и корзина её уже стёрла — справка, а не запись без следа (тикет crm-deals/30)', async () => {
    const base = await openBase('note_purged', () => {})
    await loaded(base)
    const id = sql`(select entity_id::uuid from external_link
      where entity_type = 'note' and external_id = '4001')`
    await sql`
      update note set deleted_at = now(), deleted_by = (select id from "user" limit 1)
      where id = ${id}
    `.execute(base.owner)
    await sql`delete from note where id = ${id}`.execute(base.owner)

    const result = await loaded(base)
    expect(result.checks.find((c) => c.list === 'notes')?.missing).toBe(0)
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    expect(loadSummary(result).join('\n')).toContain(`notes: ${USER_DELETED} — 1 (id 4001)`)
    const { rows } = await sql`select 1 from note where id = ${id}`.execute(base.owner)
    expect(rows).toEqual([])
  })
})

describe('живая копия не в своём проекте', () => {
  /** Сверка базы `base`, как в конце загрузки `run`. */
  async function listsOf(base: Base, run: string) {
    const ctx = createLoadContext(
      base.app,
      new Set(base.projects.map((p) => p.id)),
      loadArchive(base.archive, run, LOAD_TOKEN),
    )
    return (await checkLists(ctx, { written: new Set(LOAD_ENTITIES), results: new Map() })).lists
  }
  /** Она же: причина каждого списка → число и номера. */
  async function check(base: Base, run: string) {
    return Object.fromEntries(
      (await listsOf(base, run)).flatMap(({ list, cases }) =>
        cases.map((c) => [`${list}: ${c.reason}`, { ...c, ids: c.ids.slice(0, 3) }]),
      ),
    )
  }
  /** Маршрут воронки 2 мимо команды `route`: она отказала бы. */
  const move = (base: Base, project: string) =>
    setSettings(base, { routes: { 1: ['alpi'], 2: [project] } })
  /** Копия `type` № `id` в проекте `code` — живая или в корзине синхронизации. */
  const setCopy = (base: Base, table: 'deal' | 'task', id: number, code: string, live: boolean) =>
    sql`
      update ${sql.table(table)} set deleted_at = ${live ? null : NOW}
      where project_id = (select id from project where code = ${code}) and id in (
        select entity_id::uuid from external_link
        where entity_type = ${table} and external_id = ${String(id)})
    `.execute(base.owner)

  it('сделка — не в проекте маршрута, задача — не в проекте сделки, две живые копии: потери', async () => {
    const base = await openBase('wrong_project', () => {})
    const { run } = await loaded(base)
    expect(await check(base, run)).toEqual({})

    // Маршрут сменили, а сделки остались в прежнем проекте.
    await move(base, 'alpi')
    const wrong = await check(base, run)
    expect(wrong[`deals: ${WRONG_PROJECT}`]).toMatchObject({
      level: 'loss',
      count: 25,
      ids: ['1002', '1004', '1006'],
    })
    // Задачи и заметки там же, где их сделки.
    expect(Object.keys(wrong)).toEqual([`deals: ${WRONG_PROJECT}`])

    // Маршрут прежний, а две сделки перенесли в воронку ALPI в самом Pipedrive.
    await move(base, 'franch')
    for (const id of [1002, 1004]) {
      base.fake.change('deals', id, { pipeline_id: 1, stage_id: 11, update_time: T4 })
    }
    const second = await loaded(base)
    expect([loadFailures(second), loadReviews(second)]).toEqual([[], []])
    await setCopy(base, 'task', 3002, 'alpi', false)
    await setCopy(base, 'task', 3002, 'franch', true)
    await setCopy(base, 'deal', 1004, 'franch', true)
    expect(await check(base, second.run)).toMatchObject({
      [`deals: ${SEVERAL_COPIES}`]: { level: 'loss', count: 1, ids: ['1004'] },
      [`activities: ${WRONG_PROJECT}`]: { level: 'loss', count: 1, ids: ['3002'] },
    })
    // Новая загрузка исправляет и то, и другое.
    const third = await loaded(base)
    expect([loadFailures(third), loadReviews(third)]).toEqual([[], []])
  })

  it('стёртая заметка: отметка об удалении не старше архива — удалил пользователь, старше — без следа', async () => {
    const base = await openBase('old_removed_mark', () => {})
    const { run } = await loaded(base)
    const id = sql`(select entity_id::uuid from external_link
      where entity_type = 'note' and external_id = '4001')`
    await sql`
      update note set deleted_at = now(), deleted_by = (select id from "user" limit 1)
      where id = ${id}
    `.execute(base.owner)
    await sql`delete from note where id = ${id}`.execute(base.owner)
    const notes = async () => {
      const list = (await listsOf(base, run)).find((c) => c.list === 'notes')
      return [list?.skipped[USER_DELETED] ?? 0, list?.missingIds]
    }
    expect(await notes()).toEqual([1, []])
    // Удалили прежнюю версию, а эту загрузка так и не записала.
    await sql`
      update external_link set removed_version = removed_version - interval '1 second'
      where entity_type = 'note' and external_id = '4001'
    `.execute(base.owner)
    expect(await notes()).toEqual([0, ['4001']])
  })

  it('сделку перенёс опрос, а архив старше: она на месте', async () => {
    const base = await openBase('newer_in_crm', () => {})
    const { run } = await loaded(base)
    base.fake.change('deals', 1002, { pipeline_id: 1, stage_id: 11, update_time: T4 })
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    expect(await recordsText(base)).toContain('alpi | deal 1002')
    expect(Object.keys(await check(base, run)).filter((name) => name.startsWith('deals'))).toEqual(
      [],
    )
  })
})

describe('чего в Pipedrive нет, загрузка не придумывает (тикет 35)', () => {
  const LEAD = '5f1d2c3b-0a1b-4c2d-8e3f-000000000035'
  const lost = { status: 'lost', lost_reason: null, lost_time: T3, close_time: T3 }
  /** Сделки 1081–1083, 1085 и лид без персоны, 1083 проиграна без причины; задача 3081 без даты. */
  const withGaps = (state: State) => {
    const none = { person_id: null, products_count: 0 }
    state.deals.set(1081, deal(81, { ...none, status: 'open' }))
    state.deals.set(1082, deal(82, { ...none, status: 'open' }))
    state.deals.set(1083, deal(83, { ...none, ...lost }))
    state.deals.set(1085, deal(85, { ...none, status: 'open' }))
    state.leads.set(LEAD, lead(LEAD, { person_id: null }))
    state.activities.set(3081, {
      ...state.activities.get(3001),
      id: 3081,
      deal_id: 1081,
      due_date: null,
    })
  }
  const gaps = async (base: Base) => {
    const { rows } = await sql<Record<string, unknown>>`
      select l.external_id as id, d.primary_contact_id as contact, d.lost_reason_id as reason
      from deal d join external_link l on l.entity_id = d.id::text
        and l.entity_type in ('deal', 'lead')
      where l.external_id in ('1081', '1082', '1083', '1085', ${LEAD}) order by 1
    `.execute(base.owner)
    return rows
  }
  const taskStart = async (base: Base) => {
    const { rows } = await sql<{ start: string | null }>`
      select t.start_date::text as start from task t join external_link l
        on l.entity_id = t.id::text and l.entity_type = 'task' where l.external_id = '3081'
    `.execute(base.owner)
    return rows.map((row) => row.start)
  }
  const EMPTY = ['1081', '1082', '1083', '1085', LEAD].map((id) => ({
    id,
    contact: null,
    reason: null,
  }))
  const project = (base: Base, code: string) => base.projects.find((p) => p.code === code)?.id ?? ''

  it('чистая база: сделки и лид без контакта, задача без даты; «без следа» — 0; повтор, опрос и сверка ничего не меняют', async () => {
    const base = await openBase('gaps', withGaps)
    const since = new Date()
    const first = await loaded(base)
    expect([loadFailures(first), loadReviews(first)]).toEqual([[], []])
    expect(loadSummary(first).join('\n')).not.toContain(STUB_LEFT)
    expect(first.checks.map((c) => [c.list, c.missing])).toEqual(
      first.checks.map((c) => [c.list, 0]),
    )
    expect(await gaps(base)).toEqual(EMPTY)
    expect(await taskStart(base)).toEqual([null])

    // Время последнего просмотра проблемы и состояние опроса — не данные CRM.
    const content = async () => {
      const {
        pipedrive_issue: _,
        pipedrive_cursor: __,
        ...rest
      } = await dbContent(base.owner, since)
      return rest
    }
    const before = await content()
    const second = await loaded(base)
    for (const { name, result } of second.entities) {
      if (!['contact', 'deal', 'lead', 'task'].includes(name)) continue
      expect(Object.keys(result.outcomes), name).toEqual(['unchanged'])
    }
    expect(await content()).toEqual(before)
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    expect((await runReconcile(syncOptions(base))).status).toBe('done')
    expect(await content()).toEqual(before)
  })

  it('пробная база прежней загрузки: придуманное снято, правленая заглушка цела, она и ничья названы; обрыв и продолжение — то же', async () => {
    const base = await openBase('old_trial', withGaps)
    await loaded(base)
    const [alpi, franch] = [project(base, 'alpi'), project(base, 'franch')]
    const untouched = await oldStub(base.owner, alpi, 1081)
    const kept = await oldStub(base.owner, franch, 1082)
    const { id: user } = await base.owner
      .selectFrom('user')
      .select('id')
      .limit(1)
      .executeTakeFirstOrThrow()
    await base.owner
      .insertInto('note')
      .values({ project_id: franch, contact_id: kept, text: 'Дзвонила', author_id: user })
      .execute()
    await oldNoReason(base.owner, alpi, 1083)
    // Сделке 1085 заглушку сняли в CRM: она живая, нетронутая и ничья.
    const orphan = await oldStub(base.owner, alpi, 1085)
    await base.owner
      .updateTable('deal')
      .set({ primary_contact_id: null })
      .where('primary_contact_id', '=', orphan)
      .execute()
    await sql`
      update task set start_date = '2025-03-01', end_date = '2025-03-01'
      where id = (select entity_id::uuid from external_link
        where entity_type = 'task' and external_id = '3081')
    `.execute(base.owner)

    // Сделка 1084 — новая: обрыв на ней, когда прежние три уже записаны.
    base.fake.state.deals.set(1084, deal(84, { status: 'open', person_id: 901 }))
    const goOn = await stopAt(base, 'deal', 1084)
    expect(await load(base)).toBeNull()
    await goOn()
    const result = await loaded(base)
    expect(result.resumed).toBe(true)
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    // Порядок проектов — по их случайным id.
    const named = new RegExp(`deals: ${STUB_LEFT} — 2 \\(id (1082, 1085|1085, 1082)\\)`)
    expect(loadSummary(result).join('\n')).toMatch(named)
    const cleaned = EMPTY.map((row) => (row.id === '1082' ? { ...row, contact: kept } : row))
    const check = async () => {
      expect(await gaps(base)).toEqual(cleaned)
      expect(await taskStart(base)).toEqual([null])
      const stubs = await base.owner
        .selectFrom('contact')
        .select(['id', 'deleted_at'])
        .where('id', 'in', [untouched, kept])
        .execute()
      expect(stubs.find((c) => c.id === untouched)?.deleted_at).not.toBeNull()
      expect(stubs.find((c) => c.id === kept)?.deleted_at).toBeNull()
    }
    await check()
    // Повтор ничего не меняет и называет её снова.
    expect(loadSummary(await loaded(base)).join('\n')).toMatch(named)
    await check()
  })
})

describe('конец загрузки', () => {
  it('итог сохраняется до сброса состояния: прерванный между ними отдаётся ещё раз с теми же ошибками', async () => {
    const base = await openBase('report_first', (state) => {
      state.deals.set(1060, deal(60, { person_id: 901, add_time: null, update_time: null }))
    })
    const seen: string[][] = []
    const report = async (result: Parameters<typeof loadFailures>[0]) => {
      seen.push(loadFailures(result))
      if (seen.length === 1) throw new Error('обрыв теста')
    }
    expect(await load(base, { report })).toBeNull()
    const again = await loaded(base, { report })
    expect(again.resumed).toBe(true)
    expect(seen[0]).toEqual([expect.stringMatching(/^Не записано записей: [12] /)])
    expect(seen[1]).toEqual(seen[0])
    expect((await loaded(base)).resumed).toBe(false)
  })

  it('сделка, дочитанная досвязыванием, — с товарами и причиной проигрыша, которых в списках не было', async () => {
    const late = { status: 'lost', lost_reason: 'Своя причина', lost_time: T3, close_time: T3 }
    const base = await openBase('late_deal', (state) => {
      state.byId.set('deals/1099', deal(99, { ...late, person_id: 901, products_count: 1 }))
      state.dealProducts.set(7099, { ...state.dealProducts.get(7001), id: 7099, deal_id: 1099 })
      state.activities.set(3099, { ...state.activities.get(3001), id: 3099, deal_id: 1099 })
    })
    const result = await loaded(base)
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    expect(await recordsText(base)).toContain('task 3099 | сделка: deal 1099')
    const { rows } = await sql<{ reason: string; lines: number }>`
      select r.name as reason,
        (select count(*)::int from deal_product p where p.deal_id = d.id) as lines
      from deal d join lost_reason r on r.id = d.lost_reason_id
      join external_link l on l.entity_type = 'deal' and l.entity_id = d.id::text
      where l.external_id = '1099'
    `.execute(base.owner)
    expect(rows).toEqual([{ reason: 'Своя причина', lines: 1 }])
  })
})
