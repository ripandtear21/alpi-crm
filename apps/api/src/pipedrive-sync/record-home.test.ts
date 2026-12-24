import { withProject } from '@alpi/db'
import {
  CompiledQuery,
  type KyselyPlugin,
  PostgresQueryCompiler,
  type RootOperationNode,
  sql,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import { homeProjects, type PartyEntity } from './contacts.ts'
import { INCOMPLETE_LIST, LIST_ENTITY } from './issues.ts'
import { person } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile, SUSPICIOUS_GONE } from './reconcile.ts'
import { lead } from './sync-fake.ts'
import {
  type Base,
  load,
  loadBench,
  openBase,
  type State,
  syncOptions,
} from './testing/load-bench.ts'

// Проект задачи и заметки без сделки (тикет crm-pipedrive-sync/37): загрузка, опрос и ночная сверка
// выбирают один и тот же. Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные.

loadBench()

/** Прочие персоны фейка: нечётные — со сделками ALPI, чётные — «Франча». */
interface Case {
  title: string
  person?: number
  organization?: number
  home: 'alpi' | 'franch'
}
const CASES: Case[] = [
  { title: 'сделки только во «Франче», копия в ALPI — ради лида', person: 916, home: 'franch' },
  { title: 'то же, копия — ради участия в чужой сделке', person: 914, home: 'franch' },
  { title: 'свои сделки в обоих проектах', person: 911, home: 'alpi' },
  { title: 'сделок нет, только лид', person: 931, home: 'alpi' },
  // Человек без своих сделок — в проекте по умолчанию (В8), копия во «Франче» — ради участия.
  { title: 'сделок нет, только участие во «Франче»', person: 932, home: 'alpi' },
  { title: 'сделок нет, участие в обоих проектах', person: 933, home: 'alpi' },
  { title: 'организация: её люди — «Франча», у одного лид', organization: 806, home: 'franch' },
  { title: 'организация: сделка «Франча» и человек без сделок', organization: 807, home: 'alpi' },
  { title: 'организация: сделок нет, только лид', organization: 808, home: 'alpi' },
]
/** Ответственный задач и заметок «Франча»: своих сделок у него нет, участие в проекте даёт только запись. */
const OWNER = 603
const taskOf = (i: number) => 3900 + i
const noteOf = (i: number) => 4900 + i

function records(state: State) {
  const deal = (id: number, of: number, extra: Record<string, unknown>) =>
    state.deals.set(id, { ...state.deals.get(of), products_count: 0, ...extra, id })
  const putLead = (n: number, extra: Record<string, unknown>) => {
    const id = `5f1d2c3b-0a1b-4c2d-8e3f-000000000${n}`
    state.leads.set(id, lead(id, extra))
  }
  for (const id of [806, 807, 808]) {
    state.organizations.set(id, { ...state.organizations.get(805), id, name: `Організація ${id}` })
  }
  for (const id of [931, 932, 933]) state.persons.set(id, person(id))
  state.persons.set(934, person(934, { org_id: 807 }))
  for (const id of [918, 920]) state.persons.set(id, person(id, { org_id: 806 }))
  // Опрос спрашивает изменённые с последней версии. Она — у посторонних сделки и персоны, поэтому прочих
  // сделок и персон опрос не видит: судить по выборке ему нельзя.
  const newest = '2025-06-01T08:00:00Z'
  state.deals.set(1050, { ...state.deals.get(1050), update_time: newest })
  state.persons.set(930, { ...state.persons.get(930), update_time: newest })
  // 1002 — сделка «Франча», 1011 — ALPI.
  deal(1911, 1002, { person_id: 911 })
  deal(1907, 1002, { person_id: null, org_id: 807 })
  state.participants.set(1011, [911, 914, 933])
  state.participants.set(1012, [912, 932, 933])
  putLead(916, { person_id: 916 })
  putLead(931, { person_id: 931 })
  putLead(918, { person_id: 918 })
  putLead(808, { person_id: null, organization_id: 808 })
  for (const [i, { person: who, organization, home }] of CASES.entries()) {
    const owner = home === 'franch' ? OWNER : 601
    const of = { deal_id: null, person_id: who ?? null, org_id: organization ?? null }
    const participants = who ? [{ person_id: who, primary: true }] : []
    const task = { ...state.activities.get(3001), ...of, participants }
    state.activities.set(taskOf(i), { ...task, id: taskOf(i), owner_id: owner })
    state.notes.set(noteOf(i), { ...state.notes.get(4011), ...of, id: noteOf(i), user_id: owner })
  }
}

/** Проекты живых копий задачи и заметки. */
async function places(base: Base, task: number, note: number): Promise<string> {
  const { rows } = await sql<{ line: string }>`
    select concat_ws(' ', l.entity_type, p.code) as line
    from external_link l join project p on p.id = l.project_id
    left join task t on t.id::text = l.entity_id left join note n on n.id::text = l.entity_id
    where (l.entity_type, l.external_id) in (('task', ${String(task)}), ('note', ${String(note)}))
      and coalesce(t.id, n.id) is not null and coalesce(t.deleted_at, n.deleted_at) is null
    order by 1
  `.execute(base.owner)
  return rows.map((row) => row.line).join(', ')
}
const at = (code: string) => `note ${code}, task ${code}`

