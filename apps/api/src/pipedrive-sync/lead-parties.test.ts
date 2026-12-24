import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { upsertLead } from './leads.ts'
import { runPoll } from './poll.ts'
import { type ReconcileResult, runReconcile } from './reconcile.ts'
import { lead } from './sync-fake.ts'
import { type Base, load, loadBench, openBase, syncOptions } from './testing/load-bench.ts'
import { openIssueLines } from './testing/record-sets.ts'

// Лид пишется в проект по умолчанию, а все сделки его человека и компании — в другом проекте (тикет
// crm-pipedrive-sync/37): их копии нужны и там, где лид. Персона 902 и её организация 802, организация
// 804 — только в воронке «Франч». Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные.

loadBench()

const OF_PERSON = '5f1d2c3b-0a1b-4c2d-8e3f-000000000902'
const OF_ORGANIZATION = '5f1d2c3b-0a1b-4c2d-8e3f-000000000804'
/** Сделок у пользователя 603 нет ни в одном проекте. */
const LEAD_OWNER = 603
const LATER = '2026-01-11T10:00:00Z'
const LEADS = [
  lead(OF_PERSON, { person_id: 902, owner_id: LEAD_OWNER }),
  lead(OF_ORGANIZATION, { person_id: null, organization_id: 804, owner_id: LEAD_OWNER }),
]
const put = (base: Base, extra: Record<string, unknown> = {}) => {
  for (const raw of LEADS) base.fake.state.leads.set(String(raw.id), { ...raw, ...extra })
}
const withLeads = (name: string) =>
  openBase(name, (state) => {
    for (const raw of LEADS) state.leads.set(String(raw.id), raw)
  })
const reconcile = (base: Base) => runReconcile(syncOptions(base))
const rewritten = (result: ReconcileResult) =>
  result.entities.filter((e) => e.rewritten > 0).map((e) => `${e.name} ${e.rewritten}`)

/** Сделки двух лидов: в корзине ли, номера Pipedrive контакта и организации, ответственный. */
async function written(base: Base) {
  const { rows } = await sql`
    select l.external_id as lead, p.code as project, c.external_id as contact,
      o.external_id as organization, d.owner_id as owner, d.deleted_at is not null as trashed
    from external_link l join deal d on d.id::text = l.entity_id join project p on p.id = d.project_id
    left join external_link c on c.entity_type = 'contact' and c.entity_id = d.primary_contact_id::text
    left join external_link o on o.entity_type = 'organization' and o.entity_id = d.organization_id::text
    where l.entity_type = 'lead' and l.external_id in (${OF_PERSON}, ${OF_ORGANIZATION})
    order by l.external_id desc
  `.execute(base.owner)
  return rows
}
const WRITTEN = [
  { lead: OF_PERSON, project: 'alpi', contact: '902', organization: null },
  { lead: OF_ORGANIZATION, project: 'alpi', contact: null, organization: '804' },
].map((row) => ({ ...row, owner: null, trashed: false }))

/** Копии персоны 902, её организации и организации 804: проект, номер, id, в корзине ли. */
async function copies(base: Base) {
  const { rows } = await sql<{ line: string; id: string }>`
    select concat_ws(' ', p.code, l.entity_type, l.external_id,
      case when coalesce(c.deleted_at, o.deleted_at) is not null then 'в корзине' end) as line, l.entity_id as id
    from external_link l join project p on p.id = l.project_id
    left join contact c on c.id::text = l.entity_id left join organization o on o.id::text = l.entity_id
    where (l.entity_type, l.external_id) in (('contact', '902'), ('organization', '802'), ('organization', '804'))
    order by 1
  `.execute(base.owner)
  return rows
}
const BOTH = [
  'alpi contact 902',
  'alpi organization 802',
  'alpi organization 804',
  'franch contact 902',
  'franch organization 802',
  'franch organization 804',
]
const lines = async (base: Base) => (await copies(base)).map((row) => row.line)
const leadIssues = async (base: Base) =>
  (await openIssueLines(base.owner)).filter((line) => line.startsWith('lead'))
/** Проекты, где участвует ответственный лидов. */
async function memberships(base: Base) {
  const { rows } = await sql<{ code: string }>`
    select distinct p.code from external_link l join project_member m on m.user_id = l.entity_id
      join project p on p.id = m.project_id
    where l.entity_type = 'user' and l.external_id = ${String(LEAD_OWNER)}
  `.execute(base.owner)
  return rows.map((row) => row.code)
}

