import { randomBytes, randomUUID } from 'node:crypto'
import { type Database, withProject } from '@alpi/db'
import {
  type CreatedMemberResponse,
  fullPermissions,
  type MemberListEntry,
  ROLE_TEMPLATES,
  type RolePermissions,
} from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CODE_RATE_LIMIT, SESSION_CODE_LIMIT } from '../auth/attempt-limit.ts'
import { withSyncProject } from '../pipedrive-sync/context.ts'
import { ensureMember, upsertUser } from '../pipedrive-sync/users.ts'
import {
  type ApiHarness,
  type RequestOptions,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { totp } from '../testing/totp.ts'
import { lockActiveMember } from './active-member.ts'

// Сброс входа, имя и email участника (тикет crm-build/31). Ошибка в правах здесь — захват чужой
// учётной записи, поэтому каждый путь к чужому входу из «Результата» тикета закрыт своим тестом.

let h: ApiHarness
/** Владелец системы, он же администратор обоих проектов. */
let owner: SignedInUser
/** Администратор только первого проекта. */
let admin: SignedInUser
let projectId: string
let franch: string

beforeAll(async () => {
  h = await startApiHarness('alpi_test_reset')
  owner = await h.signIn('owner')
  projectId = (await h.createProject(owner, 'Перший')).id
  franch = (await h.createProject(owner, 'Таємна назва')).id
  admin = await newMember('admin')
}, 120_000)

afterAll(async () => {
  await h?.stop()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

type Browser = ReturnType<ApiHarness['browser']>

async function newMember(templateKey = 'manager', project = projectId): Promise<SignedInUser> {
  const user = await h.signIn()
  await h.addMember(project, user.id, templateKey)
  return user
}

/**
 * Код, который приложение показывает сейчас. Здесь один администратор действует чаще, чем раз в 30
 * секунд, поэтому принятые коды забываются; что второй раз код не подходит — в своих тестах ниже.
 */
async function codeOf(user: SignedInUser): Promise<string> {
  await h.owner.deleteFrom('accepted_code').where('user_id', '=', user.id).execute()
  return totp(user.totpSecret)
}

const reset = async (
  userId: string,
  as: SignedInUser = admin,
  options: { code?: unknown } & RequestOptions = {},
) => {
  const { code = await codeOf(as), ...rest } = options
  return as.api('POST', `/members/${userId}/reset-sign-in`, {
    project: projectId,
    body: { code },
    ...rest,
  })
}

const issuePassword = (userId: string, as: SignedInUser = admin) =>
  as.api('POST', `/members/${userId}/temporary-password`, { project: projectId })

const edit = (userId: string, body: unknown, as: Pick<SignedInUser, 'api'> = admin) =>
  as.api('PATCH', `/members/${userId}`, { project: projectId, body })

async function resetOk(userId: string, as?: SignedInUser): Promise<string> {
  const res = await reset(userId, as)
  expect(res.status).toBe(200)
  return ((await res.json()) as CreatedMemberResponse).temporaryPassword
}

async function expectRefused(res: Response, status: number, code: string, details?: unknown) {
  expect([res.status, await res.json()]).toEqual([
    status,
    details === undefined ? { code } : { code, details },
  ])
}

const signIn = (b: Browser, email: string, password: string) =>
  b.api('POST', '/auth/sign-in/email', { body: { email, password } })

const enterCode = (b: Browser, secret: string) =>
  b.api('POST', '/auth/two-factor/verify-totp', { body: { code: totp(secret) } })

const sessionOf = async (b: Pick<SignedInUser, 'api'>) =>
  (await b.api('GET', '/auth/get-session')).json()

const newPassword = () => randomBytes(18).toString('base64url')

/** Всё, чем человек входит. */
async function loginState(userId: string) {
  const user = await h.owner
    .selectFrom('user')
    .select(['email', 'name', 'two_factor_enabled', 'must_change_password'])
    .where('id', '=', userId)
    .executeTakeFirstOrThrow()
  const table = (name: 'account' | 'two_factor' | 'session' | 'known_device') =>
    h.owner.selectFrom(name).selectAll().where('user_id', '=', userId).execute()
  return {
    ...user,
    accounts: await table('account'),
    twoFactor: (await table('two_factor')).length,
    sessions: (await table('session')).length,
    devices: (await table('known_device')).length,
    /** Входы, которые ждут код. */
    waiting: (
      await h.owner.selectFrom('verification').selectAll().where('value', '=', userId).execute()
    ).length,
  }
}

const journalOf = (userId: string) =>
  h.owner
    .selectFrom('audit_log')
    .select(['project_id', 'action', 'actor_id', 'details'])
    .where('entity_id', '=', userId)
    .orderBy('occurred_at')
    .execute()

/** Пользователь входит временным паролем, меняет его и настраивает второй фактор. */
async function finishSignIn(b: Browser, email: string, temporary: string) {
  const signedIn = await signIn(b, email, temporary)
  expect([signedIn.status, (await signedIn.json()) as unknown]).toEqual([
    200,
    expect.not.objectContaining({ twoFactorRedirect: true }),
  ])
  expect((await problemOf(await b.api('GET', '/me'))).code).toBe('PASSWORD_CHANGE_REQUIRED')
  const password = newPassword()
  const changed = await b.api('POST', '/auth/change-password', {
    body: { currentPassword: temporary, newPassword: password },
  })
  expect(changed.status).toBe(200)
  // Второй фактор обязателен по-прежнему.
  expect((await problemOf(await b.api('GET', '/me'))).code).toBe('TWO_FACTOR_SETUP_REQUIRED')
  const enabled = await b.api('POST', '/auth/two-factor/enable', { body: { password } })
  expect(enabled.status).toBe(200)
  const { totpURI } = (await enabled.json()) as { totpURI: string }
  const secret = new URL(totpURI).searchParams.get('secret') ?? ''
  expect((await enterCode(b, secret)).status).toBe(200)
  expect((await b.api('GET', '/project', { project: projectId })).status).toBe(200)
  return { password, secret }
}

describe('сброс входа', () => {
  it('прежние сессия, пароль, коды и начатый вход не действуют; новый вход проходит до конца', async () => {
    const user = await newMember()
    const { backupCodes } = (await (
      await user.api('POST', '/auth/two-factor/generate-backup-codes', {
        body: { password: user.password },
      })
    ).json()) as { backupCodes: string[] }
    const started = h.browser()
    expect((await signIn(started, user.email, user.password)).status).toBe(200)
    const startedByBackup = h.browser()
    expect((await signIn(startedByBackup, user.email, user.password)).status).toBe(200)

    const res = await reset(user.id)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const answer = (await res.json()) as CreatedMemberResponse
    expect(answer.member).toMatchObject({ userId: user.id, email: user.email, disabled: false })
    expect(answer.temporaryPassword).toMatch(/^[A-Za-z0-9_-]{16}$/)

    expect(await sessionOf(user)).toBeNull()
    expect((await user.api('GET', '/project', { project: projectId })).status).toBe(401)
    expect(await loginState(user.id)).toMatchObject({
      two_factor_enabled: false,
      must_change_password: true,
      accounts: [expect.objectContaining({ provider_id: 'credential' })],
      twoFactor: 0,
      sessions: 0,
      devices: 0,
      waiting: 0,
    })
    expect((await enterCode(started, user.totpSecret)).status).toBe(401)
    expect(
      (
        await startedByBackup.api('POST', '/auth/two-factor/verify-backup-code', {
          body: { code: backupCodes[0] },
        })
      ).status,
    ).toBe(401)
    expect(await sessionOf(started)).toBeNull()
    expect((await signIn(h.browser(), user.email, user.password)).status).toBe(401)

    const b = h.browser()
    const next = await finishSignIn(b, user.email, answer.temporaryPassword)
    // Прежние и временный пароли не подходят, прежний код — тоже.
    expect((await signIn(h.browser(), user.email, answer.temporaryPassword)).status).toBe(401)
    const again = h.browser()
    expect((await signIn(again, user.email, next.password)).status).toBe(200)
    expect((await enterCode(again, user.totpSecret)).status).toBe(401)
    expect((await enterCode(again, next.secret)).status).toBe(200)
  })

  it('временного пароля и кодов нет в журналах, логах и повторе по Idempotency-Key', async () => {
    const user = await newMember()
    const logged: unknown[][] = []
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args)
      })
    }
    const headers = { 'Idempotency-Key': randomUUID() }
    let code = ''
    const passwords: string[] = []
    for (let i = 0; i < 2; i += 1) {
      code = await codeOf(admin)
      const res = await reset(user.id, admin, { code, headers })
      expect([res.status, res.headers.get('Idempotent-Replayed')]).toEqual([200, null])
      passwords.push(((await res.json()) as CreatedMemberResponse).temporaryPassword)
      // Тот же самый запрос ещё раз: код уже принят, пароля в ответе нет.
      const again = await reset(user.id, admin, { code, headers })
      await expectRefused(again, 403, 'SECOND_FACTOR_USED')
    }
    const [first = '', second = ''] = passwords
    // Повтор с новым кодом — это новый сброс, а не сохранённый ответ: действует последний пароль.
    expect(first).not.toBe(second)
    expect((await signIn(h.browser(), user.email, first)).status).toBe(401)
    expect((await signIn(h.browser(), user.email, second)).status).toBe(200)

    const row = { project_id: projectId, action: 'member.sign_in_reset', actor_id: admin.id }
    expect(await journalOf(user.id)).toEqual([
      { ...row, details: {} },
      { ...row, details: {} },
    ])
    const stored = JSON.stringify([
      logged,
      await h.owner.selectFrom('audit_log').selectAll().execute(),
      await h.owner.selectFrom('system_audit_log').selectAll().execute(),
      await h.owner.selectFrom('idempotency_record').selectAll().execute(),
      await h.owner.selectFrom('account').select('password').execute(),
      await h.owner.selectFrom('sign_in_attempt').selectAll().execute(),
      await h.owner.selectFrom('accepted_code').selectAll().execute(),
    ])
    expect(stored).not.toContain(first)
    expect(stored).not.toContain(second)
    expect(stored).not.toContain(`"${code}"`)
  })

  it('уведомление — в каждом проекте, где человек включён: кто сбросил, без пароля; после отказа его нет', async () => {
    const user = await newMember()
    await h.addMember(franch, user.id, 'manager')
    const third = (await h.createProject(owner, 'Третій')).id
    await h.addMember(third, user.id, 'manager')
    const off = await owner.api('POST', `/members/${user.id}/disable`, { project: third })
    expect(off.status).toBe(200)
    // Отказ (чужой проект) уведомления не оставляет.
    expect((await reset(user.id)).status).toBe(403)
    const temporary = await resetOk(user.id, owner)
    const rows = await h.owner
      .selectFrom('notification')
      .selectAll()
      .where('user_id', '=', user.id)
      .execute()
    expect(rows.map((row) => row.project_id).sort()).toEqual([projectId, franch].sort())
    expect(JSON.stringify(rows)).not.toContain(temporary)

    const b = h.browser()
    await finishSignIn(b, user.email, temporary)
    for (const project of [projectId, franch]) {
      const res = await b.api('GET', '/v1/notifications', { project })
      const { data } = (await res.json()) as { data: unknown[] }
      expect(data).toEqual([
        expect.objectContaining({
          kind: 'sign_in_reset',
          count: 1,
          task: null,
          readAt: null,
          actor: { type: 'user', id: owner.id, name: expect.any(String) },
        }),
      ])
    }
  })

  it('журнал не пишется — сброса нет (500)', async () => {
    const user = await newMember()
    const before = await loginState(user.id)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { audit } = await import('../audit/record.ts')
    vi.spyOn(audit, 'record').mockRejectedValue(new Error('журнал недоступен'))
    expect((await reset(user.id)).status).toBe(500)
    expect(await loginState(user.id)).toEqual(before)
  })
})

