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

  it('ноль вместо человека и компании — их нет: загрузка идёт дальше и пишет лид, сделку и человека', async () => {
    const base = await openBase('lead_zero', (state) => {
      const [ofPerson, ofOrganization] = LEADS
      state.leads.set(OF_PERSON, { ...ofPerson, organization_id: 0 })
      state.leads.set(OF_ORGANIZATION, { ...ofOrganization, person_id: 0 })
      state.deals.set(1049, { ...state.deals.get(1049), person_id: 0, org_id: 0 })
      state.persons.set(930, { ...state.persons.get(930), org_id: 0 })
    })
    const result = await load(base)
    expect(result?.entities.flatMap((e) => e.result.failed)).toEqual([])
    await arrived(base)
  })

  it('человек без своих сделок, участник сделки «Франча», — не чужой: ответственный лида остаётся', async () => {
    const base = await openBase('lead_guest', (state) => {
      // 1012 — сделка «Франча».
      state.participants.set(1012, [912, 932])
      state.leads.set(OF_PERSON, lead(OF_PERSON, { person_id: 932, owner_id: LEAD_OWNER }))
    })
    const owned = async () => {
      expect(await written(base)).toMatchObject([
        { lead: OF_PERSON, contact: '932', owner: expect.any(String), trashed: false },
      ])
      expect(await memberships(base)).toEqual(['alpi'])
    }
    await load(base)
    await owned()
    base.fake.state.leads.set(
      OF_PERSON,
      lead(OF_PERSON, { person_id: 932, owner_id: LEAD_OWNER, update_time: LATER }),
    )
    await reconcile(base)
    await owned()
  })

  it('лид удалили ключом API — та же версия не возвращает, более новая возвращает', async () => {
    const base = await withLeads('lead_key')
    await load(base)
    // Ключ пишет в журнал время корзины без автора (deals.ts, trashDeal).
    await sql`
      with gone as (
        update deal set deleted_at = date_trunc('milliseconds', now()) where id::text in
          (select entity_id from external_link where entity_type = 'lead' and external_id = ${OF_PERSON})
        returning project_id, id, deleted_at
      )
      insert into change_log (project_id, entity_type, entity_id, field, before, after)
      select project_id, 'deal', id, 'deletedAt', null, to_jsonb(deleted_at) from gone
    `.execute(base.owner)
    const trashed = async () =>
      (await written(base)).map((row) => (row as { trashed: boolean }).trashed)
    for (const pass of [reconcile, reconcile, load]) {
      await pass(base)
      expect(await trashed()).toEqual([true, false])
    }
    put(base, { update_time: LATER })
    await reconcile(base)
    expect(await trashed()).toEqual([false, false])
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
