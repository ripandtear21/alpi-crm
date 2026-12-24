import { randomBytes, randomUUID } from 'node:crypto'
import type { Database } from '@alpi/db'
import {
  can,
  type MemberListEntry,
  type MemberSummary,
  type MembersErrorCode,
  type ProjectAuditAction,
  parseRolePermissions,
  type RolePermissions,
  type RolesErrorCode,
} from '@alpi/shared'
import { APIError } from 'better-auth/api'
import { type Kysely, sql } from 'kysely'
import { type AuditEvent, audit } from '../audit/record.ts'
import type { Auth } from '../auth/auth.ts'
import { type FieldGroupRef, loadFieldGroupRefs } from '../fields/access.ts'
import type { MemberAccess } from '../roles/access.ts'
import { effectivePermissions, loadMemberAccess } from '../roles/access.ts'
import {
  checkAssignment,
  checkMemberChange,
  checkTeamChange,
  type GuardFailure,
  type GuardTarget,
} from '../roles/guard.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import { lockActiveMember } from './active-member.ts'

// Все изменения участников проекта — здесь (тикет crm-foundation/06): добавить существующего
// пользователя, завести нового с временным паролем, назначить роль и команду, флаг «принимает
// новые сделки», отключить и включить участие. Маршруты (members.ts, teams/teams.ts) только
// разбирают запрос и зовут функции отсюда. Каждое изменение пишется в журнал проекта
// (audit/record.ts, тикет 07) той же транзакцией проекта: не записалось в журнал — откатилось и
// действие (ответ 500).
//
// Каждая функция: блокирует строку участия цели, проверяет правила guard.ts (кто кого может
// менять), пишет в точке сохранения. Правила, не зависящие от того, кто меняет (тимлид в своей
// команде, тимлид не отключён, последний администратор), держит база
// (packages/db/migrations/0004_roles.ts, 0006_teams.ts, 0076_team_without_lead.ts); её отказы
// становятся 409.
//
// Порядок блокировок у всех: учётная запись, роль, команда, участники по id (lockTarget).

/** Тот, кто меняет: роль в текущем проекте и id учётной записи. */
export interface MemberActor extends MemberAccess {
  userId: string
}

/** Транзакция проекта, проект и тот, кто меняет. */
export interface MemberContext {
  db: Kysely<Database>
  projectId: string
  actor: MemberActor
  /** Адрес клиента для журнала; null — не определён. */
  ip: string | null
}

/** Группы полей проекта для проверки прав guard.ts; администратору проверка не нужна. */
function guardGroups(ctx: MemberContext): Promise<FieldGroupRef[]> {
  return ctx.actor.isAdmin ? Promise.resolve([]) : loadFieldGroupRefs(ctx.db)
}

/** Запись в журнал проекта от имени того, кто меняет, в транзакции проекта. */
export function record(
  ctx: MemberContext,
  event: Omit<AuditEvent<ProjectAuditAction>, 'actorId' | 'ip'>,
): Promise<void> {
  return audit.record(ctx.db, ctx.projectId, { ...event, actorId: ctx.actor.userId, ip: ctx.ip })
}

/** Название команды для журнала; null — без команды. */
export async function teamName(
  db: Kysely<Database>,
  teamId: string | null,
): Promise<string | null> {
  if (teamId === null) return null
  const row = await db.selectFrom('team').select('name').where('id', '=', teamId).executeTakeFirst()
  return row?.name ?? null
}

/** Смена команды участника в журнал: было → стало (id и название). */
export async function recordTeamChange(
  ctx: MemberContext,
  userId: string,
  from: string | null,
  to: string | null,
): Promise<void> {
  if (from === to) return
  await record(ctx, {
    action: 'member.team_changed',
    entity: { type: 'user', id: userId },
    details: {
      before: { teamId: from, teamName: await teamName(ctx.db, from) },
      after: { teamId: to, teamName: await teamName(ctx.db, to) },
    },
  })
}

export type MemberErrorCode = RolesErrorCode | MembersErrorCode | GuardFailure

export type Outcome<T> =
  | { ok: true; value: T }
  | {
      ok: false
      status: 400 | 403 | 404 | 409
      code: MemberErrorCode
      /** Подробности отказа в ответе (`details`), например какое поле не годится. */
      details?: Record<string, unknown>
    }

