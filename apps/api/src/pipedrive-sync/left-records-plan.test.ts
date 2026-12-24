import { withProject } from '@alpi/db'
import {
  CompiledQuery,
  type KyselyPlugin,
  PostgresQueryCompiler,
  type RootOperationNode,
  sql,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import { leftRecords } from './left-records.ts'
import { load, loadBench, openBase } from './testing/load-bench.ts'
import { projectOf } from './testing/moved-deal.ts'

// Созданное в CRM у прежней копии (тикет crm-pipedrive-sync/42) считается на каждый переезд сделки, под её
// блокировкой, и на каждой странице проблем: ссылки Pipedrive ищутся по индексу записи и под
// row-level security роли приложения, а не перебором всех ссылок проекта. Время от машины зависит,
// поэтому проверяется план — той самой команды, которую выполнила функция.

const LINKS = 30_000
const COPIES = 50
const TASKS = 10

loadBench()

describe('созданное в CRM у прежней копии: план под ролью приложения', () => {
  it('одна сделка и страница из 50 — ссылки по индексу записи', { timeout: 600_000 }, async () => {
    const base = await openBase('left_plan', () => {})
    await load(base)
    const alpi = projectOf(base, 'alpi')
    const copies = await base.owner.transaction().execute(async (trx) => {
      // Только объём: проверяется чтение.
      await sql`set local session_replication_role = replica`.execute(trx)
      const { rows } = await sql<{ id: string }>`
        insert into deal
        select r.* from (select * from deal where project_id = ${alpi} limit 1) one,
          generate_series(1, ${COPIES}::int) n,
          jsonb_populate_record(null::deal, to_jsonb(one)
            || jsonb_build_object('id', gen_random_uuid(), 'title', 'Копія ' || n)) r
        returning id
      `.execute(trx)
      const ids = rows.map((row) => row.id)
      await sql`
        insert into task
        select r.* from (select * from task where project_id = ${alpi} limit 1) one,
          unnest(${ids}::uuid[]) copy, generate_series(1, ${TASKS}::int) n,
          jsonb_populate_record(null::task, to_jsonb(one)
            || jsonb_build_object('id', gen_random_uuid(), 'deal_id', copy, 'subject', 'Задача ' || n,
              'deleted_at', null)) r
      `.execute(trx)
      // Половина задач — из Pipedrive.
      await sql`
        insert into external_link (project_id, entity_type, entity_id, source, external_id)
        select ${alpi}, 'task', id::text, 'pipedrive', (90000000 + row_number() over ())::text
        from (select id, row_number() over (partition by deal_id) as n from task
          where deal_id = any(${ids}::uuid[])) t
        where t.n % 2 = 0
      `.execute(trx)
      await sql`
        insert into external_link (project_id, entity_type, entity_id, source, external_id)
        select ${alpi}, (array['task', 'note', 'file'])[1 + n % 3], gen_random_uuid()::text,
          'pipedrive', (10000000 + n)::text
        from generate_series(1, ${LINKS}::int) n
      `.execute(trx)
      return ids
    })
    await sql`vacuum analyze deal, task, external_link`.execute(base.owner)

    const compiler = new PostgresQueryCompiler()
    let command: { sql: string; parameters: readonly unknown[] } | undefined
    const record: KyselyPlugin = {
      transformQuery({ node, queryId }): RootOperationNode {
        command = compiler.compileQuery(node, queryId)
        return node
      },
      transformResult: async ({ result }) => result,
    }
    for (const ids of [copies.slice(0, 1), copies]) {
      const plan = await withProject(base.app, alpi, async (trx) => {
        const left = await leftRecords(trx.withPlugin(record), ids)
        expect(ids.map((id) => left.get(id)?.tasks)).toEqual(ids.map(() => TASKS / 2))
        const { rows } = await trx.executeQuery<{ 'QUERY PLAN': string }>(
          CompiledQuery.raw(`explain ${command?.sql}`, [...(command?.parameters ?? [])]),
        )
        return rows.map((row) => row['QUERY PLAN']).join('\n')
      })
      expect(plan).toMatch(/external_link_record_idx[^\n]*\n\s*Index Cond: [^\n]*entity_id = ANY/)
      expect(plan).not.toContain('Seq Scan on external_link')
    }
  })
})
