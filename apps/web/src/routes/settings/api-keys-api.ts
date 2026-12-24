import type {
  ApiKeyCreateInput,
  ApiKeySummary,
  ApiKeyWithSecret,
  MemberSummary,
  ProjectAccess,
  RoleSummary,
  UndoPreview,
} from '@alpi/shared'
import { projectHeaders } from '../../components/project-switcher/projects-api.ts'
import { HistoryApiError } from './history/history-api.tsx'
import { projectAccess, RolesApiError } from './roles-api.ts'

// Запросы ключей API проекта (apps/api/src/api-keys/routes.ts): `/api/v1/api-keys`, в
// контексте проекта, по сессии. Роли для выбора — `/api/roles`. Отказ — RolesApiError с кодом
// ответа, как у остальных экранов настроек. Секрет приходит только в ответе на создание и
// перевыпуск и нигде не сохраняется.
//
// Откат изменений ключа за период (тикет crm-history/09) — маршруты тикета 05
// `/v1/api-keys/:id/undo/preview` и `/undo` с `{ from, to }`; отказ — HistoryApiError, как у
// остальных запросов отката (окно отката тикета 07 показывает его текст). Прогресс и отчёт — общий
// `GET /history/undos/:id` (history/history-api.tsx). Слияние из раздела слияний отчёта
// откатывается общим `POST /v1/merges/:id/undo`.

/** Период отката ключа: время ISO 8601 с часовым поясом. */
export interface KeyUndoPeriod {
  from: string
  to: string
}

export interface ApiKeysApi {
  /** Свои права в проекте: по ним экран показывает кнопки (section-rights.tsx). */
  access(projectId: string): Promise<ProjectAccess>
  list(projectId: string): Promise<ApiKeySummary[]>
  /** Действующие ключи, которые создал пользователь (тикет crm-build/29). */
  activeOf(projectId: string, userId: string): Promise<ApiKeySummary[]>
  roles(projectId: string): Promise<RoleSummary[]>
  create(projectId: string, input: ApiKeyCreateInput): Promise<ApiKeyWithSecret>
  reissue(projectId: string, keyId: string): Promise<ApiKeyWithSecret>
  revoke(projectId: string, keyId: string): Promise<ApiKeySummary>
  /** Администратор ли пользователь в проекте: откат ключа — только ему (пункт 4). */
  isAdmin(projectId: string): Promise<boolean>
  undoPreview(projectId: string, keyId: string, period: KeyUndoPeriod): Promise<UndoPreview>
  undoStart(projectId: string, keyId: string, period: KeyUndoPeriod): Promise<{ undoId: string }>
  /** Откат слияния из раздела слияний отчёта. */
  undoMerge(projectId: string, mergeId: string): Promise<void>
}

const historyError = (status: number, code: string) => new HistoryApiError(status, code)

export function createApiKeysApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): ApiKeysApi {
  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    refuse: (status: number, code: string) => Error = (status, code) =>
      new RolesApiError(status, code),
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
      throw refuse(res.status, typeof payload?.code === 'string' ? payload.code : '')
    }
    return (await res.json()) as T
  }

  return {
    access: projectAccess(fetchImpl),
    list: (projectId) => send(projectId, 'GET', '/v1/api-keys'),
    activeOf: (projectId, userId) =>
      send(projectId, 'GET', `/v1/api-keys?activeOf=${encodeURIComponent(userId)}`),
    roles: (projectId) => send(projectId, 'GET', '/roles'),
    create: (projectId, input) => send(projectId, 'POST', '/v1/api-keys', input),
    reissue: (projectId, keyId) => send(projectId, 'POST', `/v1/api-keys/${keyId}/reissue`),
    revoke: (projectId, keyId) => send(projectId, 'POST', `/v1/api-keys/${keyId}/revoke`),
    async isAdmin(projectId) {
      // Признак «администратор» — у своей роли (`GET /roles`), а своя роль — по своей
      // строке в списке участников. Оба списка — право «пользователи и роли», которое у
      // администратора есть всегда; отказ 403 значит «не администратор». Кнопку прячет экран,
      // проверяет каждый запрос всё равно сервер (403 UNDO_FORBIDDEN).
      try {
        const [access, members, roles] = await Promise.all([
          send<ProjectAccess>(projectId, 'GET', '/project/access'),
          send<MemberSummary[]>(projectId, 'GET', '/members'),
          send<RoleSummary[]>(projectId, 'GET', '/roles'),
        ])
        const roleId = members.find((member) => member.userId === access.userId)?.roleId
        return roles.some((role) => role.id === roleId && role.isAdmin)
      } catch (error) {
        if (error instanceof RolesApiError && error.status === 403) return false
        throw error
      }
    },
    undoPreview: (projectId, keyId, period) =>
      send(
        projectId,
        'POST',
        `/v1/api-keys/${encodeURIComponent(keyId)}/undo/preview`,
        period,
        historyError,
      ),
    undoStart: (projectId, keyId, period) =>
      send(
        projectId,
        'POST',
        `/v1/api-keys/${encodeURIComponent(keyId)}/undo`,
        period,
        historyError,
      ),
    async undoMerge(projectId, mergeId) {
      await send(projectId, 'POST', `/v1/merges/${encodeURIComponent(mergeId)}/undo`)
    },
  }
}
