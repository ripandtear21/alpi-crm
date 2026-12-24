import { withProject } from '@alpi/db'
import {
  CompiledQuery,
  type KyselyPlugin,
  PostgresQueryCompiler,
  type RootOperationNode,
  sql,
} from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { writeDealProducts } from './deal-products.ts'
import { purchaseLines } from './purchases.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Запись строк товаров одной сделки читает её строки, а не все строки проекта (тикет
// crm-pipedrive-sync/44). Время от машины зависит, поэтому проверяется, сколько строк прочитали
// выполненные записью запросы — под ролью приложения: служебной роли row-level security не мешает
// брать индекс, и там разницы не видно.

const DEALS = 5000
/** Сделка, чьи товары пишутся: в середине проекта. */
const DEAL = 2500
const CATALOG = 501
const PACKAGE = 'a'.repeat(40)
const T1 = '2025-03-01T08:00:00Z'

let sync: SyncDatabase

beforeAll(async () => {
  sync = await startSyncDatabase('sync_deal_products_plan')
  const { id, pipelineId, stages } = sync.projects.a
  await sync.owner.transaction().execute(async (trx) => {
    // События при вставке не нужны: проверяется чтение.
    await sql`set local session_replication_role = replica`.execute(trx)
    // У каждой сделки — строка Pipedrive и строка из поля «Пакет».
    await sql`
      with own as (
        select cast(${id} as uuid) as id, cast(${T1} as timestamptz) as at
      ),
      catalog as (
        insert into product (project_id, name)
        select own.id, name from own, unnest(array['Базовий', 'VIP']) name
        returning id, name
      ),
      deals as (
        insert into deal (project_id, title, pipeline_id, stage_id, currency, updated_at)
        select own.id, n::text, cast(${pipelineId} as uuid), cast(${stages[0]} as uuid), 'UAH', own.at
        from own, generate_series(1, cast(${DEALS} as int)) n
        returning id, title
      ),
      lines as (
        insert into deal_product
          (project_id, deal_id, product_id, quantity, unit_price, created_at, updated_at)
        select own.id, d.id, c.id, 1, case c.name when 'VIP' then 0 else 100 end, own.at, own.at
        from own, deals d, catalog c
        returning id, deal_id, product_id
      ),
      links (kind, record, number) as (
        select 'deal', id, title from deals
        union all
        select 'product', id, cast(${CATALOG} as text) from catalog where name = 'Базовий'
        union all
        select 'deal_product', l.id, d.title
        from lines l join deals d on d.id = l.deal_id join catalog c on c.id = l.product_id
        where c.name = 'Базовий'
        union all
        select 'deal_product_field', l.id, d.title || ':' || cast(${PACKAGE} as text) || ':1'
        from lines l join deals d on d.id = l.deal_id join catalog c on c.id = l.product_id
        where c.name = 'VIP'
      )
      insert into external_link (project_id, entity_type, entity_id, source, external_id)
      select own.id, kind, record::text, 'pipedrive', number from own, links
    `.execute(trx)
  })
  await sql`vacuum analyze deal, deal_product, external_link, product`.execute(sync.owner)
}, 120_000)

afterAll(async () => {
  await sync?.stop()
})

interface PlanNode {
  'Relation Name'?: string
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Index Recheck'?: number
  'Shared Hit Blocks': number
  'Shared Read Blocks': number
  Plans?: PlanNode[]
}

/** Больше всего строк, которые прочитал из таблицы товаров или ссылок один узел плана. */
function mostRows(node: PlanNode): number {
  const read = ['deal_product', 'external_link'].includes(node['Relation Name'] ?? '')
    ? node['Actual Loops'] *
      (node['Actual Rows'] +
        (node['Rows Removed by Filter'] ?? 0) +
        (node['Rows Removed by Index Recheck'] ?? 0))
    : 0
  return Math.max(read, ...(node.Plans ?? []).map(mostRows))
}

it('запись товаров сделки читает её строки, а не строки и ссылки всего проекта', async () => {
  const compiler = new PostgresQueryCompiler()
  const commands = new Map<string, readonly unknown[]>()
  const record: KyselyPlugin = {
    transformQuery({ node, queryId }): RootOperationNode {
      const { sql: text, parameters } = compiler.compileQuery(node, queryId)
      if (/^\s*select/.test(text) && text.includes('deal_product')) commands.set(text, parameters)
      return node
    },
    transformResult: async ({ result }) => result,
  }
  const deal = {
    id: DEAL,
    is_deleted: false,
    products_count: 1,
    add_time: T1,
    update_time: T1,
    custom_fields: { [PACKAGE]: 1 },
  }
  const line = {
    id: DEAL,
    deal_id: DEAL,
    product_id: CATALOG,
    item_price: 100,
    quantity: 1,
    add_time: T1,
    update_time: T1,
  }
  const field = {
    key: PACKAGE,
    name: 'Пакет',
    type: 'enum',
    options: [{ id: 1, label: 'VIP' }],
    important: false,
    pipelines: 'all' as const,
  }
  const writes = await writeDealProducts(
    sync.appDb.withPlugin(record),
    [deal],
    [line],
    purchaseLines([deal], new Map([[PACKAGE, field]])),
  )
  // Обе строки найдены по ссылкам: ничего не добавлено и не удалено.
  expect(writes).toEqual([
    {
      dealPipedriveId: DEAL,
      projectId: sync.projects.a.id,
      created: 0,
      updated: 0,
      deleted: 0,
      unchanged: 2,
      pending: 0,
    },
  ])

  // Строки сделок пачки, строки Pipedrive (дважды), строки из полей и их дубли.
  expect(commands.size).toBeGreaterThanOrEqual(5)
  await withProject(sync.appDb, sync.projects.a.id, async (trx) => {
    for (const [text, parameters] of commands) {
      const { rows } = await trx.executeQuery<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
        CompiledQuery.raw(`explain (analyze, buffers, format json) ${text}`, [...parameters]),
      )
      const plan = rows[0]?.['QUERY PLAN'][0].Plan
      if (!plan) throw new Error('нет плана')
      expect.soft(mostRows(plan), text).toBeLessThanOrEqual(4)
      // Обход всего индекса строк не показывает — только страницы.
      const pages = plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
      expect.soft(pages, text).toBeLessThan(100)
    }
  })
})
