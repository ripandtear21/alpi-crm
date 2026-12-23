import { sql } from 'kysely'
import { beforeAll, describe, expect, it } from 'vitest'
import { hasList } from './archive.ts'
import { LOAD_ENTITIES } from './entities.ts'
import { type LoadResult, loadFailures, loadReviews } from './load.ts'
import { deal, person } from './load-fake.ts'
import { FAKE_LEAD_PERSON, lead } from './sync-fake.ts'
import { LABEL_OPTIONS } from './testing/acceptance-data.ts'
import { dbContent } from './testing/db-content.ts'
import {
  type Base,
  load,
  loadBench,
  loadUntil,
  openBase,
  type Raw,
  type Settings,
  type State,
  setSettings,
  stopAt,
} from './testing/load-bench.ts'
import { openIssueLines, recordSets } from './testing/record-sets.ts'

// Настройки загрузки (маршруты с кодами, список «не переносить», проекты) и её архив меняются между
// запусками (тикет crm-pipedrive-sync/31). Прерванную загрузку с другими настройками не продолжить;
// между законченными менять их можно, и последняя загрузка даёт то же, что загрузка с её настройками
// в чистую базу.

loadBench()

const finished = (result: LoadResult | null): LoadResult => {
  if (!result) throw new Error('загрузка не закончилась')
  return result
}
/** Сделки, задачи и заметки CRM, кроме корзины. */
const live = async (base: Base) =>
  (await recordSets(base.owner)).filter((line) => !line.includes('в корзине'))
