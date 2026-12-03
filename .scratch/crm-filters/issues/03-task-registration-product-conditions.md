# Условия сделок по задачам и товарам: даты и число задач, поля задачи, поля строки товара

Type: task
Status: done 2026-12-03T22:44Z
PR: #150
Branch: crm-filters/03
Blocked by: 13
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункт 3; ответ на вопросы спецификации 4 — условия по полям товара и задачи); .scratch/crm-filters/spec.md («Язык условий» — «Задачи и товары сделки»); docs/research/pipedrive-filters.md («По каким записям ставятся условия в фильтре сделок»); .scratch/crm-tasks/spec.md («Модель данных», «Термины» — следующая задача); регистрации перенесены в тикет 16; начинать после слияния тикетов исправления задач `crm-tasks/14` и `crm-tasks/15` (решение владельца 2026-12-03 «тикеты исправления задач перед фильтрами») (таблица `task`, метка следующей задачи — см. spec.md, первый абзац)

## Что сделать

Новые поля сделок в `FILTER_FIELDS.deals` (`packages/shared/src/filters/index.ts:95`) и их SQL в `apps/api/src/filters/compile.ts`; операторы — тикета 02, относительные даты — тикета 13:

1. Сводные поля задач (таблица `task` эпика `crm-tasks`):
   - `nextTaskDate` — дата начала следующей задачи сделки: невыполненная (`done_at is null`), не удалённая, самое раннее начало; пусто — «без задач». Подзапрос по индексу `(project_id, deal_id) where done_at is null and deleted_at is null` (`crm-tasks/01`) — тот же смысл, что метка следующей задачи (`crm-tasks/07`);
   - `lastTaskDate` — дата `done_at` последней выполненной не удалённой задачи сделки в поясе проекта; пусто — выполненных нет;
   - `taskCount`, `doneTaskCount`, `openTaskCount` — число не удалённых задач (число);
   - поле состояния `nextTask` из `crm-tasks/07` не трогать.
2. Поля задачи сделки `task.<поле>`: тип (`type_id`), тема, ответственный (с `in_team`), начало, конец, важность, выполнена, дата выполнения, результат, автор, создана (`.scratch/crm-tasks/spec.md`, «Модель данных»). Условие верно, если ему отвечает хотя бы одна не удалённая задача сделки; каждое условие `task.*` — свой подзапрос `exists`.
3. Задачи считаются по всем задачам сделки, без охвата задач смотрящего: условие отвечает про сделку и не раскрывает задачу (`.scratch/crm-tasks/spec.md`, «Решено без владельца»).
4. Товары: `product` — товар в строках сделки (`deal_product`, `packages/db/migrations/0011_products.ts:42-54`): `in`, `not_in`, `empty` («без товарів»); `not_in` — ни одной строки с этими товарами. Поля строки товара `product.<поле>`: название товара (`product.name`, 26-38), количество, цена, создана — верно, если подходит любая строка.
5. Префикс связанной записи (`task.`, `product.`) — по ADR тикета 13 (дополнить его).
6. Варианты значений для редактора — товары (`GET /v1/products`), типы задач (`GET /v1/task-types`, `crm-tasks/02`); новых маршрутов не нужно. Колонки списка по новым полям не добавляются.

## Where in code

- `packages/shared/src/filters/**`
- `apps/api/src/filters/compile.ts`, `apps/api/src/filters/custom.ts`
- `apps/api/src/filters/lists.test.ts` и новые тесты рядом
- `docs/adr/**` — дополнение ADR тикета 13
- `packages/db/migrations/0041_task_deal_idx.ts` — индекс задач сделки не в корзине (доработка, раунд 1); списки миграций в тестах миграций, в том числе `apps/api/src/deals/updated-at-touch.test.ts`
- `apps/api/src/deals/board.ts`, `apps/api/src/deals/bulk.ts` — охват задач смотрящего в построитель фильтра (доработка, раунд 1, решение оркестратора после слияния тикета 05)

## Done when

- [ ] Тест «без задач» и дат задач на embedded PostgreSQL: сделка без задач, с будущей, с просроченной, только с выполненной, только с удалённой — `nextTaskDate`, `lastTaskDate` и три счётчика дают верные наборы, «порожньо» — «без задач»; «дата наступної задачі — сьогодні» на границе полуночи по Киеву.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/related.test.ts` exit 0 · mac - · 2d70cabd2e79674991e9c2144902a0d5341b32ce
  - evidence: review pass · PR #150 · - - · f0c26a2a13efcdf46ed8830d170685967c8c7edc
- [ ] Тест полей задачи: «Задача: тип = Передзвонити», «Задача: виконана = так», «Задача: дата виконання — минулий тиждень» дают верные сделки.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/related.test.ts` exit 0 · mac - · 2d70cabd2e79674991e9c2144902a0d5341b32ce
  - evidence: review pass · PR #150 · - - · f0c26a2a13efcdf46ed8830d170685967c8c7edc
