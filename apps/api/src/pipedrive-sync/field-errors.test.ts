import { sql } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import {
  FIELD_PURGED,
  FIELD_REJECTED,
  FIELD_RULE_CONFLICT,
  fieldFailure,
  UNMAPPED_FIELD,
} from './fields.ts'
import { DEAL_REJECTED } from './issues.ts'
import { LinkTaken } from './links.ts'
import { failedRecords, type LoadResult, loadFailures } from './load.ts'
import { CITY_KEY, person, SOURCE_KEY } from './load-fake.ts'
import { type FieldCache, newFieldCache, runPoll, runRefresh } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { runRouteCommand } from './routes.ts'
import {
  type Base,
  load,
  loadBench,
  NOW,
  openBase,
  type Raw,
  type State,
  setSettings,
  stopAt,
  syncOptions,
} from './testing/load-bench.ts'
import { idOf, projectOf } from './testing/moved-deal.ts'
import { openIssueLines } from './testing/record-sets.ts'

// Поле, которое база не приняла, не останавливает перенос (тикет crm-pipedrive-sync/48): оно пропущено с
// проблемой, остальное записано, временная ошибка обрывает проход, как раньше. Настоящий PostgreSQL
// против поддельного Pipedrive, данные выдуманные. Описания опрос читает раз в час, минуты — от NOW.

loadBench()
vi.setConfig({ testTimeout: 120_000 })

const key = (letter: string) => `${letter}${'48'.padStart(39, '0')}`
const WAY = key('a')
const BAD = key('b')
const GOOD = key('c')
const LEVEL = key('d')
const SIZE = key('e')

const AT = '2026-12-14T08:50:00Z'
const LATER = '2026-12-14T08:55:00Z'
/** Название, которое база этих тестов не принимает (test_name, 23514). */
const BAD_NAME = 'Таємна назва'
const SECRET = 'Таємне значення'

const FIELD_PATHS = ['activityFields', 'dealFields', 'organizationFields', 'personFields'].map(
  (name) => `/api/v2/${name}`,
)

const field = (
  code: string,
  name: string,
  labels?: readonly string[],
  pipelines?: readonly number[],
) => ({
  field_name: name,
  field_code: code,
  field_type: labels ? 'enum' : 'varchar',
  options: labels?.map((label, i) => ({ id: i + 1, label })) ?? null,
  is_custom_field: true,
  ui_visibility: pipelines
    ? { show_in_pipelines: { show_in_all: false, pipeline_ids: pipelines } }
    : {},
  important_fields: { enabled: false },
})
const labelField = (labels: string[], field_code = 'label') => ({
  field_name: 'Мітка',
  field_code,
  field_type: 'set',
  options: labels.map((label, i) => ({ id: i + 1, label, color: 'red' })),
  is_custom_field: false,
})
const cityField = field(CITY_KEY, 'Місто')
const wayField = field(WAY, 'Спосіб', ['Перший'])

const options = (base: Base, fieldCache: FieldCache, minutes: number) => ({
  ...syncOptions(base),
  fieldCache,
  now: () => new Date(NOW.getTime() + minutes * 60_000),
})

/** База, где поля сделок — `fields`, а до загрузки записи изменены `change`. */
async function described(name: string, fields: Raw[], change: (state: State) => void) {
  const base = await openBase(name, (state) => {
    const { deals, persons, organizations } = state
    deals.set(1005, { ...deals.get(1005), custom_fields: { [WAY]: 1 } })
    persons.set(905, { ...persons.get(905), custom_fields: { [LEVEL]: 1 } })
    organizations.set(805, { ...organizations.get(805), custom_fields: { [SIZE]: 1 } })
    change(state)
  })
  for (const [table, column] of [
    ['field_definition', 'name_uk'],
    ['deal_label', 'name'],
  ] as const) {
    await sql`
      alter table ${sql.table(table)}
        add constraint test_name check (${sql.ref(column)} <> ${sql.lit(BAD_NAME)})
    `.execute(base.owner)
  }
  base.fake.extra.dealFields = fields
  base.fake.extra.personFields = [
    field(SOURCE_KEY, 'Джерело'),
    field(LEVEL, 'Рівень', ['Перший', 'Другий']),
  ]
  base.fake.extra.organizationFields = [field(SIZE, 'Розмір', ['Мала', 'Велика'])]
  return base
}

