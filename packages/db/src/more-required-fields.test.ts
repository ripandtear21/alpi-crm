import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Требования этапа к меткам, участникам, полям контакта и организации (тикет crm-fields/12, миграция
// 0095_more_required_fields): прежние правила целы вперёд и назад, правило уходит вместе со своим полем,
// чужой проект его не видит и не пишет, сделки, контакты и организации миграция не читает.

const MIGRATION = '0095_more_required_fields'
const APP_USER = 'alpi_test_more_required_fields'

describe('требования этапа к записям сделки (0095_more_required_fields)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string
  let pipeline: { id: string; stage: string }
  let foreign: { id: string; stage: string }
  let fields: Record<'deal' | 'contact' | 'organization' | 'foreign', string>
  let oldShape: Awaited<ReturnType<typeof shape>>

  /** Столбцы, проверки, индексы и триггеры таблицы правил, функции базы. */
  const shape = async () =>
    (
      await sql<{ line: string }>`
        select concat_ws(' ', attname, format_type(atttypid, atttypmod), attnotnull, attacl::text) as line
        from pg_attribute
        where attrelid = 'system_field_required_stage'::regclass and attnum > 0 and not attisdropped
        union all
        select concat_ws(' ', conname, pg_get_constraintdef(oid)) from pg_constraint
        where conrelid = 'system_field_required_stage'::regclass
        union all
        select indexdef from pg_indexes where tablename = 'system_field_required_stage'
        union all
        select tgname::text from pg_trigger
        where not tgisinternal and tgrelid = 'system_field_required_stage'::regclass
        union all
        select concat_ws(' ', 'function', proname) from pg_proc
        where pronamespace = 'public'::regnamespace
        order by line
      `.execute(owner)
    ).rows

  const rules = () =>
    owner
      .selectFrom('system_field_required_stage')
      .select(['pipeline_id', 'field', 'stage_id'])
      .orderBy('field')
      .execute()

  async function migrateTo(name: string, db = owner) {
    expect((await createMigrator(db).migrateTo(name)).error).toBeUndefined()
  }

  async function createPipeline(projectId: string, code: string) {
    const { id } = await owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code, name: `Воронка ${code}`, position: 50 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: id, name: 'Рішення', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, stage: stage.id }
  }

  async function createField(projectId: string, entity: 'deal' | 'contact' | 'organization') {
    const group = await owner
      .insertInto('field_group')
      .values({ project_id: projectId, entity, name_uk: 'Анкета', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const field = await owner
      .insertInto('field_definition')
      .values({
        project_id: projectId,
        group_id: group.id,
        entity,
        code: `${entity}_note`,
        type: 'text',
        name_uk: 'Примітка',
        position: 1,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return field.id
  }

  const insert = (
    values: {
      field: string
      field_id?: string | null
      project_id?: string
      pipeline_id?: string
      stage_id?: string | null
    },
    context = project,
  ) =>
    withProject(app, context, (trx) =>
      trx
        .insertInto('system_field_required_stage')
        .values({
          project_id: project,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stage,
          ...values,
        })
        .execute(),
    )
  const own = (id: string) => ({ field: `custom:${id}`, field_id: id })

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
    oldShape = await shape()
    project = (await createProject(owner, { code: 'morefields-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'morefields-b', name: 'Проєкт B' })).id
    pipeline = await createPipeline(project, 'a')
    foreign = await createPipeline(other, 'b')
    fields = {
      deal: await createField(project, 'deal'),
      contact: await createField(project, 'contact'),
      organization: await createField(project, 'organization'),
      foreign: await createField(other, 'contact'),
    }
    // Правила, записанные до миграции.
    await sql`
      insert into system_field_required_stage (project_id, pipeline_id, field, stage_id) values
        (${project}, ${pipeline.id}, 'amount', ${pipeline.stage}),
        (${project}, ${pipeline.id}, 'contactPhone', null)
    `.execute(owner)
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
  }, 120_000)

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  it('вперёд: прежние правила те же; сделки, контакты и организации миграция не блокирует и не переписывает', async () => {
    const kept = await rules()
    expect(kept).toHaveLength(2)
    // Чужая транзакция держит строки сделок, контактов и организаций: миграция её не ждёт.
    const files = () =>
      sql<{ files: string }>`
        select concat_ws(' ', pg_relation_filenode('deal'), pg_relation_filenode('contact'),
          pg_relation_filenode('organization')) as files
      `.execute(owner)
    const old = await files()
    // Ждать блокировку миграция будет не дольше 5 с: понадобится таблица — отказ, а не зависание.
    const url = new URL(testDb.connectionString)
    url.searchParams.set('options', '-c lock_timeout=5s')
    const impatient = createDb(url.href)
    try {
      await owner.transaction().execute(async (busy) => {
        await sql`lock table deal, contact, organization in access exclusive mode`.execute(busy)
        await migrateTo(MIGRATION, impatient)
      })
    } finally {
      await impatient.destroy()
    }
    expect((await files()).rows).toEqual(old.rows)
    expect(await rules()).toEqual(kept)
  })

  it('новые коды и свои поля контакта и организации; незнакомый код, чужое имя и поле сделки — отказ', async () => {
    for (const field of ['labels', 'participants', 'contactOwnerId', 'organizationWebsite']) {
      await insert({ field })
    }
    await insert(own(fields.contact))
    await insert(own(fields.organization))
    const check = /system_field_required_stage_field_values/
    await expect(insert({ field: 'title' })).rejects.toThrow(check)
    // Имя правила — всегда по id его поля: второе правило на то же поле не пройдёт ключ.
    await expect(insert({ field: 'ownerId', field_id: fields.contact })).rejects.toThrow(check)
    await expect(insert({ field: `custom:${fields.contact}` })).rejects.toThrow(check)
    await expect(insert(own(fields.contact))).rejects.toThrow(/duplicate key/)
    await expect(insert(own(fields.deal))).rejects.toThrow(/контакта или организации/)
  })

  it('изоляция: поле чужого проекта не поставить, чужих правил не видно', async () => {
    await expect(insert(own(fields.foreign))).rejects.toThrow(/foreign key/)
    const theirs = {
      ...own(fields.contact),
      project_id: other,
      pipeline_id: foreign.id,
      stage_id: foreign.stage,
    }
    await expect(insert(theirs, other)).rejects.toThrow(/foreign key/)
    const seen = await withProject(app, other, (trx) =>
      trx.selectFrom('system_field_required_stage').select('field').execute(),
    )
    expect(seen).toEqual([])
    // Правило — только при выигрыше: триггеру этапа проверять нечего, и чужую строку, с полем и без,
    // не пускает именно политика таблицы.
    const won = { stage_id: null }
    for (const row of [{ field: 'contactBirthday' }, own(fields.contact), own(fields.foreign)]) {
      await expect(insert({ ...row, ...won }, other)).rejects.toThrow(/row-level security/)
    }
    const removed = await withProject(app, other, (trx) =>
      trx.deleteFrom('system_field_required_stage').executeTakeFirstOrThrow(),
    )
    expect(removed.numDeletedRows).toBe(0n)
  })

  it('поле удалили окончательно — ушло и правило на нём, остальные на месте', async () => {
    const left = (await rules()).filter((rule) => rule.field !== `custom:${fields.contact}`)
    await owner.deleteFrom('field_definition').where('id', '=', fields.contact).execute()
    expect(await rules()).toEqual(left)
  })

  it('назад: прежняя схема, прежние правила целы, новые убраны; повторно применяется', async () => {
    const current = await shape()
    await migrateTo(before)
    expect(await shape()).toEqual(oldShape)
    expect(await rules()).toEqual([
      { pipeline_id: pipeline.id, field: 'amount', stage_id: pipeline.stage },
      { pipeline_id: pipeline.id, field: 'contactPhone', stage_id: null },
    ])
    await migrateTo(MIGRATION)
    expect(await shape()).toEqual(current)
    await insert(own(fields.organization))
  })
})
