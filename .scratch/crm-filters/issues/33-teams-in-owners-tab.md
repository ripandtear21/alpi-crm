# Команды во вкладке «Власники» у менеджера и тимлида: `GET /v1/teams` по праву смотреть сделки

Type: task
Status: done 2026-12-05T18:05Z
PR: #200
Branch: crm-filters/33
Risk: high
Blocked by: None — can start immediately
Source: owner-check fail 2026-12-05 of crm-filters 11, item 6 — 30-rework-11-item-6.md (дефект 3 «мешает»; косметика «Фільтр» вместо названия команды на кнопке); .scratch/crm-filters/spec.md («Меню «Фільтр»», вкладка «Власники»; «Приёмка владельцем», шаг 2)

## Что сделать

Приоритет: **мешает** (шаг 2 сценария «Приёмка владельцем»).

Что видел владелец: у менеджера и тимлида во «Власники» только «Усі», «Я» и люди — команд нет; `GET /v1/teams` → `403`. У администратора — «КОМАНДИ: Команда 1, Команда 2». Менеджер выбрал «Команда 1» из «Обране» — сделки отфильтровались, но кнопка меню пишет «Фільтр», а не «Команда 1». По спецификации во «Власники» — «Усі», «Я», команды проекта, люди; как в Pipedrive.

Причина в коде: `GET /v1/teams` для сессии требует право «пользователи и роли: смотреть» (`apps/api/src/members/directory.ts:49-60`, `sessionView`); у ключа API — «сделки: смотреть». Меню берёт команды оттуда (`apps/web/src/components/filter-menu/filter-menu-api.ts:137-138`), подпись кнопки — из того же списка (`filter-menu.tsx:149`), поэтому без списка — «Фільтр».

1. **Доступ.** Сессия с правом смотреть сделки, задачи, контакты или организации получает `GET /v1/teams`: `id` и `name` каждой команды проекта. Состав команды (`leadUserId`, `memberUserIds`) — только с правом «пользователи и роли: смотреть», как сейчас; без него поля не отдаются (решено без владельца — подтвердить: меню нужны только названия, состав команд остаётся данными управления участниками). Ключ API — без изменений. Тип `TeamSummary` (`packages/shared/src/members.ts:40`) и OpenAPI — поля состава необязательные, с описанием права.
2. **Меню.** Клиент меню уже читает `id` и `name` — правка не нужна; тесты доказывают, что менеджер и тимлид видят команды во «Власники», выбор команды пишет её название на кнопке.
3. Настройки «Команди» (`apps/web/src/routes/settings/teams-page.tsx`, `members-api.ts`) по-прежнему открываются по праву «пользователи и роли» и получают состав — проверить, что они не опираются на поля, которых теперь может не быть.

## Where in code

- `apps/api/src/members/directory.ts` и тест `apps/api/src/members/members.test.ts` (или новый `directory.test.ts`)
- `packages/shared/src/members.ts` (`TeamSummary`)
- `apps/web/src/routes/settings/members-api.ts`, `fake-members-api.ts` — только если тип требует
- тест меню: `apps/web/src/components/filter-menu/filter-menu.test.tsx` (новые случаи; код меню не меняется)

## Done when

- [ ] Тест API: менеджер (охват «свои», без «пользователи и роли») и тимлид получают `GET /v1/teams` → `200` с `id` и `name` всех команд проекта и без `leadUserId`, `memberUserIds`; администратор — с составом; роль без права смотреть сделки, задачи, контакты и организации — `403`; ключ API — как раньше; команды проекта B не видны в контексте A.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/members/members.test.ts apps/api/src/contacts/api-key.test.ts` exit 0 · mac - · c473d45
  - evidence: review pass · PR #200 · - - · b33303d0073efb3bacee53c848926ddd16911137
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47544834023 · ci - · b33303d0073efb3bacee53c848926ddd16911137
- [ ] Тест меню: у менеджера во «Власники» есть «Команди» со всеми командами; выбор команды — кнопка «Фільтр: Команда 1», в адресе `team=`; звёздочка команде — она в «Обране».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/filter-menu.test.tsx` exit 0 · mac - · c473d45
  - evidence: review pass · PR #200 · - - · b33303d0073efb3bacee53c848926ddd16911137
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47544834023 · ci - · b33303d0073efb3bacee53c848926ddd16911137
- [ ] `GET /v1/openapi.json` описывает необязательные поля состава и право.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/members/members.test.ts` exit 0 · mac - · c473d45
  - evidence: review pass · PR #200 · - - · b33303d0073efb3bacee53c848926ddd16911137
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47544834023 · ci - · b33303d0073efb3bacee53c848926ddd16911137
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47544834023 · ci - · b33303d0073efb3bacee53c848926ddd16911137

Проверка: линза безопасности (`security`) — какие данные о командах и участниках получает роль без права «пользователи и роли».

## Результат

- `GET /v1/teams` сессии открыт по праву смотреть сделки, задачи, контакты или организации (и, как раньше, по «пользователи и роли: смотреть») — `apps/api/src/members/directory.ts`, `teamsView`. Ключ API — без изменений: «сделки: смотреть», ответ с составом.
- Решено без владельца — подтвердить: без «пользователи и роли: смотреть» ответ — только `id` и `name` каждой команды, без `leadUserId` и `memberUserIds` (состав команд — данные управления участниками; меню нужны только названия).
- Тип: вместо необязательных полей в `TeamSummary` — новый `ProjectTeam` (`packages/shared/src/members.ts`) для `/v1/teams`. `TeamSummary` остаётся типом `GET /teams` (настройки «Команди»), который по-прежнему требует «пользователи и роли: смотреть» и всегда отдаёт состав: `teams-page.tsx` читает `leadUserId` и `memberUserIds` без проверок, а необязательные поля в общем типе потребовали бы правок вне тикета. Настройки «Команди» ходят в `/teams`, не в `/v1/teams`, — правка их не касается.
- OpenAPI: у схемы `Team` обязательны только `id` и `name`; у полей состава и у операции — описание права.
- Меню не менялось: тесты `filter-menu.test.tsx` прогоняют ответ без состава через настоящий клиент меню — команды во «Власники», кнопка «Фільтр: Команда 1», звёздочка во «Обране».
- Тест `apps/api/src/contacts/api-key.test.ts` утверждал прежний `403` менеджеру на `/v1/teams` — исправлен на `200` без состава.
