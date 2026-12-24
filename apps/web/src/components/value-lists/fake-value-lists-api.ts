import { type ListValue, STARTER_VALUES, type ValueListKey } from '@alpi/shared'
import { type ValueListsApi, ValueListsApiError } from './value-lists-api.tsx'

// Подставной клиент справочников для тестов (тикет crm-tasks/19): значения в памяти, отказы — как у
// сервера в общих чертах. `failNext` — отказ на следующее изменение.

let counter = 0
function fakeId(): string {
  counter += 1
  return `00000000-0000-4000-9600-${String(counter).padStart(12, '0')}`
}

/** Значение справочника; по умолчанию — действующее и ни разу не использованное. */
export function listValue(overrides: Partial<ListValue> & Pick<ListValue, 'code'>): ListValue {
  return {
    id: fakeId(),
    nameUk: overrides.code,
    nameRu: null,
    position: 1,
    archivedAt: null,
    used: false,
    ...overrides,
  }
}

/** Начальный справочник проекта. */
export const starterValues = (list: ValueListKey): ListValue[] =>
  STARTER_VALUES[list].map((value, index) => listValue({ ...value, position: index + 1 }))

/**
 * Справочники, первый запрос которых не завершается, пока не позовут `fail` — отказ сервера;
 * следующие отвечают сразу.
 */
export function slowValueListsApi(): { api: ValueListsApi; fail: () => void } {
  const api = fakeValueListsApi()
  const list = api.list
  const asked = new Set<ValueListKey>()
  const waiting: (() => void)[] = []
  api.list = (projectId, key) => {
    if (asked.has(key)) return list(projectId, key)
    asked.add(key)
    return new Promise((_, reject) => {
      waiting.push(() => reject(new ValueListsApiError(500, '')))
    })
  }
  return {
    api,
    fail: () => {
      for (const refuse of waiting) refuse()
    },
  }
}

export interface FakeValueListsApi extends ValueListsApi {
  values: Record<ValueListKey, ListValue[]>
  /** Изменения, которые ушли, по порядку. */
  calls: unknown[][]
  failNext: ValueListsApiError | null
}

export function fakeValueListsApi(
  values: Partial<Record<ValueListKey, ListValue[]>> = {},
): FakeValueListsApi {
  const sorted = (list: ValueListKey) =>
    structuredClone([...api.values[list]].sort((a, b) => a.position - b.position))
  const find = (list: ValueListKey, id: string) => {
    const found = api.values[list].find((value) => value.id === id)
    if (!found) throw new ValueListsApiError(404, 'NOT_FOUND')
    return found
  }
  const change = async <T>(call: unknown[], run: () => T): Promise<T> => {
    api.calls.push(call)
    const failure = api.failNext
    api.failNext = null
    if (failure) throw failure
    return structuredClone(run())
  }
  const api: FakeValueListsApi = {
    values: {
      taskResults: values.taskResults ?? starterValues('taskResults'),
      contactLanguages: values.contactLanguages ?? starterValues('contactLanguages'),
    },
    calls: [],
    failNext: null,
    list: async (_projectId, list) => sorted(list),
    create: (_projectId, list, nameUk) =>
      change(['create', list, nameUk], () => {
        const position = Math.max(0, ...api.values[list].map((value) => value.position)) + 1
        const created = listValue({ code: `value_${position}`, nameUk, position })
        api.values[list].push(created)
        return created
      }),
    update: (_projectId, list, id, value) =>
      change(['update', list, find(list, id).code, value], () => {
        const found = find(list, id)
        if (value.nameUk !== undefined) found.nameUk = value.nameUk
        if (value.nameRu !== undefined) found.nameRu = value.nameRu
        if (value.archived !== undefined) {
          found.archivedAt = value.archived ? '2026-12-01T10:00:00.000Z' : null
        }
        return found
      }),
    reorder: (_projectId, list, ids) =>
      change(['reorder', list, ids.map((id) => find(list, id).code)], () => {
        for (const [index, id] of ids.entries()) find(list, id).position = index + 1
        return sorted(list)
      }),
    remove: (_projectId, list, id) =>
      change(['remove', list, find(list, id).code], () => {
        if (find(list, id).used) throw new ValueListsApiError(409, 'VALUE_IN_USE')
        api.values[list] = api.values[list].filter((value) => value.id !== id)
      }),
  }
  return api
}
