import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Настройка источника заявок (тикет crm-intake/16, миграция 0081_intake_source_settings): прежний
// источник работает как раньше; этап — только из воронки источника; соответствия видны и меняются
// только в своём проекте; откат. Названия — выдуманные.

const MIGRATION = '0081_intake_source_settings'
const APP_USER = 'alpi_test_intake_source_settings'

describe('настройка источника заявок (0081_intake_source_settings)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  const projects: {
    id: string
    source: string
    field: string
    pipelines: string[]
    stages: string[]
  }[] = []

  const inside = <T>(i: number, run: (trx: Kysely<Database>) => Promise<T>) =>
    withProject(app, projects[i]?.id ?? '', run)

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    // Последняя миграция перед 0081 в этой ветке: номера соседних тикетов сливаются отдельно.
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
    await owner
      .insertInto('user')
      .values({ id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' })
      .execute()
    for (const [i, code] of ['settings-a', 'settings-b'].entries()) {
      const { id } = await createProject(owner, { code, name: `Проєкт ${code}` })
      const pipelines: string[] = []
      const stages: string[] = []
      for (const n of [1, 2]) {
        const pipeline = await owner
          .insertInto('pipeline')
          .values({ project_id: id, code: `p${n}`, name: `Воронка ${n}`, position: n })
          .returning('id')
          .executeTakeFirstOrThrow()
        const stage = await owner
          .insertInto('stage')
          .values({ project_id: id, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
          .returning('id')
          .executeTakeFirstOrThrow()
        pipelines.push(pipeline.id)
        stages.push(stage.id)
      }
      const group = await owner
        .insertInto('field_group')
        .values({ project_id: id, entity: 'deal', name_uk: 'Група' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const field = await owner
        .insertInto('field_definition')
        .values({
          project_id: id,
          entity: 'deal',
          group_id: group.id,
          code: 'city',
          name_uk: 'Місто',
          type: 'text',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const source = await owner
        .insertInto('intake_source')
        .values({
          project_id: id,
          name: 'Лендінг до міграції',
          pipeline_id: pipelines[0] ?? '',
          key_hash: String(i).repeat(64),
          key_prefix: 'alpi_src_abc',
          created_by: 'author',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      projects.push({ id, source: source.id, field: field.id, pipelines, stages })
    }
    await sql`
      insert into inbound_request (project_id, channel, intake_source_id, status_code, outcome, body)
      values (${projects[0]?.id}, 'intake.registration', ${projects[0]?.source}, 201, 'accepted', '{}')
    `.execute(owner)
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const row = async (i: number) =>
    (await sql`select * from intake_source where id = ${projects[i]?.source}`.execute(owner))
      .rows[0] as Record<string, unknown>

  const map = (i: number, source: number, field: number) =>
    inside(i, (trx) =>
      trx
        .insertInto('intake_source_field')
        .values({
          project_id: projects[i]?.id ?? '',
          intake_source_id: projects[source]?.source ?? '',
          position: 0,
          key: 'city',
          field_id: projects[field]?.field ?? '',
          field_type: 'text',
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )

  it('вперёд: прежний источник тот же — первый этап, соответствий нет; прежняя строка журнала цела', async () => {
    const was = await row(0)
    expect((await createMigrator(owner).migrateTo(MIGRATION)).error).toBeUndefined()
    expect(await row(0)).toEqual({ ...was, stage_id: null })
    const { rows } = await sql`select body, field_issues from inbound_request`.execute(owner)
    expect(rows).toEqual([{ body: '{}', field_issues: [] }])
  })

  it('роль приложения меняет название, воронку и этап своего источника; этап другой воронки база не ставит', async () => {
    const [a, b] = projects
    const set = (i: number, values: Record<string, unknown>) =>
      inside(i, (trx) =>
        trx
          .updateTable('intake_source')
          .set(values)
          .where('id', '=', a?.source ?? '')
          .executeTakeFirst(),
      )
    await set(0, { name: 'Нова назва', pipeline_id: a?.pipelines[1], stage_id: a?.stages[1] })
    expect(await row(0)).toMatchObject({ name: 'Нова назва', stage_id: a?.stages[1] })
    for (const stage of [a?.stages[0], b?.stages[1]]) {
      await expect(set(0, { stage_id: stage })).rejects.toMatchObject({
        constraint: 'intake_source_stage_fkey',
      })
    }
    // Из чужого проекта источник не виден и не меняется.
    expect((await set(1, { name: 'Чужа' })).numUpdatedRows).toBe(0n)
  })

  it('изоляция: соответствие видно и удаляется только в своём проекте, чужой источник и чужое поле — отказ', async () => {
    const { id } = await map(0, 0, 0)
    const seen = (i: number) =>
      inside(i, (trx) => trx.selectFrom('intake_source_field').select('id').execute())
    expect(await seen(0)).toEqual([{ id }])
    expect(await seen(1)).toEqual([])
    const removed = await inside(1, (trx) =>
      trx.deleteFrom('intake_source_field').where('id', '=', id).executeTakeFirst(),
    )
    expect(removed.numDeletedRows).toBe(0n)
    await expect(map(1, 0, 1)).rejects.toThrow(/intake_source_field_.*fkey/)
    await expect(map(1, 1, 0)).rejects.toThrow(/intake_source_field_.*fkey/)
    // Чужая метка проекта — отказ политики строк.
    await expect(
      inside(1, (trx) =>
        sql`
          insert into intake_source_field (project_id, intake_source_id, position, key, field_type)
          values (${projects[0]?.id}, ${projects[0]?.source}, 0, 'x', 'text')
        `.execute(trx),
      ),
    ).rejects.toThrow(/row-level security/)
  })

  it('поле удалили — соответствие остаётся без поля', async () => {
    await inside(0, (trx) =>
      trx
        .deleteFrom('field_definition')
        .where('id', '=', projects[0]?.field ?? '')
        .execute(),
    )
    expect(
      await owner
        .selectFrom('intake_source_field')
        .select(['project_id', 'key', 'field_id', 'field_type'])
        .execute(),
    ).toEqual([{ project_id: projects[0]?.id, key: 'city', field_id: null, field_type: 'text' }])
  })

  it('назад: этапа и соответствий нет, источник остаётся, менять его роль приложения не может; повторный накат проходит', async () => {
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    const left = await row(0)
    expect(left).toMatchObject({ name: 'Нова назва', pipeline_id: projects[0]?.pipelines[1] })
    expect(left).not.toHaveProperty('stage_id')
    await expect(
      inside(0, (trx) => trx.updateTable('intake_source').set({ name: 'Ще' }).execute()),
    ).rejects.toThrow(/permission denied/)
    expect((await createMigrator(owner).migrateTo(MIGRATION)).error).toBeUndefined()
    expect(await row(0)).toMatchObject({ stage_id: null })
    expect(await owner.selectFrom('intake_source_field').select('id').execute()).toEqual([])
  })
})
