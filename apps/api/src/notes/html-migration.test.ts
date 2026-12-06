import { createDb, createMigrator, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Миграция 0052_note_html (тикет crm-pipedrive-look/45) на embedded PostgreSQL с данными: старые
// заметки — простой текст — переводятся в HTML заметки: экранирование `&`, `<`, `>`, переносы
// строк — `<br>`. Повторный запуск (откат и снова up) ничего не меняет.

const BEFORE = '0051_note_pinned'
const MIGRATION = '0052_note_html'

describe(`миграция ${MIGRATION}`, () => {
  let testDb: TestDatabase
  let db: Kysely<Database>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  it('простой текст → экранированный HTML с <br>; повторный запуск ничего не меняет', async () => {
    const to = await createMigrator(db).migrateTo(BEFORE)
    expect(to.error).toBeUndefined()

    await db
      .insertInto('user')
      .values({ id: 'author', name: 'Автор', email: 'author@example.test' })
      .execute()
    const { id: projectId } = await db
      .insertInto('project')
      .values({ code: 'alpi', name: 'Альпі' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id: contactId } = await db
      .insertInto('contact')
      .values({ project_id: projectId, first_name: 'Вигадана' })
      .returning('id')
      .executeTakeFirstOrThrow()
    // Самая длинная заметка, что пускала база: после экранирования она длиннее предела —
    // такая остаётся как есть (миграция не должна падать на проверке длины).
    const tooLong = `${'<'.repeat(4_000)}${'x'.repeat(16_000)}`
    const cases: [before: string, after: string][] = [
      ['a < b\nc', 'a &lt; b<br>c'],
      ['Tom & Jerry > 1\r\nдругий\rтретій', 'Tom &amp; Jerry &gt; 1<br>другий<br>третій'],
      ['x<y>z', 'x&lt;y&gt;z'],
      ['<b>не тег</b>', '&lt;b&gt;не тег&lt;/b&gt;'],
      // Уже похоже на результат перевода (все & — &amp; &lt; &gt;, нет < > и переносов) — не трогается:
      // так повторный запуск не экранирует второй раз.
      ['&amp; як текст', '&amp; як текст'],
      ['Просто текст', 'Просто текст'],
      [tooLong, tooLong],
    ]
    const ids: string[] = []
    for (const [text] of cases) {
      const { id } = await db
        .insertInto('note')
        .values({ project_id: projectId, contact_id: contactId, text, author_id: 'author' })
        .returning('id')
        .executeTakeFirstOrThrow()
      ids.push(id)
    }
    const texts = async () => {
      const rows = await db.selectFrom('note').select(['id', 'text']).execute()
      return ids.map((id) => rows.find((row) => row.id === id)?.text)
    }

    await migrateToLatest(db)
    expect(await texts()).toEqual(cases.map(([, after]) => after))

    // Повторный запуск: откат (данные остаются HTML) и снова up — тексты те же.
    const down = await createMigrator(db).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    expect(await texts()).toEqual(cases.map(([, after]) => after))
    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toContainEqual([MIGRATION, 'Success'])
    expect(await texts()).toEqual(cases.map(([, after]) => after))
  })
})