/** База после загрузки и опроса, который только что прочитал описания. */
async function opened(name: string) {
  const base = await described(name, [cityField, wayField], () => {})
  expect(await load(base)).not.toBeNull()
  const cache = newFieldCache()
  await runPoll(options(base, cache, 0))
  return { base, cache }
}

const describeDeals = ({ fake }: Base, ...fields: Raw[]) => {
  fake.extra.dealFields = fields
}

const setDeal = ({ fake }: Base, id: number, custom_fields: Raw, update_time = AT) =>
  fake.change('deals', id, { custom_fields, update_time })

const asked = ({ fake }: Base) =>
  fake
    .paths()
    .filter((path) => FIELD_PATHS.includes(path))
    .sort()

/** Своё поле записи по названию, у списка — название варианта; поля или значения нет — null. */
async function customValue(
  { owner }: Base,
  type: 'deal' | 'contact' | 'organization',
  id: number,
  name: string,
) {
  const { rows } = await sql<{ value: string | null }>`
    select coalesce(
      (select o.name_uk from field_option o where o.id::text = t.custom ->> d.code),
      t.custom ->> d.code
    ) as value
    from external_link l join project p on p.id = l.project_id
    join ${sql.table(type)} t on t.id::text = l.entity_id
    join field_definition d on d.project_id = p.id and d.entity = ${type} and d.name_uk = ${name}
    where p.code = 'alpi' and l.entity_type = ${type} and l.external_id = ${String(id)}
  `.execute(owner)
  return rows[0]?.value ?? null
}

/** Открытые проблемы полей. */
const problems = async ({ owner }: Base) =>
  (await openIssueLines(owner)).filter((line) => line.includes('_field '))

const rejected = (id: string, code = FIELD_REJECTED) => `deal_field ${id} ${code} блокирует`
const waits = (id: string) => `deal_field ${id} ${UNMAPPED_FIELD}`

/** Все строки проблем поля `id`, и закрытые: проблема не множится. */
async function issueRows({ owner }: Base, id: string, code: string) {
  const { rows } = await sql<{ line: string }>`
    select to_jsonb(i)::text as line from pipedrive_issue i
    where i.pipedrive_id = ${id} and i.code = ${code}
  `.execute(owner)
  return rows.map((row) => row.line)
}

async function cursors({ owner }: Base) {
  const { rows } = await sql`
    select entity, last_update_time from pipedrive_cursor order by entity
  `.execute(owner)
  return rows
}

/**
 * Поле `name` в воронке `pipeline` обязательно с этапа `stage` (номер Pipedrive), без него — при
 * выигрыше; возвращает «правила поля сняты».
 */
async function requireFrom(
  base: Base,
  name: string,
  pipeline: string,
  stage: string | null = null,
) {
  const { rows } = await sql<{ id: string }>`
    update field_definition set required = 'stages'
    where project_id = ${projectOf(base, 'alpi')}::uuid and name_uk = ${name} returning id
  `.execute(base.owner)
  const id = rows[0]?.id ?? ''
  await sql`
    insert into field_required_stage (project_id, field_id, pipeline_id, stage_id)
    select p.project_id, ${id}::uuid, p.id, l.entity_id::uuid
    from pipeline p left join external_link l
      on l.project_id = p.project_id and l.entity_type = 'stage' and l.external_id = ${stage}
    where p.project_id = ${projectOf(base, 'alpi')}::uuid and p.code = ${pipeline}
  `.execute(base.owner)
  return () =>
    sql`delete from field_required_stage where field_id = ${id}::uuid`.execute(base.owner)
}

/** Воронки ALPI, где видно поле `name` («усі» — во всех), и воронки его правил, с этапом — «воронка:этап». */
async function visibility(base: Base, name: string) {
  const { rows } = await sql<{ seen: string; rules: string | null }>`
    select
      case when d.pipeline_visibility = 'all' then 'усі' else (
        select string_agg(p.code, ', ' order by p.code) from field_pipeline v
        join pipeline p on p.id = v.pipeline_id where v.field_id = d.id
      ) end as seen,
      (select string_agg(concat_ws(':', p.code, l.external_id), ', ' order by p.code)
        from field_required_stage r join pipeline p on p.id = r.pipeline_id
        left join external_link l on l.entity_type = 'stage' and l.entity_id = r.stage_id::text
        where r.field_id = d.id) as rules
    from field_definition d
    where d.project_id = ${projectOf(base, 'alpi')}::uuid and d.name_uk = ${name}
  `.execute(base.owner)
  return rows[0]
}

