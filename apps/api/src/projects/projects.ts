import type { Database } from '@alpi/db'
import type { ProjectAccess, ProjectSettings, ProjectSummary } from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, sql } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import type { AccessEnv } from '../auth/access-guard.ts'
import { OWNER_ROLE } from '../auth/owner.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requireStandalone } from '../middleware/permissions.ts'
import { readBody } from '../pipelines/directory.ts'
import { loadMemberAccess } from '../roles/access.ts'
import { insertStarterTaskTypes } from '../task-types/starter.ts'
import { projectSettings, saveProjectSettings } from './settings.ts'

// Проекты: список «мои проекты» и создание проекта — вне контекста проекта; текущий проект —
// внутри него (после projectContext). Роль приложения не может вставлять в project и не видит
// чужих участий: оба действия — функции базы из migrations/0003_projects.ts.

/** Код проекта: латиница в нижнем регистре, цифры и дефис. */
const PROJECT_CODE = /^[a-z0-9][a-z0-9-]{1,31}$/
const MAX_NAME_LENGTH = 120

/** SQLSTATE PostgreSQL. */
const UNIQUE_VIOLATION = '23505'
const INSUFFICIENT_PRIVILEGE = '42501'

/** Владелец системы — роль admin плагина admin Better Auth (роли там через запятую). */
export function isSystemOwner(user: { role?: string | null | undefined }): boolean {
  return (user.role ?? '')
    .split(',')
    .map((role) => role.trim())
    .includes(OWNER_ROLE)
}

/** Проекты, в которых состоит пользователь. Только свои: id берётся из сессии. */
export async function listUserProjects(
  db: Kysely<Database>,
  userId: string,
): Promise<ProjectSummary[]> {
  const { rows } = await sql<ProjectSummary>`
    select id, code, name, timezone from public.user_projects(${userId}) order by name, code
  `.execute(db)
  return rows
}

/** Маршруты вне контекста проекта: сессия с 2FA уже проверена accessGuard. */
export function projectsRoutes(db: Kysely<Database>) {
  return new Hono<AccessEnv>()
    .get('/', async (c) => {
      const { user } = c.get('session')
      return c.json<ProjectSummary[]>(await listUserProjects(db, user.id))
    })
    .post('/', async (c) => {
      const { user } = c.get('session')
      if (!isSystemOwner(user)) {
        return c.json({ code: 'FORBIDDEN' }, 403)
      }
      const body = (await c.req.json().catch(() => null)) as { code?: unknown; name?: unknown }
      const code = typeof body?.code === 'string' ? body.code.trim() : ''
      const name = typeof body?.name === 'string' ? body.name.trim() : ''
      if (!PROJECT_CODE.test(code) || name.length === 0 || name.length > MAX_NAME_LENGTH) {
        return c.json({ code: 'INVALID_PROJECT' }, 400)
      }
      try {
        // Проект и его стартовые типы задач (тикет crm-tasks/02) — одной транзакцией: проект без
        // типов не остаётся. Типы вставляются в контексте нового проекта — так их пускает RLS.
        const created = await db.transaction().execute(async (trx) => {
          const { rows } = await sql<ProjectSummary>`
            select id, code, name, timezone from public.create_project(${code}, ${name}, ${user.id})
          `.execute(trx)
          const project = rows[0]
          if (!project) throw new Error('create_project не вернула проект')
          await sql`select set_config('app.project_id', ${project.id}, true)`.execute(trx)
          await insertStarterTaskTypes(trx, project.id)
          return project
        })
        return c.json<ProjectSummary>(created, 201)
      } catch (error) {
        const sqlState = (error as { code?: unknown }).code
        if (sqlState === UNIQUE_VIOLATION) return c.json({ code: 'PROJECT_CODE_TAKEN' }, 409)
        if (sqlState === INSUFFICIENT_PRIVILEGE) return c.json({ code: 'FORBIDDEN' }, 403)
        throw error
      }
    })
}

/** Маршруты в контексте проекта: участие проверено, запросы — через транзакцию проекта. */
/** Ответ `GET /project`: проект, его режим и настройки. */
export interface CurrentProject extends ProjectSummary, ProjectSettings {
  /**
   * Проект в зеркале Pipedrive (тикет crm-pipedrive-sync/04, ADR 0008): данные проекта только
   * для чтения до дня перехода; клиент показывает полосу над страницей.
   */
  pipedriveMirror: boolean
}

export function currentProjectRoutes() {
  return (
    new Hono<PermissionsEnv>()
      .get('/', async (c) => {
        const { pipedrive_mirror, ...project } = await c
          .get('db')
          .selectFrom('project')
          .select(['id', 'code', 'name', 'timezone', 'pipedrive_mirror'])
          .where('id', '=', c.get('projectId'))
          .executeTakeFirstOrThrow()
        return c.json<CurrentProject>({
          ...project,
          pipedriveMirror: pipedrive_mirror,
          ...(await projectSettings(c.get('db'), c.get('projectId'))),
        })
      })
      // Настройки проекта (тикет crm-deals/25): `{ lostReasonRequired }`, ответ — действующие
      // настройки. Только сессией; в зеркале Pipedrive открыто: это подготовка к переходу, а не
      // данные проекта (middleware/mirror-mode.ts).
      .put('/settings', requireStandalone('project_settings'), async (c) => {
        const body = await readBody(c)
        const extra = Object.keys(body ?? {}).find((key) => key !== 'lostReasonRequired')
        const lostReasonRequired = body?.lostReasonRequired
        if (extra !== undefined || typeof lostReasonRequired !== 'boolean') {
          return problem(c, 400, 'INVALID_INPUT', {
            details: { path: extra ?? 'lostReasonRequired' },
          })
        }
        const db = c.get('db')
        const projectId = c.get('projectId')
        const before = await projectSettings(db, projectId)
        if (before.lostReasonRequired !== lostReasonRequired) {
          await saveProjectSettings(db, projectId, { lostReasonRequired })
          await recordInRequest(c, {
            action: 'project.settings_updated',
            entity: { type: 'project', id: projectId },
            details: { before, after: { lostReasonRequired } },
          })
        }
        return c.json<ProjectSettings>({ lostReasonRequired })
      })
      // Права самого пользователя в текущем проекте (роль участника), его команда и признак
      // администратора: интерфейс прячет по ним кнопки, на которые нет права. Только свои права и
      // только этого проекта — сервер всё равно проверяет каждый запрос сам.
      .get('/access', async (c) => {
        const userId = c.get('session').user.id
        const access = await loadMemberAccess(c.get('db'), userId)
        // projectContext уже проверил участие; пропасть оно могло только в этой же транзакции.
        if (!access) return c.json({ code: 'PERMISSION_DENIED' }, 403)
        // Команда пользователя в этом проекте (project_member под row-level security): форма
        // сохранения фильтра предлагает по ней «Моя команда» (тикет crm-filters/31).
        const member = await c
          .get('db')
          .selectFrom('project_member')
          .select('team_id')
          .where('user_id', '=', userId)
          .executeTakeFirst()
        return c.json<ProjectAccess>({
          userId,
          teamId: member?.team_id ?? null,
          isAdmin: access.isAdmin,
          permissions: access.permissions,
        })
      })
  )
}
