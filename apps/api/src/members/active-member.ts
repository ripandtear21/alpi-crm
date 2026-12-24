import type { Database } from '@alpi/db'
import type { PipelineAccess } from '@alpi/shared'
import { type Kysely, type SqlBool, sql } from 'kysely'
import { pipelineInAccess } from '../deals/scope.ts'

/** Больше символов в id пользователя не бывает (id Better Auth — 32 символа). */
const MAX_USER_ID = 100

/** Похоже ли значение из запроса на id пользователя. */
export const isUserId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_USER_ID

/**
 * Действующий ли участник `userId` текущего проекта (`db` — транзакция проекта, чужой проект
 * закрывает row-level security). Зовут перед тем, как сделать его ответственным за сделку.
 *
 * Строка участия блокируется FOR SHARE до конца транзакции: отключение (service.ts,
 * disableMember — FOR UPDATE) подождёт, и новая запись попадёт в счётчик отключённого, а уже
 * отключённый — false: назначить на него новое нельзя. Порядок блокировок общий: сделка, потом
 * участник; отключение сделок не блокирует, поэтому взаимной блокировки нет.
 *
 * `allowDisabled` — годится и отключённый. Только для отмены (history/): она возвращает запись
 * прежнему ответственному, а не назначает нового, и отключить человека не значит запретить отмену
 * (тикет crm-build/28).
 */
export async function lockActiveMember(
  db: Kysely<Database>,
  userId: string,
  { allowDisabled = false } = {},
): Promise<boolean> {
  const member = await db
    .selectFrom('project_member')
    .select('user_id')
    .where('user_id', '=', userId)
    .$if(!allowDisabled, (qb) => qb.where('disabled_at', 'is', null))
    .forShare()
    .executeTakeFirst()
  return member !== undefined
}

/**
 * Имя пользователя `user` (таблица или её псевдоним в запросе), если он участник текущего проекта, и
 * отключённый; иначе null. Запись Pipedrive переезжает за сделкой из другого проекта, и её автора или
 * исправившего здесь может не быть: имя человека чужого проекта не показывается (тикет
 * crm-pipedrive-sync/41). Кто в проекте был, виден и дальше: участие только отключают, строк
 * project_member приложение не удаляет. Чужие участия закрывает row-level security.
 */
export const memberName = (user: string) => sql<string | null>`case when exists (
  select 1 from project_member pm where pm.user_id = ${sql.ref(`${user}.id`)}
) then ${sql.ref(`${user}.name`)} end`

/** id участника текущего проекта (и отключённого) с email `email` в нижнем регистре; нет — null. */
export async function memberIdByEmail(db: Kysely<Database>, email: string): Promise<string | null> {
  const row = await db
    .selectFrom('user as u')
    .innerJoin('project_member as m', 'm.user_id', 'u.id')
    .select('u.id')
    .where(sql<string>`lower(u.email)`, '=', email)
    .executeTakeFirst()
  return row?.id ?? null
}

/**
 * Условие на `project_member as m` для списков ответственных: действующие участники, а с
 * `withDisabled` — и отключённые, за которыми ещё есть записи (тикет crm-build/28). Второе — только
 * для фильтров: назначить отключённого нельзя. Сделки воронок, закрытых `pipelines` (воронки роли
 * того, кто смотрит), записями не считаются (тикет crm-build/33).
 */
export const listedOwner = (withDisabled: boolean, pipelines: PipelineAccess) =>
  withDisabled
    ? sql<SqlBool>`(m.disabled_at is null
        or exists (
          select 1 from deal r where r.owner_id = m.user_id and r.deleted_at is null
            and ${pipelineInAccess(sql.ref('r.pipeline_id'), pipelines)})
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
