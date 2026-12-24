import {
  ACTIONS,
  fieldGroupAccess,
  fieldGroupAccessRank,
  type PipelineAccess,
  RESOURCES,
  type RolePermissions,
  SCOPED_RESOURCES,
  SCOPES,
  type Scope,
  STANDALONE_PERMISSIONS,
} from '@alpi/shared'
import type { FieldGroupRef } from '../fields/access.ts'
import type { MemberAccess } from './access.ts'

// Кто какие роли может выдавать (решение без владельца, тикет crm-foundation/05 — подтвердить).
// Право «пользователи и роли» само по себе не должно давать захвата проекта:
//   (а) роль администратора назначает, а роль участника-администратора меняет или снимает
//       только администратор проекта;
//   (б) не-администратор, создавая, меняя или назначая роль, не выдаёт прав, которых нет у него
//       самого: действий, более широкого охвата, отдельных прав, доступа к группе полей выше
//       своего (`edit` > `read` > `hidden`, тикет crm-fields/03), воронок, закрытых ему самому
//       (тикет crm-build/33);
//   (в) не-администратор не меняет свою роль участника и не правит роль, назначенную ему;
//   (г) роль участника, у которого прав больше, чем у действующего пользователя, меняет или
//       снимает только администратор; то же для участия такого участника — команды, приёма
//       сделок, отключения (решение владельца 2026-11-04, тикет crm-foundation/06);
//   (д) команды и их состав меняет только администратор (checkTeamChange);
//   (е) вход участника — сброс, email, временный пароль — меняет только администратор
//       (checkSignInChange).
//
// Проверка — здесь, в коде API, а не в триггере: правила зависят от того, кто делает
// изменение, а база этого не знает (подключение одно на всё приложение, пользователь —
// в сессии API). Все пути записи ролей и участников ролью приложения — маршруты
// apps/api/src/roles/roles.ts, и каждый зовёт функцию отсюда. Правила, не зависящие от
// пользователя (роль администратора неизменна, последний администратор), держит база
// (migrations/0004_roles.ts).

export type GuardFailure =
  /** Действие доступно только администратору проекта. */
  | 'ADMIN_ONLY'
  /** Роль даёт права, которых нет у того, кто её выдаёт. */
  | 'EXCEEDS_OWN_PERMISSIONS'
  /** Не-администратор трогает свою роль. */
  | 'OWN_ROLE'
  /** У участника прав больше, чем у того, кто меняет его роль или участие (г). */
  | 'TARGET_EXCEEDS_OWN_PERMISSIONS'
  /** Не-администратор меняет своё участие. */
  | 'OWN_MEMBERSHIP'
  /** Команды и их состав меняет только администратор проекта (д). */
  | 'TEAMS_ADMIN_ONLY'
  /** Вход участника меняет только администратор проекта (е). */
  | 'SIGN_IN_ADMIN_ONLY'

const scopeRank = (scope: Scope) => SCOPES.indexOf(scope)

/**
 * Не выдаёт ли изменение `before → after` прав сверх прав `actor`. Проверяется только то, что
 * добавляется: права, которые у роли уже были, не-администратор может оставить (например,
 * переименовать роль «керівник», у которой прав больше, чем у него) или убрать.
 * `before` null — новая роль.
 *
 * Доступ к группам полей сравнивается по каждой группе проекта `groups`, а не только по
 * записям: доступ группы без записи следует из действий роли, и роль без записей с правом
 * изменять сделки получила бы «изменять» на группу, которая у самого `actor` — «только
 * чтение».
 */
export function grantsBeyondOwn(
  actor: RolePermissions,
  before: RolePermissions | null,
  after: RolePermissions,
  groups: readonly FieldGroupRef[],
): boolean {
  for (const group of groups) {
    const next = fieldGroupAccessRank(fieldGroupAccess(after, group))
    const raised = before === null || next > fieldGroupAccessRank(fieldGroupAccess(before, group))
    if (raised && next > fieldGroupAccessRank(fieldGroupAccess(actor, group))) return true
  }
  for (const resource of RESOURCES) {
    for (const action of ACTIONS) {
      const added =
        after.actions[resource].includes(action) && !before?.actions[resource].includes(action)
      if (added && !actor.actions[resource].includes(action)) return true
    }
  }
  for (const resource of SCOPED_RESOURCES) {
    for (const kind of ['read', 'write'] as const) {
      const next = scopeRank(after.scopes[resource][kind])
      const widened = before === null || next > scopeRank(before.scopes[resource][kind])
      if (widened && next > scopeRank(actor.scopes[resource][kind])) return true
    }
  }
  for (const permission of STANDALONE_PERMISSIONS) {
    const added = after.standalone.includes(permission) && !before?.standalone.includes(permission)
    if (added && !actor.standalone.includes(permission)) return true
  }
  return opensPipelines(actor.pipelines, before?.pipelines ?? [], after.pipelines)
}

/** Открывает ли `before → after` воронку, закрытую самому `actor` (тикет crm-build/33). */
function opensPipelines(actor: PipelineAccess, before: PipelineAccess, after: PipelineAccess) {
  if (actor === 'all' || before === 'all') return false
  if (after === 'all') return true
  return after.some((id) => !before.includes(id) && !actor.includes(id))
}

