import { randomUUID } from 'node:crypto'
import {
  type CreatedMemberResponse,
  fullPermissions,
  type MemberListEntry,
  type MemberSummary,
  type ProjectSummary,
  ROLE_TEMPLATES,
  type RolePermissions,
  type RoleSummary,
  type TeamSummary,
} from '@alpi/shared'
import { Hono } from 'hono'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { accessGuard } from '../auth/access-guard.ts'
import type { Ctx } from '../contacts/http.ts'
import { exportPortions } from '../export/portion.ts'
import { type ProjectEnv, projectContext } from '../middleware/project-context.ts'
import { withSyncProject } from '../pipedrive-sync/context.ts'
import { ensureMember, upsertUser } from '../pipedrive-sync/users.ts'
import {
  type ApiHarness,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole as createKeyRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { totp } from '../testing/totp.ts'
import { teamIdsOf } from './member-teams.ts'

// Участники проекта: список, добавление существующего и нового пользователя, назначение роли и
// команды, отключение участия — на настоящем PostgreSQL, API ходит ролью приложения.

const MANAGER = ROLE_TEMPLATES.find((t) => t.key === 'manager')?.permissions as RolePermissions

// Кадровик: «пользователи и роли» (смотреть, создавать, изменять), сделки — смотреть свои.
const HR = {
  ...MANAGER,
  actions: {
    ...Object.fromEntries(Object.keys(MANAGER.actions).map((k) => [k, []])),
    deals: ['view'],
    users_roles: ['view', 'create', 'edit'],
  },
  standalone: [],
} as unknown as RolePermissions
// Узкая роль: прав не больше, чем у кадровика.
const NARROW = { ...HR, actions: { ...HR.actions, users_roles: [] } } as RolePermissions

describe('участники проекта', () => {
  let h: ApiHarness
  let systemOwner: SignedInUser
  let projectId: string
  let roles: RoleSummary[]

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_members')
    systemOwner = await h.signIn('owner')
    projectId = (await h.createProject(systemOwner, 'Учасники')).id
    roles = await rolesOf(projectId)
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function rolesOf(id: string): Promise<RoleSummary[]> {
    const res = await systemOwner.api('GET', '/roles', { project: id })
    expect(res.status).toBe(200)
    return (await res.json()) as RoleSummary[]
  }

  const roleId = (key: string, list = roles) => {
    const role = list.find((r) => r.templateKey === key)
    if (!role) throw new Error(`нет роли ${key}`)
    return role.id
  }

  const asAdmin = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
    systemOwner.api(method, path, { project: projectId, ...(body === undefined ? {} : { body }) })

  async function member(userId: string, id = projectId) {
    return h.owner
      .selectFrom('project_member as m')
      .select([
        'm.role_id',
        teamIdsOf('m').as('team_ids'),
        'm.accepts_new_deals',
        'm.disabled_at',
        'm.disabled_by',
      ])
      .where('m.project_id', '=', id)
      .where('m.user_id', '=', userId)
      .executeTakeFirst()
  }

  async function newMember(templateKey = 'manager'): Promise<SignedInUser> {
    const user = await h.signIn()
    await h.addMember(projectId, user.id, templateKey)
    return user
  }

  async function body(res: Response) {
    return { status: res.status, body: await res.json() }
  }

  /** Отказ в формате RFC 9457: статус и тело без общей части (type, title, status). */
  async function refusal(res: Response) {
    return { status: res.status, body: await problemOf(res) }
  }

  describe('список и добавление', () => {
    it('список: роль, команда, приём сделок, отключён ли', async () => {
      const res = await asAdmin('GET', '/members?include=records')
      expect(res.status).toBe(200)
      const list = (await res.json()) as MemberListEntry[]
      expect(list.find((m) => m.userId === systemOwner.id)).toEqual({
        userId: systemOwner.id,
        email: systemOwner.email,
        name: 'Власник',
        roleId: roleId('admin'),
        teamId: null,
        teamIds: [],
        acceptsNewDeals: true,
        disabled: false,
        hasPassword: true,
        systemOwner: true,
        records: { deals: 0, tasks: 0, contacts: 0, organizations: 0 },
        closedRecords: { deals: 0, tasks: 0 },
        transferJobId: null,
      })
    })

    it('существующий пользователь по email: входит в проект с выданной ролью', async () => {
      const user = await h.signIn()
      expect((await user.api('GET', '/project', { project: projectId })).status).toBe(403)
      const res = await asAdmin('POST', '/members', {
        email: `  ${user.email.toUpperCase()} `,
        roleId: roleId('manager'),
      })
      expect(res.status).toBe(201)
      expect(((await res.json()) as MemberSummary).roleId).toBe(roleId('manager'))
      expect((await user.api('GET', '/project', { project: projectId })).status).toBe(200)
      expect(
        await body(
          await asAdmin('POST', '/members', { email: user.email, roleId: roleId('head') }),
        ),
      ).toEqual({ status: 409, body: { code: 'MEMBER_EXISTS' } })
      expect((await member(user.id))?.role_id).toBe(roleId('manager'))
    })

    it('неизвестный email — 404; неверное тело — 400', async () => {
      expect(
        await body(
          await asAdmin('POST', '/members', {
            email: 'nobody@example.test',
            roleId: roleId('manager'),
          }),
        ),
      ).toEqual({ status: 404, body: { code: 'USER_NOT_FOUND' } })
      expect(
        (await asAdmin('POST', '/members', { email: 'not-an-email', roleId: roleId('manager') }))
          .status,
      ).toBe(400)
      expect(
        (await asAdmin('POST', '/members', { email: 'a@example.test', roleId: 'x' })).status,
      ).toBe(400)
    })
  })

  describe('новый пользователь с временным паролем', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('пароль показан один раз; при первом входе — сначала смена пароля, потом 2FA', async () => {
      const logged: unknown[][] = []
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          logged.push(args)
        })
      }
      const email = `new-${Date.now()}@example.test`
      const res = await asAdmin('POST', '/members/new', {
        email,
        name: 'Новенький',
        roleId: roleId('manager'),
      })
      expect(res.status).toBe(201)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const created = (await res.json()) as CreatedMemberResponse
      const password = created.temporaryPassword
      expect(password).toMatch(/^[A-Za-z0-9_-]{16}$/)
      expect(created.member).toMatchObject({ email, name: 'Новенький', roleId: roleId('manager') })
      // Пароль не попал в журнал и не хранится открытым текстом.
      expect(JSON.stringify(logged)).not.toContain(password)
      const account = await h.owner
        .selectFrom('account')
        .select('password')
        .where('user_id', '=', created.member.userId)
        .executeTakeFirstOrThrow()
      expect(account.password).not.toContain(password)
      const user = await h.owner
        .selectFrom('user')
        .select(['role', 'must_change_password'])
        .where('id', '=', created.member.userId)
        .executeTakeFirstOrThrow()
      // Не владелец системы, пароль нужно сменить.
      expect(user).toEqual({ role: 'user', must_change_password: true })

      const browser = h.browser()
      // Второй вход тем же временным паролем — как тот, кто создал учётную запись.
      const creatorCopy = h.browser()
      for (const b of [browser, creatorCopy]) {
        expect(
          (await b.api('POST', '/auth/sign-in/email', { body: { email, password } })).status,
        ).toBe(200)
      }
      // До смены пароля — ни API, ни проекта, ни настройки 2FA.
      for (const [method, path, options] of [
        ['GET', '/me', {}],
        ['GET', '/project', { project: projectId }],
        ['POST', '/auth/two-factor/enable', { body: { password } }],
      ] as const) {
        expect({ path, ...(await refusal(await browser.api(method, path, options))) }).toEqual({
          path,
          status: 403,
          body: { code: 'PASSWORD_CHANGE_REQUIRED' },
        })
      }
      expect((await browser.api('GET', '/auth/get-session')).status).toBe(200)
      // Неудачная смена (неверный текущий пароль) флаг не снимает.
      const wrong = await browser.api('POST', '/auth/change-password', {
        body: { currentPassword: 'wrong-password-1', newPassword: 'new-password-123' },
      })
      expect(wrong.status).toBe(400)
      expect((await browser.api('GET', '/me')).status).toBe(403)
      // «Смена» на тот же пароль — отказ, флаг остаётся.
      expect(
        await body(
          await browser.api('POST', '/auth/change-password', {
            body: { currentPassword: password, newPassword: password },
          }),
        ),
      ).toMatchObject({ status: 400, body: { code: 'PASSWORD_UNCHANGED' } })
      expect((await browser.api('GET', '/me')).status).toBe(403)

      // Клиент не просит закрыть другие сессии — сервер закрывает их сам.
      const newPassword = 'new-password-123'
      const changed = await browser.api('POST', '/auth/change-password', {
        body: { currentPassword: password, newPassword, revokeOtherSessions: false },
      })
      expect(changed.status).toBe(200)
      expect(await (await creatorCopy.api('GET', '/auth/get-session')).json()).toBeNull()
      expect(
        (
          await h.owner
            .selectFrom('user')
            .select('must_change_password')
            .where('id', '=', created.member.userId)
            .executeTakeFirstOrThrow()
        ).must_change_password,
      ).toBe(false)
      // Теперь — настройка 2FA, и только она.
      expect(await refusal(await browser.api('GET', '/me'))).toEqual({
        status: 403,
        body: { code: 'TWO_FACTOR_SETUP_REQUIRED' },
      })
      const enabled = await browser.api('POST', '/auth/two-factor/enable', {
        body: { password: newPassword },
      })
      expect(enabled.status).toBe(200)
      const { totpURI } = (await enabled.json()) as { totpURI: string }
      const secret = new URL(totpURI).searchParams.get('secret') ?? ''
      expect(
        (
          await browser.api('POST', '/auth/two-factor/verify-totp', {
            body: { code: totp(secret) },
          })
        ).status,
      ).toBe(200)
      expect((await browser.api('GET', '/project', { project: projectId })).status).toBe(200)
    })

    it('email уже занят — 409 EMAIL_TAKEN, учётная запись не создана', async () => {
      const res = await asAdmin('POST', '/members/new', {
        email: systemOwner.email,
        name: 'Двійник',
        roleId: roleId('manager'),
      })
      expect(await body(res)).toEqual({ status: 409, body: { code: 'EMAIL_TAKEN' } })
    })
  })

  describe('журнал действий', () => {
    async function journal(entityId: string) {
      return h.owner
        .selectFrom('audit_log')
        .select(['action', 'actor_id', 'entity_type', 'details'])
        .where('project_id', '=', projectId)
        .where('entity_id', '=', entityId)
        .orderBy('occurred_at')
        .orderBy('id')
        .execute()
    }

    /** Пока выполняется `fn`, любая вставка в журнал проекта падает с ошибкой. */
    async function withBrokenJournal(fn: () => Promise<void>) {
      await sql`
        create function public.test_broken_members_journal() returns trigger language plpgsql
        as $$ begin raise exception 'журнал недоступен'; end $$
      `.execute(h.owner)
      await sql`
        create trigger test_broken_members_journal before insert on audit_log
          for each row execute function public.test_broken_members_journal()
      `.execute(h.owner)
      try {
        await fn()
      } finally {
        await sql`drop trigger test_broken_members_journal on audit_log`.execute(h.owner)
        await sql`drop function public.test_broken_members_journal()`.execute(h.owner)
      }
    }

    it('добавление, смена роли, отключение и включение пишутся той же транзакцией', async () => {
      const user = await h.signIn()
      expect(
        (await asAdmin('POST', '/members', { email: user.email, roleId: roleId('manager') }))
          .status,
      ).toBe(201)
      expect(
        (await asAdmin('PUT', `/members/${user.id}/role`, { roleId: roleId('head') })).status,
      ).toBe(200)
      expect((await asAdmin('POST', `/members/${user.id}/disable`)).status).toBe(200)
      expect((await asAdmin('POST', `/members/${user.id}/enable`)).status).toBe(200)
      expect(await journal(user.id)).toEqual([
        {
          action: 'member.added',
          actor_id: systemOwner.id,
          entity_type: 'user',
          details: {
            after: {
              roleId: roleId('manager'),
              roleName: 'Менеджер',
            },
          },
        },
        {
          action: 'member.role_changed',
          actor_id: systemOwner.id,
          entity_type: 'user',
          details: {
            before: { roleId: roleId('manager'), roleName: 'Менеджер' },
            after: { roleId: roleId('head'), roleName: 'Керівник' },
          },
        },
        { action: 'member.disabled', actor_id: systemOwner.id, entity_type: 'user', details: {} },
        { action: 'member.enabled', actor_id: systemOwner.id, entity_type: 'user', details: {} },
      ])
    })

    it('новая учётная запись — member.created без временного пароля', async () => {
      const res = await asAdmin('POST', '/members/new', {
        email: `journal-${Date.now()}@example.test`,
        name: 'Журнальний',
        roleId: roleId('manager'),
      })
      expect(res.status).toBe(201)
      const { member, temporaryPassword } = (await res.json()) as CreatedMemberResponse
      const rows = await journal(member.userId)
      expect(rows.map((r) => r.action)).toEqual(['member.created'])
      expect(JSON.stringify(rows)).not.toContain(temporaryPassword)
    })

    it('журнал не пишется — действие откатывается (500)', async () => {
      const outsider = await h.signIn()
      const enabled = await newMember()
      await withBrokenJournal(async () => {
        const added = await asAdmin('POST', '/members', {
          email: outsider.email,
          roleId: roleId('manager'),
        })
        expect(added.status).toBe(500)
        expect((await asAdmin('POST', `/members/${enabled.id}/disable`)).status).toBe(500)
        expect(
          (await asAdmin('PUT', `/members/${enabled.id}/role`, { roleId: roleId('head') })).status,
        ).toBe(500)
      })
      expect(await member(outsider.id)).toBeUndefined()
      expect(await member(enabled.id)).toMatchObject({
        disabled_at: null,
        role_id: roleId('manager'),
      })
      expect(await journal(enabled.id)).toEqual([])
    })

    it('владельцу системы /admin/update-user и /admin/set-user-password выключены', async () => {
      const user = await h.signIn()
      const updated = await systemOwner.api('POST', '/auth/admin/update-user', {
        body: { userId: user.id, data: { name: 'Підмінений' } },
      })
      expect(updated.status).toBe(404)
      const password = await systemOwner.api('POST', '/auth/admin/set-user-password', {
        body: { userId: user.id, newPassword: 'owner-knows-it-1' },
      })
      expect(password.status).toBe(404)
      const row = await h.owner
        .selectFrom('user')
        .select('name')
        .where('id', '=', user.id)
        .executeTakeFirstOrThrow()
      expect(row.name).toBe('Користувач')
      const browser = h.browser()
      expect(
        (
          await browser.api('POST', '/auth/sign-in/email', {
            body: { email: user.email, password: 'owner-knows-it-1' },
          })
        ).status,
      ).toBe(401)
    })
  })

  describe('отключение участия', () => {
    const sessionsOf = async (userId: string) =>
      (await h.owner.selectFrom('session').select('id').where('user_id', '=', userId).execute())
        .length

    it('в другом проекте отключённый работает с той же сессией; последнего участия нет — сессии завершены', async () => {
      const user = await newMember()
      const other = (await h.createProject(systemOwner, 'Другий проєкт')).id
      await h.addMember(other, user.id, 'manager')

      expect((await asAdmin('POST', `/members/${user.id}/disable`)).status).toBe(200)
      expect((await user.api('GET', '/project', { project: projectId })).status).toBe(403)
      expect((await user.api('GET', '/project', { project: other })).status).toBe(200)
      expect(await sessionsOf(user.id)).toBeGreaterThan(0)

      const last = await systemOwner.api('POST', `/members/${user.id}/disable`, { project: other })
      expect(last.status).toBe(200)
      expect(await sessionsOf(user.id)).toBe(0)
      expect((await user.api('GET', '/project', { project: other })).status).toBe(401)
    })

    /** Приложение с маршрутами, которые ждут `during`: запрос начат до отключения. */
    function slowApp(during: () => Promise<unknown>): Target {
      return new Hono<ProjectEnv>()
        .use('*', accessGuard(h.auth))
        .use('*', projectContext(h.appDb))
        .get('/slow', async (c) => {
          await during()
          return c.json({ ok: true })
        })
        .post('/slow', async (c) => {
          await c
            .get('db')
            .insertInto('contact')
            .values({ project_id: projectId, first_name: 'Повільний запит' })
            .execute()
          await during()
          return c.json({ ok: true }, 201)
        }) as unknown as Target
    }
    const slowContacts = async () =>
      (
        await h.owner
          .selectFrom('contact')
          .select('id')
          .where('first_name', '=', 'Повільний запит')
          .execute()
      ).length

    it('запись, начатая до отключения, не сохраняется: 403; без отключения сохраняется', async () => {
      const user = await newMember()
      const post = (target: Target) => user.call(target, 'POST', '/slow', { project: projectId })
      const refused = await post(
        slowApp(async () => {
          expect((await asAdmin('POST', `/members/${user.id}/disable`)).status).toBe(200)
        }),
      )
      expect(await refusal(refused)).toEqual({ status: 403, body: { code: 'PROJECT_FORBIDDEN' } })
      expect(await slowContacts()).toBe(0)

      const active = await newMember()
      const saved = await active.call(
        slowApp(async () => {}),
        'POST',
        '/slow',
        { project: projectId },
      )
      expect(saved.status).toBe(201)
      expect(await slowContacts()).toBe(1)
    })

    it('выгрузка, начатая до отключения, обрывается на следующей порции', async () => {
      const user = await newMember()
      const context: Record<string, unknown> = {
        projectId,
        actor: { type: 'user', userId: user.id },
      }
      const portion = exportPortions(
        { get: (key: string) => context[key] } as unknown as Ctx,
        h.appDb,
      )
      const contacts = () =>
        portion((trx) => trx.selectFrom('contact').select('id').limit(1).execute())
      await expect(contacts()).resolves.toBeInstanceOf(Array)
      expect((await asAdmin('POST', `/members/${user.id}/disable`)).status).toBe(200)
      await expect(contacts()).rejects.toThrow('доступ к проекту закончился')
    })

    it('открытые сделки отключению не мешают: число записей — в списке участников', async () => {
      const user = await newMember()
      const place = await h.owner
        .selectFrom('stage')
        .select(['id', 'pipeline_id'])
        .where('project_id', '=', projectId)
        .executeTakeFirst()
      const pipelineId =
        place?.pipeline_id ??
        (
          await h.owner
            .insertInto('pipeline')
            .values({ project_id: projectId, code: 'leave', name: 'Воронка', position: 1 })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id
      const stageId =
        place?.id ??
        (
          await h.owner
            .insertInto('stage')
            .values({ project_id: projectId, pipeline_id: pipelineId, name: 'Етап', position: 1 })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: 'Клієнт', owner_id: user.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: 'Угода',
          pipeline_id: pipelineId,
          stage_id: stageId,
          owner_id: user.id,
          primary_contact_id: contact.id,
        })
        .execute()
      expect((await asAdmin('POST', `/members/${user.id}/disable`)).status).toBe(200)
      const list = (await (
        await asAdmin('GET', '/members?include=records')
      ).json()) as MemberListEntry[]
      expect(list.find((m) => m.userId === user.id)).toMatchObject({
        disabled: true,
        records: { deals: 1, tasks: 0, contacts: 1, organizations: 0 },
        transferJobId: null,
      })
    })

    it('отключённый не входит в проект (403) и не видит его в списке; включение возвращает', async () => {
      const user = await newMember()
      // Есть ещё проект: иначе отключение завершило бы и сессию.
      const other = (await h.createProject(systemOwner, 'Ще один проєкт')).id
      await h.addMember(other, user.id, 'manager')
      const res = await asAdmin('POST', `/members/${user.id}/disable`)
      expect(res.status).toBe(200)
      const row = await member(user.id)
      expect(row?.disabled_at).not.toBeNull()
      expect(row?.disabled_by).toBe(systemOwner.id)
      expect(await refusal(await user.api('GET', '/project', { project: projectId }))).toEqual({
        status: 403,
        body: { code: 'PROJECT_FORBIDDEN' },
      })
      const projects = (await (await user.api('GET', '/projects')).json()) as ProjectSummary[]
      expect(projects.map((p) => p.id)).not.toContain(projectId)
      // Участие и учётная запись остаются: отключённый — в истории.
      expect(
        ((await (await asAdmin('GET', '/members')).json()) as MemberSummary[]).find(
          (m) => m.userId === user.id,
        ),
      ).toMatchObject({ disabled: true })

      expect((await asAdmin('POST', `/members/${user.id}/enable`)).status).toBe(200)
      expect((await user.api('GET', '/project', { project: projectId })).status).toBe(200)
    })

    it('последнего администратора не отключить — 409 LAST_ADMIN; второго — можно', async () => {
      expect(await body(await asAdmin('POST', `/members/${systemOwner.id}/disable`))).toEqual({
        status: 409,
        body: { code: 'LAST_ADMIN' },
      })
      expect((await member(systemOwner.id))?.disabled_at).toBeNull()
      const second = await newMember('admin')
      expect((await asAdmin('POST', `/members/${second.id}/disable`)).status).toBe(200)
      // Отключённый администратор не считается: первого всё ещё не отключить.
      expect((await asAdmin('POST', `/members/${systemOwner.id}/disable`)).status).toBe(409)
    })

    it('«принимает новые сделки» меняется', async () => {
      const user = await newMember()
      const res = await asAdmin('PUT', `/members/${user.id}/accepts-new-deals`, {
        acceptsNewDeals: false,
      })
      expect(res.status).toBe(200)
      expect((await member(user.id))?.accepts_new_deals).toBe(false)
      expect(
        (await asAdmin('PUT', `/members/${user.id}/accepts-new-deals`, { acceptsNewDeals: 'no' }))
          .status,
      ).toBe(400)
    })
  })

  describe('право «пользователи и роли» не даёт захватить проект', () => {
    // X — кадровик, Y — менеджер (прав больше, чем у кадровика), N — участник с узкой ролью.
    let hr: RoleSummary
    let narrow: RoleSummary
    let x: SignedInUser
    let y: SignedInUser
    let n: SignedInUser
    let team: TeamSummary

    async function createRole(name: string, permissions: RolePermissions) {
      const res = await asAdmin('POST', '/roles', { name, permissions })
      expect(res.status).toBe(201)
      return (await res.json()) as RoleSummary
    }

    beforeAll(async () => {
      hr = await createRole('Кадровик', HR)
      narrow = await createRole('Вузька', NARROW)
      x = await newMember()
      y = await newMember()
      n = await newMember()
      for (const [user, role] of [
        [x, hr],
        [n, narrow],
      ] as const) {
        expect((await asAdmin('PUT', `/members/${user.id}/role`, { roleId: role.id })).status).toBe(
          200,
        )
      }
      const created = await asAdmin('POST', '/teams', { name: 'Захоплення', leadUserId: y.id })
      expect(created.status).toBe(201)
      team = (await created.json()) as TeamSummary
    })

    const asX = (method: 'POST' | 'PUT', path: string, payload?: unknown) =>
      x.api(method, path, {
        project: projectId,
        ...(payload === undefined ? {} : { body: payload }),
      })

    async function expectDenied(res: Response, code: string) {
      expect(await body(res)).toEqual({ status: 403, body: { code } })
    }

    it('добавить существующего с ролью администратора или шире своей — нельзя', async () => {
      const outsider = await h.signIn()
      await expectDenied(
        await asX('POST', '/members', { email: outsider.email, roleId: roleId('admin') }),
        'ADMIN_ONLY',
      )
      await expectDenied(
        await asX('POST', '/members', { email: outsider.email, roleId: roleId('manager') }),
        'EXCEEDS_OWN_PERMISSIONS',
      )
      expect(await member(outsider.id)).toBeUndefined()
      // Не шире своей — можно.
      expect(
        (await asX('POST', '/members', { email: outsider.email, roleId: narrow.id })).status,
      ).toBe(201)
    })

    it('завести нового с ролью администратора — нельзя, учётная запись не создаётся', async () => {
      const email = `escalate-${Date.now()}@example.test`
      await expectDenied(
        await asX('POST', '/members/new', { email, name: 'Захоплювач', roleId: roleId('admin') }),
        'ADMIN_ONLY',
      )
      await expectDenied(
        await asX('POST', '/members/new', {
          email,
          name: 'Захоплювач',
          roleId: roleId('manager'),
        }),
        'EXCEEDS_OWN_PERMISSIONS',
      )
      const users = await h.owner
        .selectFrom('user')
        .select('id')
        .where('email', '=', email)
        .execute()
      expect(users).toEqual([])
    })

    it('участие администратора, своё участие и участие того, у кого прав больше, — нельзя', async () => {
      await expectDenied(await asX('POST', `/members/${systemOwner.id}/disable`), 'ADMIN_ONLY')
      await expectDenied(await asX('POST', `/members/${x.id}/disable`), 'OWN_MEMBERSHIP')
      await expectDenied(
        await asX('POST', `/members/${y.id}/disable`),
        'TARGET_EXCEEDS_OWN_PERMISSIONS',
      )
      await expectDenied(
        await asX('PUT', `/members/${y.id}/accepts-new-deals`, { acceptsNewDeals: false }),
        'TARGET_EXCEEDS_OWN_PERMISSIONS',
      )
      expect((await member(systemOwner.id))?.disabled_at).toBeNull()
      expect((await member(y.id))?.disabled_at).toBeNull()
      expect((await member(x.id))?.team_ids).toEqual([])
      // Участника с узкой ролью — можно.
      expect((await asX('POST', `/members/${n.id}/disable`)).status).toBe(200)
      expect((await asX('POST', `/members/${n.id}/enable`)).status).toBe(200)
    })

    it('команды и их состав меняет только администратор — и через новую учётную запись тоже', async () => {
      // Атака: завести учётную запись (её временный пароль X видит) сразу в чужую команду.
      const email = `team-${Date.now()}@example.test`
      await expectDenied(
        await asX('POST', '/members/new', {
          email,
          name: 'Агент',
          roleId: narrow.id,
          teamId: team.id,
        }),
        'TEAMS_ADMIN_ONLY',
      )
      expect(
        await h.owner.selectFrom('user').select('id').where('email', '=', email).execute(),
      ).toEqual([])
      // Существующего — тоже не сразу в команду.
      const outsider = await h.signIn()
      await expectDenied(
        await asX('POST', '/members', {
          email: outsider.email,
          roleId: narrow.id,
          teamId: team.id,
        }),
        'TEAMS_ADMIN_ONLY',
      )
      expect(await member(outsider.id)).toBeUndefined()

      // Без команды завести можно, но ни тимлидом, ни в команду её не поставить.
      const created = await asX('POST', '/members/new', {
        email,
        name: 'Агент',
        roleId: narrow.id,
      })
      expect(created.status).toBe(201)
      const agent = ((await created.json()) as CreatedMemberResponse).member.userId
      await expectDenied(
        await asX('POST', '/teams', { name: 'Агентурна', leadUserId: agent }),
        'TEAMS_ADMIN_ONLY',
      )
      await expectDenied(
        await asX('PUT', `/teams/${team.id}`, { leadUserId: agent }),
        'TEAMS_ADMIN_ONLY',
      )
      for (const userId of [agent, n.id, x.id]) {
        await expectDenied(
          await asX('PUT', `/members/${userId}/team`, { teamId: team.id }),
          'TEAMS_ADMIN_ONLY',
        )
        await expectDenied(
          await asX('POST', `/members/${userId}/teams`, { add: [team.id], remove: [] }),
          'TEAMS_ADMIN_ONLY',
        )
      }
      await expectDenied(
        await asX('PUT', `/teams/${team.id}`, { name: 'Інша' }),
        'TEAMS_ADMIN_ONLY',
      )
      expect((await x.api('DELETE', `/teams/${team.id}`, { project: projectId })).status).toBe(403)
      const stored = await h.owner
        .selectFrom('team')
        .select(['name', 'lead_user_id'])
        .where('id', '=', team.id)
        .executeTakeFirstOrThrow()
      expect(stored).toEqual({ name: 'Захоплення', lead_user_id: y.id })
      for (const userId of [agent, n.id, x.id]) expect((await member(userId))?.team_ids).toEqual([])
    })
  })

  describe('чужой проект', () => {
    let other: string
    let otherUser: SignedInUser
    let otherTeam: TeamSummary
    let otherRoles: RoleSummary[]
    let local: SignedInUser

    beforeAll(async () => {
      other = (await h.createProject(systemOwner, 'Чужий')).id
      otherRoles = await rolesOf(other)
      otherUser = await h.signIn()
      await h.addMember(other, otherUser.id, 'manager')
      const res = await systemOwner.api('POST', '/teams', {
        project: other,
        body: { name: 'Чужа команда', leadUserId: otherUser.id },
      })
      expect(res.status).toBe(201)
      otherTeam = (await res.json()) as TeamSummary
      local = await newMember()
    })

    it('id участника, команды и роли другого проекта отклоняются — 404, чужое не меняется', async () => {
      const attempts: [string, 'POST' | 'PUT' | 'DELETE', string, unknown, string][] = [
        ['участник', 'PUT', `/members/${otherUser.id}/team`, { teamId: null }, 'MEMBER_NOT_FOUND'],
        ['участник', 'POST', `/members/${otherUser.id}/disable`, undefined, 'MEMBER_NOT_FOUND'],
        [
          'участник',
          'PUT',
          `/members/${otherUser.id}/role`,
          { roleId: roleId('manager') },
          'MEMBER_NOT_FOUND',
        ],
        ['команда', 'PUT', `/members/${local.id}/team`, { teamId: otherTeam.id }, 'TEAM_NOT_FOUND'],
        [
          'роль',
          'POST',
          '/members',
          { email: otherUser.email, roleId: roleId('manager', otherRoles) },
          'ROLE_NOT_FOUND',
        ],
        ['команда', 'PUT', `/teams/${otherTeam.id}`, { name: 'Наша' }, 'TEAM_NOT_FOUND'],
        ['команда', 'DELETE', `/teams/${otherTeam.id}`, undefined, 'TEAM_NOT_FOUND'],
        [
          'тимлид',
          'POST',
          '/teams',
          { name: 'З чужим тимлідом', leadUserId: otherUser.id },
          'MEMBER_NOT_FOUND',
        ],
      ]
      for (const [what, method, path, payload, code] of attempts) {
        const res = await asAdmin(method, path, payload)
        expect({ what, path, ...(await body(res)) }).toEqual({
          what,
          path,
          status: 404,
          body: { code },
        })
      }
      expect(await member(otherUser.id, other)).toMatchObject({
        team_ids: [otherTeam.id],
        disabled_at: null,
      })
      expect((await member(local.id))?.team_ids).toEqual([])
      const stored = await h.owner
        .selectFrom('team')
        .select('name')
        .where('id', '=', otherTeam.id)
        .executeTakeFirstOrThrow()
      expect(stored.name).toBe('Чужа команда')
    })
  })

  describe('справочник команд `GET /v1/teams` сессии (тикет crm-filters/33)', () => {
    // Вкладка «Власники» меню «Фільтр»: названия команд нужны каждому, кто смотрит сделки,
    // задачи, контакты или организации. Состав команды (тимлид, участники) — данные управления
    // участниками: только с «пользователи и роли: смотреть».
    let a: string
    let b: string
    let manager: SignedInUser
    let lead: SignedInUser
    let first: TeamSummary
    let second: TeamSummary
    let foreign: TeamSummary

    /** Права только на перечисленные действия: ни охватов сверх «свои», ни отдельных прав. */
    const only = (actions: Record<string, string[]>) =>
      ({
        ...MANAGER,
        actions: {
          ...Object.fromEntries(Object.keys(MANAGER.actions).map((k) => [k, []])),
          ...actions,
        },
        standalone: [],
      }) as unknown as RolePermissions

    async function createTeam(project: string, name: string, leadUserId: string) {
      const res = await systemOwner.api('POST', '/teams', {
        project,
        body: { name, leadUserId },
      })
      expect(res.status).toBe(201)
      return (await res.json()) as TeamSummary
    }

    /** Участник проекта A с собственной ролью `permissions`. */
    async function memberWithRole(name: string, permissions: RolePermissions) {
      const role = await systemOwner.api('POST', '/roles', {
        project: a,
        body: { name, permissions },
      })
      expect(role.status).toBe(201)
      const user = await h.signIn()
      await h.addMember(a, user.id, 'manager')
      const { id } = (await role.json()) as RoleSummary
      const res = await systemOwner.api('PUT', `/members/${user.id}/role`, {
        project: a,
        body: { roleId: id },
      })
      expect(res.status).toBe(200)
      return user
    }

    const teamsOf = async (user: SignedInUser, project = a) => {
      const res = await user.api('GET', '/v1/teams', { project })
      expect(res.status).toBe(200)
      return ((await res.json()) as Record<string, unknown>[]).sort((x, y) =>
        String(x.name).localeCompare(String(y.name)),
      )
    }

    beforeAll(async () => {
      a = (await h.createProject(systemOwner, 'Команди А')).id
      b = (await h.createProject(systemOwner, 'Команди Б')).id
      manager = await h.signIn()
      await h.addMember(a, manager.id, 'manager')
      lead = await h.signIn()
      await h.addMember(a, lead.id, 'teamlead')
      const other = await h.signIn()
      await h.addMember(b, other.id, 'manager')
      first = await createTeam(a, 'Команда 1', lead.id)
      second = await createTeam(a, 'Команда 2', manager.id)
      foreign = await createTeam(b, 'Чужа команда', other.id)
    })

    it('менеджер («свои») и тимлид получают id и название каждой команды проекта — без состава', async () => {
      for (const user of [manager, lead]) {
        expect(await teamsOf(user)).toEqual([
          { id: first.id, name: 'Команда 1' },
          { id: second.id, name: 'Команда 2' },
        ])
      }
    })

    it('с «пользователи и роли: смотреть» — с составом; администратор и роль только этого права', async () => {
      const full = [
        { id: first.id, name: 'Команда 1', leadUserId: lead.id, memberUserIds: [lead.id] },
        { id: second.id, name: 'Команда 2', leadUserId: manager.id, memberUserIds: [manager.id] },
      ]
      expect(await teamsOf(systemOwner)).toEqual(full)
      const hrOnly = await memberWithRole('Тільки кадри', only({ users_roles: ['view'] }))
      expect(await teamsOf(hrOnly)).toEqual(full)
    })

    it('любое из прав смотреть сделки, задачи, контакты, организации открывает названия', async () => {
      for (const resource of ['deals', 'tasks', 'contacts', 'organizations']) {
        const user = await memberWithRole(`Тільки ${resource}`, only({ [resource]: ['view'] }))
        expect([resource, await teamsOf(user)]).toEqual([
          resource,
          [
            { id: first.id, name: 'Команда 1' },
            { id: second.id, name: 'Команда 2' },
          ],
        ])
      }
    })

    it('роль без права смотреть сделки, задачи, контакты и организации — 403', async () => {
      // Товары и отчёты справочник не открывают.
      const user = await memberWithRole(
        'Без перегляду',
        only({ products: ['view'], reports: ['view'] }),
      )
      const res = await user.api('GET', '/v1/teams', { project: a })
      expect({ status: res.status, body: await problemOf(res) }).toEqual({
        status: 403,
        body: { code: 'PERMISSION_DENIED' },
      })
    })

    it('команды другого проекта не видны ни менеджеру, ни администратору', async () => {
      for (const user of [manager, systemOwner]) {
        expect((await teamsOf(user)).map((t) => t.id)).not.toContain(foreign.id)
      }
      expect((await teamsOf(systemOwner, b)).map((t) => t.id)).toEqual([foreign.id])
      // Участник проекта A в контексте проекта B — не участник: справочник закрыт.
      expect((await manager.api('GET', '/v1/teams', { project: b })).status).toBe(403)
    })

    it('`GET /v1/openapi.json`: состав команды — необязательные поля, право в описании', async () => {
      type Schema = { required?: string[]; properties: Record<string, { description?: string }> }
      const doc = (await (await h.request('GET', '/v1/openapi.json')).json()) as {
        paths: Record<string, Record<string, { description?: string }>>
        components: { schemas: Record<string, Schema> }
      }
      const team = doc.components.schemas.Team as Schema
      expect([...(team.required ?? [])].sort()).toEqual(['id', 'name'])
      for (const field of ['leadUserId', 'memberUserIds']) {
        expect(team.properties[field]?.description).toContain('«пользователи и роли: смотреть»')
      }
      const operation = doc.paths['/teams']?.get?.description ?? ''
      expect(operation).toContain('смотреть сделки, задачи, контакты или организации')
      expect(operation).toContain('«пользователи и роли: смотреть»')
    })
  })

  describe('временный пароль перенесённому из Pipedrive участнику (тикет crm-pipedrive-sync/06)', () => {
    let franch: string
    let pipedriveId = 5000

    /** Режим зеркала Pipedrive у проектов (флаг тикета 02; запрет записи — тикет 04). */
    async function setMirror(ids: string[], value: boolean) {
      await h.owner
        .updateTable('project')
        .set({ pipedrive_mirror: value })
        .where('id', 'in', ids)
        .execute()
    }

    beforeAll(async () => {
      franch = (await h.createProject(systemOwner, 'Франч')).id
      // Выдача — во время зеркала: участники вне запрета записи зеркала.
      await setMirror([projectId, franch], true)
    })

    afterAll(async () => {
      await setMirror([projectId, franch], false)
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    /** Пользователь, перенесённый синхронизацией (без пароля), — участник проектов `projects`. */
    async function transferred(projects: string[], active = true) {
      pipedriveId += 1
      const email = `pd-${pipedriveId}@example.test`
      const synced = await upsertUser(h.appDb, {
        id: pipedriveId,
        email,
        name: `Перенесений ${pipedriveId}`,
        active,
      })
      if (!synced) throw new Error('пользователь Pipedrive не сопоставлен')
      for (const project of projects) {
        const ensured = await withSyncProject(h.appDb, project, (trx) =>
          ensureMember(trx, project, synced),
        )
        expect(ensured.userId).toBe(synced.userId)
      }
      return { id: synced.userId, email }
    }

    const issue = (userId: string, as: Pick<SignedInUser, 'api'> = systemOwner) =>
      as.api('POST', `/members/${userId}/temporary-password`, { project: projectId })

    async function accounts(userId: string) {
      return h.owner
        .selectFrom('account')
        .select('password')
        .where('user_id', '=', userId)
        .execute()
    }

    /**
     * Встал ли `pending` в очередь на блокировку строки (ждёт до 5 с): true — подключение базы
     * ждёт блокировку; false — `pending` завершился раньше или ожидания нет.
     */
    async function blockedOnLock(pending: Promise<unknown>): Promise<boolean> {
      let settled = false
      pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      for (let i = 0; i < 100 && !settled; i += 1) {
        const { rows } = await sql<{ waiting: number }>`
          select count(*)::int as waiting from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()`.execute(h.owner)
        if ((rows[0]?.waiting ?? 0) > 0) return true
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return false
    }

    async function listed(userId: string) {
      const list = (await (await asAdmin('GET', '/members')).json()) as MemberListEntry[]
      return list.find((m) => m.userId === userId)
    }

    it('администратор выдаёт пароль один раз: участник входит и обязан сменить пароль; пароля нет в журнале', async () => {
      const user = await transferred([projectId])
      expect(await listed(user.id)).toMatchObject({ hasPassword: false, disabled: false })
      const logged: unknown[][] = []
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          logged.push(args)
        })
      }

      const res = await issue(user.id)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const issued = (await res.json()) as CreatedMemberResponse
      const password = issued.temporaryPassword
      expect(password).toMatch(/^[A-Za-z0-9_-]{16}$/)
      expect(issued.member).toMatchObject({ userId: user.id, email: user.email, hasPassword: true })
      expect(JSON.stringify(logged)).not.toContain(password)
      const [account] = await accounts(user.id)
      expect(account?.password).toBeTruthy()
      expect(account?.password).not.toContain(password)
      expect(
        await h.owner
          .selectFrom('user')
          .select(['must_change_password', 'role'])
          .where('id', '=', user.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ must_change_password: true, role: null })

      // Участник входит временным паролем; до его смены — только смена пароля.
      const browser = h.browser()
      expect(
        (
          await browser.api('POST', '/auth/sign-in/email', {
            body: { email: user.email, password },
          })
        ).status,
      ).toBe(200)
      expect(await refusal(await browser.api('GET', '/me'))).toEqual({
        status: 403,
        body: { code: 'PASSWORD_CHANGE_REQUIRED' },
      })

      // Журнал: факт выдачи, без пароля.
      const journal = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'actor_id', 'entity_type', 'details'])
        .where('project_id', '=', projectId)
        .where('entity_id', '=', user.id)
        .execute()
      expect(journal).toEqual([
        {
          action: 'member.password_issued',
          actor_id: systemOwner.id,
          entity_type: 'user',
          details: {},
        },
      ])
      expect(JSON.stringify(journal)).not.toContain(password)

      // Повторная выдача — отказ, пароль прежний.
      expect(await body(await issue(user.id))).toEqual({
        status: 409,
        body: { code: 'MEMBER_HAS_PASSWORD' },
      })
      expect(await accounts(user.id)).toEqual([account])
      expect(await listed(user.id)).toMatchObject({ hasPassword: true })
    })

    it('выдача, пока другая держит учётную запись, — после её фиксации 409 MEMBER_HAS_PASSWORD: одна строка account, без записи в журнале', async () => {
      const user = await transferred([projectId])
      // Первая выдача — как issueTemporaryPassword после проверок: учётная запись заблокирована,
      // строка account и must_change_password записаны, транзакция ещё не зафиксирована.
      let release = () => {}
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let onLocked = () => {}
      const locked = new Promise<void>((resolve) => {
        onLocked = resolve
      })
      const first = h.owner.transaction().execute(async (trx) => {
        await trx.selectFrom('user').select('id').where('id', '=', user.id).forUpdate().execute()
        await trx
          .insertInto('account')
          .values({
            id: randomUUID(),
            account_id: user.id,
            provider_id: 'credential',
            user_id: user.id,
            password: `scrypt-vygadanyi-${randomUUID()}`,
          })
          .execute()
        await trx
          .updateTable('user')
          .set({ must_change_password: true })
          .where('id', '=', user.id)
          .execute()
        onLocked()
        await released
      })
      await locked

      const second = issue(user.id)
      const blocked = await blockedOnLock(second)
      release()
      await first
      expect(blocked).toBe(true)
      expect(await body(await second)).toEqual({
        status: 409,
        body: { code: 'MEMBER_HAS_PASSWORD' },
      })
      expect(await accounts(user.id)).toHaveLength(1)
      const journal = await h.owner
        .selectFrom('audit_log')
        .select('id')
        .where('entity_id', '=', user.id)
        .where('action', '=', 'member.password_issued')
        .execute()
      expect(journal).toEqual([])
    })

    it('синхронизация заводит участие во «Франче», пока администратор только ALPI выдаёт пароль, — выдача ждёт её и получает 403 MEMBER_IN_OTHER_PROJECTS', async () => {
      const user = await transferred([projectId])
      const synced = {
        pipedriveId,
        userId: user.id,
        email: user.email,
        active: true,
        created: false,
      }
      const alpiAdmin = await newMember('admin')
      let release = () => {}
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let onEnsured = () => {}
      const ensured = new Promise<void>((resolve) => {
        onEnsured = resolve
      })
      // Транзакция записи «Франча»: участие создано, транзакция ещё не зафиксирована. Выдача ждёт
      // строку "user": её держит ensureMember (lockAccount), а вставка участия и сама держит её
      // ссылкой project_member.user_id (FOR KEY SHARE) — проверка других проектов видит участие.
      const ensuring = withSyncProject(h.appDb, franch, async (trx) => {
        const result = await ensureMember(trx, franch, synced)
        onEnsured()
        await released
        return result
      })
      await ensured

      const issuing = issue(user.id, alpiAdmin)
      const blocked = await blockedOnLock(issuing)
      release()
      expect(await ensuring).toEqual({ userId: user.id, issue: null })
      expect(blocked).toBe(true)
      expect(await body(await issuing)).toEqual({
        status: 403,
        body: { code: 'MEMBER_IN_OTHER_PROJECTS' },
      })
      expect(await accounts(user.id)).toEqual([])
    })

    it('запись синхронизации держит учётную запись администратора, а он выдаёт пароль, — без взаимоблокировки: пароль выдан, запись завершилась', async () => {
      // X — администратор ALPI со своим паролем и пользователь Pipedrive; B — перенесённый без пароля.
      const admin = await newMember('admin')
      pipedriveId += 1
      const x = await upsertUser(h.appDb, {
        id: pipedriveId,
        email: admin.email,
        name: 'Адміністратор',
        active: true,
      })
      if (!x) throw new Error('администратор не сопоставлен')
      const user = await transferred([projectId])
      const b = { pipedriveId, userId: user.id, email: user.email, active: true, created: false }
      let release = () => {}
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let onHeld = () => {}
      const held = new Promise<void>((resolve) => {
        onHeld = resolve
      })
      // Запись синхронизации «Франча»: ответственный X (новое участие — строка X заблокирована
      // до конца записи), потом автор B.
      const syncing = withSyncProject(h.appDb, franch, async (trx) => {
        const owner = await ensureMember(trx, franch, x)
        onHeld()
        await released
        return [owner, await ensureMember(trx, franch, b)]
      })
      await held

      // X выдаёт пароль B: журнал (actor_id → "user") не ждёт строку X.
      const issuing = issue(user.id, admin)
      const blocked = await blockedOnLock(issuing)
      release()
      const [issued, synced] = await Promise.allSettled([issuing, syncing])
      expect(blocked).toBe(false)
      expect(issued.status === 'fulfilled' ? issued.value.status : issued.reason).toBe(200)
      // B уже с временным паролем — его новое участие во «Франче» отключено, решает администратор.
      expect(synced.status === 'fulfilled' ? synced.value : synced.reason).toEqual([
        { userId: x.userId, issue: null },
        {
          userId: user.id,
          issue: expect.objectContaining({ code: 'MEMBER_NEEDS_REVIEW', projectId: franch }),
        },
      ])
      expect(await accounts(user.id)).toHaveLength(1)
    })

    it('участнику с паролем — 409; участнику другого проекта и отключённому — 404', async () => {
      const withPassword = await newMember()
      expect(await body(await issue(withPassword.id))).toEqual({
        status: 409,
        body: { code: 'MEMBER_HAS_PASSWORD' },
      })
      const other = await transferred([franch])
      expect(await body(await issue(other.id))).toEqual({
        status: 404,
        body: { code: 'MEMBER_NOT_FOUND' },
      })
      const disabled = await transferred([projectId], false)
      expect(await listed(disabled.id)).toMatchObject({ disabled: true, hasPassword: false })
      expect(await body(await issue(disabled.id))).toEqual({
        status: 404,
        body: { code: 'MEMBER_NOT_FOUND' },
      })
      expect(await body(await issue('no-such-user'))).toEqual({
        status: 404,
        body: { code: 'MEMBER_NOT_FOUND' },
      })
      for (const id of [other.id, disabled.id]) expect(await accounts(id)).toEqual([])
    })

    it('отключён в Pipedrive при включённом участии — 409 MEMBER_BANNED, пароля нет; включён обратно — блокировка снята, пароль выдаётся и участник входит', async () => {
      const user = await transferred([projectId])
      const pd = { id: pipedriveId, email: user.email, name: `Перенесений ${pipedriveId}` }
      // Отключён в Pipedrive: синхронизация блокирует учётную запись, а участие ещё включено
      // (ensureMember вызывается, только когда пользователь нужен записи).
      await upsertUser(h.appDb, { ...pd, active: false })
      expect(await listed(user.id)).toMatchObject({ disabled: false, hasPassword: false })

      expect(await body(await issue(user.id))).toEqual({
        status: 409,
        body: { code: 'MEMBER_BANNED' },
      })
      expect(await accounts(user.id)).toEqual([])

      // Включён в Pipedrive обратно: строки account нет — синхронизация снимает свою блокировку.
      await upsertUser(h.appDb, { ...pd, active: true })
      expect(
        await h.owner
          .selectFrom('user')
          .select(['banned', 'ban_reason'])
          .where('id', '=', user.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ banned: false, ban_reason: null })
      const res = await issue(user.id)
      expect(res.status).toBe(200)
      const { temporaryPassword: password } = (await res.json()) as CreatedMemberResponse
      expect(
        (
          await h.browser().api('POST', '/auth/sign-in/email', {
            body: { email: user.email, password },
          })
        ).status,
      ).toBe(200)
    })

    it('менеджер без «пользователи и роли: изменять» — 403; ключ API — 403', async () => {
      const user = await transferred([projectId])
      const manager = await newMember('manager')
      expect(await refusal(await issue(user.id, manager))).toEqual({
        status: 403,
        body: { code: 'PERMISSION_DENIED' },
      })
      const key = await createApiKey(
        h,
        systemOwner,
        projectId,
        await createKeyRole(h, projectId, fullPermissions()),
      )
      const res = await issue(user.id, key)
      expect(res.status).toBe(403)
      expect((await problemOf(res)).code).toBe('API_KEY_NOT_ALLOWED')
      expect(await accounts(user.id)).toEqual([])
    })

    it('пользователь и во «Франче»: администратору только ALPI — 403 MEMBER_IN_OTHER_PROJECTS; администратору обоих — пароль', async () => {
      const user = await transferred([projectId, franch])
      const alpiAdmin = await newMember('admin')
      expect(await body(await issue(user.id, alpiAdmin))).toEqual({
        status: 403,
        body: { code: 'MEMBER_IN_OTHER_PROJECTS' },
      })
      expect(await accounts(user.id)).toEqual([])

      const res = await issue(user.id)
      expect(res.status).toBe(200)
      expect(((await res.json()) as CreatedMemberResponse).member.userId).toBe(user.id)
      expect(await accounts(user.id)).toHaveLength(1)
      // Проверка «Франча» вернула транзакцию в ALPI: журнал записан в ALPI, во «Франче» — пусто.
      const journal = await h.owner
        .selectFrom('audit_log')
        .select('project_id')
        .where('entity_id', '=', user.id)
        .where('action', '=', 'member.password_issued')
        .execute()
      expect(journal).toEqual([{ project_id: projectId }])
    })
  })

  it('без права «пользователи и роли» — 403 на каждый маршрут участников и команд', async () => {
    const manager = await newMember('manager')
    const routes: ['GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', string, unknown][] = [
      ['GET', '/members', undefined],
      ['POST', '/members', { email: 'a@example.test', roleId: roleId('manager') }],
      ['POST', '/members/new', { email: 'a@example.test', name: 'A', roleId: roleId('manager') }],
      ['PUT', `/members/${manager.id}/role`, { roleId: roleId('manager') }],
      ['PUT', `/members/${manager.id}/team`, { teamId: null }],
      ['POST', `/members/${manager.id}/teams`, { add: [], remove: [crypto.randomUUID()] }],
      ['PUT', `/members/${manager.id}/accepts-new-deals`, { acceptsNewDeals: false }],
      ['POST', `/members/${manager.id}/disable`, undefined],
      ['POST', `/members/${manager.id}/enable`, undefined],
      ['POST', `/members/${manager.id}/reset-sign-in`, { code: '000000' }],
      ['PATCH', `/members/${manager.id}`, { name: 'Імʼя' }],
      ['GET', '/teams', undefined],
      ['POST', '/teams', { name: 'T', leadUserId: manager.id }],
      ['PUT', `/teams/${crypto.randomUUID()}`, { name: 'T' }],
      ['DELETE', `/teams/${crypto.randomUUID()}`, undefined],
    ]
    for (const [method, path, payload] of routes) {
      const res = await manager.api(method, path, {
        project: projectId,
        ...(payload === undefined ? {} : { body: payload }),
      })
      expect({ method, path, ...(await refusal(res)) }).toEqual({
        method,
        path,
        status: 403,
        body: { code: 'PERMISSION_DENIED' },
      })
    }
  })
})
