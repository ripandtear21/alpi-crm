# Типы задач в настройках проекта и стартовый набор из Pipedrive

Type: task
Status: done 2026-12-03T01:00Z
PR: #106
Branch: crm-tasks/02
Blocked by: 01
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункт 2); .scratch/crm-tasks/spec.md («Стартовые типы задач»); docs/research/our-pipedrive.md (раздел 3)

## Что сделать

1. API `apps/api/src/task-types/`: `GET /v1/task-types` (сессией и ключом API, с архивными по `?archived=true`), `POST`, `PATCH /:id` (название, значок, архив), `PUT /v1/task-types/order` (порядок) — по праву на справочники проекта, как у причин проигрыша (`apps/api/src/lost-reasons/lost-reasons.ts`); изменение — запись в журнал (`apps/api/src/audit/record.ts`). Подключить в `apps/api/src/app.ts` рядом с `/lost-reasons` (строка 182). OpenAPI.
2. Стартовый набор — решение владельца 2026-12-02, ровно эти 22 названия (эмодзи — часть названия) в этом порядке: КОНСУЛЬТАЦІЯ, Новий лід Ефір, Дожим, Очікую оплату, Доплата, Мессенджер, Зв'язатися, Дізнатись рішення, Передзвонити, Звонок 📞, Фоллоу-ап ⬆️, 1-я Встреча 👫, 2-я Встреча 👫, Повторная встреча 🔄, Встреча не состоялась ❌, Встреча ✅, Задача, Входящий звонок, Пропущенный звонок, Исходящий звонок, Допродаж, переглянув повторно ефір, Повторно на вебі; тестовый «1» не переносится. Значки — из таблицы `spec.md` («Стартовые типы задач»); перед началом сверить их с иконками типов в «Настройки → Типы активностей» нашего Pipedrive и записать расхождения в «Результат». Набор ставится при создании проекта (`apps/api/src/projects/projects.ts`) и разовой вставкой новой миграцией во все существующие проекты, где типов ещё нет.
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

- [ ] Тест: новый проект получает ровно 22 типа владельца — названия совпадают посимвольно, включая эмодзи, порядок тот же, без «1»; миграция вставляет их в проект без типов и не трогает проект, где типы уже есть.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/task-types/task-types.test.ts` exit 0 · mac - · c7815632e0c9370519f380d8d46ef9f4c9fcc4a5
  - evidence: review pass · PR #106 · - - · 8b10ae7f3d426ecdc4097b5d5d2e117a4bc48add
- [ ] Тест прав: без права на справочники — `403` на изменение; ключ API — только чтение (`POST` ключом — `403 API_KEY_NOT_ALLOWED`).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/task-types/task-types.test.ts` exit 0 · mac - · c7815632e0c9370519f380d8d46ef9f4c9fcc4a5
  - evidence: review pass · PR #106 · - - · 8b10ae7f3d426ecdc4097b5d5d2e117a4bc48add
- [ ] Тест изоляции: тип проекта A не виден и не меняется из контекста B (`404`).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/task-types/task-types.test.ts` exit 0 · mac - · c7815632e0c9370519f380d8d46ef9f4c9fcc4a5
  - evidence: review pass · PR #106 · - - · 8b10ae7f3d426ecdc4097b5d5d2e117a4bc48add
- [ ] Тест: архивный тип не возвращается без `?archived=true`; дубль названия — `409`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/task-types/task-types.test.ts` exit 0 · mac - · c7815632e0c9370519f380d8d46ef9f4c9fcc4a5
  - evidence: review pass · PR #106 · - - · 8b10ae7f3d426ecdc4097b5d5d2e117a4bc48add
- [ ] Тест красный на мутанте: если маршрут изменения типа не проверяет право на справочники, тест `403` падает; если поиск типа по id не ограничен проектом (в коде и RLS), тест `404` для типа проекта B падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/task-types/task-types.test.ts -t <403 and 404 tests>` exit 1 on each mutant, exit 0 restored; details in Результат · mac - · c7815632e0c9370519f380d8d46ef9f4c9fcc4a5
  - evidence: review pass · PR #106 · - - · 8b10ae7f3d426ecdc4097b5d5d2e117a4bc48add
- [ ] Тест экрана: добавление, значок, перестановка и архив.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/task-types-page.test.tsx` exit 0 · mac - · c7815632e0c9370519f380d8d46ef9f4c9fcc4a5
  - evidence: review pass · PR #106 · - - · 8b10ae7f3d426ecdc4097b5d5d2e117a4bc48add
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47005016132 · ci - · 8b10ae7f3d426ecdc4097b5d5d2e117a4bc48add

## Результат

