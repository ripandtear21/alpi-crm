import { createDb, createMigrator, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Миграция 0057_note_html (тикет crm-pipedrive-look/45) на embedded PostgreSQL с данными: старые
// заметки — простой текст — переводятся в HTML заметки: экранирование `&`, `<`, `>`, переносы
// строк — `<br>`. Проверка базы на длину note.text поднимается с 20 000 до 100 000 символов:
// после экранирования заметка бывает длиннее прежнего предела (решение оркестратора по раннему
// обзору; новые записи API тогда держал в 20 000 очищенного HTML, с тикета crm-deals/24 — в
// 100 000). Повторный запуск up ничего не меняет. down возвращает предел 20 000, только если все
// заметки в него влезают, иначе падает с понятной ошибкой; тексты остаются HTML.

const BEFORE = '0056_view_setting_kanban_view'
const MIGRATION = '0057_note_html'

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

  it('простой текст → экранированный HTML с <br>; предел базы — 100 000; повторный up ничего не меняет; down', async () => {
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
    const insertNote = async (text: string) =>
      (
        await db
          .insertInto('note')
          .values({ project_id: projectId, contact_id: contactId, text, author_id: 'author' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id

    // Самая длинная заметка, что пускала база: после экранирования — 32 000 символов.
    const tooLong = `${'<'.repeat(4_000)}${'x'.repeat(16_000)}`
    const cases: [before: string, after: string][] = [
      ['a < b\nc', 'a &lt; b<br>c'],
      ['Tom & Jerry > 1\r\nдругий\rтретій', 'Tom &amp; Jerry &gt; 1<br>другий<br>третій'],
      ['x<y>z', 'x&lt;y&gt;z'],
      ['<b>не тег</b>', '&lt;b&gt;не тег&lt;/b&gt;'],
      // Уже похоже на результат перевода (все & — &amp; &lt; &gt;, нет < > и переносов) — не
      // трогается: так повторный запуск не экранирует второй раз.
      ['&amp; як текст', '&amp; як текст'],
      ['Просто текст', 'Просто текст'],
      [tooLong, `${'&lt;'.repeat(4_000)}${'x'.repeat(16_000)}`],
    ]
    const ids: string[] = []
    for (const [text] of cases) ids.push(await insertNote(text))
    const texts = async () => {
      const rows = await db.selectFrom('note').select(['id', 'text']).execute()
      return ids.map((id) => rows.find((row) => row.id === id)?.text)
    }
    const expected = cases.map(([, after]) => after)

    await migrateToLatest(db)
    expect(await texts()).toEqual(expected)

    // Предел базы — 100 000 символов.
    const fits = await insertNote('я'.repeat(100_000))
    await expect(insertNote('я'.repeat(100_001))).rejects.toThrow(/check/)
    await db.deleteFrom('note').where('id', '=', fits).execute()

    // Повторный запуск up той же миграции — тексты те же.
    const migration = (await createMigrator(db).getMigrations()).find(
      (info) => info.name === MIGRATION,
    )?.migration
    if (!migration) throw new Error(`нет миграции ${MIGRATION}`)
    await migration.up(db)
    expect(await texts()).toEqual(expected)

    // down: заметка длиннее 20 000 — понятный отказ, ничего не меняется.
    const blocked = await createMigrator(db).migrateTo(BEFORE)
    expect(String(blocked.error)).toMatch(/20 000/)
    expect(await texts()).toEqual(expected)

    // Без неё down проходит: предел снова 20 000, тексты остаются HTML.
    await db
      .deleteFrom('note')
      .where('id', '=', ids.at(-1) ?? '')
      .execute()
    ids.pop()
    expected.pop()
    const down = await createMigrator(db).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    expect(await texts()).toEqual(expected)
    await expect(insertNote('я'.repeat(20_001))).rejects.toThrow(/check/)
  })
})