/** Правка задачи и заметки в Pipedrive в день `day`. */
function edit(base: Base, task: number, note: number, day: number) {
  const date = `2026-01-${day}`
  base.fake.change('activities', task, {
    update_time: `${date}T10:00:00Z`,
    subject: `Правка ${day}`,
  })
  base.fake.change('notes', note, {
    update_time: `${date} 10:00:00`,
    content: `<p>Правка ${day}</p>`,
  })
}
const reconcile = (base: Base) => runReconcile(syncOptions(base))
const poll = (base: Base) => runPoll(syncOptions(base))

/** Где задача и заметка каждого случая. */
async function all(base: Base) {
  const lines: string[] = []
  for (const [i, { title }] of CASES.entries()) {
    lines.push(`${title}: ${await places(base, taskOf(i), noteOf(i))}`)
  }
  return lines
}
const expected = CASES.map(({ title, home }) => `${title}: ${at(home)}`)
/** Pipedrive не отдаёт запись списком, а по id отдаёт. */
function unlist(base: Base, kind: 'deals' | 'persons', id: number) {
  const { state } = base.fake
  state.byId.set(`${kind}/${id}`, { ...state[kind].get(id) })
  state[kind].delete(id)
}
/** Проекты, где участвует `OWNER`, действующие воронки и копии организаций. */
async function around(base: Base) {
  const { rows } = await sql<{ line: string }>`
    select 'участник ' || p.code as line from external_link l
      join project_member m on m.user_id = l.entity_id join project p on p.id = m.project_id
    where l.entity_type = 'user' and l.external_id = ${String(OWNER)}
    union select 'воронка ' || w.name from pipeline w where w.archived_at is null
    union select concat_ws(' ', 'организация', l.external_id, p.code) from external_link l
      join project p on p.id = l.project_id where l.entity_type = 'organization'
    order by 1
  `.execute(base.owner)
  return rows.map((row) => row.line)
}

/** Проекты, где участвует `OWNER`. */
const memberships = async (base: Base) =>
  (await around(base)).filter((line) => line.startsWith('участник'))
/** Проекты копий контактов `ids` и организации `organization`. */
async function clients(base: Base, ids: number[], organization: number) {
  const { rows } = await sql<{ line: string }>`
    select concat_ws(' ', l.entity_type, l.external_id, p.code) as line
    from external_link l join project p on p.id = l.project_id
    where (l.entity_type = 'contact' and l.external_id = any(${ids.map(String)}))
      or (l.entity_type = 'organization' and l.external_id = ${String(organization)})
    order by 1
  `.execute(base.owner)
  return rows.map((row) => row.line)
}
/** Задача `task` и заметка `note` (ответственный — `owner`) на персоне или организации `of`. */
function putRecords(
  { activities, notes }: State,
  [task, note]: readonly [number, number],
  of: { person_id: number | null; org_id: number | null },
  owner = OWNER,
) {
  const participants = of.person_id ? [{ person_id: of.person_id, primary: true }] : []
  const on = { ...of, deal_id: null }
  activities.set(task, { ...activities.get(3001), ...on, id: task, owner_id: owner, participants })
  notes.set(note, { ...notes.get(4011), ...on, id: note, user_id: owner })
}
/** id лида персоны `who`. */
const leadOf = (who: number) => `5f1d2c3b-0a1b-4c2d-8e3f-000000000${who}`
/** Ещё `count` сделок ALPI с номерами от 2000. */
function manyDeals(deals: State['deals'], count: number) {
  for (let id = 2000; id < 2000 + count; id++) {
    deals.set(id, { ...deals.get(1003), id, products_count: 0 })
  }
}
/** Номера живых сделок и лидов в CRM. */
async function liveIds(base: Base, type: 'deal' | 'lead') {
  const { rows } = await sql<{ id: string }>`
    select l.external_id as id from external_link l join deal d on d.id::text = l.entity_id
    where l.entity_type = ${type} and d.deleted_at is null order by 1
  `.execute(base.owner)
  return rows.map((row) => row.id)
}
const liveDeals = (base: Base) => liveIds(base, 'deal')
const leadsOf = (base: Base) => liveIds(base, 'lead')
/** Отложенные до полного списка контакты и организации — и их задачи и заметки. */
async function waiting(base: Base) {
  const { rows } = await sql<{ line: string }>`
    select concat_ws(' ', entity, pipedrive_id) as line from pipedrive_issue
    where code = 'PENDING_LINK' and project_id is null and resolved_at is null order by 1
  `.execute(base.owner)
  return rows.map((row) => row.line)
}
/** Сколько записей не пришло в списках: число для экрана администратора. */
async function missing(base: Base) {
  const { rows } = await sql<{ state: unknown }>`
    select backfill_state as state from pipedrive_cursor where entity = ${LIST_ENTITY}
  `.execute(base.owner)
  return rows[0]?.state
}

