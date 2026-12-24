import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Сделка без контакта (тикет crm-deals/20, миграция 0077_deal_without_contact): прежние сделки не
// меняются, контакт бывает пустым, контакт из корзины запоминается только из своего проекта; откат с
// такими сделками отказывает и ничего не меняет. Названия — выдуманные.

const MIGRATION = '0077_deal_without_contact'
const APP_USER = 'alpi_test_deal_without_contact'
const NOT_NULL_VIOLATION = '23502'

describe('сделка без контакта (0077_deal_without_contact)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string
  const places = new Map<string, { pipeline_id: string; stage_id: string }>()
  let counter = 0

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    // Последняя миграция перед 0077 в этой ветке: номера соседних тикетов сливаются отдельно.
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
    project = (await createProject(owner, { code: 'contact-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'contact-b', name: 'Проєкт B' })).id
    for (const id of [project, other]) {
      const pipeline = await owner
        .insertInto('pipeline')
        .values({ project_id: id, code: 'main', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await owner
        .insertInto('stage')
        .values({ project_id: id, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      places.set(id, { pipeline_id: pipeline.id, stage_id: stage.id })
    }
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  async function contact(projectId = project): Promise<string> {
    counter += 1
    const row = await owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Сделка проекта `project` ролью приложения. */
  async function deal(contactId: string | null): Promise<string> {
    counter += 1
    const place = places.get(project)
    if (!place) throw new Error('нет воронки')
    const row = await withProject(app, project, (trx) =>
      trx
        .insertInto('deal')
        .values({
          project_id: project,
          title: `Угода ${counter}`,
          ...place,
          primary_contact_id: contactId,
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
    return row.id
  }

  const update = (inside: string, id: string, set: Record<string, unknown>) =>
    withProject(app, inside, (trx) =>
      trx.updateTable('deal').set(set).where('id', '=', id).executeTakeFirst(),
    )

  const row = (id: string) =>
    owner.selectFrom('deal').selectAll().where('id', '=', id).executeTakeFirstOrThrow()

  it('вперёд: прежняя сделка не меняется и таблица не переписывается; контакт теперь необязателен', async () => {
    const old = await deal(await contact())
    await expect(deal(null)).rejects.toMatchObject({ code: NOT_NULL_VIOLATION })
    const kept = await row(old)
    const file = async () =>
      (await sql<{ f: string }>`select pg_relation_filenode('deal')::text as f`.execute(owner))
        .rows[0]?.f
    const was = await file()

    await migrateToLatest(owner)
    expect(await file()).toBe(was)
    expect(await row(old)).toEqual({
      ...kept,
      trashed_contact_id: null,
      deleted_by_api_key_id: null,
      amount_entered: false,
    })
    expect(await row(await deal(null))).toMatchObject({
      primary_contact_id: null,
      trashed_contact_id: null,
    })
  })

  it('запомненный контакт — только своего проекта; окончательное удаление контакта очищает ссылку', async () => {
    const person = await contact()
    const id = await deal(person)
    const foreign = await contact(other)
    // Чужой проект строку сделки не видит и не меняет; ссылка на чужой контакт — отказ ключа.
    const outside = await update(other, id, { trashed_contact_id: foreign })
    expect(outside.numUpdatedRows).toBe(0n)
    await expect(update(project, id, { trashed_contact_id: foreign })).rejects.toMatchObject({
      constraint: 'deal_trashed_contact_fkey',
    })
    await update(project, id, { primary_contact_id: null, trashed_contact_id: person })
    expect(
      await withProject(app, other, (trx) =>
        trx.selectFrom('deal').select('id').where('trashed_contact_id', 'is not', null).execute(),
      ),
    ).toEqual([])

    await owner.deleteFrom('contact').where('id', '=', person).execute()
    expect(await row(id)).toMatchObject({
      project_id: project,
      primary_contact_id: null,
      trashed_contact_id: null,
    })
  })

  it('назад: сделки без контакта и с запомненным — отказ с их числом, данные те же; без них — откат проходит', async () => {
    const kept = await deal(null)
    await update(project, kept, { trashed_contact_id: await contact() })
    const all = () => owner.selectFrom('deal').selectAll().orderBy('id').execute()
    const rows = await all()
    const without = rows.filter((r) => r.primary_contact_id === null).length

    const refused = await createMigrator(owner).migrateTo(before)
    expect(String(refused.error)).toContain(
      `сделок без контакта — ${without}, с запомненным контактом из корзины — 1`,
    )
    expect(await all()).toEqual(rows)

    // Контакт дали, а память осталась — тоже отказ: откат стёр бы её.
    await owner
      .updateTable('deal')
      .set({ primary_contact_id: await contact() })
      .where('primary_contact_id', 'is', null)
      .execute()
    const again = await createMigrator(owner).migrateTo(before)
    expect(String(again.error)).toContain('сделок без контакта — 0, с запомненным контактом')

    await update(project, kept, { trashed_contact_id: null })
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    await expect(deal(null)).rejects.toMatchObject({ code: NOT_NULL_VIOLATION })
    await migrateToLatest(owner)
    expect(await row(await deal(null))).toMatchObject({ primary_contact_id: null })
  })
})
