import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject } from './project.ts'
import { migrationsAfter, startTestDatabase, type TestDatabase } from './testing/index.ts'

// Встроенные фильтры сделок (тикет crm-filters/06, миграция 0042_builtin_filters): их получает
// каждый новый проект — и вставкой в project (createProject, путь `pnpm seed`), и функцией
// public.create_project (маршрут POST /projects); существующие проекты — разовой вставкой
// миграции, без дублей при повторном применении. Условия снимка сверяет с константами
// packages/shared тест apps/api/src/filters/builtin.test.ts: @alpi/db от @alpi/shared не зависит.

const BEFORE = '0041_task_deal_idx'
const MIGRATION = '0042_builtin_filters'

/** Ключ и украинское название — по spec.md «Встроенные фильтры» (BUILTIN_FILTERS в shared). */
const EXPECTED = [
  { builtin_key: 'lost', name: 'Усі програні' },
  { builtin_key: 'older_than_3_months', name: 'Старші трьох місяців' },
  { builtin_key: 'open_without_tasks', name: 'Усі відкриті без задач' },
  { builtin_key: 'stale', name: 'Застояні' },
]

describe('встроенные фильтры (0042_builtin_filters)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  /** Проект, созданный до миграции. */
  let existingId: string
  let counter = 0

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const before = await createMigrator(db).migrateTo(BEFORE)
    expect(before.error).toBeUndefined()
    existingId = (await newProject()).id
    await db
      .insertInto('user')
      .values({ id: 'system-owner', name: 'Власник', email: 'owner@example.test', role: 'admin' })
      .execute()
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  function newProject() {
    counter += 1
    return createProject(db, { code: `builtin-${counter}`, name: `Проєкт ${counter}` })
  }

  /** Встроенные фильтры проекта по ключу: вид строки, без id и условий. */
  async function builtins(projectId: string) {
    return db
      .selectFrom('saved_filter')
      .select([
        'builtin_key',
        'name',
        'entity',
        'visibility',
        'owner_id',
        'api_key_id',
        'team_id',
        'source_pipedrive_id',
      ])
      .where('project_id', '=', projectId)
      .where('builtin_key', 'is not', null)
      .orderBy('builtin_key')
      .execute()
  }

  const shaped = EXPECTED.map((row) => ({
    ...row,
    entity: 'deals',
    visibility: 'project',
    owner_id: null,
    api_key_id: null,
    team_id: null,
    source_pipedrive_id: null,
  }))

  async function ids(projectId: string) {
    const rows = await db
      .selectFrom('saved_filter')
      .select(['id', 'builtin_key'])
      .where('project_id', '=', projectId)
      .where('builtin_key', 'is not', null)
      .orderBy('builtin_key')
      .execute()
    return rows
  }

  it('миграция добавляет четыре встроенных фильтра сделок в существующий проект', async () => {
    expect(await builtins(existingId)).toEqual([])
    const applied = await migrateToLatest(db)
    expect(applied.map((r) => [r.migrationName, r.status])).toContainEqual([MIGRATION, 'Success'])
    expect(await builtins(existingId)).toEqual(shaped)
  })

  it('проект из createProject (путь pnpm seed) получает ровно четыре, видимость «проект»', async () => {
    const project = await newProject()
    expect(await builtins(project.id)).toEqual(shaped)
  })

  it('проект из public.create_project (маршрут POST /projects) — тоже', async () => {
    const { rows } = await sql<{ id: string }>`
      select id from public.create_project('builtin-route', 'Маршрут', 'system-owner')
    `.execute(db)
    expect(await builtins(rows[0]?.id ?? '')).toEqual(shaped)
  })

  it('условия — дерево языка фильтров в jsonb, у каждого фильтра своё', async () => {
    const rows = await db
      .selectFrom('saved_filter')
      .select(['builtin_key', 'filter'])
      .where('project_id', '=', existingId)
      .where('builtin_key', 'is not', null)
      .execute()
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(row.filter, row.builtin_key ?? '').toMatchObject({ and: expect.any(Array) })
    }
    expect(new Set(rows.map((row) => JSON.stringify(row.filter))).size).toBe(4)
  })

  it('повторное применение не дублирует и добавляет только недостающие', async () => {
    const before = await ids(existingId)
    const down = await createMigrator(db).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    // Вместе с 0042 откатываются и все следующие за ней (0043_deal_stage_entry и дальше).
    const fromMigration = await migrationsAfter(db, BEFORE)
    expect(fromMigration[0]).toBe(MIGRATION)
    expect(down.results?.map((r) => [r.migrationName, r.direction])).toEqual(
      [...fromMigration].reverse().map((name) => [name, 'Down']),
    )

    // Без триггера новый проект встроенных не получает; у существующего пропал один встроенный.
    const between = await newProject()
    expect(await builtins(between.id)).toEqual([])
    await db
      .deleteFrom('saved_filter')
      .where('project_id', '=', existingId)
      .where('builtin_key', '=', 'lost')
      .execute()

    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toEqual(
      fromMigration.map((name) => [name, 'Success']),
    )
    expect(await builtins(between.id)).toEqual(shaped)
    expect(await builtins(existingId)).toEqual(shaped)
    // Три уцелевших — те же строки, добавлен только недостающий.
    const after = await ids(existingId)
    const kept = before.filter((row) => row.builtin_key !== 'lost')
    expect(after.filter((row) => row.builtin_key !== 'lost')).toEqual(kept)

    // Триггер снова на месте.
    expect(await builtins((await newProject()).id)).toEqual(shaped)
  })

  // Стартовые фильтры (тикет crm-filters/29, миграция 0044_starter_filters): обычные общие
  // фильтры проекта — удалённый не возвращается, у стартового может появиться автор.

  it('удалённый стартовый фильтр не возвращается: ни повтор миграций, ни создание другого проекта', async () => {
    const project = await newProject()
    await db
      .deleteFrom('saved_filter')
      .where('project_id', '=', project.id)
      .where('builtin_key', '=', 'stale')
      .execute()
    const left = shaped.filter((row) => row.builtin_key !== 'stale')

    expect(await migrateToLatest(db)).toEqual([])
    expect(await builtins((await newProject()).id)).toEqual(shaped)
    // Откат 0044 и всех после неё, затем снова до последней.
    const after0043 = await migrationsAfter(db, '0043_deal_stage_entry')
    expect(after0043[0]).toBe('0044_starter_filters')
    const down = await createMigrator(db).migrateTo('0043_deal_stage_entry')
    expect(down.results?.map((r) => [r.migrationName, r.direction])).toEqual(
      [...after0043].reverse().map((name) => [name, 'Down']),
    )
    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toEqual(
      after0043.map((name) => [name, 'Success']),
    )
    expect(await builtins(project.id)).toEqual(left)
  })

  it('стартовый получает автора и любую видимость; без автора — только «проект»', async () => {
    const project = await newProject()
    const lost = () =>
      db
        .updateTable('saved_filter')
        .where('project_id', '=', project.id)
        .where('builtin_key', '=', 'lost')
    await expect(lost().set({ visibility: 'personal' }).execute()).rejects.toThrow(
      /saved_filter_authorless_project/,
    )
    await lost().set({ visibility: 'personal', owner_id: 'system-owner' }).execute()
    const rows = await builtins(project.id)
    expect(rows.find((row) => row.builtin_key === 'lost')).toMatchObject({
      visibility: 'personal',
      owner_id: 'system-owner',
    })
  })

  it('откат 0044: стартовый с автором становится обычным фильтром автора, без автора — остаётся', async () => {
    const project = await newProject()
    await db
      .updateTable('saved_filter')
      .set({ visibility: 'personal', owner_id: 'system-owner' })
      .where('project_id', '=', project.id)
      .where('builtin_key', '=', 'lost')
      .execute()
    const down = await createMigrator(db).migrateTo('0043_deal_stage_entry')
    expect(down.error).toBeUndefined()
    const rows = await db
      .selectFrom('saved_filter')
      .select(['name', 'builtin_key', 'owner_id', 'visibility'])
      .where('project_id', '=', project.id)
      .orderBy('builtin_key')
      .execute()
    expect(rows).toEqual([
      {
        name: 'Старші трьох місяців',
        builtin_key: 'older_than_3_months',
        owner_id: null,
        visibility: 'project',
      },
      {
        name: 'Усі відкриті без задач',
        builtin_key: 'open_without_tasks',
        owner_id: null,
        visibility: 'project',
      },
      { name: 'Застояні', builtin_key: 'stale', owner_id: null, visibility: 'project' },
      { name: 'Усі програні', builtin_key: null, owner_id: 'system-owner', visibility: 'personal' },
    ])
    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toEqual(
      (await migrationsAfter(db, '0043_deal_stage_entry')).map((name) => [name, 'Success']),
    )
  })
})
