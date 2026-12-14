# Code story — crm-pipedrive-sync 26: Личные настройки вида из Pipedrive: колонки, сортировка, выбранный фильтр, язык и формат

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 26 · PR: - · Language: ru

## 1. Что было не так

После первичной загрузки (тикет 15) у перенесённых менеджеров в CRM нет ни их языка, ни формата дат из Pipedrive: все видят значения по умолчанию. Решение владельца по вопросу В16 (вариант а): язык и формат — всем, настройки вида (колонки, воронка канбана) — только владельцу токена, чьи настройки отдаёт `GET /v1/userSettings`; повтор не должен перезаписывать то, что пользователь уже поменял в CRM.
- Требование: [Что сделать](../issues/26-user-view-settings.md#что-сделать)

## 2. Язык и формат из языка и локали Pipedrive

Code: `apps/api/src/pipedrive-sync/view-settings.ts:175-187` · key lines: 179, 181
```ts
export function localeOf(item: Record<string, unknown>): Omit<PdUserLocale, 'id' | 'email'> {
  const code =
    (isRecord(item.language) ? languagePart(item.language.language_code) : null) ??
    languagePart(item.locale)
  const language: Language | null = code === 'uk' || code === 'ru' ? code : null
  const locale = typeof item.locale === 'string' ? item.locale.trim().replace('-', '_') : ''
  const us = locale.toLowerCase() === 'en_us'
  return {
    language,
    dateFormat: us ? 'us' : DEFAULT_DATE_FORMAT,
    timeFormat: us ? '12h' : DEFAULT_TIME_FORMAT,
  }
}
```

- Что делает: из объекта пользователя Pipedrive берёт язык (`uk` или `ru`, иначе null — действует язык проекта) и формат: `en_US` — `us` и 12 часов, любая другая локаль — `dmy` и 24 часа.
- Почему здесь: тикет называет новый файл `apps/api/src/pipedrive-sync/view-settings.ts`. Что `us` — это «English (US)» Pipedrive, записано в `packages/shared/src/preferences/index.ts`. Почему язык берётся сначала из `language.language_code`, потом из `locale` — not recorded: решено без владельца, записано в «Результат» тикета.
- Без него: менеджер с русским интерфейсом в Pipedrive видит CRM по-украински, пока сам не сменит язык.
- Требование: [Что сделать, п. 1](../issues/26-user-view-settings.md#что-сделать)
- Риски и пробелы test-ов: настоящего ответа `/v1/users` нет — поля `language` и `locale` взяты из документации; первый настоящий запуск печатает имена полей `/v1/users`.

## 3. Только пользователю без своих настроек

Code: `apps/api/src/pipedrive-sync/view-settings.ts:301-334` · key lines: 307, 312, 328
```ts
async function writePreferences(
  db: Kysely<Database>,
  users: readonly PdUserLocale[],
  result: ViewSettingsResult,
): Promise<void> {
  for (const user of users) {
    const userId = await accountId(db, user.email)
    if (userId === null) {
      result.unmatched += 1
      continue
    }
    if (
      user.language === null &&
      user.dateFormat === DEFAULT_DATE_FORMAT &&
      user.timeFormat === DEFAULT_TIME_FORMAT
    ) {
      result.preferencesDefault += 1
      continue
    }
    const inserted = await db
      .insertInto('user_preference')
      .values({
        user_id: userId,
        language: user.language,
        date_format: user.dateFormat,
        time_format: user.timeFormat,
      })
      .onConflict((oc) => oc.column('user_id').doNothing())
      .returning('user_id')
      .executeTakeFirst()
    if (inserted) result.preferencesSet += 1
    else result.preferencesKept += 1
  }
}
```

- Что делает: находит учётную запись CRM по нормализованному email (как `upsertUser` в `users.ts`) и вставляет строку `user_preference`, только если её ещё нет; всё по умолчанию — ничего не пишет.
- Почему здесь: «только если у пользователя их ещё нет» и «повтор не перезаписывает» — пункты 1 и 4 тикета; одна вставка `on conflict do nothing` держит оба и не ломается, если пользователь сохранил настройки между чтением и записью.
- Без него: повтор или запуск после того, как менеджер выбрал украинский в CRM, вернул бы язык из Pipedrive.
- Требование: [Done when](../issues/26-user-view-settings.md#done-when)
- Риски и пробелы test-ов: пользователь, который вернул всё к значениям по умолчанию, всё равно имеет строку и считается поменявшим — так и задумано; учётная запись, у которой email в Pipedrive сменили на чужой, сопоставится по новому email (тот же риск, что у `upsertUser`).

## 4. Настройки вида владельца токена — новой строкой в проекте маршрута

Code: `apps/api/src/pipedrive-sync/view-settings.ts:382-401` · key lines: 383, 391, 401
```ts
      let pipelineId: string | null = null
      if (route?.project_id === project.id && settings.pipelineId !== null) {
        pipelineId = await findLinked(trx, 'pipeline', settings.pipelineId)
        if (pipelineId === null) {
          notTransferred.add(`проект ${project.code}, воронка канбана: воронка не перенесена`)
        }
      }
      if (Object.keys(lists).length === 0 && pipelineId === null) return
      // Строка уже есть — пользователь (или прошлый запуск) настроил вид сам: не трогается.
      const inserted = await trx
        .insertInto('view_setting')
        .values({
          project_id: project.id,
          user_id: ownerId,
          deal_kanban_sort_column: DEFAULT_KANBAN_SORT.column,
          deal_kanban_sort_direction: DEFAULT_KANBAN_SORT.direction,
          deal_kanban_pipeline_id: pipelineId,
          list_columns: JSON.stringify(lists),
        })
        .onConflict((oc) => oc.columns(['project_id', 'user_id']).doNothing())
```

- Что делает: в каждом проекте-зеркале, где владелец токена — действующий участник, пишет колонки списков (ключи Pipedrive уже переведены в ключи CRM, поля-хэши — в `custom.<id>` по ссылке поля проекта) и воронку канбана — только в проекте, куда идёт маршрут этой воронки Pipedrive. Строка настроек вида уже есть — ничего не меняет и пишет об этом в «не перенесено».
- Почему здесь: пункты 2 и 4 тикета; `view_setting` живёт в проекте (RLS), поэтому запись — в `withProject` каждого проекта. Почему настройки только владельцу токена — решение владельца по В16.
- Без него: воронка, ссылка на которую по ошибке есть в чужом проекте, стала бы выбранной там; повтор перезаписал бы колонки, которые владелец поменял в CRM.
- Требование: [Что сделать, п. 2–4](../issues/26-user-view-settings.md#что-сделать)
- Риски и пробелы test-ов: имена ключей `userSettings` (`deal_list_columns` и другие в `SETTING_LISTS`, `current_pipeline_id`) — предположение, документация Pipedrive их не описывает; тест держит только наш разбор. Сортировка канбана и выбранный фильтр не переносятся.

## 5. Пробный запуск и одно место записи

Code: `apps/api/src/pipedrive-sync/view-settings.ts:444-456` · key lines: 455, 456
```ts
  const write = async (db: Kysely<Database>) => {
    await writePreferences(db, users, result)
    const ownerId = await accountId(db, normalizeEmail(me.email))
    if (ownerId === null) {
      if (Object.keys(ownerSettings.lists).length > 0 || ownerSettings.pipelineId !== null) {
        notTransferred.add('настройки вида: владелец токена не найден в CRM по email')
      }
    } else {
      await writeOwnerSettings(db, ownerId, ownerSettings, result, notTransferred)
    }
  }
  if (options.dryRun) await withDryRun(options.db, write)
  else await write(options.db)
```

- Что делает: Pipedrive читается до записи; запись идёт одной функцией, а `--dry-run` прогоняет её в транзакции, которая откатывается (`withDryRun` из `load.ts`), — итог тот же, база не меняется.
- Почему здесь: пункт 4 тикета требует `--dry-run`; `withDryRun` уже есть у `load` (тикет 15), и общий бриф волны велит строить на нём.
- Без него: проверить, что перенесётся, можно было бы только настоящей записью.
- Требование: [Done when](../issues/26-user-view-settings.md#done-when)
- Риски и пробелы test-ов: подкоманда CLI с настоящей базой не запускалась — `--dry-run` проверен на уровне модуля, CLI — разбор аргументов, переменные окружения и отказ базы до обращения к Pipedrive.

## 6. Что сознательно не меняли

- `probe.ts` (тикет 05) не менялся: его нет в «Where in code». Поля `/v1/users` и ключи `/v1/userSettings` печатает сама подкоманда `view-settings`.
- Модели настроек других эпиков (`apps/api/src/view-settings/**`, `apps/api/src/preferences/**`) только читаются: из `view-settings/routes.ts` взят `MAX_LIST_COLUMNS`.

## 7. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/view-settings.test.ts apps/api/src/cli/pipedrive-sync.test.ts` — exit 0, 24 теста.
- Мутанты: перезапись `user_preference` при конфликте, `--dry-run` без отката, без пропуска значений по умолчанию, без `ru` в языках, перезапись `view_setting` при конфликте, воронка без проверки маршрута, без условия действующего участия, поле другой сущности, повтор колонки — каждый роняет `view-settings.test.ts`.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Менеджер сбросил в CRM колонки списка сделок к значениям по умолчанию, потом `view-settings` запустили ещё раз. Вернутся ли колонки из Pipedrive?
   - Ответ: нет — строка `view_setting` у него в проекте уже есть, вставка `on conflict do nothing` её не трогает.
   - Строки: `apps/api/src/pipedrive-sync/view-settings.ts:382-401`
2. Почему у пользователя с локалью `en_GB` после запуска нет строки `user_preference`?
   - Ответ: язык не `uk`/`ru`, формат `dmy` и 24 часа — всё как по умолчанию CRM, писать нечего; строка не создаётся.
   - Строки: `apps/api/src/pipedrive-sync/view-settings.ts:301-334`
3. Ссылка на воронку Pipedrive есть в двух проектах, маршрут — в один. Где окажется выбранная воронка канбана владельца токена?
   - Ответ: только в проекте маршрута: воронка ищется лишь там, где `route.project_id` совпадает с проектом.
   - Строки: `apps/api/src/pipedrive-sync/view-settings.ts:382-401`

## 8. Что нашёл review и что осталось

> VERIFIED
>
> Проверка отчёта исполнителя (b1c07c0c): все утверждения подтвердились.
>
> Act on: ничего.
>
> Consider:
> - `view-settings.ts:176-178` — язык берётся из `language.language_code`, иначе из начала `locale`. `GET /v1/users`, по всей видимости, не отдаёт объект `language` (он есть в `/users/me`), поэтому язык менеджеров определится по региональному формату: русский интерфейс с локалью `uk_UA` даст `uk`. Числовое поле `lang` ответа `/users` не читается. Решение записано в «Результат» как «Решено без владельца»; проверить первым настоящим `view-settings --dry-run`.
> - `view-settings.ts:446` — для владельца токена язык тоже из `/users`, а не из уже полученного `/users/me`.
>
> Noted:
> - Отказ от правки `probe.ts` не оставляет невыполненным пункт «Done when»: это шаг раздела «Что сделать», а поля печатает сама подкоманда (`view-settings.ts:466-467`).
> - Изоляция: язык и формат пишутся только учётной записи с тем же email (`:307`, `:323`); настройки вида — только владельцу токена (`:395`), внутри `withProject` под RLS, только где он действующий участник (`:364-373`).
> - Пункт приёмки 16 покрыт тестами `view-settings.test.ts:204-254`; имена ключей `userSettings` — предположение, записано.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, `pnpm vitest run view-settings.test.ts cli/pipedrive-sync.test.ts` exit 0 (24), `story-check` exit 0; мутанты `:328`, `:383`, `:401`, `:179` красные.
> Не удалось проверить: настоящие ответы `/v1/users` и `/v1/userSettings` — токена нет; полный `pnpm test` локально — только CI по правилу владельца.
>
> Could not verify: полный pnpm test локально — только CI по правилу владельца.
