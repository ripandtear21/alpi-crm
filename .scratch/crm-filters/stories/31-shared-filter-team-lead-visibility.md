# Code story — crm-filters 31: Тимлид сохраняет общий фильтр из интерфейса, «Моя команда» в форме, администратор видит фильтры всех команд

Kind: pr · Epic: crm-filters · Ticket: 31 · PR: - · Language: ru

## 1. Что было не так

На ручной приёмке тимлид с правом «общие фильтры» (`shared_filters`) открыл стартовый фильтр «Усі відкриті без задач» (видимость «Увесь проєкт», `project`), нажал «Зберегти» без изменений и получил «Не вдалося зберегти фільтр.»: `PATCH /v1/filters/:id` → `403`. Форма всегда шлёт видимость, а сервер проверял право на `project` даже тогда, когда видимость не менялась. «Моя команда» в форме тимлида не было: клиент предлагал её по списку команд проекта, а этот список менеджеру и тимлиду не отдаётся (`403`). Отдельно владелец решил («в», 2026-12-05): администратор видит фильтры всех команд, чужие личные скрыты.
- Требование: [Что сделать](../issues/31-shared-filter-team-lead-visibility.md#что-сделать)

## 2. PATCH: прежняя видимость — не изменение

Code: `apps/api/src/saved-filters/service.ts:294-301` · key lines: 298, 299, 300
```ts
  // Видимость и команда, совпадающие с сохранёнными, — не изменение: права на них не
  // проверяются, запрос идёт по canEditFilter (тикет crm-filters/31: форма «Зберегти» шлёт
  // видимость всегда, и тимлид с «общими фильтрами» иначе получал 403 на фильтре project).
  // Команда не названа — остаётся прежней.
  const sameTeam = input.teamId === undefined || input.teamId.toLowerCase() === row.team_id
  const unchanged = visibility === row.visibility && sameTeam
  if (!unchanged && (input.visibility !== undefined || input.teamId !== undefined)) {
    const teamId = await placement(req, visibility, input.teamId)
```
- Что делает: если видимость в теле равна сохранённой, а команда не названа или та же, `placement()` (проверка права на видимость) не вызывается. Право менять сам фильтр уже проверил `canEditFilter` в `writableFilter`. Смена видимости проверяется, как раньше.
- Почему здесь: тикет называет `service.ts:293-296` причиной и требует «видимость и команда, совпадающие с сохранёнными, — не изменение». Прежняя проверка `keepTeam` покрывала только `team` без `teamId`; новая заменяет её и для `project`, и для `personal`.
- Без него: тимлид не может сохранить из формы ни один фильтр `project`, даже если меняет только название.
- Требование: [Что сделать](../issues/31-shared-filter-team-lead-visibility.md#что-сделать), п. 1; [Done when](../issues/31-shared-filter-team-lead-visibility.md#done-when), п. 1
- Риски и пробелы test-ов: `project` с `teamId` в теле — не «прежняя видимость» и по-прежнему `400` (проверено в `starter.test.ts`). Мутанты «`unchanged` всегда false» и «`sameTeam` всегда true» красные в `starter.test.ts`.

## 3. Администратор видит командные фильтры всех команд

Code: `apps/api/src/saved-filters/store.ts:115-126` · key lines: 120, 121, 125
```ts
function visibleTo(eb: ExpressionBuilder<Database, 'saved_filter'>, viewer: SavedFilterViewer) {
  if (viewer.type === 'api_key') {
    return eb.or([eb('visibility', '=', 'project'), eb('api_key_id', '=', viewer.apiKeyId)])
  }
  // Администратор — team любой команды проекта (проект ограничила row-level security).
  const ofTeam = viewer.isAdmin
    ? [eb('visibility', '=', 'team')]
    : viewer.teamId === null
      ? []
      : [eb.and([eb('visibility', '=', 'team'), eb('team_id', '=', viewer.teamId)])]
  return eb.or([eb('visibility', '=', 'project'), eb('owner_id', '=', viewer.userId), ...ofTeam])
}
```
- Что делает: пользователю-администратору проекта видны все фильтры `team`; `personal` — только свои (`owner_id`), личные фильтры ключей (`api_key_id`) ему не видны. Признак `isAdmin` `savedFilterViewer` читает из роли участника (`role.is_admin`) тем же запросом, что и команду. Ветка ключа API не менялась.
- Почему здесь: тикет просит менять `visibleTo` и `SavedFilterViewer`; через `findVisibleFilter` то же правило действует для `filter_id` в `/v1/deals`, `/v1/contacts`, `/v1/organizations`, `/v1/tasks` (`apps/api/src/contacts/list.ts` вызывает `savedFilterViewer` сам и не менялся).
- Без него: администратор без команды получает `404` на командные фильтры, хотя `canEditFilter` разрешает ему любой.
- Требование: [Что сделать](../issues/31-shared-filter-team-lead-visibility.md#что-сделать), п. 3; [Done when](../issues/31-shared-filter-team-lead-visibility.md#done-when), п. 2
- Риски и пробелы test-ов: охват сделок `filter_id` не расширяет — условия фильтра складываются с охватом роли (не менялось). `filter_id` проверен на `/v1/deals`; контакты, организации и задачи идут через ту же `findVisibleFilter` и отдельного теста здесь нет. Мутанты «ветка администратора выключена» и «администратор видит и чужие `personal`» красные в `filters.test.ts`.

## 4. Своя команда в `GET /project/access`

Code: `apps/api/src/projects/projects.ts:104-116` · key lines: 106, 114
```ts
        // Команда пользователя в этом проекте (project_member под row-level security): форма
        // сохранения фильтра предлагает по ней «Моя команда» (тикет crm-filters/31).
        const member = await c
          .get('db')
          .selectFrom('project_member')
          .select('team_id')
          .where('user_id', '=', userId)
          .executeTakeFirst()
        return c.json<ProjectAccess>({
          userId,
          teamId: member?.team_id ?? null,
          permissions: access.permissions,
        })
```
- Что делает: ответ несёт `teamId` пользователя в текущем проекте или `null`. Строку участия ограничивает проектом row-level security транзакции запроса. Тип `ProjectAccess` в `packages/shared/src/index.ts` получил поле `teamId`.
- Почему здесь: тикет называет ответ `/access` (`projects.ts:99`) и тип `ProjectAccess`.
- Без него: клиент не знает свою команду и не может честно предложить «Моя команда».
- Требование: [Что сделать](../issues/31-shared-filter-team-lead-visibility.md#что-сделать), п. 2; [Done when](../issues/31-shared-filter-team-lead-visibility.md#done-when), п. 3
- Риски и пробелы test-ов: тест проверяет, что в проекте B у того же пользователя `null`, хотя в A у него есть команда. Мутант «всегда `null`» красный в `projects.test.ts`.

## 5. «Моя команда» по своей команде

Code: `apps/web/src/components/filter-menu/selection.ts:97-107` · key lines: 99, 104
```ts
export function allowedVisibilities(
  permissions: RolePermissions,
  teamId: string | null,
): SavedFilterVisibility[] {
  if (!hasStandalone(permissions, 'shared_filters')) return ['personal']
  return [
    'personal',
    ...(teamId !== null ? (['team'] as const) : []),
    ...(permissions.scopes.deals.read === 'all' ? (['project'] as const) : []),
  ]
}
```
- Что делает: «Моя команда» есть только с «общими фильтрами» и своей командой. Списки сделок, канбан и «Задачі» передают `access.data.teamId` вместо признака «в проекте есть команды» — по одной строке вызова.
- Почему здесь: тикет называет `allowedVisibilities` и три вызова. «Увесь проєкт» у тимлида в форме стартового фильтра остаётся: форма добавляет текущую видимость фильтра (`save-filter-form.tsx`), а после п. 2 сервер её принимает.
- Без него: тимлид не видит «Моя команда», а пользователь без команды видит её и получает `422 NO_TEAM`.
- Требование: [Что сделать](../issues/31-shared-filter-team-lead-visibility.md#что-сделать), п. 2; [Done when](../issues/31-shared-filter-team-lead-visibility.md#done-when), п. 4
- Риски и пробелы test-ов: на канбане и в «Задачі» форма не проверяется отдельным тестом — тот же вызов функции, что в списке. Мутант «команда не важна» красный в `selection.test.ts`.

## 6. Подставной API отвечает, как сервер после п. 2

Code: `apps/web/src/components/filter-menu/fake-filter-menu-api.ts:198-205` · key lines: 201, 202, 203
```ts
  // Как API (apps/api/src/saved-filters/service.ts): видимость не из `visibilities` — 403 при
  // создании и при смене; прежняя видимость в PATCH — не смена (тикет crm-filters/31).
  const checkVisibility = (visibility: SavedFilterVisibility | undefined, current?: string) => {
    if (visibility === undefined || visibility === current) return
    if (!fake.visibilities.includes(visibility)) {
      throw new FilterMenuApiError(403, 'PERMISSION_DENIED')
    }
  }
```
- Что делает: тест задаёт подставному API разрешённые видимости (`visibilities`). Создание или смена на другую видимость — `403`, прежняя видимость в `PATCH` проходит; фильтр без `canEdit` — `403`. Экранный тест `list-menu.test.tsx` сохраняет стартовый фильтр тимлидом из редактора и проверяет, что ошибки нет, а `PATCH` нёс `visibility: "project"`.
- Почему здесь: п. 4 Done when — «фейковый API отвечает, как сервер после п. 1».
- Без него: экранный тест прошёл бы и при сервере, который отвечает `403` на прежнюю видимость: подставной принимал всё.
- Требование: [Done when](../issues/31-shared-filter-team-lead-visibility.md#done-when), п. 4
- Риски и пробелы test-ов: по умолчанию разрешены все видимости — прежние тесты экранов не меняются.

## 7. Что сознательно не меняли

- Форма «Зберегти» по-прежнему шлёт видимость всегда (тикет решает это на сервере, п. 1).
- Ключ API видит только `project` и свои фильтры, даже с ролью администратора (тест в `api-key.test.ts`).
- В меню у командного фильтра — подпись «Моя команда» и название команды из справочника «Власники» с подсказкой «Команда «…»». Если команды в справочнике нет, видна только «Моя команда».

## 8. Как проверено

- `pnpm vitest run --testTimeout=60000 --hookTimeout=400000 apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/starter.test.ts apps/api/src/saved-filters/api-key.test.ts apps/api/src/projects/projects.test.ts` — exit 0.
- `pnpm vitest run --testTimeout=60000 apps/web/src/components/filter-menu/selection.test.ts apps/web/src/components/filter-menu/filter-menu.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx` — exit 0; экраны на изменённых подставных API (`lists.test.tsx`, `kanban-page.test.tsx`, `tasks-page.test.tsx`, `filter-editor.test.tsx`, `quick-conditions.test.tsx`, `pinned-filters.test.tsx`) — exit 0.
- `gate fast` (lint и typecheck) — exit 0. Шесть мутантов правил тикета — все красные.

## Проверить себя

1. Почему тимлид всё ещё не может перевести свой личный фильтр в «Увесь проєкт», хотя PATCH стартового с `visibility: "project"` теперь проходит?
   - Ответ: пропуск проверки срабатывает, только когда видимость равна сохранённой; у личного фильтра она другая, и `placement()` требует «общие фильтры» и охват сделок «все».
   - Строки: `apps/api/src/saved-filters/service.ts:299-301`
2. Почему администратор не видит личный фильтр ключа API, хотя видит фильтры всех команд?
   - Ответ: для администратора добавлено только условие `visibility = 'team'`; личные остаются по `owner_id` — только свои, а у фильтра ключа `owner_id` пуст.
   - Строки: `apps/api/src/saved-filters/store.ts:120-125`
3. Откуда клиент теперь знает, предлагать ли «Моя команда», и почему не по списку команд?
   - Ответ: из `teamId` ответа `GET /project/access`; список команд `GET /v1/teams` менеджеру и тимлиду отвечает `403`, и признак «в проекте есть команды» не говорит о своей команде.
   - Строки: `apps/api/src/projects/projects.ts:114`

## 9. Что нашёл review и что осталось

> VERIFIED (526753e)
>
> Линза: правильность и права доступа. Находок нет.
> - PATCH: ветка `unchanged` (service.ts:297-299) пропускает проверку видимости только при неизменных видимости и команде — то же, что PATCH без этих полей. До неё стоит `writableFilter` → `canEditFilter` (service.ts:253, store.ts:202-217): чужой фильтр не-администратору закрыт, общий — только с «общими фильтрами». Снятая `keepTeam` покрыта `sameTeam`; смена команды или видимости идёт через `placement` → `teamFor` (чужая команда — `sharesWithProject`, team без команды — 422, teamId при project/personal — 400). Мутант `unchanged = false` → тест «тимлид сохраняет стартовый из формы» красный.
> - Администратор (роль текущего проекта, store.ts:100-104) видит `team` всех команд (store.ts:115-126); чужие личные отсекает `owner_id`. Ветка ключа API не менялась. `filter_id` во всех четырёх списках идёт через `findVisibleFilter`.
> - `/access` teamId — из `project_member` под RLS; тест «команда из другого проекта → null» есть.
> - Веб: `allowedVisibilities(teamId)` (selection.ts:98-106) — «Моя команда» только со своей командой; форма не шлёт teamId, текущая видимость остаётся в выборе (save-filter-form.tsx:50-52). `menu.teamName` в uk и ru.
> - Evidence на f607bcf — предок HEAD; в «Where in code» только буквальные пути.
>
> API vitest saved-filters + projects: 5 файлов EXIT=0 с первого раза, filters.test.ts — сбой beforeAll под нагрузкой ~20, повтор EXIT=0 (12 тестов). Веб filter-menu + list-menu EXIT=0 (7 файлов, 75 тестов). CI зелёный.
> Вне диффа (было и раньше): закреплённые/избранные сверяются с `listVisibleFilters`, обрезанным до 500 (routes.ts:279-281, :414); администратор теперь видит больше фильтров — при >500 видимых поздние по алфавиту закреплённые пропадут.
> Не проверено: полный verify и e2e локально (правило проекта) — закрывает CI.
