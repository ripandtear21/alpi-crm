import { withProject } from '@alpi/db'
import {
  CompiledQuery,
  type KyselyPlugin,
  PostgresQueryCompiler,
  type RootOperationNode,
  sql,
} from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { unmappedRows } from '../from-pipedrive/unaccepted.ts'
import { type ApiHarness, startApiHarness } from '../testing/api-harness.ts'
import { purgeRecordUnmapped } from '../trash/unmapped.ts'
import { contactPipedriveInfo } from './pipedrive-info.ts'

// Блок «З Pipedrive» читается в каждой карточке контакта, поэтому ссылка Pipedrive ищется по индексу
// external_link_record_idx (0069) и под row-level security роли приложения (тикет crm-deals/23):
// id записи — в условии индекса, а не в фильтре по всем ссылкам проекта. Время от машины зависит,
// поэтому проверяется план — тех самых команд, которые выполнила функция.

const CONTACTS = 30_000

describe('метки и мессенджеры контакта: план под ролью приложения', () => {
  let h: ApiHarness
  let project: string
  let survivor: string
  let merged: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_pipedrive_info_plan')
    project = (await h.createProject(await h.signIn('owner'), 'Обсяг контактів')).id
    await h.owner.transaction().execute(async (trx) => {
      // События при вставке не нужны: проверяется чтение.
      await sql`set local session_replication_role = replica`.execute(trx)
      await sql`
        insert into contact (project_id, first_name, last_name)
        select ${project}, 'Вигадана', n::text from generate_series(1, ${CONTACTS}::int) n
      `.execute(trx)
      await sql`
        insert into external_link (project_id, entity_type, entity_id, source, external_id)
        select project_id, 'contact', id::text, 'pipedrive', last_name from contact
        where project_id = ${project}
      `.execute(trx)
      await sql`
        insert into pipedrive_unmapped (project_id, entity_type, entity_id, data)
        select project_id, 'contact', last_name,
          jsonb_build_object('contact_info',
            jsonb_build_object('labels', jsonb_build_array('Мітка ' || last_name)))
        from contact where project_id = ${project}
      `.execute(trx)
      const people = await trx
        .selectFrom('contact')
        .select('id')
        .where('project_id', '=', project)
        .where('last_name', 'in', ['1', '2'])
        .orderBy('last_name')
        .execute()
      survivor = people[0]?.id as string
      merged = people[1]?.id as string
      await trx
        .updateTable('contact')
        .set({ merged_into_id: survivor, merged_at: new Date() })
        .where('id', '=', merged)
        .execute()
    })
    await sql`vacuum analyze contact, external_link, pipedrive_unmapped`.execute(h.owner)
  }, 120_000)

  afterAll(async () => {
    await h?.stop()
  })

  /** Планы команд `run`, которые обращаются к ссылкам Pipedrive. */
  async function plans(run: (db: ApiHarness['appDb']) => Promise<unknown>): Promise<string[]> {
    const compiler = new PostgresQueryCompiler()
    const commands: { sql: string; parameters: readonly unknown[] }[] = []
    const record: KyselyPlugin = {
      transformQuery({ node, queryId }): RootOperationNode {
        const { sql: text, parameters } = compiler.compileQuery(node, queryId)
        if (text.includes('external_link')) commands.push({ sql: text, parameters })
        return node
      },
      transformResult: async ({ result }) => result,
    }
    return withProject(h.appDb, project, async (trx) => {
      await run(trx.withPlugin(record))
      expect(commands).toHaveLength(1)
      const texts: string[] = []
      for (const { sql: text, parameters } of commands) {
        const { rows } = await trx.executeQuery<{ 'QUERY PLAN': string }>(
          CompiledQuery.raw(`explain ${text}`, [...parameters]),
        )
        texts.push(rows.map((row) => row['QUERY PLAN']).join('\n'))
      }
      return texts
    })
  }

  const byRecord = /external_link_record_idx[^\n]*\n\s*Index Cond: [^\n]*entity_id = ANY/

  it('карточка: ссылка — по индексу записи, таблицы целиком не читаются', async () => {
    const [plan] = await plans(async (db) => {
      expect(await contactPipedriveInfo(db, survivor)).toEqual({
        labels: ['Мітка 1', 'Мітка 2'],
        messengers: [],
      })
    })
    expect(plan).toMatch(byRecord)
    expect(plan).not.toContain('Seq Scan')
  })

  it('непринятые значения (тикет crm-pipedrive-sync/45): ссылки — тем же индексом', async () => {
    const [plan] = await plans(async (db) => {
      const rows = await unmappedRows(db, ['contact'], [survivor, merged])
      expect(rows.map((row) => row.id)).toEqual(['1', '2'])
    })
    expect(plan).toMatch(byRecord)
    expect(plan).not.toContain('Seq Scan')
  })

  it('окончательное удаление: строки меток — тем же индексом', async () => {
    const [plan] = await plans((db) => purgeRecordUnmapped(db, 'contact', [survivor, merged]))
    expect(plan).toMatch(byRecord)
    expect(plan).not.toContain('Seq Scan')
  })
})