export const ok = <T>(value: T): Outcome<T> => ({ ok: true, value })
export const refuse = (
  status: 400 | 403 | 404 | 409,
  code: MemberErrorCode,
  details?: Record<string, unknown>,
) => ({ ok: false, status, code, ...(details === undefined ? {} : { details }) }) as const

/** Наибольшие длины: email — RFC 5321, имя — с запасом для ФИО. */
const MAX_EMAIL_LENGTH = 254
const MAX_NAME_LENGTH = 100
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** SQLSTATE: стандартные PostgreSQL и свои — из триггеров 0004_roles и 0006_teams. */
const UNIQUE_VIOLATION = '23505'
const FOREIGN_KEY_VIOLATION = '23503'
export const LAST_ADMIN = 'AR002'
const TEAM_LEAD_DISABLED = 'TM001'

/** Права участника без роли: у нового участника прав ещё нет. */
function noPermissions(): RolePermissions {
  const parsed = parseRolePermissions({})
  if (!parsed.ok) throw new Error('пустые права не прошли проверку каталога')
  return parsed.permissions
}

/**
 * Ответ на отказ базы; другие ошибки пробрасываются (500). Имена ограничений — из
 * migrations/0001_project_isolation.ts и 0006_teams.ts.
 */
export function dbRefusal(error: unknown): Outcome<never> {
  const constraint = (error as { constraint?: unknown }).constraint
  switch (sqlState(error)) {
    case LAST_ADMIN:
      return refuse(409, 'LAST_ADMIN')
    case TEAM_LEAD_DISABLED:
      return refuse(409, 'TEAM_LEAD_DISABLED')
    case FOREIGN_KEY_VIOLATION:
      if (constraint === 'team_lead_in_team') return refuse(409, 'MEMBER_IS_TEAM_LEAD')
      if (constraint === 'project_member_team_fkey') return refuse(404, 'TEAM_NOT_FOUND')
      break
    case UNIQUE_VIOLATION:
      if (constraint === 'team_project_id_name_key') return refuse(409, 'TEAM_NAME_TAKEN')
      if (constraint === 'team_project_id_lead_user_id_key') return refuse(409, 'LEADS_OTHER_TEAM')
      if (constraint === 'project_member_project_id_user_id_key') {
        return refuse(409, 'MEMBER_EXISTS')
      }
      break
  }
  throw error
}

/**
 * Отложенная проверка «тимлид состоит в своей команде» — сейчас, а не в конце транзакции:
 * внутри точки сохранения её отказ откатывается и становится 409, а не 500 при фиксации.
 */
export async function checkTeamLeads(db: Kysely<Database>): Promise<void> {
  await sql`set constraints team_lead_in_team immediate`.execute(db)
  await sql`set constraints team_lead_in_team deferred`.execute(db)
}

/**
 * Есть ли у учётной записи (`userIdColumn` — колонка с id `"user"`) строка `account`, то есть
 * пароль. Нет — учётную запись завела синхронизация с Pipedrive, и в CRM она ни разу не входила:
 * все другие пути (Better Auth, createMember, create-owner) создают её сразу с паролем.
 */
function hasPassword(userIdColumn: string) {
  return sql<boolean>`exists (select 1 from account where account.user_id = ${sql.ref(userIdColumn)})`
}

/** Учётная запись, заблокированная до конца транзакции (lockAccount). */
export interface LockedAccount {
  id: string
  banned: boolean
  banReason: string | null
  hasPassword: boolean
  /** Временный пароль ещё не сменён (`must_change_password`). */
  mustChangePassword: boolean
  /** Роль плагина admin Better Auth (роли через запятую; `isSystemOwner`). */
  role: string | null
}

