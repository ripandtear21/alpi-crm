import type { ProjectAccess } from '@alpi/shared'
import { accessOf } from './fake-access.ts'
import { RolesApiError } from './roles-api.ts'
import type { TaskTypeSummary, TaskTypesApi } from './task-types-api.ts'

// Подставной клиент типов задач для тестов: данные в памяти, как их отдаёт API (по порядку,
// архивные — с отметкой). `deny` — список отвечает 403, как без права «задачі: бачити»;
// `failNextWith` — следующее изменение отклоняется с этим кодом (403). Повтор названия среди
// действующих — 409 TASK_TYPE_NAME_TAKEN, как в API.

export interface FakeTaskTypesApi extends TaskTypesApi {
  types: TaskTypeSummary[]
  failNextWith: string | null
}

let counter = 0
function fakeId(): string {
  counter += 1
  return `00000000-0000-4000-9200-${String(counter).padStart(12, '0')}`
}

/** Три типа: «Звонок 📞», «Встреча ✅» и архивный «Дожим». */
export function fakeTaskTypesApi({
  deny = false,
  access = accessOf('admin'),
}: {
  deny?: boolean
  access?: ProjectAccess
} = {}): FakeTaskTypesApi {
  function failIfAsked() {
    const code = api.failNextWith
    if (code) {
      api.failNextWith = null
      throw new RolesApiError(403, code)
    }
  }

  function nameTaken(name: string, exceptId?: string) {
    const lower = name.toLowerCase()
    if (
      api.types.some(
        (t) => t.id !== exceptId && t.archivedAt === null && t.name.toLowerCase() === lower,
      )
    ) {
      throw new RolesApiError(409, 'TASK_TYPE_NAME_TAKEN')
    }
  }

  function sorted() {
    return structuredClone([...api.types].sort((a, b) => a.position - b.position))
  }

  const api: FakeTaskTypesApi = {
    access: async () => structuredClone(access),
    types: [
      { id: fakeId(), name: 'Звонок 📞', icon: 'call', position: 1, archivedAt: null },
      { id: fakeId(), name: 'Встреча ✅', icon: 'meeting', position: 2, archivedAt: null },
      {
        id: fakeId(),
        name: 'Дожим',
        icon: 'tool',
        position: 3,
        archivedAt: '2026-12-01T10:00:00.000Z',
      },
    ],
    failNextWith: null,
    async list() {
      if (deny) throw new RolesApiError(403, 'PERMISSION_DENIED')
      return sorted()
    },
    async create(_projectId, input) {
      failIfAsked()
      nameTaken(input.name)
      const created: TaskTypeSummary = {
        id: fakeId(),
        name: input.name,
        icon: input.icon,
        position: Math.max(0, ...api.types.map((t) => t.position)) + 1,
        archivedAt: null,
      }
      api.types.push(created)
      return structuredClone(created)
    },
    async update(_projectId, typeId, change) {
      failIfAsked()
      const found = api.types.find((t) => t.id === typeId)
      if (!found) throw new RolesApiError(404, 'NOT_FOUND')
      const restoring = change.archived === false && found.archivedAt !== null
      if (change.name !== undefined || restoring) nameTaken(change.name ?? found.name, typeId)
      if (change.name !== undefined) found.name = change.name
      if (change.icon !== undefined) found.icon = change.icon
      if (change.archived !== undefined) {
        found.archivedAt = change.archived ? new Date().toISOString() : null
      }
      return structuredClone(found)
    },
    async reorder(_projectId, ids) {
      failIfAsked()
      ids.forEach((id, index) => {
        const found = api.types.find((t) => t.id === id)
        if (found) found.position = index + 1
      })
      return sorted()
    },
  }
  return api
}
