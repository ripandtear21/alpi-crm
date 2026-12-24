import { type Database, withProject } from '@alpi/db'
import {
  DATE_FORMATS,
  DEFAULT_DATE_FORMAT,
  DEFAULT_NEXT_TASK_DAYS,
  DEFAULT_TIME_FORMAT,
  defaultLanguage,
  LANGUAGES,
  type Language,
  PROJECT_HEADER,
  type PreferencesErrorCode,
  parsePreferencesUpdate,
  TIME_FORMATS,
  type UserPreferences,
  type UserPreferencesUpdate,
} from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, type Selectable, sql } from 'kysely'
import type { AccessEnv } from '../auth/access-guard.ts'
import { UUID } from '../contacts/http.ts'
import { problem } from '../http/problem.ts'

// Личные настройки пользователя (тикет crm-pipedrive-look/03): `/me/preferences` (снаружи —
// /api/me/preferences). Язык интерфейса, формат дат и чисел, формат времени, окно следующей задачи и
// срок в нём (тикет crm-tasks/20) — за пользователем, общие для всех его проектов (таблица
// user_preference, migrations/0047_user_preferences.ts и 0091_next_task_window.ts).
//
// - GET / — действующие настройки `{ language, dateFormat, timeFormat, nextTaskPrompt,
//   nextTaskDays }`; строки нет — значения по умолчанию (packages/shared/src/preferences). Язык,
//   который пользователь не выбирал, — язык текущего проекта: заголовок X-Project-Id, если
//   пользователь — действующий участник этого проекта; иначе украинский (defaultLanguage).
// - PUT / — изменить переданные поля, остальные остаются; `language: null` — снова язык проекта. Не объект, пустой объект, неизвестное поле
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
  // Неверный id — как без проекта, до любого запроса к базе (withProject отказал бы ошибкой).
  if (projectId === undefined || !UUID.test(projectId)) return defaultLanguage(null)
  const row = await withProject(db, projectId, (trx) =>
    trx
      .selectFrom('project_member as m')
      .innerJoin('project as p', 'p.id', 'm.project_id')
      .select('p.default_locale')
      // project_id в условии — вторая линия рядом с политикой RLS, как в projectContext.
      .where('m.project_id', '=', projectId)
      .where('m.user_id', '=', userId)
      .where('m.disabled_at', 'is', null)
      .executeTakeFirst(),
  )
  return defaultLanguage(row?.default_locale ?? null)
}

/** Значение `value`, если оно из списка `values`; иначе undefined. */
function known<T extends string>(values: readonly T[], value: string | null | undefined) {
  return (values as readonly unknown[]).includes(value) ? (value as T) : undefined
}

const COLUMNS = [
  'language',
  'date_format',
  'time_format',
  'next_task_prompt',
  'next_task_days',
] as const

/** Строка базы → действующие настройки; значение, которого API не знает, — как по умолчанию. */
async function preferencesOf(
  db: Kysely<Database>,
  userId: string,
  projectId: string | undefined,
  row: Pick<Selectable<Database['user_preference']>, (typeof COLUMNS)[number]> | undefined,
): Promise<UserPreferences> {
  return {
    language:
      known(LANGUAGES, row?.language) ?? (await projectDefaultLanguage(db, userId, projectId)),
    dateFormat: known(DATE_FORMATS, row?.date_format) ?? DEFAULT_DATE_FORMAT,
    timeFormat: known(TIME_FORMATS, row?.time_format) ?? DEFAULT_TIME_FORMAT,
    nextTaskPrompt: row?.next_task_prompt ?? true,
    nextTaskDays: row?.next_task_days ?? DEFAULT_NEXT_TASK_DAYS,
  }
}

/** Действующие настройки пользователя `userId`; строки нет — значения по умолчанию. */
export async function readPreferences(
  db: Kysely<Database>,
  userId: string,
  projectId: string | undefined,
): Promise<UserPreferences> {
  const row = await db
    .selectFrom('user_preference')
    .select(COLUMNS)
    .where('user_id', '=', userId)
    .executeTakeFirst()
  return preferencesOf(db, userId, projectId, row)
}

/** Сохранить изменение `update` настроек пользователя `userId`; ответ — действующие настройки. */
export async function savePreferences(
  db: Kysely<Database>,
  userId: string,
  projectId: string | undefined,
  update: UserPreferencesUpdate,
): Promise<UserPreferences> {
  const values = {
    ...(update.language !== undefined ? { language: update.language } : {}),
    ...(update.dateFormat !== undefined ? { date_format: update.dateFormat } : {}),
    ...(update.timeFormat !== undefined ? { time_format: update.timeFormat } : {}),
    ...(update.nextTaskPrompt !== undefined ? { next_task_prompt: update.nextTaskPrompt } : {}),
    ...(update.nextTaskDays !== undefined ? { next_task_days: update.nextTaskDays } : {}),
  }
  // Строки нет — вставка с переданными полями (остальные — по умолчанию базы); есть — правка
  // только переданных полей. user_id — только из сессии.
  const row = await db
    .insertInto('user_preference')
    .values({ user_id: userId, ...values })
    .onConflict((oc) => oc.column('user_id').doUpdateSet({ ...values, updated_at: sql`now()` }))
    .returning(COLUMNS)
    .executeTakeFirstOrThrow()
  return preferencesOf(db, userId, projectId, row)
}

/** Маршруты личных настроек: `/me/preferences`, только по сессии, вне контекста проекта. */
export function preferencesRoutes(db: Kysely<Database>) {
  return new Hono<AccessEnv>()
    .get('/', async (c) => {
      const { user } = c.get('session')
      return c.json<UserPreferences>(
        await readPreferences(db, user.id, c.req.header(PROJECT_HEADER)),
      )
    })
    .put('/', async (c) => {
      const { user } = c.get('session')
      const body = (await c.req.json().catch(() => null)) as unknown
      const update = parsePreferencesUpdate(body)
      if (!update.ok) {
        const code: PreferencesErrorCode = 'INVALID_PREFERENCES'
        return problem(c, 400, code, { details: { path: update.path } })
      }
      return c.json<UserPreferences>(
        await savePreferences(db, user.id, c.req.header(PROJECT_HEADER), update.value),
      )
    })
}
