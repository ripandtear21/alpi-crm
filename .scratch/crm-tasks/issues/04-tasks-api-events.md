# API задач /v1 (сессией и ключом) и события task.*

Type: task
Status: claimed 2026-12-03T01:16Z
Branch: crm-tasks/04
Risk: high
Blocked by: 01, 02, 03
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункты 3, 10, 11, 12); .scratch/crm-tasks/spec.md («API и события», «Решено без владельца — подтвердить»); .scratch/crm-build/issues/03-automation-api-contract.md

## Что сделать

1. `apps/api/src/tasks/` — маршруты (OpenAPI, по образцу `apps/api/src/deals/openapi.ts`: `listDealsRoute` 290, `getDealRoute` 310, `createDealRoute` 322, `patchDealRoute` 345):
   - `GET /v1/tasks` — фильтры `from`, `to` (пересечение периода задачи), `owner`, `type`, `deal`, `contact`, `organization`, `done` (`true|false|all`, по умолчанию `false`), `overdue`; сортировка по началу; курсоры как у сделок; только задачи в охвате чтения (`taskReadPredicate`, тикет 03).
   - `GET /v1/tasks/:id`, `POST /v1/tasks`, `PATCH /v1/tasks/:id`, `DELETE /v1/tasks/:id` (в корзину), `POST /v1/tasks/:id/complete` (`result` необязателен, `done_at` — сейчас), `POST /v1/tasks/:id/reopen`.
   - Проверки: тип не архивный; ответственный и сделка — по охвату (тикет 03); контакты и организация — существуют в проекте; пустая тема — название типа.
   - Все маршруты — `apiKeyRoute` (`apps/api/src/middleware/api-key.ts:51`) и с `Idempotency-Key`; ошибки RFC 9457 с `code`.
2. Изменения — `recordChanges` (`apps/api/src/change-log/record.ts`) с `entity_type = 'task'`, автор — пользователь или ключ.
3. События: `task.created`, `task.updated`, `task.completed`, `task.deleted` — в `EVENT_CATALOG` (`packages/shared/src/events/index.ts:74`), сущность `task` в `EventEntity` (строка 56), названия в `EVENT_TYPE_TITLES` (`packages/shared/src/events/webhooks.ts:36`), схемы в `apps/api/src/openapi/events.ts`, отправка `emitEvent` (`apps/api/src/events/emit.ts:68`) в той же транзакции; модуль `apps/api/src/events/task-events.ts` по образцу `deal-events.ts`. Тонкие: id задачи, сделки, ответственного, автор изменения. `reopen` — `task.updated`.
4. Корзина: удалённая задача — в «Кошику» с восстановлением и окончательным удалением: API — `apps/api/src/trash/routes.ts`, `purgers.ts`; экран — вкладка «Задачі» в `apps/web/src/routes/settings/trash-page.tsx` (`TYPES`, строка 39), переводы `apps/web/src/locales/{uk,ru}/lists.json`.
5. Подключить в `apps/api/src/app.ts` (разделы проекта, строки 165-210).
6. `GET /v1/tasks/owners?for=write|filter`: `write` — пользователи, которых я могу назначить ответственным (`taskOwnerAllowed`, тикет 03), `filter` — пользователи, чьи задачи я вижу (охват чтения задач). Сессией и ключом. Им пользуются форма (тикет 05), «Передати» и фильтр списка (09), фильтр календаря (10); `GET /v1/deals/owners` для задач не годится — там охват чтения сделок.

## Where in code

- `apps/api/src/tasks/**` — новое (кроме `scope.ts` из тикета 03 — только использование)
- `apps/api/src/app.ts`
- `apps/api/src/events/task-events.ts` — новое; `apps/api/src/openapi/events.ts`, `apps/api/src/openapi/openapi.ts`
- `packages/shared/src/events/index.ts`, `packages/shared/src/events/webhooks.ts`
- `apps/api/src/trash/**`
- `apps/web/src/routes/settings/trash-page.tsx`, `apps/web/src/locales/{uk,ru}/lists.json` — вкладка «Задачі» в «Кошику»
- `apps/web/src/routes/settings/webhooks/**` — только если выбор событий не берёт новые типы сам
- тесты рядом; тест ключа — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест сценария ключом API: создать задачу к сделке с двумя контактами, изменить время, закрыть с `result`, открыть снова, удалить — каждый шаг отвечает по контракту и пишет историю с автором-ключом.
- [ ] Тест событий: тестовый вебхук получает `task.created`, `task.updated`, `task.completed`, `task.deleted` с подписью; при откате транзакции события нет.
- [ ] Тест охвата через API: менеджер `own` получает `404` на чужую задачу и не видит её в списке; назначить ответственного вне охвата — `403`; сделка вне охвата сделок — `403`.
- [ ] Тест изоляции: задача проекта A из контекста B — `404`, в списке её нет.
- [ ] Тест фильтров: период пересекает задачу на несколько дней; `overdue` и `done` дают верные наборы; курсор не теряет и не дублирует строки.
- [ ] Тест красный на мутанте: если `GET /v1/tasks/:id` не проверяет охват, тест `own` падает (проверено один раз, результат в «Результат»).
- [ ] Тест `GET /v1/tasks/owners`: менеджер `own` в режиме `write` получает только себя, тимлид `team` — участников своих команд; режим `filter` — по охвату чтения задач, а не сделок.
- [ ] Тест экрана «Кошик»: вкладка «Задачі» показывает удалённую задачу, «Відновити» возвращает её.
- [ ] `GET /v1/openapi.json` описывает маршруты задач и события.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — ключ API, охват, события.

## Результат
