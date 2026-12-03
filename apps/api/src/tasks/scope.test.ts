import { randomUUID } from 'node:crypto'
import type { Database } from '@alpi/db'
import { withProject } from '@alpi/db'
import { fullPermissions, ROLE_TEMPLATES, type RolePermissions, type Scope } from '@alpi/shared'
import { Hono } from 'hono'
import type { Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type AccessEnv, accessGuard } from '../auth/access-guard.ts'
import { apiKeyAuth, apiKeyRoute } from '../middleware/api-key.ts'
import { requirePermission } from '../middleware/permissions.ts'
import { projectContext } from '../middleware/project-context.ts'
import { loadMemberAccess } from '../roles/access.ts'
import { PROJECT_TEAMS, requestViewer, resolveViewer } from '../roles/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import {
  type TaskScopeContext,
  taskDealLinkAllowed,
  taskInScope,
  taskOwnerAllowed,
  taskReadPredicate,
} from './scope.ts'

// Охват задач (тикет crm-tasks/03) на настоящем PostgreSQL: запросы идут ролью приложения в
// транзакции проекта (row-level security действует), права — из ролей проекта в базе.
//
// Проект А: админ (охват «все»), тимлид и его менеджер — команда «Північ», менеджер «Півдня» —
// команда «Південь», менеджер без команды. У каждого по задаче с темой-именем.

type Who = 'admin' | 'lead' | 'mate' | 'south' | 'loner'

const MANAGER = ROLE_TEMPLATES.find((t) => t.key === 'manager')?.permissions as RolePermissions

/** Права менеджера с другим охватом задач и (необязательно) сделок. */
function withScopes(
  tasks: { read: Scope; write: Scope },
  deals: { read: Scope; write: Scope } = { read: 'own', write: 'own' },
  base: RolePermissions = MANAGER,
): RolePermissions {
  return { ...base, scopes: { ...base.scopes, tasks, deals } }
}