/** Открыта ли проблема неполного списка. */
async function incomplete(base: Base) {
  const { rows } = await sql<{ pipedrive_id: string }>`
    select pipedrive_id from pipedrive_issue where code = ${INCOMPLETE_LIST} and resolved_at is null
  `.execute(base.owner)
  return rows.map((row) => row.pipedrive_id)
}

describe('проект задачи и заметки без сделки', () => {
  it('загрузка, опрос и сверка выбирают один', async () => {
    const base = await openBase('home_cases', records)
    await load(base)
    expect(await all(base), 'загрузка').toEqual(expected)
    for (const i of CASES.keys()) edit(base, taskOf(i), noteOf(i), 11)
    await poll(base)
    expect(await all(base), 'опрос').toEqual(expected)
    for (const i of CASES.keys()) edit(base, taskOf(i), noteOf(i), 12)
    await reconcile(base)
    expect(await all(base), 'сверка').toEqual(expected)
    const { rows } = await sql<{ n: number }>`
      select (select count(*) from task where subject = 'Правка 12')::int
        + (select count(*) from note where text like '%Правка 12%')::int as n
    `.execute(base.owner)
    expect(rows[0]?.n, 'правки записаны').toBe(CASES.length * 2)
  })

  it('CRM не приняла сделки «Франча» — загрузка и сверка судят по Pipedrive, опрос ничего не переносит: ALPI не достаётся ничего', async () => {
    const TASKS = [3990, 3991]
    const NOTES = [4990, 4991]
    const LEADS = [940, 941].map((n) => `5f1d2c3b-0a1b-4c2d-8e3f-000000000${n}`)
    const raws = (extra: Record<string, unknown>) => [
      lead(LEADS[0] ?? '', { person_id: 940, owner_id: OWNER, ...extra }),
      lead(LEADS[1] ?? '', { person_id: null, organization_id: 809, owner_id: OWNER, ...extra }),
    ]
    const base = await openBase('home_blocked', (state) => {
      const { deals, activities, notes, persons, organizations } = state
      organizations.set(809, { ...organizations.get(805), id: 809, name: 'Організація 809' })
      persons.set(940, person(940))
      // Своих сделок нет, участник во «Франче»: дом — ALPI.
      persons.set(942, person(942))
      state.participants.set(1012, [912, 942])
      // Валюты ZZZ CRM не знает: сделки остаются в проблемах.
      const blocked = { ...deals.get(1002), currency: 'ZZZ', products_count: 0 }
      deals.set(1940, { ...blocked, id: 1940, person_id: 940, org_id: null })
      deals.set(1941, { ...blocked, id: 1941, person_id: null, org_id: 809 })
      const on = [
        { deal_id: null, person_id: 940, org_id: null },
        { deal_id: null, person_id: null, org_id: 809 },
      ]
      for (const [i, of] of on.entries()) {
        const participants = of.person_id ? [{ person_id: of.person_id, primary: true }] : []
        const id = TASKS[i] ?? 0
        activities.set(id, { ...activities.get(3001), ...of, id, owner_id: OWNER, participants })
        const note = NOTES[i] ?? 0
        notes.set(note, { ...notes.get(4011), ...of, id: note, user_id: OWNER })
      }
      for (const raw of raws({})) state.leads.set(String(raw.id), raw)
    })
    const found = async () => {
      const { rows } = await sql<{ line: string }>`
        select concat_ws(' ', l.external_id, d.owner_id) as line from external_link l
          join deal d on d.id::text = l.entity_id where l.external_id like '5f1d2c3b%'
        union select 'участник ' || p.code from external_link l
          join project_member m on m.user_id = l.entity_id join project p on p.id = m.project_id
          where l.entity_type = 'user' and l.external_id = ${String(OWNER)}
        order by 1
      `.execute(base.owner)
      const lines = rows.map((row) => row.line)
      for (const [i, task] of TASKS.entries()) {
        lines.push(await places(base, task, NOTES[i] ?? 0))
      }
      return lines
    }
    // Лиды — без ответственного: участие он получает только там, где его задачи и заметки.
    const right = [...LEADS, 'участник franch', at('franch'), at('franch')]
    await load(base)
    expect(await found(), 'загрузка').toEqual(right)

    // Опрос сделок «Франча» не видит: записанное остаётся, новое ждёт ночи.
    const TIME = '2026-01-10T10:00:00Z'
    const { activities, notes, leads } = base.fake.state
    for (const [i, task] of TASKS.entries()) edit(base, task, NOTES[i] ?? 0, 10)
    for (const raw of raws({ update_time: TIME })) leads.set(String(raw.id), raw)
    activities.set(3992, { ...activities.get(3990), id: 3992, update_time: TIME })
    notes.set(4992, { ...notes.get(4990), id: 4992, update_time: '2026-01-10 10:00:00' })
    const local = `${LEADS[0]?.slice(0, -1)}2`
    leads.set(local, lead(local, { person_id: 942, owner_id: OWNER, update_time: TIME }))
    await poll(base)
    expect(await found(), 'опрос').toEqual([...LEADS, local, ...right.slice(2)])
    expect(await places(base, 3992, 4992)).toBe('')
    const { rows: edited } = await sql<{ n: number }>`
      select (select count(*) from task where subject = 'Правка 10')::int
        + (select count(*) from note where text like '%Правка 10%')::int as n
    `.execute(base.owner)
    expect(edited[0]?.n, 'правки записаны').toBe(4)
    leads.delete(local)

    for (const [i, task] of TASKS.entries()) edit(base, task, NOTES[i] ?? 0, 11)
    for (const raw of raws({ update_time: '2026-01-11T10:00:00Z' })) {
      base.fake.state.leads.set(String(raw.id), raw)
    }
    await reconcile(base)
    expect(await found(), 'сверка').toEqual([...LEADS, local, ...right.slice(2)])
    expect(await places(base, 3992, 4992), 'новые дождались').toBe(at('franch'))
    // Лид того, чей дом — ALPI, получает ответственного ночью, и только тогда тот — участник ALPI.
    leads.set(local, lead(local, { person_id: 942, owner_id: OWNER, update_time: TIME }))
    await reconcile(base)
    const lines = await found()
    expect(lines.filter((line) => line.startsWith('участник'))).toEqual([
      'участник alpi',
      'участник franch',
    ])
    expect(lines.filter((line) => line.startsWith(local))[0]).toMatch(/ \S+$/)
  })

  it('сделка «Франча» принята, а сделку ALPI CRM не приняла — опрос не уводит записи ALPI во «Франч»', async () => {
    const parties = [
      { person_id: 950, org_id: null },
      { person_id: null, org_id: 850 },
    ]
    const old = [
      [3995, 4995],
      [3996, 4996],
    ] as const
    const fresh = [
      [3997, 4997],
      [3998, 4998],
    ] as const
    const base = await openBase('home_half', (state) => {
      const { deals, persons, organizations } = state
      organizations.set(850, { ...organizations.get(805), id: 850, name: 'Організація 850' })
      persons.set(950, person(950))
      for (const [i, of] of parties.entries()) {
        const own = { ...of, products_count: 0 }
        deals.set(1950 + i, { ...deals.get(1002), ...own, id: 1950 + i })
        deals.set(1952 + i, { ...deals.get(1011), ...own, id: 1952 + i, currency: 'ZZZ' })
        putRecords(state, old[i] ?? [0, 0], of)
      }
    })
    const found = async (ids: readonly (readonly [number, number])[]) => {
      const lines: string[] = []
      for (const [task, note] of ids) lines.push(await places(base, task, note))
      return lines
    }
    await load(base)
    expect(await found(old), 'загрузка').toEqual([at('alpi'), at('alpi')])
    expect(await memberships(base)).toEqual(['участник alpi'])

    // Опрос видит в CRM только сделку «Франча»: записанное остаётся, новое ждёт ночи.
    for (const [i, of] of parties.entries()) putRecords(base.fake.state, fresh[i] ?? [0, 0], of)
    for (const [task, note] of [...old, ...fresh]) edit(base, task, note, 10)
    await poll(base)
    expect.soft(await found(old), 'опрос').toEqual([at('alpi'), at('alpi')])
    expect.soft(await memberships(base)).toEqual(['участник alpi'])
    expect.soft(await found(fresh), 'новые ждут').toEqual(['', ''])

    for (const [task, note] of old) edit(base, task, note, 11)
    await reconcile(base)
    expect(await found([...old, ...fresh]), 'сверка').toEqual(Array(4).fill(at('alpi')))
    expect(await memberships(base)).toEqual(['участник alpi'])
  })

  it.each([
    ['сверка', 'home_new'],
    ['повторная загрузка', 'home_new_load'],
  ])(
    '%s: список сделок не пришёл — новый клиент ждёт, а записи прежних пишутся как обычно',
    async (who, name) => {
      const base = await openBase(name, ({ deals, persons, leads }) => {
        persons.set(961, person(961))
        // Клиент «Франча», копия в ALPI — ради лида.
        leads.set(leadOf(904), lead(leadOf(904), { person_id: 904 }))
        manyDeals(deals, SUSPICIOUS_GONE)
      })
      await load(base)
      expect(await memberships(base)).toEqual([])
      const again = async () => {
        if (who === 'сверка') await reconcile(base)
        else expect(await load(base)).not.toBeNull()
      }

      // Новые человек 960, организация 860 и человек 962 с лидом; прежние — клиент ALPI 961 с лидом и клиент
      // «Франча» 904. У всех, кроме 904, — новая сделка «Франча», и ни одной сделки Pipedrive в списке не отдал.
      const { state } = base.fake
      const { deals, persons, organizations, leads, byId } = state
      for (const id of [960, 962]) persons.set(id, person(id, { owner_id: OWNER }))
      organizations.set(860, { ...organizations.get(805), id: 860, owner_id: OWNER })
      const parties = [
        { person_id: 960, org_id: null },
        { person_id: null, org_id: 860 },
        { person_id: 962, org_id: null },
        { person_id: 961, org_id: null },
        { person_id: 904, org_id: null },
      ]
      for (const [i, of] of parties.entries()) {
        if (i < 4)
          deals.set(1960 + i, { ...deals.get(1002), ...of, products_count: 0, id: 1960 + i })
        // Участие ответственному новых клиентов дала бы любая их запись, попавшая в проект.
        putRecords(state, [3960 + i, 4960 + i], of, i < 3 ? OWNER : 601)
      }
      leads.set(leadOf(961), lead(leadOf(961), { person_id: 961 }))
      leads.set(leadOf(962), lead(leadOf(962), { person_id: 962, owner_id: OWNER }))
      for (const id of [...deals.keys()]) unlist(base, 'deals', id)
      const found = async () => {
        const lines = await clients(base, [960, 961, 962], 860)
        for (const i of parties.keys()) lines.push(await places(base, 3960 + i, 4960 + i))
        return [...lines, ...(await leadsOf(base)), ...(await memberships(base))]
      }
      const known = [at('alpi'), at('franch'), leadOf(904), leadOf(961)]
      const partial = ['contact 961 alpi', '', '', '', ...known]

      await again()
      expect(await incomplete(base)).toEqual(['deals'])
      expect(await missing(base)).toEqual({ deals: 50 + SUSPICIOUS_GONE })
      expect
        .soft(await waiting(base))
        .toEqual([
          ...[3960, 3961, 3962].map((id) => `activity ${id}`),
          ...[4960, 4961, 4962].map((id) => `note ${id}`),
          'organization 860',
          'person 960',
          'person 962',
        ])
      expect.soft(await found(), 'список неполный').toEqual(partial)

      // Опрос не пишет того, что отложено до полного списка.
      const later = { update_time: '2026-01-12T10:00:00Z' }
      base.fake.change('persons', 960, later)
      base.fake.change('organizations', 860, later)
      for (const i of parties.keys()) edit(base, 3960 + i, 4960 + i, 12)
      await poll(base)
      expect.soft(await found(), 'опрос').toEqual(partial)

      for (const [key, raw] of byId) if (key.startsWith('deals/')) deals.set(Number(raw.id), raw)
      for (const i of parties.keys()) edit(base, 3960 + i, 4960 + i, 13)
      await again()
      expect(await incomplete(base)).toEqual([])
      expect(await waiting(base)).toEqual([])
      expect(await found(), 'список полный').toEqual([
        'contact 960 franch',
        'contact 961 alpi',
        'contact 961 franch',
        'contact 962 alpi',
        'contact 962 franch',
        'organization 860 franch',
        ...Array(5).fill(at('franch')),
        ...[904, 961, 962].map(leadOf),
        'участник franch',
      ])
    },
    240_000,
  )

  it.each([
    ['сверка', 'home_refused'],
    ['повторная загрузка', 'home_refused_load'],
  ])(
    '%s: одну живую сделку Pipedrive не отдаёт ни в списке, ни по id — остальное приходит в первую же ночь',
    async (who, name) => {
      const base = await openBase(name, (state) => {
        records(state)
        // У 916, клиента «Франча» с копией в ALPI ради лида, остаётся одна сделка — 1016.
        state.deals.delete(1046)
      })
      await load(base)
      const before = await around(base)
      const { state } = base.fake
      state.deals.delete(1016)
      base.fake.failPath = '/api/v2/deals/1016'
      // Новый человек без сделок и новые записи: клиента ALPI с принятой сделкой, самого 916 и новичка.
      state.persons.set(960, person(960))
      putRecords(state, [3960, 4960], { person_id: 913, org_id: null }, 601)
      putRecords(state, [3961, 4961], { person_id: 916, org_id: null })
      putRecords(state, [3962, 4962], { person_id: 960, org_id: null }, 601)
      for (const night of ['первая ночь', 'вторая ночь']) {
        if (who === 'сверка') {
          const { failed } = await reconcile(base)
          expect(failed).toContainEqual({ entity: 'deal', id: 1016, code: 'HTTP_500' })
        } else expect(await load(base)).not.toBeNull()
        expect(await incomplete(base), night).toEqual([])
        expect(await waiting(base), night).toEqual([])
        const found = await clients(base, [960], 0)
        for (const i of [0, 1, 2]) found.push(await places(base, 3960 + i, 4960 + i))
        const right = ['contact 960 alpi', at('alpi'), at('franch'), at('alpi')]
        expect(found, night).toEqual(right)
        // Ни новых участников, ни воронок в архиве; сама сделка жива.
        expect(await around(base), night).toEqual(before)
        expect(await liveDeals(base), night).toContain('1016')
      }
    },
    240_000,
  )

  it('массовое удаление: без подтверждения ничего не удаляется, с ним в корзину уходят только те, кого нет по id', async () => {
    const GONE = SUSPICIOUS_GONE + 1
    const base = await openBase('home_confirmed', ({ deals }) => manyDeals(deals, GONE))
    await load(base)
    const { state } = base.fake
    for (let i = 0; i < GONE; i++) base.fake.remove('deals', 2000 + i)
    unlist(base, 'deals', 1002)
    state.persons.set(960, person(960, { owner_id: OWNER }))
    state.organizations.set(860, { ...state.organizations.get(805), id: 860, owner_id: OWNER })
    putRecords(state, [3960, 4960], { person_id: 960, org_id: null })
    putRecords(state, [3961, 4961], { person_id: null, org_id: 860 })
    const trashed = ({ entities }: Awaited<ReturnType<typeof reconcile>>) =>
      entities.find((entry) => entry.name === 'deal')?.gone.trashed

    for (const night of ['первая ночь', 'вторая ночь']) {
      expect(trashed(await reconcile(base)), night).toBe(0)
      expect(await liveDeals(base), night).toHaveLength(50 + GONE)
      expect(await incomplete(base), night).toEqual(['deals'])
      expect(await missing(base), night).toEqual({ deals: GONE + 1 })
      expect(await waiting(base), night).toEqual([
        ...[3960, 3961].map((id) => `activity ${id}`),
        ...[4960, 4961].map((id) => `note ${id}`),
        'organization 860',
        'person 960',
      ])
      expect(await memberships(base), night).toEqual([])
    }

    base.fake.mark()
    const confirmed = await runReconcile({ ...syncOptions(base), confirmDeletions: true })
    const asked = base.fake.paths().filter((path) => /^\/api\/v2\/deals\/\d+$/.test(path))
    expect(asked, 'по id прочитана каждая и один раз').toHaveLength(GONE + 1)
    expect(trashed(confirmed)).toBe(GONE)
    expect(await incomplete(base)).toEqual([])
    expect(await waiting(base)).toEqual([])
    const found = await clients(base, [960], 860)
    for (const i of [0, 1]) found.push(await places(base, 3960 + i, 4960 + i))
    expect(found, 'ждавшие пришли').toEqual([
      'contact 960 alpi',
      'organization 860 alpi',
      at('alpi'),
      at('alpi'),
    ])
    // Клиент без единой сделки — в проекте по умолчанию, и его ответственный — участник там, больше нигде.
    expect(await memberships(base)).toEqual(['участник alpi'])

    await reconcile(base)
    const live = await liveDeals(base)
    expect(live, 'живая по id осталась').toContain('1002')
    expect(live).toHaveLength(50)
    expect(await incomplete(base)).toEqual([])
  }, 240_000)

  it.each(
    [
      ['посторонняя сделка исчезла', 'home_gone'],
      ['сделки и людей «Франча» отдали только по id', 'home_unlisted'],
      ['одну из них не отдали и по id', 'home_unread'],
      ['список сделок пришёл пустым', 'home_empty'],
    ].flatMap(([what, name]) => [
      ['сверка', what, name],
      ['повторная загрузка', what, name],
    ]) as [string, string, string][],
  )(
    '%s: %s — задачи, заметки и воронки остаются на месте',
    async (who, _, name) => {
      const again = who !== 'сверка'
      const base = await openBase(again ? `${name}_load` : name, (state) => {
        records(state)
        // У 916 остаётся одна сделка — непрочитанная 1016.
        if (name === 'home_unread') state.deals.delete(1046)
        if (name === 'home_empty') manyDeals(state.deals, SUSPICIOUS_GONE)
      })
      await load(base)
      const before = await around(base)
      expect(before.filter((line) => line.startsWith('участник'))).toEqual(['участник franch'])
      if (name === 'home_gone') base.fake.remove('deals', 1049)
      else if (name === 'home_empty') {
        for (const id of [...base.fake.state.deals.keys()]) unlist(base, 'deals', id)
      } else {
        for (const id of [1016, 1046, 1014, 1044, 1018, 1048]) {
          if (base.fake.state.deals.has(id)) unlist(base, 'deals', id)
        }
        for (const id of [918, 920]) unlist(base, 'persons', id)
        if (name === 'home_unread') base.fake.failPath = '/api/v2/deals/1016'
      }
      for (const day of [11, 12]) {
        for (const i of CASES.keys()) edit(base, taskOf(i), noteOf(i), day)
        base.fake.mark()
        if (again) expect(await load(base)).not.toBeNull()
        else await reconcile(base)
        if (name === 'home_gone') {
          // По id пропавшую читают один раз, а после удаления — ни разу; загрузка не удаляет.
          const asked = base.fake.paths().filter((path) => path === '/api/v2/deals/1049')
          expect(asked).toHaveLength(day === 11 || again ? 1 : 0)
        }
        expect(await all(base)).toEqual(expected)
        expect(await around(base)).toEqual(before)
        // Одна непрочитанная сделка неполным список не делает.
        expect(await incomplete(base)).toEqual(name === 'home_empty' ? ['deals'] : [])
      }
    },
    240_000,
  )

  it.each([
    ['удалили', 'home_deleted'],
    ['перенесли в воронку ALPI', 'home_moved'],
  ])(
    'последнюю сделку «Франча» %s — задача и заметка переходят один раз и остаются',
    async (what, name) => {
      const [task, note] = [taskOf(0), noteOf(0)]
      const base = await openBase(name, (state) => {
        records(state)
        // У 916 остаётся одна сделка — 1016.
        state.deals.delete(1046)
      })
      await load(base)
      expect(await places(base, task, note)).toBe(at('franch'))
      if (what === 'удалили') base.fake.remove('deals', 1016)
      else {
        base.fake.change('deals', 1016, {
          update_time: '2026-01-11T09:00:00Z',
          pipeline_id: 1,
          stage_id: 11,
        })
      }
      const seen: string[] = []
      const look = async () => seen.push(await places(base, task, note))
      for (let day = 12; day < 16; day++) {
        edit(base, task, note, day)
        await poll(base)
        await look()
        edit(base, task, note, day + 10)
        await reconcile(base)
        await look()
      }
      // Каждая правка доходит туда же, где запись была после прошлой: возврата во «Франч» нет.
      const moves = seen.filter((place, i) => place !== (seen[i - 1] ?? at('franch')))
      expect(moves).toEqual([at('alpi')])
      expect(seen.at(-1)).toBe(at('alpi'))
    },
  )

  it('у одного из людей организации удалили сделку «Франча» — в ALPI, где её людей нет, организация и её записи не попадают', async () => {
    // У 862 есть и лид: её копия в ALPI — только ради него.
    const people = [961, 962, 963, 964]
    const orgOf = (i: number) => (i < 2 ? 861 : 862)
    const base = await openBase('home_idle', (state) => {
      for (const id of [861, 862]) {
        state.organizations.set(id, { ...state.organizations.get(805), id, owner_id: OWNER })
      }
      state.leads.set(
        leadOf(862),
        lead(leadOf(862), { person_id: null, organization_id: 862, owner_id: 601 }),
      )
      for (const [i, id] of people.entries()) {
        state.persons.set(id, person(id, { org_id: orgOf(i) }))
        const raw = { ...state.deals.get(1002), products_count: 0, person_id: id, org_id: null }
        state.deals.set(1961 + i, { ...raw, id: 1961 + i })
      }
    })
    await load(base)
    const copies = [
      ...people.map((id) => `contact ${id} franch`),
      'organization 861 franch',
      'organization 862 alpi',
      'organization 862 franch',
    ]
    const found = async () => [
      ...(await clients(base, people, 861)),
      ...(await clients(base, [], 862)),
    ]
    expect(await found()).toEqual(copies)
    expect(await memberships(base)).toEqual([])

    for (const id of [1962, 1964]) base.fake.remove('deals', id)
    await reconcile(base)
    expect((await liveDeals(base)).filter((id) => id > '1960')).toEqual(['1961', '1963'])
    expect.soft(await found(), 'сверка').toEqual(copies)

    const fresh = [
      [3961, 4961, 861],
      [3962, 4962, 862],
    ] as const
    for (const [task, note, organization] of fresh) {
      putRecords(base.fake.state, [task, note], { person_id: null, org_id: organization })
    }
    const change = (day: number) => {
      for (const [task, note, organization] of fresh) {
        edit(base, task, note, day)
        base.fake.change('organizations', organization, {
          update_time: `2026-01-${day}T10:00:00Z`,
        })
      }
    }
    const homes = () => Promise.all(fresh.map(([task, note]) => places(base, task, note)))
    change(12)
    await poll(base)
    expect.soft(await homes(), 'опрос').toEqual([at('franch'), at('franch')])
    change(13)
    await reconcile(base)
    expect.soft(await homes(), 'правка, сверка').toEqual([at('franch'), at('franch')])
    expect(await found()).toEqual(copies)
    expect(await memberships(base)).toEqual(['участник franch'])

    const { entities } = await reconcile(base)
    expect(entities.filter((e) => e.rewritten + e.gone.written + e.gone.trashed > 0)).toEqual([])
  }, 120_000)

  it('у организации «Франча» новый человек без сделок — его копия и копия организации в ALPI', async () => {
    const base = await openBase('home_idle_new', (state) => {
      state.organizations.set(861, { ...state.organizations.get(805), id: 861 })
      state.persons.set(961, person(961, { org_id: 861 }))
      const raw = { ...state.deals.get(1002), products_count: 0, person_id: 961, org_id: null }
      state.deals.set(1961, { ...raw, id: 1961 })
    })
    await load(base)
    base.fake.state.persons.set(962, person(962, { org_id: 861 }))
    await reconcile(base)
    expect(await clients(base, [961, 962], 861)).toEqual([
      'contact 961 franch',
      'contact 962 alpi',
      'organization 861 alpi',
      'organization 861 franch',
    ])
  })

  it('повторная загрузка с полным списком переносит, как прежде: сделка «Франча» теперь в ALPI', async () => {
    const [task, note] = [taskOf(0), noteOf(0)]
    const base = await openBase('home_load_moved', (state) => {
      records(state)
      state.deals.delete(1046)
    })
    await load(base)
    expect(await places(base, task, note)).toBe(at('franch'))
    const moved = { update_time: '2026-01-11T09:00:00Z', pipeline_id: 1, stage_id: 11 }
    base.fake.change('deals', 1016, moved)
    await load(base)
    expect(await places(base, task, note)).toBe(at('alpi'))
    expect(await incomplete(base)).toEqual([])
  })

  it('сделку «Франча» убрал в корзину человек — в Pipedrive она жива, задача остаётся во «Франче»', async () => {
    const [task, note] = [taskOf(0), noteOf(0)]
    const base = await openBase('home_trashed', records)
    await load(base)
    const { rows } = await sql<{ id: string }>`
      update deal set deleted_at = date_trunc('milliseconds', now())
      where id::text in (select entity_id from external_link
        where entity_type = 'deal' and external_id in ('1016', '1046'))
      returning id
    `.execute(base.owner)
    expect(rows).toHaveLength(2)
    // Удаление в CRM (здесь — ключом API) пишет в журнал время корзины.
    await sql`
      insert into change_log (project_id, entity_type, entity_id, field, before, after)
      select project_id, 'deal', id, 'deletedAt', null, to_jsonb(deleted_at) from deal
      where deleted_at is not null
    `.execute(base.owner)
    edit(base, task, note, 11)
    await poll(base)
    expect(await places(base, task, note)).toBe(at('franch'))
    edit(base, task, note, 12)
    await reconcile(base)
    expect(await places(base, task, note)).toBe(at('franch'))
  })
})

