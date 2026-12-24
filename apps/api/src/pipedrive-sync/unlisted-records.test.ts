import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { INCOMPLETE_LIST } from './issues.ts'
import { LOAD_TOKEN, person } from './load-fake.ts'
import { type Base, load, loadBench, NOW, openBase } from './testing/load-bench.ts'

// Живые записи CRM, которых нет в списке Pipedrive (тикет crm-pipedrive-sync/39): повторная загрузка
// читает их по id. Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные.

loadBench()

/** Клиент, который отвечает на первые `left` чтений сделки по id, а потом Pipedrive недоступен. */
function limited(base: Base, left: number) {
  let asked = 0
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const one = /\/api\/v2\/deals\/\d+$/.test(new URL(String(input)).pathname)
    if (one && ++asked > left) throw new TypeError('мережі немає')
    return base.fake.fetch(input, init)
  }) as typeof globalThis.fetch
  const now = () => NOW.getTime()
  return createPipedriveClient({ token: LOAD_TOKEN, fetch, sleep: async () => {}, now })
}
/** Клиент без сети: любой запрос — отказ. */
function offline(requests: string[]) {
  const fetch = (async (input: string | URL | Request) => {
    requests.push(String(input))
    throw new TypeError('мережі немає')
  }) as typeof globalThis.fetch
  const now = () => NOW.getTime()
  return createPipedriveClient({ token: LOAD_TOKEN, fetch, sleep: async () => {}, now })
}

/** Записи, прочитанные по id после отметки. */
const askedById = (base: Base) =>
  base.fake.paths().filter((path) => /^\/api\/v2\/(deals|persons)\/\d+$/.test(path))
async function incomplete(base: Base) {
  const { rows } = await sql<{ pipedrive_id: string }>`
    select pipedrive_id from pipedrive_issue
    where code = ${INCOMPLETE_LIST} and resolved_at is null order by 1
  `.execute(base.owner)
  return rows.map((row) => row.pipedrive_id)
}
async function cursor(base: Base) {
  const { rows } = await sql<{ at: Date }>`
    select last_update_time as at from pipedrive_cursor where entity = 'deal'
  `.execute(base.owner)
  return rows[0]?.at.toISOString()
}

describe('живые в CRM записи, которых нет в списке', () => {
  it('Pipedrive замолчал посреди чтения по id — прочитанное сохранено, курсор опроса дочитанные не двигают', async () => {
    const base = await openBase('unlisted_portions', () => {})
    await load(base)
    const before = await cursor(base)
    const { deals, byId } = base.fake.state
    for (const id of [1002, 1004, 1006]) {
      byId.set(`deals/${id}`, { ...deals.get(id), update_time: '2026-03-01T10:00:00Z' })
      deals.delete(id)
    }
    base.fake.mark()
    await expect(load(base, { client: limited(base, 2) })).rejects.toThrow('Pipedrive недоступен')
    const first = askedById(base)
    expect(first).toHaveLength(2)

    base.fake.mark()
    expect(await load(base)).not.toBeNull()
    const all = [...first, ...askedById(base)].sort()
    expect(all).toEqual([1002, 1004, 1006].map((id) => `/api/v2/deals/${id}`))
    expect(await incomplete(base)).toEqual([])
    expect(await cursor(base)).toBe(before)
  })

  it('--from-archive без сети: загрузка доходит до конца, список неполный; с сетью — полный', async () => {
    const base = await openBase('unlisted_offline', () => {})
    const run = (await load(base))?.run ?? ''
    // Появились после архива и живы в CRM.
    const { deals, persons } = base.fake.state
    persons.set(980, person(980))
    deals.set(1980, { ...deals.get(1002), id: 1980, person_id: 980, products_count: 0 })
    await load(base)

    const requests: string[] = []
    const logs: string[] = []
    const result = await load(base, {
      fromArchive: run,
      client: offline(requests),
      log: (line: string) => logs.push(line),
    })
    expect(result?.unfinished).toEqual([])
    expect(requests.length).toBeGreaterThan(0)
    expect(logs.join('\n')).toContain('Чтение по id прервано')
    expect(await incomplete(base)).toEqual(['deals', 'persons'])

    base.fake.mark()
    expect(await load(base, { fromArchive: run })).not.toBeNull()
    expect(askedById(base).sort()).toEqual(['/api/v2/deals/1980', '/api/v2/persons/980'])
    expect(await incomplete(base)).toEqual([])
  })
})