/**
 * Блокирует строку `"user"` (по id или по нормализованному email) до конца транзакции и уже после
 * блокировки отдельным запросом читает блокировку учётной записи, наличие пароля и
 * `must_change_password`; null — нет такой учётной записи.
 *
 * Режим — `FOR NO KEY UPDATE`, а не `FOR UPDATE`: он не конфликтует с `FOR KEY SHARE`, который
 * берёт каждая вставка со ссылкой на `"user"` (журнал — actor_id, сессия, disabled_by). С `FOR
 * UPDATE` запись синхронизации, державшая строку администратора, и выдача пароля этим
 * администратором (журнал ждёт его строку) взаимно блокировались — 40P01. Друг с другом
 * выдача пароля, upsertUser и ensureMember по-прежнему идут по очереди.
 *
 * Отдельным запросом — потому что в READ COMMITTED подзапрос в том же `SELECT … FOR UPDATE`
 * видит снимок до ожидания блокировки: строку `account`, которую вставила транзакция, державшая
 * блокировку, он не увидит (две выдачи временного пароля; блокировка синхронизацией учётной
 * записи, которой только что выдали пароль). Порядок блокировок у всех, кто меняет пароль,
 * блокировку или участие учётной записи (issueTemporaryPassword, pipedrive-sync/users.ts):
 * сначала `"user"`, потом строки участия — без взаимоблокировки.
 */
export async function lockAccount(
  db: Kysely<Database>,
  by: { id: string } | { email: string },
): Promise<LockedAccount | null> {
  const locked = await db
    .selectFrom('user')
    .select('id')
    .where((eb) =>
      'id' in by ? eb('id', '=', by.id) : eb(sql<string>`lower(email)`, '=', by.email),
    )
    .forNoKeyUpdate()
    .executeTakeFirst()
  if (!locked) return null
  const row = await db
    .selectFrom('user as u')
    .select([
      'u.banned',
      'u.ban_reason',
      'u.must_change_password',
      'u.role',
      hasPassword('u.id').as('has_password'),
    ])
    .where('u.id', '=', locked.id)
    .executeTakeFirstOrThrow()
  return {
    id: locked.id,
    banned: row.banned,
    banReason: row.ban_reason,
    hasPassword: Boolean(row.has_password),
    mustChangePassword: row.must_change_password,
    role: row.role,
  }
}

/**
 * Участники проекта (или один — `userId`): по имени, затем по email. `hasPassword` — есть ли у
 * учётной записи строка `account` (нет — перенесена из Pipedrive и ни разу не входила).
 */
export async function listMembers(
  db: Kysely<Database>,
  userId?: string,
): Promise<MemberListEntry[]> {
  let query = db
    .selectFrom('project_member as m')
    .innerJoin('user as u', 'u.id', 'm.user_id')
    .select([
      'm.user_id',
      'u.email',
      'u.name',
      'm.role_id',
      'm.team_id',
      'm.accepts_new_deals',
      'm.disabled_at',
      hasPassword('m.user_id').as('has_password'),
    ])
    .orderBy('u.name')
    .orderBy('u.email')
  if (userId !== undefined) query = query.where('m.user_id', '=', userId)
  const rows = await query.execute()
  return rows.map((row) => ({
    userId: row.user_id,
    email: row.email,
    name: row.name,
    roleId: row.role_id,
    teamId: row.team_id,
    acceptsNewDeals: row.accepts_new_deals,
    disabled: row.disabled_at !== null,
    hasPassword: Boolean(row.has_password),
  }))
}

async function memberSummary(db: Kysely<Database>, userId: string): Promise<MemberListEntry> {
  const [member] = await listMembers(db, userId)
  if (!member) throw new Error('участник пропал в той же транзакции')
  return member
}

/** Участник, которого меняют: роль, команда, отключён ли. */
export interface LockedMember extends GuardTarget {
  roleId: string
  roleName: string
  teamId: string | null
  disabled: boolean
}

/** Строка участия `userId` текущего проекта, заблокированная до конца транзакции; null — нет. */
export async function lockMember(
  db: Kysely<Database>,
  projectId: string,
  userId: string,
): Promise<LockedMember | null> {
  const row = await db
    .selectFrom('project_member as m')
    .innerJoin('role as r', (join) =>
      join.onRef('r.id', '=', 'm.role_id').onRef('r.project_id', '=', 'm.project_id'),
    )
    .select([
      'm.user_id',
      'm.team_id',
      'm.disabled_at',
      'r.id',
      'r.name',
      'r.is_admin',
      'r.permissions',
    ])
    .where('m.project_id', '=', projectId)
    .where('m.user_id', '=', userId)
    .forUpdate('m')
    .executeTakeFirst()
  if (!row) return null
  return {
    userId: row.user_id,
    roleId: row.id,
    roleName: row.name,
    roleIsAdmin: row.is_admin,
    permissions: effectivePermissions(row),
    teamId: row.team_id,
    disabled: row.disabled_at !== null,
  }
}

