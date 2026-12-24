import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Команда без тимлида (тикет crm-build/28, миграция 0076_team_without_lead): прежние команды не
// меняются, отключение тимлида оставляет команду без него, последний администратор — по-прежнему
// отказ, откат с командой без тимлида отказывает и ничего не меняет; сделка, от которой отвязали
// задачу, — отдельным столбцом истории. Имена — выдуманные.

const BEFORE = '0075_phones_as_entered'
const MIGRATION = '0076_team_without_lead'
const DEAL = '00000000-0000-4000-8000-000000000001'

describe('команда без тимлида (0076_team_without_lead)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let project: string

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    expect((await down()).error).toBeUndefined()
    await db
      .insertInto('user')
      .values(
        ['admin', 'lead', 'manager'].map((id) => ({
          id,
          name: `Вигаданий ${id}`,
          email: `${id}@example.com`,
        })),
      )
      .execute()
    project = (await createProject(db, { code: 'main', name: 'Проєкт' })).id
    for (const user of ['admin', 'lead', 'manager']) {
      await db
        .insertInto('project_member')
        .values({
          project_id: project,
          user_id: user,
          role_id: db
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', project)
            .where('is_admin', '=', user === 'admin')
            .limit(1),
        })
        .execute()
    }
    await db.transaction().execute(async (trx) => {
      const { id } = await trx
        .insertInto('team')
        .values({ project_id: project, name: 'Північ', lead_user_id: 'lead' })
        .returning('id')
        .executeTakeFirstOrThrow()
      // Состав до 0082_several_teams — столбцом.
      await sql`update project_member set team_id = ${id} where user_id in ('lead', 'manager')`.execute(
        trx,
      )
    })
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  const up = () => createMigrator(db).migrateTo(MIGRATION)
  const down = () => createMigrator(db).migrateTo(BEFORE)
  const teams = () => db.selectFrom('team').selectAll().orderBy('id').execute()
  const members = () =>
    db
      .selectFrom('project_member')
      .selectAll()
      .select(sql<string | null>`team_id`.as('team_id'))
      .orderBy('user_id')
      .execute()
  const disable = (user: string, disabled = true) =>
    db
      .updateTable('project_member')
      .set({ disabled_at: disabled ? sql`now()` : null })
      .where('user_id', '=', user)
      .execute()

  /** Строка истории задачи `field`: «было» — сделка DEAL или пусто. */
  const change = (on: Kysely<Database>, field: string, before: string | null = DEAL) =>
    on
      .insertInto('change_log')
      .values({
        project_id: project,
        actor_id: 'admin',
        entity_type: 'task',
        entity_id: DEAL,
        field,
        before: JSON.stringify(before),
        after: null,
      })
      .execute()
  const dealsBefore = async () =>
    (
      await db
        .selectFrom('change_log')
        .select(['field', 'task_deal_before'])
        .orderBy('recorded_at')
        .execute()
    ).map((row) => [row.field, row.task_deal_before])

  it('до миграции тимлида не отключить; после — команда остаётся без него, состав прежний', async () => {
    await expect(disable('lead')).rejects.toMatchObject({ code: 'TM002' })
    await change(db, 'dealId')
    await change(db, 'dealId', null)
    await change(db, 'ownerId')
    const before = { teams: await teams(), members: await members() }
    expect((await up()).error).toBeUndefined()
    expect(await dealsBefore()).toEqual([
      ['dealId', DEAL],
      ['dealId', null],
      ['ownerId', null],
    ])
    expect({ teams: await teams(), members: await members() }).toEqual(before)

    await disable('lead')
    expect((await teams()).map((team) => team.lead_user_id)).toEqual([null])
    expect((await members()).map((m) => [m.user_id, m.team_id !== null])).toEqual([
      ['admin', false],
      ['lead', true],
      ['manager', true],
    ])
    // Отключённый тимлидом не становится, последний администратор остаётся.
    await expect(
      db.updateTable('team').set({ lead_user_id: 'lead' }).execute(),
    ).rejects.toMatchObject({ code: 'TM001' })
    await expect(disable('admin')).rejects.toMatchObject({ code: 'AR002' })
  })

  it('новая строка «задача сменила сделку»: столбец ставит база, роль приложения его не пишет', async () => {
    const asApp = <T>(fn: (trx: Kysely<Database>) => Promise<T>) =>
      withProject(db, project, async (trx) => {
        await sql`set local role alpi_app`.execute(trx)
        return fn(trx)
      })
    await asApp((trx) => change(trx, 'dealId'))
    expect((await dealsBefore()).at(-1)).toEqual(['dealId', DEAL])
    await expect(
      asApp((trx) =>
        sql`insert into change_log (project_id, actor_id, entity_type, entity_id, field, task_deal_before)
          values (${project}, 'admin', 'task', ${DEAL}, 'ownerId', ${DEAL})`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('откат: есть команда без тимлида — отказ с их числом, всё прежнее; назначили — откат и путь обратно', async () => {
    const before = { teams: await teams(), members: await members() }
    expect(String((await down()).error)).toContain('команд без тимлида — 1')
    expect({ teams: await teams(), members: await members() }).toEqual(before)

    await db.updateTable('team').set({ lead_user_id: 'manager' }).execute()
    expect((await down()).error).toBeUndefined()
    await expect(disable('manager')).rejects.toMatchObject({ code: 'TM002' })
    await expect(
      db.updateTable('team').set({ lead_user_id: null }).execute(),
    ).rejects.toMatchObject({ code: '23502' })

    expect((await up()).error).toBeUndefined()
    await disable('manager')
    expect((await teams()).map((team) => team.lead_user_id)).toEqual([null])
  })
})
