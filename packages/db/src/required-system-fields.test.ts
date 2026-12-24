import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Обязательные системные поля сделки (тикет crm-fields/11, миграция 0089_required_system_fields):
// правила держит база, чужой проект их не видит и не пишет, прежние правила своих полей и сделки целы,
// таблица сделок не переписывается, откат возвращает прежнюю схему.

const MIGRATION = '0089_required_system_fields'
const APP_USER = 'alpi_test_required_system_fields'

describe('обязательные системные поля (0089_required_system_fields)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string
  let pipeline: { id: string; stages: [string, string] }
  let foreign: { id: string; stages: [string, string] }
  let deal: string

  /** Столбцы, проверки, триггеры и права затронутых таблиц. */
  const shape = async () =>
    (
      await sql<{ line: string }>`
        select concat_ws(' ', attrelid::regclass, attname, format_type(atttypid, atttypmod), attacl::text) as line
        from pg_attribute
        where attrelid in ('deal'::regclass, 'change_log'::regclass, 'stage'::regclass)
          and attnum > 0 and not attisdropped
        union all
        select concat_ws(' ', conrelid::regclass, conname, pg_get_constraintdef(oid)) from pg_constraint
        where conrelid in ('deal'::regclass, 'change_log'::regclass, 'stage'::regclass)
        union all
        select concat_ws(' ', tgrelid::regclass, tgname) from pg_trigger
        where not tgisinternal and tgrelid in ('deal'::regclass, 'stage'::regclass)
        union all
        select concat_ws(' ', 'function', proname) from pg_proc
        where pronamespace = 'public'::regnamespace
        order by line
      `.execute(owner)
    ).rows

  /** Файл таблицы сделок: сменился — таблицу переписали. */
  const dealFile = async () =>
    (await sql<{ file: string }>`select pg_relation_filenode('deal')::text as file`.execute(owner))
      .rows[0]?.file

  const oldRules = () =>
    owner.selectFrom('field_required_stage').selectAll().orderBy('field_id').execute()

  const oldDeal = () =>
    owner
      .selectFrom('deal')
      .select(['id', 'title', 'amount', 'stage_id', 'updated_at'])
      .where('id', '=', deal)
      .executeTakeFirstOrThrow()

  async function migrateTo(name: string) {
    expect((await createMigrator(owner).migrateTo(name)).error).toBeUndefined()
  }

  async function createPipeline(projectId: string, code: string) {
    const { id } = await owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code, name: `Воронка ${code}`, position: 50 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const [first, second] = await owner
      .insertInto('stage')
      .values(
        ['Новий', 'Рішення'].map((name, index) => ({
          project_id: projectId,
          pipeline_id: id,
          name,
          position: index + 1,
        })),
      )
      .returning('id')
      .execute()
    return { id, stages: [first?.id ?? '', second?.id ?? ''] as [string, string] }
  }

  const insert = (
    values: { field?: string; stage_id?: string | null; pipeline_id?: string } = {},
    context = project,
  ) =>
    withProject(app, context, (trx) =>
      trx
        .insertInto('system_field_required_stage')
        .values({
          project_id: project,
          pipeline_id: pipeline.id,
          field: 'amount',
          stage_id: pipeline.stages[1],
          ...values,
        })
        .execute(),
    )

  let previous: Awaited<ReturnType<typeof shape>>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
    previous = await shape()
    project = (await createProject(owner, { code: 'sysfields-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'sysfields-b', name: 'Проєкт B' })).id
    pipeline = await createPipeline(project, 'a')
    foreign = await createPipeline(other, 'b')
    // Сделка и правило своего поля, записанные до миграции.
    const group = await owner
      .insertInto('field_group')
      .values({ project_id: project, entity: 'deal', name_uk: 'Анкета', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const field = await owner
      .insertInto('field_definition')
      .values({
        project_id: project,
        group_id: group.id,
        entity: 'deal',
        code: 'budget',
        type: 'text',
        name_uk: 'Бюджет',
        position: 1,
        required: 'stages',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('field_required_stage')
      .values({
        project_id: project,
        field_id: field.id,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stages[1],
      })
      .execute()
    deal = (
      await owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: 'Угода до міграції',
          amount: 15,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stages[0],
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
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

  it('вперёд: сделка, её файл и правила своих полей те же; отметка суммы — нет; правил системных полей нет', async () => {
    const [rules, record, file] = [await oldRules(), await oldDeal(), await dealFile()]
    expect(rules).toHaveLength(1)
    await migrateTo(MIGRATION)
    expect(await dealFile()).toBe(file)
    expect(await oldRules()).toEqual(rules)
    expect(await oldDeal()).toEqual(record)
    expect(
      await owner
        .selectFrom('deal')
        .select('amount_entered')
        .where('id', '=', deal)
        .executeTakeFirst(),
    ).toEqual({ amount_entered: false })
    expect(await owner.selectFrom('system_field_required_stage').selectAll().execute()).toEqual([])
  })

  it('правило: известное поле, одно на воронку, действующий этап своей воронки; этап с правилом не удалить', async () => {
    await insert()
    await insert({ field: 'products', stage_id: null })
    await expect(insert()).rejects.toThrow(/duplicate key/)
    await expect(insert({ field: 'title' })).rejects.toThrow(
      /system_field_required_stage_field_values/,
    )
    // Действующий этап, но другой воронки проекта — отказ внешнего ключа.
    const next = await createPipeline(project, 'c')
    await expect(insert({ field: 'ownerId', stage_id: next.stages[0] })).rejects.toThrow(
      /foreign key/,
    )
    // Этап чужого проекта роль приложения не видит: отвечает триггер. Владельцу базы виден и он —
    // тогда отказывает ключ, в котором есть проект.
    await expect(insert({ field: 'ownerId', stage_id: foreign.stages[0] })).rejects.toMatchObject({
      code: 'FD004',
    })
    await expect(
      owner
        .insertInto('system_field_required_stage')
        .values({
          project_id: project,
          pipeline_id: pipeline.id,
          field: 'ownerId',
          stage_id: foreign.stages[0],
        })
        .execute(),
    ).rejects.toThrow(/foreign key/)
    const trash = (stage: string) =>
      owner.updateTable('stage').set({ deleted_at: new Date() }).where('id', '=', stage).execute()
    // На втором этапе — правило и своего поля: снимаем его, чтобы проверить новое.
    await owner.updateTable('field_required_stage').set({ stage_id: null }).execute()
    await expect(trash(pipeline.stages[1])).rejects.toMatchObject({ code: 'FD004' })
    await owner.updateTable('field_required_stage').set({ stage_id: pipeline.stages[1] }).execute()
    const gone = await owner
      .insertInto('stage')
      .values({
        project_id: project,
        pipeline_id: pipeline.id,
        name: 'Видалений',
        position: 3,
        deleted_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await expect(insert({ field: 'contactPhone', stage_id: gone.id })).rejects.toMatchObject({
      code: 'FD004',
    })
  })

  it('изоляция: чужой проект правил не видит, не пишет и не удаляет', async () => {
    const seen = (context: string) =>
      withProject(app, context, (trx) =>
        trx
          .selectFrom('system_field_required_stage')
          .select(['field', 'stage_id'])
          .orderBy('field')
          .execute(),
      )
    expect(await seen(project)).toEqual([
      { field: 'amount', stage_id: pipeline.stages[1] },
      { field: 'products', stage_id: null },
    ])
    expect(await seen(other)).toEqual([])
    // Этап действующий и виден проекту `other`: триггер его пропускает, чужую строку не пускает
    // именно политика таблицы (with check). Без этапа — тоже она.
    for (const stage_id of [foreign.stages[0], null]) {
      await expect(insert({ field: 'ownerId', stage_id }, other)).rejects.toThrow(
        /row-level security/,
      )
    }
    // И свою строку в чужой проект не переписать.
    await expect(
      withProject(app, project, (trx) =>
        trx
          .updateTable('system_field_required_stage')
          .set({ project_id: other })
          .where('field', '=', 'products')
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/)
    const changed = await withProject(app, other, (trx) =>
      trx.updateTable('system_field_required_stage').set({ stage_id: null }).executeTakeFirst(),
    )
    expect(changed.numUpdatedRows).toBe(0n)
    const removed = await withProject(app, other, (trx) =>
      trx.deleteFrom('system_field_required_stage').executeTakeFirstOrThrow(),
    )
    expect(removed.numDeletedRows).toBe(0n)
    expect(await seen(project)).toHaveLength(2)
  })

  it('отметка в истории — только у суммы сделки', async () => {
    const log = (field: string) =>
      withProject(app, project, (trx) =>
        trx
          .insertInto('change_log')
          .values({
            project_id: project,
            entity_type: 'deal',
            entity_id: deal,
            field,
            before: JSON.stringify(15),
            after: JSON.stringify(20),
            amount_entered: false,
          })
          .execute(),
      )
    await log('amount')
    await expect(log('title')).rejects.toThrow(/change_log_amount_entered_check/)
  })

  it('откат: схема прежняя, сделка, история и правила своих полей целы; повторно применяется', async () => {
    const [rules, record, current] = [await oldRules(), await oldDeal(), await shape()]
    const history = () => owner.selectFrom('change_log').select('id').execute()
    const logged = await history()
    await migrateTo(before)
    expect(await shape()).toEqual(previous)
    expect(await oldRules()).toEqual(rules)
    expect(await oldDeal()).toEqual(record)
    expect(await history()).toEqual(logged)
    await migrateTo(MIGRATION)
    expect(await shape()).toEqual(current)
    await insert()
  })
})
