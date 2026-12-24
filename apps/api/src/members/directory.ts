import { can, type ProjectTeam, type ProjectUser, type Resource } from '@alpi/shared'
import { OpenAPIHono, z } from '@hono/zod-openapi'
import { createMiddleware } from 'hono/factory'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requestAccess, requirePermission } from '../middleware/permissions.ts'
import { IdSchema, jsonContent, keyRoute } from '../openapi/openapi.ts'
import { listTeams } from '../teams/teams.ts'
import { listMembers } from './service.ts'

// Справочники участников и команд для ключа API и интеграций (тикет crm-api/04):
// `GET /api/v1/users` и `GET /api/v1/teams`, только чтение. Ключу — по праву «сделки: смотреть»
// (автоматизации нужно назначать ответственных и понимать команды), сессии — по «пользователи и
// роли: смотреть», как прежние `/members` и `/teams` (управление участниками, только сессия;
// решено без владельца — подтвердить).
// - Команды сессии (тикет crm-filters/33): названия — по праву смотреть сделки, задачи, контакты
//   или организации (меню «Фільтр», вкладка «Власники»: менеджер и тимлид видят команды). Состав
//   команды (тимлид, участники) — только с «пользователи и роли: смотреть»: это данные управления
//   участниками, меню нужны только названия (решено без владельца — подтвердить).
//
// - Пользователь: id, имя, команды, активен ли, «приймає нові угоди» (тикет crm-integrations-api/31:
//   отметку читают внешние сервисы, сама CRM по ней ничего не решает). Email — только если у роли есть «пользователи и
//   роли: смотреть» (персональные данные; решено без владельца — подтвердить). Пароли, 2FA и роли
//   не отдаются.
// - Справочник отдаётся целиком, массивом (как воронки и причины проигрыша).
// - Только участники и команды своего проекта: транзакция проекта и row-level security.
// - Примеры — выдуманные.

const EXAMPLE_IDS = {
  user: 'Xq7tR2mK9vLp4sWb',
  lead: 'Lp4sWbXq7tR2mK9v',
  team: '3c7a1e9d-5b2f-4d8a-b6e0-9f1c3a7d5e24',
}

const UserSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    teamId: IdSchema.nullable().openapi({
      description:
        'Первая из `teamIds` — для прежних интеграций; null — ни в одной команде. Команд может быть несколько: читайте `teamIds`',
    }),
    teamIds: z.array(IdSchema).openapi({
      description: 'Все команды пользователя, в порядке добавления; порядок постоянный',
    }),
    active: z.boolean().openapi({ description: 'false — участие в проекте отключено' }),
    acceptsNewDeals: z.boolean().openapi({
      description:
        'Галочка «Приймає нові угоди» в настройках. CRM по ней ничего не решает: распределяет сделки ваш сервис',
    }),
    email: z.string().optional().openapi({
      description: 'Только если у роли есть «пользователи и роли: смотреть»',
    }),
  })
  .openapi('User')

const TeamSchema = z
  .object({
    id: IdSchema,
    name: z.string(),
    leadUserId: z.string().nullable().optional().openapi({
      description:
        'Тимлид — участник этой команды; null — тимлида отключили, нового ещё не назначили. Ключу API и сессии с правом «пользователи и роли: смотреть»',
    }),
    memberUserIds: z.array(z.string()).optional().openapi({
      description:
        'Участники, тимлид среди них. Ключу API и сессии с правом «пользователи и роли: смотреть»',
    }),
  })
  .openapi('Team')

const keyView = requirePermission('deals', 'view')
const sessionView = requirePermission('users_roles', 'view')

/**
 * Ключу API справочник участников открыт по «сделки: смотреть». Сессии — по прежнему праву
 * «пользователи и роли: смотреть», как у `/members` и `/teams`: иначе менеджер без этого права
 * увидел бы всех участников.
 */
