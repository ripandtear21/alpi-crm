import type { Database } from '@alpi/db'
import type { TeamSummary } from '@alpi/shared'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { type Kysely, sql } from 'kysely'
import { memberContext } from '../members/members.ts'
import {
  checkTeamLeads,
  dbRefusal,
  joinTeamAsLead,
  lockTarget,
  type MemberContext,
  type MemberErrorCode,
  type Outcome,
  ok,
  record,
  refuse,
} from '../members/service.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { checkTeamChange } from '../roles/guard.ts'
import { inSavepoint } from '../roles/roles.ts'

// Команды проекта (тикет crm-foundation/06; GLOSSARY.md — «Команда»): маршруты `/teams` под
// правом «пользователи и роли». Тимлид у команды один и сам в ней состоит: это держит база
// (packages/db/migrations/0006_teams.ts, 0082_several_teams.ts). Человек может состоять в
// нескольких командах и вести несколько (тикет crm-build/30): новый тимлид входит в команду, не
// выходя из остальных, а удаление команды выводит людей только из неё. Отключили тимлида —
// команда временно без него (`leadUserId: null`), пока администратор не назначит другого (тикет
// crm-build/28). Состав команды меняет
// POST /members/:userId/teams; здесь — создание, название, тимлид, удаление. Всё это меняет
// только администратор проекта (guard.ts, правило (д)): команда задаёт охват «команда».
// Держатели права «пользователи и роли» без роли администратора команды только смотрят.
// Запись участия (перевод тимлида в команду) — функции members/service.ts. Каждое изменение
// пишется в журнал проекта той же транзакцией (members/service.ts, record).

const MAX_NAME_LENGTH = 60
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Ctx = Context<PermissionsEnv>

function fail(c: Ctx, status: 400 | 403 | 404 | 409, code: MemberErrorCode, details?: unknown) {
  return c.json(details === undefined ? { code } : { code, details }, status)
}

function respond<T>(c: Ctx, outcome: Outcome<T>, status: 200 | 201 = 200) {
  return outcome.ok ? c.json(outcome.value, status) : fail(c, outcome.status, outcome.code)
}

/** Команды проекта (или одна — `teamId`) с участниками, по названию. */
export async function listTeams(db: Kysely<Database>, teamId?: string): Promise<TeamSummary[]> {
  let query = db
    .selectFrom('team as t')
    .leftJoin('team_member as m', (join) =>
      join.onRef('m.team_id', '=', 't.id').onRef('m.project_id', '=', 't.project_id'),
    )
    .select([
      't.id',
      't.name',
      't.lead_user_id',
      sql<
        string[]
      >`coalesce(array_agg(m.user_id order by m.user_id) filter (where m.user_id is not null), '{}')`.as(
        'member_user_ids',
      ),
    ])
    .groupBy('t.id')
    .orderBy('t.name')
  if (teamId !== undefined) query = query.where('t.id', '=', teamId)
  const rows = await query.execute()
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    leadUserId: row.lead_user_id,
    memberUserIds: row.member_user_ids,
  }))
}

async function teamSummary(db: Kysely<Database>, teamId: string): Promise<TeamSummary> {
  const [team] = await listTeams(db, teamId)
  if (!team) throw new Error('команда пропала в той же транзакции')
  return team
}

/** Может ли `userId` стать тимлидом: действующий участник проекта. Ответ — его имя для журнала. */
async function checkNewLead(
  ctx: MemberContext,
  userId: string,
): Promise<Outcome<{ name: string }>> {
  const lead = await lockTarget(ctx, userId)
  if (!lead) return refuse(404, 'MEMBER_NOT_FOUND')
  if (lead.disabled) return refuse(409, 'TEAM_LEAD_DISABLED')
  return ok({ name: await userName(ctx.db, userId) })
}

/** Имя пользователя для журнала (подпись тимлида): имя, иначе email. */
async function userName(db: Kysely<Database>, userId: string): Promise<string> {
  const row = await db
    .selectFrom('user')
    .select(['name', 'email'])
    .where('id', '=', userId)
    .executeTakeFirst()
  return row ? row.name || row.email : userId
}

function readName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return name.length > 0 && name.length <= MAX_NAME_LENGTH ? name : null
}

async function readBody(c: Ctx): Promise<Record<string, unknown> | null> {
  const body = (await c.req.json().catch(() => null)) as unknown
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null
}

function invalid(c: Ctx, path: string) {
  return fail(c, 400, 'INVALID_TEAM', { path })
}

