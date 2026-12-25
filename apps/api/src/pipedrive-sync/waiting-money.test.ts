import { withProject } from '@alpi/db'
import { type RawBuilder, sql } from 'kysely'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { detachContact } from '../deals/dependents.ts'
import { deal } from './load-fake.ts'
import { runReconcile } from './reconcile.ts'
import { lead } from './sync-fake.ts'
import { type Base, load, loadBench, openBase, syncOptions } from './testing/load-bench.ts'
import { projectOf } from './testing/moved-deal.ts'
import { openIssueLines } from './testing/record-sets.ts'

// Сумму в незнакомой валюте CRM не записала, запись с тех пор стала в CRM новее, а валюту добавили в
// список (тикет crm-build/40, writeWaitingMoney в deals.ts): деньги Pipedrive ложатся, если их после той
// версии не меняли. Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные. Тесты идут по
// порядку и продолжают состояние базы.

loadBench()
vi.setConfig({ testTimeout: 120_000 })

const BEFORE = '2026-02-01T10:00:00Z'
/** Версия, где в Pipedrive 100 EUR сменили на 500 PLN. */
const CHANGED = '2026-03-01T10:00:00Z'

const OLD = { amount: '100.00', currency: 'EUR' }
const PIPEDRIVE = { amount: '500.00', currency: 'PLN' }

let base: Base
let alpi: string

type Row = Record<string, unknown> & { id: string; primary_contact_id: string | null }

const run = (query: RawBuilder<unknown>) => query.execute(base.owner)

/** Строка истории сделки; автор — любой ответственный проекта, `null` — система. */
const log = (
  id: string,
  field: string,
  {
    system = false,
    source = null,
    at = null,
  }: { system?: boolean; source?: 'pipedrive' | null; at?: string | null } = {},
) =>
  run(sql`
    insert into change_log (project_id, entity_type, entity_id, field, source, occurred_at, actor_id)
    values (${alpi}::uuid, 'deal', ${id}::uuid, ${field}, ${source},
      coalesce(${at}::timestamptz, now()),
      case when ${system}::boolean then null else (
        select owner_id from deal where project_id = ${alpi}::uuid and owner_id is not null limit 1
      ) end)
  `)

/** Что случилось с записью в CRM после версии Pipedrive — и какие деньги у неё останутся. */
const CASES: {
  name: string
  edit: (row: Row) => Promise<unknown>
  money: { amount: string; currency: string }
}[] = [
  {
    name: 'очистка корзины отвязала контакт',
    edit: (row) =>
      withProject(base.app, alpi, (trx) =>
        detachContact({ db: trx, projectId: alpi, actorId: null }, row.primary_contact_id ?? '', [
          row.id,
        ]),
      ),
    money: PIPEDRIVE,
  },
  {
    name: 'добавили заметку',
    edit: ({ id }) =>
      run(sql`
        insert into note (project_id, deal_id, text, author_id)
        select project_id, ${id}::uuid, '<p>Нотатка людини</p>', owner_id from deal
        where project_id = ${alpi}::uuid and owner_id is not null limit 1
      `),
    money: PIPEDRIVE,
  },
  {
    // Деньги при этом менял автор до той версии, сама Pipedrive и система без автора: это не правка.
    name: 'сменили название',
    edit: async ({ id }) => {
      await run(sql`
        update deal set title = 'Правка людини', updated_at = now() where id = ${id}::uuid
      `)
      await log(id, 'title')
      await log(id, 'amount', { at: BEFORE })
      await log(id, 'amount', { source: 'pipedrive' })
      await log(id, 'currency', { system: true })
    },
    money: PIPEDRIVE,
  },
  {
    name: 'человек сменил сумму',
    edit: async ({ id }) => {
      await run(sql`update deal set amount = 7, updated_at = now() where id = ${id}::uuid`)
      await log(id, 'amount')
    },
    money: { amount: '7.00', currency: 'EUR' },
  },
  {
    name: 'человек сменил только валюту',
    edit: async ({ id }) => {
      await run(sql`update deal set currency = 'UAH', updated_at = now() where id = ${id}::uuid`)
      await log(id, 'currency')
    },
    money: { amount: '100.00', currency: 'UAH' },
  },
  {
    name: 'сумму сменил ключ API',
    edit: async ({ id }) => {
      await run(sql`
        with key as (
          insert into api_key (project_id, name, secret_hash, secret_prefix, created_by)
          values (${alpi}::uuid, ${`Ключ ${id}`}, encode(sha256(${id}::text::bytea), 'hex'),
            'vygadka4', (select id from "user" limit 1))
          returning id
        )
        insert into change_log (project_id, entity_type, entity_id, field, actor_api_key_id)
        select ${alpi}::uuid, 'deal', ${id}::uuid, 'amount', key.id from key
      `)
      await run(sql`update deal set amount = 8, updated_at = now() where id = ${id}::uuid`)
    },
    money: { amount: '8.00', currency: 'EUR' },
  },
  {
    name: 'сумму сменил источник регистраций',
    edit: async ({ id }) => {
      await run(sql`
        with source as (
          insert into intake_source (project_id, name, pipeline_id, key_hash, key_prefix, created_by)
          select ${alpi}::uuid, ${`Джерело ${id}`}, pipeline_id,
            encode(sha256(${id}::text::bytea), 'hex'), 'vygadka4vyga', (select id from "user" limit 1)
          from deal where id = ${id}::uuid
          returning id
        )
        insert into change_log (project_id, entity_type, entity_id, field, actor_intake_source_id)
        select ${alpi}::uuid, 'deal', ${id}::uuid, 'amount', source.id from source
      `)
      await run(sql`update deal set amount = 9, updated_at = now() where id = ${id}::uuid`)
    },
    money: { amount: '9.00', currency: 'EUR' },
  },
  {
    name: 'сумма и валюта уже такие же, и строка товара им не мешает',
    edit: async ({ id }) => {
      await run(sql`
        update deal set amount = 500, currency = 'PLN', updated_at = now() where id = ${id}::uuid
      `)
      await addLine(id)
    },
    money: PIPEDRIVE,
  },
  {
    name: 'есть строка товара — её цена в прежней валюте',
    edit: async ({ id }) => {
      await run(sql`update deal set updated_at = now() where id = ${id}::uuid`)
      await addLine(id)
    },
    money: OLD,
  },
]

