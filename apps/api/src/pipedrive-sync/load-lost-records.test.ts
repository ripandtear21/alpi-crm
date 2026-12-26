import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { loadFailures, loadReviews, renderLoadReport } from './load.ts'
import { AMOUNT_OUTSIDE } from './load-check.ts'
import { deal, LOAD_TOKEN } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { lead } from './sync-fake.ts'
import { type Base, load, loadBench, NOW, openBase, syncOptions } from './testing/load-bench.ts'

// Загрузка находит или называет всё, что могла бы потерять молча (тикет crm-pipedrive-sync/49):
// записи, которые пропали из списков, пока их читали, и суммы, которых CRM не хранит. Настоящий
// PostgreSQL против поддельного Pipedrive, данные выдуманные.

loadBench()

/** Время изменения, сделанного во время чтения списков: загрузка началась в NOW. */
const DURING = '2026-12-14T09:00:30Z'
const LEADS = [1, 2, 3, 4, 5].map((n) => `5f1d2c3b-0a1b-4c2d-8e3f-00000000001${n}`)
const LIMIT = 999_999_999_999.99

/**
 * Клиент, у которого списки v1 идут страницами по `size`, а `before` меняет Pipedrive перед ответом:
 * получает путь и который это запрос по нему.
 */
function changing(base: Base, before: (path: string, n: number) => void, size = 500) {
  const asked = new Map<string, number>()
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const n = (asked.get(url.pathname) ?? 0) + 1
    asked.set(url.pathname, n)
    before(url.pathname, n)
    const res = await base.fake.fetch(input, init)
    if (!['/v1/notes', '/v1/leads'].includes(url.pathname) || !res.ok) return res
    const { data } = (await res.json()) as { data: unknown[] }
    const start = Number(url.searchParams.get('start'))
    const more = start + size < data.length
    return Response.json({
      success: true,
      data: data.slice(start, start + size),
      additional_data: { pagination: { more_items_in_collection: more, next_start: start + size } },
    })
  }) as typeof globalThis.fetch
  const now = () => NOW.getTime()
  return createPipedriveClient({ token: LOAD_TOKEN, fetch, sleep: async () => {}, now })
}

const loaded = async (base: Base, extra?: Parameters<typeof load>[1]) => {
  const result = await load(base, extra)
  if (!result) throw new Error('загрузка не закончилась')
  return result
}

/** id Pipedrive живых записей CRM со ссылкой `type`. */
async function alive(base: Base, type: 'deal' | 'lead' | 'note'): Promise<string[]> {
  const table = type === 'note' ? 'note' : 'deal'
  const { rows } = await sql<{ id: string }>`
    select l.external_id as id from external_link l
    join ${sql.table(table)} t on t.id = l.entity_id::uuid
    where l.entity_type = ${type} and t.deleted_at is null order by 1
  `.execute(base.owner)
  return rows.map((row) => row.id)
}

const checkOf = (result: Awaited<ReturnType<typeof loaded>>, list: string) =>
  result.checks.find((c) => c.list === list)

