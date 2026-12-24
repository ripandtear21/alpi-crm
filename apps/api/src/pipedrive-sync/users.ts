import { randomUUID } from 'node:crypto'
import type { Database } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import {
  LAST_ADMIN,
  lockAccount,
  lockLedTeams,
  normalizeEmail,
  normalizeName,
  setTransactionProject,
} from '../members/service.ts'
import type { PipedriveClient } from '../pipedrive-filters/client.ts'
import { isSystemOwner } from '../projects/projects.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import type { PendingIssues } from './issues.ts'
import {
  findLinked,
  link,
  PIPEDRIVE_SOURCE,
  type PipedriveIssue,
  type PipedriveIssueKey,
  raiseIssue,
  resolveIssue,
} from './links.ts'

// Пользователи Pipedrive (тикет crm-pipedrive-sync/06; spec.md, «Запись»; ADR 0008).
//
// - Учётная запись CRM (`"user"`) — общая для всех проектов (ADR 0001) и сопоставляется по
//   email. Уже связанный id остаётся за своей учётной записью, пока email в Pipedrive прежний: в CRM
//   его мог сменить администратор (linkedAccount). Нет такой — синхронизация заводит её без строки
//   `account`: войти нельзя до дня перехода (или до временного пароля администратора,
//   POST /members/:userId/temporary-password).
// - «Создан синхронизацией» = у учётной записи нет строки `account`: все другие пути (Better Auth,
//   createMember, create-owner) создают её сразу с паролем. Только такую учётную запись
//   синхронизация блокирует (`banned`), когда пользователь отключён в Pipedrive, и разблокирует,
//   если блокировка её же; учётную запись, связанную с другим пользователем Pipedrive, не трогает.
//   Существующего участника CRM синхронизация не блокирует. Заблокированной учётной записи
//   временный пароль не выдаётся (409 MEMBER_BANNED), так что строка `account` не появляется
//   у учётной записи с блокировкой синхронизации.
// - Участие в проекте — ensureMember, когда пользователь нужен записи (ответственный, автор), в
//   транзакции записи (withSyncProject). Новое участие — роль «менеджер» проекта; роль, команду и
//   «принимает новые сделки» синхронизация потом не меняет. Учётной записи с несменённым
//   временным паролем новое участие создаётся отключённым, с проблемой MEMBER_NEEDS_REVIEW:
//   доступ решает администратор проекта. Отключение в Pipedrive отключает участие; обратно синхронизация его не включает —
//   это решает администратор.
// - Проход синхронизации (тикет 16, upsertUser с `memberships`): учётная запись, которую
//   синхронизация блокирует или разблокирует, — это и смена состояния пользователя. Отключён —
//   участия во всех проектах зеркала отключаются, без включённых участий удаляются сессии;
//   снова активен — участия, отключённые синхронизацией, включаются обратно. Только при смене и
//   только у учётной записи по ссылке `user` этого id Pipedrive; учётная запись с паролем и
//   администратор системы — проблема USER_KEEPS_ACCESS, доступ решает администратор.
// - Учётную запись (`"user"`) все блокируют первой (FOR NO KEY UPDATE) и читают пароль уже после
//   блокировки (lockAccount, members/service.ts): выдача пароля, блокировка синхронизацией и
//   новое участие идут по очереди.

/** Сущность Pipedrive в проблемах синхронизации. */
const USER_ENTITY = 'user'

/** `ban_reason` блокировки, которую поставила синхронизация: снять её может только она. */
export const SYNC_BAN_REASON = 'pipedrive: пользователь отключён в Pipedrive'

/** Пользователь Pipedrive после разбора ответа `GET /v1/users`. */
export interface PipedriveUser {
  id: number
  /** Нормализованный email (`normalizeEmail`); null — пустой или не email. */
  email: string | null
  name: string
  /** `active_flag`: false — пользователь отключён в Pipedrive. */
  active: boolean
}

