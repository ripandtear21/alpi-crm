import {
  DEFAULT_DATE_FORMAT,
  DEFAULT_NEXT_TASK_DAYS,
  DEFAULT_TIME_FORMAT,
  FALLBACK_LANGUAGE,
  type Language,
  type UserPreferences,
  type UserPreferencesUpdate,
} from '@alpi/shared'
import type { PreferencesApi } from './preferences-api.ts'

// Подставной клиент личных настроек для тестов. Настройки живут в «сервере» — объекте `saved`
// (не заданные тестом — по умолчанию): второй клиент с тем же `saved` — тот же пользователь в новом
// браузере. `hold()` задерживает
// ответы `get` до `release()` — так тест видит экран до ответа сервера. `projectLanguages` —
// язык проектов для того, кто свой не выбирал (как `project.default_locale` на сервере): с ними
// своего выбора у пользователя сначала нет.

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
  saved: Partial<UserPreferences> = {},
  projectLanguages?: Record<string, Language>,
): FakePreferencesApi {
  let chosen = projectLanguages === undefined
  const effective = (projectId: string | undefined): UserPreferences => ({
    ...api.saved,
    ...(chosen || projectId === undefined
      ? {}
      : { language: projectLanguages?.[projectId] ?? FALLBACK_LANGUAGE }),
  })
  let held = false
  let waiting: (() => void)[] = []
  const api: FakePreferencesApi = {
    saved: {
      language: FALLBACK_LANGUAGE,
      dateFormat: DEFAULT_DATE_FORMAT,
      timeFormat: DEFAULT_TIME_FORMAT,
      nextTaskPrompt: true,
      nextTaskDays: DEFAULT_NEXT_TASK_DAYS,
      timeZone: null,
      timeZoneOffered: null,
      projectTimeZone: null,
      ...saved,
    },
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
      const answer = effective(projectId)
      if (held) await new Promise<void>((resolve) => waiting.push(resolve))
      return answer
    },
    async update(change, projectId) {
      api.updates.push(change)
      const { language, ...rest } = change
      if (language !== undefined) chosen = language !== null || projectLanguages === undefined
      api.saved = {
        ...api.saved,
        ...rest,
        ...(language === undefined ? {} : { language: language ?? FALLBACK_LANGUAGE }),
      }
      return effective(projectId)
    },
  }
  return api
}
