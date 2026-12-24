import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { migrationsAfter, startTestDatabase, type TestDatabase } from './testing/index.ts'

// «Усі» в «Обране» (тикет crm-filters/40, миграция 0049_filter_favorite_all): запись вида all
// без ссылок на фильтр, человека и команду; у пользователя в проекте не больше одной такой;
// строки «Обране» до миграции остаются; откат удаляет строки all и применяется заново.
// Изоляция проектов под ролью приложения — project-isolation.test.ts. Имена — вымышленные.

const BEFORE = '0048_deal_lost_comment'
const MIGRATION = '0049_filter_favorite_all'

describe('«Усі» в «Обране» (0049_filter_favorite_all)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let projectId: string
  let teamId: string
  let filterId: string

  /** Строка «Обране» пользователя `userId` вида all с полями `extra`. */
  const insertAll = (userId: string, extra: Record<string, string> = {}) =>
    db
      .insertInto('filter_favorite')
      .values({ project_id: projectId, user_id: userId, kind: 'all', ...extra })
      .returning(['id', 'kind', 'saved_filter_id', 'target_user_id', 'team_id'])
      .executeTakeFirstOrThrow()

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const before = await createMigrator(db).migrateTo(BEFORE)
    expect(before.error).toBeUndefined()

    projectId = (
      await db
        .insertInto('project')
        .values({ code: 'alpi', name: 'ALPI' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    for (const id of ['author', 'mate']) {
      await db
        .insertInto('user')
        .values({ id, name: id, email: `${id}@example.test` })
        .execute()
      await db
        .insertInto('project_member')
        .values({
          project_id: projectId,
          user_id: id,
          role_id: db
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', projectId)
            .where('is_admin', '=', true),
        })
        .execute()
    }
    // Лидер команды состоит в ней (отложенная проверка team_lead_in_team) — одной транзакцией.
    teamId = await db.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectId, name: 'Команда', lead_user_id: 'mate' })
        .returning('id')
        .executeTakeFirstOrThrow()
      // База здесь — до 0082_several_teams: состав столбцом.
      await sql`update project_member set team_id = ${team.id}
        where project_id = ${projectId} and user_id = 'mate'`.execute(trx)
      return team.id
    })
    filterId = (
      await db
        .insertInto('saved_filter')
        .values({
          project_id: projectId,
          entity: 'deals',
          name: 'Фільтр',
          visibility: 'personal',
          owner_id: 'author',
          filter: JSON.stringify({ and: [] }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    // «Обране» до миграции: человек — остаётся после неё.
    await db
      .insertInto('filter_favorite')
      .values({ project_id: projectId, user_id: 'author', kind: 'user', target_user_id: 'mate' })
      .execute()

    const applied = await migrateToLatest(db)
    expect(applied.map((r) => [r.migrationName, r.status])).toContainEqual([MIGRATION, 'Success'])
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  it('запись all — без фильтра, человека и команды; строки до миграции на месте', async () => {
    expect(await insertAll('author')).toEqual({
      id: expect.any(String),
      kind: 'all',
      saved_filter_id: null,
      target_user_id: null,
      team_id: null,
    })
    const people = await db
      .selectFrom('filter_favorite')
      .select(['user_id', 'target_user_id'])
      .where('kind', '=', 'user')
      .execute()
    expect(people).toEqual([{ user_id: 'author', target_user_id: 'mate' }])
  })

  it('all со ссылкой на фильтр, человека или команду — отказ проверки базы', async () => {
    for (const extra of [
      { saved_filter_id: filterId },
      { target_user_id: 'mate' },
      { team_id: teamId },
    ]) {
      await expect(insertAll('mate', extra), JSON.stringify(extra)).rejects.toThrow(
        /filter_favorite_target/,
      )
    }
    // Прежние виды по-прежнему требуют свою цель, неизвестный вид — отказ.
    await expect(
      db
        .insertInto('filter_favorite')
        .values({ project_id: projectId, user_id: 'mate', kind: 'team' })
        .execute(),
    ).rejects.toThrow(/filter_favorite_target/)
    await expect(
      db
        .insertInto('filter_favorite')
        .values({ project_id: projectId, user_id: 'mate', kind: 'pipeline' as 'all' })
        .execute(),
    ).rejects.toThrow(/filter_favorite_kind_values/)
  })

  it('вторая запись all у того же пользователя — отказ; у другого — можно', async () => {
    await expect(insertAll('author')).rejects.toThrow(/filter_favorite_target_once/)
    expect((await insertAll('mate')).kind).toBe('all')
    const rows = await db
      .selectFrom('filter_favorite')
      .select('user_id')
      .where('kind', '=', 'all')
      .orderBy('user_id')
      .execute()
    expect(rows).toEqual([{ user_id: 'author' }, { user_id: 'mate' }])
  })

  it('откат удаляет строки all, остальное «Обране» остаётся; затем миграция применяется заново', async () => {
    await sql`create database favorite_all_rollback`.execute(db)
    const url = new URL(testDb.connectionString)
    url.pathname = '/favorite_all_rollback'
    const scratch = createDb(url.href)
    try {
      await migrateToLatest(scratch)
      const project = await scratch
        .insertInto('project')
        .values({ code: 'alpi', name: 'ALPI' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await scratch
        .insertInto('user')
        .values({ id: 'author', name: 'Автор', email: 'a@example.test' })
        .execute()
      await scratch
        .insertInto('project_member')
        .values({
          project_id: project.id,
          user_id: 'author',
          role_id: scratch
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', project.id)
            .where('is_admin', '=', true),
        })
        .execute()
      await scratch
        .insertInto('filter_favorite')
        .values([
          { project_id: project.id, user_id: 'author', kind: 'all' },
          { project_id: project.id, user_id: 'author', kind: 'user', target_user_id: 'author' },
        ])
        .execute()

      const after = await migrationsAfter(scratch, BEFORE)
      expect(after[0]).toBe(MIGRATION)
      const down = await createMigrator(scratch).migrateTo(BEFORE)
      expect(down.error).toBeUndefined()
      expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual(
        [...after].reverse().map((name) => [name, 'Down', 'Success']),
      )
      const kinds = await sql<{ kind: string }>`select kind from filter_favorite`.execute(scratch)
      expect(kinds.rows).toEqual([{ kind: 'user' }])
      // Схема — как до миграции: вид all снова не пускается.
      await expect(
        sql`
          insert into filter_favorite (project_id, user_id, kind)
          values (${project.id}, 'author', 'all')
        `.execute(scratch),
      ).rejects.toThrow(/filter_favorite_kind_values/)

      const again = await migrateToLatest(scratch)
      expect(again.map((r) => [r.migrationName, r.status])).toEqual(
        after.map((name) => [name, 'Success']),
      )
    } finally {
      await scratch.destroy()
    }
  })
})