/**
 * lockMember для того, кого меняют, вместе со строкой того, кто меняет: её запрос всё равно
 * заблокирует перед фиксацией (middleware/project-context.ts, stillMember). Обе — здесь и по
 * порядку id: иначе два администратора, меняющие друг друга, ждали бы друг друга.
 */
export async function lockTarget(ctx: MemberContext, userId: string): Promise<LockedMember | null> {
  const actorId = ctx.actor.userId
  if (actorId < userId) await lockActiveMember(ctx.db, actorId)
  const target = await lockMember(ctx.db, ctx.projectId, userId)
  if (actorId > userId) await lockActiveMember(ctx.db, actorId)
  return target
}

/** Команда, которую ведёт `userId`; null — не тимлид. */
export async function ledTeam(db: Kysely<Database>, userId: string): Promise<string | null> {
  const row = await db
    .selectFrom('team')
    .select('id')
    .where('lead_user_id', '=', userId)
    .executeTakeFirst()
  return row?.id ?? null
}

/**
 * Блокирует команду, которую ведёт `userId`, до его строки участия: отключение снимает его с
 * команды (триггер 0076_team_without_lead), а правка и удаление команды (teams/teams.ts) берут
 * блокировки в этом же порядке — команда, потом участник. null — не тимлид.
 */
export async function lockLedTeam(
  db: Kysely<Database>,
  userId: string,
): Promise<{ id: string; name: string } | null> {
  const row = await db
    .selectFrom('team')
    .select(['id', 'name'])
    .where('lead_user_id', '=', userId)
    .forUpdate()
    .executeTakeFirst()
  return row ?? null
}

async function teamExists(db: Kysely<Database>, teamId: string): Promise<boolean> {
  const row = await db.selectFrom('team').select('id').where('id', '=', teamId).executeTakeFirst()
  return row !== undefined
}

/** `lock` — роль не изменят и не удалят до конца транзакции (roles/roles.ts, FOR UPDATE). */
async function loadRole(db: Kysely<Database>, roleId: string, lock = false) {
  const query = db
    .selectFrom('role')
    .select(['id', 'name', 'is_admin', 'permissions'])
    .where('id', '=', roleId)
  const role = await (lock ? query.forKeyShare() : query).executeTakeFirst()
  return role
    ? { name: role.name, isAdmin: role.is_admin, permissions: effectivePermissions(role) }
    : null
}

/** Перевод участника в команду (null — из команды) без проверок: их делает вызывающий. */
export async function putIntoTeam(
  ctx: MemberContext,
  userId: string,
  teamId: string | null,
): Promise<void> {
  await ctx.db
    .updateTable('project_member')
    .set({ team_id: teamId, updated_at: sql`now()` })
    .where('project_id', '=', ctx.projectId)
    .where('user_id', '=', userId)
    .execute()
}

/** Назначить участнику роль. */
export async function assignRole(
  ctx: MemberContext,
  userId: string,
  roleId: string,
): Promise<Outcome<MemberSummary>> {
  const role = await loadRole(ctx.db, roleId, true)
  if (!role) return refuse(404, 'ROLE_NOT_FOUND')
  const target = await lockTarget(ctx, userId)
  if (!target) return refuse(404, 'MEMBER_NOT_FOUND')
  const failure = checkAssignment(ctx.actor, target, role, await guardGroups(ctx))
  if (failure) return refuse(403, failure)
  try {
    await inSavepoint(ctx.db, () =>
      ctx.db
        .updateTable('project_member')
        .set({ role_id: roleId, updated_at: sql`now()` })
        .where('project_id', '=', ctx.projectId)
        .where('user_id', '=', userId)
        .execute(),
    )
  } catch (error) {
    return dbRefusal(error)
  }
  if (target.roleId !== roleId) {
    await record(ctx, {
      action: 'member.role_changed',
      entity: { type: 'user', id: userId },
      details: {
        before: { roleId: target.roleId, roleName: target.roleName },
        after: { roleId, roleName: role.name },
      },
    })
  }
  return ok(await memberSummary(ctx.db, userId))
}

