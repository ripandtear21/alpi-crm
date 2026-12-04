import { type Insertable, type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import type { FilterFavoriteTable, FilterPinTable, SavedFilterTable } from './schema.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Модель сохранённых фильтров (тикет crm-filters/01, миграция 0039_saved_filter_model; автор
// стартового фильтра — 0044_starter_filters, тикет 29): автор фильтра — не больше одного из
// пользователя и ключа API, без автора — только стартовый; фильтры задач; «Обране»;
// закреплённые; срок неактивности этапа. Проверки базы — служебной ролью (ограничения действуют
// на неё так же); изоляция проектов под ролью приложения — в project-isolation.test.ts.

const BEFORE = '0038_notifications'
const MIGRATION = '0039_saved_filter_model'

/**
 * Ключи встроенных фильтров, которые пускает saved_filter_builtin_key_values. Тот же список —
 * BUILTIN_FILTER_KEYS в packages/shared/src/saved-filters: @alpi/db от @alpi/shared не зависит,
 * поэтому список повторён здесь и сверяется с проверкой таблицы.
 */
const BUILTIN_KEYS = ['open_without_tasks', 'lost', 'stale', 'older_than_3_months'] as const

const EMPTY_FILTER = JSON.stringify({ and: [] })

describe('модель сохранённых фильтров (0039_saved_filter_model)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let projectId: string
  /** Второй проект — для уникальности «в пределах проекта». */
  let otherProjectId: string
  let apiKeyId: string
  let teamId: string
  let stageId: string
  /** Фильтр, сохранённый до миграции (старого вида: только owner_id). */
  let oldFilterId: string

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const before = await createMigrator(db).migrateTo(BEFORE)
    expect(before.error).toBeUndefined()

    const projects = await db
      .insertInto('project')
      .values([
        { code: 'alpi', name: 'ALPI' },
        { code: 'franch', name: 'Франч' },
      ])
      .returning(['id', 'code'])
      .execute()
    projectId = projects.find((p) => p.code === 'alpi')?.id ?? ''
    otherProjectId = projects.find((p) => p.code === 'franch')?.id ?? ''
    await db
      .insertInto('user')
      .values([
        { id: 'author', name: 'Автор', email: 'author@example.test' },
        { id: 'mate', name: 'Колега', email: 'mate@example.test' },
      ])
      .execute()
    const adminRole = db
      .selectFrom('role')
      .select('id')
      .where('project_id', '=', projectId)
      .where('is_admin', '=', true)
    await db
      .insertInto('project_member')
      .values([
        { project_id: projectId, user_id: 'author', role_id: adminRole },
        { project_id: projectId, user_id: 'mate', role_id: adminRole },
      ])
      .execute()
    // Строка старого вида: в 0014 столбцов владельца-ключа ещё нет — вставка текстом SQL.
    const old = await sql<{ id: string }>`
      insert into saved_filter (project_id, entity, name, visibility, owner_id, filter)
      values (${projectId}, 'deals', 'Старий фільтр', 'personal', 'author', ${EMPTY_FILTER}::jsonb)
      returning id
    `.execute(db)
    oldFilterId = old.rows[0]?.id ?? ''

    const applied = await migrateToLatest(db)
    expect(applied.map((r) => [r.migrationName, r.status])).toEqual([
      [MIGRATION, 'Success'],
      ['0040_deal_touch', 'Success'],
      ['0041_task_deal_idx', 'Success'],
      ['0042_builtin_filters', 'Success'],
      ['0043_deal_stage_entry', 'Success'],
      ['0044_starter_filters', 'Success'],
    ])

    apiKeyId = (
      await db
        .insertInto('api_key')
        .values({
          project_id: projectId,
          name: 'Ключ n8n',
          secret_hash: 'a'.repeat(64),
          secret_prefix: 'filters0',
          created_by: 'author',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    teamId = await db.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectId, name: 'Північ', lead_user_id: 'mate' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('project_member')
        .set({ team_id: team.id })
        .where('project_id', '=', projectId)
        .where('user_id', '=', 'mate')
        .execute()
      return team.id
    })
    const pipeline = await db
      .insertInto('pipeline')
      .values({ project_id: projectId, code: 'sales', name: 'Продажі' })
      .returning('id')
      .executeTakeFirstOrThrow()
    stageId = (
      await db
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  const insertFilter = (values: Partial<Insertable<SavedFilterTable>>) =>
    db
      .insertInto('saved_filter')
      .values({
        project_id: projectId,
        entity: 'deals',
        name: 'Фільтр',
        visibility: 'personal',
        filter: EMPTY_FILTER,
        ...values,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

  const insertFavorite = (values: Partial<Insertable<FilterFavoriteTable>>) =>
    db
      .insertInto('filter_favorite')
      .values({ project_id: projectId, user_id: 'author', kind: 'filter', ...values })
      .returning('id')
      .executeTakeFirstOrThrow()

  const insertPin = (values: Partial<Insertable<FilterPinTable>> & { saved_filter_id: string }) =>
    db
      .insertInto('filter_pin')
      .values({ project_id: projectId, user_id: 'author', ...values })
      .returning('id')
      .executeTakeFirstOrThrow()

  it('фильтр старого вида после миграции — с прежним владельцем-пользователем, новые столбцы пусты', async () => {
    const row = await db
      .selectFrom('saved_filter')
      .selectAll()
      .where('id', '=', oldFilterId)
      .executeTakeFirstOrThrow()
    expect(row).toMatchObject({
      name: 'Старий фільтр',
      owner_id: 'author',
      api_key_id: null,
      builtin_key: null,
      source_pipedrive_id: null,
      updated_by: null,
      updated_by_api_key_id: null,
    })
    const stage = await db
      .selectFrom('stage')
      .select('rotting_days')
      .where('id', '=', stageId)
      .executeTakeFirstOrThrow()
    expect(stage.rotting_days).toBeNull()
  })

  it('автор — не больше одного из пользователя и ключа API; без автора — только стартовый (0044)', async () => {
    const cases: [Partial<Insertable<SavedFilterTable>>, RegExp][] = [
      // Без автора и без ключа стартового — даже с видимостью «проект».
      [{ visibility: 'project' }, /saved_filter_one_owner/],
      [{ owner_id: 'author', api_key_id: apiKeyId }, /saved_filter_one_owner/],
      [
        {
          owner_id: 'author',
          api_key_id: apiKeyId,
          builtin_key: 'lost',
          visibility: 'project',
          entity: 'organizations',
        },
        /saved_filter_one_owner/,
      ],
    ]
    for (const [values, error] of cases) {
      await expect(insertFilter(values), JSON.stringify(values)).rejects.toThrow(error)
    }
    await insertFilter({ owner_id: 'author' })
    await insertFilter({ api_key_id: apiKeyId })
    // Стартовый фильтр получает автора, когда его делают личным или командным (тикет 29).
    await insertFilter({ builtin_key: 'lost', entity: 'organizations', owner_id: 'author' })
    await insertFilter({ builtin_key: 'stale', entity: 'organizations', api_key_id: apiKeyId })
    await insertFilter({
      builtin_key: 'older_than_3_months',
      entity: 'organizations',
      owner_id: 'mate',
      visibility: 'team',
      team_id: teamId,
    })
  })

  it('фильтр без автора — только «проект»; фильтр ключа — «личный» или «проект», не команда', async () => {
    await expect(
      insertFilter({ builtin_key: 'stale', entity: 'contacts', visibility: 'personal' }),
    ).rejects.toThrow(/saved_filter_authorless_project/)
    await expect(
      insertFilter({
        builtin_key: 'stale',
        entity: 'contacts',
        visibility: 'team',
        team_id: teamId,
      }),
    ).rejects.toThrow(/saved_filter_authorless_project/)
    await expect(
      insertFilter({ api_key_id: apiKeyId, visibility: 'team', team_id: teamId }),
    ).rejects.toThrow(/saved_filter_api_key_visibility/)
    await insertFilter({ api_key_id: apiKeyId, visibility: 'project' })
    await insertFilter({ owner_id: 'mate', visibility: 'team', team_id: teamId })
  })

  it('ключи встроенных — ровно список BUILTIN_KEYS; ключ уникален в проекте и сущности', async () => {
    // Встроенные фильтры сделок оба проекта уже получили миграцией 0042_builtin_filters, поэтому
    // ключи проверяются на сущности contacts.
    const entity = 'contacts'
    for (const key of BUILTIN_KEYS) {
      await insertFilter({ builtin_key: key, visibility: 'project', name: key, entity })
    }
    await expect(
      insertFilter({ builtin_key: 'all_deleted' as 'lost', visibility: 'project', entity }),
    ).rejects.toThrow(/saved_filter_builtin_key_values/)
    await expect(
      insertFilter({ builtin_key: 'lost', visibility: 'project', entity }),
    ).rejects.toThrow(/saved_filter_builtin_once/)
    await expect(insertFilter({ builtin_key: 'lost', visibility: 'project' })).rejects.toThrow(
      /saved_filter_builtin_once/,
    )
    // Тот же ключ у другой сущности — можно.
    await insertFilter({ builtin_key: 'lost', visibility: 'project', entity: 'tasks' })
    // И в той же сущности другого проекта — можно: уникальность в пределах проекта.
    await insertFilter({
      project_id: otherProjectId,
      builtin_key: 'lost',
      visibility: 'project',
      entity,
    })
  })

  it('source_pipedrive_id уникален в проекте и сущности; у разных сущностей и проектов может совпадать', async () => {
    await insertFilter({ owner_id: 'author', source_pipedrive_id: 1041 })
    await expect(
      insertFilter({ owner_id: 'mate', source_pipedrive_id: 1041, visibility: 'project' }),
    ).rejects.toThrow(/saved_filter_pipedrive_once/)
    await insertFilter({ owner_id: 'author', source_pipedrive_id: 1041, entity: 'contacts' })
    // Общий фильтр Pipedrive без условия по воронке переносится в оба проекта (ответ владельца 9).
    await insertFilter({
      project_id: otherProjectId,
      owner_id: 'author',
      source_pipedrive_id: 1041,
      visibility: 'project',
    })
  })

  it('поиск по названию в проекте и сущности — индекс по lower(name)', async () => {
    const { rows } = await sql<{ indexdef: string }>`
      select indexdef from pg_indexes
      where schemaname = 'public' and indexname = 'saved_filter_name_idx'
    `.execute(db)
    expect(rows.map((r) => r.indexdef)).toEqual([
      'CREATE INDEX saved_filter_name_idx ON public.saved_filter USING btree (project_id, entity, lower(name))',
    ])
  })

  it('фильтр задач (entity = tasks) сохраняется; неизвестная сущность — отказ', async () => {
    const { id } = await insertFilter({ owner_id: 'author', entity: 'tasks', name: 'Мої задачі' })
    const row = await db
      .selectFrom('saved_filter')
      .select('entity')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    expect(row.entity).toBe('tasks')
    await expect(
      insertFilter({ owner_id: 'author', entity: 'products' as 'tasks' }),
    ).rejects.toThrow(/saved_filter_entity_check/)
  })

  it('кто менял последним — пользователь или ключ, не оба', async () => {
    await expect(
      insertFilter({ owner_id: 'author', updated_by: 'author', updated_by_api_key_id: apiKeyId }),
    ).rejects.toThrow(/saved_filter_one_editor/)
    await expect(insertFilter({ owner_id: 'author', updated_by: 'no-such-user' })).rejects.toThrow(
      /saved_filter_updated_by_fkey/,
    )
    await insertFilter({ owner_id: 'author', updated_by: 'mate' })
    await insertFilter({ owner_id: 'author', updated_by_api_key_id: apiKeyId })
  })

  it('срок неактивности этапа — 1…3650 или пусто', async () => {
    const setDays = (days: number | null) =>
      db.updateTable('stage').set({ rotting_days: days }).where('id', '=', stageId).execute()
    for (const days of [0, -5, 3651, 4000]) {
      await expect(setDays(days), String(days)).rejects.toThrow(/stage_rotting_days_range/)
    }
    for (const days of [1, 14, 3650, null]) await setDays(days)
  })

  it('«Обране»: по виду ровно одна цель; повтор цели у пользователя — отказ', async () => {
    const { id: filterId } = await insertFilter({ owner_id: 'author', name: 'Обраний' })
    const cases: [Partial<Insertable<FilterFavoriteTable>>, RegExp][] = [
      [{ kind: 'pipeline' as 'team', team_id: teamId }, /filter_favorite_kind_values/],
      [{ kind: 'filter' }, /filter_favorite_target/],
      [{ kind: 'filter', saved_filter_id: filterId, team_id: teamId }, /filter_favorite_target/],
      [{ kind: 'team', saved_filter_id: filterId }, /filter_favorite_target/],
      [{ kind: 'user', team_id: teamId }, /filter_favorite_target/],
      [{ kind: 'user', target_user_id: 'mate', team_id: teamId }, /filter_favorite_target/],
    ]
    for (const [values, error] of cases) {
      await expect(insertFavorite(values), JSON.stringify(values)).rejects.toThrow(error)
    }
    await insertFavorite({ kind: 'filter', saved_filter_id: filterId })
    await insertFavorite({ kind: 'user', target_user_id: 'mate' })
    await insertFavorite({ kind: 'team', team_id: teamId })
    for (const values of [
      { kind: 'filter', saved_filter_id: filterId },
      { kind: 'user', target_user_id: 'mate' },
      { kind: 'team', team_id: teamId },
    ] as const) {
      await expect(insertFavorite(values), values.kind).rejects.toThrow(
        /filter_favorite_target_once/,
      )
    }
    // Тот же фильтр в «Обране» другого пользователя — можно.
    await insertFavorite({ user_id: 'mate', kind: 'filter', saved_filter_id: filterId })
  })

  it('закреплённый: повтор фильтра у пользователя — отказ; у другого — можно', async () => {
    const { id: filterId } = await insertFilter({ api_key_id: apiKeyId, visibility: 'project' })
    await insertPin({ saved_filter_id: filterId })
    await expect(insertPin({ saved_filter_id: filterId })).rejects.toThrow(/filter_pin_once/)
    await insertPin({ saved_filter_id: filterId, user_id: 'mate' })
  })

  it('удаление фильтра уносит его «Обране» и закреплённые; удаление команды — её «Обране»', async () => {
    const { id: gone } = await insertFilter({ owner_id: 'author', name: 'Видалити' })
    const { id: kept } = await insertFilter({ owner_id: 'author', name: 'Залишити' })
    await insertFavorite({ kind: 'filter', saved_filter_id: gone })
    await insertFavorite({ kind: 'filter', saved_filter_id: kept })
    await insertPin({ saved_filter_id: gone })
    await insertPin({ saved_filter_id: kept })

    await db.deleteFrom('saved_filter').where('id', '=', gone).execute()
    const favorites = await db
      .selectFrom('filter_favorite')
      .select('saved_filter_id')
      .where('saved_filter_id', 'in', [gone, kept])
      .execute()
    expect(favorites).toEqual([{ saved_filter_id: kept }])
    const pins = await db
      .selectFrom('filter_pin')
      .select('saved_filter_id')
      .where('saved_filter_id', 'in', [gone, kept])
      .execute()
    expect(pins).toEqual([{ saved_filter_id: kept }])

    const team = await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('user')
        .values({ id: 'south', name: 'Південь', email: 'south@example.test' })
        .execute()
      await trx
        .insertInto('project_member')
        .values({
          project_id: projectId,
          user_id: 'south',
          role_id: trx
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', projectId)
            .where('is_admin', '=', true),
        })
        .execute()
      const created = await trx
        .insertInto('team')
        .values({ project_id: projectId, name: 'Південь', lead_user_id: 'south' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('project_member')
        .set({ team_id: created.id })
        .where('project_id', '=', projectId)
        .where('user_id', '=', 'south')
        .execute()
      return created.id
    })
    await insertFavorite({ user_id: 'mate', kind: 'team', team_id: team })
    await insertFavorite({ user_id: 'mate', kind: 'user', target_user_id: 'south' })
    await db.deleteFrom('team').where('id', '=', team).execute()
    const left = await db
      .selectFrom('filter_favorite')
      .select(['kind', 'team_id', 'target_user_id'])
      .where('user_id', '=', 'mate')
      .where((eb) => eb.or([eb('team_id', '=', team), eb('target_user_id', '=', 'south')]))
      .execute()
    expect(left).toEqual([{ kind: 'user', team_id: null, target_user_id: 'south' }])
  })

  it('откат: остаются только фильтры пользователей сделок, контактов и организаций; схема — как в 0038; затем применяется заново', async () => {
    await sql`create database rollback_saved_filters`.execute(db)
    const url = new URL(testDb.connectionString)
    url.pathname = '/rollback_saved_filters'
    const scratch = createDb(url.href)
    try {
      await migrateToLatest(scratch)
      const { id: project } = await scratch
        .insertInto('project')
        .values({ code: 'alpi', name: 'ALPI' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await scratch
        .insertInto('user')
        .values({ id: 'author', name: 'Автор', email: 'author@example.test' })
        .execute()
      await scratch
        .insertInto('project_member')
        .values({
          project_id: project,
          user_id: 'author',
          role_id: scratch
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', project)
            .where('is_admin', '=', true),
        })
        .execute()
      const { id: key } = await scratch
        .insertInto('api_key')
        .values({
          project_id: project,
          name: 'Ключ',
          secret_hash: 'b'.repeat(64),
          secret_prefix: 'rollback',
          created_by: 'author',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const add = (values: Partial<Insertable<SavedFilterTable>>) =>
        scratch
          .insertInto('saved_filter')
          .values({
            project_id: project,
            entity: 'deals',
            name: 'Фільтр',
            visibility: 'project',
            filter: EMPTY_FILTER,
            ...values,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      const { id: userFilter } = await add({
        owner_id: 'author',
        visibility: 'personal',
        updated_by_api_key_id: key,
        source_pipedrive_id: 7,
      })
      const { id: keyFilter } = await add({ api_key_id: key })
      // Встроенные фильтры сделок проект уже получил триггером 0042_builtin_filters.
      await add({ owner_id: 'author', entity: 'tasks' })
      await scratch
        .insertInto('filter_favorite')
        .values({
          project_id: project,
          user_id: 'author',
          kind: 'filter',
          saved_filter_id: keyFilter,
        })
        .execute()
      await scratch
        .insertInto('filter_pin')
        .values({ project_id: project, user_id: 'author', saved_filter_id: userFilter })
        .execute()

      const down = await createMigrator(scratch).migrateTo(BEFORE)
      expect(down.error).toBeUndefined()
      expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual([
        ['0044_starter_filters', 'Down', 'Success'],
        ['0043_deal_stage_entry', 'Down', 'Success'],
        ['0042_builtin_filters', 'Down', 'Success'],
        ['0041_task_deal_idx', 'Down', 'Success'],
        ['0040_deal_touch', 'Down', 'Success'],
        [MIGRATION, 'Down', 'Success'],
      ])
      const left = await sql<{ id: string; owner_id: string; entity: string }>`
        select id, owner_id, entity from saved_filter
      `.execute(scratch)
      expect(left.rows).toEqual([{ id: userFilter, owner_id: 'author', entity: 'deals' }])
      const columns = await sql<{ table: string; column: string; nullable: string }>`
        select table_name as table, column_name as column, is_nullable as nullable
        from information_schema.columns
        where table_schema = 'public'
          and (table_name = 'saved_filter' or (table_name = 'stage' and column_name = 'rotting_days'))
        order by ordinal_position
      `.execute(scratch)
      expect(columns.rows.map((r) => r.column)).toEqual([
        'id',
        'project_id',
        'entity',
        'name',
        'visibility',
        'team_id',
        'owner_id',
        'filter',
        'created_at',
        'updated_at',
      ])
      expect(columns.rows.find((r) => r.column === 'owner_id')?.nullable).toBe('NO')
      const tables = await sql<{ name: string | null }>`
        select to_regclass('public.filter_favorite')::text as name
        union all select to_regclass('public.filter_pin')::text
      `.execute(scratch)
      expect(tables.rows).toEqual([{ name: null }, { name: null }])
      await expect(
        sql`
          insert into saved_filter (project_id, entity, name, visibility, owner_id, filter)
          values (${project}, 'tasks', 'Задачі', 'personal', 'author', ${EMPTY_FILTER}::jsonb)
        `.execute(scratch),
      ).rejects.toThrow(/saved_filter_entity_check/)

      const again = await migrateToLatest(scratch)
      expect(again.map((r) => [r.migrationName, r.status])).toEqual([
        [MIGRATION, 'Success'],
        ['0040_deal_touch', 'Success'],
        ['0041_task_deal_idx', 'Success'],
        ['0042_builtin_filters', 'Success'],
        ['0043_deal_stage_entry', 'Success'],
        ['0044_starter_filters', 'Success'],
      ])
    } finally {
      await scratch.destroy()
    }
  })
})