/** Пользователь Pipedrive, сопоставленный с учётной записью CRM. */
export interface SyncedUser {
  pipedriveId: number
  /** id учётной записи CRM (`user.id`). */
  userId: string
  /** Email в Pipedrive: его запомнит ссылка `user`. */
  email: string
  active: boolean
  /** Учётную запись завёл этот вызов upsertUser. */
  created: boolean
}

/**
 * Итог ensureMember. `userId` null — пользователя нельзя поставить в запись (проблема блокирующая);
 * `issue` — проблема, которую открывает вызывающий.
 */
export interface EnsuredMember {
  userId: string | null
  issue: PipedriveIssue | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Пользователи Pipedrive: `GET /v1/users` (без страниц — Pipedrive отдаёт всех сразу). */
export async function fetchUsers(client: PipedriveClient): Promise<PipedriveUser[]> {
  const data = await client.get('/users')
  if (!Array.isArray(data)) throw new Error('Pipedrive: ответ /users — не список')
  return data.map((item, index) => {
    const id = isRecord(item) ? item.id : undefined
    if (!isRecord(item) || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      // Без id нельзя ни сопоставить пользователя, ни открыть проблему: громкая ошибка.
      throw new Error(`Pipedrive: у пользователя №${index} в /users нет целого id`)
    }
    const email = normalizeEmail(item.email)
    return {
      id,
      email,
      name: normalizeName(item.name) ?? email ?? `Pipedrive ${id}`,
      active: item.active_flag === true,
    }
  })
}

/** Ссылка `user` в одном из проектов. */
interface UserLink {
  projectId: string
  /** Учётная запись CRM. */
  userId: string
  pipedriveId: string
  /** Email в Pipedrive при последнем сопоставлении, в нижнем регистре; null — неизвестен. */
  email: string | null
}

/**
 * Ссылки `user` id Pipedrive `pipedriveIds` (и учётной записи `userId`) во всех проектах.
 *
 * Ссылки `external_link` живут в проектах (RLS по app.project_id), поэтому транзакция по очереди
 * переключается на каждый проект (как deniedInOtherProjects в members/service.ts), а после
 * проверки снимает проект.
 */
async function userLinks(
  trx: Transaction<Database>,
  pipedriveIds: readonly number[],
  userId?: string,
): Promise<UserLink[]> {
  const projects = await trx.selectFrom('project').select('id').orderBy('id').execute()
  const links: UserLink[] = []
  for (const { id } of projects) {
    await setTransactionProject(trx, id)
    const rows = await trx
      .selectFrom('external_link')
      .select([
        'project_id as projectId',
        'entity_id as userId',
        'external_id as pipedriveId',
        'source_email as email',
      ])
      .where('project_id', '=', id)
      .where('entity_type', '=', USER_ENTITY)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where((eb) => {
        const byId = eb('external_id', 'in', pipedriveIds.map(String))
        return userId === undefined ? byId : eb.or([byId, eb('entity_id', '=', userId)])
      })
      .execute()
    links.push(...rows)
  }
  await setTransactionProject(trx, '')
  return links
}

/**
 * Чья учётная запись у пользователя Pipedrive с адресом `email`, если его id уже связан (`links` —
 * ссылки этого id): undefined — не связан, решает email; null — непонятно чья, `UNKNOWN_USER`.
 *
 * `byEmail` — учётная запись с этим email. Связанный id другому человеку по email не отдаётся (тикет
 * crm-build/31): либо email — у самой связанной записи, либо в Pipedrive он не менялся, а сменил его
 * администратор в CRM. Сменился в Pipedrive — на этом месте может быть уже другой человек.
 */
function linkedAccount(
  links: readonly UserLink[],
  email: string,
  byEmail: string | undefined,
): string | null | undefined {
  if (links.length === 0) return undefined
  const link =
    links.find((item) => item.userId === byEmail) ?? links.find((item) => item.email === email)
  return link?.userId ?? null
}

/** Учётные записи пользователей Pipedrive `users`, как их найдёт upsertUser; ничего не пишет. */
export async function findAccounts(
  trx: Transaction<Database>,
  users: readonly Pick<PipedriveUser, 'id' | 'email'>[],
): Promise<Map<number, string>> {
  const known = users.flatMap(({ id, email }) => (email === null ? [] : [{ id, email }]))
  if (known.length === 0) return new Map()
  const emails = known.map((user) => user.email)
  const accounts = await trx
    .selectFrom('user')
    .select(['id', sql<string>`lower(email)`.as('email')])
    .where(sql<string>`lower(email)`, 'in', emails)
    .execute()
  const byEmail = new Map(accounts.map((account) => [account.email, account.id]))
  const ids = known.map((user) => user.id)
  const links = await userLinks(trx, ids)
  return new Map(
    known.flatMap(({ id, email }) => {
      const own = byEmail.get(email)
      const linksOfId = links.filter((link) => link.pipedriveId === String(id))
      const linked = linkedAccount(linksOfId, email, own)
      const userId = linked === undefined ? own : linked
      return userId ? [[id, userId]] : []
    }),
  )
}

/** Проход синхронизации (загрузка, опрос, сверка — entities.ts), а не отдельный вызов. */
export interface UpsertUserOptions {
  /**
   * Смена состояния пользователя в Pipedrive меняет и участия его учётной записи
   * (`switchMemberships`). Без флага upsertUser участий не трогает: участие заводит и отключает
   * ensureMember, когда пользователь нужен записи (тикет 06).
   */
  memberships?: boolean
}

/**
 * Учётная запись CRM пользователя Pipedrive по email: есть — берётся (имя, email и пароль не
 * меняются), нет — создаётся без пароля. Этот id Pipedrive уже связан — берётся его учётная запись
 * (`linkedAccount`, тикет crm-build/31). Без email или сменился в Pipedrive у связанного id — проблема
 * аккаунта `UNKNOWN_USER` (блокирующая для записей пользователя) и null. Новый активный пользователь —
 * проблема `NEW_USER` (не блокирующая: роль решает администратор).
 *
 * Блокировку (`banned`) синхронизация ставит и снимает только у учётной записи без пароля, не
 * администратора системы (isSystemOwner: `admin` среди ролей через запятую) и без конфликта
 * ссылок: ни эта учётная запись, ни этот id Pipedrive ни в одном проекте не связаны с другими (тот же
 * конфликт, что ensureMember видит в одном проекте).
 * С флагом `memberships` смена блокировки — это и смена состояния пользователя (тикет 16, долг 2;
 * правило ревью круга 1): в той же транзакции участия переключаются (`switchMemberships`), но
 * только у учётной записи, на которую указывает ссылка `user` этого id Pipedrive. Нет смены — нет
 * и обхода проектов: участие, которое администратор включил после отключения синхронизацией,
 * следующий проход не трогает. Учётная запись с паролем или администратор системы при
 * отключении в Pipedrive не меняются — проблема аккаунта `USER_KEEPS_ACCESS` (не блокирующая:
 * доступ решает администратор); пользователь снова активен — она закрывается.
 */
/** Исход транзакции upsertUser без смены доступа: участия не переключались. */
const SAME = { keepsAccess: false }

export async function upsertUser(
  db: Kysely<Database>,
  pdUser: PipedriveUser,
  options: UpsertUserOptions = {},
): Promise<SyncedUser | null> {
  const key = { entity: USER_ENTITY, pipedriveId: pdUser.id, projectId: null }
  const { email } = pdUser
  const unknown = async () => {
    await raiseIssue(db, { ...key, code: 'UNKNOWN_USER', blocking: true })
    return null
  }
  if (email === null) return unknown()
  const outcome = await db.transaction().execute(async (trx) => {
    const banned = !pdUser.active
    // Строка блокируется: временный пароль (members/service.ts) блокирует её же, а пароль
    // lockAccount читает уже после блокировки — пароль не появится между проверкой account и
    // блокировкой учётной записи.
    const findExisting = () => lockAccount(trx, { email })
    const links = await userLinks(trx, [pdUser.id])
    const byEmail = await trx
      .selectFrom('user')
      .select('id')
      .where(sql<string>`lower(email)`, '=', email)
      .executeTakeFirst()
    const linked = linkedAccount(links, email, byEmail?.id)
    if (linked === null) return null
    let existing = linked ? await lockAccount(trx, { id: linked }) : await findExisting()
    if (linked) await rememberEmail(trx, links, linked, email)
    if (!existing) {
      const inserted = await trx
        .insertInto('user')
        .values({
          id: randomUUID(),
          name: pdUser.name,
          email,
          banned,
          ban_reason: banned ? SYNC_BAN_REASON : null,
        })
        // Уникальность email держит частичный индекс (миграция 0084): условие — его.
        .onConflict((oc) => oc.column('email').where('email', 'is not', null).doNothing())
        .returning('id')
        .executeTakeFirst()
      if (inserted) {
        // В транзакции создания: при повторе после обрыва учётная запись уже не новая.
        if (!banned) await raiseIssue(trx, { ...key, code: 'NEW_USER', blocking: false })
        const synced = { pipedriveId: pdUser.id, userId: inserted.id, email, created: true }
        return { synced, ...SAME }
      }
      // Учётную запись с этим email успели создать между поиском и вставкой.
      existing = await findExisting()
      if (!existing) throw new Error('учётная запись с этим email пропала в той же транзакции')
    }
    const { id: userId } = existing
    const synced = { pipedriveId: pdUser.id, userId, email, created: false }
    if (existing.hasPassword || isSystemOwner(existing))
      return { synced, ...SAME, keepsAccess: true }
    const ban = banned && !existing.banned
    const unban = !banned && existing.banned && existing.banReason === SYNC_BAN_REASON
    if (!ban && !unban) return { synced, ...SAME }
    // Чужую учётную запись (конфликт ссылок, п. 4 тикета 06 — ensureMember вернёт UNKNOWN_USER)
    // не блокирует и не разблокирует.
    const related = await userLinks(trx, [pdUser.id], userId)
    const own = (link: UserLink) => link.userId === userId && link.pipedriveId === String(pdUser.id)
    if (!related.every(own)) return { synced, ...SAME }
    await trx
      .updateTable('user')
      .set({ banned: ban, ban_reason: ban ? SYNC_BAN_REASON : null, updated_at: sql`now()` })
      .where('id', '=', userId)
      .execute()
    if (options.memberships && related.length > 0) await switchMemberships(trx, userId, ban, key)
    return { synced, ...SAME }
  })
  if (outcome === null) return unknown()
  const synced: SyncedUser = { ...outcome.synced, active: pdUser.active }
  await resolveIssue(db, { ...key, code: 'UNKNOWN_USER' })
  if (options.memberships && outcome.keepsAccess) {
    const issue = { ...key, code: 'USER_KEEPS_ACCESS' }
    if (synced.active) await resolveIssue(db, issue)
    else await raiseIssue(db, { ...issue, blocking: false })
  }
  return synced
}

/** Email сменили и в CRM, и в Pipedrive: ссылки `links` на учётную запись `userId` помнят новый. */
async function rememberEmail(
  trx: Transaction<Database>,
  links: readonly UserLink[],
  userId: string,
  email: string,
): Promise<void> {
  const stale = links.filter((link) => link.userId === userId && link.email !== email)
  for (const { projectId, pipedriveId } of stale) {
    await setTransactionProject(trx, projectId)
    await trx
      .updateTable('external_link')
      .set({ source_email: email, updated_at: sql`now()` })
      .where('project_id', '=', projectId)
      .where('entity_type', '=', USER_ENTITY)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where('external_id', '=', pipedriveId)
      .execute()
  }
  if (stale.length > 0) await setTransactionProject(trx, '')
}

/**
 * Участия учётной записи `userId` при смене состояния пользователя в Pipedrive (тикет 16, долг 2;
 * ADR 0008 — отключённые переносятся отключёнными). `trx` держит строку `"user"` (lockAccount):
 * порядок «сначала `"user"`, потом участие» — как у ensureMember и выдачи пароля.
 *
 * - Отключён (`disable`): включённые участия во всех проектах зеркала отключаются
 *   (`disabled_by` null — отключила синхронизация). Тимлида база снимает с его команды
 *   (0076_team_without_lead); последнего администратора отключить не даёт — участие остаётся, в проекте поднимается `MEMBER_NOT_DISABLED`.
 *   Включённых участий не осталось ни в одном проекте — сессии учётной записи удаляются.
 * - Снова активен: участия проектов зеркала, отключённые синхронизацией (`disabled_by` null; у
 *   отключённого администратором проекта там его id), включаются обратно. У такой учётной
 *   записи нет пароля (иначе блокировки нет), поэтому отключённое участие «на проверку»
 *   (`MEMBER_NEEDS_REVIEW`, только с временным паролем) сюда не попадает.
 */
async function switchMemberships(
  trx: Transaction<Database>,
  userId: string,
  disable: boolean,
  key: Pick<PipedriveIssueKey, 'entity' | 'pipedriveId'>,
): Promise<void> {
  const projects = await trx
    .selectFrom('project')
    .select(['id', 'pipedrive_mirror'])
    .orderBy('id')
    .execute()
  let enabledLeft = false
  for (const project of projects) {
    await setTransactionProject(trx, project.id)
    const members = () =>
      trx
        .updateTable('project_member')
        .where('project_id', '=', project.id)
        .where('user_id', '=', userId)
    if (!disable) {
      if (project.pipedrive_mirror) {
        await members()
          .set({ disabled_at: null, updated_at: sql`now()` })
          .where('disabled_at', 'is not', null)
          .where('disabled_by', 'is', null)
          .execute()
      }
      continue
    }
    if (project.pipedrive_mirror) {
      await lockLedTeams(trx, userId)
      try {
        await inSavepoint(trx, () =>
          members()
            .set({ disabled_at: sql`now()`, disabled_by: null, updated_at: sql`now()` })
            .where('disabled_at', 'is', null)
            .execute(),
        )
      } catch (error) {
        const state = sqlState(error)
        if (state !== LAST_ADMIN) throw error
        await raiseIssue(trx, {
          ...key,
          projectId: project.id,
          code: 'MEMBER_NOT_DISABLED',
          blocking: false,
        })
      }
    }
    const enabled = await trx
      .selectFrom('project_member')
      .select('id')
      .where('project_id', '=', project.id)
      .where('user_id', '=', userId)
      .where('disabled_at', 'is', null)
      .executeTakeFirst()
    if (enabled) enabledLeft = true
  }
  await setTransactionProject(trx, '')
  if (disable && !enabledLeft)
    await trx.deleteFrom('session').where('user_id', '=', userId).execute()
}

/** Учётную запись пользователя заблокировала синхронизация (`SYNC_BAN_REASON`). */
async function bannedBySync(trx: Transaction<Database>, user: SyncedUser): Promise<boolean> {
  const row = await trx
    .selectFrom('user')
    .select(['banned', 'ban_reason'])
    .where('id', '=', user.userId)
    .executeTakeFirst()
  return row?.banned === true && row.ban_reason === SYNC_BAN_REASON
}

/**
 * Участие пользователя `user` в проекте `projectId`, когда он нужен записи. `trx` — транзакция
 * записи этого проекта (`withSyncProject`).
 *
 * - Ссылка `user` id Pipedrive в проекте уже на другом пользователе CRM, или этот пользователь
 *   CRM связан с другим id Pipedrive (email в Pipedrive сменили на чужой) — `UNKNOWN_USER`,
 *   блокирующая; ничего не меняется.
 * - Участия нет — создаётся с ролью «менеджер», отключённому в Pipedrive — сразу с `disabled_at`.
 *   У учётной записи несменённый временный пароль (`must_change_password`: его знает
 *   администратор, который его выдал) — участие тоже создаётся отключённым и поднимается
 *   проблема `MEMBER_NEEDS_REVIEW` (не блокирующая): пароль открывает все проекты учётной записи
 *   (ADR 0001), поэтому доступ в этот проект решает его администратор, а не синхронизация. Свой
 *   пароль — участие включённое (spec.md: активный — включённое).
 * - Участие есть — роль и команда не меняются; отключён в Pipedrive — участие отключается,
 *   обратно не включается. Тимлид при этом перестаёт вести команду; последнего администратора
 *   база отключить не даёт — участие остаётся, проблема `MEMBER_NOT_DISABLED` (не блокирующая): решает администратор. Учётную
 *   запись, которую заблокировала синхронизация, ensureMember не отключает: её участия
 *   переключила смена состояния (`switchMemberships`), и включённое теперь участие включил
 *   администратор (тикет 16, правило ревью круга 1).
 */
export async function ensureMember(
  trx: Transaction<Database>,
  projectId: string,
  user: SyncedUser,
): Promise<EnsuredMember> {
  const issue = (code: string, blocking: boolean): PipedriveIssue => ({
    entity: USER_ENTITY,
    pipedriveId: user.pipedriveId,
    projectId,
    code,
    blocking,
  })
  const linked = await findLinked(trx, 'user', user.pipedriveId)
  const otherLink = await trx
    .selectFrom('external_link')
    .select('id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', 'user')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', '=', user.userId)
    .where('external_id', '<>', String(user.pipedriveId))
    .executeTakeFirst()
  if ((linked !== null && linked !== user.userId) || otherLink) {
    return { userId: null, issue: issue('UNKNOWN_USER', true) }
  }

  const findMember = () =>
    trx
      .selectFrom('project_member')
      .select('disabled_at')
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.userId)
      .forUpdate()
      .executeTakeFirst()
  // Отключение снимает тимлида с команды: её строка — раньше участника, как у members/service.ts.
  if (!user.active) await lockLedTeams(trx, user.userId)
  let member = await findMember()
  let problem: PipedriveIssue | null = null
  if (!member) {
    // Учётная запись блокируется только здесь, перед новым участием: выдача пароля
    // (members/service.ts) ждёт этой транзакции и увидит новое участие в проверке других
    // проектов, а пароль, выданный раньше, lockAccount видит после ожидания блокировки. Строки
    // участия ещё нет, так что порядок «сначала "user", потом участие» не нарушается.
    const account = await lockAccount(trx, { id: user.userId })
    if (!account) throw new Error(`учётной записи ${user.userId} нет`)
    // Пока ждали блокировку, другая запись синхронизации могла создать это участие (она тоже
    // держала учётную запись) — тогда участие уже есть, вставка дала бы 23505.
    member = await findMember()
    if (!member) {
      const role = await trx
        .selectFrom('role')
        .select('id')
        .where('project_id', '=', projectId)
        .where('template_key', '=', 'manager')
        .executeTakeFirst()
      if (!role) throw new Error(`в проекте ${projectId} нет роли «менеджер» (шаблон manager)`)
      const needsReview = user.active && account.mustChangePassword
      if (needsReview) problem = issue('MEMBER_NEEDS_REVIEW', false)
      await trx
        .insertInto('project_member')
        .values({
          project_id: projectId,
          user_id: user.userId,
          role_id: role.id,
          disabled_at: user.active && !needsReview ? null : sql<Date>`now()`,
        })
        .execute()
    }
  }
  if (member && !user.active && member.disabled_at === null && !(await bannedBySync(trx, user))) {
    try {
      await inSavepoint(trx, () =>
        trx
          .updateTable('project_member')
          .set({ disabled_at: sql`now()`, disabled_by: null, updated_at: sql`now()` })
          .where('project_id', '=', projectId)
          .where('user_id', '=', user.userId)
          .execute(),
      )
    } catch (error) {
      const state = sqlState(error)
      if (state !== LAST_ADMIN) throw error
      problem = issue('MEMBER_NOT_DISABLED', false)
    }
  }
  await link(trx, 'user', user.userId, user.pipedriveId, user.email)
  return { userId: user.userId, issue: problem }
}

