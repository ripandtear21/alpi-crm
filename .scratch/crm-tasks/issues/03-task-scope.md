# Охват задач по ролям: свои, команды, все

Type: task
Status: claimed 2026-12-03T00:11Z
Branch: crm-tasks/03
Risk: high
Blocked by: 01
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункт 12); .scratch/crm-tasks/spec.md («Права»); .scratch/crm-mvp/spec.md (таблица прав, строка 222)

## Что сделать

Модуль охвата задач, которым пользуются API (тикет 04), метка (07), список и календарь (09, 10) и уведомления (11):

1. `apps/api/src/tasks/scope.ts` — по образцу `apps/api/src/deals/scope.ts` (`ownerInScope` 12, `dealInScope` 32, `ownerAllowed` 38) и `apps/api/src/roles/scope.ts` (`teamScopeIds` 91, `scopePredicate` 99):
   - `taskReadPredicate(ctx)` — условие Kysely «ответственный задачи в охвате чтения `tasks`»;
   - `taskInScope(ctx, task, 'read' | 'write')`;
   - `taskOwnerAllowed(ctx, ownerId)` — можно ли назначить этого ответственного (охват записи);
   - `taskDealLinkAllowed(ctx, dealId)` — привязка к сделке только в охвате сделок.
2. Проверить шаблоны ролей (`packages/shared/src/permissions.ts:264` и дальше — права `tasks` у `admin`, `head`, `teamlead`, `manager`): охват задач по умолчанию — как у сделок той же роли; поправить, если расходится, и записать в «Результат».
3. Ключ API получает охват своей роли (`apps/api/src/middleware/api-key.ts:28-36`) — отдельной логики не нужно, но тест обязателен.

## Where in code

- `apps/api/src/tasks/scope.ts`, `apps/api/src/tasks/scope.test.ts` — новое
- `packages/shared/src/permissions.ts` — только если шаблоны ролей расходятся с охватом сделок

## Done when

- [ ] Тест на настоящей базе: менеджер с охватом `own` видит только свои задачи; тимлид с `team` — задачи участников своих команд; `all` — все задачи проекта; охват чтения и записи проверяются отдельно.
- [ ] Тест: назначить ответственным пользователя вне охвата записи — отказ; привязать сделку вне охвата сделок — отказ.
- [ ] Тест: ключ API с ролью `own` видит задачи только своего пользователя роли — так же, как сессия.
- [ ] Тест красный на мутанте: если `taskReadPredicate` для `own` возвращает «всё», тест `own` падает (проверено один раз, результат в «Результат»).
- [ ] `pnpm verify` зелёный.

Проверка: линза безопасности (`security`) — охват задач.

## Результат
