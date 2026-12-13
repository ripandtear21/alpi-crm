# Пользователи Pipedrive: активные и отключённые, участие в проектах

Type: task
Status: open 2026-12-13T18:52Z
Risk: high
Blocked by: 01, 02
Source: возражение 3 критика (`docs/product/critic/crm-pipedrive-sync-2026-12-04.md`, принято оркестратором 2026-12-04: временный пароль во время зеркала); решение владельца 2026-12-04 (отключённые пользователи переносятся отключёнными; ADR 0008); .scratch/crm-mvp/issues/11-import-readiness.md («Пользователи»); .scratch/crm-pipedrive-sync/spec.md («Запись», «Подтверждено владельцем 2026-12-04»: роль «менеджер»)

## Что сделать

`apps/api/src/pipedrive-sync/users.ts`:

1. `fetchUsers(client)` — `GET /v1/users`; преобразование: id, email (нормализованный — `normalizeEmail`, `apps/api/src/members/service.ts:396`), имя, активен ли.
2. `upsertUser(db, pdUser)` — пользователь CRM (`"user"`) по email: есть — берётся; нет — создаётся без строки в `account` (войти нельзя до дня перехода). Отключённый в Pipedrive — `banned = true` только если пользователь создан синхронизацией (существующего участника CRM синхронизация не блокирует).
3. `ensureMember(trx, projectId, pdUserId)` — участие в проекте, когда пользователь нужен записи (ответственный, автор): нет участия — создаётся с ролью «менеджер» проекта; отключённый в Pipedrive — с `disabled_at`; внешняя ссылка `user` в проекте. Есть участие — роль и команда не меняются; пользователь отключён в Pipedrive — участие отключается (`disabled_at`), обратно не включается.
4. Пользователь без email или с email, который уже у другого пользователя CRM с другой ссылкой, — проблема `UNKNOWN_USER` (блокирующая для его записей).
5. Новый пользователь в Pipedrive — проблема `NEW_USER` (не блокирующая): администратор решает роль.
6. **Временный пароль одному перенесённому участнику во время зеркала** (возражение 3 критика, принято оркестратором 2026-12-04): чтобы менеджер мог заранее посмотреть CRM только для чтения. `POST /members/:userId/temporary-password` (`apps/api/src/members/members.ts`, рядом с `/:userId/enable`, строка 143): только сессия, право `users_roles: edit` (как у включения участника); только участнику этого проекта, у которого участие включено и нет строки `account` (ни разу не входил — то есть создан синхронизацией); иначе `409 MEMBER_HAS_PASSWORD` или `404`. Учётная запись общая для всех проектов (ADR 0001), поэтому пароль выдаётся, только если у пользователя нет участия в других проектах или у выдающего есть право `users_roles: edit` во всех проектах пользователя; иначе — `403 MEMBER_IN_OTHER_PROJECTS`. Пароль — тем же `temporaryPassword()` с `must_change_password`, как в `createMember` (`apps/api/src/members/service.ts:454`); возвращается в ответе один раз, в журнал проекта — запись «видано тимчасовий пароль» без пароля. В экране участников (`apps/web/src/routes/settings/members-page.tsx`) — кнопка «Видати тимчасовий пароль» у такого участника и окно с паролем один раз. uk/ru. Режим зеркала эту операцию не запрещает (участники — вне списка тикета 04).

## Where in code

- `apps/api/src/pipedrive-sync/users.ts` (новое) и тест
- читает: `apps/api/src/pipedrive-sync/links.ts`, `context.ts` (тикет 02) — не правит
- п. 6: `apps/api/src/members/service.ts`, `apps/api/src/members/members.ts`, `apps/api/src/members/members.test.ts`; `apps/web/src/routes/settings/members-page.tsx`, `members-api.ts`, `fake-members-api.ts`, `members-page.test.tsx`; `apps/web/src/locales/uk/settings.json`, `apps/web/src/locales/ru/settings.json`

## Done when

- [ ] Тест: активный пользователь Pipedrive без пары в CRM — создан, войти не может (нет `account`); участие в проекте с ролью «менеджер» появляется только после `ensureMember`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · b0d3eec7275c1bbeaba5a5b88ee4c92025799477
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · 9bbbce2e
- [ ] Тест: отключённый — участие с `disabled_at`; остаётся ответственным сделки (внешний ключ `deal_owner_fkey` выполняется).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · b0d3eec7275c1bbeaba5a5b88ee4c92025799477
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · 9bbbce2e
- [ ] Тест: существующий участник CRM с тем же email связывается, его роль, команда и пароль не меняются; отключение в Pipedrive отключает участие, повторное включение в Pipedrive — нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · b0d3eec7275c1bbeaba5a5b88ee4c92025799477
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · 9bbbce2e
- [ ] Тест: повтор `upsertUser` и `ensureMember` — без дублей; ссылки в двух проектах независимы.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · b0d3eec7275c1bbeaba5a5b88ee4c92025799477
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · 9bbbce2e
- [ ] Тест: конфликт email — проблема `UNKNOWN_USER`, пользователь не создан.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · b0d3eec7275c1bbeaba5a5b88ee4c92025799477
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts` exit 0 · mac - · 9bbbce2e
- [ ] Тест п. 6: администратор проекта в зеркале выдаёт временный пароль перенесённому участнику — участник входит и обязан сменить пароль (запрет записи в зеркале проверяет тикет 04, его здесь не ждём); повторная выдача — `409 MEMBER_HAS_PASSWORD`; участнику с паролем — `409`; менеджер без `users_roles: edit` — `403`; ключ API — `403`; участник другого проекта — `404`; пользователь, который состоит и в «Франче», — администратор только ALPI получает `403 MEMBER_IN_OTHER_PROJECTS`, администратор обоих проектов — пароль; пароля нет в журнале.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · b0d3eec7275c1bbeaba5a5b88ee4c92025799477
  - evidence: test-run pass · `pnpm vitest run apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 9bbbce2e
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — создание пользователей, участие и роли.

Решение владельца 2026-12-13 (max-review REJECTED, PR #326 комментарий 7673753542): «Да, обе доработать» — один круг доработки с тестами: (1) наличие пароля (`account`) и блокировку читать отдельным запросом после блокировки строки `"user"` — против двойной выдачи пароля и вечной блокировки синхронизацией; (2) новое участие учётной записи с временным паролем синхронизация создаёт отключённым и поднимает проблему — против доступа во второй проект. Мелкая находка (после выдачи пароля отключение в Pipedrive не лишает входа) — долг тикету 16, закрыть до дня перехода.

## Результат
