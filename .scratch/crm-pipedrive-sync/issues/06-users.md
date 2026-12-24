# Пользователи Pipedrive: активные и отключённые, участие в проектах

Type: task
Status: done 2026-12-13T19:33Z
PR: #326
Risk: high
Blocked by: 01, 02
Source: возражение 3 критика (`docs/product/critic/crm-pipedrive-sync-2026-12-04.md`, принято оркестратором 2026-12-04: временный пароль во время зеркала); решение владельца 2026-12-04 (отключённые пользователи переносятся отключёнными; ADR 0008); .scratch/crm-mvp/issues/11-import-readiness.md («Пользователи»); .scratch/crm-pipedrive-sync/spec.md («Запись», «Подтверждено владельцем 2026-12-04»: роль «менеджер»)

## Что сделать

`apps/api/src/pipedrive-sync/users.ts`:

1. `fetchUsers(client)` — `GET /v1/users`; преобразование: id, email (нормализованный — `normalizeEmail`, `apps/api/src/members/service.ts:396`), имя, активен ли.
2. `upsertUser(db, pdUser)` — пользователь CRM (`"user"`) по email: есть — берётся; нет (отменено 2026-12-24, 13.0.5, тикет crm-build/31: id, у которого уже есть ссылка `user`, остаётся за своей учётной записью, пока email в Pipedrive прежний; сменился и не совпал с её email — `UNKNOWN_USER`) — создаётся без строки в `account` (войти нельзя до дня перехода). Отключённый в Pipedrive — `banned = true` только если пользователь создан синхронизацией (существующего участника CRM синхронизация не блокирует).
3. `ensureMember(trx, projectId, pdUserId)` — участие в проекте, когда пользователь нужен записи (ответственный, автор): нет участия — создаётся с ролью «менеджер» проекта; отключённый в Pipedrive — с `disabled_at`; внешняя ссылка `user` в проекте. Есть участие — роль и команда не меняются; пользователь отключён в Pipedrive — участие отключается (`disabled_at`), обратно не включается.
4. Пользователь без email или с email, который уже у другого пользователя CRM с другой ссылкой, — проблема `UNKNOWN_USER` (блокирующая для его записей).
5. Новый пользователь в Pipedrive — проблема `NEW_USER` (не блокирующая): администратор решает роль.
6. **Временный пароль одному перенесённому участнику во время зеркала** (возражение 3 критика, принято оркестратором 2026-12-04): чтобы менеджер мог заранее посмотреть CRM только для чтения. `POST /members/:userId/temporary-password` (`apps/api/src/members/members.ts`, рядом с `/:userId/enable`, строка 143): только сессия, право `users_roles: edit` (как у включения участника) (отменено 2026-12-24, 13.0.5, тикет crm-build/31: только администратор проекта); только участнику этого проекта, у которого участие включено и нет строки `account` (ни разу не входил — то есть создан синхронизацией); иначе `409 MEMBER_HAS_PASSWORD` или `404`. Учётная запись общая для всех проектов (ADR 0001), поэтому пароль выдаётся, только если у пользователя нет участия в других проектах или у выдающего есть право `users_roles: edit` во всех проектах пользователя (отменено 2026-12-24, 13.0.5, тикет crm-build/31: он администратор во всех этих проектах); иначе — `403 MEMBER_IN_OTHER_PROJECTS`. Пароль — тем же `temporaryPassword()` с `must_change_password`, как в `createMember` (`apps/api/src/members/service.ts:454`); возвращается в ответе один раз, в журнал проекта — запись «видано тимчасовий пароль» без пароля. В экране участников (`apps/web/src/routes/settings/members-page.tsx`) — кнопка «Видати тимчасовий пароль» у такого участника и окно с паролем один раз. uk/ru. Режим зеркала эту операцию не запрещает (участники — вне списка тикета 04).

## Where in code

