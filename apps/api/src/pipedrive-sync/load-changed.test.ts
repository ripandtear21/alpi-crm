import { sql } from 'kysely'
import { beforeAll, describe, expect, it } from 'vitest'
import { pdCondition, pdFilter, pipedriveExport } from '../pipedrive-filters/fixtures.ts'
import { importFilters } from '../pipedrive-filters/import.ts'
import { readSource } from '../pipedrive-filters/source.ts'
import { type LoadResult, loadFailures, loadReviews, SettingsChanged } from './load.ts'
import { CITY_KEY, deal, PIPELINES, person, STAGES } from './load-fake.ts'
import { type RefreshMessage, runPoll, runRefresh, type SyncOptions } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { runRouteCommand } from './routes.ts'
import { FAKE_LEAD_PERSON, lead } from './sync-fake.ts'
import { LABEL_OPTIONS } from './testing/acceptance-data.ts'
import { dbContent } from './testing/db-content.ts'
import {
  type Base,
  load,
  loadBench,
  loadUntil,
  NOW,
  openBase,
  type Raw,
  type Settings,
  type State,
  setSettings,
  stopAt,
  syncOptions,
} from './testing/load-bench.ts'
import { openIssueLines, recordSets } from './testing/record-sets.ts'

// Настройки загрузки (маршруты с кодами, список «не переносить», проекты) и её архив меняются между
// запусками (тикет crm-pipedrive-sync/31). Прерванную загрузку с другими настройками не продолжить.
// Проект загруженной воронки не сменить и между законченными: отказывают команда `route set`,
// загрузка, опрос и ночная сверка. Остальное менять можно, и последняя загрузка даёт то же, что
// загрузка с её настройками в чистую базу.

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
/** Живую копию записи Pipedrive удаляет пользователь CRM. */
const remove = (base: Base, table: string, type: string, id: number | string) =>
  sql`
    update ${sql.table(table)}
    set deleted_at = now(), deleted_by = (select id from "user" order by email limit 1)
    where deleted_at is null and id in (select entity_id::uuid from external_link
      where entity_type = ${type} and external_id = ${String(id)})
  `.execute(base.owner)
/** Живую копию записи Pipedrive правят в CRM: её время — новее любой версии архива. */
const edit = (base: Base, table: string, id: number) =>
  sql`
    update ${sql.table(table)} set updated_at = now()
    where deleted_at is null and id in (select entity_id::uuid from external_link
      where entity_type = ${table} and external_id = ${String(id)})
  `.execute(base.owner)
const LEAD = '5f1d2c3b-0a1b-4c2d-8e3f-000000000001'
/** Поля сделок: в каких воронках Pipedrive их показывает и в сделках каких воронок они заполнены. */
const FIELDS: { name: string; key: string; shown: number[] | null; filledIn: number[] }[] = [
  { name: 'Лише воронка 1', shown: [1], filledIn: [1, 2] },
  { name: 'Лише воронка 2', shown: [2], filledIn: [1, 2] },
  { name: 'Лише 2, порожнє в 1', shown: [2], filledIn: [2] },
  { name: 'Лише 1, порожнє в 2', shown: [1], filledIn: [1] },
  { name: 'Обидві, порожнє в 1', shown: [1, 2], filledIn: [2] },
  { name: 'Усюди, порожнє в 1', shown: null, filledIn: [2] },
].map((field, i) => ({ ...field, key: `a${String(i + 1).padStart(39, '0')}` }))
/** Значения полей FIELDS сделки воронки `pipeline`. */
const filledIn = (pipeline: number) =>
  Object.fromEntries(
    FIELDS.filter((field) => field.filledIn.includes(pipeline)).map(({ key }) => [key, 'є']),
  )

/**
 * Сверх выгрузки поддельного Pipedrive: метки, сделка без контакта, лид, задачи без сделки и поля
 * одной воронки.
 */