export interface NewMemberInput {
  roleId: string
  teamId: string | null
}

/**
 * Проверки до добавления участника: роль и команда есть в проекте, тот, кто добавляет, может
 * выдать эту роль и привести участника в эту команду. `userId` — id будущего участника
 * (пусто, пока учётной записи нет).
 */
async function checkNewMember(
  ctx: MemberContext,
  userId: string,
  input: NewMemberInput,
): Promise<Outcome<null>> {
  const role = await loadRole(ctx.db, input.roleId)
  if (!role) return refuse(404, 'ROLE_NOT_FOUND')
  if (input.teamId !== null && !(await teamExists(ctx.db, input.teamId))) {
    return refuse(404, 'TEAM_NOT_FOUND')
  }
  const target = { userId, roleIsAdmin: false, permissions: noPermissions() }
  // Команду новому участнику выбирает только администратор (guard.ts, правило (д)): иначе
  // не-администратор завёл бы учётную запись, пароль которой знает, сразу в чужую команду.
  const failure =
    checkAssignment(ctx.actor, target, role, await guardGroups(ctx)) ??
    (input.teamId === null ? null : checkTeamChange(ctx.actor))
  if (failure) return refuse(403, failure)
  return ok(null)
}

async function insertMember(
  ctx: MemberContext,
  userId: string,
  input: NewMemberInput,
  action: 'member.added' | 'member.created',
): Promise<Outcome<MemberSummary>> {
  try {
    await inSavepoint(ctx.db, () =>
      ctx.db
        .insertInto('project_member')
        .values({
          project_id: ctx.projectId,
          user_id: userId,
          role_id: input.roleId,
          team_id: input.teamId,
          created_by: ctx.actor.userId,
        })
        .execute(),
    )
  } catch (error) {
    return dbRefusal(error)
  }
  const role = await loadRole(ctx.db, input.roleId)
  // Временный пароль в журнал не попадает: только роль и команда.
  await record(ctx, {
    action,
    entity: { type: 'user', id: userId },
    details: {
      after: {
        roleId: input.roleId,
        roleName: role?.name ?? null,
        teamId: input.teamId,
        teamName: await teamName(ctx.db, input.teamId),
      },
    },
  })
  return ok(await memberSummary(ctx.db, userId))
}

/** Разбор email: обрезанный, в нижнем регистре (так его хранит Better Auth); null — не email. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= MAX_EMAIL_LENGTH && EMAIL.test(email) ? email : null
}

/** Разбор имени: обрезанное, непустое, не длиннее предела; null — не подходит. */
export function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return name.length > 0 && name.length <= MAX_NAME_LENGTH ? name : null
}

async function userIdByEmail(db: Kysely<Database>, email: string): Promise<string | null> {
  const row = await db
    .selectFrom('user')
    .select('id')
    .where(sql`lower(email)`, '=', email)
    .executeTakeFirst()
  return row?.id ?? null
}

/** Добавить в проект существующую учётную запись по email. */
export async function addExistingMember(
  ctx: MemberContext,
  email: string,
  input: NewMemberInput,
): Promise<Outcome<MemberSummary>> {
  const userId = await userIdByEmail(ctx.db, email)
  if (!userId) return refuse(404, 'USER_NOT_FOUND')
  const existing = await ctx.db
    .selectFrom('project_member')
    .select('id')
    .where('user_id', '=', userId)
    .executeTakeFirst()
  if (existing) return refuse(409, 'MEMBER_EXISTS')
  const checked = await checkNewMember(ctx, userId, input)
  if (!checked.ok) return checked
  return insertMember(ctx, userId, input, 'member.added')
}

/** Временный пароль: 16 символов base64url (96 бит), длиннее минимума MIN_PASSWORD_LENGTH. */
function temporaryPassword(): string {
  return randomBytes(12).toString('base64url')
}

