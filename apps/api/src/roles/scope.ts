import type { Database } from '@alpi/db'
import type { PipelineAccess, Scope } from '@alpi/shared'
import {
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type SqlBool,
  type StringReference,
  sql,
} from 'kysely'
import type { RequestActor } from '../api-keys/actor.ts'

// Охват записей (spec.md, раздел 4): «свои» — пользователь ответственный; «своей команды» —
// ответственный из команды пользователя; «все» — все записи проекта. Охват — условие WHERE
// по столбцу ответственного, а не по столбцу команды записи: сделка принадлежит команде,
// пока её ответственный в команде, и уходит вместе с ним, когда он из неё вышел.
// Записи без ответственного (общая очередь) этот предикат пропускает только в «все». Общую
// очередь будет показывать отдельное условие эпика сделок, а не этот предикат: её видит каждый,
// кто может смотреть сделки воронки, независимо от охвата (решение владельца 2026-11-04).

/** Кто в команде пользователя: от этого зависит охват «команда». */
export interface TeamResolver {
  /** id пользователей всех команд `userId` в текущем проекте (`db` — транзакция проекта). */
  teamUserIds(db: Kysely<Database>, userId: string): Promise<string[]>
}

/**
 * Команды проекта (migrations/0082_several_teams.ts, тикеты crm-foundation/06 и crm-build/30).
 * Человек может состоять в нескольких командах, тимлид — вести несколько и состоит в каждой из
 * них, поэтому правило одно для тимлида и менеджера: охват «команда» — все участники всех команд
 * пользователя. Тимлид видит записи своих менеджеров, менеджер с охватом «команда» — записи коллег
 * и тимлидов. Только его команд: команды его коллег в охват не входят. Не в команде — только сам
 * пользователь, как «свои». Отключённые участники остаются в команде: их закрытые сделки —
 * история команды.
 */
export const PROJECT_TEAMS: TeamResolver = {
  async teamUserIds(db, userId) {
    const rows = await db
      .selectFrom('team_member as me')
      .innerJoin('team_member as mate', (join) =>
        join
          .onRef('mate.project_id', '=', 'me.project_id')
          .onRef('mate.team_id', '=', 'me.team_id'),
      )
      .select('mate.user_id')
      // Коллега по двум командам — один раз.
      .distinct()
      .where('me.user_id', '=', userId)
      .where('mate.user_id', '<>', userId)
      .orderBy('mate.user_id')
      .execute()
    return rows.map((r) => r.user_id)
  },
}

/** Тот, для кого строится охват. */
export interface Viewer {
  /**
   * null — ключ API (тикет crm-api/01): у ключа нет своих записей и команды, поэтому охват
   * «свои» и «команда» не даёт ему ни одной записи с ответственным — только общую очередь
   * сделок (deals/scope.ts) (решено без владельца — подтвердить).
   */
  userId: string | null
  /** Пользователи его команд; сам пользователь в охват «команда» входит всегда. */
  teamUserIds: readonly string[]
  /**
   * Ключ API запроса (тикет crm-api/04): его «свои» контакты — созданные им
   * (contacts/scope.ts). У пользователя не задан.
   */
  apiKeyId?: string
  /**
   * Воронки его роли (тикет crm-build/33): сделки остальных не попадают ни в один охват, и в «все»
   * тоже (deals/scope.ts). Поле обязательно: место, которое его не передаёт, не собирается.
   */
  pipelines: PipelineAccess
}

/** Охват ключа API `apiKeyId`: ни своих сделок, ни команды; `pipelines` — воронки его роли. */
export function apiKeyViewer(apiKeyId: string, pipelines: PipelineAccess): Viewer {
  return { userId: null, teamUserIds: [], apiKeyId, pipelines }
}

/** Охват автора запроса: участник — с его командами, ключ API — apiKeyViewer. */
export function requestViewer(
  db: Kysely<Database>,
  actor: RequestActor,
  pipelines: PipelineAccess,
): Promise<Viewer> {
  return actor.type === 'user'
    ? resolveViewer(db, actor.userId, PROJECT_TEAMS, pipelines)
    : Promise.resolve(apiKeyViewer(actor.apiKeyId, pipelines))
}

export async function resolveViewer(
  db: Kysely<Database>,
  userId: string,
  teams: TeamResolver,
  pipelines: PipelineAccess,
): Promise<Viewer> {
  return { userId, teamUserIds: await teams.teamUserIds(db, userId), pipelines }
}

/** Пользователи охвата «команда»: сам пользователь и его команды; у ключа API — никого. */
export function teamScopeIds(viewer: Viewer): string[] {
  return viewer.userId === null ? [] : [...new Set([viewer.userId, ...viewer.teamUserIds])]
}

/**
 * Условие WHERE для охвата `scope` по столбцу ответственного `ownerColumn`:
 *   .where((eb) => scopePredicate(eb, scope, viewer, 'deal.owner_user_id'))
 */
export function scopePredicate<DB, TB extends keyof DB>(
  eb: ExpressionBuilder<DB, TB>,
  scope: Scope,
  viewer: Viewer,
  ownerColumn: StringReference<DB, TB>,
): Expression<SqlBool> {
  const owner = eb.ref(ownerColumn)
  switch (scope) {
    case 'all':
      return sql<SqlBool>`true`
    case 'own':
      return viewer.userId === null
        ? sql<SqlBool>`false`
        : sql<SqlBool>`${owner} = ${viewer.userId}`
    case 'team': {
      const ids = teamScopeIds(viewer)
      return ids.length === 0 ? sql<SqlBool>`false` : sql<SqlBool>`${owner} in (${sql.join(ids)})`
    }
  }
}
