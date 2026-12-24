import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { expect, it } from 'vitest'
import { contactPipedriveInfo } from '../contacts/pipedrive-info.ts'
import {
  type LoadResult,
  loadFailures,
  loadReviews,
  loadSummary,
  renderLoadReport,
} from './load.ts'
import { SYNC_TRASHED } from './load-check.ts'
import { deal, person } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { dbContent } from './testing/db-content.ts'
import {
  type Base,
  load,
  loadBench,
  openBase,
  type Raw,
  syncOptions,
} from './testing/load-bench.ts'

// Товары, контакты и «Тип закриття» на полном пути — загрузка, повтор, опрос (тикет
// crm-pipedrive-sync/36): что итог говорит о строках товаров, и что словари доходят до записи.
// Данные выдуманные.

loadBench()

const T4 = '2026-01-10T10:00:00Z'
const CLOSING = 'c'.repeat(40)
const finished = (result: LoadResult | null): LoadResult => {
  if (!result) throw new Error('загрузка не закончилась')
  return result
}
const alpiOf = (base: Base) => base.projects.find((p) => p.code === 'alpi')?.id ?? ''

async function linked<T>(
  base: Base,
  type: string,
  id: number | string,
  table: string,
): Promise<T[]> {
  const { rows } = await sql<T>`
    select t.*, t.id::text as id from external_link l join ${sql.table(table)} t on t.id = l.entity_id::uuid
    where l.entity_type = ${type} and l.external_id = ${String(id)}
  `.execute(base.owner)
  return rows
}

it('строки товаров: итог называет, чего CRM не хранит, и где сумма строки не та; «Тип закриття» — поле, а не скидка', async () => {
  const base = await openBase('lines', (state) => {
    const [line] = state.dealProducts.values()
    const put = (n: number, extra: Raw) =>
      state.dealProducts.set(7000 + n, { ...line, id: 7000 + n, deal_id: 1000 + n, ...extra })
    const amount = { quantity: 3, item_price: 100, discount: 10, discount_type: 'amount' }
    // Pipedrive посчитал скидку на единицу: 3 × (100 − 10). По правилу CRM — 290.
    put(1, { ...amount, sum: 270, currency: 'UAH' })
    put(2, {
      quantity: 2.5,
      item_price: 100,
      discount: 10,
      tax: 20,
      tax_method: 'exclusive',
      comments: 'Зі знижкою',
      sum: 270,
      currency: 'UAH',
    })
    put(3, { product_variation_id: 9, is_enabled: false, sum: 1000, currency: 'EUR' })
    put(4, { item_price: -50, sum: -50, currency: 'UAH' })
    put(5, { sum: 1000, currency: 'UAH' })
    state.deals.set(1005, deal(5, { custom_fields: { [CLOSING]: [31] } }))
  })
  base.fake.extra.dealFields.push({
    field_code: CLOSING,
    field_name: 'Тип закриття',
    field_type: 'set',
    options: [
      { id: 31, label: 'Знижка 100 €' },
      { id: 32, label: 'Без знижки' },
    ],
    is_custom_field: true,
  })
  const first = finished(await load(base))
  expect([loadFailures(first), loadReviews(first)]).toEqual([[], []])
  const kept =
    'Строки товаров, у которых часть данных осталась в служебной таблице: вариация товара — 1; отключённая строка — 1; отрицательная цена — 1'
  const sums =
    'Сумма строки товара не та, что в Pipedrive: строк 2 из 5, разница всего 70.00 UAH; 1 сошлись бы, если бы скидка суммой считалась по другому правилу (AMOUNT_DISCOUNT_RULE). Строки записаны, сумма сделки — из Pipedrive. Сделки: 1001, 1004'
  expect(loadSummary(first)).toEqual(expect.arrayContaining([kept, sums]))
  expect(renderLoadReport(first)).toContain(`## Товары сделок\n\n- ${kept}.\n- ${sums}.`)

  const [second] = await linked<Raw>(base, 'deal_product', 7002, 'deal_product')
  expect({ ...second, quantity: Number(second?.quantity), tax: Number(second?.tax) }).toMatchObject(
    {
      quantity: 2.5,
      tax: 20,
      tax_method: 'exclusive',
      comment: 'Зі знижкою',
    },
  )
  // Сумма сделки — из Pipedrive (ADR 0003), строки её не меняют.
  const [own] = await linked<Raw>(base, 'deal', 1002, 'deal')
  expect(Number(own?.amount)).toBe(20)

  const [closed] = await linked<Raw>(base, 'deal_product', 7005, 'deal_product')
  expect([Number(closed?.discount), closed?.discount_type]).toEqual([0, 'percentage'])
  const [closing] = await linked<Raw>(base, 'field', CLOSING, 'field_definition')
  const [option] = await linked<Raw>(base, 'field_option', `${CLOSING}:31`, 'field_option')
  const [five] = await linked<Raw>(base, 'deal', 1005, 'deal')
  expect(closing?.name_uk).toBe('Тип закриття')
  expect(five?.custom).toEqual({ [String(closing?.code)]: [option?.id] })

  // Повтор — та же база.
  const unmapped = () =>
    base.owner
      .selectFrom('pipedrive_unmapped')
      .select(['entity_id', 'data'])
      .orderBy('entity_id')
      .execute()
  expect(await unmapped()).toEqual([
    {
      entity_id: '1003',
      data: { deal_products: { 7003: { product_variation_id: 9, is_enabled: false } } },
    },
    { entity_id: '1004', data: { deal_products: { 7004: { item_price: -50 } } } },
  ])
  const [before, left] = [await dbContent(base.owner, new Date(8.64e15)), await unmapped()]
  finished(await load(base))
  await runPoll(syncOptions(base))
  await runReconcile(syncOptions(base))
  const after = await dbContent(base.owner, new Date(8.64e15))
  for (const table of ['deal_product', 'deal']) expect(after[table], table).toEqual(before[table])
  expect(await unmapped()).toEqual(left)
})

