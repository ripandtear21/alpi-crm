# Список задач: 13 колонок Pipedrive, телефон и email контакта, просроченные красным

Type: task
Status: claimed 2026-12-05T18:54Z
Branch: crm-pipedrive-look/36
Blocked by: 35
Source: решение владельца 2026-12-04 (пункт 2 — «колонки списков»); .scratch/crm-pipedrive-look/spec.md («Задачи»); docs/research/pipedrive-parity.md (строки 13.7, 13.8); экран Pipedrive — docs/research/pipedrive-screens.md (§5.1: колонки по умолчанию, «Строки»)

## Что сделать

1. Колонки (`routes/tasks/task-columns.ts`): добавить `contactPhone`, `contactEmail` (основные телефон и email первого контакта задачи), `doneAt` («Час виконання»). По умолчанию — 13 в порядке Pipedrive: Виконано, Тема, Тип, Угода, Результат, Контакт, Email контакту, Телефон контакту, Організація, Дата, Тривалість, Відповідальний, Час виконання.
2. API списка задач (`apps/api/src/tasks/list.ts`): телефон и email контакта (с учётом охвата контактов и скрытых полей) и `doneAt`. OpenAPI.
3. Строки (`tasks-page.tsx`, `tasks-page.css`): у просроченной невыполненной задачи тема, сделка и контакт — цветом опасности (как в Pipedrive — красным); у созданных за последние 24 часа — метка «Нове». Тема — с иконкой типа (`components/task-type-icon`). Телефон и email — ссылки `tel:` / `mailto:`.
4. Переводы — `tasks`.

## Where in code

- `apps/web/src/routes/tasks/task-columns.ts`, `tasks-page.tsx`, `tasks-page.css`, `tasks-screen-api.ts`, `fake-tasks-screen-api.ts`
- `apps/api/src/tasks/list.ts`, `apps/api/src/tasks/openapi.ts`
- `apps/web/src/locales/{uk,ru}/tasks.json`
- `packages/shared/src/saved-filters/columns.ts` — новые ключи `TASK_COLUMNS` (по нему API проверяет столбцы фильтра задач; принято оркестратором после раннего ревью)
- тесты рядом

## Done when

- [ ] Тест API: телефон и email контакта в выдаче; контакт вне охвата — без них.
- [ ] Тест экрана: колонки по умолчанию в порядке Pipedrive; просроченная задача выделена (класс и доступное описание «прострочено»), выполненная — нет; метка «Нове» у новой.
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