describe('кому и кем нельзя', () => {
  const actions: [string, (userId: string, as?: SignedInUser) => Promise<Response>][] = [
    ['сброс', (userId, as) => reset(userId, as)],
    ['имя', (userId, as) => edit(userId, { name: 'Чуже ім’я' }, as)],
    [
      'email',
      async (userId, as = admin) =>
        edit(userId, { email: `${randomUUID()}@example.test`, code: await codeOf(as) }, as),
    ],
  ]

  /** Отказ, и у того, над кем действовали, ничего не изменилось. */
  async function expectUntouched(
    userId: string,
    act: () => Promise<Response>,
    status: number,
    code: string,
  ) {
    const before = [await loginState(userId), await journalOf(userId)]
    const res = await act()
    const text = await res.text()
    expect([res.status, (JSON.parse(text) as { code: string }).code]).toEqual([status, code])
    expect(text).not.toContain('Таємна назва')
    expect(text).not.toContain(franch)
    expect([await loginState(userId), await journalOf(userId)]).toEqual(before)
  }

  it.each(actions)('%s: себе и владельцу системы — 403', async (_, act) => {
    await expectUntouched(admin.id, () => act(admin.id), 403, 'OWN_ACCOUNT')
    await expectUntouched(owner.id, () => act(owner.id), 403, 'SYSTEM_OWNER')
    await expectUntouched(owner.id, () => act(owner.id, owner), 403, 'OWN_ACCOUNT')
  })

  it.each(actions)(
    '%s: участник ещё и чужого проекта, даже отключённый в нём, — 403; администратору обоих — можно',
    async (_, act) => {
      const user = await newMember()
      await h.addMember(franch, user.id)
      const denied = () => act(user.id)
      await expectUntouched(user.id, denied, 403, 'MEMBER_IN_OTHER_PROJECTS')
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('project_id', '=', franch)
        .where('user_id', '=', user.id)
        .execute()
      await expectUntouched(user.id, denied, 403, 'MEMBER_IN_OTHER_PROJECTS')
      expect((await act(user.id, owner)).status).toBe(200)
      // Запись журнала — в проекте, где действовали.
      expect((await journalOf(user.id)).map((row) => row.project_id)).toEqual([projectId])
    },
  )

  const managerPermissions = () =>
    ROLE_TEMPLATES.find((t) => t.key === 'manager')?.permissions as RolePermissions

  /** Кадровик: меняет пользователей, но не администратор и видит только свои записи. */
  async function setHr(userId: string, project = projectId) {
    const manager = managerPermissions()
    const hr = {
      ...manager,
      actions: {
        ...Object.fromEntries(Object.keys(manager.actions).map((key) => [key, []])),
        deals: ['view'],
        users_roles: ['view', 'edit'],
      },
      standalone: [],
    } as unknown as RolePermissions
    await h.owner
      .updateTable('project_member')
      .set({ role_id: await createRole(h, project, hr) })
      .where('project_id', '=', project)
      .where('user_id', '=', userId)
      .execute()
  }

  /** Что даёт чужой вход, — и временный пароль тому, у кого пароля ещё нет. */
  const signInActions = [
    ...actions.filter(([name]) => name !== 'имя'),
    ['временный пароль', issuePassword] as (typeof actions)[number],
  ]
  const forgetPassword = (userId: string) =>
    h.owner.deleteFrom('account').where('user_id', '=', userId).execute()

  it.each(signInActions)(
    '%s: только администратор — кадровику с теми же правами, что у сотрудника, 403',
    async (name, act) => {
      const [hr, colleague] = [await newMember(), await newMember()]
      await setHr(hr.id)
      await setHr(colleague.id)
      if (name === 'временный пароль') await forgetPassword(colleague.id)
      await expectUntouched(colleague.id, () => act(colleague.id, hr), 403, 'SIGN_IN_ADMIN_ONLY')
      expect((await act(colleague.id, admin)).status).toBe(200)
    },
  )

  it.each(signInActions)(
    '%s: администратору первого проекта, менеджеру или кадровику во втором, — 403',
    async (name, act) => {
      const [user, both] = [await newMember(), await newMember('admin')]
      for (const { id } of [user, both]) await h.addMember(franch, id)
      if (name === 'временный пароль') await forgetPassword(user.id)
      const denied = () => act(user.id, both)
      await expectUntouched(user.id, denied, 403, 'MEMBER_IN_OTHER_PROJECTS')
      await setHr(user.id, franch)
      await setHr(both.id, franch)
      await expectUntouched(user.id, denied, 403, 'MEMBER_IN_OTHER_PROJECTS')
    },
  )

  it('имя: правами шире своих, администратору, без права — 403; с правами не шире, и во втором проекте тоже, — можно', async () => {
    const [hr, plain, colleague] = [await newMember(), await newMember(), await newMember()]
    const rename = (userId: string, as: SignedInUser) => edit(userId, { name: 'Нове Ім’я' }, as)
    await setHr(hr.id)
    await setHr(colleague.id)
    const exceeds = 'TARGET_EXCEEDS_OWN_PERMISSIONS'
    await expectUntouched(plain.id, () => rename(plain.id, hr), 403, exceeds)
    const second = await newMember('admin')
    await expectUntouched(second.id, () => rename(second.id, hr), 403, 'ADMIN_ONLY')
    await expectUntouched(hr.id, () => rename(hr.id, hr), 403, 'OWN_ACCOUNT')
    await expectUntouched(hr.id, () => rename(hr.id, plain), 403, 'PERMISSION_DENIED')
    expect((await rename(colleague.id, hr)).status).toBe(200)

    const another = await newMember()
    await setHr(another.id)
    for (const { id } of [hr, another]) await h.addMember(franch, id)
    const inOther = () => rename(another.id, hr)
    await expectUntouched(another.id, inOther, 403, 'MEMBER_IN_OTHER_PROJECTS')
    await setHr(another.id, franch)
    await setHr(hr.id, franch)
    expect((await inOther()).status).toBe(200)
    // Вместе с новым email — уже не имя: не меняется ни то, ни другое.
    const email = `${randomUUID()}@example.test`
    await expectUntouched(
      colleague.id,
      async () => edit(colleague.id, { name: 'Інше', email, code: await codeOf(hr) }, hr),
      403,
      'SIGN_IN_ADMIN_ONLY',
    )
  })

  describe('своё имя (тикет crm-build/37)', () => {
    const renameSelf = (as: Pick<SignedInUser, 'api'>, body: unknown, project = projectId) =>
      as.api('PATCH', '/members/me', { project, body })
    const setRole = (userId: string, project: string, roleId: string) =>
      h.owner
        .updateTable('project_member')
        .set({ role_id: roleId })
        .where('project_id', '=', project)
        .where('user_id', '=', userId)
        .execute()

    it('администратор меняет своё имя: запись в журнале та же, что у чужого; вход не тронут', async () => {
      const user = await newMember('admin')
      const { name: was, ...before } = await loginState(user.id)
      const res = await renameSelf(user, { name: '  Нове Ім’я ' })
      expect([res.status, await res.json()]).toEqual([
        200,
        expect.objectContaining({ userId: user.id, name: 'Нове Ім’я', email: user.email }),
      ])
      expect(await loginState(user.id)).toEqual({ ...before, name: 'Нове Ім’я' })
      const row = { project_id: projectId, action: 'member.renamed', actor_id: user.id }
      const renamed = { ...row, details: { before: { name: was }, after: { name: 'Нове Ім’я' } } }
      expect(await journalOf(user.id)).toEqual([renamed])
      // То же имя ещё раз — не смена.
      expect((await renameSelf(user, { name: 'Нове Ім’я' })).status).toBe(200)
      expect(await journalOf(user.id)).toEqual([renamed])
    })

    it('владелец системы меняет своё имя с любой ролью, даже без «користувачі та ролі»', async () => {
      const boss = await h.signIn('owner')
      const project = (await h.createProject(boss, 'Четвертий')).id
      const other = await newMember('admin', project)
      await setRole(boss.id, project, await createRole(h, project, managerPermissions()))
      expect((await renameSelf(boss, { name: 'Засновниця' }, project)).status).toBe(200)
      expect(await loginState(boss.id)).toMatchObject({ name: 'Засновниця', email: boss.email })
      expect(await journalOf(boss.id)).toEqual([
        expect.objectContaining({ project_id: project, action: 'member.renamed' }),
      ])
      // Чужому администратору его имя, email и вход по-прежнему закрыты.
      const asOther = async (method: 'PATCH' | 'POST', path: string, body: object) =>
        expectUntouched(
          boss.id,
          async () => other.api(method, path, { project, body }),
          403,
          'SYSTEM_OWNER',
        )
      const path = `/members/${boss.id}`
      await asOther('PATCH', path, { name: 'Інша' })
      const email = `${randomUUID()}@example.test`
      await asOther('PATCH', path, { email, code: await codeOf(other) })
      await asOther('POST', `${path}/reset-sign-in`, { code: await codeOf(other) })
    })

    it('менеджер и кадровик — 403; администратор не всех своих проектов — тоже', async () => {
      const [plain, hr, both] = [await newMember(), await newMember(), await newMember('admin')]
      await setHr(hr.id)
      for (const user of [plain, hr]) {
        const rename = () => renameSelf(user, { name: 'Сам' })
        await expectUntouched(user.id, rename, 403, 'ADMIN_ONLY')
      }
      await h.addMember(franch, both.id, 'manager')
      const rename = () => renameSelf(both, { name: 'Сам' })
      await expectUntouched(both.id, rename, 403, 'MEMBER_IN_OTHER_PROJECTS')
      await setHr(both.id, franch)
      await expectUntouched(both.id, rename, 403, 'MEMBER_IN_OTHER_PROJECTS')
      const { role_id: adminRole } = await h.owner
        .selectFrom('project_member')
        .select('role_id')
        .where('project_id', '=', franch)
        .where('user_id', '=', owner.id)
        .executeTakeFirstOrThrow()
      await setRole(both.id, franch, adminRole)
      expect((await rename()).status).toBe(200)
    })

    it('свой email не меняется ни отдельно, ни вместе с именем', async () => {
      const email = `${randomUUID()}@example.test`
      const user = await newMember('admin')
      for (const as of [user, owner]) {
        for (const body of [{ email }, { name: 'Сам', email }, { name: 'Сам', email, code: '1' }]) {
          await expectUntouched(as.id, () => renameSelf(as, body), 403, 'OWN_ACCOUNT')
        }
        const usual = async () => edit(as.id, { name: 'Сам', email, code: await codeOf(as) }, as)
        await expectUntouched(as.id, usual, 403, 'OWN_ACCOUNT')
      }
    })

    it('пустое и слишком длинное имя — 400; ключом API — 403', async () => {
      const user = await newMember('admin')
      for (const name of [undefined, null, '', '  ', 'я'.repeat(101)]) {
        const res = await renameSelf(user, { name })
        await expectRefused(res, 400, 'INVALID_MEMBER', { path: 'name' })
      }
      const key = await createApiKey(
        h,
        owner,
        projectId,
        await createRole(h, projectId, fullPermissions()),
      )
      const byKey = await renameSelf(key, { name: 'Ключ' })
      expect([byKey.status, (await problemOf(byKey)).code]).toEqual([403, 'API_KEY_NOT_ALLOWED'])
      expect(await journalOf(user.id)).toEqual([])
    })

    it('маршрут библиотеки /auth/update-user выключен: мимо журнала имя не сменить', async () => {
      for (const user of [await newMember(), await newMember('admin'), owner]) {
        const before = await loginState(user.id)
        const res = await user.api('POST', '/auth/update-user', { body: { name: 'Повз журнал' } })
        expect(res.status).toBe(404)
        expect(await loginState(user.id)).toEqual(before)
      }
    })

    it('загрузка из Pipedrive не возвращает имя, которое человек сменил себе сам', async () => {
      const user = await newMember('admin')
      expect((await renameSelf(user, { name: 'Виправлене' })).status).toBe(200)
      const pd = { id: 7037, email: user.email, name: 'З Pipedrive', active: true }
      for (let i = 0; i < 2; i += 1) {
        const synced = await upsertUser(h.appDb, pd, { memberships: true })
        expect(synced).toMatchObject({ userId: user.id, created: false })
      }
      expect(await loginState(user.id)).toMatchObject({ name: 'Виправлене' })
    })

    it('список участников отмечает владельца системы, и только его', async () => {
      const list = (await (
        await admin.api('GET', '/members', { project: projectId })
      ).json()) as MemberListEntry[]
      expect(list.filter((m) => m.systemOwner).map((m) => m.userId)).toEqual([owner.id])
      expect(list.length).toBeGreaterThan(1)
    })
  })

  it('не участник проекта — 404, есть такая учётная запись или нет', async () => {
    const stranger = await h.signIn()
    for (const [, act] of actions) {
      await expectUntouched(stranger.id, () => act(stranger.id), 404, 'MEMBER_NOT_FOUND')
      await expectRefused(await act('no-such-user'), 404, 'MEMBER_NOT_FOUND')
    }
  })

  it('ключом API — 403 на оба маршрута', async () => {
    const user = await newMember()
    const key = await createApiKey(
      h,
      owner,
      projectId,
      await createRole(h, projectId, fullPermissions()),
    )
    await expectUntouched(
      user.id,
      async () =>
        key.api('POST', `/members/${user.id}/reset-sign-in`, {
          project: projectId,
          body: { code: await codeOf(owner) },
        }),
      403,
      'API_KEY_NOT_ALLOWED',
    )
    await expectUntouched(
      user.id,
      () => edit(user.id, { name: 'Ні' }, key),
      403,
      'API_KEY_NOT_ALLOWED',
    )
  })

  it('отключённому и заблокированному сброса нет, имя править можно', async () => {
    const user = await newMember()
    const disable = await admin.api('POST', `/members/${user.id}/disable`, { project: projectId })
    expect(disable.status).toBe(200)
    await expectUntouched(user.id, () => reset(user.id), 409, 'MEMBER_DISABLED')
    const renamed = await edit(user.id, { name: '  Нове Ім’я ' })
    expect([renamed.status, await renamed.json()]).toEqual([
      200,
      expect.objectContaining({ name: 'Нове Ім’я', disabled: true }),
    ])
    const banned = await newMember()
    await h.owner.updateTable('user').set({ banned: true }).where('id', '=', banned.id).execute()
    await expectUntouched(banned.id, () => reset(banned.id), 409, 'MEMBER_BANNED')
  })
})

