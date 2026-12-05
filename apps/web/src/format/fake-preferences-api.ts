import {
  DEFAULT_DATE_FORMAT,
  DEFAULT_TIME_FORMAT,
  FALLBACK_LANGUAGE,
  type UserPreferences,
  type UserPreferencesUpdate,
} from '@alpi/shared'
import type { PreferencesApi } from './preferences-api.ts'

// Подставной клиент личных настроек для тестов. Настройки живут в «сервере» — объекте `saved`:
// второй клиент с тем же `saved` — тот же пользователь в новом браузере. `hold()` задерживает
// ответы `get` до `release()` — так тест видит экран до ответа сервера.

export interface FakePreferencesApi extends PreferencesApi {
  /** Настройки на «сервере». */
  saved: UserPreferences
  /** Тела запросов `PUT` по порядку. */
  updates: UserPreferencesUpdate[]
  /** Проекты запросов `get` по порядку (`undefined` — без проекта). */
  reads: (string | undefined)[]
  hold(): void
  release(): void
}

export function fakePreferencesApi(
  saved: UserPreferences = {
    language: FALLBACK_LANGUAGE,
    dateFormat: DEFAULT_DATE_FORMAT,
    timeFormat: DEFAULT_TIME_FORMAT,
  },
): FakePreferencesApi {
  let held = false
  let waiting: (() => void)[] = []
  const api: FakePreferencesApi = {
    saved,
    updates: [],
    reads: [],
    hold() {
      held = true
    },
    release() {
      held = false
      const answers = waiting
      waiting = []
      for (const answer of answers) answer()
    },
    async get(projectId) {
      api.reads.push(projectId)
      // Сервер отвечает тем, что хранил в момент запроса, даже если ответ задержался.
      const answer = { ...api.saved }
      if (held) await new Promise<void>((resolve) => waiting.push(resolve))
      return answer
    },
    async update(change) {
      api.updates.push(change)
      const { language, ...rest } = change
      api.saved = {
        ...api.saved,
        ...rest,
        ...(language === undefined ? {} : { language: language ?? FALLBACK_LANGUAGE }),
      }
      return { ...api.saved }
    },
  }
  return api
}
