import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { type LoadResult, loadSummary, renderLoadReport } from './load.ts'
import { TASK_FIELDS } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { PRIORITY_WORDS, TASK_FIELDS_PATH, taskPriorities } from './task-priority.ts'
import {
  type Base,
  load,
  loadBench,
  loadUntil,
  openBase,
  type State,
  stopAt,
  syncOptions,
} from './testing/load-bench.ts'

// Важность задачи Pipedrive (тикет crm-pipedrive-sync/38): номер варианта — через справочник полей
// задач; загрузка, опрос и ночная сверка дают одно и то же. Данные выдуманные.

const options = (...labels: unknown[]) => [
  { field_code: 'priority', options: labels.map((label, i) => ({ id: i + 1, label })) },
]
const byLabel = (label: unknown) => taskPriorities(options(label)).find(1)?.priority

describe('правило важности', () => {
  it('номер — по названию варианта; число и строка — один номер', () => {
    const rule = taskPriorities(TASK_FIELDS)
    expect([261, 262, 263, ' 263 '].map((v) => rule.find(v)?.priority)).toEqual([
      'low',
      'medium',
      'high',
      'high',
    ])
    expect(rule.find(263)).toEqual({ id: '263', label: 'Високий', priority: 'high' })
    const text = taskPriorities([{ field_code: 'priority', options: [{ id: '7', label: 'Low' }] }])
    expect(text.find(7)?.priority).toBe('low')
  })

  it.each([
    ['High', 'high'],
    ['MEDIUM', 'medium'],
    ['low priority', 'low'],
    ['Висока', 'high'],
    ['  середній ', 'medium'],
    ['Низький пріоритет', 'low'],
    ['Высокая важность', 'high'],
    ['Среднее', 'medium'],
    // Угадывать нечего: слова важности нет, оно не одно или рядом другое слово.
    ['Терміново', null],
    ['Вище середнього', null],
    ['Не высокая', null],
    ['High / Low', null],
    ['Пріоритет', null],
    ['', null],
    [null, null],
  ])('вариант «%s» → %s', (label, priority) => {
    expect(byLabel(label)).toBe(priority)
  })

  it('порядок, цвет и номер варианта важности не дают', () => {
    const rule = taskPriorities([
      {
        field_code: 'priority',
        options: [
          { id: 1, label: 'А', color: 'red' },
          { id: 2, label: 'Low', color: 'red' },
          { id: 3, label: 'Б', color: 'green' },
        ],
      },
    ])
    expect(rule.variants.map((v) => v.priority)).toEqual([null, 'low', null])
  })

  it('слово понятно и без справочника; номер без справочника, чужой номер и текст — нет', () => {
    for (const rule of [PRIORITY_WORDS, taskPriorities(TASK_FIELDS)]) {
      expect(rule.find(' High ')?.priority).toBe('high')
      // Текст может быть чем угодно: наружу он не идёт.
      expect(rule.find('Тарас Шевчук')).toEqual({ id: 'текст', label: null, priority: null })
      expect(rule.find(999)).toEqual({ id: '999', label: null, priority: null })
    }
    expect(PRIORITY_WORDS.find(263)?.priority).toBeNull()
  })

  it('пусто — важность не задана', () => {
    const rule = taskPriorities(TASK_FIELDS)
    expect([null, undefined, '', '  ', {}].map((v) => rule.find(v))).toEqual(
      Array.from({ length: 5 }, () => null),
    )
  })

  it('справочник не той формы — вариантов нет, ошибки нет', () => {
    const odd = [null, 'x', { field_code: 'priority', options: 'x' }, { field_code: 'priority' }]
    expect(taskPriorities(odd).variants).toEqual([])
    expect(taskPriorities(options()).variants).toEqual([])
    const broken = [{ field_code: 'priority', options: [null, { id: null, label: 'High' }] }]
    expect(taskPriorities(broken).variants).toEqual([])
  })
})

/** Важность задачи фейка: номер задачи → что прислал Pipedrive и что должно быть в CRM. */
const EXPECTED: [id: number, sent: unknown, priority: string | null][] = [
  [3001, 261, 'low'],
  [3002, 262, 'medium'],
  [3003, 263, 'high'],
  [3004, 'Medium', 'medium'],
  [3005, null, null],
  // «Терміново» есть в справочнике, 999 — нет.
  [3006, 264, null],
  [3007, 264, null],
  [3008, 999, null],
]
const priorities = (rows: [id: number, sent: unknown, priority: string | null][]) =>
  Object.fromEntries(rows.map(([id, , priority]) => [id, priority]))