describe('код второго фактора того, кто действует', () => {
  const wrongCode = (user: SignedInUser) => {
    const valid = [-30_000, 0, 30_000].map((shift) => totp(user.totpSecret, Date.now() + shift))
    return ['000000', '111111', '222222', '333333'].find((code) => !valid.includes(code)) ?? ''
  }

  it('без кода и не из шести цифр — 400; чужой и неверный — 403; ничего не меняется', async () => {
    const user = await newMember()
    const acting = await newMember('admin')
    const before = await loginState(user.id)
    const email = `${randomUUID()}@example.test`
    for (const code of [undefined, null, 123456, '12345', '1234567', 'abcdef']) {
      const res = await reset(user.id, acting, { body: { code } })
      await expectRefused(res, 400, 'INVALID_MEMBER', { path: 'code' })
      const changed = await edit(user.id, { email, code }, acting)
      await expectRefused(changed, 400, 'INVALID_MEMBER', { path: 'code' })
    }
    await expectRefused(
      await reset(user.id, acting, { code: wrongCode(acting) }),
      403,
      'SECOND_FACTOR_INVALID',
    )
    // Код самого сотрудника не подходит: подтверждает тот, кто действует.
    await expectRefused(
      await edit(user.id, { email, code: await codeOf(user) }, acting),
      403,
      'SECOND_FACTOR_INVALID',
    )
    expect(await loginState(user.id)).toEqual(before)
    expect(await journalOf(user.id)).toEqual([])
    expect((await reset(user.id, acting)).status).toBe(200)
  })

  it('после предела неверных кодов — 429 и верному коду; страница кода Better Auth считает в тот же предел; через окно — снова можно', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000)
    const user = await newMember()
    const acting = await newMember('admin')
    for (let i = 0; i < SESSION_CODE_LIMIT.max; i += 1) {
      const code = wrongCode(acting)
      // Половина попыток — мимо маршрутов участников: ответ «верный или нет» даёт и сама библиотека.
      const res =
        i % 2 === 0
          ? await reset(user.id, acting, { code })
          : await acting.api('POST', '/auth/two-factor/verify-totp', { body: { code } })
      expect(res.status).toBe(i % 2 === 0 ? 403 : 401)
      pass(CODE_RATE_LIMIT.window)
    }
    const before = await loginState(user.id)
    const blocked = await reset(user.id, acting)
    const retryAfter = Number(blocked.headers.get('Retry-After'))
    await expectRefused(blocked, 429, 'TOO_MANY_ATTEMPTS')
    expect(retryAfter).toBeGreaterThan(60)
    const email = `${randomUUID()}@example.test`
    expect((await edit(user.id, { email, code: await codeOf(acting) }, acting)).status).toBe(429)
    expect(await loginState(user.id)).toEqual(before)
    // Предел — на учётную запись того, кто вводит: другому администратору он не мешает.
    expect((await edit(user.id, { email, code: await codeOf(admin) })).status).toBe(200)

    pass(SESSION_CODE_LIMIT.window)
    expect((await reset(user.id, acting)).status).toBe(200)
  })

  it('неверный код сразу считается неудачей: после предела с адреса — отказ без ожидания', async () => {
    const user = await newMember()
    const acting = await newMember('admin')
    for (let i = 0; i < CODE_RATE_LIMIT.max; i += 1) {
      expect((await reset(user.id, acting, { code: wrongCode(acting) })).status).toBe(403)
    }
    const blocked = await reset(user.id, acting)
    expect(blocked.status).toBe(429)
    // 1 — «ещё проверяется, повторите»: так отвечает незакрытая попытка.
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(1)
  })

  describe('один код — одно действие', () => {
    /** Часы стоят: код меняет только `next`. */
    const next = () => vi.setSystemTime(Date.now() + 30_000)
    const nowOf = (user: SignedInUser) => totp(user.totpSecret)

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    })

    it('введённый при входе, уже подтвердивший действие, принятый библиотекой — 403 и ничего не меняется; следующий подходит', async () => {
      const [acting, user] = [await newMember('admin'), await newMember()]
      const email = `${randomUUID()}@example.test`
      const refusedWith = async (code: string) => {
        const before = [await loginState(user.id), await journalOf(user.id)]
        await expectRefused(await reset(user.id, acting, { code }), 403, 'SECOND_FACTOR_USED')
        const changed = await edit(user.id, { email, code }, acting)
        await expectRefused(changed, 403, 'SECOND_FACTOR_USED')
        expect([await loginState(user.id), await journalOf(user.id)]).toEqual(before)
      }
      // Этим кодом администратор только что вошёл.
      await refusedWith(nowOf(acting))
      next()
      const used = nowOf(acting)
      expect((await reset(user.id, acting, { code: used })).status).toBe(200)
      await refusedWith(used)
      // Для входа он по-прежнему годится.
      const again = h.browser()
      expect((await signIn(again, acting.email, acting.password)).status).toBe(200)
      expect((await enterCode(again, acting.totpSecret)).status).toBe(200)
      // Библиотека принимает его ещё одно окно.
      next()
      await refusedWith(used)
      const b = h.browser()
      expect((await signIn(b, acting.email, acting.password)).status).toBe(200)
      expect((await enterCode(b, acting.totpSecret)).status).toBe(200)
      await refusedWith(nowOf(acting))
      next()
      const checked = await acting.api('POST', '/auth/two-factor/verify-totp', {
        body: { code: nowOf(acting) },
      })
      expect(checked.status).toBe(200)
      await refusedWith(nowOf(acting))
      next()
      expect((await edit(user.id, { email, code: nowOf(acting) }, acting)).status).toBe(200)
      // Просроченные коды не копятся.
      vi.setSystemTime(Date.now() + 600_000)
      expect((await reset(user.id, acting, { code: nowOf(acting) })).status).toBe(200)
      const kept = h.owner.selectFrom('accepted_code').selectAll().where('user_id', '=', acting.id)
      expect(await kept.execute()).toHaveLength(1)
    })

    it('два действия одновременно с одним кодом — проходит одно', async () => {
      const acting = await newMember('admin')
      const [first, second] = [await newMember(), await newMember()]
      next()
      const code = nowOf(acting)
      const answers = await Promise.all(
        [first, second].map(async (user) => {
          const res = await reset(user.id, acting, { code })
          return [res.status, ((await res.json()) as { code?: string }).code]
        }),
      )
      expect(answers.sort()).toEqual([
        [200, undefined],
        [403, 'SECOND_FACTOR_USED'],
      ])
      const changed = [await journalOf(first.id), await journalOf(second.id)]
      expect(changed.flat()).toHaveLength(1)
    })
  })

  it('верный код места не занимает: подряд больше предела — можно', async () => {
    const user = await newMember()
    for (let i = 0; i <= SESSION_CODE_LIMIT.max; i += 1) {
      const email = `${randomUUID()}@example.test`
      expect((await edit(user.id, { email, code: await codeOf(admin) })).status).toBe(200)
    }
  })
})

