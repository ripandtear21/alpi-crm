import type { CreatedMemberResponse, MemberListEntry } from '@alpi/shared'
import type { Context } from 'hono'
import { Hono } from 'hono'
import type { Auth } from '../auth/auth.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requestAccess, requirePermission } from '../middleware/permissions.ts'
import { PROJECT_TEAMS, resolveViewer } from '../roles/scope.ts'
import {
  addExistingMember,
  assignRole,
  changeMemberTeams,
  changeProfile,
  createMember,
  disableMember,
  enableMember,
  issueTemporaryPassword,
  listMembers,
  type MemberContext,
  type MemberErrorCode,
  memberEmail,
  type NewMemberInput,
  normalizeEmail,
  normalizeName,
  type Outcome,
  renameSelf,
  resetSignIn,
  setAcceptsNewDeals,
  setMemberTeam,
  type TeamsChange,
} from './service.ts'
import { memberRecords, runningTransfers } from './transfer-records.ts'

// Участники проекта (тикет crm-foundation/06): маршруты `/members`, все — в контексте проекта
// (после projectContext) и под правом «пользователи и роли» на соответствующее действие; своё имя
// (`/members/me`) — без этого права: его проверяет renameSelf.
// Изменения делает service.ts; здесь — разбор запроса и ответ.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Ctx = Context<PermissionsEnv>

export interface MembersDeps {
  auth: Auth
}

function fail(c: Ctx, status: 400 | 403 | 404 | 409, code: MemberErrorCode, details?: unknown) {
  return c.json(details === undefined ? { code } : { code, details }, status)
}

function respond<T>(c: Ctx, outcome: Outcome<T>, status: 200 | 201 = 200) {
  return outcome.ok
    ? c.json(outcome.value, status)
    : fail(c, outcome.status, outcome.code, outcome.details)
}

/** Транзакция проекта, проект, тот, кто меняет, и его адрес (для журнала) — из запроса. */
export function memberContext(c: Ctx): MemberContext {
  return {
    db: c.get('db'),
    projectId: c.get('projectId'),
    actor: { ...c.get('access'), userId: c.get('session').user.id },
    ip: c.get('clientIp'),
  }
}

async function readBody(c: Ctx): Promise<Record<string, unknown> | null> {
  const body = (await c.req.json().catch(() => null)) as unknown
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null
}

/** Команда в теле: id команды или null (без команды); undefined — поле неверное. */
function readTeamId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined
}

/** Список id команд, каждая — один раз; undefined — поле неверное. Не задан — пусто. */
function readTeamIds(value: unknown): string[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && UUID.test(id))) {
    return undefined
  }
  return [...new Set(value.map((id: string) => id.toLowerCase()))]
}

/**
 * «Добавить в команды и вывести из команд»: хотя бы одна названа, и одна и та же не в обоих
 * списках; строка — что не так.
 */
function readTeamsChange(body: Record<string, unknown> | null): TeamsChange | string {
  const add = readTeamIds(body?.add)
  if (add === undefined) return 'add'
  const remove = readTeamIds(body?.remove)
  if (remove === undefined || remove.some((id) => add.includes(id))) return 'remove'
  return add.length + remove.length === 0 ? '' : { add, remove }
}

/** Роль и команды нового участника; строка — что не так. `teamId` — прежний вид, одна команда. */
function readNewMember(body: Record<string, unknown>): NewMemberInput | string {
  if (typeof body.roleId !== 'string' || !UUID.test(body.roleId)) return 'roleId'
  const teamId = readTeamId(body.teamId)
  if (teamId === undefined) return 'teamId'
  const teamIds = readTeamIds(body.teamIds)
  // Оба вида сразу — неясно, какие команды имелись в виду.
  if (teamIds === undefined || (teamId !== null && body.teamIds !== undefined)) return 'teamIds'
  return { roleId: body.roleId, teamIds: teamId === null ? teamIds : [teamId] }
}

function invalid(c: Ctx, path: string) {
  return fail(c, 400, 'INVALID_MEMBER', { path })
}

const CODE = /^\d{6}$/