/**
 * Завести учётную запись с временным паролем и добавить её в проект. Учётную запись создаёт
 * Better Auth вызовом на сервере (без сессии и без прав владельца системы: тот, кто добавляет, —
 * администратор проекта или держатель права «пользователи и роли»), с ролью вне проектов по
 * умолчанию — не владелец системы. Пароль возвращается один раз и нигде не пишется в открытом
 * виде; флаг must_change_password заставляет сменить его при первом входе.
 *
 * shortcut: учётную запись Better Auth создаёт своим подключением, вне транзакции проекта; если
 * участие потом не запишется (сбой базы между двумя шагами), останется учётная запись без
 * проекта с паролем, которого никто не видел — её можно добавить как существующую, но пароль
 * придётся сбросить владельцу системы. Переделать, когда появится сброс пароля администратором.
 */
export async function createMember(
  ctx: MemberContext,
  auth: Auth,
  account: { email: string; name: string },
  input: NewMemberInput,
): Promise<Outcome<{ member: MemberSummary; temporaryPassword: string }>> {
  // Сначала права: отказ не зависит от того, занят ли email.
  const checked = await checkNewMember(ctx, '', input)
  if (!checked.ok) return checked
  if (await userIdByEmail(ctx.db, account.email)) return refuse(409, 'EMAIL_TAKEN')
  const password = temporaryPassword()
  let userId: string
  try {
    // Флаг смены пароля — в той же вставке строки "user": серверный вызов передаёт data в
    // адаптер как есть (поле с input: false режет только разбор тела HTTP-запроса). Учётной
    // записи без флага с временным паролем не бывает ни на миг. Тест проверяет флаг в базе.
    const { user } = await auth.api.createUser({
      body: {
        email: account.email,
        name: account.name,
        password,
        data: { mustChangePassword: true },
      },
    })
    userId = user.id
  } catch (error) {
    // Учётную запись с этим email успели создать между проверкой и созданием.
    if (error instanceof APIError && error.body?.code === 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL') {
      return refuse(409, 'EMAIL_TAKEN')
    }
    throw error
  }
  const added = await insertMember(ctx, userId, input, 'member.created')
  if (!added.ok) return added
  return ok({ member: added.value, temporaryPassword: password })
}

/**
 * Переключает проект транзакции (`app.project_id`): RLS показывает строки этого проекта; пустая
 * строка — проект снят, строки проектов не видны.
 */
export async function setTransactionProject(
  db: Kysely<Database>,
  projectId: string,
): Promise<void> {
  await sql`select set_config('app.project_id', ${projectId}, true)`.execute(db)
}

/**
 * Может ли тот, кто меняет, выдать пароль учётной записи `userId` с точки зрения других
 * проектов: учётная запись общая для всех проектов (ADR 0001), и пароль открывает каждый из них.
 * В каждом другом проекте, где у пользователя есть участие (включённое или отключённое: его
 * могут включить позже), у выдающего должно быть включённое участие с правом «пользователи и
 * роли: изменять» и правилами guard.ts над этим участником (не администратор, не шире своих
 * прав). Иначе — true (отказ).
 *
 * Строки чужих проектов транзакции не видны (RLS по app.project_id), поэтому проверка по очереди
 * переключает проект транзакции на каждый другой проект — как withProject, только внутри той же
 * транзакции, — и после проверки возвращает текущий. Ошибка по дороге откатывает всю транзакцию
 * запроса (ответ 500), так что переключённый проект дальше не используется.
 */
async function deniedInOtherProjects(ctx: MemberContext, userId: string): Promise<boolean> {
  const projects = await ctx.db
    .selectFrom('project')
    .select('id')
    .where('id', '<>', ctx.projectId)
    .orderBy('id')
    .execute()
  let denied = false
  for (const { id } of projects) {
    await setTransactionProject(ctx.db, id)
    const target = await lockMember(ctx.db, id, userId)
    if (!target) continue
    const actor = await loadMemberAccess(ctx.db, ctx.actor.userId)
    if (!actor || !can(actor.permissions, 'users_roles', 'edit')) {
      denied = true
      break
    }
    const groups = actor.isAdmin ? [] : await loadFieldGroupRefs(ctx.db)
    if (checkMemberChange({ ...actor, userId: ctx.actor.userId }, target, groups) !== null) {
      denied = true
      break
    }
  }
  if (projects.length > 0) await setTransactionProject(ctx.db, ctx.projectId)
  return denied
}

