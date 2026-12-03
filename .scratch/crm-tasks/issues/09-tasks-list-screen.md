# Экран «Задачі»: список с фильтрами, колонки, массовые «виконано» и «передати»

Type: task
Status: done 2026-12-03T06:49Z
PR: #119
Branch: crm-tasks/09
Blocked by: 04, 05, 11
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункты 8, 9, 12); .scratch/crm-tasks/spec.md («Решено без владельца — подтвердить»); docs/research/our-pipedrive.md (раздел 3)

## Что сделать

1. Маршрут `/p/$code/tasks` вместо заглушки (`apps/web/src/router.tsx:341-345`); переключатель «Список / Календар» (календарь — тикет 10).
2. Список задач в охвате чтения: быстрые фильтры «Список справ» (все невыполненные), «Прострочено», «Сьогодні», «Завтра», «Цей тиждень», «Наступний тиждень», «Період» (з — по); фильтры по типу (несколько) и ответственному (несколько, по умолчанию — я; список — `GET /v1/tasks/owners?for=filter`, тикет 04); «показати виконані».
3. Колонки (настраиваемые, хранятся в браузере как `apps/web/src/routes/deals/list/list-view.tsx:57-80`): «виконано», тема, тип, сделка, контакт, организация, дата и время, длительность, ответственный, важность, «Результат», заметка, создано; сортировка по дате, теме, ответственному. Клик по задаче — `TaskDialog`; галочка — `useCompleteTask`.
4. Массовые действия над выбранными (до 500): «Виконано» и «Передати» (выбор ответственного из `GET /v1/tasks/owners?for=write`). API: `POST /v1/tasks/bulk` (`{ ids, action: 'complete' | 'assign', ownerId? }`), синхронно, в одной транзакции; задачи вне охвата записи — отказ всей операции `403` со списком id; история и события — как у одиночных изменений; новому ответственному — одно уведомление «вам передали N задач» (функция модуля уведомлений тикета 11).
5. Переводы — `apps/web/src/locales/{uk,ru}/tasks.json`.

## Where in code

- `apps/web/src/routes/tasks/**` — новое (кроме `calendar/`)
- `apps/web/src/router.tsx`
- `apps/api/src/tasks/**` — массовые действия (`bulk.ts`) и подключение в маршрутах задач
- `apps/web/src/locales/{uk,ru}/tasks.json`
- тесты рядом

## Done when

- [ ] Тест быстрых фильтров на фиксированной дате «сегодня» (в часовом поясе проекта, неделя с понедельника): каждый отдаёт ровно свои задачи; задача на несколько дней попадает в каждый день периода.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/list-period.test.ts` exit 0 · mac - · 81385a6
  - evidence: review pass · PR #119 · - - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47050553908 · ci - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
- [ ] Тест колонок: скрытая колонка остаётся скрытой после перезагрузки страницы.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 · mac - · 81385a6
  - evidence: review pass · PR #119 · - - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47050553908 · ci - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
- [ ] Тест API массовых действий: «виконано» и «передати» меняют все выбранные, пишут историю и события по каждой; задача вне охвата записи — `403`, ни одна не изменена; больше 500 — `400`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/bulk.test.ts` exit 0 · mac - · 81385a6
  - evidence: review pass · PR #119 · - - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47050553908 · ci - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
- [ ] Тест: «Передати» трёх задач — у нового ответственного одно уведомление «вам передали 3 задачі».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/bulk.test.ts` exit 0 · mac - · 81385a6
  - evidence: review pass · PR #119 · - - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47050553908 · ci - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
- [ ] Тест красный на мутанте: если массовое действие не проверяет охват записи, тест `403` падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/bulk.test.ts` exit 1 with taskWritePredicate removed, exit 0 restored · mac - · 81385a6
  - evidence: review pass · PR #119 · - - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
- [ ] Тест экрана: выбор задач, «Виконано», «Передати».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 · mac - · 81385a6
  - evidence: review pass · PR #119 · - - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47050553908 · ci - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 81385a6
  - evidence: review pass · PR #119 · - - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47050553908 · ci - · bfa659df77bbd8e453f5b11b3f3f8985ac9d9410

Проверка: линза безопасности (`security`) — массовые действия и охват.

## Результат

- Массовые действия — `apps/api/src/tasks/bulk.ts` (`POST /v1/tasks/bulk`, подключён в `tasksRoutes`, `apps/api/src/tasks/tasks.ts`): только сессией, право «задачи: изменять», до 500 id (`MAX_BULK_TASKS`). Выбранные задачи читаются условием охвата записи `taskWritePredicate` (`apps/api/src/tasks/scope.ts`) с блокировкой `FOR UPDATE` по порядку id; id, которых запрос не вернул, — `403 PERMISSION_DENIED` с `details.ids`, до первой записи. «Передати» проверяет нового ответственного той же `checkTaskOwner`, что одиночная передача (перенесена из `tasks.ts` в `store.ts` вместе с `TASK_LOGGED_FIELDS`): `403` по `ownerId`, `422 OWNER_NOT_MEMBER`. Уже выполненная задача и задача, у которой ответственный уже тот же, не меняются; уведомление «вам передали N задач» — на число реально переданных.
- Быстрые фильтры считает API: `GET /v1/tasks?period=today|tomorrow|this_week|next_week` и `overdue` — «сейчас» по часам процесса API в часовом поясе `project.timezone`, неделя — `date_trunc('week')` (понедельник); `owner` и `type` принимают несколько значений через запятую (до 50). Экран — `apps/web/src/routes/tasks/` (`tasks-page.tsx`, клиент `tasks-screen-api.ts`, колонки `task-columns.ts`, ключ `alpi.tasks.columns.<userId>`), переводы — раздел `screen` в `tasks.json`.
- Мутант пункта 5 (проверено один раз): в `writableTasks` (`apps/api/src/tasks/bulk.ts`) убрано условие `.where(taskWritePredicate(ctx))` — тесты `apps/api/src/tasks/bulk.test.ts` «задача вне охвата записи — 403 со списком id…» и «видна, но не своя…» упали: `expected 200 to be 403`. Код возвращён. Ещё мутанты, все красные: без `checkTaskOwner` при «Передати» (тесты `403` по `ownerId` и `422`), без пропуска уже выполненных и уже своих задач (тесты «уже выполненная задача не меняется», «часть задач уже у нового ответственного»), неделя не с понедельника (тесты «Цей тиждень», «Наступний тиждень»), пояс `UTC` вместо проекта (тест «Сьогодні»); на экране — колонки не сохраняются (тест колонок) и без предела 500 (тест предела выбора).
- Решено без владельца — подтвердить (принято на ранней проверке):
  - несуществующая задача, задача в корзине, из другого проекта и вне охвата чтения отвечают тем же `403` и попадают в тот же список `details.ids`, что задача вне охвата записи: ответ не выдаёт, есть ли задача;
  - `POST /v1/tasks/bulk` — только сессией и вне описания OpenAPI;
  - «Прострочено» и быстрые периоды — по часам процесса API, как метка следующей задачи (тикет 07).
- Долг: подписи сделок, людей и организаций в колонках экран получает по одной записи (`linkNames` общего клиента, с кэшем) — пакетного запроса подписей в API нет. Экран загружает до 1000 задач отбора и сортирует их сам; больше — сообщение «уточніть відбір». Переключатель «Календар» выключен до тикета 10. Предел 500 продублирован в `apps/web/src/routes/tasks/tasks-screen-api.ts` (`@alpi/shared` вне списка файлов).