const addLine = (id: string) =>
  run(sql`
    insert into deal_product (project_id, deal_id, product_id, quantity, unit_price)
    select project_id, ${id}::uuid, id, 1, 100 from product where project_id = ${alpi}::uuid limit 1
  `)

/** Сделка и лид каждого случая — у одного человека. */
const dealNo = (index: number) => 101 + index * 2
const recordsFor = (n: number) =>
  [
    ['deal', 1000 + n],
    ['lead', `5f1d2c3b-0a1b-4c2d-8e3f-000000000${n}`],
  ] as const
const recordsOf = (index: number) => recordsFor(dealNo(index))
const LINED = CASES.length - 1

async function rowOf(type: 'deal' | 'lead', id: number | string): Promise<Row> {
  const { rows } = await sql<Row>`
    select d.* from external_link l join deal d on d.id::text = l.entity_id
    where l.entity_type = ${type} and l.external_id = ${String(id)}
  `.execute(base.owner)
  if (rows.length !== 1 || !rows[0]) throw new Error(`копий ${type}/${id}: ${rows.length}`)
  return rows[0]
}

async function allRows(): Promise<Row[]> {
  const rows: Row[] = []
  for (const index of CASES.keys()) {
    for (const [type, id] of recordsOf(index)) rows.push(await rowOf(type, id))
  }
  return rows
}

const reconcile = async () => expect((await runReconcile(syncOptions(base))).status).toBe('done')
const waiting = async () =>
  (await openIssueLines(base.owner))
    .filter((line) => line.includes('UNKNOWN_CURRENCY'))
    .map((line) => line.split(' ')[1])

/** Сделка и лид `n`: в Pipedrive `amount` `currency` версии `at`. */
function setOne(n: number, amount: number, currency: string, at: string, state = base.fake.state) {
  const open = { status: 'open', lost_time: null, close_time: null, lost_reason: null }
  const own = deal(n, { ...open, value: amount, currency, update_time: at })
  const [, [, id]] = recordsFor(n)
  const value = { amount, currency }
  state.deals.set(own.id, own)
  state.leads.set(id, lead(id, { person_id: own.person_id, value, update_time: at }))
}

/** То же у записей всех случаев. */
function setPipedrive(amount: number, currency: string, at: string, state = base.fake.state) {
  for (const index of CASES.keys()) setOne(dealNo(index), amount, currency, at, state)
}

const addCurrency = (code: string, position: number) =>
  run(sql`
    insert into project_currency (project_id, code, position) values (${alpi}::uuid, ${code}, ${position})
  `)

/** Строки сделки и лида `n`. */
const pairOf = (n: number) => Promise.all(recordsFor(n).map(([type, id]) => rowOf(type, id)))

/**
 * Сделка и лид `n`: 100 EUR записаны, версия CHANGED — 500 `currency`, которой в списке нет, — ждёт, а
 * название с тех пор сменил человек.
 */
async function waitingPair(n: number, currency: string) {
  setOne(n, 100, 'EUR', BEFORE)
  await reconcile()
  setOne(n, 500, currency, CHANGED)
  await reconcile()
  for (const { id } of await pairOf(n)) {
    await run(sql`
      update deal set title = 'Правка людини', updated_at = now() where id = ${id}::uuid
    `)
    await log(id, 'title')
  }
  const rows = await pairOf(n)
  for (const row of rows) expect(row).toMatchObject(OLD)
  expect(await waiting()).toEqual(recordsFor(n).map(([, id]) => String(id)))
  return rows
}

