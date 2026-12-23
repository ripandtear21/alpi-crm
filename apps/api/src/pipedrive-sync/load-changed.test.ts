import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { type LoadResult, loadFailures, loadReviews } from './load.ts'
import { deal } from './load-fake.ts'
import { setRoute, skipPipeline } from './routes.ts'
import {
  type Base,
  load,
  loadBench,
  openBase,
  type Raw,
  type State,
  stopAt,
} from './testing/load-bench.ts'
import { openIssueLines, recordSets } from './testing/record-sets.ts'

// Что меняется между обрывом загрузки и её продолжением (маршруты, список «не переносить», файлы
// архива) и что появляется в архиве посреди неё (сделка, дочитанная досвязыванием): в CRM то же,
// что у загрузки, которая знала это с начала (тикет crm-pipedrive-sync/31).

loadBench()

const finished = (result: LoadResult | null): LoadResult => {
  if (!result) throw new Error('загрузка не закончилась')
  return result
}
/** Сделки, задачи и заметки CRM, кроме корзины. */
const live = async (base: Base) =>
  (await recordSets(base.owner)).filter((line) => !line.includes('в корзине'))
const lines = (result: LoadResult) => [...loadFailures(result), ...loadReviews(result)]
async function outcome(base: Base, result: LoadResult | null) {
  return {
    records: await live(base),
    issues: (await openIssueLines(base.owner)).filter((line) => !line.includes(' NEW_USER')),
    lines: lines(finished(result)),
  }
}

/** Прерванная загрузка с настройками `change`, поставленными до неё и — в другой базе — после обрыва. */
async function changedBetween(
  name: string,
  change: (base: Base) => Promise<unknown>,
  state: (state: State) => void = () => {},
  before: (base: Base) => Promise<unknown> = async () => {},
) {
  const whole = await openBase(`${name}_whole`, state)
  await before(whole)
  await change(whole)
  const expected = await outcome(whole, await load(whole))
  const torn = await openBase(`${name}_torn`, state)
  await before(torn)
  const goOn = await stopAt(torn, 'note', 4005)
  expect(await load(torn), 'обрыва не было').toBeNull()
  await goOn()
  await change(torn)
  const log: string[] = []
  const result = await load(torn, { log: (message) => log.push(message) })
  return { expected, actual: await outcome(torn, result), log: log.join('\n'), torn }
}

const RESTART = 'Изменились проекты загрузки, маршруты воронок или список «не переносить»'

