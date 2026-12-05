# Code story — crm-filters 40: Звёздочка у «Усі» во «Власники»

Kind: pr · Epic: crm-filters · Ticket: 40 · PR: - · Language: ru

## 1. Что было не так

Во вкладке «Власники» меню «Фільтр» звёздочка была у «Я», людей и команд, но не у «Усі»: «Обране» в базе и API знало только фильтр, человека и команду. Решение владельца 2026-12-05: «звёздочка у „Усі“ во „Власники“ — добавить, как в Pipedrive». Нужно: запись «Обране» вида `all` без ссылок, одна на пользователя в проекте; `PUT` и `DELETE` для неё; список «Обране» с ней; в меню — звёздочка у «Усі» и строка «Усі» во «Обране», выбор которой — как выбор «Усі».
- Требование: [Что сделать](../issues/40-favorite-all-owners.md#что-сделать)

## 2. Вид all в базе — без цели

Code: `packages/db/migrations/0049_filter_favorite_all.ts:20-39` · key lines: 28, 37
```ts
/** Проверка «по виду ровно одна цель»; `withAll` — вид all без целей. */
const target = (withAll: boolean) => sql`
  (kind = 'filter' and saved_filter_id is not null
    and num_nonnulls(target_user_id, team_id) = 0)
  or (kind = 'user' and target_user_id is not null
    and num_nonnulls(saved_filter_id, team_id) = 0)
  or (kind = 'team' and team_id is not null
    and num_nonnulls(saved_filter_id, target_user_id) = 0)
  ${withAll ? sql`or (kind = 'all' and num_nonnulls(saved_filter_id, target_user_id, team_id) = 0)` : sql``}
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table filter_favorite
      drop constraint filter_favorite_kind_values,
      drop constraint filter_favorite_target,
      add constraint filter_favorite_kind_values check (kind in (${literals(KINDS)})),
      add constraint filter_favorite_target check (${target(true)})
  `.execute(db)
}
```
- Что делает: пускает `kind = 'all'` и требует, чтобы у такой строки не было ни фильтра, ни человека, ни команды. Прежние три вида проверяются как в `0039_saved_filter_model`. Вторую строку `all` того же пользователя отклоняет уже существующая уникальность `filter_favorite_target_once`: она `nulls not distinct`, а пустые ссылки у всех строк `all` равны — новой уникальности не нужно. Откат удаляет строки `all` (прежняя схема их не вмещает) и возвращает прежние проверки.
- Почему здесь: тикет просит миграцию с проверкой `kind` и уникальностью; номер 0049 — следующий после 0048 в `main`. Типы — `packages/db/src/schema.ts` и `FILTER_FAVORITE_KINDS` в `packages/shared/src/saved-filters`.
- Без него: вставка `all` падает на `filter_favorite_kind_values`.
- Требование: [Что сделать](../issues/40-favorite-all-owners.md#что-сделать), п. 1; [Done when](../issues/40-favorite-all-owners.md#done-when), п. 1
- Риски и пробелы test-ов: новый `packages/db/src/filter-favorite-all.test.ts` — запись без ссылок, отказ со ссылкой, отказ второй записи, откат и повторное применение. Изоляция проектов — строка `all` добавлена в мир `project-isolation.test.ts`. Мутанты «all со ссылками», «без all в списке видов», «откат без удаления» — красные.

## 3. API: отметка «Усі» в списке, `PUT` и `DELETE /all`

Code: `apps/api/src/saved-filters/routes.ts:308-355` · key lines: 322, 336, 339, 351
```ts
      const all = await db
        .selectFrom('filter_favorite')
        .select('id')
        .where('user_id', '=', userId)
        .where('kind', '=', 'all')
        .executeTakeFirst()
      return c.json<FilterFavoritesResponse>({
        filters,
        // Человек вне «Власники» (охват сузился, участие отключено) не отдаётся.
        users: users.flatMap(({ target_user_id: id }) => {
          const name = id === null ? undefined : owners.get(id)
          return id === null || name === undefined ? [] : [{ id, name }]
        }),
        teams,
        all: all !== undefined,
      })
    }),
  )
  app.put(
    '/all',
    handle(async (req, c) => {
      const userId = userOf(req)
      await c
        .get('db')
        .insertInto('filter_favorite')
        .values({
          project_id: c.get('projectId'),
          user_id: userId,
          kind: 'all',
          sort: nextSort('filter_favorite', userId),
        })
        .onConflict((oc) => oc.constraint('filter_favorite_target_once').doNothing())
        .execute()
      return c.body(null, 204)
    }),
  )
  app.delete(
    '/all',
    handle(async (req, c) => {
      await c
        .get('db')
        .deleteFrom('filter_favorite')
        .where('user_id', '=', userOf(req))
        .where('kind', '=', 'all')
        .execute()
      return c.body(null, 204)
    }),
  )
```
- Что делает: `GET /v1/filter-favorites?type=` отдаёт новое поле `all: boolean`. `PUT /v1/filter-favorites/all` ставит отметку (повтор — 204 без второй строки), `DELETE` снимает только её. От `type` отметка не зависит — как и человек во «Обране». Ключу API маршруты закрыты, как прочие маршруты «Обране»: у них нет `apiKeyRoute`, ответ — `403 API_KEY_NOT_ALLOWED`.
- Почему здесь: тикет просит `PUT` и `DELETE` «по образцу `PUT /v1/filter-favorites/users/:userId`» в `routes.ts`. Проверки цели нет: у «Усі» нет цели, которую можно не видеть.
- Без него: меню некуда отправить звёздочку и неоткуда узнать, стоит ли она.
- Требование: [Что сделать](../issues/40-favorite-all-owners.md#что-сделать), п. 2; [Done when](../issues/40-favorite-all-owners.md#done-when), п. 2
- Риски и пробелы test-ов: тест «Усі» в `favorites.test.ts` — поставить, повтор, снять, своя у каждого пользователя и проекта, `403` ключу, снятие не трогает остальное «Обране». Мутанты «инверсия `all`», «без `onConflict`», «`DELETE` без условия `kind`» — красные. `openapi.ts` не менялся: маршруты «Обране» в описании OpenAPI не описаны.

## 4. Меню: звёздочка у «Усі» и строка во «Обране»

Code: `apps/web/src/components/filter-menu/filter-menu.tsx:270-297` · key lines: 276, 293
```tsx
  // «Усі» — своя запись «Обране» без цели (тикет crm-filters/40, «как в Pipedrive»); выбор — «Усі».
  const allRow: Row = {
    key: 'all',
    name: t('menu.allOwners'),
    selection: { kind: 'all' },
    checked: selection.kind === 'all',
    actions: [starAction({ kind: 'all' }, t('menu.allOwners'), favoriteAll)],
  }
  const fixedRows: Row[] = [allRow, meRow]
  // Во «Обране» сам пользователь — строка «Я» первой среди людей, остальные — по алфавиту.
  const favoriteUserRows = [
    ...(favoriteUsers.has(userId) ? [meRow] : []),
    ...byName(favorites.data?.users ?? [])
      .filter((user) => user.id !== userId)
      .map(userRow),
  ]

  const sections: Record<TabId, { title?: string; rows: Row[] }[]> = {
    favorites: [
      {
        rows: [
          ...(favorites.data?.filters ?? []).map(filterRow),
          // «Усі» — строка вкладки «Власники»: в меню без неё (контакты, организации) её нет.
          ...(owners && favoriteAll ? [allRow] : []),
          ...byName(favorites.data?.teams ?? []).map(teamRow),
          ...favoriteUserRows,
        ],
      },
```
- Что делает: строка «Усі» получает ту же звёздочку, что «Я», — `FavoriteRef` `{ kind: 'all' }`, которую API-клиент `filter-menu-api.ts` шлёт на `/filter-favorites/all`. Во «Обране» та же строка `allRow` стоит после фильтров и перед командами; её выбор — `{ kind: 'all' }`, как во «Власники». У меню без «Власники» (контакты, организации) строки нет, хотя отметка общая на проект.
- Почему здесь: тикет называет `filter-menu.tsx` и образец «Я» из тикета 38. Порядок во «Обране» (перед командами, как во «Власники») — решение этой ветки; в тикете не записан.
- Без него: звёздочки у «Усі» нет, а отметка из API нигде не видна.
- Требование: [Что сделать](../issues/40-favorite-all-owners.md#что-сделать), п. 3; [Done when](../issues/40-favorite-all-owners.md#done-when), п. 3
- Риски и пробелы test-ов: два теста в `filter-menu.test.tsx` — звёздочка, «Обране», выбор, снятие; у контактов строки нет. Подставной API (`fake-filter-menu-api.ts`) теперь знает `all`. Мутанты «без звёздочки» и «строка без проверки `owners`» — красные. Перевод не понадобился: подпись звёздочки — общая `menu.favorite` с именем «Усі».

## 5. Что сознательно не меняли

- Отметка «Усі» одна на пользователя в проекте, не своя у каждого `type` (сделки, задачи): так требует тикет («у пользователя в проекте не больше одной такой записи»), и так же устроен человек во «Обране».
- `apps/api/src/saved-filters/openapi.ts`, `service.ts`, `store.ts` не менялись: маршруты «Обране» описаны вне OpenAPI, а новой логики видимости нет.
- Порядок «Усі» среди прочего «Обране» по `sort` не учитывается: меню и раньше раскладывало «Обране» группами (фильтры, команды, люди).

## 6. Как проверено

- `pnpm vitest run packages/db/src/filter-favorite-all.test.ts packages/db/src/project-isolation.test.ts --testTimeout=180000` — exit 0 (60 тестов).
- `pnpm vitest run apps/api/src/saved-filters/favorites.test.ts apps/api/src/saved-filters/api-key.test.ts --testTimeout=60000` — exit 0 (18 тестов).
- `pnpm vitest run apps/web/src/components/filter-menu/filter-menu.test.tsx --testTimeout=60000` — exit 0 (19 тестов); вся папка `filter-menu/` и `tasks-page.test.tsx` — exit 0.
- `gate fast` (lint и typecheck) — exit 0. Восемь мутантов правил тикета — все красные.

## Проверить себя

1. Почему миграция не добавляет новую уникальность для «не больше одной записи all у пользователя»?
   - Ответ: прежняя `filter_favorite_target_once` — `nulls not distinct`, а у всех строк `all` ссылки пустые, значит две такие строки одного пользователя совпадают по ключу.
   - Строки: `packages/db/migrations/0049_filter_favorite_all.ts:28`
2. Почему повторный `PUT /v1/filter-favorites/all` отвечает 204, а не ошибкой базы?
   - Ответ: вставка с `onConflict` по `filter_favorite_target_once` и `doNothing()` — вторая строка не пишется, отказа нет.
   - Строки: `apps/api/src/saved-filters/routes.ts:339`
3. Отметка «Усі» стоит, но в «Обране» меню контактов её нет. Почему?
   - Ответ: строка «Усі» добавляется во «Обране» только при `owners`, а у контактов и организаций вкладки «Власники» нет.
   - Строки: `apps/web/src/components/filter-menu/filter-menu.tsx:293`

## 7. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] packages/db/migrations/0049_filter_favorite_all.ts:17 — в отчёте ссылка на пустую строку, вид `all` добавляется на :16; по сути верно.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 69624
>
> Не проверено: скриншоты меню в светлой и тёмной теме (стенд требует полной сборки; пункты «Done when» скриншотов не требуют); gate локально.

Code: `packages/db/migrations/0049_filter_favorite_all.ts:17-17` · key lines: 17

```ts

```
