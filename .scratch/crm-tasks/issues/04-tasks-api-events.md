# API задач /v1 (сессией и ключом) и события task.*

Type: task
Status: done 2026-12-03T02:21Z
PR: #108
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] Тест событий: тестовый вебхук получает `task.created`, `task.updated`, `task.completed`, `task.deleted` с подписью; при откате транзакции события нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] Тест охвата через API: менеджер `own` получает `404` на чужую задачу и не видит её в списке; назначить ответственного вне охвата — `403`; сделка вне охвата сделок — `403`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] Тест изоляции: задача проекта A из контекста B — `404`, в списке её нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] Тест фильтров: период пересекает задачу на несколько дней; `overdue` и `done` дают верные наборы; курсор не теряет и не дублирует строки.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] Тест красный на мутанте: если `GET /v1/tasks/:id` не проверяет охват, тест `own` падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/tasks.test.ts -t менеджер` on the mutant exit 1, red as expected · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] Тест `GET /v1/tasks/owners`: менеджер `own` в режиме `write` получает только себя, тимлид `team` — участников своих команд; режим `filter` — по охвату чтения задач, а не сделок.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] Тест экрана «Кошик»: вкладка «Задачі» показывает удалённую задачу, «Відновити» возвращает её.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] `GET /v1/openapi.json` описывает маршруты задач и события.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/tasks.test.ts` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: review pass · PR #108 · - - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 8a5459177840d2f1ac3b9dd9d64a48e40c97263d
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47017177172 · ci - · 7ffbe9702eed1ce6bddbb6987cf23b87717386e4

Проверка: max-review и линза безопасности (`security`) — ключ API, охват, события.

## Результат

- API задач — `apps/api/src/tasks/`: `openapi.ts` (схемы и маршруты keyRoute), `store.ts` (контекст, строка в охвате, ответ), `list.ts` (список и `GET /v1/tasks/owners`), `tasks.ts` (действия и маршруты). Подключено в `apps/api/src/app.ts` как `/v1/tasks`. События — `apps/api/src/events/task-events.ts`, каталог — `packages/shared/src/events/index.ts`.
- Мутант пункта 6 (проверено один раз): из `visibleTask` (`apps/api/src/tasks/store.ts`) убрана проверка `taskInScope(ctx, row, 'read')` — тест «менеджер «свои»: чужая задача — 404…» упал: `expected 200 to be 404`. Код возвращён.
- Решено без владельца — подтвердить (приняты на раннем обзоре):
  - ключ API называет ответственного всегда: без `ownerId` — 400 `INVALID_TASK` (`details.path = ownerId`), у ключа нет «себя»;
  - восстановление задачи из корзины события не даёт (как у сделок);
  - окончательное удаление задачи не пишется в журнал проекта (как у заметок): `task.purged` потребовал бы правки `packages/shared/src/audit.ts`;
  - новый вид факта события `user` (id пользователя, не null) — для `owner_id`: у задачи ответственный есть всегда.
- Ещё решено без владельца: перенос `startDate` без `endDate` сдвигает и конец (длительность сохраняется); `complete` уже выполненной задачи ничего не меняет, а другой `result` заменяет прежний (событие `task.updated`); «просрочена» — открытая задача, чей конец (дата конца и время конца, нет — время начала) прошёл по времени проекта, задача без времени — со следующего дня.
- Доработка 1 (ревью PR 108): люди задачи привязываются только из охвата контактов роли — чтения и изменения, без слитых, при праве «контакты: смотреть», как привязка контакта к сделке; контакт вне охвата — тот же 404 `CONTACT_NOT_FOUND`, что и несуществующий. Проверяются только добавленные люди. У организаций охвата роли нет — их проверка не менялась. Отвязка от сделки (`dealId: null`) охват сделки не проверяет — сознательно: иначе задачу нельзя было бы снять с удалённой сделки (Code story, «Что сознательно не меняли»).
- Вне списка «Where in code» (приняты на раннем обзоре): `apps/api/src/change-log/record.ts` (`'task'` в `ChangeLogEntity`), `apps/web/src/routes/deals/list/lists-api.ts` (вид `task` в корзине и путь `/tasks/<id>`), `apps/web/src/routes/deals/list/lists.test.tsx` (тест вкладки), `apps/web/src/locales/{uk,ru}/webhooks.json` (группа «Задачі» на экране вебхуков), а также тесты рядом с изменённым кодом: `apps/api/src/events/events.test.ts` (список типов в описании API) и `apps/api/src/trash/wiring.test.ts` (порядок реестра очистки корзины).
