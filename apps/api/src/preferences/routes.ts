import type { Database } from '@alpi/db'
import type { Language, UserPreferences, UserPreferencesUpdate } from '@alpi/shared'
import { Hono } from 'hono'
import type { Kysely } from 'kysely'
import type { AccessEnv } from '../auth/access-guard.ts'

// Личные настройки пользователя (тикет crm-pipedrive-look/03): `/me/preferences` (снаружи —
// /api/me/preferences). Язык интерфейса, формат дат и чисел, формат времени — за пользователем,
// общие для всех его проектов (таблица user_preference, migrations/0047_user_preferences.ts).
//
// - GET / — действующие настройки `{ language, dateFormat, timeFormat }`; строки нет — значения
//   по умолчанию (packages/shared/src/preferences). Язык, который пользователь не выбирал, —
//   язык текущего проекта: заголовок X-Project-Id, если пользователь — действующий участник
//   этого проекта; иначе украинский (defaultLanguage).
// - PUT / { language?, dateFormat?, timeFormat? } — изменить переданные поля, остальные
//   остаются; `language: null` — снова язык проекта. Не объект, пустой объект, неизвестное поле
//   или значение — 400 INVALID_PREFERENCES с `details.path`. Ответ — действующие настройки.
// - Вне контекста проекта: таблица без project_id и RLS, «только своя строка» держит условие
//   `user_id = пользователь сессии` в каждом запросе. user_id клиент не передаёт: поле `userId`
//   в теле — неизвестное поле, 400.
// - Только по сессии: маршрутов с отметкой apiKeyRoute здесь нет, ключ API получает 403
//   API_KEY_NOT_ALLOWED (middleware/api-key.ts).

/**
 * Язык по умолчанию пользователя `userId` в проекте `projectId` (заголовок X-Project-Id или
 * undefined): язык проекта, если пользователь — его действующий участник; иначе — как без
 * проекта. Ответ не выдаёт, существует ли чужой проект.
 */
export async function projectDefaultLanguage(
  db: Kysely<Database>,
  userId: string,
  projectId: string | undefined,
): Promise<Language> {
  void db
  void userId
  void projectId
  throw new Error('not implemented')
}

/** Действующие настройки пользователя `userId`; строки нет — значения по умолчанию. */
export async function readPreferences(
  db: Kysely<Database>,
  userId: string,
  projectId: string | undefined,
): Promise<UserPreferences> {
  void db
  void userId
  void projectId
  throw new Error('not implemented')
}

/** Сохранить изменение `update` настроек пользователя `userId`; ответ — действующие настройки. */
export async function savePreferences(
  db: Kysely<Database>,
  userId: string,
  projectId: string | undefined,
  update: UserPreferencesUpdate,
): Promise<UserPreferences> {
  void db
  void userId
  void projectId
  void update
  throw new Error('not implemented')
}

/** Маршруты личных настроек: `/me/preferences`, только по сессии, вне контекста проекта. */
export function preferencesRoutes(db: Kysely<Database>) {
  void db
  return new Hono<AccessEnv>()
    .get('/', () => {
      throw new Error('not implemented')
    })
    .put('/', () => {
      throw new Error('not implemented')
    })
}