/** Воронки 1 и 2 — в ALPI; «Спосіб» видно в воронке 1, и там оно обязательно при выигрыше. */
async function ruled(name: string) {
  const fields = [cityField, field(WAY, 'Спосіб', ['Перший'], [1])]
  const base = await described(name, fields, () => {})
  await setSettings(base, { routes: { 1: ['alpi'], 2: ['alpi'] } })
  expect(await load(base)).not.toBeNull()
  const cache = newFieldCache()
  await runPoll(options(base, cache, 0))
  expect(await problems(base)).toEqual([])
  return { base, cache, drop: await requireFrom(base, 'Спосіб', 'pd-1') }
}

/** База, где до загрузки у сделки 1003 есть значение поля, которое база не примет, и поля рядом. */
const withBadField = (name: string) =>
  described(
    name,
    [field(BAD, BAD_NAME), cityField, wayField, field(GOOD, 'Нове поле')],
    ({ deals }) => {
      const custom_fields = { [BAD]: SECRET, [GOOD]: 'Значення' }
      deals.set(1003, { ...deals.get(1003), custom_fields })
    },
  )

/** Ошибки записи в итоге загрузки и строки, из-за которых её код выхода — 1. */
const failed = (result: LoadResult | null) => result && failedRecords(result)
const failures = (result: LoadResult | null) => result && loadFailures(result)
const NOT_WRITTEN = 'Не записано записей: 1 — id и коды в итоге'

/** Новое поле `name` база не принимает с кодом `code`; возвращает «причина ушла». */
async function failInsert({ owner }: Base, name: string, code: string) {
  await sql`
    create function test_field() returns trigger language plpgsql as $$
    begin
      if new.name_uk = ${sql.lit(name)} then
        raise exception 'збій' using errcode = ${sql.lit(code)};
      end if;
      return new;
    end $$
  `.execute(owner)
  await sql`
    create trigger test_field before insert on field_definition
      for each row execute function test_field()
  `.execute(owner)
  return async () => {
    await sql`drop trigger test_field on field_definition`.execute(owner)
    await sql`drop function test_field()`.execute(owner)
  }
}