async function arrived(base: Base) {
  expect(await written(base)).toEqual(WRITTEN)
  expect(await lines(base)).toEqual(BOTH)
  expect(await leadIssues(base)).toEqual([])
  expect(await memberships(base)).toEqual([])
}

describe('лид, чей человек или компания — из другого проекта', () => {
  it('загрузка пишет его с ними; ответственный участия не получает; повтор ничего не меняет', async () => {
    const base = await withLeads('lead_load')
    await load(base)
    await arrived(base)
    const before = await copies(base)
    await load(base)
    await runPoll(syncOptions(base))
    expect(rewritten(await reconcile(base))).toEqual([])
    await arrived(base)
    expect(await copies(base)).toEqual(before)
  })

  it('новый лид пишет ближайший опрос', async () => {
    const base = await openBase('lead_poll', () => {})
    await load(base)
    put(base, { update_time: LATER })
    await runPoll(syncOptions(base))
    await arrived(base)
  })

  it.each([
    ['сверка', 'stuck_night', reconcile],
    ['повтор загрузки', 'stuck_load', load],
  ])('застрявший с PENDING_LINK дописывает %s', async (_, name, pass) => {
    const base = await openBase(name, () => {})
    await load(base)
    // Так лид оставался до тикета 37: копий его человека и компании в проекте лида нет.
    for (const raw of LEADS) {
      await upsertLead({ db: base.app, users: new Map(), fields: new Map() }, raw)
    }
    expect(await leadIssues(base)).toHaveLength(2)
    put(base)
    await pass(base)
    await arrived(base)
    expect(rewritten(await reconcile(base))).toEqual([])
  })

  it('задача и заметка человека «Франча» остаются там и после правки: копия ради лида их не уводит', async () => {
    const TASK = 3902
    const NOTE = 4902
    const base = await openBase('lead_tasks', (state) => {
      const of902 = { deal_id: null, person_id: 902, org_id: null }
      const participants = [{ person_id: 902, primary: true }]
      const task = { ...state.activities.get(3001), ...of902, id: TASK, participants }
      state.activities.set(TASK, { ...task, owner_id: LEAD_OWNER })
      state.notes.set(NOTE, { ...state.notes.get(4011), ...of902, id: NOTE, user_id: LEAD_OWNER })
      for (const raw of LEADS) state.leads.set(String(raw.id), raw)
    })
    const places = async () => {
      const { rows } = await sql<{ line: string }>`
        select concat_ws(' ', l.entity_type, p.code) as line
        from external_link l join project p on p.id = l.project_id
        left join task t on t.id::text = l.entity_id left join note n on n.id::text = l.entity_id
        where (l.entity_type, l.external_id) in (('task', ${String(TASK)}), ('note', ${String(NOTE)}))
          and coalesce(t.deleted_at, n.deleted_at) is null
        order by 1
      `.execute(base.owner)
      return rows.map((row) => row.line)
    }
    const home = ['note franch', 'task franch']
    await load(base)
    expect(await places()).toEqual(home)
    base.fake.change('activities', TASK, { update_time: LATER, subject: 'Задача після правки' })
    base.fake.change('notes', NOTE, { update_time: '2026-01-11 10:00:00' })
    await runPoll(syncOptions(base))
    expect(await places()).toEqual(home)
    await reconcile(base)
    expect(await places()).toEqual(home)
    // Участие — только там, где его задача и заметка.
    expect(await memberships(base)).toEqual(['franch'])
  })

  it.each([
    ['исчез', 'gone'],
    ['ушёл в архив', 'archived'],
    ['стал сделкой', 'converted'],
  ])('лид %s: копии его человека и компании остаются прежними', async (_, name) => {
    const base = await withLeads(name)
    await load(base)
    const before = await copies(base)
    if (name === 'archived') put(base, { is_archived: true, update_time: LATER })
    else base.fake.state.leads.clear()
    if (name === 'converted') {
      const { deals } = base.fake.state
      deals.set(1902, { ...deals.get(1002), id: 1902, products_count: 0, update_time: LATER })
    }
    // Лид, которого нет в списках, уходит в корзину со второй сверки.
    await reconcile(base)
    await reconcile(base)
    expect((await written(base)).map((row) => (row as { trashed: boolean }).trashed)).toEqual([
      true,
      true,
    ])
    expect(await copies(base)).toEqual(before)
    expect(rewritten(await reconcile(base))).toEqual([])
    expect(await copies(base)).toEqual(before)
  })
})
