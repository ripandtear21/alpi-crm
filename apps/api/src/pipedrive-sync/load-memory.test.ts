import { setImmediate } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { sql } from 'kysely'
import { expect, it, vi } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { DEAL_PRODUCTS_BATCH } from './deal-products.ts'
import { LONG_LISTS } from './entities.ts'
import { failedRecords } from './load.ts'
import { load, loadBench, NOW, openBase } from './testing/load-bench.ts'
import { REJECTED_NAME, VOLUME_TOKEN, type Volume, volumeFake } from './testing/volume-fake.ts'

// Память первичной загрузки (тикет crm-pipedrive-sync/31): сколько записей длинных списков загрузка
// держит сразу. Считаются сами записи — каждая, что прошла через архив, помечена WeakRef, а перед
// подсчётом вызван сборщик мусора, — поэтому от скорости и памяти машины результат не зависит.

setFlagsFromString('--expose-gc')
const collect = runInNewContext('gc') as () => void

/** Записей в ответе Pipedrive и в части записи. */
const PART = 20

const held = vi.hoisted(() => ({
  refs: [] as { list: string; ref: WeakRef<object> }[],
  passed: 0,
  /** Самое большее записей сразу, по спискам. */
  most: new Map<string, number>(),
  sample: async () => {},
}))
held.sample = async () => {
  // WeakRef держит запись до конца текущего шага цикла событий.
  await setImmediate()
  collect()
  held.refs = held.refs.filter(({ ref }) => ref.deref() !== undefined)
  const alive = new Map<string, number>()
  for (const { list } of held.refs) alive.set(list, (alive.get(list) ?? 0) + 1)
  for (const [list, n] of alive) held.most.set(list, Math.max(n, held.most.get(list) ?? 0))
}

vi.mock('./archive.ts', async (original) => {
  const archive = await original<typeof import('./archive.ts')>()
  const { LONG_LISTS } = await import('./entities.ts')
  const mark = async (list: Parameters<typeof LONG_LISTS.has>[0], item: unknown) => {
    if (!LONG_LISTS.has(list) || typeof item !== 'object' || item === null) return
    held.refs.push({ list, ref: new WeakRef(item) })
    held.passed += 1
    if (held.passed % 61 === 0) await held.sample()
  }
  type Items = Iterable<unknown> | AsyncIterable<unknown>
  async function* marked(list: Parameters<typeof LONG_LISTS.has>[0], items: Items) {
    for await (const item of items) {
      await mark(list, item)
      yield item
    }
  }
  const listItems: typeof archive.listItems = (root, run, list, skip) =>
    marked(list, archive.listItems(root, run, list, skip)) as AsyncGenerator<unknown>
  const writeList: typeof archive.writeList = (root, run, list, items, secret) =>
    archive.writeList(root, run, list, marked(list, items), secret)
  const readList: typeof archive.readList = async (root, run, list) => {
    const items = await archive.readList(root, run, list)
    for (const item of items ?? []) await mark(list, item)
    return items
  }
  const lookupList: typeof archive.lookupList = async (root, run, list, keyOf) => {
    const find = await archive.lookupList(root, run, list, keyOf)
    return async (keys) => {
      const items = await find(keys)
      for (const item of items) await mark(list, item)
      return items
    }
  }
  return { ...archive, listItems, readList, writeList, lookupList }
})

loadBench()

const volume = (times: number): Volume => ({
  deals: 50 * times,
  openDeals: 20 * times,
  archivedDeals: 10 * times,
  dealsWithProducts: 30 * times,
  persons: 60 * times,
  organizations: 60 * times,
  activities: 60 * times,
  notes: 60 * times,
  leads: 20 * times,
  archivedLeads: 20 * times,
  files: times,
})

/** Загрузка объёма `times`: сколько записей каждого длинного списка жило сразу. */
async function mostHeld(times: number) {
  held.refs = []
  held.most = new Map()
  const base = await openBase(`memory_${times}`, () => {})
  await sql`
    alter table contact add constraint test_name check (first_name <> ${sql.lit(REJECTED_NAME)})
  `.execute(base.owner)
  const result = await load(base, {
    secret: VOLUME_TOKEN,
    placeStep: PART,
    client: createPipedriveClient({
      token: VOLUME_TOKEN,
      fetch: volumeFake(volume(times), { every: 25, page: PART }),
      sleep: async () => {},
      now: () => NOW.getTime(),
    }),
  })
  if (!result) throw new Error('загрузка не закончилась')
  // Выгрузка с изъянами: ошибки и дочитанные записи есть, досвязывание шло.
  expect(failedRecords(result).map((f) => f.code)).toContain('23514')
  expect(result.relink.fetched).toBeGreaterThan(times)
  expect(result.archived.find((a) => a.list === 'activities')?.count).toBe(60 * times)
  return held.most
}

it('счётчик видит удержанные записи и не считает отпущенные', async () => {
  const list = Array.from({ length: 300 }, (_, id) => ({ id }))
  held.refs = list.map((item) => ({ list: 'deals', ref: new WeakRef(item) }))
  await held.sample()
  expect(held.most.get('deals')).toBe(300)
  list.length = 100
  held.most.clear()
  await held.sample()
  expect(held.most.get('deals')).toBe(100)
})

it('списки в четыре раза длиннее — каждого сразу держится не больше трёх частей', async () => {
  const small = await mostHeld(1)
  const large = await mostHeld(4)
  // Все длинные списки прошли через счётчик, и самый короткий из них длиннее предела.
  expect([...large.keys()].sort()).toEqual([...LONG_LISTS].sort())
  // Часть пишется, следующая читается, пройденная ещё не отпущена. Строки товаров выгружаются по
  // DEAL_PRODUCTS_BATCH сделок, у каждой здесь — одна.
  const limit = (list: string) => (list === 'deal_products' ? DEAL_PRODUCTS_BATCH : 3 * PART)
  const over = [...large].filter(([list, n]) => n > limit(list))
  expect(over, JSON.stringify([[...small], [...large]])).toEqual([])
}, 180_000)