describe('одно поле база не принимает никогда', () => {
  it.each([
    ['опрос', 'poll', [61, 122, 183]],
    ['ночная сверка', 'night', [31, 32, 33]],
  ] as const)(
    '%s: остальные поля и записи на месте, проблема одна, поле исправили — значение дошло',
    async (_, name, [first, second, third]) => {
      const { base, cache } = await opened(`field_${name}`)
      const { fake } = base
      const log: string[] = []
      const pass = async (minutes: number) => {
        const run = name === 'poll' ? runPoll : runReconcile
        const own = { ...options(base, cache, minutes), log: (line: string) => log.push(line) }
        expect((await run(own)).status).toBe('done')
      }
      const before = await cursors(base)
      describeDeals(base, field(BAD, BAD_NAME), cityField, wayField, field(GOOD, 'Нове поле'))
      setDeal(base, 1003, { [BAD]: SECRET, [GOOD]: 'Значення', [WAY]: 1 })
      fake.change('persons', 903, { custom_fields: { [LEVEL]: 2 }, update_time: AT })
      fake.change('organizations', 803, { custom_fields: { [SIZE]: 2 }, update_time: AT })
      fake.change('activities', 3001, { subject: 'Нова тема', update_time: AT })

      await pass(first)
      expect(await customValue(base, 'deal', 1003, 'Нове поле')).toBe('Значення')
      expect(await customValue(base, 'deal', 1003, 'Спосіб')).toBe('Перший')
      expect(await customValue(base, 'contact', 903, 'Рівень')).toBe('Другий')
      expect(await customValue(base, 'organization', 803, 'Розмір')).toBe('Велика')
      const { rows: tasks } = await sql<{ subject: string }>`
        select subject from task where id = ${await idOf(base, 'alpi', 'task', 3001)}::uuid
      `.execute(base.owner)
      expect(tasks).toEqual([{ subject: 'Нова тема' }])
      expect(await problems(base)).toEqual([rejected(BAD), waits(BAD)])
      if (name === 'poll') expect(await cursors(base)).not.toEqual(before)
      expect(log.filter((line) => line.includes(`${BAD} 23514`))).toHaveLength(1)
      expect(log.filter((line) => line.includes('Таємн'))).toEqual([])

      // В том же часу описания не читаются заново, дальше — раз в час, и проблема остаётся одна.
      fake.mark()
      await runPoll(options(base, cache, first + 1))
      expect(asked(base)).toEqual([])
      expect(await problems(base)).toEqual([rejected(BAD), waits(BAD)])
      fake.mark()
      await pass(second)
      expect(asked(base)).toEqual(FIELD_PATHS)
      expect(await problems(base)).toEqual([rejected(BAD), waits(BAD)])
      const rows = await issueRows(base, BAD, FIELD_REJECTED)
      expect(rows).toHaveLength(1)
      expect(rows[0]).not.toContain('Таємн')

      describeDeals(
        base,
        field(BAD, 'Відкрита назва'),
        cityField,
        wayField,
        field(GOOD, 'Нове поле'),
      )
      await pass(third)
      expect(await customValue(base, 'deal', 1003, 'Відкрита назва')).toBe(SECRET)
      expect(await customValue(base, 'deal', 1003, 'Нове поле')).toBe('Значення')
      expect(await problems(base)).toEqual([])
      expect(await issueRows(base, BAD, FIELD_REJECTED)).toHaveLength(1)
    },
  )

  it('перечитывание по id: запись записана, поле прежнее, описания служат час', async () => {
    const { base, cache } = await opened('field_refresh')
    setDeal(base, 1003, { [CITY_KEY]: 'Львів' })
    await runPoll(options(base, cache, 1))
    describeDeals(base, field(CITY_KEY, BAD_NAME), wayField)
    base.fake.change('persons', 903, { custom_fields: { [LEVEL]: 2 }, update_time: AT })
    const log: string[] = []
    const refresh = (minutes: number) =>
      runRefresh(
        { ...options(base, cache, minutes), log: (line) => log.push(line) },
        { entity: 'contact', pipedriveId: 903 },
      )
    base.fake.mark()
    expect(await refresh(61)).toBe('written')
    expect(asked(base)).toEqual(FIELD_PATHS)
    expect(log).toEqual([expect.stringContaining(`${CITY_KEY} 23514`)])
    expect(await customValue(base, 'contact', 903, 'Рівень')).toBe('Другий')
    expect(await customValue(base, 'deal', 1003, 'Місто')).toBe('Львів')
    expect(await problems(base)).toEqual([rejected(CITY_KEY)])
    base.fake.mark()
    await refresh(62)
    expect(asked(base)).toEqual([])

    describeDeals(base, field(CITY_KEY, 'Населений пункт'), wayField)
    await runPoll(options(base, cache, 122))
    expect(await customValue(base, 'deal', 1003, 'Населений пункт')).toBe('Львів')
    expect(await problems(base)).toEqual([])
  })

  it('первичная загрузка: доходит до конца с ошибкой поля, исправленное поле дописывает опрос', async () => {
    const base = await withBadField('field_load')
    const first = await load(base)
    expect(failed(first)).toEqual([{ entity: 'field', id: BAD, code: '23514' }])
    expect(failures(first)).toEqual([NOT_WRITTEN])
    expect(await customValue(base, 'deal', 1003, 'Нове поле')).toBe('Значення')
    expect(await customValue(base, 'deal', 1005, 'Спосіб')).toBe('Перший')
    expect(await problems(base)).toEqual([rejected(BAD), waits(BAD)])

    describeDeals(base, field(BAD, 'Відкрита назва'), cityField, wayField, field(GOOD, 'Нове поле'))
    await runPoll(options(base, newFieldCache(), 1))
    expect(await customValue(base, 'deal', 1003, 'Відкрита назва')).toBe(SECRET)
    expect(await problems(base)).toEqual([])
    expect(failed(await load(base))).toEqual([])
  })

  it('прерванная загрузка: поле записал опрос — в итоге продолжения его ошибки нет', async () => {
    const base = await withBadField('field_resumed')
    const resume = await stopAt(base, 'task', 3018)
    expect(await load(base)).toBeNull()
    await resume()
    expect(await problems(base)).toEqual([rejected(BAD), waits(BAD)])
    describeDeals(base, field(BAD, 'Відкрита назва'), cityField, wayField, field(GOOD, 'Нове поле'))
    await runPoll(options(base, newFieldCache(), 1))
    expect(await problems(base)).toEqual([])
    expect(failed(await load(base))).toEqual([])
    expect(await customValue(base, 'deal', 1003, 'Відкрита назва')).toBe(SECRET)
  })

  it('воронки сменились, а правило «обязательно с этапа» остаётся на видимой — это не отказ', async () => {
    const { base, cache } = await ruled('field_rule_kept')
    for (const [minutes, pipelines, seen] of [
      [61, [1, 2], 'pd-1, pd-2'],
      [122, undefined, 'усі'],
      [183, [1], 'pd-1'],
    ] as const) {
      describeDeals(base, cityField, field(WAY, 'Спосіб', ['Перший'], pipelines))
      await runPoll(options(base, cache, minutes))
      expect(await visibility(base, 'Спосіб')).toEqual({ seen, rules: 'pd-1' })
      expect(await problems(base)).toEqual([])
    }
  })

  it('два правила, при выигрыше и с этапа: поле показали во всех воронках и обратно — оба прежние', async () => {
    const { base, cache } = await ruled('field_rules_two')
    describeDeals(base, cityField, field(WAY, 'Спосіб', ['Перший'], [1, 2]))
    await runPoll(options(base, cache, 61))
    await requireFrom(base, 'Спосіб', 'pd-2', '21')
    for (const [minutes, pipelines, seen] of [
      [122, undefined, 'усі'],
      [183, [1, 2], 'pd-1, pd-2'],
    ] as const) {
      describeDeals(base, cityField, field(WAY, 'Спосіб', ['Перший'], pipelines))
      await runPoll(options(base, cache, minutes))
      expect(await visibility(base, 'Спосіб')).toEqual({ seen, rules: 'pd-1, pd-2:21' })
      expect(await problems(base)).toEqual([])
    }
  })

  it('правило «обязательно с этапа» на воронке, которую убрали: оно и значения целы, новый вариант ждёт', async () => {
    const { base, cache, drop } = await ruled('field_rule')
    describeDeals(
      base,
      cityField,
      field(WAY, 'Спосіб', ['Перший', 'Другий'], [2]),
      field(GOOD, 'Нове поле'),
    )
    setDeal(base, 1003, { [WAY]: 2, [GOOD]: 'Значення' })
    await runPoll(options(base, cache, 61))
    expect(await problems(base)).toEqual([rejected(WAY, FIELD_RULE_CONFLICT), waits(WAY)])
    expect(await visibility(base, 'Спосіб')).toEqual({ seen: 'pd-1', rules: 'pd-1' })
    expect(await customValue(base, 'deal', 1005, 'Спосіб')).toBe('Перший')
    expect(await customValue(base, 'deal', 1003, 'Спосіб')).toBeNull()
    expect(await customValue(base, 'deal', 1003, 'Нове поле')).toBe('Значення')

    await drop()
    await runPoll(options(base, cache, 122))
    expect(await customValue(base, 'deal', 1003, 'Спосіб')).toBe('Другий')
    expect(await visibility(base, 'Спосіб')).toEqual({ seen: 'pd-2', rules: null })
    expect(await problems(base)).toEqual([])
  })

  it('поле окончательно удалили в CRM: проблема держится и в проходах без его значений', async () => {
    const { base, cache } = await opened('field_purged')
    await sql`
      update field_definition set archived_at = now() - interval '40 days' where name_uk = 'Спосіб'
    `.execute(base.owner)
    await sql`delete from field_definition where name_uk = 'Спосіб'`.execute(base.owner)
    await sql`update deal set custom = '{}'`.execute(base.owner)
    await runReconcile(options(base, cache, 31))
    expect(await problems(base)).toContain(rejected(WAY, FIELD_PURGED))
    base.fake.mark()
    await runPoll(options(base, cache, 95))
    expect(asked(base)).toEqual(FIELD_PATHS)
    expect(await problems(base)).toContain(rejected(WAY, FIELD_PURGED))

    describeDeals(base, cityField)
    await runPoll(options(base, cache, 160))
    expect(await problems(base)).not.toContain(rejected(WAY, FIELD_PURGED))
  })

  it('не принято одно ждавшее значение: поле и значения других записей на месте, оно ждёт и доходит', async () => {
    const { base, cache } = await opened('field_value')
    setDeal(base, 1003, { [BAD]: 'Відмова', [GOOD]: 'Значення' })
    setDeal(base, 1007, { [BAD]: 'Прийнято' })
    setDeal(base, 1011, {}, LATER)
    await runPoll(options(base, cache, 30))
    expect(await problems(base)).toEqual([waits(BAD), waits(GOOD)])
    await sql`
      alter table deal add constraint test_custom check (custom::text not like '%Відмова%')
    `.execute(base.owner)
    describeDeals(base, field(BAD, 'Поле'), cityField, wayField, field(GOOD, 'Нове поле'))
    for (const minutes of [61, 122]) {
      await runPoll(options(base, cache, minutes))
      expect(await customValue(base, 'deal', 1003, 'Нове поле')).toBe('Значення')
      expect(await customValue(base, 'deal', 1007, 'Поле')).toBe('Прийнято')
      expect(await customValue(base, 'deal', 1003, 'Поле')).toBeNull()
      expect(await problems(base)).toEqual([rejected(BAD), waits(BAD)])
    }

    await sql`alter table deal drop constraint test_custom`.execute(base.owner)
    await runPoll(options(base, cache, 183))
    expect(await customValue(base, 'deal', 1003, 'Поле')).toBe('Відмова')
    expect(await problems(base)).toEqual([])
  })

  it('поле уже есть, а новую версию сделки база не приняла: прежняя цела, проблема у сделки одна, потом дошло', async () => {
    const { base, cache } = await opened('field_deal')
    await sql`
      alter table deal add constraint test_custom check (custom::text not like '%Відмова%')
    `.execute(base.owner)
    setDeal(base, 1001, { [CITY_KEY]: 'Відмова' })
    setDeal(base, 1003, { [CITY_KEY]: 'Львів' })
    const dealProblems = async () =>
      (await openIssueLines(base.owner)).filter((line) => line.startsWith('deal 1001 '))
    for (const minutes of [1, 2]) {
      expect((await runPoll(options(base, cache, minutes))).status).toBe('done')
      expect(await customValue(base, 'deal', 1001, 'Місто')).toBe('Київ-Тест')
      expect(await customValue(base, 'deal', 1003, 'Місто')).toBe('Львів')
      expect(await dealProblems()).toEqual([`deal 1001 ${DEAL_REJECTED} блокирует`])
    }
    const rows = await issueRows(base, '1001', DEAL_REJECTED)
    expect(rows).toHaveLength(1)
    expect(rows[0]).not.toContain('Відмова')

    await sql`alter table deal drop constraint test_custom`.execute(base.owner)
    await runReconcile(options(base, cache, 31))
    expect(await customValue(base, 'deal', 1001, 'Місто')).toBe('Відмова')
    expect(await dealProblems()).toEqual([])
  })

  it('значение в Pipedrive убрали, причину исправили: пустое поле не заводится, проблему закрывает сверка', async () => {
    const { base, cache } = await opened('field_emptied')
    describeDeals(base, field(BAD, BAD_NAME), cityField, wayField)
    setDeal(base, 1003, { [BAD]: SECRET })
    await runPoll(options(base, cache, 61))
    expect(await problems(base)).toEqual([rejected(BAD), waits(BAD)])

    describeDeals(base, field(BAD, 'Відкрита назва'), cityField, wayField)
    setDeal(base, 1003, {}, LATER)
    await runPoll(options(base, cache, 90))
    await runPoll(options(base, cache, 122))
    expect(await problems(base)).toContain(rejected(BAD))
    await runReconcile(options(base, cache, 123))
    expect(await problems(base)).not.toContain(rejected(BAD))
    const { rows } = await sql`
      select id from field_definition where name_uk = 'Відкрита назва'
    `.execute(base.owner)
    expect(rows).toEqual([])
  })

  it('справочник меток: опрос дошёл до конца, проблема поля меток одна на проект и закрылась сама', async () => {
    const { base, cache } = await opened('field_labels')
    describeDeals(base, cityField, wayField, labelField(['Гаряча', BAD_NAME]))
    setDeal(base, 1003, { [CITY_KEY]: 'Львів' })
    for (const minutes of [61, 122]) {
      const { status, entities } = await runPoll(options(base, cache, minutes))
      expect(status).toBe('done')
      // Отказ — ошибкой, а не выдуманным числом вариантов без метки.
      const { result } = entities.find(({ name }) => name === 'field') ?? {}
      expect(result?.failed.map(({ id, code }) => `${id} ${code}`)).toEqual([
        'label 23514',
        'label 23514',
      ])
      expect(result?.outcomes).not.toHaveProperty('labels_unmapped')
    }
    expect(await customValue(base, 'deal', 1003, 'Місто')).toBe('Львів')
    expect(await problems(base)).toEqual([rejected('label'), rejected('label')])
    expect(await issueRows(base, 'label', FIELD_REJECTED)).toHaveLength(2)

    describeDeals(base, cityField, wayField, labelField(['Гаряча', 'Нова']))
    await runPoll(options(base, cache, 183))
    expect(await problems(base)).toEqual([])
  })

  it.each([['label'], ['label_ids']])(
    'справочник меток в загрузке, ключ %s: отказ в итоге и в коде выхода, исправили — следующая загрузка чистая',
    async (code) => {
      const fields = [cityField, wayField, labelField(['Гаряча', BAD_NAME], code)]
      const base = await described(`field_load_${code}`, fields, () => {})
      const first = await load(base)
      expect(failed(first)).toEqual([{ entity: 'field', id: 'label', code: '23514' }])
      expect(failures(first)).toEqual([NOT_WRITTEN])
      describeDeals(base, cityField, wayField, labelField(['Гаряча', 'Нова'], code))
      const second = await load(base)
      expect(failed(second)).toEqual([])
      expect(failures(second)).toEqual([])
      expect(await problems(base)).toEqual([])
    },
  )

  it('поле дочитанной записи: отказ при досвязывании — в итоге и в коде выхода загрузки', async () => {
    // Контакта 998 в списке нет, по id он есть, и только у него значение поля.
    const base = await described('field_relink', [cityField, wayField], ({ deals, byId }) => {
      deals.set(1005, { ...deals.get(1005), person_id: 998 })
      byId.set('persons/998', person(998, { org_id: null, custom_fields: { [BAD]: SECRET } }))
    })
    base.fake.extra.personFields.push(field(BAD, BAD_NAME))
    const result = await load(base)
    expect(result?.relink.fetched).toBe(1)
    expect(failed(result)).toEqual([{ entity: 'field', id: BAD, code: '23514' }])
    expect(failures(result)).toEqual([NOT_WRITTEN])
    expect(await problems(base)).toEqual([
      `person_field ${BAD} ${FIELD_REJECTED} блокирует`,
      `person_field ${BAD} ${UNMAPPED_FIELD}`,
    ])
  })

  it('видимость полей в конце загрузки: отказ в итоге и в коде выхода, правило сняли — следующая загрузка чистая', async () => {
    const both = field(WAY, 'Спосіб', ['Перший'], [1, 2])
    const base = await described('field_pipelines', [cityField, both], () => {})
    await setSettings(base, { routes: { 1: ['alpi'], 2: ['alpi'] } })
    await load(base, { entities: ['user', 'dictionary', 'field'] })
    const drop = await requireFrom(base, 'Спосіб', 'pd-2')
    await runRouteCommand(base.app, ['set', '2', 'franch'])
    const first = await load(base)
    expect(failed(first)).toEqual([{ entity: 'field', id: WAY, code: 'FD003' }])
    expect(failures(first)).toContain(NOT_WRITTEN)
    expect(await customValue(base, 'deal', 1005, 'Спосіб')).toBe('Перший')
    expect(await problems(base)).toEqual([rejected(WAY, FIELD_RULE_CONFLICT)])

    await drop()
    const second = await load(base)
    expect(failed(second)).toEqual([])
    expect(failures(second)).not.toContain(NOT_WRITTEN)
    expect(await problems(base)).toEqual([])
  })
})

