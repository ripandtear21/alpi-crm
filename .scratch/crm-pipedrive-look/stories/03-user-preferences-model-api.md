# Code story — crm-pipedrive-look 03: Личные настройки пользователя: язык, формат дат и чисел, формат времени — модель и API

Kind: pr · Epic: crm-pipedrive-look · Ticket: 03 · PR: - · Language: ru

## 1. Что было не так

Язык интерфейса жил только в `localStorage` браузера, а формат дат и времени не хранился нигде. Владелец решил 2026-12-04: формат даты и денег — личная настройка, по умолчанию `04.12.2026` и 24 часа; язык по умолчанию — язык проекта. Настройки должны храниться на сервере за пользователем и быть общими для всех его проектов. Таблица не принадлежит проекту, поэтому RLS проекта её не защищает: чужую строку нельзя ни прочитать, ни изменить.
- Требование: [Что сделать](../issues/03-user-preferences-model-api.md#что-сделать)

## 2. Таблица: строка на пользователя, значения проверяет база

Code: `packages/db/migrations/0047_user_preferences.ts:19-36` · key lines: 20, 21, 25, 32, 35
```ts
    create table user_preference (
      user_id text primary key references "user" (id) on delete cascade,
      language text,
      date_format text not null default 'dmy',
      time_format text not null default '24h',
      updated_at timestamptz not null default now(),
      constraint user_preference_language_values check (language in ('uk', 'ru')),
      constraint user_preference_date_format_values check (date_format in ('dmy', 'us')),
      constraint user_preference_time_format_values check (time_format in ('24h', '12h'))
    )
  `.execute(db)
  await sql`grant select on user_preference to alpi_app`.execute(db)
  await sql`
    grant insert (user_id, language, date_format, time_format) on user_preference to alpi_app
  `.execute(db)
  await sql`
    grant update (language, date_format, time_format, updated_at) on user_preference to alpi_app
  `.execute(db)
```
- Что делает: создаёт одну строку на пользователя; при удалении пользователя она удаляется каскадом. `language` null значит, что пользователь язык не выбирал. Проверки пускают только известные значения. Роль приложения читает, вставляет и меняет значения, но не может удалить строку и не может сменить `user_id`.
- Почему здесь: тикет, п. 1, задаёт столбцы, проверки в базе и отсутствие `project_id` и RLS — так же устроены `user` и `session`. Права по столбцам выбраны по образцу `view_setting` (0045).
- Без него: настройки негде хранить. Без проверок в базе неверное значение, записанное мимо API, дошло бы до клиента.
- Требование: [Что сделать](../issues/03-user-preferences-model-api.md#что-сделать), п. 1; [spec.md «Модель данных»](../spec.md#модель-данных)
- Риски и пробелы test-ов: RLS по пользователю нет: защита от чужой строки держится только на условии `user_id` в API (шаг 4). Права и проверки проверяет `packages/db/src/user-preferences.test.ts`.

## 3. Разбор тела PUT и язык по умолчанию — в общем модуле

Code: `packages/shared/src/preferences/index.ts:57-92` · key lines: 58, 67, 84, 86, 88, 89
```ts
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
```
- Что делает: `defaultLanguage` берёт язык проекта, если интерфейс его знает, иначе украинский. `parsePreferencesUpdate` принимает только три известных поля и известные им значения. `language: null` снимает выбор языка. Любое другое поле, включая `userId`, — отказ с путём этого поля.
- Почему здесь: тикет, п. 2, просит положить типы и значения в `packages/shared/src/preferences/`. П. 3 требует, чтобы другое решение владельца о языке меняло одну функцию — это `defaultLanguage`. Частичное изменение (а не замену объекта целиком) приняли на раннем обзоре: переключатель языка из тикета 04 шлёт только `language`.
- Без него: лишнее поле молча игнорировалось бы, и клиент не узнал бы, что прислал `userId` зря.
- Требование: [Что сделать](../issues/03-user-preferences-model-api.md#что-сделать), п. 2, 3
- Риски и пробелы test-ов: `Object.hasOwn` не пускает ключи прототипа (`__proto__`, `constructor`) как поля; отдельного теста на них нет. Четыре мутанта правил (неизвестное поле, `language: null`, язык проекта, пустой объект) красные в `packages/shared/src/preferences/index.test.ts`.

## 4. Язык проекта — только участнику проекта

Code: `apps/api/src/preferences/routes.ts:44-63` · key lines: 50, 51, 57, 58, 59
```ts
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
```
- Что делает: маршрут стоит вне контекста проекта, поэтому проект берётся из заголовка `X-Project-Id`. Язык проекта получает только его действующий участник. Чужой, несуществующий, неверный проект и отключённое участие дают украинский без ошибки, поэтому ответ не выдаёт, существует ли проект. Неверный id отсекается до запроса к базе.
- Почему здесь: тикет, п. 3, — «`language` по умолчанию — `project.default_locale` текущего проекта, без проекта — `uk`». Требование «только действующий участник, неверный id — до запроса к базе» поставил ранний обзор.
- Без него: без проверки участия любой пользователь узнавал бы язык чужого проекта по его id. Без проверки UUID `withProject` бросил бы ошибку, и API ответил бы 500.
- Требование: [Done when](../issues/03-user-preferences-model-api.md#done-when), п. 4
- Риски и пробелы test-ов: мутанты без условия на `user_id`, на `disabled_at` и без проверки UUID красные в `apps/api/src/preferences/preferences.test.ts`. Каждый GET без выбранного языка делает отдельную короткую транзакцию; для одного запроса на вход в приложение этого достаточно.

## 5. Чтение и запись — только своей строки

Code: `apps/api/src/preferences/routes.ts:106-143` · key lines: 115, 116, 126, 128, 133, 137, 140
```ts
  const values = {
    ...(update.language !== undefined ? { language: update.language } : {}),
    ...(update.dateFormat !== undefined ? { date_format: update.dateFormat } : {}),
    ...(update.timeFormat !== undefined ? { time_format: update.timeFormat } : {}),
  }
  // Строки нет — вставка с переданными полями (остальные — по умолчанию базы); есть — правка
  // только переданных полей. user_id — только из сессии.
  const row = await db
    .insertInto('user_preference')
    .values({ user_id: userId, ...values })
    .onConflict((oc) => oc.column('user_id').doUpdateSet({ ...values, updated_at: sql`now()` }))
    .returning(['language', 'date_format', 'time_format'])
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
```
- Что делает: id пользователя берётся только из сессии; из тела, пути и строки запроса он не читается. PUT вставляет строку или правит только переданные поля одним запросом. Неверное тело — `400 INVALID_PREFERENCES` с `details.path` в формате RFC 9457. Маршрут без отметки `apiKeyRoute`, поэтому ключ API получает 403 `API_KEY_NOT_ALLOWED` ещё в `middleware/api-key.ts`.
- Почему здесь: тикет, п. 3, — «только сессия, ключу API — 403», «неизвестное значение — 400 с `path`». Маршрут подключён в `apps/api/src/app.ts` рядом с `/me`, до `projectContext`: настройки общие для всех проектов.
- Без него: без условия на `user_id` в чтении пользователь B видел бы чужую строку — RLS здесь нет.
- Требование: [Done when](../issues/03-user-preferences-model-api.md#done-when), п. 1, 2, 3
- Риски и пробелы test-ов: мутант без `.where('user_id', '=', userId)` в `readPreferences` красный (тест «пользователь B не читает и не меняет…»). Путь `/me/preferences/<id>` своего маршрута не имеет и уходит в общий отказ `projectContext`; тест принимает любой отказ без данных A и сверяет строку A в базе.

## 6. Что сознательно не меняли

- RLS по пользователю на `user_preference` нет: так решили тикет и spec.md. Ранний обзор это подтвердил.
- Журнал действий изменения личных настроек не пишет: тикет этого не просит.
- Клиент (`apps/web`) не тронут: язык и формат на экранах — тикеты 04 и 06.

## 7. Как проверено

- `pnpm vitest run packages/shared/src/preferences/index.test.ts apps/api/src/preferences/preferences.test.ts --testTimeout 180000` — exit 0, 14 тестов.
- `pnpm vitest run packages/db/src/user-preferences.test.ts` — exit 0, 6 тестов.
- `pnpm vitest run packages/db/src/project-isolation.test.ts` — 54 зелёные; два теста упали по таймауту 30 с под нагрузкой машины. Отдельно с `--testTimeout 180000` — exit 0.
- `gate fast` — exit 0, `[gate] green`. Восемь мутантов правил тикета красные.

## Проверить себя

1. Почему пользователь, который не состоит в проекте, получает украинский, а не 403?
   - Ответ: проект для этого маршрута необязателен, а одинаковый ответ на чужой и несуществующий проект не выдаёт, существует ли проект и какой у него язык.
   - Строки: `apps/api/src/preferences/routes.ts:50-62`
2. Что защищает строку пользователя A от пользователя B, если на таблице нет RLS?
   - Ответ: каждый запрос берёт `user_id` только из сессии, а `userId` в теле отклоняется как неизвестное поле; роль приложения к тому же не может сменить `user_id` существующей строки.
   - Строки: `apps/api/src/preferences/routes.ts:113-116`
3. Что произойдёт с языком пользователя, который сохранил только формат даты?
   - Ответ: `language` остаётся null, и язык по-прежнему берётся из текущего проекта: PUT меняет только переданные поля.
   - Строки: `apps/api/src/preferences/routes.ts:106-110`

## 8. Что нашёл review и что осталось

> VERIFIED (da3c159)
>
> Линза «отчёт исполнителя» + права пользователя. Подтверждено:
> - Миграция 0047 свободна и обратима (откат проверяют user-preferences.test.ts и project-isolation.test.ts); schema.ts:1298-1307 совпадает; права роли приложения по столбцам, как в 0045.
> - API: неизвестный язык/формат, лишние поля (userId, __proto__), пустое тело, массив, не-JSON → 400 INVALID_PREFERENCES; CHECK в базе дублирует.
> - /me/preferences за apiKeyAuth и sessionGuard: без сессии 401, ключ API 403.
> - user_id только из сессии; чужую строку не прочитать и не изменить; RLS не нужен (нет project_id). Язык проекта по умолчанию — только для участника, иначе uk, существование чужого проекта не раскрывается.
> - Мутант «неизвестное поле» повторён — тест красный.
> Gate fast EXIT=0; vitest 20/20; project-isolation 56/56 (с увеличенным hookTimeout из-за нагрузки); story-check EXIT=0; CI зелёный.
> Не проверено: полный test/e2e локально (правило проекта), полагаюсь на CI.
> Тикет с Risk: high — дальше расширенное ревью (MAX-REVIEW).
>
> Не проверено: полные pnpm test и pnpm e2e локально (правило проекта), полагаюсь на CI run 47529989578. Раздел «Результат» тикета пуст.
