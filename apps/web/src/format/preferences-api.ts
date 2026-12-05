import type { UserPreferences, UserPreferencesUpdate } from '@alpi/shared'
import { projectHeaders } from '../components/project-switcher/projects-api.ts'

// Личные настройки пользователя (тикет crm-pipedrive-look/04): язык, формат дат и чисел, формат
// времени. `GET /api/me/preferences` — действующие настройки, `PUT` — изменить переданные поля
// (apps/api/src/preferences/routes.ts, тикет 03). Только по сессии. Проект в заголовке нужен
// языку по умолчанию: кто язык сам не выбирал, получает язык текущего проекта.

export interface PreferencesApi {
  get(projectId?: string): Promise<UserPreferences>
  update(change: UserPreferencesUpdate, projectId?: string): Promise<UserPreferences>
}

export class PreferencesApiError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Личные настройки: API ответил ${status}`)
    this.name = 'PreferencesApiError'
    this.status = status
  }
}

const PATH = '/api/me/preferences'

export function createPreferencesApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): PreferencesApi {
  async function send(projectId: string | undefined, init: RequestInit): Promise<UserPreferences> {
    const headers = projectId ? projectHeaders(projectId, init.headers) : new Headers(init.headers)
    const res = await fetchImpl(PATH, { ...init, headers, credentials: 'same-origin' })
    if (!res.ok) throw new PreferencesApiError(res.status)
    return (await res.json()) as UserPreferences
  }
  return {
    get: (projectId) => send(projectId, { method: 'GET' }),
    update: (change, projectId) =>
      send(projectId, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(change),
      }),
  }
}