describe('имя и email', () => {
  it('имя — без кода, сессии остаются; прежнее и новое — в журнале; то же самое — без записи', async () => {
    const user = await newMember()
    const res = await edit(user.id, { name: '  Оксана Петренко ' })
    expect([res.status, await res.json()]).toEqual([
      200,
      expect.objectContaining({ userId: user.id, name: 'Оксана Петренко', email: user.email }),
    ])
    expect(await (await user.api('GET', '/me')).json()).toMatchObject({ name: 'Оксана Петренко' })
    const same = { name: 'Оксана Петренко', email: ` ${user.email.toUpperCase()} ` }
    expect((await edit(user.id, same)).status).toBe(200)
    expect((await user.api('GET', '/me')).status).toBe(200)
    expect(await journalOf(user.id)).toEqual([
      {
        project_id: projectId,
        action: 'member.renamed',
        actor_id: admin.id,
        details: { before: { name: 'Користувач' }, after: { name: 'Оксана Петренко' } },
      },
    ])
  })

  it('email: сессии завершены, начатый вход отменён, вход — по новому email с прежними паролем и кодом', async () => {
    const user = await newMember()
    const started = h.browser()
    expect((await signIn(started, user.email, user.password)).status).toBe(200)
    expect(await loginState(user.id)).toMatchObject({ waiting: 1 })
    const email = `new-${randomUUID()}@example.test`
    const res = await edit(user.id, {
      email: ` ${email.toUpperCase()} `,
      code: await codeOf(admin),
    })
    expect([res.status, await res.json()]).toEqual([200, expect.objectContaining({ email })])
    expect(await loginState(user.id)).toMatchObject({
      email,
      name: 'Користувач',
      two_factor_enabled: true,
      must_change_password: false,
      sessions: 0,
      devices: 0,
      waiting: 0,
    })
    expect((await user.api('GET', '/me')).status).toBe(401)
    expect((await enterCode(started, user.totpSecret)).status).toBe(401)
    expect((await signIn(h.browser(), user.email, user.password)).status).toBe(401)
    const b = h.browser()
    expect((await signIn(b, email, user.password)).status).toBe(200)
    expect((await enterCode(b, user.totpSecret)).status).toBe(200)
    expect(await journalOf(user.id)).toEqual([
      {
        project_id: projectId,
        action: 'member.email_changed',
        actor_id: admin.id,
        details: { before: { email: user.email }, after: { email } },
      },
    ])
  })

  it('смена email и сразу сброс: временный пароль подходит к новому email, прежний — ни к чему', async () => {
    const user = await newMember()
    const email = `${randomUUID()}@example.test`
    expect((await edit(user.id, { email, code: await codeOf(admin) })).status).toBe(200)
    const temporary = await resetOk(user.id)
    expect((await signIn(h.browser(), user.email, temporary)).status).toBe(401)
    await finishSignIn(h.browser(), email, temporary)
  })

  it('занятый email — 409 в любом регистре; второй учётной записи нет', async () => {
    const [user, other] = [await newMember(), await h.signIn()]
    const before = await loginState(user.id)
    for (const email of [other.email, other.email.toUpperCase()]) {
      const res = await edit(user.id, { email, name: 'Інша', code: await codeOf(admin) })
      await expectRefused(res, 409, 'EMAIL_TAKEN')
    }
    expect(await loginState(user.id)).toEqual(before)
    expect((await user.api('GET', '/me')).status).toBe(200)
    // Освободившийся email — снова один на всех, в любом регистре.
    const email = `${randomUUID()}@example.test`
    expect((await edit(user.id, { email, code: await codeOf(admin) })).status).toBe(200)
    const list = (await (
      await admin.api('GET', '/members', { project: projectId })
    ).json()) as MemberListEntry[]
    const roleId = list.find((m) => m.userId === user.id)?.roleId
    const body = { email: email.toUpperCase(), name: 'Двійник', roleId }
    const twin = await admin.api('POST', '/members/new', { project: projectId, body })
    await expectRefused(twin, 409, 'EMAIL_TAKEN')
  })

  it('два администратора одновременно дают один email двум людям — один получает 409, а не 500', async () => {
    const [first, second] = [await newMember(), await newMember()]
    const email = `${randomUUID()}@example.test`
    const statuses = await Promise.all([
      edit(first.id, { email, code: await codeOf(admin) }).then((res) => res.status),
      edit(second.id, { email, code: await codeOf(owner) }, owner).then((res) => res.status),
    ])
    expect(statuses.sort()).toEqual([200, 409])
  })

  it('перенесённый из Pipedrive: после смены имени и email загрузка и опрос находят того же человека и ничего не возвращают', async () => {
    const pd = { id: 7001, email: 'old-7001@example.test', name: 'З Pipedrive', active: true }
    const pass = async () => {
      const synced = await upsertUser(h.appDb, pd, { memberships: true })
      if (!synced) throw new Error('пользователь не сопоставлен')
      const member = await withSyncProject(h.appDb, projectId, (trx) =>
        ensureMember(trx, projectId, synced),
      )
      return { ...synced, member }
    }
    const { userId } = await pass()
    const email = `new-7001@example.test`
    const changed = await edit(userId, { name: 'Нове Ім’я', email, code: await codeOf(admin) })
    expect(changed.status).toBe(200)
    const users = () => h.owner.selectFrom('user').select('id').orderBy('id').execute()
    const before = await users()
    for (let i = 0; i < 2; i += 1) {
      expect(await pass()).toMatchObject({
        userId,
        created: false,
        member: { userId, issue: null },
      })
    }
    expect(await users()).toEqual(before)
    expect(await loginState(userId)).toMatchObject({ email, name: 'Нове Ім’я' })
  })

  it('неверные имя и email, пустое тело — 400', async () => {
    const user = await newMember()
    const code = await codeOf(admin)
    const cases: [unknown, string][] = [
      [{}, ''],
      [[], ''],
      [{ code }, ''],
      [{ name: ' ' }, 'name'],
      [{ name: 'я'.repeat(101) }, 'name'],
      [{ name: null }, 'name'],
      [{ email: 'не email', code }, 'email'],
      [{ email: `${'a'.repeat(250)}@example.test`, code }, 'email'],
      [{ email: null, code }, 'email'],
    ]
    for (const [body, path] of cases) {
      await expectRefused(await edit(user.id, body), 400, 'INVALID_MEMBER', { path })
    }
    expect(await journalOf(user.id)).toEqual([])
  })
})

