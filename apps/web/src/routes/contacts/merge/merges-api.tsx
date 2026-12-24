import type { ReactNode } from 'react'
import type { ContactRecord } from '../../../components/contact-form/contacts-api.ts'
import {
  MergeApiProvider,
  type MergeRecord,
  mergeApiContext,
  mergeSend,
  type UndoSkip,
  undoMerge,
  useMergeApi,
} from '../../../components/merge/merge-api.tsx'

export type { MergeRecord, UndoSkip } from '../../../components/merge/merge-api.tsx'
/** Отказ API слияния — общий для контактов и сделок (components/merge/merge-api.tsx). */
export { MergeApiError as MergesApiError } from '../../../components/merge/merge-api.tsx'

// Запросы слияния контактов (тикет crm-intake/01) к API (apps/api/src/merge/contacts.ts): что
// перейдёт, слить, слияния в контакт, откат. Всё — в контексте текущего проекта, по сессии.
// Отказ — MergesApiError с кодом и подробностями ответа. Общее со слиянием сделок (запрос,
// отказ, откат, провайдер) — components/merge/merge-api.tsx (тикет crm-intake/12).
//
// Клиент берётся из MergesApiProvider (тесты подставляют свой); без провайдера — настоящий,
// поэтому дерево маршрутов (router.tsx) о слиянии не знает.

/** Слияние в карточке оставшегося: с именем слитого контакта. */
export interface ContactMergeRecord extends MergeRecord {
  mergedContact: { id: string; firstName: string; lastName: string | null }
  /** Слитый контакт в корзине: откат оставит его там и положит туда же его сделки. */
  mergedInTrash: boolean
}

/** Что перейдёт (MergePreview в apps/api/src/merge/contacts.ts). */
export interface MergePreview {
  survivor: ContactRecord
  merged: ContactRecord
  fields: { field: string; value: unknown }[]
  phones: string[]
  emails: string[]
  /** Сделки, которые пользователь видит (тикет crm-deals/30). */
  deals: number
  participations: number
  /** Перейдут и закрытые от него сделки; сколько — API не говорит. */
  dealsHidden: boolean
  notes: number
  files: number
  /** Задачи, которые пользователь видит (тикет crm-pipedrive-look/88). */
  tasks: number
  /** Перейдут и закрытые от него задачи; сколько — API не говорит. */
  tasksHidden: boolean
  duplicateMarkCleared: boolean
  /**
   * Открытые сделки обоих, которые пользователь вправе объединить в том же действии, — по
   * воронкам, полными списками. Невыбранные остаются открытыми (тикеты crm-deals/17, crm-intake/14).
   */
  mergeableDeals: MergeableDeals[]
}

/** Сделка в предпросмотре (часть DealView в apps/api/src/deals/store.ts). */
export interface MergePairDeal {
  id: string
  title: string
  amount: number
  currency: string
  createdAt: string
}

/** Открытые сделки обоих в одной воронке (MergeableDealsPreview в apps/api/src/merge/contacts.ts). */
export interface MergeableDeals {
  pipeline: { id: string; name: string }
  /** Сделки контакта, который остаётся; хотя бы одна. */
  survivorDeals: MergePairDeal[]
  /** Сделки контакта, который будет скрыт; хотя бы одна. */
  mergedDeals: MergePairDeal[]
}

/** Пара, которую пользователь решил объединить: какая сделка остаётся, какая скрывается. */
export interface DealPairChoice {
  keepDealId: string
  mergeDealId: string
}

/** Тело слияния контактов; без выбранных пар `deal_pairs` не отправляется. */
export const contactMergeBody = (mergedId: string, dealPairs: readonly DealPairChoice[]) => ({
  merge_contact_id: mergedId,
  ...(dealPairs.length > 0
    ? {
        deal_pairs: dealPairs.map((pair) => ({
          keep_deal_id: pair.keepDealId,
          merge_deal_id: pair.mergeDealId,
        })),
      }
    : {}),
})

export interface UndoResult {
  merge: MergeRecord
  contact: ContactRecord
  mergedContact: ContactRecord
  /** Слитый контакт в корзине, и его живые сделки ушли туда вместе с ним. */
  mergedInTrash: boolean
  skipped: UndoSkip[]
}

export interface MergesApi {
  preview(projectId: string, survivorId: string, mergedId: string): Promise<MergePreview>
  /** `dealPairs` — сделки, которые объединить вместе с контактами; остальные остаются открытыми. */
  merge(
    projectId: string,
    survivorId: string,
    mergedId: string,
    dealPairs?: DealPairChoice[],
  ): Promise<{ merge: MergeRecord; contact: ContactRecord }>
  /** Слияния в контакт, которые ещё можно откатить. */
  contactMerges(projectId: string, contactId: string): Promise<ContactMergeRecord[]>
  undo(projectId: string, mergeId: string): Promise<UndoResult>
}

export function createMergesApi(fetchImpl: typeof fetch = (...args) => fetch(...args)): MergesApi {
  const send = mergeSend(fetchImpl)
  return {
    preview: (projectId, survivorId, mergedId) =>
      send(projectId, 'POST', `/v1/contacts/${survivorId}/merge/preview`, {
        merge_contact_id: mergedId,
      }),
    merge: (projectId, survivorId, mergedId, dealPairs = []) =>
      send(
        projectId,
        'POST',
        `/v1/contacts/${survivorId}/merge`,
        contactMergeBody(mergedId, dealPairs),
      ),
    contactMerges: (projectId, contactId) =>
      send(projectId, 'GET', `/v1/contacts/${contactId}/merges`),
    undo: (projectId, mergeId) => undoMerge(send, projectId, mergeId),
  }
}

const context = mergeApiContext(createMergesApi)

export function MergesApiProvider({ api, children }: { api: MergesApi; children: ReactNode }) {
  return (
    <MergeApiProvider of={context} api={api}>
      {children}
    </MergeApiProvider>
  )
}

/** Клиент слияния: из провайдера или настоящий. */
export const useMergesApi = (): MergesApi => useMergeApi(context)
