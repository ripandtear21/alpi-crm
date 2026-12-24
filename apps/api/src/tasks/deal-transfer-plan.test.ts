import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { maybeMovedWith } from './deal-transfer.ts'

// Отмена передачи ищет задачи, отвязанные от своей сделки, по индексу change_log_task_deal_idx и под
// row-level security роли приложения (тикет crm-build/28): сделка — в условии индекса, а не в фильтре
// по всем сменам привязки. Время от машины зависит, поэтому проверяется план.

const ROWS = 60_000

describe('задачи, отвязанные от сделки: план под ролью приложения', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_moved_plan')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Обсяг журналу')).id
    await sql`
      insert into change_log (project_id, actor_id, entity_type, entity_id, field, before, after)
      select ${project}, ${admin.id}, 'task', gen_random_uuid(),
        case when n % 3 = 0 then 'dealId' else 'ownerId' end, to_jsonb(gen_random_uuid()), null
      from generate_series(1, ${ROWS}::int) n
    `.execute(h.owner)
    await sql`vacuum analyze change_log`.execute(h.owner)
  }, 120_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('сделка — в условии индекса, журнал целиком не читается', async () => {
    const { rows } = await withProject(h.appDb, project, (trx) =>
      sql<{ 'QUERY PLAN': string }>`
        explain select from change_log c
        where ${maybeMovedWith(['00000000-0000-4000-8000-000000000001'])}
      `.execute(trx),
    )
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n')
    expect(plan).toMatch(
      /change_log_task_deal_idx[^\n]*\n\s*Index Cond: [^\n]*task_deal_before = kept\w*\.id/,
    )
    expect(plan).not.toContain('Seq Scan on change_log')
  })
})
