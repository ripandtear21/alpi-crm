import type { Database } from '@alpi/db'
import type { ProjectSettings } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'

// Настройки проекта (тикет crm-deals/25, migrations/0074_lost_without_reason.ts): строка
// project_setting на проект, строки нет — значения по умолчанию. Читает каждый участник
// (`GET /project`), меняет — право «доступ к настройкам проекта» (`PUT /project/settings`,
// projects.ts). Все запросы — в транзакции проекта.

/** Действующие настройки проекта `projectId`. */
export async function projectSettings(
  db: Kysely<Database>,
  projectId: string,
): Promise<ProjectSettings> {
  const row = await db
    .selectFrom('project_setting')
    .select('lost_reason_required')
    .where('project_id', '=', projectId)
    .executeTakeFirst()
  return { lostReasonRequired: row?.lost_reason_required ?? false }
}

/** Записать настройки проекта `projectId`. */
export async function saveProjectSettings(
  db: Kysely<Database>,
  projectId: string,
  { lostReasonRequired }: ProjectSettings,
): Promise<void> {
  await db
    .insertInto('project_setting')
    .values({ project_id: projectId, lost_reason_required: lostReasonRequired })
    .onConflict((conflict) =>
      conflict
        .column('project_id')
        .doUpdateSet({ lost_reason_required: lostReasonRequired, updated_at: sql`now()` }),
    )
    .execute()
}
