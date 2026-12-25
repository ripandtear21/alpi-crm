import type {
  BulkJobProgress,
  MemberListEntry,
  MemberRecords,
  MemberSummary,
  ProjectAccess,
  TeamSummary,
} from '@alpi/shared'
import { accessOf } from './fake-access.ts'
import type { MembersApi } from './members-api.ts'
import { RolesApiError } from './roles-api.ts'

// Подставной клиент участников и команд для тестов: данные в памяти, вызовы записываются.
// Роли — id ролей-шаблонов подставного клиента ролей (fake-roles-api.ts).

export const ADMIN_ROLE_ID = '00000000-0000-4000-8000-000000000001'
export const MANAGER_ROLE_ID = '00000000-0000-4000-8000-000000000004'
export const TEAMLEAD_ROLE_ID = '00000000-0000-4000-8000-000000000003'

export interface FakeMembersApi extends MembersApi {
  calls: { method: string; args: unknown[] }[]
  /** Следующее изменение отклоняется с этим кодом (409). */
  failNextWith: string | null
  members: MemberListEntry[]
  teams: TeamSummary[]
  /** Сколько записей числится за участниками (нет в карте — ничего). */
  records: Record<string, MemberRecords>
  /** То же о закрытых сделках и выполненных задачах. */
  closedRecords: Record<string, MemberRecords>
  /** Массовые операции передачи: id → ход, который вернёт bulkJob (сразу законченный). */
  jobs: Map<string, BulkJobProgress>
}

const NO_RECORDS = { deals: 0, tasks: 0, contacts: 0, organizations: 0 }
const NO_CLOSED = { deals: 0, tasks: 0 }

