import { projectHeaders } from '../../components/project-switcher/projects-api.ts'
import {
  type MergePreview as ContactMergePreview,
  contactMergeBody,
  type DealPairChoice,
} from '../contacts/merge/merges-api.tsx'

// Запросы экрана «Дублі» (тикет crm-intake/05) к API: группы похожих контактов и «не дубль»
// (apps/api/src/duplicates/routes.ts), счётчик в шапке, а объединение — существующими
// запросами слияния контактов с откатом (apps/api/src/merge). Всё — в контексте текущего
// проекта, по сессии. Отказ — DuplicatesApiError с кодом ответа. Дублей у сделок не бывает:
// несколько открытых сделок контакта — норма (тикет crm-deals/17).

export type DuplicateReason = 'phone' | 'email' | 'mark' | 'name_phone'

/** Контакт группы (DuplicateContactRecord в apps/api/src/duplicates/routes.ts). */
export interface DuplicateContact {
  id: string
  firstName: string
  lastName: string | null
  phones: string[]
  emails: string[]
  createdAt: string
}

export interface DuplicatePair {
  aId: string
  bId: string
  reasons: DuplicateReason[]
}

export interface DuplicateGroup {
  id: string
  recordIds: string[]
  reasons: DuplicateReason[]
  pairs: DuplicatePair[]
  foundAt: string
  records: DuplicateContact[]
}

export interface DuplicateGroupsPage {
  data: DuplicateGroup[]
  next_cursor: string | null
}

/** Число групп, видимых пользователю. */
export interface DuplicateCounts {
  contact: number
}

/** Что перейдёт при слиянии: из ответа `…/merge/preview` — то, что показывает экран. */
export type MergePreview = Omit<
  ContactMergePreview,
  'survivor' | 'merged' | 'dealsOutOfScope' | 'duplicateMarkCleared'
>

export interface DuplicatesApi {
  /** null — нет права «контакти: змінювати» (API ответил 403). */
  counts(projectId: string): Promise<DuplicateCounts | null>
  /** `q` — группы, где подходит хотя бы одна запись (тикет crm-deals/31); пусто — все. */
  groups(projectId: string, cursor?: string | null, q?: string): Promise<DuplicateGroupsPage>
  notDuplicate(projectId: string, aId: string, bId: string): Promise<void>
  preview(projectId: string, survivorId: string, mergedId: string): Promise<MergePreview>
  /**
   * Слияние `mergedId` в `survivorId`; ответ — id слияния для отката. `dealPairs` — открытые
   * сделки контактов, которые объединить в том же действии (тикет crm-deals/17).
   */
  merge(
    projectId: string,
    survivorId: string,
    mergedId: string,
    dealPairs?: DealPairChoice[],
  ): Promise<{ mergeId: string }>
  undo(projectId: string, mergeId: string): Promise<void>
}

export class DuplicatesApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`API дублей ответил ${status} ${code}`)
    this.name = 'DuplicatesApiError'
    this.status = status
    this.code = code
  }
}

export function createDuplicatesApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): DuplicatesApi {
  async function send<T>(projectId: string, method: string, path: string, body?: unknown) {
    // projectHeaders возвращает Headers: разворот `...` дал бы пустой объект и потерял бы X-Project-Id.
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const payload = (await res.json().catch(() => null)) as unknown
    if (!res.ok) {
      const code = (payload as { code?: unknown } | null)?.code
      throw new DuplicatesApiError(res.status, typeof code === 'string' ? code : '')
    }
    return payload as T
  }

  return {
    async counts(projectId) {
      try {
        return await send<DuplicateCounts>(projectId, 'GET', '/v1/duplicates/count')
      } catch (error) {
        if (error instanceof DuplicatesApiError && error.status === 403) return null
        throw error
      }
    },
    groups(projectId, cursor, q) {
      const query = new URLSearchParams({ type: 'contact' })
      if (cursor) query.set('cursor', cursor)
      if (q) query.set('q', q)
      return send(projectId, 'GET', `/v1/duplicates?${query}`)
    },
    async notDuplicate(projectId, aId, bId) {
      await send(projectId, 'POST', '/v1/duplicates/not-duplicate', {
        type: 'contact',
        a_id: aId,
        b_id: bId,
      })
    },
    preview(projectId, survivorId, mergedId) {
      return send(projectId, 'POST', `/v1/contacts/${survivorId}/merge/preview`, {
        merge_contact_id: mergedId,
      })
    },
    async merge(projectId, survivorId, mergedId, dealPairs = []) {
      const result = await send<{ merge: { id: string } }>(
        projectId,
        'POST',
        `/v1/contacts/${survivorId}/merge`,
        contactMergeBody(mergedId, dealPairs),
      )
      return { mergeId: result.merge.id }
    },
    async undo(projectId, mergeId) {
      await send(projectId, 'POST', `/v1/merges/${mergeId}/undo`, {})
    },
  }
}
