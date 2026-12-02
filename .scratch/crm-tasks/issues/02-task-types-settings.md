# Типы задач в настройках проекта и стартовый набор из Pipedrive

Type: task
Status: open
Blocked by: 01
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункт 2); .scratch/crm-tasks/spec.md («Стартовые типы задач»); docs/research/our-pipedrive.md (раздел 3)

## Что сделать

1. API `apps/api/src/task-types/`: `GET /v1/task-types` (сессией и ключом API, с архивными по `?archived=true`), `POST`, `PATCH /:id` (название, значок, архив), `PUT /v1/task-types/order` (порядок) — по праву на справочники проекта, как у причин проигрыша (`apps/api/src/lost-reasons/lost-reasons.ts`); изменение — запись в журнал (`apps/api/src/audit/record.ts`). Подключить в `apps/api/src/app.ts` рядом с `/lost-reasons` (строка 182). OpenAPI.
2. Стартовый набор — 22 типа и значки из таблицы `spec.md`, в этом порядке: при создании проекта (`apps/api/src/projects/projects.ts`) и разовой вставкой новой миграцией во все существующие проекты, где типов ещё нет.
3. Экран «Налаштування → Типи задач»: список со значком, перестановка, добавление, переименование, выбор значка из набора, архив и возврат из архива — по образцу `apps/web/src/routes/settings/lost-reasons-page.tsx` и `directory-controls.tsx`; ссылка в `settings-page.tsx` (рядом со строками 78-79), маршрут в `router.tsx` (образец — `lostReasonsRoute`, строка 407). Переводы uk/ru — `apps/web/src/locales/{uk,ru}/settings.json`.

## Where in code

- `apps/api/src/task-types/**` — новое
- `apps/api/src/app.ts` — подключение маршрута
- `apps/api/src/projects/projects.ts` — стартовый набор при создании проекта
- `packages/db/migrations/**` — новая миграция со стартовым набором для существующих проектов
- `apps/web/src/routes/settings/task-types-page.tsx`, `task-types-api.ts`, `fake-task-types-api.ts` — новое
- `apps/web/src/routes/settings/settings-page.tsx`, `apps/web/src/router.tsx`
- `apps/web/src/locales/{uk,ru}/settings.json`
- тесты рядом

## Done when

- [ ] Тест: новый проект получает 22 типа в порядке `spec.md`, без «1»; миграция вставляет их в проект без типов и не трогает проект, где типы уже есть.
- [ ] Тест прав: без права на справочники — `403` на изменение; ключ API — только чтение (`POST` ключом — `403 API_KEY_NOT_ALLOWED`).
- [ ] Тест изоляции: тип проекта A не виден и не меняется из контекста B (`404`).
- [ ] Тест: архивный тип не возвращается без `?archived=true`; дубль названия — `409`.
- [ ] Тест красный на мутанте: если маршрут изменения типа не проверяет право на справочники, тест `403` падает; если поиск типа по id не ограничен проектом (в коде и RLS), тест `404` для типа проекта B падает (проверено один раз, результат в «Результат»).
- [ ] Тест экрана: добавление, значок, перестановка и архив.
- [ ] `pnpm verify` зелёный.

## Результат
