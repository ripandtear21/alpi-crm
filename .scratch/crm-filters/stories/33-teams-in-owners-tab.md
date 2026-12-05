# Code story — crm-filters 33: Команды во вкладке «Власники» у менеджера и тимлида: `GET /v1/teams` по праву смотреть сделки

Kind: pr · Epic: crm-filters · Ticket: 33 · PR: - · Language: ru

## 1. Что было не так

На ручной приёмке у менеджера и тимлида во вкладке «Власники» меню «Фільтр» не было команд: `GET /v1/teams` отвечал им `403`. Сессии справочник команд открывался только по праву «пользователи и роли: смотреть», а у ролей «Менеджер» и «Тімлід» его нет. Без списка команд кнопка меню после выбора команды из «Обране» писала «Фільтр», а не название команды.
- Требование: [Что сделать](../issues/33-teams-in-owners-tab.md#что-сделать)

## 2. Кому сессии открыт справочник команд

Code: `apps/api/src/members/directory.ts:76-95` · key lines: 76, 89, 91
```ts
const TEAM_NAME_RESOURCES: readonly Resource[] = [
  'deals',
  'tasks',
  'contacts',
  'organizations',
  'users_roles',
]

/**
 * Справочник команд: ключу API — по «сделки: смотреть», как раньше; сессии — по праву смотреть
 * сделки, задачи, контакты, организации или «пользователи и роли» (тикет crm-filters/33).
 */
const teamsView = createMiddleware<PermissionsEnv>(async (c, next) => {
  if (c.get('actor').type === 'api_key') return keyView(c, next)
  const access = await requestAccess(c)
  if (!access || !TEAM_NAME_RESOURCES.some((r) => can(access.permissions, r, 'view'))) {
    return problem(c, 403, 'PERMISSION_DENIED')
  }
  await next()
})
```
- Что делает: ключ API проходит прежнюю проверку «сделки: смотреть». Сессия проходит, если у роли есть «смотреть» хотя бы для одного из пяти разделов: сделки, задачи, контакты, организации или «пользователи и роли». Иначе — `403 PERMISSION_DENIED`, как у прочих маршрутов. Справочник участников `GET /v1/users` по-прежнему стоит на старой проверке `view`.
- Почему здесь: тикет называет `apps/api/src/members/directory.ts` и перечисляет четыре права (п. 1). «Пользователи и роли» оставлено, чтобы роль только с этим правом не потеряла доступ, который у неё был до тикета.
- Без него: менеджер и тимлид снова получали бы `403`, и во «Власники» не было бы команд.
- Требование: [Что сделать](../issues/33-teams-in-owners-tab.md#что-сделать), п. 1; [Done when](../issues/33-teams-in-owners-tab.md#done-when), п. 1
- Риски и пробелы test-ов: изоляция проектов держится на транзакции проекта и RLS. Тест проверяет, что команда проекта Б не видна в проекте А, а участник А в контексте Б получает `403`. Мутант без `'tasks'` в списке красный.

## 3. Состав команды — только с «пользователи и роли: смотреть»

Code: `apps/api/src/members/directory.ts:169-176` · key lines: 170, 171, 174
```ts
  app.openapi(listTeamsRoute, async (c) => {
    const withMembers =
      c.get('actor').type === 'api_key' || can(c.get('access').permissions, 'users_roles', 'view')
    const teams = (await listTeams(c.get('db'))).map(
      ({ id, name, leadUserId, memberUserIds }): ProjectTeam =>
        withMembers ? { id, name, leadUserId, memberUserIds } : { id, name },
    )
    return c.json<ProjectTeam[], 200>(teams, 200)
```
- Что делает: ключ API и сессия с «пользователи и роли: смотреть» получают команду целиком. Остальные сессии получают только `id` и `name`: поля `leadUserId` и `memberUserIds` в ответ не попадают вовсе.
- Почему здесь: тикет, п. 1: состав команд — данные управления участниками, меню нужны только названия. Решение принято без владельца, его надо подтвердить; оно записано в разделе «Результат» тикета.
- Без него: менеджер увидел бы, кто тимлид и кто в какой команде, без права смотреть участников.
- Требование: [Что сделать](../issues/33-teams-in-owners-tab.md#что-сделать), п. 1; [Done when](../issues/33-teams-in-owners-tab.md#done-when), п. 1
- Риски и пробелы test-ов: тест сверяет ответ менеджера и тимлида целиком (`toEqual` с `{ id, name }`). Мутант, который всегда отдаёт состав, красный в двух тестах.

## 4. Тип ответа: новый `ProjectTeam` вместо необязательных полей в `TeamSummary`

Code: `packages/shared/src/members.ts:54-61` · key lines: 57, 58, 60
```ts
export interface ProjectTeam {
  id: string
  name: string
  /** Тимлид. Только ключу API и сессии с правом «пользователи и роли: смотреть». */
  leadUserId?: string
  /** Участники, тимлид среди них. Только ключу API и сессии с «пользователи и роли: смотреть». */
  memberUserIds?: string[]
}
```
- Что делает: описывает ответ `GET /v1/teams` с необязательными полями состава. Схема `Team` в OpenAPI тоже требует только `id` и `name`, у полей состава и у операции — описание права.
- Почему здесь: тикет просил сделать необязательными поля `TeamSummary`. Но `TeamSummary` — ещё и тип `GET /teams` настроек «Команди», и `teams-page.tsx` читает `leadUserId` и `memberUserIds` без проверок. Этот маршрут по-прежнему требует «пользователи и роли» и всегда отдаёт состав, поэтому отдельный тип не трогает настройки и файлы вне тикета.
- Без него: тип `/v1/teams` обещал бы поля, которых в ответе менеджеру нет.
- Требование: [Что сделать](../issues/33-teams-in-owners-tab.md#что-сделать), п. 1, 3; [Done when](../issues/33-teams-in-owners-tab.md#done-when), п. 3
- Риски и пробелы test-ов: клиент меню (`filter-menu-api.ts`, файл соседнего тикета) по-прежнему приводит ответ к `TeamSummary[]` и читает только `id` и `name`. Это неточность типа без последствий, она записана в отчёте.

## 5. Что сознательно не меняли

- Код меню «Фільтр»: клиент уже берёт из ответа только `id` и `name`, подпись кнопки — из того же списка. Тест `filter-menu.test.tsx` прогоняет ответ без состава через настоящий клиент меню.
- `GET /teams` и `GET /v1/users`: права прежние.
- Комментарий в `e2e/crm-rates-acceptance.spec.ts` про пустой список команд у менеджера устарел, но e2e не в тикете.

## 6. Как проверено

- `pnpm vitest run apps/api/src/members/members.test.ts` — exit 0, 25 тестов.
- `pnpm vitest run apps/api/src/contacts/api-key.test.ts` — exit 0: прежний `403` менеджеру на `/v1/teams` заменён на `200` без состава.
- `pnpm vitest run apps/web/src/components/filter-menu/filter-menu.test.tsx apps/web/src/routes/deals/list/list-selection.test.ts` — exit 0.
- `gate fast` (lint и typecheck) — exit 0, `[gate] green`.

## Проверить себя

1. Почему роль только с «пользователи и роли: смотреть», без прав на сделки, по-прежнему получает справочник команд — и сразу с составом?
   - Ответ: это право входит в список прав для доступа, чтобы не отнять прежний доступ, и оно же включает состав в ответе.
   - Строки: `apps/api/src/members/directory.ts:76-81`
2. Получит ли ключ API с «сделки: смотреть», но без «пользователи и роли», состав команд?
   - Ответ: да: для ключа `withMembers` истинно всегда, его поведение тикет не меняет.
   - Строки: `apps/api/src/members/directory.ts:170-171`
3. Почему в ответе менеджеру нет ключей `leadUserId` и `memberUserIds` вовсе, а не `null` или пустой список?
   - Ответ: без права объект собирается только из `id` и `name`, поля состава в него не попадают.
   - Строки: `apps/api/src/members/directory.ts:173-174`
