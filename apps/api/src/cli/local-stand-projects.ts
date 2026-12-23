// Проекты локального стенда (тикет crm-pipedrive-sync/30): alpi и franch, их администраторы.
import { createProject, type Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { isSystemOwner } from '../projects/projects.ts'
import { insertStarterTaskTypes } from '../task-types/starter.ts'

export const STAND_PROJECTS = [
  { code: 'alpi', name: 'ALPI' },
  { code: 'franch', name: 'Франч' },
] as const

/**
 * Создаёт недостающие проекты — с тем же, что даёт проекту API (projects/projects.ts): роли и
 * стартовые фильтры ставит база, типы задач — здесь — и добавляет в них владельцев системы
 * администраторами: проект появляется раньше владельца, а видят его только участники.
 * `serviceDb` — служебная роль: проекты вставляет только она. Уже созданное не меняется.
 */
export async function ensureStandProjects(serviceDb: Kysely<Database>): Promise<void> {
  const users = await serviceDb.selectFrom('user').select(['id', 'role']).execute()
  const owners = users.filter(isSystemOwner)
  for (const { code, name } of STAND_PROJECTS) {
    await serviceDb.transaction().execute(async (trx) => {
      let project = await trx
        .selectFrom('project')
        .select('id')
        .where('code', '=', code)
        .executeTakeFirst()
      if (!project) {
        project = await createProject(trx, { code, name })
        await insertStarterTaskTypes(trx, project.id)
      }
      if (owners.length === 0) return
      const admin = await trx
        .selectFrom('role')
        .select('id')
        .where('project_id', '=', project.id)
        .where('is_admin', '=', true)
        .executeTakeFirstOrThrow()
      for (const owner of owners) {
        await trx
          .insertInto('project_member')
          .values({
            project_id: project.id,
            user_id: owner.id,
            role_id: admin.id,
            created_by: owner.id,
          })
          .onConflict((oc) => oc.doNothing())
          .execute()
      }
    })
  }
}

/** Аргументы `--project <код>=<id>` для pipedrive-sync load. */
export async function standProjectArgs(db: Kysely<Database>): Promise<string[]> {
  const rows = await db
    .selectFrom('project')
    .select(['id', 'code'])
    .where(
      'code',
      'in',
      STAND_PROJECTS.map((p) => p.code),
    )
    .orderBy('code')
    .execute()
  return rows.flatMap((p) => ['--project', `${p.code}=${p.id}`])
}

/** Есть ли у стенда владелец системы. */
export async function hasOwner(db: Kysely<Database>): Promise<boolean> {
  return (await db.selectFrom('user').select('role').execute()).some(isSystemOwner)
}
