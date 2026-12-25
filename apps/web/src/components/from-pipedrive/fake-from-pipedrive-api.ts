import type { UnacceptedValue } from '@alpi/shared'
import {
  type FromPipedriveApi,
  FromPipedriveApiError,
  type UnacceptedEntity,
} from './from-pipedrive-api.tsx'

// Подставной клиент блока «Из Pipedrive» для тестов (тикет crm-pipedrive-sync/45). Данные вымышленные.

export interface FakeFromPipedriveApi extends FromPipedriveApi {
  /** `<раздел>/<id записи>` → непринятое. */
  values: Record<string, UnacceptedValue[]>
  /** Ответ сервера с этим кодом вместо данных. */
  failure: number | null
  calls: string[]
}

export function fakeFromPipedriveApi(
  values: Record<string, UnacceptedValue[]> = {},
): FakeFromPipedriveApi {
  const api: FakeFromPipedriveApi = {
    values,
    failure: null,
    calls: [],
    async list(_projectId: string, entity: UnacceptedEntity, id: string) {
      api.calls.push(`${entity}/${id}`)
      if (api.failure !== null) throw new FromPipedriveApiError(api.failure)
      return api.values[`${entity}/${id}`] ?? []
    },
  }
  return api
}

/** Непринятое значение; по умолчанию — длинное название записи. */
export const unaccepted = (part: Partial<UnacceptedValue> = {}): UnacceptedValue => ({
  kind: 'field',
  field: part.kind === undefined || part.kind === 'field' ? 'title' : null,
  name: null,
  nameRu: null,
  key: null,
  value: null,
  label: null,
  reason: 'too_long',
  url: null,
  size: null,
  ...part,
})
