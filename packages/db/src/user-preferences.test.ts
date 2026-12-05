import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { migrationsAfter, startTestDatabase, type TestDatabase } from './testing/index.ts'

// Личные настройки пользователя (тикет crm-pipedrive-look/03, миграция 0047_user_preferences):
// значения по умолчанию и проверки значений в базе, каскад при удалении пользователя, права роли
// приложения (читать, вставлять, менять значения; не удалять и не менять user_id), откат и
// повторное применение. Что чужую строку не видно через API — apps/api/src/preferences.
// Имена и адреса — вымышленные.

const MIGRATION = '0047_user_preferences'
const BEFORE = '0046_saved_filter_columns'
const APP_USER = 'alpi_test_user_preferences'

describe('личные настройки пользователя (0047_user_preferences)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>

  const addUser = (id: string) =>
    owner
      .insertInto('user')
      .values({ id, name: 'Тестовий Користувач', email: `${id}@example.test` })
      .execute()

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    await migrateToLatest(owner)
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
    await addUser('pref-a')
    await addUser('pref-b')
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  it('новая строка — dmy и 24 часа, язык не выбран', async () => {
    const row = await app
      .insertInto('user_preference')
      .values({ user_id: 'pref-a' })
      .returning(['user_id', 'language', 'date_format', 'time_format'])
      .executeTakeFirstOrThrow()
    expect(row).toEqual({
      user_id: 'pref-a',
      language: null,
      date_format: 'dmy',
      time_format: '24h',
    })
  })

  it('роль приложения меняет значения своей строки; база пускает только известные значения', async () => {
    for (const set of [
      { language: 'ru', date_format: 'us', time_format: '12h' },
      { language: 'uk', date_format: 'dmy', time_format: '24h' },
      { language: null },
    ]) {
      const updated = await app
        .updateTable('user_preference')
        .set({ ...set, updated_at: sql`now()` })
        .where('user_id', '=', 'pref-a')
        .executeTakeFirst()
      expect(updated.numUpdatedRows, JSON.stringify(set)).toBe(1n)
    }
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ language: 'en' }, /user_preference_language_values/],
      [{ language: '' }, /user_preference_language_values/],
      [{ date_format: 'mdy' }, /user_preference_date_format_values/],
      [{ time_format: '24' }, /user_preference_time_format_values/],
      [{ date_format: null }, /not-null|null value/],
    ]
    for (const [set, error] of bad) {
      await expect(
        app.updateTable('user_preference').set(set).where('user_id', '=', 'pref-a').execute(),
        JSON.stringify(set),
      ).rejects.toThrow(error)
    }
  })

  it('строка только у существующего пользователя, одна на пользователя', async () => {
    await expect(
      app.insertInto('user_preference').values({ user_id: 'nobody' }).execute(),
    ).rejects.toThrow(/user_preference_user_id_fkey/)
    await expect(
      app.insertInto('user_preference').values({ user_id: 'pref-a' }).execute(),
    ).rejects.toThrow(/user_preference_pkey/)
  })

  it('роль приложения не удаляет строки и не переносит их на другого пользователя', async () => {
    await expect(
      app.deleteFrom('user_preference').where('user_id', '=', 'pref-a').execute(),
    ).rejects.toThrow(/permission denied/)
    await expect(
      app
        .updateTable('user_preference')
        .set({ user_id: 'pref-b' })
        .where('user_id', '=', 'pref-a')
        .execute(),
    ).rejects.toThrow(/permission denied/)
  })

  it('удалён пользователь — его настройки уходят каскадом', async () => {
    await addUser('pref-gone')
    await app.insertInto('user_preference').values({ user_id: 'pref-gone' }).execute()
    await owner.deleteFrom('user').where('id', '=', 'pref-gone').execute()
    const left = await owner
      .selectFrom('user_preference')
      .select('user_id')
      .where('user_id', '=', 'pref-gone')
      .execute()
    expect(left).toEqual([])
  })

  it('откат убирает таблицу, повторное применение её возвращает', async () => {
    // Откат до BEFORE снимает и все более поздние миграции: список — по папке миграций, чтобы
    // следующая миграция не ломала этот тест.
    const after = await migrationsAfter(owner, BEFORE)
    expect(after[0]).toBe(MIGRATION)
    const down = await createMigrator(owner).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual(
      [...after].reverse().map((name) => [name, 'Down', 'Success']),
    )
    const { rows } = await sql<{ exists: boolean }>`
      select to_regclass('public.user_preference') is not null as exists
    `.execute(owner)
    expect(rows[0]?.exists).toBe(false)
    const up = await migrateToLatest(owner)
    expect(up.map((r) => [r.migrationName, r.status])).toEqual(
      after.map((name) => [name, 'Success']),
    )
  })
})
