# Охват задач по ролям: свои, команды, все

Type: task
Status: done 2026-12-03T00:59Z
PR: #105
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/scope.test.ts` exit 0 · mac - · 8ea00ebeefbc99628b9093814f3eb6027b5be931
  - evidence: review pass · PR #105 · - - · 91ebf4c3682b1bf0318c7f43db768090bb75cf48
- [ ] Тест: назначить ответственным пользователя вне охвата записи — отказ; привязать сделку вне охвата сделок — отказ.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/scope.test.ts` exit 0 · mac - · 8ea00ebeefbc99628b9093814f3eb6027b5be931
  - evidence: review pass · PR #105 · - - · 91ebf4c3682b1bf0318c7f43db768090bb75cf48
- [ ] Тест: ключ API с ролью `own` видит задачи только своего пользователя роли — так же, как сессия.
- [ ] Тест красный на мутанте: если `taskReadPredicate` для `own` возвращает «всё», тест `own` падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/scope.test.ts` с мутантом own -> true exit 1 (4 failed), без мутанта exit 0 · mac - · 8ea00ebeefbc99628b9093814f3eb6027b5be931
  - evidence: review pass · PR #105 · - - · 91ebf4c3682b1bf0318c7f43db768090bb75cf48
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47002477643 · ci - · 91ebf4c3682b1bf0318c7f43db768090bb75cf48

Проверка: линза безопасности (`security`) — охват задач.

## Результат

- Модуль `apps/api/src/tasks/scope.ts`: `taskReadPredicate(ctx, owner?)` — условие WHERE по `task.owner_id` (или другому столбцу) по охвату чтения `tasks`; `taskInScope(ctx, task, 'read' | 'write')`; `taskOwnerAllowed(ctx, ownerId)` — охват записи `tasks`; `taskDealLinkAllowed(ctx, dealId)` — сделка проекта не в корзине, не слитая, в охвате сделок. Контекст — `TaskScopeContext { db, permissions, viewer }`, совместим с `DealContext` (`deals/store.ts`).
- Правила (решено без владельца — подтвердить):
  - право «задачи: смотреть» проверяется и в самом модуле: без него `taskReadPredicate` — ни одной задачи, `taskInScope` и `taskOwnerAllowed` — отказ. Модулем будут пользоваться метка на сделке (07) и уведомления (11) — маршруты без `requirePermission('tasks', 'view')`;
  - `write` у `taskInScope` = охват чтения **и** охват записи: менять задачу, которую не видно, нельзя (как `merge/deal-core.ts`: сначала чтение, потом запись);
  - `taskOwnerAllowed` смотрит только охват записи (спецификация, «Права»); участник ли ответственный и не отключён ли он — проверяет тикет 04 (база не примет чужого — `task_owner_fkey`, но отключённого примет);
  - привязка к сделке — охват сделок чтения **и** записи плюс право «сделки: смотреть», как привязка контакта к сделке (`deals/deals.ts`, `liveContact`); сделка общей очереди привязывается; строка сделки блокируется `FOR SHARE`. Ответ один — `false` — для сделки вне охвата, в корзине, слитой, несуществующей и не-uuid: он не выдаёт, есть ли сделка.
- Ключ API: у ключа нет пользователя (`apiKeyViewer`: `userId` null, команды нет), поэтому ключ с охватом задач «свои» или «команда» не видит ни одной задачи и никого не может назначить ответственным; с «все» — все задачи проекта. Это то же решение, что у сделок (тикет crm-api/01; `roles/scope.ts`), отдельной логики нет. Пункт «ключ API с ролью `own` видит задачи только своего пользователя роли» в таком виде невыполним: «своего пользователя» у ключа нет. Тест проверяет путь сессии и ключа одним маршрутом-пробой (`apiKeyAuth` → `projectContext` → `requirePermission` → `requestViewer`). Если владелец хочет, чтобы ключ «свои» видел созданные им задачи (`task.api_key_id`, как контакты — `contacts/scope.ts`), — это отдельное решение.
- Шаблоны ролей (`packages/shared/src/permissions.ts`, `ROLE_TEMPLATES`): охват задач у `admin`, `head`, `teamlead`, `manager` совпадает с охватом сделок (`scoped()` задаёт один охват всем `SCOPED_RESOURCES`) — файл не менялся; тест «охват задач каждого шаблона — как охват сделок той же роли».
- Мутант (пункт 4, проверено один раз): `taskReadPredicate` для `own` возвращает `true` — `pnpm vitest run apps/api/src/tasks/scope.test.ts` exit 1, падают 4 теста («менеджер «свои» видит только задачи, где он ответственный», «охват чтения берётся из чтения, а не из записи», сессия на маршруте-пробе, ключ «свои»/«команда»); без мутанта — 32 из 32, exit 0. Ещё семь мутантов самопроверки (без проверки права, запись без чтения, запись без охвата записи, ответственный по охвату чтения, привязка без права на сделки, без `deleted_at`, без охвата записи сделок) — каждый красит хотя бы один тест.