async function open(name: string): Promise<Base> {
  const base = await openBase(name, (state) => {
    state.deals.set(1001, deal(1, { custom_fields: { [CITY_KEY]: 'Київ-Тест', ...filledIn(1) } }))
    state.deals.set(1002, deal(2, { custom_fields: filledIn(2) }))
    state.deals.set(1004, deal(4, { label_ids: [1, 3] }))
    state.deals.set(1052, deal(52, { person_id: null, label_ids: [2], products_count: 0 }))
    const [task] = state.activities.values()
    state.activities.set(3052, { ...task, id: 3052, deal_id: 1052 })
    // Контакт 912 — только «Франча», 911 — только ALPI.
    state.activities.set(3061, { ...task, id: 3061, deal_id: null, person_id: 911 })
    state.activities.set(3062, { ...task, id: 3062, deal_id: null, person_id: 912 })
    // Контакт лида — без сделок, он всегда в ALPI.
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
  for (const { shown, name, key } of FIELDS) {
    base.fake.extra.dealFields.push({
      field_name: name,
      field_code: key,
      field_type: 'varchar',
      options: null,
      is_custom_field: true,
      ui_visibility: {
        show_in_pipelines: { show_in_all: shown === null, pipeline_ids: shown ?? [] },
      },
    })
  }
  return base
}

/**
 * Поля сделок, которые кто-то видит: без тех, что показаны только в воронках без маршрута и без
 * сделок. Что поле ведёт себя как у чистой загрузки, сверяется по этому списку в обе стороны.
 */
async function visibleFields(base: Base): Promise<Record<string, string>> {
  const { rows } = await sql<{ pipeline: string }>`
    select p.code || ' | ' || w.code as pipeline from pipeline w join project p on p.id = w.project_id
    where not exists (select from deal d where d.pipeline_id = w.id)
      and not exists (select from pipedrive_route r
        where r.project_id = w.project_id and r.pipeline_code = w.code)
  `.execute(base.owner)
  const empty = new Set(rows.map((row) => row.pipeline))
  const fields = Object.entries(await fieldPipelines(base)).flatMap(([field, seen]) => {
    const [project] = field.split(' | ')
    const left = seen.split(', ').filter((code) => !empty.has(`${project} | ${code}`))
    return left.length > 0 ? [[field, left.join(', ')]] : []
  })
  return Object.fromEntries(fields)
}

/** Поля сделок: «проект | поле» → коды воронок, где поле видно; `all` — во всех. */
async function fieldPipelines({ owner }: Base): Promise<Record<string, string>> {
  const { rows } = await sql<{ field: string; seen: string }>`
    select p.code || ' | ' || f.name_uk as field, case f.pipeline_visibility when 'all' then 'all'
      else (select string_agg(w.code, ', ' order by w.code) from field_pipeline v
        join pipeline w on w.id = v.pipeline_id where v.field_id = f.id) end as seen
    from field_definition f join project p on p.id = f.project_id where f.entity = 'deal'
  `.execute(owner)
  return Object.fromEntries(rows.map((row) => [row.field, row.seen]))
}

/** Почему фильтры по воронкам и этапу не переносятся в проект: причины по каждому фильтру. */
async function filterReasons(base: Base): Promise<Record<string, string[]>> {
  const exported = pipedriveExport()
  exported.dictionaries.pipelines = PIPELINES.map(({ id, name }) => ({ id, name }))
  exported.dictionaries.stages = STAGES.map(({ id, name, pipeline_id }) => ({
    id,
    name,
    pipeline_id,
  }))
  exported.filters = [
    pdFilter(901, 'Воронка 1', 3, '3', [pdCondition('deal', 3, '=', 1)]),
    pdFilter(902, 'Воронка 2', 3, '3', [pdCondition('deal', 3, '=', 2)]),
    pdFilter(903, 'Обидві', 3, '3', [pdCondition('deal', 3, 'IN', [1, 2])]),
    pdFilter(904, 'Етап воронки 2', 3, '3', [pdCondition('deal', 2, '=', 22)]),
  ]
  const reasons: Record<string, string[]> = {}
  for (const { code } of base.projects) {
    const options = { projectCode: code, apply: false }
    for (const row of (await importFilters(base.app, readSource(exported), options)).rows) {
      reasons[`${code} | ${row.pipedriveId}`] = row.problems.map((problem) => problem.reason)
    }
  }
  return reasons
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
  const PAIRS = Object.entries(SETTINGS).flatMap(([from, a]) =>
    Object.entries(SETTINGS)
      .filter(([to]) => to !== from)
      .map(([to, b]) => ({ from, a, to, b, wrong: movedPipelines(a, b) })),
  )
  const REFUSED = PAIRS.filter((pair) => pair.wrong.length > 0)
  const ALLOWED = PAIRS.filter((pair) => pair.wrong.length === 0)

  /** Воронки, загруженные с настройками `a`, которым `b` меняет проект. */
  function movedPipelines(a: Settings, b: Settings) {
    return Object.entries(b.routes).flatMap(([id, [project]]) => {
      const loadedIn = a.routes[Number(id)]?.[0]
      return loadedIn && loadedIn !== project ? [{ id: Number(id), project, loadedIn }] : []
    })
  }

  /** Воронка 2 больше не переносится, а её сделки уже в CRM: загрузка их не убирает и говорит это. */
  const LEFT: Record<string, RegExp> = {
    unrouted: /deals: NO_ROUTE — /,
    skipped: /deals: воронку решено не переносить, а сделка уже в CRM — /,
  }
  /** Где обрывается переход: номера записей загрузки; пусто — без обрыва. */
  const CRASHES: number[][] = [[90], [], [260, 40], [400], [170, 110]]
  /** Базы, загруженные с каждой из настроек. */
  const clean = new Map<string, { base: Base; expected: Outcome }>()
  const cleanOf = (name: string) => {
    const found = clean.get(name)
    if (!found) throw new Error(`нет базы ${name}`)
    return found
  }
  let startedAt: Date

  beforeAll(async () => {
    startedAt = new Date()
    for (const [name, settings] of Object.entries(SETTINGS)) {
      const base = await open(`clean_${name}`)
      await setSettings(base, settings)
      clean.set(name, { base, expected: await outcome(base, await load(base)) })
    }
  }, 120_000)

  it('переходов 42, и каждый — либо отказ, либо разрешён', () => {
    expect([PAIRS.length, REFUSED.length, ALLOWED.length]).toEqual([42, 26, 16])
  })

  /** Команда `route set` и всё, что пишет, отказывают: база та же, запросов в Pipedrive нет. */
  async function expectRefused(base: Base, a: Settings, b: Settings) {
    const requests = base.fake.requests.length
    const content = () => dbContent(base.owner, startedAt)
    const before = await content()
    const wrong = movedPipelines(a, b)
    for (const { id, project, loadedIn } of wrong) {
      const command = runRouteCommand(base.app, ['set', String(id), project])
      await expect(command).rejects.toThrow(
        new RegExp(
          `воронку Pipedrive ${id} нельзя привязать к проекту «${project}»: её сделки уже в проекте «${loadedIn}», \\d+ вместе с корзиной.*pnpm stand delete.*pnpm stand route set ${id} ${project} .*pnpm stand load`,
        ),
      )
    }
    expect(await content()).toEqual(before)
    // Без маршрута — то же: загруженные сделки остались.
    for (const { id, project, loadedIn } of wrong) {
      await runRouteCommand(base.app, ['unset', String(id)])
      const command = runRouteCommand(base.app, ['set', String(id), project])
      await expect(command).rejects.toThrow(new RegExp(`уже в проекте «${loadedIn}»`))
    }
    await setSettings(base, b)
    const changed = await content()
    const text = new RegExp(
      wrong
        .map(
          (w) => `воронка Pipedrive ${w.id} привязана к проекту «${w.project}», .*«${w.loadedIn}»`,
        )
        .join('.*'),
    )
    await expect(load(base)).rejects.toThrow(SettingsChanged)
    await expect(load(base)).rejects.toThrow(text)
    // Опрос, ночная сверка и перечитывание записи: тот же текст — в ошибке задачи и в журнале.
    const refresh: RefreshMessage = { entity: 'deal', pipedriveId: 1002 }
    for (const run of [runPoll, runReconcile, (o: SyncOptions) => runRefresh(o, refresh)]) {
      const log: string[] = []
      const options = { ...syncOptions(base), log: (message: string) => log.push(message) }
      await expect(run(options)).rejects.toThrow(text)
      expect(log).toEqual([expect.stringMatching(text)])
      expect(log[0]).toContain('Нужна верная привязка воронки или новая база')
      expect(log[0]).toContain('«Проект загруженной воронки» в docs/setup/pipedrive-sync.md')
      expect(log[0]).not.toContain('pnpm stand')
    }
    expect(await content()).toEqual(changed)
    expect(base.fake.requests.length).toBe(requests)
    await setSettings(base, a)
    expect(await content()).toEqual(before)
  }

  it.each(REFUSED)(
    '$from → $to: проект загруженной воронки другой — отказ',
    async (pair) => {
      await expectRefused(cleanOf(pair.from).base, pair.a, pair.b)
    },
    60_000,
  )

  it.each(ALLOWED)(
    '$from → $to, с обрывами перехода и без: как в чистой базе',
    async (pair) => {
      const { from, a, to, b } = pair
      const base = await open(`${from}_${to}`)
      await setSettings(base, a)
      await load(base)
      const command = (...args: string[]) => runRouteCommand(base.app, args)
      for (const id of Object.keys(a.routes)) {
        if (!(Number(id) in b.routes)) await command('unset', id)
      }
      for (const id of a.skipped ?? []) await command('unskip', String(id))
      for (const [id, route] of Object.entries(b.routes)) {
        await command('set', id, ...route.filter((part) => part !== undefined))
      }
      for (const id of b.skipped ?? []) await command('skip', String(id))
      for (const at of CRASHES[ALLOWED.indexOf(pair) % CRASHES.length] ?? []) {
        expect(await loadUntil(base, at), `обрыва на ${at} не было`).toBeNull()
      }
      const actual = await outcome(base, await load(base))
      if (LEFT[to] && a.routes[2]) expect(actual.lines.join('\n')).toMatch(LEFT[to])
      else expect(actual).toEqual(cleanOf(to).expected)
    },
    60_000,
  )

  it('после отказа прежний маршрут вернули: загрузка, опрос и сверка идут', async () => {
    const { base, expected } = cleanOf('start')
    await expectRefused(base, START, MOVED)
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    expect((await runReconcile(syncOptions(base))).status).toBe('done')
    expect(await outcome(base, await load(base))).toEqual(expected)
  }, 60_000)

  it('воронка, где есть удалённое и правленое в CRM: смена проекта — отказ, база та же', async () => {
    const base = await open('meddled')
    await setSettings(base, START)
    await load(base)
    for (const [table, removed, edited] of [
      ['deal', 1010, 1018],
      ['task', 3014, 3020],
      ['note', 4006, 4008],
    ] as const) {
      await remove(base, table, table, removed)
      await edit(base, table, edited)
    }
    await expectRefused(base, START, MOVED)
  }, 60_000)

  it('привязки поправили после справочников, до первой сделки: лид — в воронке ALPI, дальше всё идёт', async () => {
    const base = await open('after_dictionaries')
    const first = await load(base, { entities: ['user', 'dictionary', 'field'] })
    expect(loadFailures(finished(first))).toEqual([])
    await runRouteCommand(base.app, ['set', '1', 'franch'])
    await runRouteCommand(base.app, ['set', '2', 'alpi'])

    expect(await outcome(base, await load(base))).toEqual(cleanOf('swapped').expected)
    const own = (await details(base)).filter((line) => line.includes(LEAD))
    expect(own).toEqual([expect.stringMatching(/^alpi .*\| pd-2 \|/)])
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    expect((await runReconcile(syncOptions(base))).status).toBe('done')
    expect(await outcome(base, await load(base))).toEqual(cleanOf('swapped').expected)
  }, 60_000)

  it.each([
    ['moved', 'start'],
    ['moved', 'unrouted'],
    ['moved', 'skipped'],
    ['start', 'swapped'],
    ['franch', 'code'],
  ])(
    'справочники с привязками %s, затем %s и вся загрузка: видимость полей и фильтры — как в чистой базе',
    async (from, to) => {
      const base = await open(`early_${from}_${to}`)
      const [before, after] = [SETTINGS[from], SETTINGS[to]]
      if (!before || !after) throw new Error('нет настроек')
      await setSettings(base, before)
      await load(base, { entities: ['user', 'dictionary', 'field'] })
      await setSettings(base, after)
      expect(await outcome(base, await load(base))).toEqual(cleanOf(to).expected)

      const clean = await visibleFields(cleanOf(to).base)
      expect(await visibleFields(base)).toEqual(clean)
      expect(await filterReasons(base)).toEqual(await filterReasons(cleanOf(to).base))

      // Опрос с правкой одной сделки, у которой этих полей нет, и сверка видимость не меняют.
      const settled = await fieldPipelines(base)
      for (const [i, run] of [runPoll, runReconcile, runPoll, runReconcile].entries()) {
        base.fake.change('deals', 1003, {
          custom_fields: {},
          update_time: new Date(NOW.getTime() + i * 1000).toISOString(),
        })
        expect((await run(syncOptions(base))).status).toBe('done')
        expect(await fieldPipelines(base), `проход ${i + 1}`).toEqual(settled)
      }
      await load(base)
      expect(await fieldPipelines(base)).toEqual(settled)
    },
    60_000,
  )

  it('значение поля пришло в прежний проект позже — поле открывается и остаётся открытым', async () => {
    const base = await open('early_filled_later')
    await setSettings(base, MOVED)
    await load(base, { entities: ['user', 'dictionary', 'field'] })
    await runRouteCommand(base.app, ['set', '2', 'franch'])
    await load(base)
    const seen = async () => (await fieldPipelines(base))['alpi | Лише 2, порожнє в 1']
    expect(await seen()).toBe('pd-2')

    const change = (id: number, filled: Record<string, unknown>, second: number) =>
      base.fake.change('deals', id, {
        custom_fields: filled,
        update_time: new Date(NOW.getTime() + second * 1000).toISOString(),
      })
    change(1003, filledIn(2), 1)
    await runPoll(syncOptions(base))
    change(1005, {}, 2)
    for (const run of [runPoll, runReconcile, runPoll]) {
      await run(syncOptions(base))
      expect(await seen()).toBe('all')
    }
    // Единственную сделку со значением удалили: в корзине значение не считается.
    base.fake.remove('deals', 1003)
    await runReconcile(syncOptions(base))
    await runPoll(syncOptions(base))
    expect(await seen()).toBe('pd-2')
  }, 60_000)

  it('пустая копия воронки: фильтр по ней — другого проекта, а не пустой', async () => {
    const base = await open('early_filters')
    await setSettings(base, MOVED)
    await load(base, { entities: ['user', 'dictionary', 'field'] })
    // Привязка верная, сделок ещё нет: воронка — своя.
    expect((await filterReasons(base))['alpi | 902']).not.toContain('other_project')
    await runRouteCommand(base.app, ['set', '2', 'franch'])
    await load(base)
    expect(await filterReasons(base)).toMatchObject({
      'alpi | 902': ['other_project'],
      'alpi | 903': ['both_projects'],
      'alpi | 904': ['other_project'],
      'franch | 901': ['other_project'],
    })
    expect(await fieldPipelines(base)).toMatchObject({
      'alpi | Лише воронка 1': 'pd-1',
      'alpi | Лише воронка 2': 'all',
      // Значений в ALPI нет: поле осталось при пустой копии, в воронке 1 его не видно.
      'alpi | Лише 2, порожнє в 1': 'pd-2',
      'alpi | Обидві, порожнє в 1': 'pd-2',
      'alpi | Усюди, порожнє в 1': 'pd-2',
      'franch | Лише воронка 1': 'all',
      'franch | Лише воронка 2': 'pd-2',
    })
  }, 60_000)

  it.each([['unset'], ['skip']])(
    'маршрут загруженной воронки сняли (%s): её сделки в CRM, и видимость полей и фильтры прежние',
    async (action) => {
      const base = await open(`left_${action}`)
      await setSettings(base, MOVED)
      await load(base)
      const before = [await fieldPipelines(base), await filterReasons(base)]
      expect(before[0]).toMatchObject({ 'alpi | Лише воронка 2': 'pd-2' })
      await runRouteCommand(base.app, ['unset', '2'])
      if (action === 'skip') await runRouteCommand(base.app, ['skip', '2'])
      await load(base)
      expect([await fieldPipelines(base), await filterReasons(base)]).toEqual(before)
    },
    60_000,
  )

  it('совет загрузки: свой код воронки назван; сделки в обоих проектах — только новая база', async () => {
    const base = await open('advice')
    await setSettings(base, { routes: { 1: ['alpi'], 2: ['franch', 'inshyi'] } })
    await load(base)
    await setSettings(base, { routes: { 1: ['alpi'], 2: ['alpi', 'svii'] } })
    const message = async () => String(await load(base).catch((error: Error) => error.message))
    const own = await message()
    expect(own).toContain('верните её: pnpm stand route set 2 franch inshyi. Верна новая')
    expect(own).toContain('pnpm stand route set 2 alpi svii и остальные привязки')
    await expect(runRouteCommand(base.app, ['set', '2', 'alpi', 'svii'])).rejects.toThrow(
      /pnpm stand route set 2 alpi svii и остальные/,
    )

    // Воронка 2 связана ещё и с воронкой ALPI, где есть сделки.
    await sql`
      insert into external_link (project_id, entity_type, entity_id, source, external_id)
      select l.project_id, l.entity_type, l.entity_id, l.source, '2' from external_link l
      join project p on p.id = l.project_id
      where p.code = 'alpi' and l.entity_type = 'pipeline' and l.external_id = '1'
    `.execute(base.owner)
    const both = await message()
    expect(both).toContain('Прежнюю привязку не вернуть')
    expect(both).toContain('pnpm stand delete')
    expect(both).not.toContain('route set 2 franch')
  }, 60_000)

  it('все сделки воронки в корзине: они в счёт, проект не сменить', async () => {
    const base = await openBase('all_trashed', () => {})
    await load(base)
    await sql`update deal set deleted_at = now() where project_id =
      (select id from project where code = 'franch')`.execute(base.owner)
    await expect(runRouteCommand(base.app, ['set', '2', 'alpi'])).rejects.toThrow(
      /«franch», 25 вместе с корзиной/,
    )
  }, 60_000)
})

describe('сделку перенесли в воронку другого проекта в самом Pipedrive', () => {
  const T = (month: number) => `2026-0${month}-01T00:00:00Z`
  const noteTime = (at: string) => at.replace('T', ' ').replace('Z', '')
  const toAlpi = { pipeline_id: 1, stage_id: 11 }
  const toFranch = { pipeline_id: 2, stage_id: 21 }
  const about = async (base: Base) =>
    (await live(base)).filter((line) => /(deal 1002|task 3002|note 4002) \|/.test(line))
  const all = (code: string) =>
    ['deal 1002', 'note 4002', 'task 3002'].map((name) =>
      expect.stringContaining(`${code} | ${name} |`),
    )
  /** Чем изменение доходит до CRM. */
  const WAYS: [string, (base: Base) => Promise<unknown>][] = [
    ['загрузка', (base) => load(base)],
    ['опрос', (base) => runPoll(syncOptions(base))],
  ]

  it.each(WAYS)(
    '%s: она, её задача и заметка переходят, а копия в корзине отказа не даёт',
    async (name, bring) => {
      const base = await openBase(`pd_move_${name === 'опрос' ? 'poll' : 'load'}`, () => {})
      await load(base)
      base.fake.change('deals', 1002, { ...toAlpi, update_time: T(1) })
      await bring(base)
      expect(await about(base)).toEqual(all('alpi'))
      expect((await recordSets(base.owner)).join('\n')).toMatch(/franch \| deal 1002 .*в корзине/)

      await runRouteCommand(base.app, ['set', '1', 'alpi'])
      await runRouteCommand(base.app, ['set', '2', 'franch'])
      expect((await runPoll(syncOptions(base))).status).toBe('done')
      expect((await runReconcile(syncOptions(base))).status).toBe('done')
      expect(lines(finished(await load(base)))).toEqual([])
      expect(await about(base)).toEqual(all('alpi'))
    },
    60_000,
  )

  it.each(WAYS)(
    '%s: копии удалил пользователь, новая версия их вернула, и сделка переехала назад: всё живо',
    async (name, bring) => {
      const base = await openBase(`pd_back_${name === 'опрос' ? 'poll' : 'load'}`, () => {})
      await load(base)
      await remove(base, 'task', 'task', 3002)
      await remove(base, 'note', 'note', 4002)
      base.fake.change('deals', 1002, { ...toAlpi, update_time: T(1) })
      await bring(base)
      // Удалённое пользователем переезд сделки не возвращает.
      expect(await about(base)).toEqual([expect.stringContaining('alpi | deal 1002 |')])

      base.fake.change('activities', 3002, { update_time: T(2) })
      base.fake.change('notes', 4002, { update_time: noteTime(T(2)) })
      await bring(base)
      expect(await about(base)).toEqual(all('alpi'))

      base.fake.change('deals', 1002, { ...toFranch, update_time: T(3) })
      await bring(base)
      expect(await about(base)).toEqual(all('franch'))
      expect(lines(finished(await load(base)))).toEqual([])
      expect(await about(base)).toEqual(all('franch'))
    },
    60_000,
  )
})

describe('то, что удалили или перенесли в CRM', () => {
  it('удалённую запись повтор загрузки не возвращает', async () => {
    const base = await open('deleted_by_user')
    await load(base)
    await remove(base, 'deal', 'deal', 1006)
    await remove(base, 'task', 'task', 3008)
    await remove(base, 'note', 'note', 4010)
    await remove(base, 'deal', 'lead', LEAD)
    for (const _ of [1, 2]) {
      const result = finished(await load(base))
      const records = (await live(base)).join('\n')
      expect(records).not.toMatch(/\| (deal 1006|task 3008|note 4010|lead \S+) \|/)
      // Соседние — на месте.
      expect(records).toMatch(/\| deal 1008 \|/)
      expect(lines(result)).toEqual([])
    }
  }, 60_000)

  it('контакт, удалённый в одном проекте, в другом заводится для своей открытой сделки, а в том же — потеря', async () => {
    const base = await openBase('party_deleted_by_user', (state) => {
      state.deals.set(1060, deal(60, { person_id: 960, org_id: 860, pipeline_id: 1, stage_id: 11 }))
      state.persons.set(960, person(960, { org_id: 860 }))
      state.organizations.set(860, { ...state.organizations.get(801), id: 860 })
    })
    await load(base)
    await remove(base, 'contact', 'contact', 960)
    await remove(base, 'organization', 'organization', 860)
    const inFranch = { person_id: 960, org_id: 860, pipeline_id: 2, stage_id: 21, status: 'open' }
    base.fake.state.deals.set(1061, deal(61, inFranch))
    expect(loadFailures(finished(await load(base)))).toEqual([])
    expect(await live(base)).toContainEqual(
      expect.stringMatching(/franch \| deal 1061 \| open \| контакт: contact 960/),
    )

    const inAlpi = { person_id: 960, org_id: null, pipeline_id: 1, stage_id: 11, status: 'open' }
    base.fake.state.deals.set(1062, deal(62, inAlpi))
    expect(loadFailures(finished(await load(base)))).toContainEqual(
      expect.stringMatching(/deals: PENDING_LINK — 1 \(id 1062\)/),
    )
  }, 60_000)

  it('лид, который пользователь перенёс в другую воронку, остаётся в ней', async () => {
    const base = await open('lead_by_hand')
    await setSettings(base, MOVED)
    await load(base)
    await sql`
      with w as (
        select s.id as stage, p.id as pipeline from external_link l
        join pipeline p on p.id = l.entity_id::uuid join stage s on s.pipeline_id = p.id
        where l.entity_type = 'pipeline' and l.external_id = '2' order by s.position limit 1
      ), moved as (
        update deal set pipeline_id = w.pipeline, stage_id = w.stage, updated_at = now() from w
        where deal.id = (select entity_id::uuid from external_link where entity_type = 'lead')
        returning deal.id, deal.project_id, w.pipeline
      )
      insert into change_log (project_id, entity_type, entity_id, field, after)
      select project_id, 'deal', id, 'pipelineId', to_jsonb(pipeline) from moved
    `.execute(base.owner)
    // Новая версия лида и её повтор.
    const old = base.fake.state.leads.get(LEAD)
    base.fake.state.leads.set(LEAD, {
      ...old,
      title: 'Нова назва',
      update_time: '2027-01-01 00:00:00',
    })
    for (const _ of [1, 2]) {
      expect(lines(finished(await load(base)))).toEqual([])
      const own = (await details(base)).filter((line) => line.includes(LEAD))
      expect(own).toEqual([expect.stringMatching(/Нова назва \| pd-2 \|/)])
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