/**
 * Владелец копии в проекте `projectId`, где участие можно завести (сделка — в проекте своей
 * воронки; организация и контакт — в проектах своих сделок или в проекте по умолчанию):
 * участник, соответствующий ответственному Pipedrive `ownerPipedriveId` (ensureMember); null —
 * копия без владельца. Пользователя нельзя сопоставить — UNKNOWN_USER (блокирующая), `blocked`:
 * копия не пишется, прежняя версия с прежним владельцем остаётся. Сопоставлен — его проектные
 * UNKNOWN_USER и MEMBER_NOT_DISABLED закрываются. Проблемы — в `issues`, их открывает и
 * закрывает вызывающий в той же транзакции (withIssues, issues.ts).
 */
export async function ensureOwner(
  trx: Transaction<Database>,
  projectId: string,
  ownerPipedriveId: number | null,
  users: ReadonlyMap<number, SyncedUser>,
  issues: PendingIssues,
): Promise<{ ownerId: string | null; blocked: boolean }> {
  if (ownerPipedriveId === null) return { ownerId: null, blocked: false }
  const user = users.get(ownerPipedriveId)
  // Проблемы пользователя — без версии записи (version: null; тикет 16): их закрывает любая
  // запись, где пользователь сопоставлен, а не только запись не старее той, что их подняла.
  if (!user) {
    // upsertUser не сопоставил пользователя (нет email) — проблема аккаунта.
    issues.raise.push({
      entity: USER_ENTITY,
      pipedriveId: ownerPipedriveId,
      projectId: null,
      code: 'UNKNOWN_USER',
      blocking: true,
      version: null,
    })
    return { ownerId: null, blocked: true }
  }
  const member = await ensureMember(trx, projectId, user)
  if (member.issue) issues.raise.push({ ...member.issue, version: null })
  if (member.userId === null) return { ownerId: null, blocked: true }
  const key = { entity: USER_ENTITY, pipedriveId: ownerPipedriveId, projectId, version: null }
  issues.resolve.push({ ...key, code: 'UNKNOWN_USER' })
  // Участие отключено или пользователь снова активен — проблема больше не о чем.
  if (member.issue?.code !== 'MEMBER_NOT_DISABLED') {
    issues.resolve.push({ ...key, code: 'MEMBER_NOT_DISABLED' })
  }
  return { ownerId: member.userId, blocked: false }
}