/**
 * Временный пароль участнику, у учётной записи которого пароля нет — перенесённому из Pipedrive
 * (тикет crm-pipedrive-sync/06): менеджер может заранее посмотреть CRM, пока проект — зеркало.
 * Только включённому участнику этого проекта (иначе 404), по правилам guard.ts (как изменение
 * участника), только без строки `account` (иначе 409 MEMBER_HAS_PASSWORD), только незаблокированной
 * учётной записи (иначе 409 MEMBER_BANNED) и только если в других проектах пользователя у
 * выдающего те же права над ним (иначе 403 MEMBER_IN_OTHER_PROJECTS).
 *
 * Пароль — как у createMember: случайный, с must_change_password; хэш — функцией Better Auth,
 * строка `account` и флаг пишутся в транзакции проекта вместе с журналом (без пароля).
 */
export async function issueTemporaryPassword(
  ctx: MemberContext,
  auth: Auth,
  userId: string,
): Promise<Outcome<{ member: MemberSummary; temporaryPassword: string }>> {
  // Сначала учётная запись: так две выдачи из разных проектов, блокировка синхронизацией и новое
  // участие синхронизации (pipedrive-sync/users.ts) идут по очереди, а не крест-накрест через
  // строки участия; пароль и блокировку lockAccount читает уже после блокировки.
  const account = await lockAccount(ctx.db, { id: userId })
  const target = account ? await lockTarget(ctx, userId) : null
  if (!account || !target || target.disabled) return refuse(404, 'MEMBER_NOT_FOUND')
  const failure = checkMemberChange(ctx.actor, target, await guardGroups(ctx))
  if (failure) return refuse(403, failure)
  if (account.hasPassword) return refuse(409, 'MEMBER_HAS_PASSWORD')
  // Заблокированной учётной записи (отключён в Pipedrive — блокировка синхронизации, или
  // заблокирован администратором) пароль не выдаётся: войти она не может, а строка `account`
  // лишила бы синхронизацию права снять свою блокировку (pipedrive-sync/users.ts трогает
  // блокировку только у учётной записи без пароля).
  if (account.banned) return refuse(409, 'MEMBER_BANNED')
  if (await deniedInOtherProjects(ctx, userId)) return refuse(403, 'MEMBER_IN_OTHER_PROJECTS')

  const password = temporaryPassword()
  const context = await auth.$context
  await ctx.db
    .insertInto('account')
    .values({
      id: randomUUID(),
      account_id: userId,
      provider_id: 'credential',
      user_id: userId,
      password: await context.password.hash(password),
    })
    .execute()
  await ctx.db
    .updateTable('user')
    .set({ must_change_password: true, updated_at: sql`now()` })
    .where('id', '=', userId)
    .execute()
  // Пароля в журнале нет: только факт выдачи.
  await record(ctx, { action: 'member.password_issued', entity: { type: 'user', id: userId } })
  return ok({ member: await memberSummary(ctx.db, userId), temporaryPassword: password })
}

/** Перевести участника в команду `teamId` (null — вывести из команды). */
export async function setMemberTeam(
  ctx: MemberContext,
  userId: string,
  teamId: string | null,
): Promise<Outcome<MemberSummary>> {
  // Обе команды — новая и та, которую он ведёт, — до строки участия, как у отключения (lockLedTeam)
  // и у правки команды. Без этого строку команды взяла бы проверка ссылки уже после участника.
  await ctx.db
    .selectFrom('team')
    .select('id')
    .where((eb) =>
      eb.or([eb('lead_user_id', '=', userId), ...(teamId === null ? [] : [eb('id', '=', teamId)])]),
    )
    .orderBy('id')
    .forKeyShare()
    .execute()
  const target = await lockTarget(ctx, userId)
  if (!target) return refuse(404, 'MEMBER_NOT_FOUND')
  if (teamId !== null && !(await teamExists(ctx.db, teamId))) return refuse(404, 'TEAM_NOT_FOUND')
  const failure = checkTeamChange(ctx.actor)
  if (failure) return refuse(403, failure)
  if (target.teamId === teamId) return ok(await memberSummary(ctx.db, userId))
  try {
    await inSavepoint(ctx.db, async () => {
      await putIntoTeam(ctx, userId, teamId)
      // Тимлида из его команды не выпускает база (team_lead_in_team) — 409 MEMBER_IS_TEAM_LEAD.
      await checkTeamLeads(ctx.db)
    })
  } catch (error) {
    return dbRefusal(error)
  }
  await recordTeamChange(ctx, userId, target.teamId, teamId)
  return ok(await memberSummary(ctx.db, userId))
}