- `apps/api/src/pipedrive-sync/users.ts` (новое) и тест
- читает: `apps/api/src/pipedrive-sync/links.ts`, `context.ts` (тикет 02) — не правит
- п. 6: `apps/api/src/members/service.ts`, `apps/api/src/members/members.ts`, `apps/api/src/members/members.test.ts`; `apps/web/src/routes/settings/members-page.tsx`, `members-api.ts`, `fake-members-api.ts`, `members-page.test.tsx`; `apps/web/src/locales/uk/settings.json`, `apps/web/src/locales/ru/settings.json`

## Done when

- [ ] Тест: активный пользователь Pipedrive без пары в CRM — создан, войти не может (нет `account`); участие в проекте с ролью «менеджер» появляется только после `ensureMember`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 61f2b081
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 6dc553cf
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · d3531dc6
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/api/src/events/delivery.test.ts` exit 0 · mac - · bd86bc1e
- [ ] Тест: отключённый — участие с `disabled_at`; остаётся ответственным сделки (внешний ключ `deal_owner_fkey` выполняется).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 61f2b081
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 6dc553cf
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · d3531dc6
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/api/src/events/delivery.test.ts` exit 0 · mac - · bd86bc1e
- [ ] Тест: существующий участник CRM с тем же email связывается, его роль, команда и пароль не меняются; отключение в Pipedrive отключает участие, повторное включение в Pipedrive — нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 61f2b081
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 6dc553cf
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · d3531dc6
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/api/src/events/delivery.test.ts` exit 0 · mac - · bd86bc1e
- [ ] Тест: повтор `upsertUser` и `ensureMember` — без дублей; ссылки в двух проектах независимы.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 61f2b081
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 6dc553cf
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · d3531dc6
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/api/src/events/delivery.test.ts` exit 0 · mac - · bd86bc1e
- [ ] Тест: конфликт email — проблема `UNKNOWN_USER`, пользователь не создан.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 61f2b081
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 6dc553cf
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · d3531dc6
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/api/src/events/delivery.test.ts` exit 0 · mac - · bd86bc1e
- [ ] Тест п. 6: администратор проекта в зеркале выдаёт временный пароль перенесённому участнику — участник входит и обязан сменить пароль (запрет записи в зеркале проверяет тикет 04, его здесь не ждём); повторная выдача — `409 MEMBER_HAS_PASSWORD`; участнику с паролем — `409`; менеджер без `users_roles: edit` — `403`; ключ API — `403`; участник другого проекта — `404`; пользователь, который состоит и в «Франче», — администратор только ALPI получает `403 MEMBER_IN_OTHER_PROJECTS`, администратор обоих проектов — пароль; пароля нет в журнале.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 61f2b081
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 6dc553cf
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · d3531dc6
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/api/src/events/delivery.test.ts` exit 0 · mac - · bd86bc1e
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49153370126 · ci - · 993c92a8bc92bb4b4ab10752f394be664406a6b5

Проверка: max-review и линза безопасности (`security`) — создание пользователей, участие и роли.