function setPriorities(state: State, rows = EXPECTED, update_time?: string) {
  for (const [id, priority] of rows) {
    const task = state.activities.get(id)
    state.activities.set(id, { ...task, id, priority, ...(update_time ? { update_time } : {}) })
  }
}

/** Важность живых задач CRM по id Pipedrive. */
async function inCrm({ owner }: Base, ids = EXPECTED.map(([id]) => id)) {
  const { rows } = await sql<{ id: string; priority: string | null }>`
    select l.external_id as id, t.priority from task t
    join external_link l on l.entity_type = 'task' and l.entity_id = t.id::text
    where t.deleted_at is null
  `.execute(owner)
  return Object.fromEntries(
    rows.filter((r) => ids.includes(Number(r.id))).map((r) => [r.id, r.priority]),
  )
}

/** Номера важности, которые ждут справочника. */
async function left({ owner }: Base) {
  const { rows } = await sql<{ id: string; value: unknown }>`
    select entity_id as id, data -> 'standard_fields' -> 'priority' as value
    from pipedrive_unmapped where entity_type = 'task' and data -> 'standard_fields' ? 'priority'
    order by entity_id
  `.execute(owner)
  return Object.fromEntries(rows.map((r) => [r.id, r.value]))
}

/** Менеджер ставит важность задаче в CRM: запись, журнал и время — как в сервисе задач. */
async function editPriority({ owner }: Base, id: number, priority: string | null) {
  await sql`
    with edited as (
      update task set priority = ${priority}, updated_at = now()
      where deleted_at is null and id in (select entity_id::uuid from external_link
        where entity_type = 'task' and external_id = ${String(id)})
      returning id, project_id
    )
    insert into change_log (project_id, entity_type, entity_id, field, after)
    select project_id, 'task', id, 'priority', to_jsonb(${priority}::text) from edited
  `.execute(owner)
}

const finished = (result: LoadResult | null): LoadResult => {
  if (!result) throw new Error('загрузка не закончилась')
  return result
}
const paths = (base: Base) => base.fake.urls.map((u) => u.pathname)
/** Загрузка, прерванная перед первой задачей: всё выгружено, задач в CRM нет. */
async function beforeTasks(base: Base) {
  const goOn = await stopAt(base, 'task', 3001)
  expect(await load(base)).toBeNull()
  await goOn()
}
/** Папка архива, снятого до тикета 38: справочника полей задач в ней нет. */
function forgetDictionary(base: Base) {
  const [run = ''] = readdirSync(base.archive).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n))
  rmSync(join(base.archive, run, 'activity_fields.jsonl'))
  return run
}

