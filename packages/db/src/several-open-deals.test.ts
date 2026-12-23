import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Несколько открытых сделок контакта в воронке (тикет crm-deals/17, миграция
// 0067_several_open_deals): уникальный индекс снят, обычный служит тому же поиску, причина дубля
// open_deals убрана, откат с уже созданными парами отказывает и ничего не меняет. Имена — выдуманные.

const BEFORE = '0066_merged_tasks'
const MIGRATION = '0067_several_open_deals'

describe('несколько открытых сделок (0067_several_open_deals)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let project: string
  let pipeline: string
  let stage: string
  let person: string
  let first: string
  let counter = 0

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const before = await createMigrator(db).migrateTo(BEFORE)
    expect(before.error).toBeUndefined()
    await db
      .insertInto('user')
      .values({ id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' })
      .execute()
    project = (await createProject(db, { code: 'main', name: 'Проєкт' })).id
    pipeline = await inserted(
      db
        .insertInto('pipeline')
        .values({ project_id: project, code: 'main', name: 'Продажі', position: 1 }),
    )
    stage = await inserted(
      db
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline, name: 'Новий', position: 1 }),
    )
    person = await contactOf()
    first = await dealOf(person)
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  async function inserted(query: {
    returning(column: 'id'): { executeTakeFirstOrThrow(): Promise<{ id: string }> }
  }): Promise<string> {
    return (await query.returning('id').executeTakeFirstOrThrow()).id
  }

  const contactOf = () =>
    inserted(
      db.insertInto('contact').values({ project_id: project, first_name: `Клієнт ${++counter}` }),
    )

  const dealOf = (contact: string) =>
    inserted(
      db.insertInto('deal').values({
        project_id: project,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline,
        stage_id: stage,
        primary_contact_id: contact,
      }),
    )

  /** Пара дублей или отметка «не дубль» в порядке id. */
  const pairOf = (a: string, b: string) => {
    const [a_id, b_id] = [a, b].sort() as [string, string]
    return { project_id: project, a_id, b_id }
  }

  const openDeals = async (contact: string) =>
    (
      await db
        .selectFrom('deal')
        .select('id')
        .where('primary_contact_id', '=', contact)
        .where('status', '=', 'open')
        .orderBy('id')
        .execute()
    ).map((row) => row.id)

  it('до миграции вторую открытую сделку не пускает база, после — их сколько угодно; пары open_deals ушли, прочие пары и отметки «не дубль» остались', async () => {
    await expect(dealOf(person)).rejects.toMatchObject({ code: '23505' })
    const [left, right] = [await contactOf(), await contactOf()]
    const [d1, d2] = [await dealOf(left), await dealOf(right)]
    await db
      .insertInto('duplicate_pair')
      .values([
        { ...pairOf(first, d1), entity_type: 'deal', reason: 'open_deals' },
        { ...pairOf(left, right), entity_type: 'contact', reason: 'phone' },
      ])
      .execute()
    await db
      .insertInto('not_duplicate')
      .values([
        { ...pairOf(d1, d2), entity_type: 'deal', marked_by: 'author' },
        { ...pairOf(left, person), entity_type: 'contact', marked_by: 'author' },
      ])
      .execute()

    const up = await createMigrator(db).migrateTo(MIGRATION)
    expect(up.error).toBeUndefined()

    await dealOf(person)
    await dealOf(person)
    expect(await openDeals(person)).toHaveLength(3)
    const pairs = await db.selectFrom('duplicate_pair').select(['entity_type', 'reason']).execute()
    expect(pairs).toEqual([{ entity_type: 'contact', reason: 'phone' }])
    const marks = await db.selectFrom('not_duplicate').select('entity_type').execute()
    expect(marks.map((row) => row.entity_type).sort()).toEqual(['contact', 'deal'])
    for (const row of [
      { ...pairOf(left, person), entity_type: 'contact', reason: 'open_deals' },
      { ...pairOf(d1, d2), entity_type: 'deal', reason: 'phone' },
    ]) {
      await expect(db.insertInto('duplicate_pair').values(row).execute()).rejects.toMatchObject({
        code: '23514',
      })
    }
  })

  it('«открытые сделки контакта в воронке» план берёт из индекса', async () => {
    // Таблица с тысячами сделок: на трёх строках план верно выбрал бы чтение подряд.
    await sql`
      with people as (
        insert into contact (project_id, first_name)
          select ${project}::uuid, 'Клієнт ' || n from generate_series(1, 3000) n
          returning id
      )
      insert into deal (project_id, title, pipeline_id, stage_id, primary_contact_id)
        select ${project}::uuid, 'Угода', ${pipeline}::uuid, ${stage}::uuid, id from people
    `.execute(db)
    await sql`analyze deal`.execute(db)
    const { rows } = await sql<{ 'QUERY PLAN': string }>`
      explain select id from deal
        where project_id = ${project} and pipeline_id = ${pipeline}
          and primary_contact_id = ${person}
          and status = 'open' and archived_at is null and deleted_at is null
          and merged_into_id is null
        order by updated_at desc, id desc limit 1
    `.execute(db)
    expect(rows.map((row) => row['QUERY PLAN']).join('\n')).toContain('deal_open_contact_idx')
  })

  it('откат: пары есть — отказ с их числом, данные и индекс прежние; пар нет — правило вернулось', async () => {
    const before = await openDeals(person)
    const refused = await createMigrator(db).migrateTo(BEFORE)
    expect(String(refused.error)).toContain('несколько открытых сделок в одной воронке')
    expect(String(refused.error)).toContain('— 1)')
    expect(await openDeals(person)).toEqual(before)
    await dealOf(person)

    const [, ...extra] = await openDeals(person)
    await db.updateTable('deal').set({ archived_at: sql`now()` }).where('id', 'in', extra).execute()
    const down = await createMigrator(db).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    await expect(dealOf(person)).rejects.toMatchObject({
      code: '23505',
      constraint: 'deal_one_open_per_contact',
    })
    // Прежние ограничения таблицы пар — и путь обратно вперёд.
    await expect(
      db
        .insertInto('duplicate_pair')
        .values({ ...pairOf(first, extra[0] ?? ''), entity_type: 'deal', reason: 'phone' })
        .execute(),
    ).rejects.toMatchObject({ code: '23514' })
    const again = await createMigrator(db).migrateTo(MIGRATION)
    expect(again.error).toBeUndefined()
    await dealOf(person)
  })
})