it('метки контакта — названиями из справочника полей персон: в загрузке, опросе и сверке', async () => {
  const base = await openBase('labels', (state) => {
    state.persons.set(
      901,
      person(901, {
        job_title: 'Директор',
        birthday: '1990-02-28',
        label_ids: [41],
        im: [{ value: '@osoba901', label: 'telegram', primary: true }],
      }),
    )
  })
  base.fake.extra.personFields.push({
    field_code: 'label_ids',
    field_name: 'Мітка',
    field_type: 'set',
    options: [
      { id: 41, label: 'VIP' },
      { id: 42, label: 'Партнер' },
    ],
    is_custom_field: false,
  })
  const labelField = base.fake.extra.personFields.at(-1) as { options: Raw[] }
  finished(await load(base))
  const [contact] = await linked<Raw & { id: string }>(base, 'contact', 901, 'contact')
  expect(contact).toMatchObject({ job_title: 'Директор' })
  const info = () =>
    withProject(base.app, alpiOf(base), (trx) => contactPipedriveInfo(trx, String(contact?.id)))
  const messengers = [{ label: 'telegram', value: '@osoba901' }]
  expect(await info()).toEqual({ labels: ['VIP'], messengers })
  base.fake.change('persons', 901, { label_ids: [41, 42], update_time: T4 })
  await runPoll(syncOptions(base))
  expect(await info()).toEqual({ labels: ['VIP', 'Партнер'], messengers })
  // Метку завели после чтения справочника: ночная сверка дописывает её без новой правки контакта.
  base.fake.change('persons', 901, { label_ids: [41, 43], update_time: '2026-01-10T11:00:00Z' })
  await runPoll(syncOptions(base))
  expect(await info()).toEqual({ labels: ['VIP'], messengers })
  labelField.options.push({ id: 43, label: 'Нова' })
  await runReconcile(syncOptions(base))
  expect(await info()).toEqual({ labels: ['VIP', 'Нова'], messengers })
  base.fake.change('persons', 901, { label_ids: [], im: [], update_time: '2026-01-11T10:00:00Z' })
  await runReconcile(syncOptions(base))
  expect(await info()).toBeNull()
})

it('сделка в корзине, хотя в Pipedrive жива: её строки и участники названы, а не «без следа»', async () => {
  const base = await openBase('binned', (state) => {
    const [line] = state.dealProducts.values()
    state.dealProducts.set(7001, { ...line, id: 7001, deal_id: 1001 })
    state.participants.set(1001, [901, 903])
  })
  finished(await load(base))
  await sql`
    update deal set deleted_at = now() where id = (
      select entity_id::uuid from external_link where entity_type = 'deal' and external_id = '1001'
    )
  `.execute(base.owner)
  const again = finished(await load(base))
  for (const list of ['deal_products', 'deal_participants']) {
    const check = again.checks.find((c) => c.list === list)
    expect(check, list).toMatchObject({ missing: 0, skipped: { [SYNC_TRASHED]: 1 } })
  }
})
