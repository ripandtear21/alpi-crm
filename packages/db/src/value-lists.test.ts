import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Справочники результатов задач и языков контакта (тикет crm-tasks/19, миграция 0088_value_lists) на
// существующих данных: записи те же, начальный список у каждого проекта, использованное отмечено;
// откат с новыми значениями отказывает и ничего не теряет. Имена — выдуманные.

const MIGRATION = '0088_value_lists'
const APP_USER = 'alpi_test_value_lists'

const RESULTS = [
  'connected',
  'voicemail',
  'no_answer',
  'completed',
  'rescheduled',
  'no_show',
  'cancelled',
]

type ListTable = 'task_result' | 'contact_language'

describe('справочники результатов и языков (0088_value_lists)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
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
      .values({ id: 'author', name: 'Олена Приклад', email: 'olena@example.com' })
      .execute()
    project = (await createProject(owner, { code: 'lists-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'lists-b', name: 'Проєкт B' })).id
    // Ответственный задачи — участник проекта.
    await owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: 'author',
        role_id: owner
          .selectFrom('role')
          .select('id')
          .where('project_id', '=', project)
          .where('is_admin', '=', true),
      })
      .execute()
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const contact = (language: string | null, projectId = project) =>
    owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: 'Вигадана', language })
      .returning('id')
      .executeTakeFirstOrThrow()

  /** Выполненная задача с результатом — в проекте `project`. */
  async function task(result: string | null) {
    const type = await owner
      .insertInto('task_type')
      .values({ project_id: project, name: `Тип ${randomBytes(4).toString('hex')}`, icon: 'call' })
      .returning('id')
      .executeTakeFirstOrThrow()
    return owner
      .insertInto('task')
      .values({
        project_id: project,
        type_id: type.id,
        subject: 'Передзвонити',
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: 'author',
        done_at: '2026-12-11T10:00:00Z',
        result,
        created_by: 'author',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
  }

  const contacts = () => owner.selectFrom('contact').selectAll().orderBy('id').execute()
  const tasks = () => owner.selectFrom('task').selectAll().orderBy('id').execute()
  const values = (table: ListTable, projectId = project) =>
    owner
      .selectFrom(table as 'task_result')
      .selectAll()
      .where('project_id', '=', projectId)
      .orderBy('position')
      .execute()
  const usedCodes = async (table: ListTable) =>
    (await values(table)).filter((row) => row.first_used_at !== null).map((row) => row.code)
  /** Прежняя проверка базы на месте. */
  const checks = async () =>
    (
      await sql<{ name: string }>`
        select conname as name from pg_constraint
        where conname in ('task_result_values', 'contact_language_check') order by conname
      `.execute(owner)
    ).rows.map((row) => row.name)

  it('вперёд: записи те же, список у каждого проекта, использованное (и только в истории) отмечено', async () => {
    const person = await contact('uk')
    await contact(null)
    await task('no_answer')
    // Язык `ru` остался только в истории: человек его уже сменил.
    await owner
      .insertInto('change_log')
      .values({
        project_id: project,
        entity_type: 'contact',
        entity_id: person.id,
        field: 'language',
        before: JSON.stringify('ru'),
        after: JSON.stringify('uk'),
        actor_id: 'author',
      })
      .execute()
    const kept = [await contacts(), await tasks()]
    await migrateToLatest(owner)
    expect([await contacts(), await tasks()]).toEqual(kept)
    expect(await checks()).toEqual([])
    for (const id of [project, other]) {
      const results = await values('task_result', id)
      expect(results.map((row) => row.code)).toEqual(RESULTS)
      expect(results.map((row) => row.position)).toEqual(RESULTS.map((_, i) => i + 1))
      expect((await values('contact_language', id)).map((row) => row.code)).toEqual(['uk', 'ru'])
    }
    expect(await usedCodes('task_result')).toEqual(['no_answer'])
    expect(await usedCodes('contact_language')).toEqual(['uk', 'ru'])
  })

  it('новый проект получает начальный список; удаление проекта уносит его', async () => {
    const { id } = await createProject(owner, { code: 'lists-c', name: 'Проєкт C' })
    await contact('uk', id)
    expect((await values('contact_language', id)).map((row) => row.name_ru)).toEqual([
      'Украинский',
      'Русский',
    ])
    expect(await values('task_result', id)).toHaveLength(RESULTS.length)
    await owner.deleteFrom('project').where('id', '=', id).execute()
    expect(await values('task_result', id)).toEqual([])
  })

  it('запись отмечает значение использованным; кода нет в справочнике своего проекта — отказ', async () => {
    expect(await usedCodes('task_result')).not.toContain('completed')
    await withProject(app, project, (trx) =>
      trx.updateTable('task').set({ result: 'completed' }).execute(),
    )
    expect(await usedCodes('task_result')).toContain('completed')
    // Значение другого проекта своим не становится.
    await owner
      .insertInto('contact_language')
      .values({ project_id: other, code: 'polska', name_uk: 'Польська', position: 3 })
      .execute()
    await expect(contact('polska')).rejects.toMatchObject({ constraint: 'contact_language_fkey' })
    await owner.deleteFrom('contact_language').where('code', '=', 'polska').execute()
  })

  it('роль приложения: только свой проект, код и отметку не меняет', async () => {
    for (const table of ['task_result', 'contact_language'] as const) {
      const seen = await withProject(app, project, (trx) =>
        trx
          .selectFrom(table as 'task_result')
          .select('project_id')
          .execute(),
      )
      expect(new Set(seen.map((row) => row.project_id))).toEqual(new Set([project]))
      await expect(
        withProject(app, project, (trx) =>
          trx
            .insertInto(table as 'task_result')
            .values({ project_id: other, code: 'foreign', name_uk: 'Чуже' })
            .execute(),
        ),
      ).rejects.toThrow(/row-level security/)
      for (const column of ['code', 'first_used_at', 'project_id']) {
        await expect(
          withProject(app, project, (trx) =>
            sql`update ${sql.table(table)} set ${sql.ref(column)} = null`.execute(trx),
          ),
        ).rejects.toThrow(/permission denied/)
      }
    }
  })

  it('назад с новым значением — отказ, всё на месте; без него — прежние проверки, записи те же', async () => {
    for (const table of ['task_result', 'contact_language'] as const) {
      const added = await owner
        .insertInto(table as 'task_result')
        .values({ project_id: project, code: 'nove', name_uk: 'Нове', position: 9 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const kept = [await values('task_result'), await values('contact_language'), await contacts()]
      const refused = await createMigrator(owner).migrateTo(before)
      expect(String(refused.error)).toContain(`в ${table} есть новые значения (nove)`)
      expect([
        await values('task_result'),
        await values('contact_language'),
        await contacts(),
      ]).toEqual(kept)
      await owner
        .deleteFrom(table as 'task_result')
        .where('id', '=', added.id)
        .execute()
    }

    const kept = [await contacts(), await tasks()]
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect([await contacts(), await tasks()]).toEqual(kept)
    expect(await checks()).toEqual(['contact_language_check', 'task_result_values'])
    await expect(contact('polska')).rejects.toMatchObject({ constraint: 'contact_language_check' })
    // Проект без справочников создаётся как прежде; снова вперёд — список есть и у него.
    const late = await createProject(owner, { code: 'lists-d', name: 'Проєкт D' })
    await migrateToLatest(owner)
    expect(await values('task_result', late.id)).toHaveLength(RESULTS.length)
  })
})