describe('настройки изменились между обрывом и продолжением', () => {
  it('маршрут ведёт в другой проект: сделки, задачи и заметки — там, в прежнем живых нет', async () => {
    const { expected, actual, log, torn } = await changedBetween('route_moved', (base) =>
      setRoute(base.owner, { pipedrivePipelineId: 2, projectCode: 'alpi' }),
    )
    expect(expected.records.join('\n')).toContain('alpi | deal 1002')
    expect(expected.lines).toEqual([])
    expect(actual).toEqual(expected)
    expect(log).toContain(RESTART)
    // Прежний проект пустеет: копии сделок, задач и заметок — в корзине.
    const trashed = (await recordSets(torn.owner)).filter((line) => line.includes('в корзине'))
    expect(trashed.join('\n')).toMatch(/franch \| deal 1002 .*в корзине/)
    // Строки товаров — у живой копии сделки.
    const { rows } = await sql<{ code: string; lines: number }>`
      select p.code, count(*)::int as lines from deal_product dp
      join deal d on d.id = dp.deal_id join project p on p.id = d.project_id
      where d.deleted_at is null group by 1
    `.execute(torn.owner)
    expect(rows.map((row) => row.code)).toEqual(['alpi'])
  })

  const pipeline9 = (state: State) => {
    state.deals.set(1060, deal(60, { pipeline_id: 9, stage_id: 91, person_id: 901 }))
    state.activities.set(3060, { ...state.activities.get(3001), id: 3060, deal_id: 1060 })
  }

  it('воронке задали маршрут: её воронка, этапы и сделки записаны', async () => {
    const { expected, actual } = await changedBetween(
      'route_added',
      (base) => setRoute(base.owner, { pipedrivePipelineId: 2, projectCode: 'franch' }),
      () => {},
      (base) =>
        base.owner.deleteFrom('pipedrive_route').where('pipedrive_pipeline_id', '=', 2).execute(),
    )
    expect(expected.lines).toEqual([])
    // Контакт без маршрута уже записан в ALPI, и копия там остаётся: заметка контакта двух
    // проектов — в проекте по умолчанию. Она одна, а остальное — как у загрузки с маршрутом с начала.
    const shared = ({ records, ...rest }: typeof actual) => ({
      ...rest,
      records: records
        .map((line) => (/ note .*контакт: /.test(line) ? line.replace(/^\w+/, '*') : line))
        .sort(),
    })
    expect(shared(actual)).toEqual(shared(expected))
  })

  it('воронку внесли в список «не переносить»: проблем и потерь нет', async () => {
    const { expected, actual } = await changedBetween(
      'route_skipped',
      (base) => skipPipeline(base.owner, 9),
      pipeline9,
    )
    expect(expected.lines).toEqual([])
    expect(actual).toEqual(expected)
  })

  it('воронку, чьи сделки уже записаны, решили не переносить: потеря с понятным советом, не код 0', async () => {
    const { expected, actual } = await changedBetween('written_skipped', async (base) => {
      // До обрыва воронка 2 записана; в другой базе решение принято до загрузки.
      await base.owner
        .deleteFrom('pipedrive_route')
        .where('pipedrive_pipeline_id', '=', 2)
        .execute()
      await skipPipeline(base.owner, 2)
    })
    expect(expected.lines).toEqual([])
    expect(actual.lines.join('\n')).toMatch(
      /deals: воронку решено не переносить, а сделка уже в CRM — \d+ .*верните воронке маршрут/,
    )
    expect(actual.lines.join('\n')).not.toContain('NO_ROUTE')
  })

  it('сменили только код воронки: в CRM — новый', async () => {
    const { actual, expected, torn } = await changedBetween('route_code', (base) =>
      setRoute(base.owner, {
        pipedrivePipelineId: 2,
        projectCode: 'franch',
        pipelineCode: 'novyi_kod',
      }),
    )
    expect(actual).toEqual(expected)
    const codes = await torn.owner.selectFrom('pipeline').select('code').execute()
    expect(codes.map((row) => row.code)).toContain('novyi_kod')
  })

  it('продолжение другим набором: записанное до смены маршрута не считается готовым', async () => {
    const base = await openBase('route_entities', () => {})
    const goOn = await stopAt(base, 'note', 4005)
    expect(await load(base)).toBeNull()
    await goOn()
    await setRoute(base.owner, { pipedrivePipelineId: 2, projectCode: 'alpi' })
    const partial = finished(await load(base, { entities: ['note'] }))
    expect(loadFailures(partial).join('\n')).toMatch(/не дописана \(user, dictionary, .*deal/)
    expect(lines(finished(await load(base)))).toEqual([])
    expect((await live(base)).join('\n')).not.toContain('franch | deal 1002')
  })

  it('маршрут сменили, пока загрузка шла: она не заканчивается удачно, следующая начинает заново', async () => {
    const base = await openBase('route_meanwhile', () => {})
    let changed = false
    const log = async (message: string) => {
      if (changed || message !== 'Запись: note') return
      changed = true
      await setRoute(base.owner, { pipedrivePipelineId: 2, projectCode: 'alpi' })
    }
    const first = load(base, { log: (message) => void log(message) })
    await expect(first).rejects.toThrow(/изменились, пока загрузка шла/)
    expect(lines(finished(await load(base)))).toEqual([])
    expect((await live(base)).join('\n')).toContain('alpi | deal 1002')
  })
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
