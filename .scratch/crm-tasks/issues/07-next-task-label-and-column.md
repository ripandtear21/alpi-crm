# Метка следующей задачи в канбане и списке, колонка «Наступна задача»

Type: task
Status: done 2026-12-03T04:58Z
PR: #114
Branch: crm-tasks/07
Blocked by: 04, 05
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункт 6); .scratch/crm-tasks/spec.md («Термины», «Решено без владельца — подтвердить»); .scratch/crm-mvp/issues/08-activities.md (индикатор вычисляется при чтении)

## Что сделать

1. API сделок: у каждой открытой сделки в ответах канбана и списка — `nextTask: { state: 'none' | 'future' | 'today' | 'overdue', taskId?, startDate?, startTime?, typeId? }`, вычисляется при чтении подзапросом по индексу `(project_id, deal_id) where done_at is null and deleted_at is null` (тикет 01) в часовом поясе проекта; у выигранных и проигранных — `null`. Запрос — `apps/api/src/deals/board.ts` (`listDeals` 501 и запрос канбана); тип ответа — `apps/api/src/deals/openapi.ts`.
2. Состояние метки — по всем задачам сделки; `taskId` и `typeId` — только если задача в охвате чтения задач (иначе `hidden: true`).
3. Колонка списка `nextTask`: в `LIST_COLUMNS.deals` и `SORTABLE_COLUMNS.deals` (`packages/shared/src/filters/index.ts:331`, `375`); сортировка по началу ближайшей задачи, сделки без задач — в конце при обоих направлениях; курсор — по выражению с заменой пустого значения (комментарий у `SORTABLE_COLUMNS` требует однозначного курсора). Фильтр «Наступна задача»: состояние (нет / майбутня / сьогодні / прострочена) — в компиляторе фильтров `apps/api/src/filters/compile.ts` и редакторе `apps/web/src/routes/deals/list/filter-editor.tsx`, `filter-options.ts`.
4. Метка `apps/web/src/components/next-task/next-task-badge.tsx`: жёлтый ⚠ (нет задач), серая (будущая), зелёная (сегодня), красная (просрочена), значок типа; в карточке канбана — в слоте `data-slot="next-task"` (`apps/web/src/components/deal-card/deal-card.tsx:85-86`), в списке — колонка. По клику — всплывающее окно: ближайшая задача (тема, время, галочка «виконано» через `useCompleteTask`) и «+ Заплануй задачу» (`TaskDialog` со сделкой); задача вне охвата — «задача поза вашим охопленням».
5. После изменения задачи метка сделки перечитывается (сброс кэша запросов канбана и списка).
6. Переводы — `apps/web/src/locales/{uk,ru}/deals.json` (ключ `nextTask` уже есть, строка 44).

## Where in code

- `apps/api/src/deals/**`
- `apps/api/src/filters/**`
- `packages/shared/src/filters/**`
- `apps/web/src/components/next-task/**` — новое
- `apps/web/src/components/deal-card/deal-card.tsx`
- `apps/web/src/routes/deals/**` кроме `$dealId/**` — канбан, список, фильтры
- `apps/web/src/locales/{uk,ru}/deals.json`
- тесты рядом

## Done when

- [ ] Тест API: четыре сделки — без задач, с будущей, с сегодняшней и с просроченной — дают `none`, `future`, `today`, `overdue`; выполненная и удалённая задачи не учитываются; у выигранной сделки — `null`; «сегодня» считается в часовом поясе проекта (тест на границе полуночи по Киеву).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/next-task.test.ts` exit 0 · mac - · b2ad2d7e02e16bd4a13119713190c43eb8128b1a
  - evidence: review pass · PR #114 · - - · bc241a4f0bf8b11d74abefb30ec1956d12908716
- [ ] Тест сортировки и курсора: сортировка «Наступна задача» в обе стороны, сделки без задач в конце, постраничный обход без потерь и повторов.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/next-task.test.ts` exit 0 · mac - · b2ad2d7e02e16bd4a13119713190c43eb8128b1a
  - evidence: review pass · PR #114 · - - · bc241a4f0bf8b11d74abefb30ec1956d12908716
- [ ] Тест фильтра: «прострочено» отдаёт только просроченные, вместе с охватом сделок роли.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/next-task.test.ts` exit 0 · mac - · b2ad2d7e02e16bd4a13119713190c43eb8128b1a
  - evidence: review pass · PR #114 · - - · bc241a4f0bf8b11d74abefb30ec1956d12908716
- [ ] Тест охвата: ближайшая задача вне охвата задач — `hidden: true`, без `taskId`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/next-task.test.ts` exit 0 · mac - · b2ad2d7e02e16bd4a13119713190c43eb8128b1a
  - evidence: review pass · PR #114 · - - · bc241a4f0bf8b11d74abefb30ec1956d12908716