const view = createMiddleware<PermissionsEnv>((c, next) =>
  c.get('actor').type === 'api_key' ? keyView(c, next) : sessionView(c, next),
)

/**
 * Права «смотреть», с которыми сессии виден справочник команд: списки с вкладкой «Власники» и
 * «пользователи и роли» (с ним справочник был открыт и раньше).
 */
const TEAM_NAME_RESOURCES: readonly Resource[] = [
  'deals',
  'tasks',
  'contacts',
  'organizations',
  'users_roles',
]

/**
 * Справочник команд: ключу API — по «сделки: смотреть», как раньше; сессии — по праву смотреть
 * сделки, задачи, контакты, организации или «пользователи и роли» (тикет crm-filters/33).
 */
const teamsView = createMiddleware<PermissionsEnv>(async (c, next) => {
  if (c.get('actor').type === 'api_key') return keyView(c, next)
  const access = await requestAccess(c)
  if (!access || !TEAM_NAME_RESOURCES.some((r) => can(access.permissions, r, 'view'))) {
    return problem(c, 403, 'PERMISSION_DENIED')
  }
  await next()
})

export const listUsersRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Справочники'],
  summary: 'Участники проекта',
  description:
    'Все участники проекта, в том числе с отключённым участием (`active: false`). Email — только у роли с правом «пользователи и роли: смотреть».',
  middleware: [view],
  responses: {
    200: {
      description: 'Участники',
      content: jsonContent(z.array(UserSchema), [
        {
          id: EXAMPLE_IDS.user,
          name: 'Тестовий Менеджер',
          teamId: EXAMPLE_IDS.team,
          teamIds: [EXAMPLE_IDS.team],
          active: true,
          acceptsNewDeals: true,
          email: 'manager@example.test',
        },
      ]),
    },
  },
})

export const listTeamsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Справочники'],
  summary: 'Команды проекта',
  description:
    'Все команды проекта. Ключу API — по праву «сделки: смотреть», с составом. Сессии — по праву смотреть сделки, задачи, контакты или организации; состав (`leadUserId`, `memberUserIds`) — только с правом «пользователи и роли: смотреть».',
  middleware: [teamsView],
  responses: {
    200: {
      description: 'Команды',
      content: jsonContent(z.array(TeamSchema), [
        {
          id: EXAMPLE_IDS.team,
          name: 'Команда «Схід»',
          leadUserId: EXAMPLE_IDS.lead,
          memberUserIds: [EXAMPLE_IDS.lead, EXAMPLE_IDS.user],
        },
      ]),
    },
  },
})

/** `GET /v1/users`: участники проекта для ключа API и интеграций. */
export function usersRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(listUsersRoute, async (c) => {
    const withEmail = can(c.get('access').permissions, 'users_roles', 'view')
    const users = (await listMembers(c.get('db'))).map(
      (member): ProjectUser => ({
        id: member.userId,
        name: member.name,
        teamId: member.teamId,
        teamIds: member.teamIds,
        active: !member.disabled,
        acceptsNewDeals: member.acceptsNewDeals,
        ...(withEmail ? { email: member.email } : {}),
      }),
    )
    return c.json<ProjectUser[], 200>(users, 200)
  })
  return app
}

/**
 * `GET /v1/teams`: команды проекта для ключа API, интеграций и меню «Фільтр». Состав команды —
 * ключу API и сессии с «пользователи и роли: смотреть»; остальным — только id и название.
 */
export function teamDirectoryRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(listTeamsRoute, async (c) => {
    const withMembers =
      c.get('actor').type === 'api_key' || can(c.get('access').permissions, 'users_roles', 'view')
    const teams = (await listTeams(c.get('db'))).map(
      ({ id, name, leadUserId, memberUserIds }): ProjectTeam =>
        withMembers ? { id, name, leadUserId, memberUserIds } : { id, name },
    )
    return c.json<ProjectTeam[], 200>(teams, 200)
  })
  return app
}