async function createTeam(
  ctx: MemberContext,
  name: string,
  leadUserId: string,
): Promise<Outcome<TeamSummary>> {
  const failure = checkTeamChange(ctx.actor)
  if (failure) return refuse(403, failure)
  const checked = await checkNewLead(ctx, leadUserId)
  if (!checked.ok) return checked
  let id: string
  try {
    id = await inSavepoint(ctx.db, async () => {
      const { id } = await ctx.db
        .insertInto('team')
        .values({
          project_id: ctx.projectId,
          name,
          lead_user_id: leadUserId,
          created_by: ctx.actor.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await joinTeamAsLead(ctx, leadUserId, id)
      await checkTeamLeads(ctx.db)
      return id
    })
  } catch (error) {
    return dbRefusal(error)
  }
  await record(ctx, {
    action: 'team.created',
    entity: { type: 'team', id },
    details: { after: { name, leadUserId, leadName: checked.value.name } },
  })
  return ok(await teamSummary(ctx.db, id))
}

async function updateTeam(
  ctx: MemberContext,
  teamId: string,
  change: { name?: string; leadUserId?: string },
): Promise<Outcome<TeamSummary>> {
  const failure = checkTeamChange(ctx.actor)
  if (failure) return refuse(403, failure)
  // Строка команды блокируется: смены тимлида одной команды идут по очереди.
  const team = await ctx.db
    .selectFrom('team')
    .select(['id', 'name', 'lead_user_id'])
    .where('id', '=', teamId)
    .forUpdate()
    .executeTakeFirst()
  if (!team) return refuse(404, 'TEAM_NOT_FOUND')
  const newLead =
    change.leadUserId !== undefined && change.leadUserId !== team.lead_user_id
      ? change.leadUserId
      : undefined
  let lead: { name: string } | undefined
  if (newLead !== undefined) {
    // Прежний тимлид остаётся в команде участником.
    const checked = await checkNewLead(ctx, newLead)
    if (!checked.ok) return checked
    lead = checked.value
  }
  try {
    await inSavepoint(ctx.db, async () => {
      await ctx.db
        .updateTable('team')
        .set({
          ...(change.name === undefined ? {} : { name: change.name }),
          ...(newLead === undefined ? {} : { lead_user_id: newLead }),
          updated_at: sql`now()`,
        })
        .where('id', '=', teamId)
        .execute()
      if (newLead !== undefined) {
        await joinTeamAsLead(ctx, newLead, teamId)
        await checkTeamLeads(ctx.db)
      }
    })
  } catch (error) {
    return dbRefusal(error)
  }
  if (change.name !== undefined && change.name !== team.name) {
    await record(ctx, {
      action: 'team.updated',
      entity: { type: 'team', id: teamId },
      details: { before: { name: team.name }, after: { name: change.name } },
    })
  }
  if (newLead !== undefined && lead) {
    await record(ctx, {
      action: 'team.lead_assigned',
      entity: { type: 'team', id: teamId },
      details: {
        team: change.name ?? team.name,
        before: {
          leadUserId: team.lead_user_id,
          leadName: team.lead_user_id && (await userName(ctx.db, team.lead_user_id)),
        },
        after: { leadUserId: newLead, leadName: lead.name },
      },
    })
  }
  return ok(await teamSummary(ctx.db, teamId))
}

async function deleteTeam(ctx: MemberContext, teamId: string): Promise<Outcome<null>> {
  const failure = checkTeamChange(ctx.actor)
  if (failure) return refuse(403, failure)
  const team = await ctx.db
    .selectFrom('team')
    .select(['id', 'name', 'lead_user_id'])
    .where('id', '=', teamId)
    .forUpdate()
    .executeTakeFirst()
  if (!team) return refuse(404, 'TEAM_NOT_FOUND')
  // Состав до удаления: строка команды заблокирована, добавить и убрать участника никто не может
  // (members/service.ts, changeTeams).
  const members = await ctx.db
    .selectFrom('team_member')
    .select('user_id')
    .where('team_id', '=', teamId)
    .orderBy('user_id')
    .execute()
  // Участники выходят только из этой команды (ON DELETE CASCADE в team_member).
  try {
    await inSavepoint(ctx.db, () => ctx.db.deleteFrom('team').where('id', '=', teamId).execute())
  } catch (error) {
    return dbRefusal(error)
  }
  // Одна запись на удаление: состав команды на момент удаления — в подробностях.
  await record(ctx, {
    action: 'team.deleted',
    entity: { type: 'team', id: teamId },
    details: {
      before: {
        name: team.name,
        leadUserId: team.lead_user_id,
        memberUserIds: members.map((m) => m.user_id),
      },
    },
  })
  return ok(null)
}

/** Маршруты команд: `/teams`. */
export function teamsRoutes() {
  return new Hono<PermissionsEnv>()
    .get('/', requirePermission('users_roles', 'view'), async (c) =>
      c.json<TeamSummary[]>(await listTeams(c.get('db'))),
    )
    .post('/', requirePermission('users_roles', 'create'), async (c) => {
      const body = await readBody(c)
      const name = readName(body?.name)
      if (!name) return invalid(c, 'name')
      const leadUserId = body?.leadUserId
      if (typeof leadUserId !== 'string' || leadUserId === '') return invalid(c, 'leadUserId')
      return respond(c, await createTeam(memberContext(c), name, leadUserId), 201)
    })
    .put('/:id', requirePermission('users_roles', 'edit'), async (c) => {
      const id = c.req.param('id')
      if (!UUID.test(id)) return fail(c, 404, 'TEAM_NOT_FOUND')
      const body = await readBody(c)
      if (!body) return invalid(c, '')
      const change: { name?: string; leadUserId?: string } = {}
      if (body.name !== undefined) {
        const name = readName(body.name)
        if (!name) return invalid(c, 'name')
        change.name = name
      }
      if (body.leadUserId !== undefined) {
        if (typeof body.leadUserId !== 'string' || body.leadUserId === '') {
          return invalid(c, 'leadUserId')
        }
        change.leadUserId = body.leadUserId
      }
      if (change.name === undefined && change.leadUserId === undefined) return invalid(c, '')
      return respond(c, await updateTeam(memberContext(c), id, change))
    })
    .delete('/:id', requirePermission('users_roles', 'delete'), async (c) => {
      const id = c.req.param('id')
      if (!UUID.test(id)) return fail(c, 404, 'TEAM_NOT_FOUND')
      const outcome = await deleteTeam(memberContext(c), id)
      return outcome.ok ? c.body(null, 204) : fail(c, outcome.status, outcome.code)
    })
}