/** Задвижка: `reached` — до неё дошли, `open` — пропустить дальше. */
function gate() {
  let open = () => {}
  let arrive = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  const reached = new Promise<void>((resolve) => {
    arrive = resolve
  })
  const pass = () => {
    arrive()
    return opened
  }
  return { open, reached, pass }
}

describe('гонки: сброс посреди запроса самого человека', () => {
  type Context = Awaited<ApiHarness['auth']['$context']>

  /** Запрос `request` останавливается до или после шага `step`, в это время идёт `event`. */
  async function during<T>(
    target: (context: Context) => object,
    step: string,
    when: 'before' | 'after',
    request: () => Promise<Response>,
    event: () => Promise<T>,
  ) {
    const object = target(await h.auth.$context) as Record<string, (...args: unknown[]) => unknown>
    const original = object[step] as (...args: unknown[]) => Promise<unknown>
    const { open, reached, pass } = gate()
    vi.spyOn(object, step).mockImplementationOnce(async (...args: unknown[]) => {
      if (when === 'before') await pass()
      const result = await original.apply(object, args)
      if (when === 'after') await pass()
      return result
    })
    const running = request()
    await reached
    const result = await event()
    open()
    return { res: await running, result }
  }

  async function resetDuring(
    user: { id: string },
    target: (context: Context) => object,
    step: string,
    when: 'before' | 'after',
    request: () => Promise<Response>,
  ) {
    const { res, result } = await during(target, step, when, request, () => resetOk(user.id))
    return { res, temporary: result }
  }

  /** После сброса действует только временный пароль, и вход с ним проходит до конца. */
  async function expectOnlyTemporary(
    user: { id: string; email: string },
    temporary: string,
    others: string[],
  ) {
    expect(await loginState(user.id)).toMatchObject({
      two_factor_enabled: false,
      must_change_password: true,
      twoFactor: 0,
      sessions: 0,
      devices: 0,
    })
    for (const password of others) {
      expect((await signIn(h.browser(), user.email, password)).status).toBe(401)
    }
    await finishSignIn(h.browser(), user.email, temporary)
  }

  /** Участник, который вошёл временным паролем и сменил его, но 2FA ещё не настроил. */
  async function withoutSecondFactor() {
    const user = await newMember()
    const temporary = await resetOk(user.id)
    const b = h.browser()
    expect((await signIn(b, user.email, temporary)).status).toBe(200)
    const password = newPassword()
    const body = { currentPassword: temporary, newPassword: password }
    expect((await b.api('POST', '/auth/change-password', { body })).status).toBe(200)
    return { id: user.id, email: user.email, password, b }
  }

  const passwords = (context: Context) => context.password
  const adapter = (context: Context) => context.internalAdapter

  it('вход: прежний пароль проверен, код ещё не введён', async () => {
    const user = await newMember()
    const b = h.browser()
    const { temporary } = await resetDuring(user, passwords, 'verify', 'after', () =>
      signIn(b, user.email, user.password),
    )
    expect((await enterCode(b, user.totpSecret)).status).toBe(401)
    expect(await sessionOf(b)).toBeNull()
    await expectOnlyTemporary(user, temporary, [user.password])
  })

  it('вход: код проверен, сессии ещё нет', async () => {
    const user = await newMember()
    const b = h.browser()
    expect((await signIn(b, user.email, user.password)).status).toBe(200)
    const { res, temporary } = await resetDuring(user, adapter, 'createSession', 'before', () =>
      enterCode(b, user.totpSecret),
    )
    expect(res.status).toBe(401)
    expect(await sessionOf(b)).toBeNull()
    await expectOnlyTemporary(user, temporary, [user.password])
  })

  it.each(['before', 'after'] as const)(
    'вход без второго фактора: сброс %s создания сессии',
    async (when) => {
      const user = await withoutSecondFactor()
      const b = h.browser()
      const { res, temporary } = await resetDuring(user, adapter, 'createSession', when, () =>
        signIn(b, user.email, user.password),
      )
      expect([res.status, await res.json()]).toEqual([
        401,
        expect.objectContaining({ code: 'SIGN_IN_CHANGED' }),
      ])
      expect(await sessionOf(b)).toBeNull()
      await expectOnlyTemporary(user, temporary, [user.password])
    },
  )

  it.each([true, false])(
    'смена пароля: прежний проверен, новый ещё не записан (закрыть остальные сессии: %s)',
    async (revokeOtherSessions) => {
      const user = await newMember()
      const next = newPassword()
      const { res, temporary } = await resetDuring(user, passwords, 'verify', 'after', () =>
        user.api('POST', '/auth/change-password', {
          body: { currentPassword: user.password, newPassword: next, revokeOtherSessions },
        }),
      )
      expect(res.status).toBe(401)
      expect(await sessionOf(user)).toBeNull()
      // Новый пароль не лёг поверх временного.
      await expectOnlyTemporary(user, temporary, [user.password, next])
    },
  )

  it('смена пароля уже записана, ответа ещё нет: временный пароль нужно сменить, сессии нет', async () => {
    const user = await newMember()
    const next = newPassword()
    const context = await h.auth.$context
    const { open, reached, pass } = gate()
    // Последний шаг записи библиотеки — новая сессия взамен прежних; сброс ждёт её транзакцию.
    const { createSession } = context.internalAdapter
    vi.spyOn(context.internalAdapter, 'createSession').mockImplementationOnce(async (...args) => {
      const created = await createSession(...args)
      await pass()
      return created
    })
    const changing = user.api('POST', '/auth/change-password', {
      body: { currentPassword: user.password, newPassword: next, revokeOtherSessions: true },
    })
    await reached
    const resetting = resetOk(user.id)
    await new Promise((resolve) => setTimeout(resolve, 500))
    open()
    const [, temporary] = await Promise.all([changing, resetting])
    expect(await sessionOf(user)).toBeNull()
    await expectOnlyTemporary(user, temporary, [user.password, next])
  })

  // Сессия появляется, когда сброс прежние сессии уже удалил и пишет временный пароль.
  it('вход создал сессию по прежнему паролю посреди сброса и оборвался: сессии нет', async () => {
    const user = await newMember()
    await sql`
      create function late_session() returns trigger language plpgsql security definer as $$ begin
        insert into session (id, token, user_id, expires_at)
          values ('late-session', 'late-session', new.user_id, now() + interval '1 day');
        return null;
      end $$
    `.execute(h.owner)
    await sql`
      create trigger late_session after update of password on account
        for each row execute function late_session()
    `.execute(h.owner)
    try {
      expect((await reset(user.id)).status).toBe(200)
    } finally {
      await sql`drop trigger late_session on account`.execute(h.owner)
      await sql`drop function late_session()`.execute(h.owner)
    }
    expect(await loginState(user.id)).toMatchObject({ sessions: 0 })
  })

  it('настройка второго фактора: секрет ещё не записан', async () => {
    const user = await withoutSecondFactor()
    const { res, temporary } = await resetDuring(user, passwords, 'verify', 'after', () =>
      user.b.api('POST', '/auth/two-factor/enable', { body: { password: user.password } }),
    )
    expect(res.status).toBe(401)
    await expectOnlyTemporary(user, temporary, [user.password])
  })

  it.each([
    ['updateUser', 'before'],
    ['updateUser', 'after'],
    ['createSession', 'before'],
    ['createSession', 'after'],
  ] as const)('настройка второго фактора: код верен, сброс — %s, %s', async (step, when) => {
    const user = await enabledSecondFactor()
    const { res, temporary } = await resetDuring(user, adapter, step, when, () =>
      enterCode(user.b, user.secret),
    )
    expect(res.status).toBe(401)
    expect(await sessionOf(user.b)).toBeNull()
    await expectOnlyTemporary(user, temporary, [user.password])
  })

  it.each(['со вторым фактором', 'без второго фактора'])(
    'смена email посреди входа %s: вход по прежнему email не закончить',
    async (kind) => {
      const user =
        kind === 'со вторым фактором'
          ? { ...(await newMember()), b: null }
          : await withoutSecondFactor()
      const email = `${randomUUID()}@example.test`
      const b = h.browser()
      const { res } = await during(
        passwords,
        'verify',
        'after',
        () => signIn(b, user.email, user.password),
        async () => {
          expect((await edit(user.id, { email, code: await codeOf(admin) })).status).toBe(200)
        },
      )
      if ('totpSecret' in user) {
        expect((await enterCode(b, user.totpSecret)).status).toBe(401)
      } else {
        expect(res.status).toBe(401)
      }
      expect(await sessionOf(b)).toBeNull()
      expect(await loginState(user.id)).toMatchObject({ email, sessions: 0, devices: 0 })
      expect((await signIn(h.browser(), email, user.password)).status).toBe(200)
    },
  )

  /** Второй фактор включён, но код ещё не подтверждён; `secret` — его секрет. */
  async function enabledSecondFactor() {
    const user = await withoutSecondFactor()
    const enabled = await user.b.api('POST', '/auth/two-factor/enable', {
      body: { password: user.password },
    })
    const { totpURI } = (await enabled.json()) as { totpURI: string }
    return { ...user, secret: new URL(totpURI).searchParams.get('secret') ?? '' }
  }

  it('первый код второго фактора по сессии, которую закрыла смена email: запрос прочитал её раньше — отказ, новой сессии нет', async () => {
    const { internalAdapter } = await h.auth.$context
    const { findSession } = internalAdapter
    // Сессию за запрос читают несколько раз: email меняется после каждого чтения по очереди.
    for (let stop = 1; ; stop += 1) {
      const user = await enabledSecondFactor()
      const email = `${randomUUID()}@example.test`
      let reads = 0
      const spy = vi.spyOn(internalAdapter, 'findSession').mockImplementation(async (...args) => {
        const found = await findSession(...args)
        if (found?.user.id === user.id) {
          reads += 1
          if (reads === stop) {
            expect((await edit(user.id, { email, code: await codeOf(admin) })).status).toBe(200)
          }
        }
        return found
      })
      const res = await enterCode(user.b, user.secret)
      spy.mockRestore()
      if (reads < stop) {
        // Чтения кончились: запрос прошёл без помех.
        expect([stop > 1, res.status]).toEqual([true, 200])
        return
      }
      expect({ stop, status: res.status }).toEqual({ stop, status: 401 })
      expect(await sessionOf(user.b)).toBeNull()
      expect(await loginState(user.id)).toMatchObject({ email, sessions: 0 })
    }
  })

  it('администратора сбросили, пока он подтверждал свой код, — его действие отклонено', async () => {
    const acting = await newMember('admin')
    const user = await newMember()
    const before = await loginState(user.id)
    const { getSession } = h.auth.api
    const { open, reached, pass } = gate()
    // Доступ уже проверен (access-guard.ts), код — ещё нет.
    vi.spyOn(h.auth.api, 'getSession').mockImplementationOnce((async (
      ...args: Parameters<typeof getSession>
    ) => {
      const session = await getSession(...args)
      await pass()
      return session
    }) as never)
    const running = reset(user.id, acting)
    await reached
    await resetOk(acting.id, admin)
    open()
    await expectRefused(await running, 403, 'SECOND_FACTOR_INVALID')
    expect(await loginState(user.id)).toEqual(before)
  })

  /**
   * Запрос самого человека блокирует строки в два шага, между ними начинается смена его email. Шаги —
   * те же команды, что у настоящих запросов.
   */
  type Step = (trx: Transaction<Database>, userId: string) => Promise<unknown>
  let contactId = ''
  const writeNote: Step = (trx, userId) =>
    trx
      .insertInto('note')
      .values({ project_id: projectId, contact_id: contactId, text: 'Нотатка', author_id: userId })
      .execute()
  // Перед фиксацией любого изменяющего запроса (project-context.ts) и у ответственного за сделку.
  const lockMembership: Step = (trx, userId) => lockActiveMember(trx, userId)
  // Начатый вход (pending-sign-in.ts): отметка, потом email под блокировкой.
  const markSignIn: Step = (trx, userId) =>
    trx
      .insertInto('known_device')
      .values({ id: randomUUID(), user_id: userId, account: 'pending', seen_at: Date.now() })
      .execute()
  const readEmail: Step = (trx, userId) =>
    trx.selectFrom('user').select('email').where('id', '=', userId).forShare().execute()

  it.each<[string, Step, Step]>([
    ['заметка сотрудника', writeNote, lockMembership],
    ['запись, где сотрудник сам и ответственный', lockMembership, writeNote],
    ['вход сотрудника', markSignIn, readEmail],
  ])('смена email и %s: без взаимной блокировки', async (_, first, second) => {
    const user = await newMember()
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: 'Клієнт' })
      .returning('id')
      .executeTakeFirstOrThrow()
    contactId = contact.id
    const { open, reached, pass } = gate()
    const own = withProject(h.appDb, projectId, async (trx) => {
      await first(trx, user.id)
      await pass()
      await second(trx, user.id)
    })
    await reached
    const email = `${randomUUID()}@example.test`
    const changing = edit(user.id, { email, code: await codeOf(admin) })
    await new Promise((resolve) => setTimeout(resolve, 500))
    open()
    const [mine, changed] = await Promise.allSettled([own, changing])
    expect(mine).toMatchObject({ status: 'fulfilled' })
    expect(changed).toMatchObject({ status: 'fulfilled', value: { status: 200 } })
    expect(await loginState(user.id)).toMatchObject({ email, sessions: 0 })
  })
})