/** Флаг «принимает новые сделки». */
export async function setAcceptsNewDeals(
  ctx: MemberContext,
  userId: string,
  value: boolean,
): Promise<Outcome<MemberSummary>> {
  const target = await lockTarget(ctx, userId)
  if (!target) return refuse(404, 'MEMBER_NOT_FOUND')
  const failure = checkMemberChange(ctx.actor, target, await guardGroups(ctx))
  if (failure) return refuse(403, failure)
  await ctx.db
    .updateTable('project_member')
    .set({ accepts_new_deals: value, updated_at: sql`now()` })
    .where('project_id', '=', ctx.projectId)
    .where('user_id', '=', userId)
    .execute()
  return ok(await memberSummary(ctx.db, userId))
}

/**
 * Отключить участие: пользователь больше не входит в проект, но остаётся в истории (строки
 * участия и учётные записи не удаляются). Его записи остаются за ним, пока их не передадут
 * (transfer.ts), команда, которую он вёл, — без тимлида. Отказ — последний администратор.
 */
export async function disableMember(
  ctx: MemberContext,
  userId: string,
): Promise<Outcome<MemberSummary>> {
  // Чужую учётную запись не блокируем: сначала — есть ли человек в проекте (строка участия не удаляется).
  const [member] = await listMembers(ctx.db, userId)
  if (!member) return refuse(404, 'MEMBER_NOT_FOUND')
  await lockAccount(ctx.db, { id: userId })
  const team = await lockLedTeam(ctx.db, userId)
  const target = await lockTarget(ctx, userId)
  if (!target) return refuse(404, 'MEMBER_NOT_FOUND')
  const failure = checkMemberChange(ctx.actor, target, await guardGroups(ctx))
  if (failure) return refuse(403, failure)
  if (target.disabled) return ok(await memberSummary(ctx.db, userId))
  try {
    await inSavepoint(ctx.db, () =>
      ctx.db
        .updateTable('project_member')
        .set({
          disabled_at: sql`now()`,
          disabled_by: ctx.actor.userId,
          updated_at: sql`now()`,
        })
        .where('project_id', '=', ctx.projectId)
        .where('user_id', '=', userId)
        .execute(),
    )
  } catch (error) {
    // Последний администратор (AR002) — отказ базы.
    return dbRefusal(error)
  }
  await sql`
    delete from session where user_id = ${userId}
      and not exists (select 1 from public.user_projects(${userId}))
  `.execute(ctx.db)
  await record(ctx, {
    action: 'member.disabled',
    entity: { type: 'user', id: userId },
    ...(team ? { details: { ledTeam: team } } : {}),
  })
  return ok(await memberSummary(ctx.db, userId))
}

/** Включить отключённое участие. */
export async function enableMember(
  ctx: MemberContext,
  userId: string,
): Promise<Outcome<MemberSummary>> {
  const target = await lockTarget(ctx, userId)
  if (!target) return refuse(404, 'MEMBER_NOT_FOUND')
  const failure = checkMemberChange(ctx.actor, target, await guardGroups(ctx))
  if (failure) return refuse(403, failure)
  if (!target.disabled) return ok(await memberSummary(ctx.db, userId))
  await ctx.db
    .updateTable('project_member')
    .set({ disabled_at: null, disabled_by: null, updated_at: sql`now()` })
    .where('project_id', '=', ctx.projectId)
    .where('user_id', '=', userId)
    .execute()
  await record(ctx, { action: 'member.enabled', entity: { type: 'user', id: userId } })
  return ok(await memberSummary(ctx.db, userId))
}
