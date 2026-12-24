import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { teamIdsOf } from '../members/member-teams.ts'
import { createPipedriveClient, PIPEDRIVE_API_URL } from '../pipedrive-filters/client.ts'
import { withSyncProject } from './context.ts'
import { type SyncDatabase, type SyncProject, startSyncDatabase } from './test-db.ts'
import {
  ensureMember,
  fetchUsers,
  type PipedriveUser,
  type SyncedUser,
  upsertUser,
} from './users.ts'

// Пользователи Pipedrive (тикет crm-pipedrive-sync/06): учётные записи CRM по email, участие в
// проекте с ролью «менеджер», отключённые — отключёнными. Ролью приложения; Pipedrive — поддельный
// fetch, данные выдуманные.

let sync: SyncDatabase

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_users_test')
})

afterAll(async () => {
  await sync?.stop()
})

let nextId = 1000
/** Выдуманный пользователь Pipedrive с новым id и email. */
function pdUser(overrides: Partial<PipedriveUser> = {}): PipedriveUser {
  nextId += 1
  return {
    id: nextId,
    email: `pd-${nextId}@example.test`,
    name: `Менеджер ${nextId}`,
    active: true,
    ...overrides,
  }
}

const upsert = (user: PipedriveUser) => upsertUser(sync.appDb, user)

const ensure = (project: SyncProject, user: SyncedUser) =>
  withSyncProject(sync.appDb, project.id, (trx) => ensureMember(trx, project.id, user))

async function upsertOk(user: PipedriveUser): Promise<SyncedUser> {
  const synced = await upsert(user)
  if (!synced) throw new Error('пользователь не сопоставлен')
  return synced
}

/** Учётная запись — служебной ролью. */
async function userRow(userId: string) {
  return sync.owner
    .selectFrom('user')
    .select(['email', 'name', 'banned', 'ban_reason', 'must_change_password'])
    .where('id', '=', userId)
    .executeTakeFirst()
}

async function accountsOf(userId: string) {
  return sync.owner
    .selectFrom('account')
    .select(['id', 'password'])
    .where('user_id', '=', userId)
    .execute()
}

async function usersWithEmail(email: string) {
  return sync.owner.selectFrom('user').select('id').where('email', '=', email).execute()
}

/** Участие с шаблоном роли — служебной ролью. */
async function memberOf(project: SyncProject, userId: string) {
  return sync.owner
    .selectFrom('project_member as m')
    .innerJoin('role as r', 'r.id', 'm.role_id')
    .select(['r.template_key', 'm.role_id', teamIdsOf('m').as('team_ids'), 'm.disabled_at'])
    .where('m.project_id', '=', project.id)
    .where('m.user_id', '=', userId)
    .execute()
}

async function userLinks(project: SyncProject, userId: string) {
  return sync.owner
    .selectFrom('external_link')
    .select(['external_id', 'source'])
    .where('project_id', '=', project.id)
    .where('entity_type', '=', 'user')
    .where('entity_id', '=', userId)
    .execute()
}

async function issuesOf(pipedriveId: number) {
  return sync.owner
    .selectFrom('pipedrive_issue')
    .select(['entity', 'project_id', 'code', 'blocking', 'resolved_at'])
    .where('pipedrive_id', '=', String(pipedriveId))
    .orderBy('first_seen_at')
    .execute()
}

/** Пользователь CRM, заведённый не синхронизацией: со строкой account (паролем). */
async function crmUser(email: string): Promise<{ id: string; passwordHash: string }> {
  const id = `crm-${randomUUID()}`
  const passwordHash = `scrypt-vygadanyi-${randomUUID()}`
  await sync.owner.insertInto('user').values({ id, name: 'Наявний', email }).execute()
  await sync.owner
    .insertInto('account')
    .values({
      id: randomUUID(),
      account_id: id,
      provider_id: 'credential',
      user_id: id,
      password: passwordHash,
    })
    .execute()
  return { id, passwordHash }
}

/**
 * Транзакция, как у выдачи временного пароля (members/service.ts): блокирует учётную запись,
 * пишет строку account и must_change_password и держит блокировку до `release()`. `done` —
 * фиксация.
 */