export function fakeMembersApi({
  access = accessOf('admin'),
}: {
  access?: ProjectAccess
} = {}): FakeMembersApi {
  let nextId = 1
  const api: FakeMembersApi = {
    access: async () => structuredClone(access),
    calls: [],
    failNextWith: null,
    members: [
      {
        userId: 'user-1',
        email: 'owner@example.test',
        name: 'Власник',
        roleId: ADMIN_ROLE_ID,
        teamId: null,
        teamIds: [],
        acceptsNewDeals: true,
        disabled: false,
        hasPassword: true,
        systemOwner: true,
      },
      {
        userId: 'user-2',
        email: 'olena@example.test',
        name: 'Олена',
        roleId: MANAGER_ROLE_ID,
        teamId: null,
        teamIds: [],
        acceptsNewDeals: true,
        disabled: false,
        hasPassword: true,
        systemOwner: false,
      },
    ],
    teams: [],
    records: {},
    closedRecords: {},
    jobs: new Map(),
    list: async () => structuredClone(api.members),
    async listWithRecords() {
      return structuredClone(
        api.members.map((m) => ({
          transferJobId: null,
          ...m,
          records: { ...NO_RECORDS, ...api.records[m.userId] },
          closedRecords: { ...NO_CLOSED, ...api.closedRecords[m.userId] },
        })),
      )
    },
    async addExisting(_projectId, input) {
      record('addExisting', input)
      const added: MemberListEntry = {
        userId: `user-${100 + nextId++}`,
        email: input.email,
        name: input.email,
        roleId: input.roleId,
        teamId: input.teamIds[0] ?? null,
        teamIds: input.teamIds,
        acceptsNewDeals: true,
        disabled: false,
        hasPassword: true,
        systemOwner: false,
      }
      api.members.push(added)
      return structuredClone(added)
    },
    async create(_projectId, input) {
      record('create', input)
      const member: MemberListEntry = {
        userId: `user-${100 + nextId++}`,
        email: input.email,
        name: input.name,
        roleId: input.roleId,
        teamId: input.teamIds[0] ?? null,
        teamIds: input.teamIds,
        acceptsNewDeals: true,
        disabled: false,
        hasPassword: true,
        systemOwner: false,
      }
      api.members.push(member)
      return { member: structuredClone(member), temporaryPassword: 'Tmp-Pass-1234567' }
    },
    setRole: (_p, userId, roleId) => change('setRole', userId, { roleId }),
    async changeTeams(_p, userId, { add, remove }) {
      record('changeTeams', userId, { add, remove })
      const member = api.members.find((m) => m.userId === userId)
      if (!member) throw new RolesApiError(404, 'MEMBER_NOT_FOUND')
      setTeams(member, [...member.teamIds.filter((id) => !remove.includes(id)), ...add])
      syncTeams()
      return structuredClone(member)
    },
    setAcceptsNewDeals: (_p, userId, value) =>
      change('setAcceptsNewDeals', userId, { acceptsNewDeals: value }),
    async disable(_p, userId) {
      const disabled = await change('disable', userId, { disabled: true })
      // Команда остаётся без тимлида.
      for (const team of api.teams) if (team.leadUserId === userId) team.leadUserId = null
      return disabled
    },
    enable: (_p, userId) => change('enable', userId, { disabled: false }),
    async issueTemporaryPassword(_projectId, userId) {
      record('issueTemporaryPassword', userId)
      const member = api.members.find((m) => m.userId === userId)
      if (!member || member.disabled) throw new RolesApiError(404, 'MEMBER_NOT_FOUND')
      if (member.hasPassword) throw new RolesApiError(409, 'MEMBER_HAS_PASSWORD')
      member.hasPassword = true
      return { member: structuredClone(member), temporaryPassword: 'Tmp-Pass-7654321' }
    },
    async resetSignIn(_projectId, userId, code) {
      record('resetSignIn', userId, code)
      const member = api.members.find((m) => m.userId === userId)
      if (!member) throw new RolesApiError(404, 'MEMBER_NOT_FOUND')
      member.hasPassword = true
      return { member: structuredClone(member), temporaryPassword: 'Tmp-Pass-Reset-31' }
    },
    async updateProfile(_projectId, userId, input) {
      record('updateProfile', userId, input)
      const member = api.members.find((m) => m.userId === userId)
      if (!member) throw new RolesApiError(404, 'MEMBER_NOT_FOUND')
      if (input.name !== undefined) member.name = input.name
      if (input.email !== undefined) member.email = input.email.toLowerCase()
      return structuredClone(member)
    },
    async renameSelf(_projectId, name) {
      record('renameSelf', name)
      const member = api.members.find((m) => m.userId === access.userId)
      if (!member) throw new RolesApiError(404, 'MEMBER_NOT_FOUND')
      member.name = name
      return structuredClone(member)
    },
    async transfer(_projectId, userId, input) {
      record('transfer', userId, input)
      const held = { ...NO_RECORDS, ...api.records[userId] }
      let total = 0
      for (const kind of input.kinds) {
        total += held[kind]
        held[kind] = 0
      }
      api.records[userId] = held
      const closed = { ...NO_CLOSED, ...api.closedRecords[userId] }
      for (const kind of input.closedKinds ?? []) {
        total += closed[kind]
        closed[kind] = 0
      }
      api.closedRecords[userId] = closed
      const id = `job-${nextId++}`
      const started: BulkJobProgress = {
        id,
        status: 'queued',
        total: null,
        processed: 0,
        failed: 0,
        failure: null,
      }
      api.jobs.set(id, { ...started, status: 'done', total, processed: total })
      return structuredClone(started)
    },
    async bulkJob(_projectId, jobId) {
      const job = api.jobs.get(jobId)
      if (!job) throw new RolesApiError(404, 'BULK_JOB_NOT_FOUND')
      return structuredClone(job)
    },
    async listTeams() {
      return structuredClone(api.teams)
    },
    async createTeam(_projectId, input) {
      record('createTeam', input)
      const team: TeamSummary = { id: `team-${nextId++}`, ...input, memberUserIds: [] }
      api.teams.push(team)
      joinAsLead(team)
      syncTeams()
      return structuredClone(team)
    },
    async updateTeam(_projectId, teamId, input) {
      record('updateTeam', teamId, input)
      const team = api.teams.find((t) => t.id === teamId)
      if (!team) throw new RolesApiError(404, 'TEAM_NOT_FOUND')
      Object.assign(team, input)
      joinAsLead(team)
      syncTeams()
      return structuredClone(team)
    },
    async removeTeam(_projectId, teamId) {
      record('removeTeam', teamId)
      api.teams = api.teams.filter((t) => t.id !== teamId)
      for (const m of api.members) {
        setTeams(
          m,
          m.teamIds.filter((id) => id !== teamId),
        )
      }
    },
  }

  function record(method: string, ...args: unknown[]) {
    api.calls.push({ method, args })
    const code = api.failNextWith
    if (code) {
      api.failNextWith = null
      throw new RolesApiError(409, code)
    }
  }

  async function change(method: string, userId: string, patch: Partial<MemberSummary>) {
    record(method, userId, patch)
    const member = api.members.find((m) => m.userId === userId)
    if (!member) throw new RolesApiError(404, 'MEMBER_NOT_FOUND')
    Object.assign(member, patch)
    return structuredClone(member)
  }

  function setTeams(member: MemberSummary, teamIds: string[]) {
    member.teamIds = [...new Set(teamIds)]
    member.teamId = member.teamIds[0] ?? null
  }

  /** Тимлид входит в свою команду, остальные его команды при нём. */
  function joinAsLead(team: TeamSummary) {
    const lead = api.members.find((m) => m.userId === team.leadUserId)
    if (lead) setTeams(lead, [...lead.teamIds, team.id])
  }

  function syncTeams() {
    for (const team of api.teams) {
      team.memberUserIds = api.members
        .filter((m) => m.teamIds.includes(team.id))
        .map((m) => m.userId)
    }
  }

  return api
}
