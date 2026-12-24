import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Кто изменил текст заметки и версия удалённой человеком заметки Pipedrive (тикет crm-deals/30,
// миграция 0087_note_edited): прежние заметки не меняются, редактор — ровно один и только своего
// проекта, отметку удаления ставит стирание заметки, которую убрал человек или ключ; откат убирает
// столбцы, данные заметок те же. Названия — выдуманные.

const MIGRATION = '0087_note_edited'
const APP_USER = 'alpi_test_note_edited'

describe('правка и удаление заметки (0087_note_edited)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string
  const keys = new Map<string, string>()
  const contacts = new Map<string, string>()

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
    project = (await createProject(owner, { code: 'notes-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'notes-b', name: 'Проєкт B' })).id
    for (const [n, id] of [project, other].entries()) {
      const key = await owner
        .insertInto('api_key')
        .values({
          project_id: id,
          name: `Ключ ${n}`,
          secret_hash: String(n).repeat(64),
          secret_prefix: `prefix0${n}`,
          created_by: 'author',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      keys.set(id, key.id)
      const contact = await owner
        .insertInto('contact')
        .values({ project_id: id, first_name: 'Вигадана' })
        .returning('id')
        .executeTakeFirstOrThrow()
      contacts.set(id, contact.id)
    }
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const keyOf = (projectId: string) => keys.get(projectId) as string

  /** Заметка контакта проекта `project` со ссылкой Pipedrive `external` — ролью приложения. */
  async function note(external: string): Promise<string> {
    return withProject(app, project, async (trx) => {
      const { id } = await trx
        .insertInto('note')
        .values({
          project_id: project,
          contact_id: contacts.get(project) as string,
          text: `Нотатка ${external}`,
          author_id: 'author',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('external_link')
        .values({
          project_id: project,
          entity_type: 'note',
          entity_id: id,
          source: 'pipedrive',
          external_id: external,
        })
        .execute()
      return id
    })
  }

  const update = (id: string, set: Record<string, unknown>, inside = project) =>
    withProject(app, inside, (trx) =>
      trx.updateTable('note').set(set).where('id', '=', id).executeTakeFirst(),
    )

  const notes = () => owner.selectFrom('note').selectAll().orderBy('id').execute()
  const links = () => owner.selectFrom('external_link').selectAll().orderBy('external_id').execute()
  const removedVersion = async (external: string) =>
    (await links()).find((row) => row.external_id === external)?.removed_version ?? null

  it('вперёд: прежние заметки и ссылки те же, правка неизвестна, таблица не переписывается', async () => {
    await note('1')
    const node = async () =>
      (await sql<{ f: string }>`select pg_relation_filenode('note')::text as f`.execute(owner))
        .rows[0]?.f
    const [kept, linked, was] = [await notes(), await links(), await node()]
    await migrateToLatest(owner)
    expect(await node()).toBe(was)
    expect(await notes()).toEqual(
      kept.map((row) => ({
        ...row,
        edited_at: null,
        edited_by: null,
        edited_by_api_key_id: null,
      })),
    )
    expect(await links()).toEqual(linked.map((row) => ({ ...row, removed_version: null })))
  })

  it('редактор — ровно один и только вместе с временем; ключ — своего проекта', async () => {
    const id = await note('2')
    const now = new Date()
    for (const wrong of [
      { edited_at: now },
      { edited_by: 'author' },
      { edited_at: now, edited_by: 'author', edited_by_api_key_id: keyOf(project) },
    ]) {
      await expect(update(id, wrong)).rejects.toMatchObject({ constraint: 'note_one_editor' })
    }
    await expect(
      update(id, { edited_at: now, edited_by_api_key_id: keyOf(other) }),
    ).rejects.toMatchObject({ constraint: 'note_edited_by_api_key_fkey' })
    await update(id, { edited_at: now, edited_by: 'author' })
    await update(id, { edited_at: now, edited_by: null, edited_by_api_key_id: keyOf(project) })
    await update(id, { edited_at: null, edited_by_api_key_id: null })
    // Из другого проекта заметки не видно.
    const foreign = await update(id, { edited_at: now, edited_by: 'author' }, other)
    expect(foreign.numUpdatedRows).toBe(0n)
  })

  it('стёрли заметку, которую убрал человек или ключ, — версия остаётся в ссылке; иначе — нет', async () => {
    const version = new Date('2026-12-01T10:00:00.000Z')
    const trashed = { deleted_at: new Date(), updated_at: version }
    const cases: [string, Record<string, unknown>, Date | null][] = [
      ['3', { ...trashed, deleted_by: 'author' }, version],
      ['4', { ...trashed, deleted_by_api_key_id: keyOf(project) }, version],
      // Убрала синхронизация: автора корзины нет.
      ['5', trashed, null],
      // Стёрли без корзины.
      ['6', { updated_at: version }, null],
    ]
    for (const [external, set, expected] of cases) {
      const id = await note(external)
      await update(id, set)
      await withProject(app, project, (trx) =>
        trx.deleteFrom('note').where('id', '=', id).execute(),
      )
      expect(await removedVersion(external), external).toEqual(expected)
    }
    expect(await removedVersion('1')).toBeNull()
  })

  it('назад: отметок нет, заметки и ссылки те же; снова вперёд — правка неизвестна', async () => {
    const id = await note('7')
    await update(id, { edited_at: new Date(), edited_by: 'author', text: 'Виправлено' })
    const [kept, linked] = [await notes(), await links()]
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect(await notes()).toEqual(
      kept.map(({ edited_at: _, edited_by: __, edited_by_api_key_id: ___, ...row }) => row),
    )
    expect(await links()).toEqual(linked.map(({ removed_version: _, ...row }) => row))
    // Стирание заметки из корзины работает и без триггера.
    await update(id, { deleted_at: new Date(), deleted_by: 'author' })
    await owner.deleteFrom('note').where('id', '=', id).execute()
    await migrateToLatest(owner)
    expect((await notes()).every((row) => row.edited_at === null)).toBe(true)
  })
})