async function holdPasswordIssue(userId: string) {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let onLocked = () => {}
  const locked = new Promise<void>((resolve) => {
    onLocked = resolve
  })
  const done = sync.owner.transaction().execute(async (trx) => {
    await trx.selectFrom('user').select('id').where('id', '=', userId).forUpdate().execute()
    await trx
      .insertInto('account')
      .values({
        id: randomUUID(),
        account_id: userId,
        provider_id: 'credential',
        user_id: userId,
        password: `scrypt-vygadanyi-${randomUUID()}`,
      })
      .execute()
    await trx
      .updateTable('user')
      .set({ must_change_password: true })
      .where('id', '=', userId)
      .execute()
    onLocked()
    await released
  })
  await locked
  return { release, done }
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
      where wait_event_type = 'Lock' and datname = current_database()`.execute(sync.owner)
    if ((rows[0]?.waiting ?? 0) > 0) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

async function roleId(project: SyncProject, templateKey: string): Promise<string> {
  const row = await sync.owner
    .selectFrom('role')
    .select('id')
    .where('project_id', '=', project.id)
    .where('template_key', '=', templateKey)
    .executeTakeFirstOrThrow()
  return row.id
}

describe('fetchUsers', () => {
  it('GET /v1/users: id, email в нижнем регистре, имя, активен ли; без email — null', async () => {
    const urls: string[] = []
    const fetch = (async (input: string | URL | Request) => {
      urls.push(String(input))
      return new Response(
        JSON.stringify({
          success: true,
          data: [
            {
              id: 7,
              name: ' Вигадана Особа ',
              email: '  Vygadana@Example.TEST ',
              active_flag: true,
            },
            { id: 8, name: 'Відключений', email: 'off@example.test', active_flag: false },
            { id: 9, name: 'Без пошти', email: '', active_flag: true },
            { id: 10, name: 'Не пошта', email: 'not-an-email', active_flag: true },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof globalThis.fetch
    let now = 0
    const client = createPipedriveClient({
      token: 'vygadanyi-token-0123456789abcdef',
      fetch,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    })

    expect(await fetchUsers(client)).toEqual([
      { id: 7, email: 'vygadana@example.test', name: 'Вигадана Особа', active: true },
      { id: 8, email: 'off@example.test', name: 'Відключений', active: false },
      { id: 9, email: null, name: 'Без пошти', active: true },
      { id: 10, email: null, name: 'Не пошта', active: true },
    ])
    expect(urls.map((u) => new URL(u).origin + new URL(u).pathname)).toEqual([
      `${PIPEDRIVE_API_URL}/users`,
    ])
  })

  it('ответ не список или id не целое положительное — ошибка, а не тихий пропуск', async () => {
    const client = (data: unknown) => ({ get: async () => data, getAll: async () => [] })
    await expect(fetchUsers(client({}))).rejects.toThrow(/users/)
    await expect(
      fetchUsers(client([{ id: '7', email: 'a@example.test', active_flag: true }])),
    ).rejects.toThrow(/id/)
  })
})

describe('upsertUser и ensureMember', () => {
  it('активный без пары в CRM: учётная запись без пароля; участие «менеджер» — только после ensureMember', async () => {
    const pd = pdUser()
    const synced = await upsertOk(pd)
    expect(synced).toMatchObject({ pipedriveId: pd.id, active: true, created: true })
    expect(await userRow(synced.userId)).toEqual({
      email: pd.email,
      name: pd.name,
      banned: false,
      ban_reason: null,
      must_change_password: false,
    })
    // Войти нельзя: строки account нет.
    expect(await accountsOf(synced.userId)).toEqual([])
    expect(await memberOf(sync.projects.a, synced.userId)).toEqual([])
    // Новый пользователь — проблема аккаунта, не блокирующая.
    expect(await issuesOf(pd.id)).toEqual([
      { entity: 'user', project_id: null, code: 'NEW_USER', blocking: false, resolved_at: null },
    ])

    expect(await ensure(sync.projects.a, synced)).toEqual({ userId: synced.userId, issue: null })
    expect(await memberOf(sync.projects.a, synced.userId)).toEqual([
      expect.objectContaining({ template_key: 'manager', team_ids: [], disabled_at: null }),
    ])
    expect(await userLinks(sync.projects.a, synced.userId)).toEqual([
      { external_id: String(pd.id), source: 'pipedrive' },
    ])
    expect(await memberOf(sync.projects.b, synced.userId)).toEqual([])
  })

  it('отключённый: заблокирован, участие с disabled_at, остаётся ответственным сделки', async () => {
    const pd = pdUser({ active: false })
    const synced = await upsertOk(pd)
    expect(synced).toMatchObject({ active: false, created: true })
    expect(await userRow(synced.userId)).toMatchObject({ banned: true })
    // Отключённому роль решать не нужно — NEW_USER нет.
    expect(await issuesOf(pd.id)).toEqual([])

    expect(await ensure(sync.projects.a, synced)).toEqual({ userId: synced.userId, issue: null })
    const [member] = await memberOf(sync.projects.a, synced.userId)
    expect(member?.template_key).toBe('manager')
    expect(member?.disabled_at).not.toBeNull()

    // Сделка с отключённым ответственным — запись синхронизации (deal_owner_fkey выполняется).
    const project = sync.projects.a
    const contactId = await sync.createContact(project)
    const deal = await withSyncProject(sync.appDb, project.id, (trx) =>
      trx
        .insertInto('deal')
        .values({
          project_id: project.id,
          title: 'Угода відключеного',
          pipeline_id: project.pipelineId,
          stage_id: project.stages[0],
          primary_contact_id: contactId,
          owner_id: synced.userId,
        })
        .returning('owner_id')
        .executeTakeFirstOrThrow(),
    )
    expect(deal.owner_id).toBe(synced.userId)
  })

  it('созданный синхронизацией и снова включённый в Pipedrive — блокировка снимается', async () => {
    const pd = pdUser({ active: false })
    const synced = await upsertOk(pd)
    expect(await userRow(synced.userId)).toMatchObject({ banned: true })
    await upsertOk({ ...pd, active: true })
    expect(await userRow(synced.userId)).toMatchObject({ banned: false, ban_reason: null })
  })

  it('отключён в Pipedrive, пока администратор выдаёт пароль, — учётная запись с паролем не блокируется', async () => {
    const pd = pdUser()
    const synced = await upsertOk(pd)
    const issuing = await holdPasswordIssue(synced.userId)
    const disabling = upsertUser(sync.appDb, { ...pd, active: false })
    const blocked = await blockedOnLock(disabling)
    issuing.release()
    await issuing.done
    await disabling
    expect(blocked).toBe(true)
    // Пароль появился раньше блокировки синхронизации — блокировать уже нельзя (её никто не снимет).
    expect(await userRow(synced.userId)).toMatchObject({ banned: false, ban_reason: null })
    expect(await accountsOf(synced.userId)).toHaveLength(1)
  })

  it('учётной записи с несменённым временным паролем новое участие — отключённым, проблема MEMBER_NEEDS_REVIEW; повтор участие не трогает', async () => {
    const email = `temporary-password-${randomUUID()}@example.test`
    const existing = await crmUser(email)
    // Временный пароль от администратора другого проекта: участник его ещё не сменил.
    await sync.owner
      .updateTable('user')
      .set({ must_change_password: true })
      .where('id', '=', existing.id)
      .execute()
    const pd = pdUser({ email })
    const synced = await upsertOk(pd)
    const review = {
      entity: 'user',
      pipedriveId: pd.id,
      projectId: sync.projects.a.id,
      code: 'MEMBER_NEEDS_REVIEW',
      blocking: false,
    }
    expect(await ensure(sync.projects.a, synced)).toEqual({ userId: existing.id, issue: review })
    const [member] = await memberOf(sync.projects.a, existing.id)
    expect(member?.template_key).toBe('manager')
    expect(member?.disabled_at).not.toBeNull()
    expect(await userLinks(sync.projects.a, existing.id)).toEqual([
      { external_id: String(pd.id), source: 'pipedrive' },
    ])
    // Участие уже есть: синхронизация его не включает и проблему заново не поднимает.
    expect(await ensure(sync.projects.a, synced)).toEqual({ userId: existing.id, issue: null })
    expect(await memberOf(sync.projects.a, existing.id)).toEqual([member])
    // Отключённому в Pipedrive участие и так отключено — решать администратору нечего.
    expect(await ensure(sync.projects.b, { ...synced, active: false })).toEqual({
      userId: existing.id,
      issue: null,
    })
    expect((await memberOf(sync.projects.b, existing.id))[0]?.disabled_at).not.toBeNull()
  })

  it('учётной записи со своим паролем новое участие — включённым, без проблемы', async () => {
    const email = `own-password-${randomUUID()}@example.test`
    const existing = await crmUser(email)
    const synced = await upsertOk(pdUser({ email }))
    expect(await ensure(sync.projects.b, synced)).toEqual({ userId: existing.id, issue: null })
    expect(await memberOf(sync.projects.b, existing.id)).toEqual([
      expect.objectContaining({ template_key: 'manager', disabled_at: null }),
    ])
  })

  it('участие уже есть — ensureMember учётную запись не держит: upsertUser того же пользователя не ждёт конца записи', async () => {
    const pd = pdUser()
    const synced = await upsertOk(pd)
    await ensure(sync.projects.a, synced)
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let onEnsured = () => {}
    const ensured = new Promise<void>((resolve) => {
      onEnsured = resolve
    })
    const writing = withSyncProject(sync.appDb, sync.projects.a.id, async (trx) => {
      const result = await ensureMember(trx, sync.projects.a.id, synced)
      onEnsured()
      await released
      return result
    })
    await ensured
    const upserting = upsertUser(sync.appDb, { ...pd, active: false })
    const blocked = await blockedOnLock(upserting)
    release()
    expect(await writing).toEqual({ userId: synced.userId, issue: null })
    await upserting
    expect(blocked).toBe(false)
    expect(await userRow(synced.userId)).toMatchObject({ banned: true })
  })

  it('две записи синхронизации заводят участие одного нового пользователя в одном проекте — вторая ждёт первую и берёт её участие, без 23505', async () => {
    const synced = await upsertOk(pdUser())
    const project = sync.projects.b
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let onEnsured = () => {}
    const ensured = new Promise<void>((resolve) => {
      onEnsured = resolve
    })
    const first = withSyncProject(sync.appDb, project.id, async (trx) => {
      const result = await ensureMember(trx, project.id, synced)
      onEnsured()
      await released
      return result
    })
    await ensured
    const second = ensure(project, synced)
    const blocked = await blockedOnLock(second)
    release()
    const results = await Promise.allSettled([first, second])
    expect(blocked).toBe(true)
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : String(r.reason)))).toEqual([
      { userId: synced.userId, issue: null },
      { userId: synced.userId, issue: null },
    ])
    expect(await memberOf(project, synced.userId)).toEqual([
      expect.objectContaining({ template_key: 'manager', disabled_at: null }),
    ])
  })

  it('новое участие ждёт выдачу пароля, которая держит учётную запись, и видит её пароль — участие отключено, MEMBER_NEEDS_REVIEW', async () => {
    const pd = pdUser()
    const synced = await upsertOk(pd)
    const issuing = await holdPasswordIssue(synced.userId)
    const ensuring = ensure(sync.projects.b, synced)
    const blocked = await blockedOnLock(ensuring)
    issuing.release()
    await issuing.done
    expect(await ensuring).toMatchObject({
      userId: synced.userId,
      issue: { code: 'MEMBER_NEEDS_REVIEW', projectId: sync.projects.b.id, blocking: false },
    })
    expect(blocked).toBe(true)
    expect((await memberOf(sync.projects.b, synced.userId))[0]?.disabled_at).not.toBeNull()
  })

  it('существующий участник CRM с тем же email: связывается; роль, команды и пароль не меняются; отключение — только участия и без обратного включения', async () => {
    const project = sync.projects.a
    const email = `existing-${randomUUID()}@example.test`
    const existing = await crmUser(email)
    const lead = await crmUser(`lead-${randomUUID()}@example.test`)
    const head = await roleId(project, 'head')
    const teamIds = await sync.owner.transaction().execute(async (trx) => {
      await trx
        .insertInto('project_member')
        .values({ project_id: project.id, user_id: lead.id, role_id: head })
        .execute()
      const team = await trx
        .insertInto('team')
        .values({ project_id: project.id, name: `Команда ${randomUUID()}`, lead_user_id: lead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values({ project_id: project.id, team_id: team.id, user_id: lead.id })
        .execute()
      await trx
        .insertInto('project_member')
        .values({ project_id: project.id, user_id: existing.id, role_id: head })
        .execute()
      // Две команды: синхронизация не трогает ни одну (тикет crm-build/30).
      const second = await trx
        .insertInto('team')
        .values({ project_id: project.id, name: `Команда ${randomUUID()}`, lead_user_id: null })
        .returning('id')
        .executeTakeFirstOrThrow()
      const teams = [team.id, second.id].sort()
      await trx
        .insertInto('team_member')
        .values(teams.map((id) => ({ project_id: project.id, team_id: id, user_id: existing.id })))
        .execute()
      return teams
    })

    const pd = pdUser({ email: email.toUpperCase() })
    const synced = await upsertOk({ ...pd, email })
    expect(synced).toEqual({
      pipedriveId: pd.id,
      userId: existing.id,
      email,
      active: true,
      created: false,
    })
    expect(await issuesOf(pd.id)).toEqual([])
    expect(await ensure(project, synced)).toEqual({ userId: existing.id, issue: null })
    const unchanged = { role_id: head, team_ids: teamIds, disabled_at: null }
    expect(await memberOf(project, existing.id)).toEqual([expect.objectContaining(unchanged)])
    expect(await userLinks(project, existing.id)).toEqual([
      { external_id: String(pd.id), source: 'pipedrive' },
    ])

    // Отключён в Pipedrive: учётную запись не блокирует, участие отключает.
    const disabled = await upsertOk({ ...pd, email, active: false })
    expect(await userRow(existing.id)).toMatchObject({ banned: false, name: 'Наявний' })
    await ensure(project, disabled)
    const [off] = await memberOf(project, existing.id)
    expect(off).toMatchObject({ role_id: head, team_ids: teamIds })
    expect(off?.disabled_at).not.toBeNull()

    // Снова включён в Pipedrive — участие остаётся отключённым.
    const enabled = await upsertOk({ ...pd, email, active: true })
    await ensure(project, enabled)
    const [still] = await memberOf(project, existing.id)
    expect(still?.disabled_at).toEqual(off?.disabled_at)
    expect(await accountsOf(existing.id)).toEqual([
      expect.objectContaining({ password: existing.passwordHash }),
    ])
  })

  it('тимлида, отключённого в Pipedrive, отключает и CRM: его команда — временно без тимлида', async () => {
    const project = sync.projects.a
    const email = `teamlead-${randomUUID()}@example.test`
    const lead = await crmUser(email)
    const manager = await roleId(project, 'manager')
    await sync.owner.transaction().execute(async (trx) => {
      await trx
        .insertInto('project_member')
        .values({ project_id: project.id, user_id: lead.id, role_id: manager })
        .execute()
      const team = await trx
        .insertInto('team')
        .values({ project_id: project.id, name: `Команда ${randomUUID()}`, lead_user_id: lead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values({ project_id: project.id, team_id: team.id, user_id: lead.id })
        .execute()
    })
    const pd = pdUser({ email, active: false })
    const synced = await upsertOk(pd)
    expect(await ensure(project, synced)).toMatchObject({ userId: lead.id, issue: null })
    const [member] = await memberOf(project, lead.id)
    expect(member?.disabled_at).not.toBeNull()
    const team = await sync.owner
      .selectFrom('team')
      .select('lead_user_id')
      .where('id', '=', member?.team_ids[0] ?? '')
      .executeTakeFirstOrThrow()
    expect(team.lead_user_id).toBeNull()
    expect(await userLinks(project, lead.id)).toHaveLength(1)
  })

  it('последнего администратора проекта, отключённого в Pipedrive, база отключить не даёт — участие остаётся, проблема не блокирующая', async () => {
    // Отдельный проект: в нём этот пользователь — единственный администратор.
    nextId += 1
    const { id } = await sync.owner
      .insertInto('project')
      .values({ code: `sync-admin-${nextId}`, name: 'Один адміністратор' })
      .returning('id')
      .executeTakeFirstOrThrow()
    // Воронка ensureMember не нужна: только id проекта.
    const project: SyncProject = { id, pipelineId: '', stages: ['', ''] }
    const email = `last-admin-${randomUUID()}@example.test`
    const admin = await crmUser(email)
    await sync.owner
      .insertInto('project_member')
      .values({
        project_id: id,
        user_id: admin.id,
        role_id: await roleId(project, 'admin'),
      })
      .execute()

    const pd = pdUser({ email, active: false })
    const synced = await upsertOk(pd)
    expect(await ensure(project, synced)).toEqual({
      userId: admin.id,
      issue: {
        entity: 'user',
        pipedriveId: pd.id,
        projectId: id,
        code: 'MEMBER_NOT_DISABLED',
        blocking: false,
      },
    })
    const [member] = await memberOf(project, admin.id)
    expect(member).toMatchObject({ template_key: 'admin', disabled_at: null })
    expect(await userLinks(project, admin.id)).toEqual([
      { external_id: String(pd.id), source: 'pipedrive' },
    ])
  })

  it('двойник по email отключён в Pipedrive — учётную запись, связанную с другим id Pipedrive, синхронизация не блокирует и не разблокирует; только UNKNOWN_USER', async () => {
    // Ссылка — только в проекте B: проверка конфликта в upsertUser обходит все проекты.
    const project = sync.projects.b
    const owner = pdUser()
    const ownerSynced = await upsertOk(owner)
    await ensure(project, ownerSynced)

    const twin = pdUser({ email: owner.email, active: false })
    const twinSynced = await upsertOk(twin)
    expect(twinSynced.userId).toBe(ownerSynced.userId)
    expect(await userRow(ownerSynced.userId)).toMatchObject({ banned: false, ban_reason: null })
    expect(await ensure(project, twinSynced)).toMatchObject({
      userId: null,
      issue: { code: 'UNKNOWN_USER', projectId: project.id, blocking: true },
    })
    const [member] = await memberOf(project, ownerSynced.userId)
    expect(member?.disabled_at).toBeNull()

    // Обратный случай: владелец отключён в Pipedrive — блокировка его; включённый двойник её не
    // снимает, а сам владелец, включённый обратно, — снимает.
    await upsertOk({ ...owner, active: false })
    expect(await userRow(ownerSynced.userId)).toMatchObject({ banned: true })
    await upsertOk({ ...twin, active: true })
    expect(await userRow(ownerSynced.userId)).toMatchObject({ banned: true })
    await upsertOk({ ...owner, active: true })
    expect(await userRow(ownerSynced.userId)).toMatchObject({ banned: false, ban_reason: null })
  })

  it('повтор upsertUser и ensureMember — без дублей; ссылки в двух проектах независимы', async () => {
    const pd = pdUser()
    const first = await upsertOk(pd)
    const second = await upsertOk(pd)
    expect(second).toEqual({ ...first, created: false })
    expect(await usersWithEmail(pd.email ?? '')).toHaveLength(1)
    // NEW_USER открыт один (повтор только продлевает его).
    expect(await issuesOf(pd.id)).toHaveLength(1)

    for (let i = 0; i < 2; i += 1) {
      await ensure(sync.projects.a, second)
      await ensure(sync.projects.b, second)
    }
    for (const project of [sync.projects.a, sync.projects.b]) {
      expect(await memberOf(project, first.userId)).toHaveLength(1)
      expect(await userLinks(project, first.userId)).toEqual([
        { external_id: String(pd.id), source: 'pipedrive' },
      ])
    }
    // Ссылка проекта B не видна в проекте A (RLS) и наоборот.
    const visible = await withProject(sync.appDb, sync.projects.a.id, (trx) =>
      trx
        .selectFrom('external_link')
        .select('project_id')
        .where('entity_type', '=', 'user')
        .where('entity_id', '=', first.userId)
        .execute(),
    )
    expect(visible).toEqual([{ project_id: sync.projects.a.id }])
  })

  it('без email — UNKNOWN_USER (блокирующая), пользователь не создан; появился email — проблема закрыта', async () => {
    const pd = pdUser({ email: null })
    const before = await sync.owner.selectFrom('user').select('id').execute()
    expect(await upsert(pd)).toBeNull()
    expect(await sync.owner.selectFrom('user').select('id').execute()).toHaveLength(before.length)
    expect(await issuesOf(pd.id)).toEqual([
      { entity: 'user', project_id: null, code: 'UNKNOWN_USER', blocking: true, resolved_at: null },
    ])

    await upsertOk({ ...pd, email: `found-${pd.id}@example.test` })
    const issues = await issuesOf(pd.id)
    expect(issues.find((i) => i.code === 'UNKNOWN_USER')?.resolved_at).not.toBeNull()
  })

  it('конфликт email: email у пользователя CRM, связанного с другим id Pipedrive, — UNKNOWN_USER, пользователь не создан, ссылка не меняется', async () => {
    const project = sync.projects.a
    const owner = pdUser()
    const ownerSynced = await upsertOk(owner)
    await ensure(project, ownerSynced)
    const usersBefore = await sync.owner.selectFrom('user').select('id').execute()

    // Другой пользователь Pipedrive с тем же email.
    const twin = pdUser({ email: owner.email })
    const twinSynced = await upsertOk(twin)
    expect(twinSynced.userId).toBe(ownerSynced.userId)
    expect(await sync.owner.selectFrom('user').select('id').execute()).toHaveLength(
      usersBefore.length,
    )
    expect(await ensure(project, twinSynced)).toEqual({
      userId: null,
      issue: {
        entity: 'user',
        pipedriveId: twin.id,
        projectId: project.id,
        code: 'UNKNOWN_USER',
        blocking: true,
      },
    })
    expect(await userLinks(project, ownerSynced.userId)).toEqual([
      { external_id: String(owner.id), source: 'pipedrive' },
    ])

    // id Pipedrive уже связан с другим пользователем CRM — UNKNOWN_USER, не ошибка.
    const third = await upsertOk(pdUser())
    expect(await ensure(project, { ...ownerSynced, userId: third.userId })).toMatchObject({
      userId: null,
      issue: { code: 'UNKNOWN_USER', projectId: project.id, blocking: true },
    })
    expect(await memberOf(project, third.userId)).toEqual([])

    // Оба конфликта сразу: id связан с одним пользователем, пользователь — с другим id.
    const other = await upsertOk(pdUser())
    await ensure(project, other)
    expect(
      await ensure(project, { ...ownerSynced, userId: other.userId, created: false }),
    ).toMatchObject({ userId: null, issue: { code: 'UNKNOWN_USER', projectId: project.id } })
  })

  describe('email сменили у уже связанного пользователя Pipedrive (тикет crm-build/31)', () => {
    const openUnknown = async (pipedriveId: number) =>
      (await issuesOf(pipedriveId)).filter((i) => i.code === 'UNKNOWN_USER' && !i.resolved_at)
    /** Администратор меняет email в CRM (members/service.ts). */
    const changeEmail = (userId: string, email: string) =>
      sync.owner.updateTable('user').set({ email }).where('id', '=', userId).execute()
    const linkEmails = async (pipedriveId: number) => {
      const rows = await sync.owner
        .selectFrom('external_link')
        .select('source_email')
        .where('entity_type', '=', 'user')
        .where('external_id', '=', String(pipedriveId))
        .execute()
      return rows.map((row) => row.source_email)
    }
    /** Пользователь Pipedrive, связанный в обоих проектах. */
    async function linkedUser() {
      const pd = pdUser()
      const synced = await upsertOk(pd)
      for (const project of [sync.projects.a, sync.projects.b]) await ensure(project, synced)
      expect(await linkEmails(pd.id)).toEqual([pd.email, pd.email])
      return { pd, userId: synced.userId }
    }

    it('место в Pipedrive отдали новому человеку — UNKNOWN_USER в каждом проходе: прежнему сотруднику ничего не пишется, чужая и новая учётные записи не берутся', async () => {
      const { pd, userId } = await linkedUser()
      const third = await crmUser(`third-${pd.id}@example.test`)
      const before = await userRow(userId)
      const accounts = await sync.owner.selectFrom('user').select('id').execute()
      for (const email of [`new-${pd.id}@example.test`, `third-${pd.id}@example.test`]) {
        // Второй проход не принимает новый email за прежний.
        for (let i = 0; i < 2; i += 1) {
          expect(await upsert({ ...pd, email, name: 'Нова людина', active: false })).toBeNull()
          expect(await openUnknown(pd.id)).toEqual([
            expect.objectContaining({ project_id: null, blocking: true }),
          ])
        }
      }
      expect(await userRow(userId)).toEqual(before)
      expect(await sync.owner.selectFrom('user').select('id').execute()).toHaveLength(
        accounts.length,
      )
      expect(await userLinks(sync.projects.a, third.id)).toEqual([])
      expect(await linkEmails(pd.id)).toEqual([pd.email, pd.email])
      // Email вернули — прежняя учётная запись, проблема закрыта.
      expect((await upsertOk(pd)).userId).toBe(userId)
      expect(await openUnknown(pd.id)).toEqual([])
    })

    it('email сменили в CRM, а освободившийся отдали другому человеку — связь держится, записи — прежнему', async () => {
      const pd = pdUser()
      const { userId } = await upsertOk(pd)
      await ensure(sync.projects.a, await upsertOk(pd))
      await changeEmail(userId, `ivan-${pd.id}@example.test`)
      expect((await upsertOk(pd)).userId).toBe(userId)
      const petro = await crmUser(pd.email ?? '')
      const synced = await upsertOk(pd)
      expect(synced).toMatchObject({ userId, created: false })
      // И в проекте, где связи ещё не было.
      expect(await ensure(sync.projects.b, synced)).toEqual({ userId, issue: null })
      expect(await memberOf(sync.projects.b, petro.id)).toEqual([])
      expect(await linkEmails(pd.id)).toEqual([pd.email, pd.email])
    })

    it('email сменили и в CRM, и в Pipedrive — тот же человек; новый email запоминается во всех проектах', async () => {
      const { pd, userId } = await linkedUser()
      const email = `both-${pd.id}@example.test`
      expect(await upsert({ ...pd, email })).toBeNull()
      await changeEmail(userId, email)
      expect((await upsertOk({ ...pd, email })).userId).toBe(userId)
      expect(await openUnknown(pd.id)).toEqual([])
      expect(await linkEmails(pd.id)).toEqual([email, email])
      // Дальше прежним считается уже он.
      await changeEmail(userId, `crm-${pd.id}@example.test`)
      expect((await upsertOk({ ...pd, email })).userId).toBe(userId)
      expect(await upsert(pd)).toBeNull()
    })

    it('ссылка без email (записана до миграции 0084): тот же email — тот же человек, и он запоминается', async () => {
      const { pd, userId } = await linkedUser()
      await sync.owner
        .updateTable('external_link')
        .set({ source_email: null })
        .where('external_id', '=', String(pd.id))
        .execute()
      expect((await upsertOk(pd)).userId).toBe(userId)
      expect(await linkEmails(pd.id)).toEqual([pd.email, pd.email])
    })
  })
})

describe('смена состояния пользователя в проходе синхронизации (тикет 16, долг 2)', () => {
  // Проход синхронизации (entities.ts): upsertUser с флагом memberships. Оба проекта — в зеркале.
  const pass = async (user: PipedriveUser) => {
    const synced = await upsertUser(sync.appDb, user, { memberships: true })
    if (!synced) throw new Error('пользователь не сопоставлен')
    return synced
  }

  beforeAll(async () => {
    await sync.owner
      .updateTable('project')
      .set({ pipedrive_mirror: true })
      .where('id', 'in', [sync.projects.a.id, sync.projects.b.id])
      .execute()
  })

  async function addSession(userId: string) {
    await sync.owner
      .insertInto('session')
      .values({
        id: randomUUID(),
        token: randomUUID(),
        expires_at: new Date('2027-06-01T00:00:00Z'),
        user_id: userId,
      })
      .execute()
  }

  async function sessionsOf(userId: string) {
    return sync.owner.selectFrom('session').select('id').where('user_id', '=', userId).execute()
  }

  /** Состояние участия: включено, отключила синхронизация или отключил администратор. */
  async function state(project: SyncProject, userId: string) {
    const row = await sync.owner
      .selectFrom('project_member')
      .select(['disabled_at', 'disabled_by'])
      .where('project_id', '=', project.id)
      .where('user_id', '=', userId)
      .executeTakeFirst()
    if (!row) return 'none'
    if (row.disabled_at === null) return 'enabled'
    return row.disabled_by === null ? 'sync' : 'admin'
  }

  const states = async (userId: string) => ({
    a: await state(sync.projects.a, userId),
    b: await state(sync.projects.b, userId),
  })

  /** Участие вне синхронизации: служебной ролью, без ссылки `user`. */
  async function addMember(project: SyncProject, userId: string, templateKey = 'manager') {
    await sync.owner
      .insertInto('project_member')
      .values({
        project_id: project.id,
        user_id: userId,
        role_id: await roleId(project, templateKey),
      })
      .execute()
  }

  async function setMember(
    project: SyncProject,
    userId: string,
    values: { disabled_at: Date | null; disabled_by: string | null },
  ) {
    await sync.owner
      .updateTable('project_member')
      .set(values)
      .where('project_id', '=', project.id)
      .where('user_id', '=', userId)
      .execute()
  }

  it('отключён — участия проектов зеркала отключены, сессии удалены; включённое администратором участие следующий проход и ensureMember не отключают; снова активен — включаются только участия, отключённые синхронизацией', async () => {
    const pd = pdUser()
    const synced = await pass(pd)
    await ensure(sync.projects.a, synced)
    await ensure(sync.projects.b, synced)
    await addSession(synced.userId)
    expect(await states(synced.userId)).toEqual({ a: 'enabled', b: 'enabled' })

    const off = await pass({ ...pd, active: false })
    expect(await userRow(synced.userId)).toMatchObject({ banned: true })
    expect(await states(synced.userId)).toEqual({ a: 'sync', b: 'sync' })
    expect(await sessionsOf(synced.userId)).toEqual([])

    // Администратор включил участие в A: следующий проход и запись с этим ответственным его не
    // отключают — смены состояния в Pipedrive не было.
    await setMember(sync.projects.a, synced.userId, { disabled_at: null, disabled_by: null })
    await pass({ ...pd, active: false })
    expect(await ensure(sync.projects.a, off)).toEqual({ userId: synced.userId, issue: null })
    expect(await states(synced.userId)).toEqual({ a: 'enabled', b: 'sync' })

    // Потом администратор сам отключил участие в A — снова активный пользователь получает обратно
    // только участие, которое отключила синхронизация.
    const admin = await crmUser(`admin-${randomUUID()}@example.test`)
    await setMember(sync.projects.a, synced.userId, {
      disabled_at: new Date(),
      disabled_by: admin.id,
    })
    await pass(pd)
    expect(await userRow(synced.userId)).toMatchObject({ banned: false, ban_reason: null })
    expect(await states(synced.userId)).toEqual({ a: 'admin', b: 'enabled' })
  })

  it('учётная запись с паролем и администратор системы без участий (роль через запятую — isSystemOwner): участия и сессии не трогаются, проблема USER_KEEPS_ACCESS; снова активен — закрыта', async () => {
    const email = `with-password-${randomUUID()}@example.test`
    const member = await crmUser(email)
    const pd = pdUser({ email })
    const synced = await pass(pd)
    await ensure(sync.projects.a, synced)
    await addSession(member.id)

    const systemOwner = `crm-${randomUUID()}`
    const ownerEmail = `system-owner-${randomUUID()}@example.test`
    await sync.owner
      .insertInto('user')
      .values({ id: systemOwner, name: 'Власник', email: ownerEmail, role: 'user,admin' })
      .execute()
    await addSession(systemOwner)
    const ownerPd = pdUser({ email: ownerEmail })

    for (const user of [pd, ownerPd]) await pass({ ...user, active: false })
    expect(await states(member.id)).toEqual({ a: 'enabled', b: 'none' })
    for (const id of [member.id, systemOwner]) {
      expect(await userRow(id)).toMatchObject({ banned: false })
      expect(await sessionsOf(id)).toHaveLength(1)
    }
    for (const user of [pd, ownerPd]) {
      expect(await issuesOf(user.id)).toContainEqual({
        entity: 'user',
        project_id: null,
        code: 'USER_KEEPS_ACCESS',
        blocking: false,
        resolved_at: null,
      })
    }

    await pass(pd)
    expect(await issuesOf(pd.id)).toContainEqual(
      expect.objectContaining({ code: 'USER_KEEPS_ACCESS', resolved_at: expect.any(Date) }),
    )
  })

  it('двойник по email: учётная запись связана в A с активным пользователем Pipedrive — отключённый двойник не трогает её участие в B', async () => {
    const owner = pdUser()
    const synced = await pass(owner)
    await ensure(sync.projects.a, synced)
    await addMember(sync.projects.b, synced.userId)
    await addSession(synced.userId)

    await pass(pdUser({ email: owner.email, active: false }))
    expect(await userRow(synced.userId)).toMatchObject({ banned: false })
    expect(await states(synced.userId)).toEqual({ a: 'enabled', b: 'enabled' })
    expect(await sessionsOf(synced.userId)).toHaveLength(1)
  })

  it('без ссылки user этого id Pipedrive — учётная запись блокируется, участия и сессии не трогаются', async () => {
    const pd = pdUser()
    const synced = await pass(pd)
    await addMember(sync.projects.a, synced.userId)
    await addSession(synced.userId)

    await pass({ ...pd, active: false })
    expect(await userRow(synced.userId)).toMatchObject({ banned: true })
    expect(await states(synced.userId)).toEqual({ a: 'enabled', b: 'none' })
    expect(await sessionsOf(synced.userId)).toHaveLength(1)
  })

  it('последнего администратора проекта база отключить не даёт — участие и сессии остаются, MEMBER_NOT_DISABLED этого проекта; остальные участия отключены', async () => {
    const pd = pdUser()
    const synced = await pass(pd)
    await ensure(sync.projects.a, synced)
    nextId += 1
    const { id } = await sync.owner
      .insertInto('project')
      .values({
        code: `sync-last-admin-${nextId}`,
        name: 'Один адміністратор',
        pipedrive_mirror: true,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const project: SyncProject = { id, pipelineId: '', stages: ['', ''] }
    await addMember(project, synced.userId, 'admin')
    await addSession(synced.userId)

    await pass({ ...pd, active: false })
    expect(await state(project, synced.userId)).toBe('enabled')
    expect(await states(synced.userId)).toEqual({ a: 'sync', b: 'none' })
    expect(await sessionsOf(synced.userId)).toHaveLength(1)
    expect(await issuesOf(pd.id)).toContainEqual({
      entity: 'user',
      project_id: id,
      code: 'MEMBER_NOT_DISABLED',
      blocking: false,
      resolved_at: null,
    })
  })
})
