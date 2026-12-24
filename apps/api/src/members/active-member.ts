import type { Database } from '@alpi/db'
import { type Kysely, type SqlBool, sql } from 'kysely'

/**
 * Действующий ли участник `userId` текущего проекта (`db` — транзакция проекта, чужой проект
 * закрывает row-level security). Зовут перед тем, как сделать его ответственным за сделку.
 *
 * Строка участия блокируется FOR SHARE до конца транзакции: отключение (service.ts,
 * disableMember — FOR UPDATE) подождёт, и новая запись попадёт в счётчик отключённого, а уже
 * отключённый — false: назначить на него новое нельзя. Порядок блокировок общий: сделка, потом
 * участник; отключение сделок не блокирует, поэтому взаимной блокировки нет.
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

/**
 * Участник ли `userId` текущего проекта, в том числе отключённый; строка участия — под той же
 * блокировкой. Только для отмены (history/): она возвращает запись прежнему ответственному, а не
 * назначает нового, и отключить человека не значит запретить отмену (тикет crm-build/28).
 */
export async function lockAnyMember(db: Kysely<Database>, userId: string): Promise<boolean> {
  const member = await db
    .selectFrom('project_member')
    .select('user_id')
    .where('user_id', '=', userId)
    .forShare()
    .executeTakeFirst()
  return member !== undefined
}

/**
 * Условие на `project_member as m` для списков ответственных: действующие участники, а с
 * `withDisabled` — и отключённые, за которыми ещё есть записи (тикет crm-build/28). Второе — только
 * для фильтров: назначить отключённого нельзя.
 */
export const listedOwner = (withDisabled: boolean) =>
  withDisabled
    ? sql<SqlBool>`(m.disabled_at is null
        or exists (select 1 from deal r where r.owner_id = m.user_id and r.deleted_at is null)
        or exists (select 1 from task r where r.owner_id = m.user_id and r.deleted_at is null)
        or exists (select 1 from contact r where r.owner_id = m.user_id and r.deleted_at is null)
        or exists (
          select 1 from organization r where r.owner_id = m.user_id and r.deleted_at is null))`
    : sql<SqlBool>`m.disabled_at is null`

/** Участие `userId` в текущем проекте есть, но отключено. */
export async function isDisabledMember(db: Kysely<Database>, userId: string): Promise<boolean> {
  const member = await db
    .selectFrom('project_member')
    .select('user_id')
    .where('user_id', '=', userId)
    .where('disabled_at', 'is not', null)
    .executeTakeFirst()
  return member !== undefined
}
