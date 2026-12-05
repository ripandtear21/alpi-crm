# Code story — crm-filters 39: Задачи: `/v1/tasks` без `done` — все задачи; предпросмотр фильтра задач по галочке «Показати виконані»

Kind: pr · Epic: crm-filters · Ticket: 39 · PR: - · Language: ru

## 1. Что было не так

`GET /v1/tasks` без параметра `done` вёл себя по-разному: без `filter_id` отдавал только открытые задачи, с `filter_id` — все. Владелец 2026-12-05 решил, как в API Pipedrive: без `done` — все задачи, открытые и выполненные, и с `filter_id`, и без него; экран передаёт `done` сам. Вторая проблема — с приёмки: «Попередній перегляд» в редакторе фильтра задач всегда брал выполненные (`withDone: true`), поэтому при снятой «Показати виконані» его число было больше, чем в списке (194 против 118).
- Требование: [Что сделать](../issues/39-tasks-done-default-and-preview.md#что-сделать); spec.md, «Выполненные задачи»

## 2. API: без `done` — все задачи

Code: `apps/api/src/tasks/list.ts:208-210` · key lines: 209
```ts
  // Без `done` — все задачи (решение владельца 2026-12-05); явный `done` — всегда.
  const done = query.done ?? 'all'
  if (done !== 'all') rows = rows.where('task.done_at', done === 'true' ? 'is not' : 'is', null)
```
- Что делает: без `done` условие по `done_at` не добавляется, и с `filter_id`, и без него. Явный `done=false|true|all` применяется как раньше. Маршрут один для сессии и ключа API, поэтому оба получают одно поведение.
- Почему здесь: тикет называет `apps/api/src/tasks/list.ts` (п. 1); прежнее умолчание `done=false` без `filter_id` стояло в этой строке.
- Без него: ключ API без `done` по-прежнему не видит выполненных задач, расходясь с решением владельца и с Pipedrive.
- Требование: [Что сделать](../issues/39-tasks-done-default-and-preview.md#что-сделать), п. 1; [Done when](../issues/39-tasks-done-default-and-preview.md#done-when), п. 1
- Риски и пробелы test-ов: это смена поведения для внешних клиентов ключа API, которые полагались на «только открытые» без `done`; в описании OpenAPI (`openapi.ts:201`) умолчание описано заново. Тест `filter-id.test.ts` проверяет без `done` с `filter_id`, с `filter=` и без фильтра, сессией и ключом, и явный `done=false`.

## 3. Предпросмотр следует галочке

Code: `apps/web/src/routes/tasks/tasks-page.tsx:419-425` · key lines: 422, 424
```tsx
  async function previewFilter(filter: FilterGroup): Promise<FilterPreview> {
    const found = await api.list(projectId, {
      types: [],
      withDone,
      filter,
      ...(mentionsField(filter, 'done') ? { doneByFilter: true } : {}),
    })
```
- Что делает: предпросмотр шлёт тот же `done`, что и список экрана: галочка снята — `done=false`, отмечена — `done=all`; условие по `done` в дереве редактора — `done=all`, выдачу решает фильтр. Строку запроса собирает та же `screenQueryParams`, что и для списка.
- Почему здесь: тикет называет `previewFilter` в `tasks-page.tsx` (п. 3). Почему условие по `done` смотрится в дереве редактора, а не в выбранном фильтре: предпросмотр показывает именно условия редактора; иное не записано.
- Без него: при снятой галочке предпросмотр считает и выполненные — число больше, чем в списке, как на приёмке.
- Требование: [Что сделать](../issues/39-tasks-done-default-and-preview.md#что-сделать), п. 3; [Done when](../issues/39-tasks-done-default-and-preview.md#done-when), п. 2
- Риски и пробелы test-ов: предпросмотр не учитывает период, владельца и типы экрана — как и до тикета, он показывает только условия редактора. Тесты `tasks-page.test.tsx` (тикет 39): галочка снята — число равно числу списка без выполненных; отмечена — с выполненными; условие «Задача виконана = Так» — выполненные и при снятой галочке.

## 4. Подставной клиент экрана — с новым умолчанием API

Code: `apps/web/src/routes/tasks/fake-tasks-screen-api.ts:123-125` · key lines: 125
```ts
  // `done` — как его шлёт настоящий клиент (screenQueryParams); нет параметра — как API
  // (apps/api/src/tasks/list.ts, тикет crm-filters/39): все задачи, и с `filter_id`, и без него.
  const done = screenQueryParams(query).get('done') ?? 'all'
```
- Что делает: подставной клиент экрана, когда `done` нет, ведёт себя как новый API — отдаёт все задачи.
- Почему здесь: тикет называет `fake-tasks-screen-api.ts` (п. 2). Экран всегда шлёт `done` (`tasks-screen-api.ts`, строка `params.set('done', …)` не менялась), так что выдача экрана не изменилась.
- Без него: подставной клиент продолжал бы прежнее умолчание, и экранный тест не заметил бы, если экран перестанет слать `done`.
- Требование: [Что сделать](../issues/39-tasks-done-default-and-preview.md#что-сделать), п. 2; [Done when](../issues/39-tasks-done-default-and-preview.md#done-when), п. 3
- Риски и пробелы test-ов: ветка умолчания срабатывает только на ошибочном коде экрана.

## 5. Клиенты, которые полагались на старое умолчание

Code: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:221-221` · key lines: 221
```ts
      const params = new URLSearchParams({ limit: '200', done: 'false', ...query })
```
- Что делает: помощник приёмочного теста API шлёт `done=false`, если шаг не задал свой `done`, — как экран «Задачі» без галочки. Так же явный `done=false` получили три вызова в `e2e/crm-tasks-acceptance.spec.ts` (задачи сделки при подготовке и в шаге 3, задачи других менеджеров для передачи в шаге 8).
- Почему здесь: п. 4 тикета — вызовы `/v1/tasks`, полагавшиеся на умолчание `done=false`, передают его явно. Клиенты в `apps/web/src` уже слали `done` сами: экран и календарь (`screenQueryParams`), «Фокус» карточек (`timeline-api.ts`, `done=false`), календарь дня в форме задачи (`task-form.tsx`, `done: 'all'`).
- Без него: приёмочные шаги «Фокус», «Список справ» и передача задач получают выполненные задачи и падают.
- Требование: [Что сделать](../issues/39-tasks-done-default-and-preview.md#что-сделать), п. 4
- Риски и пробелы test-ов: e2e локально не запускались (правило лёгких прогонов); их проверяет CI.

## 6. Что сознательно не меняли

- `screenQueryParams` (`tasks-screen-api.ts`): экран уже слал `done` в каждом запросе с тикета 35; изменён только комментарий.
- `timeline-api.ts` и `task-form.tsx`: уже передают `done` явно; в `tasks-api.ts` поправлен только комментарий к `TaskListQuery.done`, в `fake-tasks-api.ts` — умолчание подставного клиента на `all`, как у API.

## 7. Как проверено

- `pnpm vitest run apps/api/src/tasks/filter-id.test.ts` — exit 0, 14 тестов; до правки `list.ts` новый тест был красным.
- `pnpm vitest run apps/api/src/tasks/tasks.test.ts` — exit 0, 28 тестов (ожидания `overdue=false` и запроса без `done` — по новому умолчанию).
- `pnpm vitest run --no-file-parallelism apps/api/src/tasks/ apps/api/src/acceptance/crm-tasks.acceptance.test.ts apps/api/src/acceptance/crm-filters.acceptance.test.ts` — 104 теста зелёные; файл `tasks.test.ts` в этом прогоне упал по таймауту `beforeAll` под нагрузкой машины и прошёл отдельно (строка выше).
- `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx` — exit 0, 37 тестов; до правки `previewFilter` тесты предпросмотра были красными (число 8 вместо 7).
- `pnpm vitest run apps/web/src/routes/tasks/tasks-screen-api.test.ts apps/web/src/components/timeline/timeline-api.test.ts apps/web/src/components/task-form/task-form.test.tsx --testTimeout=60000` — exit 0, 24 теста.
- `gate fast` (lint и typecheck) — exit 0.
- Мутант «условие по `done` в редакторе не даёт `doneByFilter`» — красный в `tasks-page.test.tsx`.
- e2e локально не запускались (правило лёгких прогонов); их проверяет CI.

## Проверить себя

1. Почему экран «Задачі» не изменил выдачу, хотя API поменял умолчание?
   - Ответ: экран и раньше слал `done` в каждом запросе (`false` или `all`), а явный `done` API применяет как прежде.
   - Строки: `apps/api/src/tasks/list.ts:209-210`
2. Что покажет предпросмотр фильтра «Задача виконана = Так» при снятой галочке и почему?
   - Ответ: выполненные задачи: условие по `done` в дереве редактора даёт `doneByFilter`, и уходит `done=all` — выдачу решает фильтр.
   - Строки: `apps/web/src/routes/tasks/tasks-page.tsx:422-424`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: [low, вне диффа] apps/web/src/routes/tasks/tasks-page.tsx:420 — предпросмотр фильтра задач не учитывает быстрые фильтры списка («Власники», период): при «Власники: Я» число предпросмотра может расходиться со списком; тест сверяет только «Власники: Усі». [info] внешние клиенты ключа API, полагавшиеся на умолчание «только открытые», теперь получают и выполненные — решение владельца 2026-12-05.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 63627
>
> Не проверено: мутант list.ts:209 повторно (проверены два мутанта предпросмотра); e2e локально.

Code: `apps/web/src/routes/tasks/tasks-page.tsx:420-420` · key lines: 420

```tsx
    const found = await api.list(projectId, {
```
