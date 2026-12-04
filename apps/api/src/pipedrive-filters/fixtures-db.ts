// База для тестов переноса фильтров Pipedrive (тикет crm-filters/09): настоящий PostgreSQL
// (embedded-postgres), проекты ALPI и «Франч» с пресетами (`pnpm project-preset alpi|franch`),
// пользователи с email из выдуманной выгрузки (fixtures.ts) и товар «Преміум» в ALPI. Перенос
// идёт ролью приложения — под ней действует row-level security.

import { randomBytes } from 'node:crypto'
import { applyProjectPreset, createDb, type Database, migrateToLatest, withProject } from '@alpi/db'
import { startTestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'

export interface ImportDatabase {
  /** Служебное подключение (владелец таблиц): проверки теста. */
  owner: Kysely<Database>
  /** Роль приложения: ею идёт перенос. */
  appDb: Kysely<Database>
  projects: { alpi: string; franch: string }
  /** Подключение новой ролью входа с атрибутами `attributes` (например `bypassrls in role alpi_app`). */
  connectAs(role: string, attributes: string): Promise<Kysely<Database>>
  stop(): Promise<void>
}

export async function startImportDatabase(): Promise<ImportDatabase> {
  const testDb = await startTestDatabase()
  const owner = createDb(testDb.connectionString)
  await migrateToLatest(owner)
  const password = randomBytes(16).toString('hex')
  await sql`create role alpi_import_test login password ${sql.lit(password)} in role alpi_app`.execute(
    owner,
  )
  const url = new URL(testDb.connectionString)
  url.username = 'alpi_import_test'
  url.password = password
  const appDb = createDb(url.href)

  const rows = await owner
    .insertInto('project')
    .values([
      { code: 'alpi', name: 'ALPI' },
      { code: 'franch', name: 'Франч' },
    ])
    .returning(['id', 'code'])
    .execute()
  const alpi = rows.find((p) => p.code === 'alpi')?.id ?? ''
  const franch = rows.find((p) => p.code === 'franch')?.id ?? ''
  await withProject(owner, alpi, (trx) => applyProjectPreset(trx, alpi, 'alpi'))
  await withProject(owner, franch, (trx) => applyProjectPreset(trx, franch, 'franch'))

  // Email в CRM — в другом регистре, чем в Pipedrive: сравнение без учёта регистра.
  await owner
    .insertInto('user')
    .values([
      { id: 'u-iryna', name: 'Ірина', email: 'Iryna@Example.test' },
      { id: 'u-olena', name: 'Олена', email: 'olena@example.test' },
      { id: 'u-petro', name: 'Петро', email: 'petro@example.test' },
      // Не участник ни одного проекта.
      { id: 'u-stranger', name: 'Сторонній', email: 'stranger@example.test' },
    ])
    .execute()
  const member = (projectId: string, userId: string) => ({
    project_id: projectId,
    user_id: userId,
    role_id: owner
      .selectFrom('role')
      .select('id')
      .where('project_id', '=', projectId)
      .where('is_admin', '=', true),
  })
  await owner
    .insertInto('project_member')
    .values([
      member(alpi, 'u-iryna'),
      member(alpi, 'u-olena'),
      member(franch, 'u-petro'),
      member(franch, 'u-iryna'),
    ])
    .execute()
  await owner.insertInto('product').values({ project_id: alpi, name: 'Преміум' }).execute()

  const opened: Kysely<Database>[] = []
  return {
    owner,
    appDb,
    projects: { alpi, franch },
    async connectAs(role, attributes) {
      const secret = randomBytes(16).toString('hex')
      await sql.raw(`create role ${role} login password '${secret}' ${attributes}`).execute(owner)
      const roleUrl = new URL(testDb.connectionString)
      roleUrl.username = role
      roleUrl.password = secret
      const db = createDb(roleUrl.href)
      opened.push(db)
      return db
    },
    async stop() {
      await Promise.all(opened.map((db) => db.destroy()))
      await appDb.destroy()
      await owner.destroy()
      await testDb.stop()
    },
  }
}