describe('деньги, которые ждали валюту', () => {
  beforeAll(async () => {
    base = await openBase('waiting_money', (state) => setPipedrive(100, 'EUR', BEFORE, state))
    alpi = projectOf(base, 'alpi')
    expect(await load(base)).not.toBeNull()
    setPipedrive(500, 'PLN', CHANGED)
    await reconcile()
    // Валюты ещё нет: проблема у каждой записи, прежние деньги на месте.
    expect(await waiting()).toHaveLength(CASES.length * 2)
    for (const row of await allRows()) expect(row).toMatchObject(OLD)
    await addCurrency('PLN', 4)
    for (const [index, { edit }] of CASES.entries()) {
      for (const [type, id] of recordsOf(index)) await edit(await rowOf(type, id))
    }
  }, 180_000)

  it('сверка пишет сумму и валюту, если их не меняли, а остальные правки и время не трогает', async () => {
    const before = await allRows()
    await reconcile()
    const after = await allRows()
    for (const [index, { name, money }] of CASES.entries()) {
      for (const [at, type] of (['сделка', 'лид'] as const).entries()) {
        const place = index * 2 + at
        expect(after[place], `${name}: ${type}`).toEqual({ ...before[place], ...money })
      }
    }
    // Открыта только у записей со строкой товара: записать валюту им нельзя.
    expect(await waiting()).toEqual(recordsOf(LINED).map(([, id]) => String(id)))
  })

  it('повторная сверка ничего не меняет', async () => {
    const before = await allRows()
    await reconcile()
    expect(await allRows()).toEqual(before)
    expect(await waiting()).toHaveLength(2)
  })

  it('строки товара убрали — следующая сверка записывает деньги и закрывает проблему', async () => {
    for (const [type, id] of recordsOf(LINED)) {
      const row = await rowOf(type, id)
      await run(sql`delete from deal_product where deal_id = ${row.id}::uuid`)
    }
    await reconcile()
    for (const [type, id] of recordsOf(LINED)) {
      expect(await rowOf(type, id), type).toMatchObject(PIPEDRIVE)
    }
    expect(await waiting()).toEqual([])
  })

  it('проблемы нет — деньги этой версии CRM уже видела, и сверка их не возвращает', async () => {
    for (const [type, id] of recordsOf(0)) {
      const row = await rowOf(type, id)
      await run(sql`update deal set amount = 1, updated_at = now() where id = ${row.id}::uuid`)
    }
    const before = await allRows()
    await reconcile()
    expect(await allRows()).toEqual(before)
  })

  it('старая версия пришла после новой — её деньги не пишутся, а новая их ещё запишет', async () => {
    const rows = await waitingPair(131, 'CZK')
    await addCurrency('CZK', 5)
    // Прежние версии — из отставшего списка или из архива загрузки.
    for (const [amount, currency, at] of [
      [100, 'EUR', BEFORE],
      [300, 'PLN', '2026-01-01T10:00:00Z'],
    ] as const) {
      setOne(131, amount, currency, at)
      await reconcile()
      expect(await pairOf(131), currency).toEqual(rows)
      expect(await waiting(), currency).toHaveLength(2)
    }

    setOne(131, 500, 'CZK', CHANGED)
    await reconcile()
    const money = { amount: '500.00', currency: 'CZK' }
    expect(await pairOf(131)).toEqual(rows.map((row) => ({ ...row, ...money })))
    expect(await waiting()).toEqual([])
  })

  it('следующая версия — тоже в незнакомой валюте: прежнюю после неё не пишут', async () => {
    const rows = await waitingPair(133, 'HUF')
    const later = '2026-04-01T10:00:00Z'
    setOne(133, 700, 'SEK', later)
    await reconcile()
    await addCurrency('HUF', 6)
    setOne(133, 500, 'HUF', CHANGED)
    await reconcile()
    expect(await pairOf(133)).toEqual(rows)
    expect(await waiting()).toHaveLength(2)

    await addCurrency('SEK', 7)
    setOne(133, 700, 'SEK', later)
    await reconcile()
    const money = { amount: '700.00', currency: 'SEK' }
    expect(await pairOf(133)).toEqual(rows.map((row) => ({ ...row, ...money })))
    expect(await waiting()).toEqual([])
  })

  it('проблема без версии (лиды до обновления): начальная валюта её не закрывает, добавленная — закрывает', async () => {
    const rows = await waitingPair(135, 'NOK')
    await run(sql`update pipedrive_issue set source_time = null where resolved_at is null`)
    await addCurrency('NOK', 8)
    setOne(135, 100, 'EUR', BEFORE)
    await reconcile()
    expect(await pairOf(135)).toEqual(rows)
    expect(await waiting()).toHaveLength(2)

    setOne(135, 500, 'NOK', CHANGED)
    await reconcile()
    const money = { amount: '500.00', currency: 'NOK' }
    expect(await pairOf(135)).toEqual(rows.map((row) => ({ ...row, ...money })))
    expect(await waiting()).toEqual([])
  })
})
