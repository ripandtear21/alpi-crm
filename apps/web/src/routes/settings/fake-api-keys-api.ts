import {
  type ApiKeySummary,
  type ApiKeyWithSecret,
  type ProjectAccess,
  ROLE_TEMPLATES,
  type RoleSummary,
} from '@alpi/shared'
import type { ApiKeysApi, KeyUndoPeriod } from './api-keys-api.ts'
import { accessOf } from './fake-access.ts'
import type { FakeHistoryApi } from './history/fake-history-api.ts'
import { HistoryApiError } from './history/history-api.tsx'
import { RolesApiError } from './roles-api.ts'

// Подставной клиент ключей API для тестов: ключи и роли-шаблоны в памяти, секреты выдуманные.
// `deny` — список отвечает 403, как без права «интеграции: смотреть»; `failNextWith` —
// следующее изменение отклоняется с этим кодом (409); `calls` — что вызывали.
// Откат ключа за период (тикет crm-history/09): `admin` — пользователь администратор проекта;
// предпросмотр и запуск идут в подставной клиент истории `history` (его отчёт и прогресс), id
// операции — id ключа; `refuseUndo` — предпросмотр и запуск отклоняются с этим кодом.

export interface FakeApiKeysApi extends ApiKeysApi {
  keys: ApiKeySummary[]
  calls: {
    method: 'create' | 'reissue' | 'revoke' | 'undoPreview' | 'undoStart' | 'undoMerge'
    keyId?: string
    period?: KeyUndoPeriod
    mergeId?: string
  }[]
  failNextWith: string | null
  refuseUndo: { status: number; code: string } | null
  /** Сколько раз экран спрашивал, администратор ли пользователь. */
  adminChecks: number
}

let counter = 0
function fakeId(): string {
  counter += 1
  return `00000000-0000-4000-9200-${String(counter).padStart(12, '0')}`
}

/** Выдуманный секрет нужной формы: `alpi_` и 43 символа. */
function fakeSecret(): string {
  counter += 1
  return `alpi_test${String(counter).padStart(39, 'x')}`
}

const ROLES: RoleSummary[] = ROLE_TEMPLATES.map((template, index) => ({
  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  name: template.name,
  templateKey: template.key,
  isAdmin: template.key === 'admin',
  permissions: structuredClone(template.permissions),
  memberCount: 0,
}))

/** Один действующий ключ «n8n» с ролью «Керівник». */
export function fakeApiKeysApi({
  deny = false,
  admin = true,
  history,
  access = accessOf('admin'),
}: {
  access?: ProjectAccess
  deny?: boolean
  admin?: boolean
  history?: FakeHistoryApi
} = {}): FakeApiKeysApi {
  const head = ROLES.find((r) => r.templateKey === 'head') as RoleSummary

  function failIfAsked() {
    const code = api.failNextWith
    if (code) {
      api.failNextWith = null
      throw new RolesApiError(409, code)
    }
  }

  function key(id: string): ApiKeySummary {
    const found = api.keys.find((k) => k.id === id)
    if (!found) throw new RolesApiError(404, 'API_KEY_NOT_FOUND')
    return found
  }

  function undoRefused() {
    if (api.refuseUndo) throw new HistoryApiError(api.refuseUndo.status, api.refuseUndo.code)
    if (!history) throw new Error('fakeApiKeysApi: для отката нужен history')
    return history
  }

  function withSecret(found: ApiKeySummary): ApiKeyWithSecret {
    const secret = fakeSecret()
    found.secretPrefix = secret.slice(0, 8)
    return { key: structuredClone(found), secret }
  }

  const api: FakeApiKeysApi = {
    access: async () => structuredClone(access),
    keys: [
      {
        id: fakeId(),
        name: 'n8n',
        role: { id: head.id, name: head.name, templateKey: 'head' },
        secretPrefix: 'alpi_n8n',
        createdAt: '2026-11-01T10:00:00.000Z',
        createdBy: { id: 'user-1', name: 'Ірина Тестова' },
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
      },
    ],
    calls: [],
    failNextWith: null,
    refuseUndo: null,
    adminChecks: 0,
    async list() {
      if (deny) throw new RolesApiError(403, 'PERMISSION_DENIED')
      return structuredClone(api.keys)
    },
    async activeOf(_projectId, userId) {
      if (deny) throw new RolesApiError(403, 'PERMISSION_DENIED')
      return structuredClone(
        api.keys.filter((k) => k.createdBy.id === userId && k.revokedAt === null),
      )
    },
    async roles() {
      return structuredClone(ROLES)
    },
    async create(_projectId, input) {
      api.calls.push({ method: 'create' })
      failIfAsked()
      const role = ROLES.find((r) => r.id === input.roleId)
      if (!role) throw new RolesApiError(422, 'ROLE_NOT_FOUND')
      const created: ApiKeySummary = {
        id: fakeId(),
        name: input.name,
        role: { id: role.id, name: role.name, templateKey: role.templateKey },
        secretPrefix: '',
        createdAt: new Date().toISOString(),
        createdBy: { id: 'user-1', name: 'Ірина Тестова' },
        expiresAt: input.expiresAt ?? null,
        lastUsedAt: null,
        revokedAt: null,
      }
      api.keys.unshift(created)
      return withSecret(created)
    },
    async reissue(_projectId, keyId) {
      api.calls.push({ method: 'reissue', keyId })
      failIfAsked()
      return withSecret(key(keyId))
    },
    async revoke(_projectId, keyId) {
      api.calls.push({ method: 'revoke', keyId })
      failIfAsked()
      const found = key(keyId)
      found.revokedAt = new Date().toISOString()
      return structuredClone(found)
    },
    async isAdmin() {
      api.adminChecks += 1
      return admin
    },
    async undoPreview(projectId, keyId, period) {
      api.calls.push({ method: 'undoPreview', keyId, period })
      return undoRefused().preview(projectId, keyId)
    },
    async undoStart(projectId, keyId, period) {
      api.calls.push({ method: 'undoStart', keyId, period })
      const { undoId } = await undoRefused().start(projectId, keyId)
      return { undoId }
    },
    async undoMerge(_projectId, mergeId) {
      api.calls.push({ method: 'undoMerge', mergeId })
      failIfAsked()
    },
  }
  return api
}