describe('загрузка, опрос и сверка', () => {
  loadBench()

  it('загрузка: важность в CRM, непонятое — в служебной таблице и в отчёте с числом задач', async () => {
    const base = await openBase('priority_load', setPriorities)
    const result = finished(await load(base))
    expect(await inCrm(base)).toEqual(priorities(EXPECTED))
    expect(await left(base)).toEqual({ '3006': 264, '3007': 264, '3008': 999 })
    // Справочник читается один раз, а не на задачу.
    expect(paths(base).filter((p) => p === TASK_FIELDS_PATH)).toHaveLength(1)

    expect(loadSummary(result)).toContain(
      'Важность задач, вариант Pipedrive → важность CRM, задач: 261 «Низький» → низкая — 1; 262 «Середній» → средняя — 1; 263 «Високий» → высокая — 1; medium → средняя — 1',
    )
    const lost =
      'Важность не перенесена, задач: 3 (вариант 264 «Терміново» — 2; вариант 999 — 1). В CRM она у них пустая, номера сохранены'
    expect(loadSummary(result)).toContain(lost)
    const report = renderLoadReport(result)
    expect(report).toContain(`- ${lost}.`)
    expect(report).toContain('| 263 «Високий» | высокая | 1 |')
    expect(report).toContain('| 264 «Терміново» | не перенесена | 2 |')
    expect(report).toContain('| 999 | не перенесена | 1 |')
  })

  it('опрос даёт то же, что загрузка', async () => {
    const base = await openBase('priority_poll', () => {})
    await load(base)
    expect(Object.values(await inCrm(base)).every((p) => p === null)).toBe(true)
    setPriorities(base.fake.state, EXPECTED, '2026-12-14T08:59:00Z')
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    expect(await inCrm(base)).toEqual(priorities(EXPECTED))
    expect(await left(base)).toEqual({ '3006': 264, '3007': 264, '3008': 999 })
  })

  it.each([403, 402])(
    'Pipedrive справочник не отдаёт (%s) — опрос и сверка идут дальше, причина в журнале (тикет 35)',
    async (code) => {
      const base = await openBase(`priority_refused_${code}`, setPriorities)
      await load(base)
      base.fake.change('deals', 1001, { title: 'Нова назва', update_time: '2026-12-14T08:59:00Z' })
      Object.assign(base.fake, { failPath: TASK_FIELDS_PATH, failStatus: code })
      const logs: string[] = []
      const options = { ...syncOptions(base), log: (m: string) => logs.push(m) }
      expect((await runPoll(options)).status).toBe('done')
      expect((await runReconcile(options)).status).toBe('done')
      const refused = logs.filter((m) => m.startsWith('Справочник полей задач не прочитан'))
      expect(refused).toHaveLength(2)
      expect(refused[0]).toContain(String(code))
      const { rows } = await sql`select 1 from deal where title = 'Нова назва'`.execute(base.owner)
      expect(rows).toHaveLength(1)
      expect(await inCrm(base)).toEqual(priorities(EXPECTED))
    },
  )

  const poll = async (base: Base) => (await runPoll(syncOptions(base))).status
  const reconcile = async (base: Base) => (await runReconcile(syncOptions(base))).status
  it.each([
    ['опрос', 402, poll],
    ['опрос', 403, poll],
    ['сверка', 402, reconcile],
    ['сверка', 403, reconcile],
  ] as const)(
    '%s без справочника (%i) и без прежнего списка: у изменённой задачи важность остаётся, а справочник вернулся — сверка ставит верную (тикет 35)',
    async (name, code, run) => {
      const base = await openBase(
        `priority_unknown_${name === 'опрос' ? 'poll' : 'night'}_${code}`,
        setPriorities,
      )
      await load(base)
      // Тема изменена у всех; номер сменился у 3002 и 3006, а у 3004 стал непонятным.
      const changed: typeof EXPECTED = [
        [3001, 261, 'low'],
        [3002, 263, 'high'],
        [3003, 263, 'high'],
        [3004, 264, null],
        [3005, null, null],
        [3006, 263, 'high'],
      ]
      setPriorities(base.fake.state, changed, '2026-12-14T08:59:00Z')
      for (const [id] of changed) {
        Object.assign(base.fake.state.activities.get(id) ?? {}, { subject: 'Нова тема' })
      }
      Object.assign(base.fake, { failPath: TASK_FIELDS_PATH, failStatus: code })
      expect(await run(base)).toBe('done')
      const { rows } = await sql`select 1 from task where subject = 'Нова тема'`.execute(base.owner)
      expect(rows).toHaveLength(changed.length)
      expect(await inCrm(base)).toEqual(priorities(EXPECTED))
      expect(await left(base)).toMatchObject({ '3001': 261, '3002': 263, '3004': 264, '3006': 263 })
      // Отказ и дальше — сверка ничего не меняет.
      expect(await reconcile(base)).toBe('done')
      expect(await inCrm(base)).toEqual(priorities(EXPECTED))

      base.fake.failPath = null
      expect(await reconcile(base)).toBe('done')
      expect(await inCrm(base)).toEqual({ ...priorities(EXPECTED), ...priorities(changed) })
      expect(await left(base)).toEqual({ '3004': 264, '3007': 264, '3008': 999 })
    },
  )

  it.each([401, 429, 500])(
    'сбой справочника (%s) — опрос прерывается, как раньше',
    async (code) => {
      const base = await openBase(`priority_broken_${code}`, () => {})
      await load(base)
      Object.assign(base.fake, { failPath: TASK_FIELDS_PATH, failStatus: code })
      await expect(runPoll(syncOptions(base))).rejects.toThrow(String(code))
    },
  )

  it('загруженная с пустой важностью получает её от повтора загрузки и от сверки той же версией', async () => {
    const base = await openBase('priority_refill', setPriorities)
    base.fake.state.activityFields = []
    const first = finished(await load(base))
    expect(loadSummary(first)).toContain(
      'В справочнике полей задач нет вариантов важности: что значит её номер, неизвестно',
    )
    expect(await left(base)).toMatchObject({ '3001': 261, '3003': 263 })
    const time = async () =>
      (
        await sql<{ max: Date }>`select max(updated_at) as max from task`.execute(base.owner)
      ).rows.map((r) => String(r.max))
    const before = await time()

    base.fake.state.activityFields = TASK_FIELDS
    expect((await runReconcile(syncOptions(base))).status).toBe('done')
    expect(await inCrm(base)).toEqual(priorities(EXPECTED))
    expect(await left(base)).toEqual({ '3006': 264, '3007': 264, '3008': 999 })
    expect(await time()).toEqual(before)

    // Вариант переименовали в понятный: повтор загрузки дописывает и его.
    base.fake.state.activityFields = [
      { field_code: 'priority', options: [{ id: 264, label: 'High' }] },
    ]
    await load(base)
    expect(await inCrm(base)).toEqual({ ...priorities(EXPECTED), 3006: 'high', 3007: 'high' })
    expect(await left(base)).toEqual({ '3008': 999 })
  })

  it('важность менеджера не затирают ни загрузка, ни опрос, ни сверка — и новой версией', async () => {
    const base = await openBase('priority_manager', setPriorities)
    await load(base)
    await editPriority(base, 3001, 'high')
    await editPriority(base, 3002, null)
    await editPriority(base, 3006, 'low')
    // Поставил и снял: пусто — тоже решение менеджера, непонятый номер его не заменит.
    await editPriority(base, 3007, 'low')
    await editPriority(base, 3007, null)
    const kept = { ...priorities(EXPECTED), 3001: 'high', 3002: null, 3006: 'low' }

    await load(base)
    await runReconcile(syncOptions(base))
    expect(await inCrm(base)).toEqual(kept)

    // В Pipedrive те же задачи изменили позже, варианты 264 и 999 стали понятны.
    base.fake.state.activityFields = [
      {
        field_code: 'priority',
        options: [
          { id: 264, label: 'Середній' },
          { id: 999, label: 'Low' },
        ],
      },
    ]
    const changed = [3001, 3002, 3006].map((id) => [id, 264, null] as [number, number, null])
    setPriorities(base.fake.state, changed, '2099-01-01T00:00:00Z')
    for (const id of [3001, 3002, 3006]) {
      Object.assign(base.fake.state.activities.get(id) ?? {}, { subject: 'Нова тема' })
    }
    await runPoll(syncOptions(base))
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from task where subject = 'Нова тема'
    `.execute(base.owner)
    expect(rows).toEqual([{ n: 3 }])
    expect(await inCrm(base, [3001, 3002, 3006])).toEqual({ 3001: 'high', 3002: null, 3006: 'low' })
    await load(base)
    await runReconcile(syncOptions(base))
    expect(await inCrm(base)).toEqual({ ...kept, 3008: 'low' })
  })
})

describe('архив, снятый до того, как справочник стал выгружаться', () => {
  loadBench()

  it('загрузка дочитывает только справочник', async () => {
    const base = await openBase('old_archive', setPriorities)
    await load(base)
    const run = forgetDictionary(base)
    base.fake.urls.length = 0
    const result = finished(await load(base, { fromArchive: run }))
    expect(paths(base).filter((p) => p.startsWith('/api/v2/'))).toEqual([TASK_FIELDS_PATH])
    expect(result.archived.find((a) => a.list === 'activity_fields')?.fetched).toBe(true)
    expect(await inCrm(base)).toEqual(priorities(EXPECTED))
  })

  it('Pipedrive справочник не отдаёт (403) — загрузка идёт, важность остаётся пустой, это сказано; потом дописывается', async () => {
    const base = await openBase('old_archive_403', setPriorities)
    await beforeTasks(base)
    const run = forgetDictionary(base)
    Object.assign(base.fake, { failPath: TASK_FIELDS_PATH, failStatus: 403 })
    const logs: string[] = []
    const result = finished(
      await load(base, { fromArchive: run, log: (m: string) => logs.push(m) }),
    )
    expect(logs.join('\n')).toMatch(/Справочник не выгружен \(activity_fields\): .*403/)
    expect(result.unfinished).toEqual([])
    // Слово понятно и без справочника.
    expect(await inCrm(base)).toEqual(onlyWords())
    const text = loadSummary(result).join('\n')
    expect(text).toContain('Важность не перенесена, задач: 6 (')
    expect(text).toContain('Справочника полей задач в архиве нет, и Pipedrive его не отдал')
    expect(renderLoadReport(result)).toContain('- Справочника полей задач в архиве нет')

    base.fake.failPath = null
    await load(base, { fromArchive: run })
    expect(await inCrm(base)).toEqual(priorities(EXPECTED))
  })

  it.each([500, 429])('сбой Pipedrive (%s) — загрузка останавливается до записи', async (code) => {
    const base = await openBase(`old_archive_${code}`, setPriorities)
    await beforeTasks(base)
    const run = forgetDictionary(base)
    Object.assign(base.fake, { failPath: TASK_FIELDS_PATH, failStatus: code })
    await expect(load(base, { fromArchive: run })).rejects.toThrow(String(code))
    expect(await inCrm(base)).toEqual({})
  })

  it('нет и других списков — отказ Pipedrive останавливает загрузку, как раньше', async () => {
    const base = await openBase('new_archive_403', setPriorities)
    Object.assign(base.fake, { failPath: TASK_FIELDS_PATH, failStatus: 403 })
    await expect(load(base)).rejects.toThrow('403')
    expect(await inCrm(base)).toEqual({})
  })

  it('прерванная загрузка без справочника: записанные задачи пишутся ещё раз, теперь с важностью', async () => {
    const base = await openBase('old_archive_resumed', setPriorities)
    const goOn = await stopAt(base, 'note', 4001)
    base.fake.state.activityFields = []
    expect(await load(base)).toBeNull()
    expect(await inCrm(base)).toEqual(onlyWords())
    await goOn()
    forgetDictionary(base)
    base.fake.state.activityFields = TASK_FIELDS
    const result = finished(await load(base))
    expect(result.resumed).toBe(true)
    expect(await inCrm(base)).toEqual(priorities(EXPECTED))
  })

  it.each([0, 1, 2, 3])(
    'справочник дочитан, а продолжение оборвалось до записи задач (точка %i) — важность дописывается (тикет 35)',
    async (at) => {
      const base = await openBase(`old_archive_torn_${at}`, setPriorities)
      const goOn = await stopAt(base, 'note', 4001)
      base.fake.state.activityFields = []
      expect(await load(base)).toBeNull()
      await goOn()
      forgetDictionary(base)
      base.fake.state.activityFields = TASK_FIELDS
      expect(await loadUntil(base, at)).toBeNull()
      finished(await load(base))
      expect(await inCrm(base)).toEqual(priorities(EXPECTED))
    },
  )

  it('Pipedrive снова отказал — записанные задачи не переписываются, а место помнит, что важности в них нет (тикет 35)', async () => {
    const base = await openBase('old_archive_refused_again', setPriorities)
    const goOn = await stopAt(base, 'note', 4001)
    base.fake.state.activityFields = []
    expect(await load(base)).toBeNull()
    forgetDictionary(base)
    base.fake.state.activityFields = TASK_FIELDS
    Object.assign(base.fake, { failPath: TASK_FIELDS_PATH, failStatus: 403 })
    const logs: string[] = []
    // Вторая попытка снова обрывается на заметке.
    expect(await load(base, { log: (m: string) => logs.push(m) })).toBeNull()
    expect(logs).not.toContain('Запись: task')
    expect(await inCrm(base)).toEqual(onlyWords())

    await goOn()
    base.fake.failPath = null
    finished(await load(base))
    expect(await inCrm(base)).toEqual(priorities(EXPECTED))
  })
})

/** Важность без справочника: понятно только слово. */
const onlyWords = () =>
  Object.fromEntries(EXPECTED.map(([id, sent]) => [id, sent === 'Medium' ? 'medium' : null]))