describe('охват задач', () => {
  let h: ApiHarness
  let users: Record<Who, SignedInUser>
  let projectA: string
  let projectB: string
  let typeA: string
  /** id задачи проекта А по имени ответственного. */
  const taskOf = {} as Record<Who, string>
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_scope')
    const admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Задачі А')).id
    projectB = (await h.createProject(admin, 'Задачі Б')).id
    users = {
      admin,
      lead: await h.signIn(),
      mate: await h.signIn(),
      south: await h.signIn(),
      loner: await h.signIn(),
    }
    await h.addMember(projectA, users.lead.id, 'teamlead')
    await h.addMember(projectA, users.mate.id, 'manager')
    await h.addMember(projectA, users.south.id, 'manager')
    await h.addMember(projectA, users.loner.id, 'manager')
    await h.owner.transaction().execute(async (trx) => {
      const north = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Північ', lead_user_id: users.lead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('project_member')
        .set({ team_id: north.id })
        .where('project_id', '=', projectA)
        .where('user_id', 'in', [users.lead.id, users.mate.id])
        .execute()
      const south = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Південь', lead_user_id: users.south.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('project_member')
        .set({ team_id: south.id })
        .where('project_id', '=', projectA)
        .where('user_id', '=', users.south.id)
        .execute()
    })
    typeA = await taskType(projectA)
    for (const who of Object.keys(users) as Who[]) {
      taskOf[who] = await insertTask(projectA, typeA, users[who].id, who)
    }
    // Задача другого проекта: не видна в проекте А ни при каком охвате.
    await insertTask(projectB, await taskType(projectB), admin.id, 'чужий проєкт')
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function taskType(projectId: string): Promise<string> {
    const { id } = await h.owner
      .insertInto('task_type')
      .values({ project_id: projectId, name: 'Дзвінок', icon: 'call' })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function insertTask(projectId: string, typeId: string, ownerId: string, subject: string) {
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: projectId,
        type_id: typeId,
        subject,
        start_date: '2026-12-03',
        end_date: '2026-12-03',
        owner_id: ownerId,
        created_by: ownerId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Сделка проекта А с ответственным `owner` (null — общая очередь). */
  async function insertDeal(owner: string | null, { deleted = false } = {}): Promise<string> {
    counter += 1
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectA,
        code: `t${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectA, pipeline_id: pipeline.id, name: 'Новий лід', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectA, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectA,
        title: `Угода ${counter}`,
        pipeline_id: pipeline.id,
        stage_id: stage.id,
        owner_id: owner,
        primary_contact_id: contact.id,
        deleted_at: deleted ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return deal.id
  }

  /**
   * В транзакции проекта А ролью приложения: охват пользователя `who` — его команда из базы,
   * права — его роль в проекте или `permissions`.
   */
  function as<T>(
    who: Who,
    fn: (ctx: TaskScopeContext, trx: Transaction<Database>) => Promise<T>,
    permissions?: RolePermissions,
  ): Promise<T> {
    return withProject(h.appDb, projectA, async (trx) => {
      const access = await loadMemberAccess(trx, users[who].id)
      if (!access) throw new Error(`${who} не участник проекта А`)
      const viewer = await resolveViewer(trx, users[who].id, PROJECT_TEAMS)
      return fn({ db: trx, permissions: permissions ?? access.permissions, viewer }, trx)
    })
  }

  /** Темы задач проекта А, которые `who` видит через taskReadPredicate. */
  function visible(who: Who, permissions?: RolePermissions): Promise<string[]> {
    return as(
      who,
      async (ctx, trx) => {
        const rows = await trx
          .selectFrom('task')
          .select('subject')
          .where(taskReadPredicate(ctx))
          .orderBy('subject')
          .execute()
        return rows.map((r) => r.subject)
      },
      permissions,
    )
  }

  describe('шаблоны ролей', () => {
    it('охват задач каждого шаблона — как охват сделок той же роли', () => {
      for (const template of ROLE_TEMPLATES) {
        expect({ key: template.key, tasks: template.permissions.scopes.tasks }).toEqual({
          key: template.key,
          tasks: template.permissions.scopes.deals,
        })
      }
    })
  })

  describe('чтение: taskReadPredicate', () => {
    it('менеджер «свои» видит только задачи, где он ответственный', async () => {
      expect(await visible('mate')).toEqual(['mate'])
      expect(await visible('south')).toEqual(['south'])
    })

    it('тимлид «команда» видит задачи участников своей команды и свои, чужой команды — нет', async () => {
      expect(await visible('lead')).toEqual(['lead', 'mate'])
    })

    it('менеджер «команда» видит задачи тимлида и коллег своей команды', async () => {
      const team = withScopes({ read: 'team', write: 'team' })
      expect(await visible('mate', team)).toEqual(['lead', 'mate'])
    })

    it('вне команды «команда» равна «свои»', async () => {
      expect(await visible('loner', withScopes({ read: 'team', write: 'team' }))).toEqual(['loner'])
    })

    it('«все» — все задачи проекта, задачи другого проекта не видны', async () => {
      expect(await visible('admin')).toEqual(['admin', 'lead', 'loner', 'mate', 'south'])
      expect(await visible('mate', withScopes({ read: 'all', write: 'own' }))).toEqual([
        'admin',
        'lead',
        'loner',
        'mate',
        'south',
      ])
    })

    it('роль без права «задачи: смотреть» не видит ни одной задачи даже с охватом «все»', async () => {
      const blind = withScopes({ read: 'all', write: 'all' })
      blind.actions = { ...blind.actions, tasks: [] }
      expect(await visible('mate', blind)).toEqual([])
    })

    it('охват чтения берётся из чтения, а не из записи', async () => {
      expect(await visible('mate', withScopes({ read: 'own', write: 'all' }))).toEqual(['mate'])
      expect(await visible('lead', withScopes({ read: 'team', write: 'own' }))).toEqual([
        'lead',
        'mate',
      ])
    })

    it('id пользователей уходят параметрами запроса, а не текстом', async () => {
      const compiled = await as('lead', async (ctx, trx) =>
        trx
          .selectFrom('task')
          .select('id')
          .where(
            taskReadPredicate({
              ...ctx,
              viewer: { userId: "x' or 1=1 --", teamUserIds: ['y'] },
            }),
          )
          .compile(),
      )
      expect(compiled.sql).toContain('"task"."owner_id" in ($1, $2)')
      expect(compiled.parameters).toEqual(["x' or 1=1 --", 'y'])
    })
  })

  describe('одна задача: taskInScope', () => {
    const inScope = (
      who: Who,
      owner: Who,
      access: 'read' | 'write',
      permissions?: RolePermissions,
    ) =>
      as(who, async (ctx) => taskInScope(ctx, { owner_id: users[owner].id }, access), permissions)

    it('менеджер «свои»: своя — читать и менять; чужая — ни то ни другое', async () => {
      expect(await inScope('mate', 'mate', 'read')).toBe(true)
      expect(await inScope('mate', 'mate', 'write')).toBe(true)
      expect(await inScope('mate', 'lead', 'read')).toBe(false)
      expect(await inScope('mate', 'lead', 'write')).toBe(false)
    })

    it('тимлид «команда»: задача своего менеджера — да, другой команды — нет', async () => {
      expect(await inScope('lead', 'mate', 'write')).toBe(true)
      expect(await inScope('lead', 'south', 'read')).toBe(false)
      expect(await inScope('lead', 'south', 'write')).toBe(false)
    })

    it('«все»: любая задача проекта', async () => {
      expect(await inScope('admin', 'loner', 'read')).toBe(true)
      expect(await inScope('admin', 'loner', 'write')).toBe(true)
    })

    it('чтение и запись проверяются отдельно: «видеть команду, менять свои»', async () => {
      const split = withScopes({ read: 'team', write: 'own' })
      expect(await inScope('lead', 'mate', 'read', split)).toBe(true)
      expect(await inScope('lead', 'mate', 'write', split)).toBe(false)
      expect(await inScope('lead', 'lead', 'write', split)).toBe(true)
    })

    it('запись шире чтения не даёт менять задачу, которую не видно', async () => {
      const wide = withScopes({ read: 'own', write: 'all' })
      expect(await inScope('mate', 'south', 'write', wide)).toBe(false)
      expect(await inScope('mate', 'mate', 'write', wide)).toBe(true)
    })

    it('без права «задачи: смотреть» — отказ при любом охвате', async () => {
      const blind = withScopes({ read: 'all', write: 'all' })
      blind.actions = { ...blind.actions, tasks: ['edit'] }
      expect(await inScope('mate', 'mate', 'read', blind)).toBe(false)
      expect(await inScope('mate', 'mate', 'write', blind)).toBe(false)
    })
  })

  describe('ответственный: taskOwnerAllowed', () => {
    const allowed = (who: Who, owner: Who, permissions?: RolePermissions) =>
      as(who, async (ctx) => taskOwnerAllowed(ctx, users[owner].id), permissions)

    it('менеджер «свои» назначает только себя', async () => {
      expect(await allowed('mate', 'mate')).toBe(true)
      expect(await allowed('mate', 'lead')).toBe(false)
      expect(await allowed('mate', 'south')).toBe(false)
    })

    it('тимлид «команда» — участников своей команды, не другой', async () => {
      expect(await allowed('lead', 'mate')).toBe(true)
      expect(await allowed('lead', 'lead')).toBe(true)
      expect(await allowed('lead', 'south')).toBe(false)
      expect(await allowed('lead', 'loner')).toBe(false)
    })

    it('«все» — любого участника', async () => {
      expect(await allowed('admin', 'south')).toBe(true)
    })

    it('решает охват записи, а не чтения', async () => {
      const readAll = withScopes({ read: 'all', write: 'own' })
      expect(await allowed('mate', 'south', readAll)).toBe(false)
      expect(await allowed('mate', 'mate', readAll)).toBe(true)
      const writeTeam = withScopes({ read: 'own', write: 'team' })
      expect(await allowed('lead', 'mate', writeTeam)).toBe(true)
    })

    it('без права «задачи: смотреть» никого', async () => {
      const blind = withScopes({ read: 'all', write: 'all' })
      blind.actions = { ...blind.actions, tasks: ['create'] }
      expect(await allowed('mate', 'mate', blind)).toBe(false)
    })
  })

  describe('привязка к сделке: taskDealLinkAllowed', () => {
    let deals: Record<'mate' | 'lead' | 'south' | 'queue' | 'trashed' | 'merged', string>

    beforeAll(async () => {
      deals = {
        mate: await insertDeal(users.mate.id),
        lead: await insertDeal(users.lead.id),
        south: await insertDeal(users.south.id),
        queue: await insertDeal(null),
        trashed: await insertDeal(users.mate.id, { deleted: true }),
        merged: await insertDeal(users.mate.id),
      }
      await h.owner
        .updateTable('deal')
        .set({ merged_into_id: deals.mate, merged_at: new Date() })
        .where('id', '=', deals.merged)
        .execute()
    })

    const link = (who: Who, dealId: string, permissions?: RolePermissions) =>
      as(who, (ctx) => taskDealLinkAllowed(ctx, dealId), permissions)

    it('менеджер «свои»: своя сделка и общая очередь — да, чужая — отказ', async () => {
      expect(await link('mate', deals.mate)).toBe(true)
      expect(await link('mate', deals.queue)).toBe(true)
      expect(await link('mate', deals.lead)).toBe(false)
      expect(await link('mate', deals.south)).toBe(false)
    })

    it('тимлид «команда»: сделка менеджера — да, другой команды — отказ', async () => {
      expect(await link('lead', deals.mate)).toBe(true)
      expect(await link('lead', deals.south)).toBe(false)
    })

    it('«все» — любая сделка проекта', async () => {
      expect(await link('admin', deals.south)).toBe(true)
    })

    it('решает охват сделок, а не задач', async () => {
      // Задачи — «все», сделки — «свои»: сделка коллеги не привязывается.
      const tasksAll = withScopes({ read: 'all', write: 'all' }, { read: 'own', write: 'own' })
      expect(await link('mate', deals.south, tasksAll)).toBe(false)
      // Задачи — «свои», сделки — «все»: привязывается.
      const dealsAll = withScopes({ read: 'own', write: 'own' }, { read: 'all', write: 'all' })
      expect(await link('mate', deals.south, dealsAll)).toBe(true)
    })

    it('сделка, которую видно, но нельзя менять, — отказ', async () => {
      const readOnly = withScopes({ read: 'own', write: 'own' }, { read: 'all', write: 'own' })
      expect(await link('mate', deals.south, readOnly)).toBe(false)
      expect(await link('mate', deals.mate, readOnly)).toBe(true)
    })

    it('без права «сделки: смотреть» — отказ даже с охватом «все»', async () => {
      const blind = withScopes({ read: 'own', write: 'own' }, { read: 'all', write: 'all' })
      blind.actions = { ...blind.actions, deals: [] }
      expect(await link('mate', deals.queue, blind)).toBe(false)
    })

    it('сделка в корзине, слитая, несуществующая, не uuid и другого проекта — отказ', async () => {
      const all = fullPermissions()
      expect(await link('admin', deals.trashed, all)).toBe(false)
      expect(await link('admin', deals.merged, all)).toBe(false)
      expect(await link('admin', randomUUID(), all)).toBe(false)
      expect(await link('admin', 'не-uuid', all)).toBe(false)
      // Сделка общей очереди проекта Б: из контекста проекта А её не видно.
      expect(await link('admin', await foreignDeal(), all)).toBe(false)
    })

    async function foreignDeal(): Promise<string> {
      const pipeline = await h.owner
        .insertInto('pipeline')
        .values({ project_id: projectB, code: 'fb', name: 'Воронка Б', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectB, pipeline_id: pipeline.id, name: 'Новий лід', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: projectB, first_name: 'Чужий', last_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { id } = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectB,
          title: 'Угода Б',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          owner_id: null,
          primary_contact_id: contact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }
  })

  describe('ключ API — охват своей роли тем же путём, что сессия', () => {
    // Маршрут-проба собран как маршруты /v1 в app.ts: ключ проверяет apiKeyAuth, сессию —
    // accessGuard, проект — projectContext, право — requirePermission; охват — requestViewer.
    function probeApp() {
      const sessionGuard = accessGuard(h.auth)
      return new Hono<AccessEnv>()
        .use('*', apiKeyAuth(h.appDb, h.auth))
        .use('*', (c, next) => (c.get('apiKey') ? next() : sessionGuard(c, next)))
        .use('*', projectContext(h.appDb))
        .get('/tasks', apiKeyRoute, requirePermission('tasks', 'view'), async (c) => {
          const db = c.get('db')
          const ctx = {
            db,
            permissions: c.get('access').permissions,
            viewer: await requestViewer(db, c.get('actor')),
          }
          const rows = await db
            .selectFrom('task')
            .select('subject')
            .where(taskReadPredicate(ctx))
            .orderBy('subject')
            .execute()
          return c.json(rows.map((r) => r.subject))
        })
    }
    let app: ReturnType<typeof probeApp>

    beforeAll(() => {
      app = probeApp()
    })

    async function subjects(res: Response): Promise<string[]> {
      const text = await res.text()
      expect(res.status, text).toBe(200)
      return JSON.parse(text) as string[]
    }

    async function keyWith(permissions: RolePermissions) {
      return createApiKey(h, users.admin, projectA, await createRole(h, projectA, permissions))
    }

    it('сессия: менеджер «свои» — своя задача, тимлид «команда» — задачи команды', async () => {
      expect(
        await subjects(await users.mate.call(app, 'GET', '/tasks', { project: projectA })),
      ).toEqual(['mate'])
      expect(
        await subjects(await users.lead.call(app, 'GET', '/tasks', { project: projectA })),
      ).toEqual(['lead', 'mate'])
    })

    it('ключ с охватом «свои» или «команда» не видит ни одной задачи: у ключа нет своих задач и команды', async () => {
      const own = await keyWith(MANAGER)
      expect(await subjects(await own.call(app, 'GET', '/tasks'))).toEqual([])
      const team = await keyWith(withScopes({ read: 'team', write: 'team' }))
      expect(await subjects(await team.call(app, 'GET', '/tasks'))).toEqual([])
    })

    it('ключ с охватом «все» видит все задачи своего проекта', async () => {
      const all = await keyWith(withScopes({ read: 'all', write: 'own' }))
      expect(await subjects(await all.call(app, 'GET', '/tasks'))).toEqual([
        'admin',
        'lead',
        'loner',
        'mate',
        'south',
      ])
    })

    it('ключ без права «задачи: смотреть» — 403, как сессия', async () => {
      const blindPermissions = withScopes({ read: 'all', write: 'all' })
      blindPermissions.actions = { ...blindPermissions.actions, tasks: [] }
      const blind = await keyWith(blindPermissions)
      expect((await blind.call(app, 'GET', '/tasks')).status).toBe(403)
    })

    it('ключ «свои» не может назначить ответственного и менять задачи; ключ «все» — может', async () => {
      const ownViewer = { userId: null, teamUserIds: [], apiKeyId: randomUUID() }
      const ownCtx = { permissions: MANAGER, viewer: ownViewer }
      expect(taskOwnerAllowed(ownCtx, users.mate.id)).toBe(false)
      expect(taskInScope(ownCtx, { owner_id: users.mate.id }, 'read')).toBe(false)
      const allCtx = { permissions: withScopes({ read: 'all', write: 'all' }), viewer: ownViewer }
      expect(taskOwnerAllowed(allCtx, users.mate.id)).toBe(true)
      expect(taskInScope(allCtx, { owner_id: users.mate.id }, 'write')).toBe(true)
    })
  })
})
