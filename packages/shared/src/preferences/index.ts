// Личные настройки пользователя (тикет crm-pipedrive-look/03; .scratch/crm-pipedrive-look/spec.md,
// «Личные настройки: формат дат и денег»): язык интерфейса, формат дат и чисел, формат времени, окно
// «Запланувати наступну задачу» (тикет crm-tasks/20).
// Хранятся на сервере за пользователем, общие для всех его проектов (таблица user_preference,
// packages/db/migrations/0047_user_preferences.ts, 0091_next_task_window.ts). Списки значений повторены проверками базы.
//
// API: `GET /api/me/preferences` — действующие настройки; `PUT /api/me/preferences` — изменить
// переданные поля (apps/api/src/preferences). Только по сессии.

/** Языки интерфейса: «Мова». */
export const LANGUAGES = ['uk', 'ru'] as const
export type Language = (typeof LANGUAGES)[number]

/**
 * «Формат дат і чисел»: `dmy` — 04.12.2026, пробел в тысячах, запятая в дробной части;
 * `us` — как в Pipedrive «English (US)»: Dec 4, 2026, запятая в тысячах, точка в дробной части.
 */
export const DATE_FORMATS = ['dmy', 'us'] as const
export type DateFormat = (typeof DATE_FORMATS)[number]

/** «Формат часу»: 15:13 или 3:13 PM. */
export const TIME_FORMATS = ['24h', '12h'] as const
export type TimeFormat = (typeof TIME_FORMATS)[number]

/**
 * Срок в окне «Запланувати наступну задачу» — через сколько рабочих дней: 0 — сегодня, 1 — следующий
 * рабочий день.
 */
export const MAX_NEXT_TASK_DAYS = 30
export const DEFAULT_NEXT_TASK_DAYS = 1

/** Ответ `GET` и `PUT /api/me/preferences`: действующие настройки пользователя. */
export interface UserPreferences {
  /** Свой выбор пользователя; не выбран — язык текущего проекта (defaultLanguage). */
  language: Language
  dateFormat: DateFormat
  timeFormat: TimeFormat
  /** Показывать окно «Запланувати наступну задачу» после «виконано». */
  nextTaskPrompt: boolean
  /** Срок, который окно подставляет: 0–MAX_NEXT_TASK_DAYS рабочих дней. */
  nextTaskDays: number
}

/**
 * Тело `PUT /api/me/preferences`: меняются только переданные поля, остальные остаются.
 * `language: null` — снять свой выбор: язык снова берётся из проекта.
 */
export interface UserPreferencesUpdate {
  language?: Language | null
  dateFormat?: DateFormat
  timeFormat?: TimeFormat
  nextTaskPrompt?: boolean
  nextTaskDays?: number
}

/** Язык без проекта и при языке проекта, которого интерфейс не знает. */
export const FALLBACK_LANGUAGE: Language = 'uk'
export const DEFAULT_DATE_FORMAT: DateFormat = 'dmy'
export const DEFAULT_TIME_FORMAT: TimeFormat = '24h'

/** Коды отказов API личных настроек. */
export type PreferencesErrorCode =
  /** Тело не той формы, неизвестное поле или значение: `details.path` — какое поле. */
  'INVALID_PREFERENCES'

/**
 * Язык пользователя, который сам язык не выбирал: язык проекта `project.default_locale`
 * (решение владельца 2026-12-04 по вопросу 4, вариант А); без проекта — FALLBACK_LANGUAGE.
 * Другое решение владельца меняет только эту функцию.
 */
export function defaultLanguage(projectLocale: string | null): Language {
  return isOneOf(LANGUAGES, projectLocale) ? projectLocale : FALLBACK_LANGUAGE
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value)
}

/** Поля тела `PUT`: название поля → проверка значения. */
const UPDATE_FIELDS: Record<keyof UserPreferencesUpdate, (value: unknown) => boolean> = {
  language: (value) => value === null || isOneOf(LANGUAGES, value),
  dateFormat: (value) => isOneOf(DATE_FORMATS, value),
  timeFormat: (value) => isOneOf(TIME_FORMATS, value),
  nextTaskPrompt: (value) => typeof value === 'boolean',
  nextTaskDays: (value) =>
    Number.isInteger(value) && Number(value) >= 0 && Number(value) <= MAX_NEXT_TASK_DAYS,
}

/** Разбор тела `PUT /api/me/preferences`: изменение или путь к полю с ошибкой. */
export type PreferencesUpdateParse =
  | { ok: true; value: UserPreferencesUpdate }
  | { ok: false; path: string }

/**
 * Тело запроса → изменение настроек. Не объект или пустой объект — путь `''`; неизвестное поле
 * или значение — путь этого поля.
 */
export function parsePreferencesUpdate(raw: unknown): PreferencesUpdateParse {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, path: '' }
  const entries = Object.entries(raw)
  if (entries.length === 0) return { ok: false, path: '' }
  for (const [key, value] of entries) {
    const valid = Object.hasOwn(UPDATE_FIELDS, key)
      ? UPDATE_FIELDS[key as keyof UserPreferencesUpdate](value)
      : false
    if (!valid) return { ok: false, path: key }
  }
  return { ok: true, value: Object.fromEntries(entries) as UserPreferencesUpdate }
}
