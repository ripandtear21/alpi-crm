# Задачи: `/v1/tasks` без `done` — все задачи; предпросмотр фильтра задач по галочке «Показати виконані»

Type: task
Status: claimed 2026-12-05T21:25Z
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
- [ ] Тест экрана: при снятой «Показати виконані» предпросмотр фильтра показывает то же число, что список (без выполненных); при отмеченной — с выполненными.
- [ ] Тест: экран «Задачі» и прочие клиенты из п. 4 шлют `done` явно; выдача экрана не изменилась.
- [ ] `pnpm verify` зелёный.

## Результат
