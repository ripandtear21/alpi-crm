# Задачи: `/v1/tasks` без `done` — все задачи; предпросмотр фильтра задач по галочке «Показати виконані»

Type: task
Status: done 2026-12-05T23:15Z
PR: #218
Branch: crm-filters/39
Risk: —
Blocked by: None — can start immediately
Source: решение владельца 2026-12-05 (вопрос 3: «/v1/tasks без done — все задачи (и открытые, и выполненные) и с filter_id, и без него, как в API Pipedrive; экран передаёт done сам»); отчёт приёмки 2026-12-05 («предпросмотр в фильтре задач считает выполненные при снятой „Показати виконані“ (194 против 118)»); .scratch/crm-filters/spec.md («Выполненные задачи»)

Порядок: тикет правит `apps/api/src/tasks/list.ts` и `apps/web/src/routes/tasks/tasks-page.tsx` — те же файлы, что `crm-pipedrive-look/36` (13 колонок списка задач). Начинать после слияния его PR.

## Что сделать

1. **API.** `GET /v1/tasks` (и сессией, и ключом) без параметра `done` отдаёт все задачи — открытые и выполненные — и с `filter_id`, и без него. Сейчас без `filter_id` умолчание `done=false` (`apps/api/src/tasks/list.ts:150`). Явный `done=false|true|all` применяется как сейчас. OpenAPI (`apps/api/src/tasks/openapi.ts`) — описание параметра `done`.
2. **Экран «Задачі».** Экран всегда передаёт `done` сам: галочка «Показати виконані» снята — `done=false`, отмечена — `done=all`; при условии по `done` в фильтре — правило тикета 35 (`done=all`). Проверить, что после п. 1 выдача экрана не меняется (`tasks-screen-api.ts`, `fake-tasks-screen-api.ts`).
3. **Предпросмотр фильтра задач** (`previewFilter`, `apps/web/src/routes/tasks/tasks-page.tsx:406`). Сейчас он всегда берёт выполненные (`withDone: true`), поэтому при снятой галочке число больше, чем в списке (194 против 118). Предпросмотр следует галочке так же, как список: снята — только открытые, отмечена — все; условие по `done` в фильтре — решает фильтр.
4. Другие вызовы `/v1/tasks` в вебе (карточки сделки, контакта, организации и т. п.), которые полагались на умолчание `done=false`, передают `done=false` явно — пройти все и перечислить в «Результат».

## Where in code

- `apps/api/src/tasks/list.ts`, `apps/api/src/tasks/openapi.ts` и тесты рядом
- `apps/web/src/routes/tasks/tasks-page.tsx`, `tasks-screen-api.ts`, `fake-tasks-screen-api.ts` и тесты рядом
- клиенты `/v1/tasks` в `apps/web/src` (п. 4) — по одной строке
- `.scratch/crm-filters/stories/39-tasks-done-default-and-preview.md` — Code story PR

## Done when

- [ ] Тест API: без `done` — открытые и выполненные, без `filter_id` и с ним, сессией и ключом; явный `done=false` — только открытые.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/tasks/filter-id.test.ts` exit 0 · mac - · e805aeddfeb3346462bc108be53e1a8290e6fce8
  - evidence: review pass · PR #218 · - - · 41b5909346e532642682238e835fd3553a9368e1
- [ ] Тест экрана: при снятой «Показати виконані» предпросмотр фильтра показывает то же число, что список (без выполненных); при отмеченной — с выполненными.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 · mac - · e805aeddfeb3346462bc108be53e1a8290e6fce8
  - evidence: review pass · PR #218 · - - · 41b5909346e532642682238e835fd3553a9368e1
- [ ] Тест: экран «Задачі» и прочие клиенты из п. 4 шлют `done` явно; выдача экрана не изменилась.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-screen-api.test.ts apps/web/src/components/timeline/timeline-api.test.ts apps/web/src/components/task-form/task-form.test.tsx --testTimeout=60000` exit 0 · mac - · e805aeddfeb3346462bc108be53e1a8290e6fce8
  - evidence: review pass · PR #218 · - - · 41b5909346e532642682238e835fd3553a9368e1
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47578600751 · ci - · 41b5909346e532642682238e835fd3553a9368e1

## Результат

Клиенты `GET /v1/tasks` (п. 4):
- `apps/web/src/routes/tasks/tasks-screen-api.ts` (`screenQueryParams`) — экран «Задачі», его предпросмотр фильтра и календарь «Задачі» (`calendar/tasks-calendar-page.tsx`, `withDone: true`): `done` в каждом запросе с тикета 35, без изменений.
- `apps/web/src/components/timeline/timeline-api.ts` (`openTasks`, «Фокус» карточек сделки, контакта, организации) — уже `done=false`, без изменений.
- `apps/web/src/components/task-form/tasks-api.ts` (`list`) — единственный вызов, календарь дня в форме задачи (`task-form.tsx`), уже шлёт `done: 'all'`; поправлен комментарий к `TaskListQuery.done`, подставной `fake-tasks-api.ts` без `done` теперь отдаёт все, как API.
- В `apps/web/src/routes/deals/$dealId/*` вызовов `/v1/tasks` нет.
- Полагались на старое умолчание и теперь шлют `done=false` явно: помощник `tasks()` в `apps/api/src/acceptance/crm-tasks.acceptance.test.ts`, три вызова в `e2e/crm-tasks-acceptance.spec.ts` (задачи сделки при подготовке и в шаге 3, задачи других менеджеров в шаге 8).