- API `apps/api/src/task-types/task-types.ts` (подключено в `apps/api/src/app.ts` рядом с `/lost-reasons`): `GET /v1/task-types` (сессией и ключом API; архивные — только с `?archived=true`), `POST /v1/task-types` (`name`, `icon`; без `icon` — `task`), `PATCH /v1/task-types/:id` (`name`, `icon`, `archived`), `PUT /v1/task-types/order` (`ids` — все типы проекта вместе с архивными; не тот набор — `400 INVALID_ORDER`). Ответ — `{ id, name, icon, position, archivedAt }`; `position` — столбец `task_type.sort`. Дубль названия (без учёта регистра, среди неархивных) — `409 TASK_TYPE_NAME_TAKEN`, в том числе при возврате из архива. Чужой или несуществующий тип — `404 NOT_FOUND`: поиск по id и проекту запроса (`lockType`, `task-types.ts:80-90`) и под RLS.
- OpenAPI: в `/api/v1/openapi.json` — только `get /task-types` с примером (`apps/api/src/task-types/openapi.ts`); изменение ключу закрыто (`403 API_KEY_NOT_ALLOWED`).
- Журнал: `task_type.created`, `task_type.updated` (было/стало названия, значка, архива), `task_type.reordered` — коды в `packages/shared/src/audit.ts`, подписи в `apps/web/src/locales/{uk,ru}/audit.json` и `apps/web/src/routes/settings/audit-page.tsx`.
- Стартовый набор — `STARTER_TASK_TYPES` в `apps/api/src/task-types/starter.ts`: 22 названия посимвольно как в тикете и в `spec.md` (сверено скриптом по байтам, эмодзи `⬆️` — U+2B06 U+FE0F), порядок `sort` 1–22, без «1». Новый проект получает их в той же транзакции, что `create_project` (`apps/api/src/projects/projects.ts:63-72`). Миграция `packages/db/migrations/0037_task_type_starter.ts` вставляет набор (свой снимок списка) во все проекты без типов — ни действующих, ни архивных; проект с типами не трогает; `down` типы не удаляет (их могли изменить), повторный `up` не дублирует.
- Экран «Налаштування → Типи задач» — `apps/web/src/routes/settings/task-types-page.tsx`, маршрут `settings/task-types` в `apps/web/src/router.tsx`, ссылка в `settings-page.tsx` после «Причини програшу», переводы — раздел `taskTypes` в `apps/web/src/locales/{uk,ru}/settings.json`. Значок — линейная иконка 24×24 (линия 1.5, `currentColor`) на каждый из 12 ключей: `call` — трубка, `meeting` — двое людей, `task` — квадрат с галочкой, `deadline` — часы, `email` — конверт, `lunch` — чашка, `bell` — колокольчик, `tool` — гаечный ключ, `finish` — флажок, `suitcase` — портфель, `bubble` — облачко сообщения, `linegraph` — растущий график. Набора иконок в клиенте нет: фигуры в компоненте `TaskTypeIcon` (экспорт из `task-types-page.tsx`).
- Сверка значков с «Настройки → Типы активностей» нашего Pipedrive: **не проверено** — из сессии исполнителя доступа к Pipedrive нет. Значки взяты из таблицы `spec.md` «Стартовые типы задач» (ключи `icon_key`, прочитаны из `/api/v1/activityTypes` 2026-12-02).
- Мутанты (проверено 2026-12-03, один прогон каждого, откачены): (1) у `PATCH /:id` убран `requirePermission('pipelines', 'edit')` — тест «без права на справочники — 403…» красный: `PATCH /task-types/<id>: expected 200 to be 403`; (2а) из `lockType` и `update` убран фильтр `project_id` — тест «тип проекта A не виден и не меняется из контекста B (404)» зелёный (держит RLS); (2б) то же плюс `alter table task_type disable row level security` в тесте — тест красный: `{"name":"Захоплено з Б"}: expected 200 to be 404`; (2в) фильтр в коде на месте, RLS выключена — `404` держится, тест падает только на последней проверке RLS (строки проекта A видны в контексте B). Ещё: без фильтра архивных в списке — красные «архивный тип не возвращается…» и «ключ API — только чтение…»; без проверки длины списка в порядке — красный «порядок: … неполный список — 400».
- `pnpm verify` (2026-12-03): lint и typecheck — exit 0; тесты целиком зелёными не прошли ни разу из трёх прогонов при нагрузке машины около 27 — падали по одному-два чужих теста на гонке и тайм-аутах (`webhook-endpoints/catch-up.test.ts` — известный нестабильный; `deals/transfer.test.ts`, `fields/values.test.ts` — тайм-аут 30 с), каждый из них отдельно — exit 0. Пункт 7 «Done when» не отмечен: ждёт зелёного CI.

Решено без владельца — подтвердить:
- Читать типы — право «Задачі: бачити» (тип выбирают в задаче); менять — «Воронки та етапи», как причины проигрыша: отдельного права на справочники в каталоге нет.
- Подписи значков в выборе: uk — Дзвінок, Зустріч, Задача, Дедлайн, Лист, Обід, Дзвіночок, Інструмент, Прапорець, Портфель, Повідомлення, Графік (ru — так же по-русски).
- Проект, созданный служебной функцией `createProject` из `@alpi/db` (`pnpm seed`, стенд e2e), стартового набора не получает — его ставит только `POST /projects`. Тикету 12 (сид задач) — вызвать `insertStarterTaskTypes` из `apps/api/src/task-types/starter.ts`.

Вне списка файлов тикета (нужно для пунктов тикета):
- `packages/shared/src/audit.ts`, `apps/web/src/locales/{uk,ru}/audit.json`, `apps/web/src/routes/settings/audit-page.tsx` — коды и подписи журнала для типов задач: без кода в `PROJECT_AUDIT_ACTIONS` запись через `recordInRequest` не проходит проверку типов.
- Жёсткие списки миграций в тестах — добавлена `0037_task_type_starter`: `packages/db/src/project-isolation.test.ts`, `apps/api/src/notes/migration.test.ts`, `apps/api/src/trash/migration.test.ts`, `apps/api/src/history/undo/migration.test.ts`.
