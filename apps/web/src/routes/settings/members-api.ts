import type {
  BulkJobProgress,
  CreatedMemberResponse,
  MemberListEntry,
  MemberProfileRequest,
  MemberSummary,
  MemberTransferRequest,
  ProjectAccess,
  TeamSummary,
} from '@alpi/shared'
import { projectHeaders } from '../../components/project-switcher/projects-api.ts'
import { projectAccess, RolesApiError } from './roles-api.ts'

// Запросы участников и команд проекта к API (apps/api/src/members, apps/api/src/teams). Все — в
// контексте проекта. Отказ — RolesApiError с кодом ответа, как у API ролей: экраны разбирают
// коды одинаково.

export interface NewMemberInput {
  email: string
  roleId: string
  teamIds: string[]
}

/** В какие команды добавить человека и из каких вывести; остальные его команды не трогаются. */
export interface TeamsChange {
  add: string[]
  remove: string[]
}

export interface MembersApi {
  /** Свои права в проекте: по ним экран показывает кнопки (section-rights.tsx). */
  access(projectId: string): Promise<ProjectAccess>
  list(projectId: string): Promise<MemberListEntry[]>
  /** Участники с числом записей, которые за ними числятся: счёт проходит все записи проекта. */
  listWithRecords(projectId: string): Promise<MemberListEntry[]>
  /** Добавить существующую учётную запись по email. */
  addExisting(projectId: string, input: NewMemberInput): Promise<MemberSummary>
  /** Завести учётную запись с временным паролем: он в ответе, один раз. */
  create(
    projectId: string,
    input: NewMemberInput & { name: string },
  ): Promise<CreatedMemberResponse>
  setRole(projectId: string, userId: string, roleId: string): Promise<MemberSummary>
  changeTeams(projectId: string, userId: string, change: TeamsChange): Promise<MemberSummary>
  setAcceptsNewDeals(projectId: string, userId: string, value: boolean): Promise<MemberSummary>
  disable(projectId: string, userId: string): Promise<MemberSummary>
  enable(projectId: string, userId: string): Promise<MemberSummary>
  /**
   * Временный пароль участнику без пароля — перенесённому из Pipedrive (тикет
   * crm-pipedrive-sync/06): он в ответе, один раз.
   */
  issueTemporaryPassword(projectId: string, userId: string): Promise<CreatedMemberResponse>
  /**
   * Сбросить вход (тикет crm-build/31): прежние пароль, второй фактор и сессии не действуют, новый
   * временный пароль — в ответе, один раз. `code` — код второго фактора того, кто сбрасывает.
   */
  resetSignIn(projectId: string, userId: string, code: string): Promise<CreatedMemberResponse>
  /** Имя и email участника; для нового email нужен `code`, как у сброса. */
  updateProfile(
    projectId: string,
    userId: string,
    change: MemberProfileRequest,
  ): Promise<MemberSummary>
  /** Своё имя (тикет crm-build/37): администратор проекта или владелец системы. */
  renameSelf(projectId: string, name: string): Promise<MemberSummary>
  /** Передать записи участника массовой операцией; toUserIds пуст — без ответственного. */
  transfer(
    projectId: string,
    userId: string,
    input: MemberTransferRequest,
  ): Promise<BulkJobProgress>
  /** Ход массовой операции. */
  bulkJob(projectId: string, jobId: string): Promise<BulkJobProgress>
  listTeams(projectId: string): Promise<TeamSummary[]>
  createTeam(projectId: string, input: { name: string; leadUserId: string }): Promise<TeamSummary>
  updateTeam(
    projectId: string,
    teamId: string,
    input: { name?: string; leadUserId?: string },
  ): Promise<TeamSummary>
  removeTeam(projectId: string, teamId: string): Promise<void>
}

export function createMembersApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): MembersApi {
  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
      throw new RolesApiError(res.status, typeof payload?.code === 'string' ? payload.code : '')
    }
    return (res.status === 204 ? undefined : await res.json()) as T
  }

  const member = (userId: string) => `/members/${encodeURIComponent(userId)}`

  return {
    access: projectAccess(fetchImpl),
    list: (projectId) => send(projectId, 'GET', '/members'),
    listWithRecords: (projectId) => send(projectId, 'GET', '/members?include=records'),
    addExisting: (projectId, input) => send(projectId, 'POST', '/members', input),
    create: (projectId, input) => send(projectId, 'POST', '/members/new', input),
    setRole: (projectId, userId, roleId) =>
      send(projectId, 'PUT', `${member(userId)}/role`, { roleId }),
    changeTeams: (projectId, userId, change) =>
      send(projectId, 'POST', `${member(userId)}/teams`, change),
    setAcceptsNewDeals: (projectId, userId, value) =>
      send(projectId, 'PUT', `${member(userId)}/accepts-new-deals`, { acceptsNewDeals: value }),
    disable: (projectId, userId) => send(projectId, 'POST', `${member(userId)}/disable`),
    enable: (projectId, userId) => send(projectId, 'POST', `${member(userId)}/enable`),
    issueTemporaryPassword: (projectId, userId) =>
      send(projectId, 'POST', `${member(userId)}/temporary-password`),
    resetSignIn: (projectId, userId, code) =>
      send(projectId, 'POST', `${member(userId)}/reset-sign-in`, { code }),
    updateProfile: (projectId, userId, change) => send(projectId, 'PATCH', member(userId), change),
    renameSelf: (projectId, name) => send(projectId, 'PATCH', '/members/me', { name }),
    transfer: (projectId, userId, input) =>
      send(projectId, 'POST', `/v1${member(userId)}/transfer`, input),
    bulkJob: (projectId, jobId) =>
      send(projectId, 'GET', `/v1/bulk-jobs/${encodeURIComponent(jobId)}`),
    listTeams: (projectId) => send(projectId, 'GET', '/teams'),
    createTeam: (projectId, input) => send(projectId, 'POST', '/teams', input),
    updateTeam: (projectId, teamId, input) => send(projectId, 'PUT', `/teams/${teamId}`, input),
    removeTeam: (projectId, teamId) => send(projectId, 'DELETE', `/teams/${teamId}`),
  }
}