- [ ] Тест красный на мутанте: если подзапрос не исключает выполненные задачи, тест состояний падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/next-task.test.ts` exit 1 on the done_at mutant, exit 0 restored · mac - · b2ad2d7e02e16bd4a13119713190c43eb8128b1a
  - evidence: review pass · PR #114 · - - · bc241a4f0bf8b11d74abefb30ec1956d12908716
- [ ] Тесты экрана: цвета метки, всплывающее окно с «виконано» и «+ Заплануй задачу», колонка в списке.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/next-task apps/web/src/routes/deals` exit 0 · mac - · b2ad2d7e02e16bd4a13119713190c43eb8128b1a
  - evidence: review pass · PR #114 · - - · bc241a4f0bf8b11d74abefb30ec1956d12908716
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · b2ad2d7e02e16bd4a13119713190c43eb8128b1a
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47034153793 · ci - · bc241a4f0bf8b11d74abefb30ec1956d12908716

Проверка: линза безопасности (`security`) — метка не раскрывает задачи вне охвата.

## Результат

- Метка считается при чтении: `apps/api/src/deals/next-task.ts` (`loadNextTasks` — ответ выдачи, `nextTaskStateSql` — фильтр, `nextTaskSortKey` — сортировка), подключена в `listDealsPage` (`apps/api/src/deals/board.ts`) — значит, и в канбане, и в списке, и в выгрузке. «Сейчас» — часы процесса API, часовой пояс — `project.timezone` подзапросом. Начало задачи на день для порядка «ближайшая» — конец её дня. Экран — `apps/web/src/components/next-task/next-task-badge.tsx`, подписи — `deals:nextTask`.
- Мутант пункта 5 (проверено один раз): из `loadNextTasks` и подзапроса `OPEN_TASK_OF_DEAL` убрано условие `t.done_at is null` — тест «состояния: нет, будущая, сегодня, просрочена…» упал: `expected 'overdue' to be 'future'` (и два теста сортировки). Код возвращён. Ещё мутанты, все красные: без `taskInScope` (тест охвата), часовой пояс `UTC` вместо проекта (тест полуночи по Киеву), одна бесконечность для обоих направлений (сортировка по убыванию), состояние фильтра без условия «сделка открыта» (тест фильтра). Мутант экрана: в `apps/web/src/components/next-task/next-task-badge.tsx:218` после «Виконано» вместо `invalidateDealLabels(queryClient, projectId)` — `Promise.resolve()`; тест `apps/web/src/components/next-task/next-task-badge.test.tsx` «окно: тема и время ближайшей задачи, «Виконано» закрывает её и перечитывает метки» упал: `expected [ …(2) ] to include '["project","project-1","deals"]'`. Код возвращён.
- Решено без владельца — подтвердить:
  - у ближайшей задачи вне охвата задач ответ — только `{ state, hidden: true }`: скрыты и `taskId`, и дата, время, тип;
  - начало ближайшей задачи — свойство сделки, как и состояние: курсор сортировки «Наступна задача» несёт его и у сделки с `hidden: true` (порядок строк его и так раскрывает) — решение оркестратора на раннем обзоре;
  - выигранные и проигранные сделки в сортировке «Наступна задача» стоят в конце вместе со сделками без задач; фильтр «Наступна задача» = / входит в их не выбирает, ≠ / не входит — выбирает (метки у них нет);
  - задача на время, которое уже прошло, делает метку «просрочена», даже если на тот же день есть задача на день.
- Подписи колонки, поля и значений фильтра — из `deals.json` (`lists.json` вне списка файлов тикета): `ListColumnDef.label`, проп `fieldLabels` у `FilterEditor` и `ListView`, `nextTaskFilter` в `filter-options.ts`; варианты перечисления из `options` теперь важнее подписей `lists:values.*`.
- Долг: выгрузка CSV (`apps/api/src/export/**`, вне списка файлов) — колонка `nextTask` выгружается пустой и с заголовком-ключом. `useCompleteTask` (тикет 05) не сбрасывает кэш сделок: метка сама сбрасывает кэш канбана и списка после «Виконано» и новой задачи, но задача, закрытая в другом месте (карточка сделки), обновит метку только при следующем запросе канбана.