/**
 * Владелец копии в проекте `projectId`, где участие заводить нельзя (ProjectTarget,
 * contacts.ts): только уже существующий участник, соответствующий ответственному Pipedrive
 * `ownerPipedriveId`, иначе null. Проблем нет. Ответственного нельзя сопоставить (нет учётной
 * записи, ссылка пользователя ведёт на другую учётную запись) — undefined: владельца не менять.
 * Kysely пропускает undefined в `set` и `values`, поэтому у прежней копии остаётся прежний
 * владелец, а новая — без владельца; null стёр бы прежнего.
 */
export async function existingOwner(
  trx: Transaction<Database>,
  projectId: string,
  ownerPipedriveId: number | null,
  users: ReadonlyMap<number, SyncedUser>,
): Promise<string | null | undefined> {
  if (ownerPipedriveId === null) return null
  const user = users.get(ownerPipedriveId)
  if (!user) return undefined
  // Ссылка пользователя в проекте ведёт на другую учётную запись — тот же конфликт, что
  // ensureMember называет UNKNOWN_USER: владельца не меняем.
  const linked = await findLinked(trx, USER_ENTITY, ownerPipedriveId)
  if (linked !== null && linked !== user.userId) return undefined
  const member = await trx
    .selectFrom('project_member')
    .select('user_id')
    .where('project_id', '=', projectId)
    .where('user_id', '=', user.userId)
    .executeTakeFirst()
  return member ? user.userId : null
}