describe('записи, которые пропали бы из списков во время чтения', () => {
  it('заметку удалили на прочитанной странице: остальные заметки в CRM все', async () => {
    const base = await openBase('lost_note', () => {})
    const { notes } = base.fake.state
    const [first = 0, ...rest] = [...notes.keys()]
    const client = changing(
      base,
      (path, n) => {
        if (path === '/v1/notes' && n === 2) notes.delete(first)
      },
      4,
    )
    const result = await loaded(base, { client })
    expect(loadFailures(result)).toEqual([])
    // Удалённую успели прочитать: она была в Pipedrive, когда загрузка началась.
    expect(await alive(base, 'note')).toEqual([first, ...rest].map(String).sort())
    expect(checkOf(result, 'notes')).toMatchObject({ records: rest.length + 1, repeated: 0 })
  })

  it('лид удалили на прочитанной странице: остальные лиды в CRM все', async () => {
    const base = await openBase('lost_lead', ({ leads }) => {
      for (const id of LEADS) leads.set(id, lead(id))
    })
    const [first = '', ...rest] = LEADS
    const client = changing(
      base,
      (path, n) => {
        if (path === '/v1/leads' && n === 2) base.fake.state.leads.delete(first)
      },
      2,
    )
    expect(loadFailures(await loaded(base, { client }))).toEqual([])
    expect(await alive(base, 'lead')).toEqual([first, ...rest])
  })

  it('сделку вернули из архива между чтениями: она в CRM; ушла в архив — один раз, повтор посчитан', async () => {
    const base = await openBase('unarchived', ({ deals }) => {
      deals.set(1070, deal(70, { person_id: 901, products_count: 0, is_archived: true }))
      deals.set(1071, deal(71, { person_id: 901, products_count: 0 }))
    })
    const { deals } = base.fake.state
    const client = changing(base, (path, n) => {
      if (path !== '/api/v2/deals/archived' || n !== 1) return
      deals.set(1070, { ...deals.get(1070), is_archived: false, update_time: DURING })
      deals.set(1071, {
        ...deals.get(1071),
        is_archived: true,
        archive_time: DURING,
        update_time: DURING,
      })
    })
    const result = await loaded(base, { client })
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    const ids = await alive(base, 'deal')
    expect(ids.filter((id) => ['1070', '1071'].includes(id))).toEqual(['1070', '1071'])
    expect(checkOf(result, 'deals')).toMatchObject({ records: 53, written: 52, repeated: 1 })
  })

  it('лид вернули из архива — после архивных и после своего места среди активных: он в CRM; ушёл в архив — не переносится', async () => {
    const [between = '', behind = '', left = '', ...others] = LEADS
    const base = await openBase('unarchived_lead', ({ leads }) => {
      for (const id of [between, behind]) leads.set(id, lead(id, { is_archived: true }))
      for (const id of [left, ...others]) leads.set(id, lead(id))
    })
    const { leads } = base.fake.state
    const set = (id: string, archived: boolean) =>
      leads.set(id, { ...leads.get(id), is_archived: archived, update_time: DURING })
    const client = changing(base, (path, n) => {
      if (path === '/v1/leads' && n === 1) {
        set(between, false)
        set(left, true)
      }
      // Второй запрос — уже за изменёнными с начала загрузки.
      if (path === '/v1/leads' && n === 2) set(behind, false)
    })
    const result = await loaded(base, { client })
    expect([loadFailures(result), loadReviews(result)]).toEqual([[], []])
    expect(await alive(base, 'lead')).toEqual([between, behind, ...others])
  })

  it('выгрузку оборвали на второй странице, а список тем временем сдвинулся: новый запуск читает его с начала', async () => {
    const base = await openBase('torn_notes', () => {})
    const { notes } = base.fake.state
    const [first = 0, ...rest] = [...notes.keys()]
    const torn = changing(
      base,
      (path, n) => {
        if (path === '/v1/notes' && n === 2) throw new TypeError('обрыв теста')
      },
      4,
    )
    await expect(load(base, { client: torn })).rejects.toThrow('Pipedrive недоступен')
    notes.delete(first)
    const result = await loaded(base, { client: changing(base, () => {}, 4) })
    expect(result.resumed).toBe(true)
    expect(loadFailures(result)).toEqual([])
    expect(await alive(base, 'note')).toEqual(rest.map(String).sort())
  })

  it('ночная сверка находит возвращённую сделку; опрос второго чтения не делает', async () => {
    const base = await openBase('unarchived_night', () => {})
    const { deals } = base.fake.state
    await loaded(base)
    deals.set(1072, deal(72, { person_id: 901, products_count: 0, is_archived: true }))
    const client = changing(base, (path, n) => {
      if (path !== '/api/v2/deals/archived' || n !== 1) return
      deals.set(1072, { ...deals.get(1072), is_archived: false, update_time: DURING })
    })
    expect((await runReconcile({ ...syncOptions(base), client })).status).toBe('done')
    expect(await alive(base, 'deal')).toContain('1072')

    base.fake.mark()
    expect((await runPoll(syncOptions(base))).status).toBe('done')
    const lists = base.fake.paths().filter((path) => /\/(deals|leads)(\/archived)?$/.test(path))
    expect(lists.sort()).toEqual(['/api/v2/deals', '/api/v2/deals/archived', '/v1/leads'])
  })
})

