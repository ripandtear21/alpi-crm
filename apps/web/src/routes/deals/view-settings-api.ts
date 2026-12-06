import type { KanbanSort } from '@alpi/shared'
import { createContext, createElement, type ReactNode, use } from 'react'
import { projectHeaders } from '../../components/project-switcher/projects-api.ts'

// Клиент настроек вида пользователя в проекте: `/api/v1/view-settings` (apps/api/src/view-settings;
// тикеты crm-filters/24 и crm-pipedrive-look/13). Сервер помнит за пользователем «Сортувати за»,
// воронку и выбор канбана — на другом компьютере открывается свой канбан. Запись — частичная:
// уходят только изменённые настройки, остальные сервер не трогает.
//
// Экран берёт клиент из контекста (`useViewSettingsApi`); без провайдера — настоящий клиент,
// тесты подставляют свой (fake-view-settings-api.ts).

/**
 * Выбор канбана — те же параметры, что в адресе канбана: меню «Фільтр» (`filter_id`, `owner`,
 * `team`), быстрые условия (`q`), незбережений фильтр (`filter`) и «закриті» (`closed: '1'`).
 */
export interface KanbanSelection {
  filter_id?: string
  owner?: string
  team?: string
  q?: string
  filter?: string
  closed?: '1'
}

/** Настройки вида пользователя в проекте, как их отдаёт сервер. */
export interface ViewSettings {
  /** «Сортувати за» канбана сделок; строки нет — «Створено», новые сверху. */
  dealKanbanSort: KanbanSort
  /** Воронка канбана; null — не выбиралась (или неизвестна, в архиве). */
  kanbanPipelineId: string | null
  /** Выбор канбана; null — не выбирался. */
  kanbanSelection: KanbanSelection | null
}

/** Что записать: только изменённые настройки; null снимает значение. */
export type ViewSettingsChange = Partial<ViewSettings>

/** Отказ сервера: статус и код (`INVALID_VIEW_SETTING`). */
export class ViewSettingsApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(code || `HTTP ${status}`)
    this.name = 'ViewSettingsApiError'
    this.status = status
    this.code = code
  }
}

export interface ViewSettingsApi {
  /** Свои настройки в проекте. */
  get(projectId: string): Promise<ViewSettings>
  /** Записать изменённые настройки; ответ — все настройки после записи. */
  save(projectId: string, change: ViewSettingsChange): Promise<ViewSettings>
}

export function createViewSettingsApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): ViewSettingsApi {
  async function send(projectId: string, method: string, body?: unknown): Promise<ViewSettings> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl('/api/v1/view-settings', {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
      throw new ViewSettingsApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
      )
    }
    return (await res.json()) as ViewSettings
  }
  return {
    get: (projectId) => send(projectId, 'GET'),
    save: (projectId, change) => send(projectId, 'PUT', change),
  }
}

const ViewSettingsApiContext = createContext<ViewSettingsApi>(createViewSettingsApi())

export function ViewSettingsApiProvider({
  api,
  children,
}: {
  api: ViewSettingsApi
  children: ReactNode
}) {
  return createElement(ViewSettingsApiContext, { value: api }, children)
}

export function useViewSettingsApi(): ViewSettingsApi {
  return use(ViewSettingsApiContext)
}
