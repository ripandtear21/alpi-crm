import { withProject } from '@alpi/db'
import type { MemberSummary, RoleSummary, TeamSummary } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { memberTeams } from '../members/member-teams.ts'
import { PROJECT_TEAMS, resolveViewer, scopePredicate, type Viewer } from '../roles/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'

// Команды проекта: тимлид один и состоит в своей команде, участник — в одной, нескольких или ни в
// одной, охват «команда» по всем его командам — на настоящем PostgreSQL, API ходит ролью приложения.

describe('команды проекта', () => {
  let h: ApiHarness
  let systemOwner: SignedInUser
  let projectId: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_teams')
    systemOwner = await h.signIn('owner')
    projectId = (await h.createProject(systemOwner, 'Команди')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  const asAdmin = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
    systemOwner.api(method, path, { project: projectId, ...(body === undefined ? {} : { body }) })

  async function body(res: Response) {
    return { status: res.status, body: res.status === 204 ? null : await res.json() }
  }

  async function newMember(templateKey = 'manager'): Promise<string> {
    const user = await h.signIn()
    await h.addMember(projectId, user.id, templateKey)
    return user.id
  }

  async function createTeam(name: string, leadUserId: string): Promise<TeamSummary> {
    const res = await asAdmin('POST', '/teams', { name, leadUserId })
    expect(res.status).toBe(201)
    return (await res.json()) as TeamSummary
  }

  const teamsOf = (userId: string) =>
    withProject(h.appDb, projectId, async (trx) =>
      (await memberTeams(trx, userId)).map((team) => team.id),
    )

  async function teams(): Promise<TeamSummary[]> {
    return (await (await asAdmin('GET', '/teams')).json()) as TeamSummary[]
  }

  /** Запрос ролью приложения в контексте проекта, как его делает API. */
  const inProject = <T>(fn: (trx: Kysely<never>) => Promise<T>) =>
    withProject(h.appDb, projectId, (trx) => fn(trx as unknown as Kysely<never>))

  describe('участник в нескольких командах (тикет crm-build/30)', () => {
    const change = (userId: string, payload: unknown) =>
      asAdmin('POST', `/members/${userId}/teams`, payload)
    const legacy = (userId: string, teamId: string | null) =>
      asAdmin('PUT', `/members/${userId}/team`, { teamId })

    it('добавили во вторую — остался и в первой; teamId — первая по порядку; повтор ничего не меняет', async () => {
      const a = await createTeam('Альфа', await newMember('teamlead'))
      const b = await createTeam('Бета', await newMember('teamlead'))
      const manager = await newMember()

      expect((await change(manager, { add: [a.id] })).status).toBe(200)
      for (let round = 0; round < 2; round += 1) {
        const added = await change(manager, { add: [b.id.toUpperCase(), b.id] })
        expect(added.status).toBe(200)
        expect(await added.json()).toMatchObject({ teamId: a.id, teamIds: [a.id, b.id] })
      }
      const byId = new Map((await teams()).map((t) => [t.id, t.memberUserIds]))
      expect(byId.get(a.id)).toContain(manager)
      expect(byId.get(b.id)).toContain(manager)

      // Справочник внешних сервисов и список участников — те же команды в том же порядке.
      for (const path of ['/v1/users', '/members']) {
        const people = (await (await asAdmin('GET', path)).json()) as (MemberSummary & {
          id?: string
        })[]
        expect(people.find((m) => (m.id ?? m.userId) === manager)).toMatchObject({
          teamId: a.id,
          teamIds: [a.id, b.id],
        })
      }

      // Вышел из первой — остальные на месте, первой становится вторая.
      expect(await (await change(manager, { remove: [a.id] })).json()).toMatchObject({
        teamId: b.id,
        teamIds: [b.id],
      })
      expect(await (await change(manager, { remove: [a.id] })).json()).toMatchObject({
        teamIds: [b.id],
      })
    })

    it('добавить и вывести одним запросом: либо всё, либо ничего', async () => {
      const lead = await newMember('teamlead')
      const a = await createTeam('Обмін-1', lead)
      const b = await createTeam('Обмін-2', await newMember('teamlead'))
      const manager = await newMember()
      await change(manager, { add: [a.id] })
      expect(await (await change(manager, { add: [b.id], remove: [a.id] })).json()).toMatchObject({
        teamIds: [b.id],
      })
      // Тимлида из его команды не вывести — и во вторую он тогда не добавлен.
      expect(await body(await change(lead, { add: [b.id], remove: [a.id] }))).toEqual({
        status: 409,
        body: { code: 'MEMBER_IS_TEAM_LEAD' },
      })
      expect(await teamsOf(lead)).toEqual([a.id])
    })

    it('прежний запрос { teamId }: одна команда — меняется, как раньше; несколько — отказ, состав прежний', async () => {
      const [a, b, c] = [
        await createTeam('Стара-1', await newMember('teamlead')),
        await createTeam('Стара-2', await newMember('teamlead')),
        await createTeam('Стара-3', await newMember('teamlead')),
      ]
      const manager = await newMember()
      expect(await (await legacy(manager, a.id)).json()).toMatchObject({ teamIds: [a.id] })
      expect(await (await legacy(manager, b.id)).json()).toMatchObject({ teamIds: [b.id] })
      expect(await (await legacy(manager, null)).json()).toMatchObject({
        teamId: null,
        teamIds: [],
      })

      await change(manager, { add: [a.id] })
      await change(manager, { add: [b.id] })
      // Новая, вторая из своих и «ни одной»: остальные команды пропали бы молча.
      for (const teamId of [c.id, b.id, null]) {
        expect(await body(await legacy(manager, teamId))).toEqual({
          status: 409,
          body: { code: 'MEMBER_IN_SEVERAL_TEAMS', details: { teamIds: [a.id, b.id] } },
        })
      }
      // Та, что прежняя программа и видит, — менять нечего.
      expect(await (await legacy(manager, a.id)).json()).toMatchObject({ teamIds: [a.id, b.id] })
      expect(await teamsOf(manager)).toEqual([a.id, b.id])
    })

    it('неверный запрос — 400, команды нет или она чужая — 404, состав не меняется', async () => {
      const a = await createTeam('Перевірка', await newMember('teamlead'))
      const other = (await h.createProject(systemOwner, 'Чужі команди')).id
      const foreign = await h.addTeam(other, 'Чужа', systemOwner.id)
      const manager = await newMember()
      await change(manager, { add: [a.id] })
      const bad: [unknown, string][] = [
        [{}, ''],
        [{ add: [] }, ''],
        [{ add: a.id }, 'add'],
        [{ add: ['не-id'] }, 'add'],
        [{ remove: [null] }, 'remove'],
        [{ add: [a.id], remove: [a.id] }, 'remove'],
      ]
      for (const [payload, path] of bad) {
        expect(await body(await change(manager, payload))).toEqual({
          status: 400,
          body: { code: 'INVALID_MEMBER', details: { path } },
        })
      }
      for (const teamId of [foreign, crypto.randomUUID()]) {
        for (const payload of [{ add: [teamId] }, { remove: [teamId, a.id] }]) {
          expect(await body(await change(manager, payload))).toEqual({
            status: 404,
            body: { code: 'TEAM_NOT_FOUND' },
          })
        }
        expect((await legacy(manager, teamId)).status).toBe(404)
      }
      expect(await teamsOf(manager)).toEqual([a.id])
    })

    it('новый участник: сразу несколько команд; прежнее поле teamId — одна; оба — отказ', async () => {
      const a = await createTeam('Новачки-1', await newMember('teamlead'))
      const b = await createTeam('Новачки-2', await newMember('teamlead'))
      const roles = (await (await asAdmin('GET', '/roles')).json()) as RoleSummary[]
      const roleId = roles.find((role) => role.templateKey === 'manager')?.id
      const add = async (teamFields: object) =>
        asAdmin('POST', '/members', { email: (await h.signIn()).email, roleId, ...teamFields })
      const both = [a.id, b.id].sort()
      const several = await add({ teamIds: both })
      expect(several.status).toBe(201)
      expect(await several.json()).toMatchObject({ teamIds: both, teamId: both[0] })
      expect(await (await add({ teamId: a.id })).json()).toMatchObject({ teamIds: [a.id] })
      expect(await (await add({ teamId: null })).json()).toMatchObject({ teamIds: [] })
      expect(await body(await add({ teamId: a.id, teamIds: [b.id] }))).toEqual({
        status: 400,
        body: { code: 'INVALID_MEMBER', details: { path: 'teamIds' } },
      })
    })
  })

  describe('у команды один тимлид, и он в своей команде', () => {
    it('команда без тимлида через API не создаётся', async () => {
      expect(await body(await asAdmin('POST', '/teams', { name: 'Без тімліда' }))).toEqual({
        status: 400,
        body: { code: 'INVALID_TEAM', details: { path: 'leadUserId' } },
      })
    })

    it('тимлид при создании входит в команду; смена тимлида — прежний остаётся участником', async () => {
      const first = await newMember('teamlead')
      const second = await newMember()
      const team = await createTeam('Епсилон', first)
      expect(team).toMatchObject({ leadUserId: first, memberUserIds: [first] })
      expect(await teamsOf(first)).toEqual([team.id])

      const res = await asAdmin('PUT', `/teams/${team.id}`, { leadUserId: second })
      expect(res.status).toBe(200)
      const changed = (await res.json()) as TeamSummary
      expect(changed.leadUserId).toBe(second)
      expect([...changed.memberUserIds].sort()).toEqual([first, second].sort())
    })

    it('тимлид ведёт две команды и состоит в каждой; отключили — обе без тимлида; удалили одну — другая цела', async () => {
      const lead = await newMember('teamlead')
      const first = await createTeam('Дзета', lead)
      const second = await createTeam('Ета', await newMember('teamlead'))
      const third = await createTeam('Сигма', lead)
      expect((await asAdmin('PUT', `/teams/${second.id}`, { leadUserId: lead })).status).toBe(200)
      const led = async () => (await teams()).filter((t) => t.leadUserId === lead).map((t) => t.id)
      expect((await led()).sort()).toEqual([first.id, second.id, third.id].sort())
      expect(await teamsOf(lead)).toEqual([first.id, third.id, second.id])
      // Из любой своей — не выходит.
      for (const { id } of [first, second, third]) {
        expect((await asAdmin('POST', `/members/${lead}/teams`, { remove: [id] })).status).toBe(409)
      }

      expect((await asAdmin('DELETE', `/teams/${third.id}`)).status).toBe(204)
      expect(await teamsOf(lead)).toEqual([first.id, second.id])
      expect((await led()).sort()).toEqual([first.id, second.id].sort())

      expect((await asAdmin('POST', `/members/${lead}/disable`)).status).toBe(200)
      expect(await led()).toEqual([])
      expect(await teamsOf(lead)).toEqual([first.id, second.id])
      const entry = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('action', '=', 'member.disabled')
        .where('entity_id', '=', lead)
        .executeTakeFirstOrThrow()
      const names = (entry.details as { ledTeams: { name: string }[] }).ledTeams.map((t) => t.name)
      expect(names.sort()).toEqual(['Дзета', 'Ета'])
    })

    it('тимлида не вывести из его команды — 409; отключили — команда без тимлида, состав прежний', async () => {
      const lead = await newMember('teamlead')
      const team = await createTeam('Тета', lead)
      expect(await body(await asAdmin('PUT', `/members/${lead}/team`, { teamId: null }))).toEqual({
        status: 409,
        body: { code: 'MEMBER_IS_TEAM_LEAD' },
      })
      const mate = await newMember()
      await asAdmin('PUT', `/members/${mate}/team`, { teamId: team.id })
      expect((await asAdmin('POST', `/members/${lead}/disable`)).status).toBe(200)
      expect(await teamsOf(lead)).toEqual([team.id])
      expect(await teamsOf(mate)).toEqual([team.id])
      const teams = (await (await asAdmin('GET', '/teams')).json()) as TeamSummary[]
      expect(teams.find((t) => t.id === team.id)?.leadUserId).toBeNull()

      // Включение обратно тимлидом не делает; нового назначает администратор.
      expect((await asAdmin('POST', `/members/${lead}/enable`)).status).toBe(200)
      const assigned = await asAdmin('PUT', `/teams/${team.id}`, { leadUserId: mate })
      expect(assigned.status).toBe(200)
      expect(((await assigned.json()) as TeamSummary).leadUserId).toBe(mate)
    })

    it('база: тимлид вне своей команды и отключённый тимлид не записываются', async () => {
      const lead = await newMember('teamlead')
      const outsider = await newMember()
      const team = await createTeam('Йота', lead)
      // Тимлид — не участник команды: отложенный ключ отклоняет при фиксации.
      await expect(
        inProject((trx) =>
          sql`update team set lead_user_id = ${outsider} where id = ${team.id}`.execute(trx),
        ),
      ).rejects.toMatchObject({ code: '23503', constraint: 'team_lead_in_team' })
      await expect(
        inProject((trx) => sql`delete from team_member where user_id = ${lead}`.execute(trx)),
      ).rejects.toMatchObject({ code: '23503', constraint: 'team_lead_in_team' })
      await asAdmin('POST', `/members/${outsider}/disable`)
      expect(
        await body(await asAdmin('PUT', `/teams/${team.id}`, { leadUserId: outsider })),
      ).toEqual({ status: 409, body: { code: 'TEAM_LEAD_DISABLED' } })
      await expect(
        inProject(async (trx) => {
          await sql`insert into team_member (project_id, team_id, user_id)
            values (${projectId}, ${team.id}, ${outsider})`.execute(trx)
          await sql`update team set lead_user_id = ${outsider} where id = ${team.id}`.execute(trx)
        }),
      ).rejects.toMatchObject({ code: 'TM001' })
    })
  })

  describe('название и удаление', () => {
    it('переименование; занятое название — 409', async () => {
      const a = await createTeam('Каппа', await newMember('teamlead'))
      await createTeam('Лямбда', await newMember('teamlead'))
      expect((await asAdmin('PUT', `/teams/${a.id}`, { name: 'Каппа-2' })).status).toBe(200)
      expect(await body(await asAdmin('PUT', `/teams/${a.id}`, { name: 'Лямбда' }))).toEqual({
        status: 409,
        body: { code: 'TEAM_NAME_TAKEN' },
      })
    })

    it('удаление выводит участников только из этой команды', async () => {
      const lead = await newMember('teamlead')
      const manager = await newMember()
      const team = await createTeam('Мю', lead)
      const kept = await createTeam('Мю-2', await newMember('teamlead'))
      await asAdmin('POST', `/members/${manager}/teams`, { add: [team.id, kept.id] })
      expect((await asAdmin('DELETE', `/teams/${team.id}`)).status).toBe(204)
      expect(await teamsOf(lead)).toEqual([])
      expect(await teamsOf(manager)).toEqual([kept.id])
    })
  })

  describe('журнал действий', () => {
    it('создание, переименование, тимлид, состав и удаление команды пишутся', async () => {
      const first = await newMember('teamlead')
      const second = await newMember()
      const manager = await newMember()
      const team = await createTeam('Журнал', first)
      expect((await asAdmin('PUT', `/teams/${team.id}`, { name: 'Журнал-2' })).status).toBe(200)
      expect((await asAdmin('PUT', `/teams/${team.id}`, { leadUserId: second })).status).toBe(200)
      for (const payload of [{ add: [team.id] }, { remove: [team.id] }]) {
        const res = await asAdmin('POST', `/members/${manager}/teams`, payload)
        expect(res.status).toBe(200)
      }
      expect((await asAdmin('DELETE', `/teams/${team.id}`)).status).toBe(204)

      const rows = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'entity_id', 'details', 'occurred_at'])
        .where('project_id', '=', projectId)
        .where('entity_id', 'in', [team.id, first, second, manager])
        .orderBy('occurred_at')
        .orderBy('id')
        .execute()
      // Записи одного запроса делят время транзакции (now()), а id — uuid: порядок внутри
      // запроса не задан. Сравниваем по запросам, внутри запроса — отсортированными.
      const requests = new Map<string, string[]>()
      for (const r of rows) {
        const key = new Date(r.occurred_at).toISOString()
        requests.set(key, [...(requests.get(key) ?? []), `${r.action} ${r.entity_id}`])
      }
      expect([...requests.values()].map((group) => group.sort())).toEqual([
        [`member.team_added ${first}`, `team.created ${team.id}`],
        [`team.updated ${team.id}`],
        [`member.team_added ${second}`, `team.lead_assigned ${team.id}`],
        [`member.team_added ${manager}`],
        [`member.team_removed ${manager}`],
        [`team.deleted ${team.id}`],
      ])
      const details = (action: string, entityId: string) =>
        rows.find((r) => r.action === action && r.entity_id === entityId)?.details
      expect(details('team.created', team.id)).toMatchObject({
        after: { name: 'Журнал', leadUserId: first },
      })
      expect(details('member.team_added', first)).toEqual({
        after: { teamId: team.id, teamName: 'Журнал' },
      })
      expect(details('team.updated', team.id)).toEqual({
        before: { name: 'Журнал' },
        after: { name: 'Журнал-2' },
      })
      expect(details('team.lead_assigned', team.id)).toMatchObject({
        team: 'Журнал-2',
        before: { leadUserId: first },
        after: { leadUserId: second },
      })
      expect(details('member.team_added', manager)).toEqual({
        after: { teamId: team.id, teamName: 'Журнал-2' },
      })
      expect(details('member.team_removed', manager)).toEqual({
        before: { teamId: team.id, teamName: 'Журнал-2' },
      })
      expect(details('team.deleted', team.id)).toMatchObject({
        before: { name: 'Журнал-2', leadUserId: second },
      })
    })
  })

  describe('охват «команда» по командам проекта', () => {
    // Тестовая таблица с ответственным — как будущие сделки.
    interface ProbeDb {
      team_scope_probe: { id: string; owner_user_id: string | null }
    }
    let lead: string
    let mate: string
    let me: string
    let stranger: string
    let loner: string
    let foreignMate: string
    let both: string
    let gone: string
    let ours: TeamSummary
    let theirs: TeamSummary

    beforeAll(async () => {
      lead = await newMember('teamlead')
      mate = await newMember()
      me = await newMember()
      stranger = await newMember()
      loner = await newMember()
      both = await newMember()
      gone = await newMember()
      ours = await createTeam('Ню', lead)
      theirs = await createTeam('Ксі', stranger)
      for (const user of [mate, me]) {
        await asAdmin('PUT', `/members/${user}/team`, { teamId: ours.id })
      }
      await asAdmin('PUT', `/members/${gone}/team`, { teamId: theirs.id })
      await asAdmin('POST', `/members/${gone}/disable`)
      // Тот же пользователь-коллега в команде другого проекта не входит в нашу.
      const other = (await h.createProject(systemOwner, 'Інший')).id
      const foreign = await h.signIn()
      foreignMate = foreign.id
      await h.addMember(other, foreignMate, 'teamlead')
      await systemOwner.api('POST', '/teams', {
        project: other,
        body: { name: 'Ню', leadUserId: foreignMate },
      })

      const db = h.owner as unknown as Kysely<ProbeDb>
      await sql`create table team_scope_probe (id text primary key, owner_user_id text)`.execute(db)
      await db
        .insertInto('team_scope_probe')
        .values([
          { id: 'lead', owner_user_id: lead },
          { id: 'mate', owner_user_id: mate },
          { id: 'me', owner_user_id: me },
          { id: 'stranger', owner_user_id: stranger },
          { id: 'loner', owner_user_id: loner },
          { id: 'foreign', owner_user_id: foreignMate },
          { id: 'both', owner_user_id: both },
          { id: 'gone', owner_user_id: gone },
          { id: 'queue', owner_user_id: null },
        ])
        .execute()
    })

    async function viewerOf(userId: string): Promise<Viewer> {
      return withProject(h.appDb, projectId, (trx) =>
        resolveViewer(trx, userId, PROJECT_TEAMS, 'all'),
      )
    }

    async function visible(viewer: Viewer): Promise<string[]> {
      const db = h.owner as unknown as Kysely<ProbeDb>
      const rows = await db
        .selectFrom('team_scope_probe')
        .select('id')
        .where((eb) => scopePredicate(eb, 'team', viewer, 'team_scope_probe.owner_user_id'))
        .orderBy('id')
        .execute()
      return rows.map((r) => r.id)
    }

    it('тимлид видит записи всех участников своей команды', async () => {
      expect(await visible(await viewerOf(lead))).toEqual(['lead', 'mate', 'me'])
    })

    it('менеджер с охватом «команда» видит записи коллег и тимлида своей команды', async () => {
      expect(await visible(await viewerOf(me))).toEqual(['lead', 'mate', 'me'])
    })

    it('другая команда (с отключённым коллегой) и пользователь вне команд — отдельно', async () => {
      expect(await visible(await viewerOf(stranger))).toEqual(['gone', 'stranger'])
      expect(await visible(await viewerOf(loner))).toEqual(['loner'])
    })

    it('две команды: видны люди обеих, а сами они друг друга не видят; вышел — видимость пропала сразу', async () => {
      const teamsOfBoth = (payload: object) => asAdmin('POST', `/members/${both}/teams`, payload)
      expect(await visible(await viewerOf(both))).toEqual(['both'])
      await teamsOfBoth({ add: [ours.id, theirs.id] })
      expect(await visible(await viewerOf(both))).toEqual([
        'both',
        'gone',
        'lead',
        'mate',
        'me',
        'stranger',
      ])
      // Охват не идёт дальше своих команд: общий коллега команды не соединяет.
      expect(await visible(await viewerOf(lead))).toEqual(['both', 'lead', 'mate', 'me'])
      expect(await visible(await viewerOf(me))).toEqual(['both', 'lead', 'mate', 'me'])
      expect(await visible(await viewerOf(stranger))).toEqual(['both', 'gone', 'stranger'])

      await teamsOfBoth({ remove: [ours.id] })
      expect(await visible(await viewerOf(both))).toEqual(['both', 'gone', 'stranger'])
      expect(await visible(await viewerOf(lead))).toEqual(['lead', 'mate', 'me'])
      await teamsOfBoth({ remove: [theirs.id] })
      expect(await visible(await viewerOf(both))).toEqual(['both'])
      expect(await visible(await viewerOf(stranger))).toEqual(['gone', 'stranger'])
    })

    it('команда считается в проекте запроса: вне контекста проекта команды не видно', async () => {
      // Без проекта row-level security не показывает ни одного участника.
      expect(await PROJECT_TEAMS.teamUserIds(h.appDb, lead)).toEqual([])
    })
  })
})