/** Создание роли; `groups` — группы полей проекта. */
export function checkRoleCreate(
  actor: MemberAccess,
  after: RolePermissions,
  groups: readonly FieldGroupRef[],
): GuardFailure | null {
  if (actor.isAdmin) return null
  return grantsBeyondOwn(actor.permissions, null, after, groups) ? 'EXCEEDS_OWN_PERMISSIONS' : null
}

/** Изменение роли `role`; `after` — новые права, undefined — права не меняются. */
export function checkRoleEdit(
  actor: MemberAccess,
  role: { id: string; permissions: RolePermissions },
  after: RolePermissions | undefined,
  groups: readonly FieldGroupRef[],
): GuardFailure | null {
  if (actor.isAdmin) return null
  if (role.id === actor.roleId) return 'OWN_ROLE'
  if (after && grantsBeyondOwn(actor.permissions, role.permissions, after, groups)) {
    return 'EXCEEDS_OWN_PERMISSIONS'
  }
  return null
}

/** Участник, чью роль или участие меняют: его нынешняя роль. */
export interface GuardTarget {
  userId: string
  roleIsAdmin: boolean
  permissions: RolePermissions
}

/**
 * Назначение участнику `target` роли `next`. Новый участник (добавление в проект) — `target`
 * с пустыми правами: у него ещё нет роли.
 */
export function checkAssignment(
  actor: MemberAccess & { userId: string },
  target: GuardTarget,
  next: { isAdmin: boolean; permissions: RolePermissions },
  groups: readonly FieldGroupRef[],
): GuardFailure | null {
  if (actor.isAdmin) return null
  if (next.isAdmin || target.roleIsAdmin) return 'ADMIN_ONLY'
  if (target.userId === actor.userId) return 'OWN_ROLE'
  if (grantsBeyondOwn(actor.permissions, null, target.permissions, groups)) {
    return 'TARGET_EXCEEDS_OWN_PERMISSIONS'
  }
  // Назначить роль шире своей — то же, что выдать эти права (б).
  return grantsBeyondOwn(actor.permissions, null, next.permissions, groups)
    ? 'EXCEEDS_OWN_PERMISSIONS'
    : null
}

/**
 * Изменение участия `target` — приём новых сделок, отключение и включение (тикет
 * crm-foundation/06). Правила (а), (в) и (г) распространяются на участие: участие
 * администратора и участника с правами шире своих меняет только администратор, своё участие
 * не-администратор не меняет.
 */
export function checkMemberChange(
  actor: MemberAccess & { userId: string },
  target: GuardTarget,
  groups: readonly FieldGroupRef[],
): GuardFailure | null {
  if (actor.isAdmin) return null
  if (target.roleIsAdmin) return 'ADMIN_ONLY'
  if (target.userId === actor.userId) return 'OWN_MEMBERSHIP'
  if (grantsBeyondOwn(actor.permissions, null, target.permissions, groups)) {
    return 'TARGET_EXCEEDS_OWN_PERMISSIONS'
  }
  return null
}

/**
 * (д) Команды — создание, название, тимлид, удаление, состав (в том числе команда нового
 * участника) — меняет только администратор проекта (решение без владельца, тикет
 * crm-foundation/06, после REJECTED).
 *
 * Почему не точечные правила. Команда задаёт охват «команда» (apps/api/src/roles/scope.ts):
 * кто в какой команде — это кто чьи записи видит. Не-администратор с правом «пользователи и
 * роли» заводит учётные записи и видит их временный пароль, то есть фактически владеет ими:
 * учётную запись можно завести сразу в чужую команду или сделать тимлидом и через неё видеть
 * записи этой команды. Запрет «своя команда» этого не закрывает, запрет «пока пароль временный»
 * снимает сам же создатель, сменив пароль. Вариант «тимлид меняет состав своей команды» —
 * тоже расширение своей видимости. Закрыть весь класс проще одним правилом: структуру команд
 * меняет только администратор, которому и так видно всё. Цена: кадровик без роли
 * администратора команды только смотрит.
 */
export function checkTeamChange(actor: MemberAccess): GuardFailure | null {
  return actor.isAdmin ? null : 'TEAMS_ADMIN_ONLY'
}

/**
 * (е) Вход уже существующего участника — сброс, новый email, временный пароль — меняет только
 * администратор проекта (решение без владельца, тикет crm-build/31, после REJECTED).
 *
 * Причина та же, что у (д): кто получил временный пароль или сменил логин, тот фактически владеет
 * учётной записью и видит то же, что она. Сравнить права (checkMemberChange) мало: у коллеги с тем же
 * охватом «свои» или «команда» записи другие. Новую учётную запись по-прежнему заводит тот, кто вправе
 * завести участника: чужих записей за ней ещё нет.
 */
export function checkSignInChange(actor: MemberAccess): GuardFailure | null {
  return actor.isAdmin ? null : 'SIGN_IN_ADMIN_ONLY'
}
