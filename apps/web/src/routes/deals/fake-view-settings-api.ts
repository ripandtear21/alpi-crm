import { DEFAULT_KANBAN_SORT } from '@alpi/shared'
import type {
  ViewSettings,
  ViewSettingsApi,
  ViewSettingsApiError,
  ViewSettingsChange,
} from './view-settings-api.ts'

// Подставной клиент настроек вида для тестов: «сервер» одного пользователя в памяти — один и тот
// же объект между двумя рендерами экрана изображает другой браузер того же пользователя.
// Запись — частичная, как у сервера. `calls` — какие запросы ушли; `failSave` — отказ следующей
// записи; `failGet` — отказ чтения.

export type FakeViewSettingsCall =
  | { method: 'get' }
  | { method: 'save'; change: ViewSettingsChange }

export interface FakeViewSettingsApi extends ViewSettingsApi {
  /** Настройки «на сервере»; null — строки нет (умолчание). */
  settings: ViewSettings | null
  calls: FakeViewSettingsCall[]
  /** Следующий `save` отклоняется этим отказом. */
  failSave: ViewSettingsApiError | null
  /** Чтение отклоняется этим отказом (сервер не отдал настройки). */
  failGet: Error | null
}

const DEFAULTS: ViewSettings = {
  dealKanbanSort: DEFAULT_KANBAN_SORT,
  kanbanPipelineId: null,
  kanbanSelection: null,
}

export function fakeViewSettingsApi(
  settings: Partial<ViewSettings> | null = null,
): FakeViewSettingsApi {
  const api: FakeViewSettingsApi = {
    settings: settings === null ? null : { ...DEFAULTS, ...settings },
    calls: [],
    failSave: null,
    failGet: null,
    async get() {
      api.calls.push({ method: 'get' })
      if (api.failGet) throw api.failGet
      return structuredClone(api.settings ?? DEFAULTS)
    },
    async save(_projectId, change) {
      api.calls.push({ method: 'save', change: structuredClone(change) })
      const failure = api.failSave
      if (failure) {
        api.failSave = null
        throw failure
      }
      api.settings = { ...(api.settings ?? DEFAULTS), ...structuredClone(change) }
      return structuredClone(api.settings)
    },
  }
  return api
}
