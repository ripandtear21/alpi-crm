import type { UnacceptedValue } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { createContext, type ReactNode, use } from 'react'
import { loadFailed } from '../../offline.ts'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { projectHeaders } from '../project-switcher/projects-api.ts'

// Клиент блока «Из Pipedrive» (тикет crm-pipedrive-sync/45):
// `GET /v1/{deals|contacts|organizations|tasks}/:id/from-pipedrive` (apps/api/src/from-pipedrive).
// Берётся из контекста, как deal-labels-api.tsx: без провайдера — настоящий, тесты ставят свой.

/** Записи с блоком; слово — раздел API. */
export type UnacceptedEntity = 'deals' | 'contacts' | 'organizations' | 'tasks'

export class FromPipedriveApiError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Значения Pipedrive: API ответил ${status}`)
    this.name = 'FromPipedriveApiError'
    this.status = status
  }
}

export interface FromPipedriveApi {
  /** Непринятые значения записи; нет — пусто. */
  list(projectId: string, entity: UnacceptedEntity, id: string): Promise<UnacceptedValue[]>
}

export function createFromPipedriveApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): FromPipedriveApi {
  return {
    async list(projectId, entity, id) {
      const res = await fetchImpl(`/api/v1/${entity}/${encodeURIComponent(id)}/from-pipedrive`, {
        headers: projectHeaders(projectId),
        credentials: 'same-origin',
      })
      if (!res.ok) throw new FromPipedriveApiError(res.status)
      return (await res.json()) as UnacceptedValue[]
    },
  }
}

const FromPipedriveApiContext = createContext<FromPipedriveApi>(createFromPipedriveApi())

export function FromPipedriveApiProvider({
  api,
  children,
}: {
  api: FromPipedriveApi
  children: ReactNode
}) {
  return <FromPipedriveApiContext value={api}>{children}</FromPipedriveApiContext>
}

export const fromPipedriveQueryKey = (projectId: string, entity: UnacceptedEntity, id: string) =>
  projectQueryKey(projectId, 'from-pipedrive', entity, id)

/** Непринятое записи: `none` — показывать нечего, блока нет. */
export interface Unaccepted {
  items: UnacceptedValue[]
  failed: boolean
  none: boolean
}

export function useUnaccepted(projectId: string, entity: UnacceptedEntity, id: string): Unaccepted {
  const api = use(FromPipedriveApiContext)
  const query = useQuery({
    queryKey: fromPipedriveQueryKey(projectId, entity, id),
    // Записи не видно (403, 404) — и сказать не о чем: об этом говорит сама карточка.
    queryFn: () =>
      api.list(projectId, entity, id).catch((error: unknown) => {
        const hidden = error instanceof FromPipedriveApiError && [403, 404].includes(error.status)
        if (hidden) return []
        throw error
      }),
    retry: false,
  })
  const failed = loadFailed(query)
  const items = failed ? [] : (query.data ?? [])
  return { items, failed, none: !failed && items.length === 0 }
}