/** Живые сделки: воронка, этап, поля, ответственный, контакт, метки и строки товаров. */
async function details({ owner }: Base): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    select concat_ws(' | ', p.code, l.external_id, d.title, w.code, s.name, d.amount, u.email,
      c.first_name || ' ' || c.last_name, d.custom::text,
      (select string_agg(b.name, ', ' order by b.name) from deal_label_link k
        join deal_label b on b.id = k.label_id where k.deal_id = d.id),
      (select string_agg(concat(i.name, ' ', dp.quantity, ' × ', dp.unit_price), ', ' order by i.name)
        from deal_product dp join product i on i.id = dp.product_id where dp.deal_id = d.id)) as line
    from deal d
    join project p on p.id = d.project_id
    join pipeline w on w.id = d.pipeline_id
    join stage s on s.id = d.stage_id
    join contact c on c.id = d.primary_contact_id and c.deleted_at is null
    left join "user" u on u.id = d.owner_id
    join external_link l on l.entity_id = d.id::text and l.entity_type in ('deal', 'lead')
    where d.deleted_at is null
  `.execute(owner)
  return rows.map((row) => row.line).sort()
}
const lines = (result: LoadResult) => [...loadFailures(result), ...loadReviews(result)]
async function outcome(base: Base, result: LoadResult | null) {
  return {
    records: await live(base),
    details: await details(base),
    issues: (await openIssueLines(base.owner)).filter((line) => !line.includes(' NEW_USER')),
    lines: lines(finished(result)),
  }
}
type Outcome = Awaited<ReturnType<typeof outcome>>
const LEAD = '5f1d2c3b-0a1b-4c2d-8e3f-000000000001'

/** Сверх выгрузки поддельного Pipedrive: метки, сделка без контакта, лид, задачи без сделки. */
async function open(name: string): Promise<Base> {
  const base = await openBase(name, (state) => {
    state.deals.set(1004, deal(4, { label_ids: [1, 3] }))
    state.deals.set(1052, deal(52, { person_id: null, label_ids: [2], products_count: 0 }))
    const [task] = state.activities.values()
    state.activities.set(3052, { ...task, id: 3052, deal_id: 1052 })
    // Контакт 912 — только «Франча», 911 — только ALPI.
    state.activities.set(3061, { ...task, id: 3061, deal_id: null, person_id: 911 })
    state.activities.set(3062, { ...task, id: 3062, deal_id: null, person_id: 912 })
    // Контакт лида — без сделок, он всегда в ALPI. Лид контакта, чьи сделки все во «Франче», чистая
    // загрузка оставляет ждать, а после смены маршрута в ALPI есть прежняя копия контакта, и лид пишется.
    state.persons.set(FAKE_LEAD_PERSON, person(FAKE_LEAD_PERSON, { org_id: null }))
    state.leads = new Map([[LEAD, lead(LEAD)]])
  })
  base.fake.extra.dealFields.push({
    field_name: 'Мітка',
    field_code: 'label',
    field_type: 'set',
    options: LABEL_OPTIONS,
    is_custom_field: false,
  })
  return base
}

const START: Settings = { routes: { 1: ['alpi'], 2: ['franch'] } }
const MOVED: Settings = { routes: { 1: ['alpi'], 2: ['alpi'] } }

describe('настройки другие, а прошлая загрузка не закончена', () => {
  let base: Base
  let expected: Outcome
  let startedAt: Date

  /** Текст отказа; ни базы, ни Pipedrive он не трогает. */
  async function refusal(extra?: Parameters<typeof load>[1]): Promise<string> {
    const requests = base.fake.requests.length
    const before = await dbContent(base.owner, startedAt)
    const error = await load(base, extra).then(
      () => null,
      (reason: Error) => reason,
    )
    expect(await dbContent(base.owner, startedAt)).toEqual(before)
    expect(base.fake.requests.length).toBe(requests)
    return String(error?.message)
  }

  beforeAll(async () => {
    startedAt = new Date()
    const whole = await open('refused_whole')
    expected = await outcome(whole, await load(whole))
    base = await open('refused')
    const goOn = await stopAt(base, 'note', 4005)
    expect(await load(base), 'обрыва не было').toBeNull()
    await goOn()
  }, 60_000)

  it.each<[string, Settings, string]>([
    [
      'маршрут ведёт в другой проект',
      MOVED,
      'воронка 2: было «franch, код pd-2», стало «alpi, код pd-2»',
    ],
    [
      'воронке задали маршрут',
      { routes: { ...START.routes, 9: ['alpi'] } },
      'воронка 9: было «без маршрута», стало «alpi, код pd-9»',
    ],
    [
      'маршрут сняли',
      { routes: { 1: ['alpi'] } },
      'воронка 2: было «franch, код pd-2», стало «без маршрута»',
    ],
    [
      'код воронки',
      { routes: { ...START.routes, 2: ['franch', 'inshyi'] } },
      'воронка 2: было «franch, код pd-2», стало «franch, код inshyi»',
    ],
    [
      'список «не переносить»',
      { ...START, skipped: [9] },
      'воронка 9: было «без маршрута», стало «не переносить»',
    ],
  ])('%s: отказ называет отличие, база не изменилась', async (_, settings, difference) => {
    await setSettings(base, settings)
    const message = await refusal()
    expect(message).toContain(difference)
    expect(message).toContain('верните прежние настройки')
    expect(message).toContain('в чистую базу')
  })

  it('другой набор проектов и другая папка архива: тоже отказ', async () => {
    await setSettings(base, START)
    const third = await base.owner
      .insertInto('project')
      .values({ code: 'tretii', name: 'Третій' })
      .returning(['id', 'code'])
      .executeTakeFirstOrThrow()
    expect(await refusal({ projects: [...base.projects, third] })).toContain(
      'проекты загрузки: было «alpi, franch», стало «alpi, franch, tretii»',
    )
    await setSettings(base, MOVED)
    expect(await refusal({ fromArchive: '2026-12-14' })).toContain('воронка 2: ')
  })

  it('прежние настройки вернули: продолжается с места, итог — как без обрыва', async () => {
    await setSettings(base, START)
    const log: string[] = []
    const result = await load(base, { log: (message) => log.push(message) })
    expect(log.join('\n')).toContain('Продолжение note: пройдено записей')
    expect(log).not.toContain('Запись: deal')
    expect(await outcome(base, result)).toEqual(expected)
  })
})

it('токен другого аккаунта Pipedrive: отказ до первого запроса за записями', async () => {
  const base = await open('other_account')
  base.fake.extra.me = { id: 601, company_id: 71 }
  const log = (message: string) => {
    if (message === 'Выгрузка из Pipedrive: notes') throw new Error('обрыв теста')
  }
  expect(await load(base, { log }), 'обрыва не было').toBeNull()

  const startedAt = new Date()
  const before = await dbContent(base.owner, startedAt)
  const requests = base.fake.requests.length
  base.fake.extra.me = { id: 601, company_id: 72 }
  await expect(load(base)).rejects.toThrow(/другого аккаунта Pipedrive \(компания 72\)/)
  expect(base.fake.requests.slice(requests).map((r) => r.path)).toEqual(['/v1/users/me'])
  expect(await dbContent(base.owner, startedAt)).toEqual(before)

  base.fake.extra.me = { id: 601, company_id: 71 }
  expect(lines(finished(await load(base)))).toEqual([])
})

it('настройки сменили, пока загрузка шла: она останавливается; вернули — итог как у спокойной', async () => {
  const whole = await open('meanwhile_whole')
  const expected = await outcome(whole, await load(whole))
  const steps = ['Запись: contact', 'Запись: deal', 'Запись: note', 'Сверка архива с CRM']
  for (const [n, step] of steps.entries()) {
    const base = await open(`meanwhile_${n}`)
    let changing: Promise<unknown> | undefined
    const log = (message: string) => {
      if (message === step) changing ??= setSettings(base, MOVED)
    }
    await expect(load(base, { log }), step).rejects.toThrow(/воронка 2: было «franch/)
    await changing
    await expect(load(base), step).rejects.toThrow(/воронка 2: было «franch/)
    await setSettings(base, START)
    expect(await outcome(base, await load(base)), step).toEqual(expected)
  }
}, 120_000)

describe('настройки сменили между законченными загрузками', () => {
  const SETTINGS: Record<string, Settings> = {
    start: START,
    moved: MOVED,
    swapped: { routes: { 1: ['franch'], 2: ['alpi'] } },
    franch: { routes: { 1: ['franch'], 2: ['franch'] } },
    code: { routes: { 1: ['alpi'], 2: ['franch', 'inshyi'] } },
    unrouted: { routes: { 1: ['alpi'] } },
    skipped: { routes: { 1: ['alpi'] }, skipped: [2] },
  }
  const names = Object.keys(SETTINGS)
  /** Воронка 2 больше не переносится, а её сделки уже в CRM: загрузка их не убирает и говорит это. */
  const LEFT: Record<string, RegExp> = {
    unrouted: /deals: NO_ROUTE — /,
    skipped: /deals: воронку решено не переносить, а сделка уже в CRM — /,
  }
  /** Где обрывается переход: номера записей загрузки; пусто — без обрыва. */
  const CRASHES: number[][] = [[], [90], [], [260, 40], [400], [170, 330]]
  const clean = new Map<string, Outcome>()

  beforeAll(async () => {
    for (const name of names) {
      const base = await open(`clean_${name}`)
      await setSettings(base, SETTINGS[name] as Settings)
      clean.set(name, await outcome(base, await load(base)))
    }
  }, 120_000)

  const withoutLead = (found: Outcome): Outcome => ({
    ...found,
    records: found.records.filter((line) => !line.includes(LEAD)),
    details: found.details.filter((line) => !line.includes(LEAD)),
  })

  /** Настройки по порядку, в котором каждая встречается сразу после каждой другой. */
  function everyPair(): string[] {
    const left = new Map(names.map((name) => [name, names.filter((other) => other !== name)]))
    const path: string[] = []
    const stack = [names[0] as string]
    while (stack.length > 0) {
      const next = left.get(stack.at(-1) as string)?.shift()
      if (next) stack.push(next)
      else path.push(stack.pop() as string)
    }
    return path.reverse()
  }

  it('любая после любой другой, с обрывами перехода и без: итог — как в чистой базе', async () => {
    const base = await open('walk')
    const path = everyPair()
    expect(path).toHaveLength(names.length * (names.length - 1) + 1)
    let torn = 0
    for (const [step, name] of path.entries()) {
      await setSettings(base, SETTINGS[name] as Settings)
      for (const at of CRASHES[step % CRASHES.length] ?? []) {
        if ((await loadUntil(base, at)) === null) torn += 1
      }
      const actual = await outcome(base, await load(base))
      const where = `шаг ${step}: ${path[step - 1] ?? 'пустая база'} → ${name}`
      if (LEFT[name] && step > 0) expect(actual.lines.join('\n'), where).toMatch(LEFT[name])
      // В ALPI не осталось ни одной воронки: лиду места нет. Чистая загрузка его не пишет, здесь он
      // остаётся где был, а строка о нём — та же.
      else if (name === 'franch') expect(withoutLead(actual), where).toEqual(clean.get(name))
      else expect(actual, where).toEqual(clean.get(name))
    }
    expect(torn).toBeGreaterThan(path.length / 2)
  }, 600_000)

  it('контакт, которого удалил пользователь CRM, в новом проекте не появляется', async () => {
    const base = await openBase('party_deleted_by_user', (state) => {
      state.deals.set(1060, deal(60, { person_id: 960, org_id: 860, pipeline_id: 2, stage_id: 21 }))
      state.persons.set(960, person(960, { org_id: 860 }))
      state.organizations.set(860, { ...state.organizations.get(801), id: 860 })
    })
    await load(base)
    for (const [table, id] of [
      ['contact', '960'],
      ['organization', '860'],
    ] as const) {
      await sql`
        update ${sql.table(table)}
        set deleted_at = now(), deleted_by = (select id from "user" order by email limit 1)
        where id in (select entity_id::uuid from external_link
          where entity_type = ${table} and external_id = ${id})
      `.execute(base.owner)
    }
    await setSettings(base, MOVED)
    await load(base)
    const copies = async (type: string, id: string) =>
      (
        await base.owner
          .selectFrom('external_link')
          .innerJoin('project', 'project.id', 'external_link.project_id')
          .select('project.code')
          .where('entity_type', '=', type)
          .where('external_id', '=', id)
          .orderBy('project.code')
          .execute()
      ).map((row) => row.code)
    expect(await copies('contact', '960')).toEqual(['franch'])
    expect(await copies('organization', '860')).toEqual(['franch'])
    expect(await copies('contact', '902')).toEqual(['alpi', 'franch'])
  }, 60_000)

  it('сделки нет в новой выгрузке: переходит и при --entities без товаров, а список товаров остаётся не начатым', async () => {
    const base = await openBase('moved_late', (state) => {
      const [task] = state.activities.values()
      state.activities.set(3098, { ...task, id: 3098, deal_id: 1098 })
      state.byId.set('deals/1098', deal(98, { pipeline_id: 2, stage_id: 21, products_count: 1 }))
      const [line] = state.dealProducts.values()
      state.dealProducts.set(7098, { ...line, id: 7098, deal_id: 1098 })
    })
    await load(base)
    expect((await live(base)).join('\n')).toMatch(/franch \| deal 1098 /)
    await setSettings(base, MOVED)
    const deals = finished(
      await load(base, { entities: LOAD_ENTITIES.slice(0, LOAD_ENTITIES.indexOf('deal') + 1) }),
    )
    expect((await live(base)).join('\n')).toMatch(/alpi \| deal 1098 /)
    expect(await hasList(base.archive, deals.run, 'deals')).toBe(true)
    expect(await hasList(base.archive, deals.run, 'deal_products')).toBe(false)

    expect(lines(finished(await load(base)))).toEqual([])
    const records = (await live(base)).join('\n')
    expect(records).toMatch(/alpi \| task 3098 /)
    expect(records).not.toMatch(/franch \| (deal 1098|task 3098) /)
  }, 60_000)

  it('запись, которую удалил пользователь CRM, смена маршрута не возвращает', async () => {
    const base = await open('deleted_by_user')
    await load(base)
    const remove = (table: 'deal' | 'task' | 'note', type: string, id: string) =>
      sql`
        update ${sql.table(table)}
        set deleted_at = now(), deleted_by = (select id from "user" order by email limit 1)
        where id in (select entity_id::uuid from external_link
          where entity_type = ${type} and external_id = ${id})
      `.execute(base.owner)
    await remove('deal', 'deal', '1006')
    await remove('task', 'task', '3008')
    await remove('note', 'note', '4010')
    await remove('deal', 'lead', LEAD)
    for (const settings of [START, MOVED, START, MOVED]) {
      await setSettings(base, settings)
      const result = finished(await load(base))
      const records = (await live(base)).join('\n')
      expect(records).not.toMatch(/\| (deal 1006|task 3008|note 4010|lead \S+) \|/)
      // Соседние — на месте.
      expect(records).toMatch(/\| deal 1008 \|/)
      expect(lines(result)).toEqual([])
    }
  }, 60_000)
})

describe('сделка, дочитанная досвязыванием, чьи контакт и организация есть только в другом проекте', () => {
  const inFranch = { pipeline_id: 2, stage_id: 21, products_count: 0 }
  const change = (extra: Raw) => (state: State) => {
    state.activities.set(3098, { ...state.activities.get(3001), id: 3098, deal_id: 1098 })
    const organization = state.organizations.get(801) ?? {}
    state.organizations.set(805, { ...organization, id: 805, name: 'Лише ALPI' })
    for (const [id, org_id] of [
      [961, null],
      [962, 805],
    ] as const) {
      state.persons.set(id, { ...state.persons.get(901), id, org_id } as never)
    }
    state.byId.set('deals/1098', deal(98, { ...inFranch, ...extra }))
  }

  it.each([
    [
      'контакт',
      { person_id: 961, org_id: null },
      /franch \| deal 1098 \| \w+ \| контакт: contact 961$/m,
    ],
    [
      'организация',
      { person_id: 902, org_id: 805 },
      /franch \| deal 1098 .*организация: organization 805/,
    ],
    ['организация контакта', { person_id: 962, org_id: null }, /franch \| deal 1098 .*contact 962/],
  ])('%s', async (what, extra, record) => {
    const base = await openBase(`late_${extra.person_id}`, change(extra))
    expect(lines(finished(await load(base)))).toEqual([])
    const records = (await live(base)).join('\n')
    expect(records).toMatch(record)
    expect(records).toMatch(/franch \| task 3098/)
    expect((await openIssueLines(base.owner)).join('\n')).not.toContain('PENDING_LINK')
    if (what !== 'организация контакта') return
    const { rows } = await sql<{ code: string }>`
      select p.code from contact c join project p on p.id = c.project_id
      join external_link l on l.entity_id = c.id::text and l.entity_type = 'contact'
      join organization o on o.id = c.organization_id
      where l.external_id = '962' order by 1
    `.execute(base.owner)
    expect(rows.map((row) => row.code)).toEqual(['alpi', 'franch'])
  })
})
