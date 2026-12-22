import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'

/**
 * Действующий ли участник `userId` текущего проекта (`db` — транзакция проекта, чужой проект
 * закрывает row-level security). Зовут перед тем, как сделать его ответственным за сделку.
 *
 * Строка участия блокируется FOR SHARE до конца транзакции: отключение (service.ts,
 * disableMember — FOR UPDATE) подождёт и увидит новую сделку (409 HAS_OPEN_DEALS), а уже
 * отключённый — false. Порядок блокировок общий: сделка, потом участник; отключение сделок не
 * блокирует, поэтому взаимной блокировки нет.
 */
export async function lockActiveMember(db: Kysely<Database>, userId: string): Promise<boolean> {
  const member = await db
    .selectFrom('project_member')
    .select('user_id')
    .where('user_id', '=', userId)
    .where('disabled_at', 'is', null)
    .forShare()
    .executeTakeFirst()
  return member !== undefined
}
