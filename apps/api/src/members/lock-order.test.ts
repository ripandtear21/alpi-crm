import { randomInt } from 'node:crypto'
import type { MemberSummary, TeamSummary } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withSyncProject } from '../pipedrive-sync/context.ts'
import { ensureMember } from '../pipedrive-sync/users.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'

// Блокировки при отключении участника (тикет crm-build/28): отключение ждёт записи, которую человек
// уже фиксирует, а встречные изменения участников и команд не ждут друг друга — без 500. Настоящий
// PostgreSQL, API ходит ролью приложения. Имена — выдуманные.

describe('отключение участника и одновременные запросы', () => {
  let h: ApiHarness
  let owner: SignedInUser
  let project: string
  /** Второй проект: участие в нём сохраняет сессии отключённого. */
  let other: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_member_locks')
    owner = await h.signIn('owner')
    project = (await h.createProject(owner, 'Блокування')).id
    other = (await h.createProject(owner, 'Другий проєкт')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  const api = (user: SignedInUser, method: Method, path: string, body?: unknown) =>
    user.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  async function newMember(templateKey: string): Promise<SignedInUser> {
    const user = await h.signIn()
    await h.addMember(project, user.id, templateKey)
    await h.addMember(other, user.id, 'manager')
    return user
  }

  async function newTeam(leadUserId: string): Promise<string> {
    const res = await api(owner, 'POST', '/teams', { name: `К${randomInt(1e9)}`, leadUserId })
    expect(res.status).toBe(201)
    return ((await res.json()) as TeamSummary).id
  }

  /** Ждёт, пока в очереди на блокировку встанут `count` подключений (до 10 с). */
  async function waiting(count: number): Promise<void> {
    await expect
      .poll(
        async () => {
          const { rows } = await sql<{ n: number }>`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`.execute(h.owner)
          return rows[0]?.n
        },
        { timeout: 10_000, interval: 50 },
      )
      .toBe(count)
  }

  /** Строку участия `userId` сейчас никто не держит; занята — ошибка 55P03. */
  const memberIsFree = (userId: string) =>
    sql`select 1 from project_member where project_id = ${project} and user_id = ${userId}
      for update nowait`.execute(h.owner)

  /** Пока строку команды держит другая транзакция, `start` ждёт её и строку участия не держит. */
  async function waitsForTeamFirst<T>(teamId: string, userId: string, start: () => Promise<T>) {
    let pending: Promise<T> | undefined
    await h.owner.transaction().execute(async (trx) => {
      await sql`select 1 from team where id = ${teamId} for update`.execute(trx)
      pending = start()
      await waiting(1)
      await memberIsFree(userId)
    })
    return pending as Promise<T>
  }

  it('отключение ждёт записи, которую человек уже фиксирует: после его ответа новых записей нет', async () => {
    // Отложенный триггер останавливает фиксацию: участие уже проверено, запись ещё не видна.
    const GATE = 28
    await sql
      .raw(`
        create function public.test_slow_commit() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(${GATE}); return null; end $$;
        create constraint trigger test_slow_commit after insert on contact
          deferrable initially deferred for each row execute function public.test_slow_commit()
      `)
      .execute(h.owner)
    try {
      const user = await newMember('manager')
      let saving: Promise<Response> | undefined
      let disabling: Promise<Response> | undefined
      let disabled = false
      await h.owner.transaction().execute(async (trx) => {
        await sql`select pg_advisory_xact_lock(${GATE})`.execute(trx)
        // Без владельца: ссылка на своё участие заблокировала бы его строку и без проверки.
        saving = api(user, 'POST', '/v1/contacts', { firstName: 'Останній запис', ownerId: null })
        await waiting(1)
        disabling = api(owner, 'POST', `/members/${user.id}/disable`).then((res) => {
          disabled = true
          return res
        })
        await waiting(2)
        expect(disabled).toBe(false)
      })
      expect((await saving)?.status).toBe(201)
      expect((await disabling)?.status).toBe(200)
      expect((await api(user, 'GET', '/project')).status).toBe(403)
    } finally {
      await sql`drop trigger test_slow_commit on contact`.execute(h.owner)
      await sql`drop function public.test_slow_commit()`.execute(h.owner)
    }
  })

  it('два администратора отключают друг друга: одному отказ, взаимной блокировки нет', async () => {
    for (let round = 0; round < 5; round += 1) {
      const a = await newMember('admin')
      const b = await newMember('admin')
      const statuses = await Promise.all([
        api(a, 'POST', `/members/${b.id}/disable`).then((res) => res.status),
        api(b, 'POST', `/members/${a.id}/disable`).then((res) => res.status),
      ])
      expect(statuses.sort()).toEqual([200, 403])
    }
  })

  it('отключение тимлида и его перевод в другую команду сразу: 200 и 200 или 409', async () => {
    const target = await newTeam((await newMember('teamlead')).id)
    for (let round = 0; round < 5; round += 1) {
      const lead = await newMember('teamlead')
      await newTeam(lead.id)
      const [disabled, moved] = await Promise.all([
        api(owner, 'POST', `/members/${lead.id}/disable`),
        api(owner, 'PUT', `/members/${lead.id}/team`, { teamId: target }),
      ])
      expect(disabled.status).toBe(200)
      expect([200, 409]).toContain(moved.status)
    }
  })

  it('перевод тимлида и загрузка из Pipedrive ждут строку команды, не держа строку участия', async () => {
    const lead = await newMember('teamlead')
    const led = await newTeam(lead.id)
    const target = await newTeam((await newMember('teamlead')).id)

    const moved = await waitsForTeamFirst(led, lead.id, () =>
      api(owner, 'PUT', `/members/${lead.id}/team`, { teamId: target }),
    )
    expect(moved.status).toBe(409)

    const ensured = await waitsForTeamFirst(led, lead.id, () =>
      withSyncProject(h.appDb, project, (trx) =>
        ensureMember(trx, project, {
          pipedriveId: 28_001,
          userId: lead.id,
          email: lead.email,
          active: false,
          created: false,
        }),
      ),
    )
    expect(ensured).toEqual({ userId: lead.id, issue: null })
    expect((await api(lead, 'GET', '/project')).status).toBe(403)
  })

  it('удаление команды и отключение её участника сразу — без взаимной блокировки', async () => {
    for (let round = 0; round < 5; round += 1) {
      const admin = await newMember('admin')
      const lead = await newMember('teamlead')
      const team = await newTeam(lead.id)
      expect((await api(owner, 'PUT', `/members/${admin.id}/team`, { teamId: team })).status).toBe(
        200,
      )
      const [removed, disabled] = await Promise.all([
        api(owner, 'DELETE', `/teams/${team}`),
        api(admin, 'POST', `/members/${lead.id}/disable`),
      ])
      expect([removed.status, disabled.status]).toEqual([204, 200])
    }
  })

  it('встречные правки команд тимлида двух команд — без взаимной блокировки, обе команды добавлены', async () => {
    for (let round = 0; round < 5; round += 1) {
      const lead = await newMember('teamlead')
      const led = [await newTeam(lead.id), await newTeam(lead.id)]
      const joined = [
        await newTeam((await newMember('teamlead')).id),
        await newTeam((await newMember('teamlead')).id),
      ]
      const teams = (body: unknown) => api(owner, 'POST', `/members/${lead.id}/teams`, body)
      const [first, second, disabled, removed] = await Promise.all([
        teams({ add: [joined[0]] }),
        teams({ add: [joined[1]] }),
        api(owner, 'POST', `/members/${lead.id}/disable`),
        api(owner, 'DELETE', `/teams/${led[0]}`),
      ])
      expect([first.status, second.status, disabled.status, removed.status]).toEqual([
        200, 200, 200, 204,
      ])
      const last = (await (await teams({ add: [led[1]] })).json()) as MemberSummary
      expect([...last.teamIds].sort()).toEqual([led[1], ...joined].sort())
    }
  })

  it('чужого в проекте отключить нельзя: 404, и его учётная запись не блокируется', async () => {
    const stranger = await h.signIn()
    await h.owner.transaction().execute(async (trx) => {
      await sql`select 1 from "user" where id = ${stranger.id} for update`.execute(trx)
      expect((await api(owner, 'POST', `/members/${stranger.id}/disable`)).status).toBe(404)
    })
  })
})
