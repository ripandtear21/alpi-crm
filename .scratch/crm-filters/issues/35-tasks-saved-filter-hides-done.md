# «Задачі» с сохранённым фильтром: выполненные скрыты, пока «Показати виконані» не отмечена

Type: task
Status: done 2026-12-05T18:05Z
PR: #202
Branch: crm-filters/35
Risk: —
Blocked by: None — can start immediately
Source: owner-check fail 2026-12-05 of crm-filters 11, item 6 — 30-rework-11-item-6.md (дефект 5 «мешает»); .scratch/crm-filters/spec.md («API», «Выполненные задачи»; «Меню «Фільтр»», список задач; «Приёмка владельцем», шаг 10)

## Что сделать

Приоритет: **мешает** (шаг 10 сценария «Приёмка владельцем»).

Что видел владелец: на экране «Задачі» с сохранённым фильтром «Тип = Передзвонити І Угода: етап = Новий лід» вкладка «Список справ» показывает 7 выполненных задач (сентябрь–ноябрь), хотя «Показати виконані» не отмечена. Запрос — `/v1/tasks?filter_id=…&limit=200`, без `done`. В Pipedrive «Список дел» — только открытые.

Причина в коде: `apps/web/src/routes/tasks/tasks-screen-api.ts:104-108` — без галочки параметр `done=false` шлётся только без сохранённого фильтра; с `filter_id` — не шлётся. API ведёт себя по спецификации (с `filter_id` умолчания `done=false` нет, явный `done` применяется — `spec.md`, «Выполненные задачи»); менять API не нужно, неправ экран: галочка показывает «выполненные скрыты», а они видны.

1. **Экран.** Галочка «Показати виконані» снята — экран шлёт `done=false` и с сохранённым фильтром, и с несохранённым; отмечена — `done=all`, как сейчас.
2. **Фильтр по выполнению.** Если в выбранном фильтре (сохранённом — по его `conditions` из `GET /v1/filters`, или несохранённом) есть условие по полю `done`, экран `done` не шлёт: выдачу решает фильтр; галочка в этом случае недоступна с подсказкой «Виконання задає фільтр» (переводы `tasks`, uk и ru). По решению оркестратора 2026-12-05 при условии по `done` экран шлёт `done=all` — см. «Результат».
3. Фейковый API экрана (`fake-tasks-screen-api.ts`) — те же правила.

## Where in code

- `apps/web/src/routes/tasks/tasks-screen-api.ts`, `tasks-screen-api.test.ts`
- `apps/web/src/routes/tasks/tasks-page.tsx` (сбор `TasksScreenQuery`, строки 246-253; состояние галочки), `tasks-page.test.tsx`
- `apps/web/src/routes/tasks/fake-tasks-screen-api.ts`
- `apps/web/src/locales/uk/tasks.json`, `apps/web/src/locales/ru/tasks.json`

## Done when

- [ ] Тест параметров: без галочки с `filterId` — `done=false`; с галочкой — `done=all`; фильтр с условием по `done` — `done=all` (выдачу решает фильтр, и с filter_id, и без).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-screen-api.test.ts apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/routes/tasks/tasks-route.test.tsx --testTimeout=60000` exit 0 · mac - · 7032dbe
  - evidence: review pass · PR #202 · - - · 725e379c58c91f069daea9626d7d66ea924bfa23
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47546501208 · ci - · 725e379c58c91f069daea9626d7d66ea924bfa23
- [ ] Тест экрана: сохранённый фильтр задач, у которого есть выполненные задачи, без галочки показывает только открытые, с галочкой — и выполненные; фильтр «Виконана = так» показывает выполненные, галочка недоступна.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-screen-api.test.ts apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/routes/tasks/tasks-route.test.tsx --testTimeout=60000` exit 0 · mac - · 7032dbe
  - evidence: review pass · PR #202 · - - · 725e379c58c91f069daea9626d7d66ea924bfa23
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47546501208 · ci - · 725e379c58c91f069daea9626d7d66ea924bfa23
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47546501208 · ci - · 725e379c58c91f069daea9626d7d66ea924bfa23

## Результат

- 2026-12-05, решение оркестратора по REJECTED: done=all вместо пропуска done — без filter_id API подставляет done=false.