- [ ] Тест: задача вне охвата задач смотрящего учитывается в условии, но ни тема, ни id задачи в ответ списка не попадают.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/related.test.ts` exit 0 · mac - · 2d70cabd2e79674991e9c2144902a0d5341b32ce
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/related.test.ts` exit 0 · mac - · 1c779a1
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/related.test.ts` exit 0 · mac - · 845a550
  - evidence: review pass · PR #150 · - - · f0c26a2a13efcdf46ed8830d170685967c8c7edc
- [ ] Тест товаров: «Пакет — START», «не START», «без товарів», «Товар: кількість > 1».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/related.test.ts` exit 0 · mac - · 2d70cabd2e79674991e9c2144902a0d5341b32ce
  - evidence: review pass · PR #150 · - - · f0c26a2a13efcdf46ed8830d170685967c8c7edc
- [ ] Тест изоляции: условие по задачам и товарам не видит строк другого проекта (запрос в контексте B с id сделки A — пусто).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/related.test.ts` exit 0 · mac - · 2d70cabd2e79674991e9c2144902a0d5341b32ce
  - evidence: review pass · PR #150 · - - · f0c26a2a13efcdf46ed8830d170685967c8c7edc
- [ ] Тест красный на мутанте: если подзапрос `nextTaskDate` не исключает выполненные задачи, тест «без задач» падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/related.test.ts -t "без задач"` exit 1 на мутанте (nextTaskDate без условия t.done_at is null), без мутанта exit 0 · mac - · 2d70cabd2e79674991e9c2144902a0d5341b32ce
  - evidence: review pass · PR #150 · - - · f0c26a2a13efcdf46ed8830d170685967c8c7edc
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47213095207 · ci - · f0c26a2a13efcdf46ed8830d170685967c8c7edc

Проверка: линза безопасности (`security`) — подзапросы по задачам не раскрывают задачи вне охвата.

## Результат

- ADR: [0007 — дополнение «поля связанных записей — префикс `task.` и `product.`»](../../../docs/adr/0007-otnositelnye-daty-v-filtrakh.md).
- Поля и операторы — `packages/shared/src/filters/index.ts` (`FILTER_FIELDS.deals`; тест `index.test.ts`); SQL — `apps/api/src/filters/compile.ts` (`RELATED_ROWS`, `relatedExists`, `productCondition`, записи `FIELD_SQL.deals`); тесты на PostgreSQL — `apps/api/src/filters/related.test.ts`.
- Мутант пункта 6 (проверено один раз, 2026-12-03): в `compile.ts` подзапрос `nextTaskDate` без условия `t.done_at is null` — `pnpm vitest run apps/api/src/filters/related.test.ts -t "без задач"` exit 1: «порожньо» теряет сделку только с выполненной задачей. После восстановления — exit 0. Ещё три мутанта красные: задачи в корзине не исключены (2 теста), `lastTaskDate` по `min` вместо `max`, «немає серед» у товара без отрицания.
- Решено без владельца (ранняя проверка, 2026-12-03): у товара `product` — все операторы связи из таблицы spec.md («связь (контакт, организация, товар)»: `eq`, `neq`, `in`, `not_in`, `empty`, `not_empty`), а не только `in`, `not_in`, `empty` из пункта 4: `eq` — как `in` одного товара, `neq` — как `not_in`, `not_empty` — есть хоть одна строка.
- Решено без владельца (ранняя проверка, 2026-12-03): у «Задача: виконана» — `eq` и `neq`, как в таблице spec.md («задача выполнена»).
- Решено без владельца: у «Задача: відповідальний» нет `empty` / `not_empty` — ответственный у задачи обязателен (migrations/0036_tasks.ts), как у названия сделки.
- Решено без владельца (ADR 0007, дополнение): «час неактивності» у полей с префиксом `task.` и `product.` — ошибка разбора; сводные поля задач его принимают.
- `nextTaskDate` — начало той же задачи, что у метки следующей задачи: у задачи на день — конец её дня в поясе проекта, поэтому «раніше зараз» = «прострочена», а задача на день сегодня — «сьогодні». Считается у сделок любого статуса (метка `nextTask` — только у открытых).
- Доработка, раунд 1 (линза безопасности). Решено без владельца, оркестратор волны, 2026-12-03 — подтвердить. Тема и результат задачи (`task.subject`, `task.result`) проверяются только по задачам в охвате чтения задач того, кто смотрит. Иначе перебор «тема починається з …» по `/v1/deals/count` восстанавливал тему чужой задачи. Остальные условия по задачам — по всем задачам сделки, как в пункте 3. Охват передаётся в построитель полем `FilterViewer.tasks`. Без него эти два условия не находят ни одной задачи. Записано в дополнении ADR 0007.
- Охват задач передают все, кто строит фильтр сделок. `dealsWhere` в `apps/api/src/deals/board.ts` обслуживает выдачу, счётчик, итоги, агрегаты и выгрузку; `apps/api/src/deals/bulk.ts` — массовую операцию с правами инициатора. Оба передают `tasks: { permissions, viewer }`. `DealViewer` теперь требует права роли, так что вызывающий без них не проходит проверку типов. Тест через API: менеджер «свои» находит сделку по теме своей задачи и не находит по теме задачи коллеги, администратор находит по любой.
- Индекс задач сделки не в корзине `task_deal_idx` (`packages/db/migrations/0041_task_deal_idx.ts`). По нему идут `lastTaskDate`, счётчики и поля `task.*`. Тест на плане запроса — в `related.test.ts`.
- Подписи новых полей в редакторе фильтра — тикет 07.
