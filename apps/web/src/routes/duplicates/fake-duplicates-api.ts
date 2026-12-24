import { findsContact } from '../../components/contact-form/fake-contact-search.ts'
import { pairsSuffix } from '../contacts/merge/fake-merges-api.ts'
import type { MergeableDeals } from '../contacts/merge/merges-api.tsx'
import {
  type DuplicateCounts,
  type DuplicateGroup,
  type DuplicatesApi,
  DuplicatesApiError,
  type MergePreview,
} from './duplicates-api.ts'

// Только для тестов: экран «Дублі» без сервера. Группы задаёт тест; «не дубль» убирает пару
// (и группу, если пар не осталось), слияние убирает слитую запись из групп и записывает вызов.
// Открытые сделки, которые можно объединить, задаёт тест (`mergeableDeals` по id сливаемого контакта).

export interface FakeDuplicatesApi extends DuplicatesApi {
  calls: string[]
  /** Отказ следующего предпросмотра или слияния с этим кодом. */
  failNext(code: string, status?: number): void
}

export function createFakeDuplicatesApi(
  initial: DuplicateGroup[],
  /** null — нет права на экран: счётчик отвечает 403. */
  counts: DuplicateCounts | null = { contact: initial.length },
  mergeableDeals: Record<string, MergeableDeals[]> = {},
): FakeDuplicatesApi {
  let groups = structuredClone(initial)
  const calls: string[] = []
  let failure: DuplicatesApiError | null = null
  let merges = 0
  const takeFailure = () => {
    const error = failure
    failure = null
    if (error) throw error
  }
  return {
    calls,
    failNext(code, status = 409) {
      failure = new DuplicatesApiError(status, code)
    },
    async counts() {
      return counts && { contact: groups.length }
    },
    async groups(_projectId, _cursor, q = '') {
      if (q !== '') calls.push(`search ${q}`)
      const found =
        q === ''
          ? groups
          : groups.filter((g) => g.records.some((record) => findsContact(record, q)))
      return { data: structuredClone(found), next_cursor: null }
    },
    async notDuplicate(_projectId, aId, bId) {
      calls.push(`not-duplicate ${aId} ${bId}`)
      groups = groups
        .map((group) => ({
          ...group,
          pairs: group.pairs.filter(
            (pair) =>
              !(pair.aId === aId && pair.bId === bId) && !(pair.aId === bId && pair.bId === aId),
          ),
        }))
        .filter((group) => group.pairs.length > 0)
    },
    async preview(_projectId, survivorId, mergedId): Promise<MergePreview> {
      calls.push(`preview ${survivorId} ${mergedId}`)
      takeFailure()
      return {
        fields: [],
        phones: ['+380671234567'],
        emails: [],
        deals: 2,
        participations: 0,
        dealsHidden: false,
        notes: 1,
        files: 0,
        tasks: 4,
        tasksHidden: false,
        mergeableDeals: mergeableDeals[mergedId] ?? [],
      }
    },
    async merge(_projectId, survivorId, mergedId, pairs = []) {
      calls.push(`merge ${survivorId} ${mergedId}${pairsSuffix(pairs)}`)
      takeFailure()
      groups = groups
        .map((group) => ({
          ...group,
          recordIds: group.recordIds.filter((id) => id !== mergedId),
          records: group.records.filter((record) => record.id !== mergedId),
          pairs: group.pairs.filter((pair) => pair.aId !== mergedId && pair.bId !== mergedId),
        }))
        .filter((group) => group.pairs.length > 0)
      return { mergeId: `merge-${++merges}` }
    },
    async undo(_projectId, mergeId) {
      calls.push(`undo ${mergeId}`)
    },
  }
}