describe('проект записи по сделкам в CRM: план под ролью приложения', () => {
  it('сделки, контакты и ссылки ищутся по индексу, таблицы целиком не читаются', async () => {
    const base = await openBase('home_plan', records)
    await load(base)
    const franch = base.projects.find((p) => p.code === 'franch')?.id ?? ''
    await base.owner.transaction().execute(async (trx) => {
      // Только объём: проверяется чтение.
      await sql`set local session_replication_role = replica`.execute(trx)
      for (const table of ['contact', 'deal'] as const) {
        const none = table === 'deal' ? sql`, 'primary_contact_id', null` : sql``
        await sql`
          with one as (select * from ${sql.table(table)}
            where deleted_at is null and project_id = ${franch} limit 1),
          made as (
            insert into ${sql.table(table)}
            select r.* from one, generate_series(1, 30000) n,
              jsonb_populate_record(null::${sql.table(table)}, to_jsonb(one) || jsonb_build_object(
                'n', n, 'id', gen_random_uuid(), 'organization_id', null ${none})) r
            returning id, project_id
          )
          insert into external_link (project_id, entity_type, entity_id, source, external_id)
          select project_id, ${table}, id::text, 'pipedrive', (900000 + row_number() over ())::text
          from made
        `.execute(trx)
      }
    })
    await sql`vacuum analyze contact, deal, external_link, change_log`.execute(base.owner)

    const compiler = new PostgresQueryCompiler()
    const commands = new Map<string, readonly unknown[]>()
    const record: KyselyPlugin = {
      transformQuery({ node, queryId }): RootOperationNode {
        const { sql: text, parameters } = compiler.compileQuery(node, queryId)
        if (text.includes('external_link')) commands.set(text, parameters)
        return node
      },
      transformResult: async ({ result }) => result,
    }
    const db = base.app.withPlugin(record)
    const homes = async (entity: PartyEntity, id: number) => [
      ...(await homeProjects(db, entity, id, null)).projects,
    ]
    expect(await homes('contact', 916)).toEqual([franch])
    expect(await homes('organization', 806)).toEqual([franch])
    const plans = await withProject(base.app, franch, async (trx) => {
      const texts: string[] = []
      for (const [text, parameters] of commands) {
        const { rows } = await trx.executeQuery<{ 'QUERY PLAN': string }>(
          CompiledQuery.raw(`explain ${text}`, [...parameters]),
        )
        texts.push(rows.map((row) => row['QUERY PLAN']).join('\n'))
      }
      return texts.join('\n\n')
    })
    for (const index of [
      /deal_contact_idx[^\n]*\n\s*Index Cond: [^\n]*primary_contact_id = ANY/,
      /deal_organization_idx[^\n]*\n\s*Index Cond: [^\n]*organization_id = /,
      /contact_organization_idx[^\n]*\n\s*Index Cond: [^\n]*organization_id = /,
      /external_link_record_idx[^\n]*\n\s*Index Cond: [^\n]*entity_id = ANY/,
    ]) {
      expect(plans).toMatch(index)
    }
    expect(plans).not.toMatch(/Seq Scan on (deal|contact|external_link)/)
  })
})