describe('сумма вне пределов CRM', () => {
  const amountOf = async (base: Base, type: 'deal' | 'lead', id: string) => {
    const { rows } = await sql<{ amount: string }>`
      select d.amount from external_link l join deal d on d.id = l.entity_id::uuid
      where l.entity_type = ${type} and l.external_id = ${id}
    `.execute(base.owner)
    return rows.map((row) => Number(row.amount))
  }

  it('сделка и лид: в CRM 0, в отчёте и выводе — номер и исходная сумма, код — «для человека»; 0 и предел — нет', async () => {
    const [below = '', above = '', limit = '', zero = ''] = LEADS
    const base = await openBase('amounts', ({ deals, leads }) => {
      const money = (id: number, value: number) => deals.set(id, { ...deals.get(id), value })
      money(1001, -150)
      money(1002, LIMIT + 1)
      money(1003, LIMIT)
      money(1004, 0)
      // Округляется до 0 копеек: это не отрицательная сумма.
      money(1005, -0.001)
      const value = (amount: number) => ({ value: { amount, currency: 'EUR' } })
      leads.set(below, lead(below, value(-20.5)))
      leads.set(above, lead(above, value(LIMIT + 1)))
      leads.set(limit, lead(limit, value(LIMIT)))
      leads.set(zero, lead(zero, value(0)))
    })
    const first = await loaded(base)
    expect(await amountOf(base, 'deal', '1001')).toEqual([0])
    expect(await amountOf(base, 'deal', '1003')).toEqual([LIMIT])
    const said = (result: typeof first) => {
      expect(loadFailures(result)).toEqual([])
      const report = renderLoadReport(result)
      const reviews = loadReviews(result)
      expect(reviews).toHaveLength(2)
      expect(reviews[0]).toContain(
        `deals: ${AMOUNT_OUTSIDE} — 2 (id 1001: -150 UAH, 1002: 1000000000000.99 UAH). `,
      )
      expect(reviews[1]).toContain(
        `leads: ${AMOUNT_OUTSIDE} — 2 (id ${below}: -20.5 EUR, ${above}: 1000000000000.99 EUR). `,
      )
      expect(report).toContain(`| deals | ${AMOUNT_OUTSIDE} | решает человек | 2 | 1001, 1002 |`)
      expect(report.split('\n').filter((line) => / (UAH|EUR) \|$/.test(line))).toEqual([
        '| deals | 1001 | -150 UAH |',
        '| deals | 1002 | 1000000000000.99 UAH |',
        `| leads | ${below} | -20.5 EUR |`,
        `| leads | ${above} | 1000000000000.99 EUR |`,
      ])
    }
    said(first)
    // Повторная загрузка сделок не переписывает, а говорит то же.
    said(await loaded(base))

    // Сделку поправили в Pipedrive, лиду вписали сумму в CRM: осталось то, что не исправлено.
    base.fake.change('deals', 1001, { value: 150, update_time: DURING })
    await sql`
      update deal set amount = 20.5 where id = (
        select entity_id::uuid from external_link
        where entity_type = 'lead' and external_id = ${below})
    `.execute(base.owner)
    const last = await loaded(base)
    expect(await amountOf(base, 'deal', '1001')).toEqual([150])
    expect(loadReviews(last).map((line) => line.replace(/\)\. .*/, ''))).toEqual([
      `Для человека, deals: ${AMOUNT_OUTSIDE} — 1 (id 1002: 1000000000000.99 UAH`,
      `Для человека, leads: ${AMOUNT_OUTSIDE} — 1 (id ${above}: 1000000000000.99 EUR`,
    ])
  })

  it('больше двадцати: в отчёте — все, в выводе — двадцать и где остальные', async () => {
    const base = await openBase('many_amounts', ({ deals }) => {
      for (const [id, raw] of deals) if (id <= 1025) deals.set(id, { ...raw, value: -id })
    })
    const result = await loaded(base)
    expect(loadFailures(result)).toEqual([])
    const [line = '', ...more] = loadReviews(result)
    expect(more).toEqual([])
    expect(line).toContain(`${AMOUNT_OUTSIDE} — 25 (id 1001: -1001 UAH, `)
    expect(line).toContain(' и ещё 5, все — в файле итога, раздел «Что проверить»). ')
    expect(line).not.toContain('1021: ')
    const rows = renderLoadReport(result).match(/^\| deals \| \d+ \| -\d+ (UAH|EUR) \|$/gm) ?? []
    expect(rows).toHaveLength(25)
    expect(rows.at(-1)).toMatch(/^\| deals \| 1025 \| -1025 /)
  })
})
