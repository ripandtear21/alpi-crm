import type { Kysely } from 'kysely'
import { createMigrator } from '../migrate.ts'
import type { Database } from '../schema.ts'

/**
 * Имена миграций из packages/db/migrations после `name`, по порядку применения. Тест миграции
 * ждёт «откатились и применились ровно эти» по этому списку, а не по списку, выписанному
 * руками: тогда каждая новая миграция не ломает тесты старых (тикет crm-filters/24). Нет такой
 * миграции — ошибка, а не пустой список: опечатка в имени не превращает проверку в пустую.
 */
export async function migrationsAfter(db: Kysely<Database>, name: string): Promise<string[]> {
  const names = (await createMigrator(db).getMigrations()).map((migration) => migration.name)
  const at = names.indexOf(name)
  if (at < 0) throw new Error(`миграции ${name} нет в packages/db/migrations`)
  return names.slice(at + 1)
}