describe('временная ошибка поля обрывает проход, как раньше', () => {
  it.each([['40P01'], ['57P01'], ['08006'], ['53300'], ['42501']])(
    'опрос, код %s: курсоры на месте, проблем нет, следующий опрос читает описания снова и пишет всё',
    async (code) => {
      const { base, cache } = await opened(`temporary_${code.toLowerCase()}`)
      // Рядом поле с постоянной ошибкой: и вторая попытка, по одному полю, временную не проглатывает.
      describeDeals(base, field(BAD, BAD_NAME), cityField, wayField, field(GOOD, 'Нове поле'))
      setDeal(base, 1003, { [BAD]: SECRET, [GOOD]: 'Значення' })
      const gone = await failInsert(base, 'Нове поле', code)
      const before = await cursors(base)
      await expect(runPoll(options(base, cache, 61))).rejects.toMatchObject({ code })
      expect(await cursors(base)).toEqual(before)
      expect(await problems(base)).toEqual([])

      await gone()
      base.fake.mark()
      await runPoll(options(base, cache, 66))
      expect(asked(base)).toEqual(FIELD_PATHS)
      expect(await customValue(base, 'deal', 1003, 'Нове поле')).toBe('Значення')
      expect(await problems(base)).toEqual([rejected(BAD), waits(BAD)])
    },
  )

  it('сверка, перечитывание по id и загрузка тоже останавливаются и повторяются', async () => {
    const { base, cache } = await opened('temporary_others')
    describeDeals(base, cityField, wayField, field(GOOD, 'Нове поле'))
    setDeal(base, 1003, { [GOOD]: 'Значення' })
    await runPoll(options(base, cache, 30))
    const gone = await failInsert(base, 'Нове поле', '40P01')
    const refused = { code: '40P01' }
    await expect(runReconcile(options(base, cache, 61))).rejects.toMatchObject(refused)
    const refresh = (minutes: number) =>
      runRefresh(options(base, cache, minutes), { entity: 'contact', pipedriveId: 903 })
    await expect(refresh(95)).rejects.toMatchObject(refused)
    expect(await problems(base)).toEqual([waits(GOOD)])
    await gone()
    await runReconcile(options(base, cache, 96))
    expect(await customValue(base, 'deal', 1003, 'Нове поле')).toBe('Значення')

    const fresh = await described('temporary_load', [cityField, wayField], () => {})
    const gone2 = await failInsert(fresh, 'Спосіб', '40P01')
    await expect(load(fresh)).rejects.toMatchObject(refused)
    expect(await problems(fresh)).toEqual([])
    await gone2()
    expect(await load(fresh)).not.toBeNull()
    expect(await customValue(fresh, 'deal', 1005, 'Спосіб')).toBe('Перший')
  })
})

describe('fieldFailure', () => {
  it.each([
    ['22021', FIELD_REJECTED],
    ['23505', FIELD_REJECTED],
    ['FD003', FIELD_RULE_CONFLICT],
    ['40P01', null],
    ['40001', null],
    ['57P01', null],
    ['08006', null],
    ['42501', null],
    ['P0001', null],
    ['ECONNRESET', null],
  ])('код %s', (code, problem) => {
    const failure = fieldFailure(Object.assign(new Error('відмова'), { code }))
    expect(failure).toEqual(problem === null ? null : { problem, code })
  })

  it('номер занят: у поля — удалено в CRM, у варианта — отказ; без кода — не об одном поле', () => {
    expect(fieldFailure(new LinkTaken('field', 'зайнято'))?.problem).toBe(FIELD_PURGED)
    expect(fieldFailure(new LinkTaken('field_option', 'зайнято'))?.problem).toBe(FIELD_REJECTED)
    expect(fieldFailure(new TypeError('помилка'))).toBeNull()
  })
})
