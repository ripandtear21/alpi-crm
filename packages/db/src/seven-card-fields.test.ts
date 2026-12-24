import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// До 7 полей на карточке канбана (тикет crm-fields/10, миграция 0074_seven_card_fields): выбор,
// сделанный до миграции, остаётся; база принимает места 1…7; откат с занятым местом выше третьего
// отказывает и ничего не меняет. Имена — выдуманные.

const BEFORE = '0073_lost_without_reason'
const MIGRATION = '0074_seven_card_fields'

describe('семь полей на карточке канбана (0074_seven_card_fields)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let project: string
  let pipeline: string
  let fields: string[]

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    expect((await createMigrator(db).migrateTo(BEFORE)).error).toBeUndefined()
    project = (await createProject(db, { code: 'main', name: 'Проєкт' })).id
    pipeline = (
      await db
        .insertInto('pipeline')
        .values({ project_id: project, code: 'main', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const group = await db
      .insertInto('field_group')
      .values({ project_id: project, entity: 'deal', name_uk: 'Подорож' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const created = await db
      .insertInto('field_definition')
      .values(
        Array.from({ length: 8 }, (_, i) => ({
          project_id: project,
          entity: 'deal' as const,
          group_id: group.id,
          code: `card_${i + 1}`,
          name_uk: `Поле ${i + 1}`,
          type: 'text',
        })),
      )
      .returning(['id', 'code'])
      .execute()
    fields = created.sort((a, b) => a.code.localeCompare(b.code)).map((row) => row.id)
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  /** Ставит поле `position` на место `position` карточки. */
  const place = (position: number) =>
    db
      .insertInto('pipeline_card_field')
      .values({
        project_id: project,
        pipeline_id: pipeline,
        field_id: fields[position - 1] ?? '',
        position,
      })
      .execute()
  const places = async () =>
    (
      await db.selectFrom('pipeline_card_field').select('position').orderBy('position').execute()
    ).map((row) => row.position)
  const REFUSED = { code: '23514', constraint: 'pipeline_card_field_position_check' }

  it('до миграции — места 1…3, после — 1…7; прежний выбор остаётся', async () => {
    for (const position of [1, 2, 3]) await place(position)
    await expect(place(4)).rejects.toMatchObject(REFUSED)
    expect((await createMigrator(db).migrateTo(MIGRATION)).error).toBeUndefined()
    expect(await places()).toEqual([1, 2, 3])
    for (const position of [4, 5, 6, 7]) await place(position)
    await expect(place(8)).rejects.toMatchObject(REFUSED)
    expect(await places()).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('откат: занято место выше третьего — отказ, выбор прежний; освободили — места снова 1…3', async () => {
    await db.deleteFrom('pipeline_card_field').where('position', '>', 4).execute()
    const refused = await createMigrator(db).migrateTo(BEFORE)
    expect(String(refused.error)).toContain('на карточке канбана больше трёх полей')
    expect(String(refused.error)).toContain('таких воронок — 1)')
    expect(await places()).toEqual([1, 2, 3, 4])
    await place(5)

    await db.deleteFrom('pipeline_card_field').where('position', '>', 3).execute()
    expect((await createMigrator(db).migrateTo(BEFORE)).error).toBeUndefined()
    expect(await places()).toEqual([1, 2, 3])
    await expect(place(4)).rejects.toMatchObject(REFUSED)
    expect((await createMigrator(db).migrateTo(MIGRATION)).error).toBeUndefined()
    await place(4)
  })
})
