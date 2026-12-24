import type { Database } from '@alpi/db'
import { can, type RolePermissions, type Scope } from '@alpi/shared'
import { type Kysely, type RawBuilder, type SqlBool, sql } from 'kysely'
import { dealColumns, dealInScope, ownerInScope } from '../deals/scope.ts'
import { teamScopeIds, type Viewer } from '../roles/scope.ts'

// Охват задач (.scratch/crm-tasks/spec.md, «Права»; тикет crm-tasks/03). Задача видна (или
// доступна для изменения), если её ответственный — в охвате ресурса `tasks` роли: «свои» —
// ответственный я, «команда» — ответственный из моей команды (я тоже), «все» — все задачи
// проекта. Охват чтения и записи — отдельно, как у сделок. Общей очереди у задач нет:
// ответственный обязателен (migrations/0036_tasks.ts).
//
// - Право «задачи: смотреть» проверяется и здесь, а не только в requirePermission маршрута:
//   охватом задач пользуются и чужие маршруты (метка следующей задачи на сделке, уведомления),
//   и без этого права роль не должна увидеть ни одной задачи.
// - Изменить можно только задачу, которую видно: «запись» — охват чтения и охват записи вместе.
// - Ответственным можно назначить любого действующего участника проекта (taskOwnerAllowed,
//   тикет crm-tasks/14): охват решает, какие задачи видны и меняются, а не кого назначать.
// - Ключ API (viewer.userId null) своих задач и команды не имеет: с охватом «свои» и «команда»
//   он не видит ни одной задачи, с «все» — как пользователь с «все» (решение ключей API для
//   сделок, тикет crm-api/01; roles/scope.ts). Ответственного назначает, как пользователь.
// - Право действия (создавать, изменять, удалять) проверяет requirePermission маршрута; здесь —
//   только охват.

/** Что нужно охвату задач: права роли автора запроса, его охват и транзакция проекта. */
export interface TaskScopeContext {
  /** Транзакция проекта: запросы идут под row-level security. */
  db: Kysely<Database>
  permissions: RolePermissions
  viewer: Viewer
}

/** Охват без базы — для проверок по уже прочитанной строке и для условия WHERE. */
export type TaskScopeRole = Pick<TaskScopeContext, 'permissions' | 'viewer'>

export type TaskAccess = 'read' | 'write'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Ответственный `ownerId` в охвате `scope` (без общей очереди: у задачи он всегда есть). */
function ownerCovered(ownerId: string, scope: Scope, viewer: Viewer): boolean {
  switch (scope) {
    case 'all':
      return true
    case 'own':
      return viewer.userId !== null && ownerId === viewer.userId
    case 'team':
      return teamScopeIds(viewer).includes(ownerId)
  }
}

/**
 * Условие WHERE «задача в охвате чтения» по столбцу ответственного `owner`:
 *   .where(taskReadPredicate(ctx))
 *   .where(taskReadPredicate(ctx, sql.ref('t.owner_id')))   // таблица под другим именем
 * Без права «задачи: смотреть» — ни одной задачи. Корзину (`deleted_at`) условие не трогает.
 */
export function taskReadPredicate(
  ctx: TaskScopeRole,
  owner: RawBuilder<unknown> = sql.ref('task.owner_id'),
): RawBuilder<SqlBool> {
  if (!can(ctx.permissions, 'tasks', 'view')) return sql<SqlBool>`false`
  return ownerInScope(owner, ctx.permissions.scopes.tasks.read, ctx.viewer)
}

/**
 * Условие WHERE «задачу можно менять»: в охвате чтения И в охвате записи — как taskInScope(…,
 * 'write') для уже прочитанной строки. Массовые действия (bulk.ts) читают им только те задачи,
 * которые вправе менять; остальные выбранные id идут в журнал ошибок операции.
 */
export function taskWritePredicate(
  ctx: TaskScopeRole,
  owner: RawBuilder<unknown> = sql.ref('task.owner_id'),
): RawBuilder<SqlBool> {
  if (!can(ctx.permissions, 'tasks', 'view')) return sql<SqlBool>`false`
  const { read, write } = ctx.permissions.scopes.tasks
  return sql<SqlBool>`(${ownerInScope(owner, read, ctx.viewer)} and ${ownerInScope(owner, write, ctx.viewer)})`
}

/**
 * Задача, уже прочитанная из базы, в охвате: `read` — видна; `write` — видна и её можно менять
 * или удалять (охват записи). Для ответа «нет такой задачи» (404) или «нельзя» (403) вызывающий
 * проверяет `read`, потом `write`, как сделки (merge/deal-core.ts).
 */
export function taskInScope(
  ctx: TaskScopeRole,
  task: { owner_id: string },
  access: TaskAccess,
): boolean {
  if (!can(ctx.permissions, 'tasks', 'view')) return false
  const { read, write } = ctx.permissions.scopes.tasks
  if (!ownerCovered(task.owner_id, read, ctx.viewer)) return false
  return access === 'read' || ownerCovered(task.owner_id, write, ctx.viewer)
}

/**
 * Может ли роль назначать ответственного задачи (при создании и передаче): ответственным можно
 * назначить любого действующего участника проекта, как в Pipedrive (тикет crm-tasks/14, решение
 * владельца 2026-12-03; ключ API — так же). Охват записи задач на выбор ответственного не влияет:
 * он решает, какую задачу можно передать (taskInScope, 'write'), — переданная коллеге задача
 * может уйти из охвата того, кто её передал. Участник ли новый ответственный и не отключён ли —
 * проверяет вызывающий (store.ts, checkTaskOwner).
 */
export function taskOwnerAllowed(ctx: Pick<TaskScopeRole, 'permissions'>): boolean {
  return can(ctx.permissions, 'tasks', 'view')
}

/**
 * Можно ли привязать задачу к сделке `dealId`: у роли есть «сделки: смотреть», сделка проекта
 * не в корзине и не слита, и она в охвате сделок — чтения и записи, как привязка контакта к
 * сделке (deals/deals.ts, liveContact): привязка меняет сделку (её метку следующей задачи и
 * ленту). Сделку общей очереди можно (её видит и меняет каждый с правом на сделки,
 * deals/scope.ts), сделку воронки, закрытой роли, — нет. Ответ один — «нельзя» — и для чужой, и для несуществующей сделки: он не выдаёт,
 * есть ли сделка вне охвата.
 *
 * Строка сделки блокируется FOR SHARE до конца транзакции: удаление сделки (FOR UPDATE)
 * подождёт, и задача не привяжется к сделке, которую в этот момент удаляют.
 */
export async function taskDealLinkAllowed(ctx: TaskScopeContext, dealId: string): Promise<boolean> {
  if (!UUID.test(dealId) || !can(ctx.permissions, 'deals', 'view')) return false
  const { read, write } = ctx.permissions.scopes.deals
  const row = await ctx.db
    .selectFrom('deal')
    .select('deal.id')
    .where('deal.id', '=', dealId)
    .where('deal.deleted_at', 'is', null)
    .where('deal.merged_into_id', 'is', null)
    .where(dealInScope(dealColumns(), read, ctx.viewer))
    .where(dealInScope(dealColumns(), write, ctx.viewer))
    .forShare()
    .executeTakeFirst()
  return row !== undefined
}