/**
 * Код второго фактора того, кто меняет (тикет crm-build/31): null — верен, иначе готовый отказ.
 * Проверяет Better Auth, неверные коды ограничены вместе с кодами на его же страницах
 * (auth/attempt-limit.ts). Принятый код второй раз не подходит (auth/accepted-codes.ts), даже если
 * действие потом отклонено. До блокировок в базе: предел попыток может подождать.
 */
async function refuseCode(c: Ctx, auth: Auth, code: unknown) {
  if (typeof code !== 'string' || !CODE.test(code)) return invalid(c, 'code')
  const checked = await auth.confirmCode(c.req.raw, c.get('session').user.id, code)
  if (checked === 'ok') return null
  if (checked === 'invalid') return fail(c, 403, 'SECOND_FACTOR_INVALID')
  if (checked === 'used') return fail(c, 403, 'SECOND_FACTOR_USED')
  c.header('Retry-After', checked.retryAfter)
  return c.json({ code: 'TOO_MANY_ATTEMPTS' satisfies MemberErrorCode }, 429)
}

/** Маршруты участников: `/members`. */
export function membersRoutes({ auth }: MembersDeps) {
  return (
    new Hono<PermissionsEnv>()
      .get('/', requirePermission('users_roles', 'view'), async (c) => {
        const db = c.get('db')
        const members = await listMembers(db)
        // Число записей — только экрану «Користувачі»: карточки и «Команди» берут тот же список
        // ради имён, а счёт проходит все сделки, задачи, контакты и организации проекта. Число
        // нужно и у действующих: передать записи можно до отключения.
        if (c.req.query('include') !== 'records') return c.json<MemberListEntry[]>(members)
        const ctx = memberContext(c)
        const { permissions, userId } = ctx.actor
        const viewer = await resolveViewer(db, userId, PROJECT_TEAMS, permissions.pipelines)
        const recordsOf = await memberRecords(db, { permissions, viewer })
        const closedOf = await memberRecords(db, { permissions, viewer }, { closed: true })
        const jobs = await runningTransfers(ctx)
        return c.json<MemberListEntry[]>(
          members.map((member) => ({
            ...member,
            records: recordsOf(member.userId),
            closedRecords: closedOf(member.userId),
            transferJobId: jobs.get(member.userId) ?? null,
          })),
        )
      })
      // Добавить существующую учётную запись по email.
      .post('/', requirePermission('users_roles', 'create'), async (c) => {
        const body = await readBody(c)
        if (!body) return invalid(c, '')
        const email = normalizeEmail(body.email)
        if (!email) return invalid(c, 'email')
        const input = readNewMember(body)
        if (typeof input === 'string') return invalid(c, input)
        return respond(c, await addExistingMember(memberContext(c), email, input), 201)
      })
      // Завести учётную запись с временным паролем и добавить её в проект.
      .post('/new', requirePermission('users_roles', 'create'), async (c) => {
        const body = await readBody(c)
        if (!body) return invalid(c, '')
        const email = normalizeEmail(body.email)
        if (!email) return invalid(c, 'email')
        const name = normalizeName(body.name)
        if (!name) return invalid(c, 'name')
        const input = readNewMember(body)
        if (typeof input === 'string') return invalid(c, input)
        const outcome = await createMember(memberContext(c), auth, { email, name }, input)
        if (!outcome.ok) return fail(c, outcome.status, outcome.code)
        // Пароль — только в этом ответе; не кэшировать.
        c.header('cache-control', 'no-store')
        return c.json<CreatedMemberResponse>(outcome.value, 201)
      })
      .put('/:userId/role', requirePermission('users_roles', 'edit'), async (c) => {
        const body = await readBody(c)
        const roleId = body?.roleId
        if (typeof roleId !== 'string' || !UUID.test(roleId)) {
          return fail(c, 400, 'INVALID_ROLE', { path: 'roleId', message: 'ожидается id роли' })
        }
        const outcome = await assignRole(memberContext(c), c.req.param('userId'), roleId)
        // Ответ прежнего маршрута (тикет 05): { userId, roleId }, плюс остальные поля участника.
        return respond(c, outcome)
      })
      // Команды участника (тикет crm-build/30): { add, remove } — id команд.
      .post('/:userId/teams', requirePermission('users_roles', 'edit'), async (c) => {
        const change = readTeamsChange(await readBody(c))
        if (typeof change === 'string') return invalid(c, change)
        return respond(c, await changeMemberTeams(memberContext(c), c.req.param('userId'), change))
      })
      // Прежний вид: одна команда ({ teamId }); командам, о которых он не знает, не вредит.
      .put('/:userId/team', requirePermission('users_roles', 'edit'), async (c) => {
        const body = await readBody(c)
        if (!body || !('teamId' in body)) return invalid(c, 'teamId')
        const teamId = readTeamId(body.teamId)
        if (teamId === undefined) return invalid(c, 'teamId')
        return respond(c, await setMemberTeam(memberContext(c), c.req.param('userId'), teamId))
      })
      .put('/:userId/accepts-new-deals', requirePermission('users_roles', 'edit'), async (c) => {
        const body = await readBody(c)
        if (typeof body?.acceptsNewDeals !== 'boolean') return invalid(c, 'acceptsNewDeals')
        return respond(
          c,
          await setAcceptsNewDeals(memberContext(c), c.req.param('userId'), body.acceptsNewDeals),
        )
      })
      .post('/:userId/disable', requirePermission('users_roles', 'edit'), async (c) =>
        respond(c, await disableMember(memberContext(c), c.req.param('userId'))),
      )
      .post('/:userId/enable', requirePermission('users_roles', 'edit'), async (c) =>
        respond(c, await enableMember(memberContext(c), c.req.param('userId'))),
      )
      // Временный пароль перенесённому из Pipedrive участнику без пароля (тикет
      // crm-pipedrive-sync/06) — только администратор, как и сброс входа (roles/guard.ts, (е)). Только сессия: без отметки apiKeyRoute ключ API получает 403.
      .post('/:userId/temporary-password', requirePermission('users_roles', 'edit'), async (c) => {
        const outcome = await issueTemporaryPassword(memberContext(c), c.req.param('userId'))
        if (!outcome.ok) return fail(c, outcome.status, outcome.code)
        // Пароль — только в этом ответе; не кэшировать.
        c.header('cache-control', 'no-store')
        return c.json<CreatedMemberResponse>(outcome.value, 200)
      })
      // Сброс входа (тикет crm-build/31): { code } — код второго фактора того, кто сбрасывает.
      // Только сессия, как и маршрут ниже.
      .post('/:userId/reset-sign-in', requirePermission('users_roles', 'edit'), async (c) => {
        const refused = await refuseCode(c, auth, (await readBody(c))?.code)
        if (refused) return refused
        const outcome = await resetSignIn(memberContext(c), c.req.param('userId'))
        if (!outcome.ok) return fail(c, outcome.status, outcome.code)
        c.header('cache-control', 'no-store')
        return c.json<CreatedMemberResponse>(outcome.value, 200)
      })
      // Своё имя (тикет crm-build/37): { name }. Только сессия.
      .patch('/me', async (c) => {
        if (!(await requestAccess(c))) return problem(c, 403, 'PERMISSION_DENIED')
        const body = await readBody(c)
        // Свой email — это вход: его меняет другой администратор.
        if (body?.email !== undefined) return fail(c, 403, 'OWN_ACCOUNT')
        const name = normalizeName(body?.name)
        if (!name) return invalid(c, 'name')
        return respond(c, await renameSelf(memberContext(c), name))
      })
      // Имя и email (тикет crm-build/31): { name?, email?, code? }; код нужен для нового email.
      .patch('/:userId', requirePermission('users_roles', 'edit'), async (c) => {
        const body = await readBody(c)
        if (!body || (body.name === undefined && body.email === undefined)) return invalid(c, '')
        const name = body.name === undefined ? undefined : normalizeName(body.name)
        if (name === null) return invalid(c, 'name')
        const email = body.email === undefined ? undefined : normalizeEmail(body.email)
        if (email === null) return invalid(c, 'email')
        const userId = c.req.param('userId')
        const current = await memberEmail(c.get('db'), userId)
        const confirmed = email !== undefined && current !== null && email !== current
        const refused = confirmed ? await refuseCode(c, auth, body.code) : null
        if (refused) return refused
        return respond(c, await changeProfile(memberContext(c), userId, { name, email, confirmed }))
      })
  )
}