Решение владельца 2026-12-13 (max-review REJECTED, PR #326 комментарий 7673753542): «Да, обе доработать» — один круг доработки с тестами: (1) наличие пароля (`account`) и блокировку читать отдельным запросом после блокировки строки `"user"` — против двойной выдачи пароля и вечной блокировки синхронизацией; (2) новое участие учётной записи с временным паролем синхронизация создаёт отключённым и поднимает проблему — против доступа во второй проект. Мелкая находка (после выдачи пароля отключение в Pipedrive не лишает входа) — долг тикету 16, закрыть до дня перехода.

## Результат

Доработка по max-review (раунд 2, решение владельца 2026-12-13):

- Пароль (`account`) и блокировку учётной записи все три места — выдача временного пароля, `upsertUser`, `ensureMember` — читают функцией `lockAccount` (`apps/api/src/members/service.ts`): сначала `SELECT … FOR NO KEY UPDATE` строки `"user"`, потом отдельным запросом. Тесты гонок: вторая выдача, пока первая держит учётную запись, — `409 MEMBER_HAS_PASSWORD` и одна строка `account`; отключение в Pipedrive во время выдачи не блокирует учётную запись с паролем; новое участие ждёт выдачу и создаётся отключённым.
- Новое участие учётной записи с несменённым временным паролем (`must_change_password`) `ensureMember` создаёт отключённым и возвращает проблему `MEMBER_NEEDS_REVIEW` (не блокирующая; открывает её вызывающий, как `MEMBER_NOT_DISABLED`). Учётная запись со своим паролем получает включённое участие, как требует spec.md («активный — включённое»). Подписи uk/ru нет: экрана проблем синхронизации ещё нет (тикет 21).

Доработка по max-review (раунд 3, PR #326 комментарий 7678526054):

- `lockAccount` берёт `FOR NO KEY UPDATE`, а не `FOR UPDATE`: `FOR UPDATE` конфликтовал с `FOR KEY SHARE` вставок со ссылкой на `"user"` (журнал, сессия, `disabled_by`) — запись синхронизации, державшая строку администратора, и выдача пароля этим администратором взаимно блокировались (40P01, ответ 500). Тест: запись синхронизации держит учётную запись администратора, он выдаёт пароль — пароль выдан, запись завершилась. Выдача пароля, `upsertUser` и `ensureMember` между собой по-прежнему идут по очереди (тесты гонок раунда 2 зелёные).
- `ensureMember` блокирует учётную запись только перед созданием участия; при существующем участии не держит её до конца записи (тест: `upsertUser` того же пользователя не ждёт).
- Признак `MEMBER_NEEDS_REVIEW` сужен до несменённого временного пароля (решение max-review по словам владельца «с временным паролем» и spec.md: активный — включённое).

Доработка по max-review (раунд 4):

- `ensureMember` после ожидания блокировки учётной записи читает участие заново: две записи синхронизации, которые одновременно заводят участие одного нового пользователя в одном проекте, раньше давали 23505 (`project_member_project_id_user_id_key`) и откат второй записи. Теперь вторая ждёт первую и берёт её участие. Тест: две записи одного нового пользователя в одном проекте.
- Падение CI в `apps/api/src/events/delivery.test.ts` (deadlock на удалении старых событий) с этим тикетом не связано: `purgeWebhookLog` удаляет `webhook_event` с доставками и попытками, у удаляемых таблиц (`webhook_event`, `webhook_delivery`, `webhook_delivery_attempt`) нет ссылок на `"user"` (ссылка `created_by` есть только у `webhook_endpoint`, его очистка не удаляет), код событий не вызывает `lockAccount`, а каждый файл тестов поднимает свою базу. Локально тест проходит.

Долг (не делался):

- Параллельные записи синхронизации (опрос, сверка, догрузка истории, первичная загрузка) с теми же пользователями в обратном порядке могут взаимно блокироваться на вставках `project_member` и `external_link` (40P01). Тикеты 15/16 должны выполнять записи синхронизации по одной (advisory lock) или повторять запись при 40P01.
- Проблема `MEMBER_NEEDS_REVIEW` не видна администратору до экрана проблем (тикет 21): в списке участников такое участие выглядит обычным отключённым.
- Уникальный индекс `account(user_id, provider_id)` не добавлен: нужна миграция вне списка файлов тикета и без номера в брифе; двойную выдачу закрывает блокировка строки `"user"`. Если нужен — отдельным тикетом.
- `lockAccount`, `setTransactionProject` и коды `TM002`/`AR002` экспортирует `members/service.ts`, `pipedrive-sync/users.ts` берёт их оттуда; выражение `hasPassword` — одно, внутри `members/service.ts` (`listMembers` и `lockAccount`).
- Долг тикету 16 (после выдачи пароля отключение в Pipedrive не лишает входа, пока не сработает `ensureMember`) — не делался.
