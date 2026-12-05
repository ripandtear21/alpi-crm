# «Зберегти вибрані стовпці з фільтром» и «Попередній перегляд» в редакторе фильтра

Type: task
Status: done 2026-12-05T01:24Z
PR: #185
Branch: crm-filters/23
Blocked by: 04, 07, 08, 18, 22
Source: ответ владельца 2026-12-03 на «Решено без владельца — подтвердить» (в редакторе фильтра Pipedrive — галочка «Сохранить выбранные столбцы с фильтром» и «Предварительный просмотр» — «тоже сделать»; spec.md, ответ 12); .scratch/crm-filters/spec.md («Модель данных» — `saved_filter.columns`, «Меню «Фільтр»», «API»); после 08, 18 и 22 — они правят `list-view.tsx`, экран «Задачі», `filter-menu/**` и `filter-editor.tsx`

## Что сделать

Отдельный тикет, а не расширение 01, 04 и 07: те уже большие и к этой волне слиты.

1. Модель: новая миграция (номер — следующий в `main`) — `saved_filter.columns jsonb` (пусто — фильтр столбцы не меняет; массив строк до 50 элементов — ограничение базы). Типы — `packages/db/src/schema.ts`. Стартовые фильтры (тикет 29) — как любые общие: столбцы меняет тот, кто может изменить фильтр; созданные стартовым набором — без столбцов.
2. Ключи столбцов: `LIST_COLUMNS` сущности (`packages/shared/src/filters/index.ts`), `custom.<id>`; для задач список `TASK_COLUMNS` переезжает из `apps/web/src/routes/tasks/task-columns.ts` в `packages/shared/src/saved-filters/`, экран импортирует его оттуда. Проверка — функция в `packages/shared/src/saved-filters/`.
3. API `/v1/filters` (`apps/api/src/saved-filters/**`): `columns` в `POST`, `PATCH` и в ответе `GET`; неизвестный ключ или чужая сущность — `400 INVALID_FILTER` с `path`; код пользовательского поля другой сущности — `422 CUSTOM_FIELD_UNKNOWN`. Описание OpenAPI. Ключ API тоже может задать столбцы (поле данных фильтра, прав не добавляет).
4. Редактор (`apps/web/src/routes/deals/list/filter-editor.tsx`): галочка «Зберегти вибрані стовпці з фільтром» в окне «Зберегти» — сохраняет текущие столбцы списка в их порядке; при изменении фильтра со столбцами галочка уже стоит. Кнопка «Попередній перегляд» — под условиями первые 10 записей (название и 2–3 столбца) и число «N угод / людей / організацій / задач» по текущим условиям, без сохранения и без смены списка за редактором; запрос — существующий список сущности с `filter=` и `limit=10` плюс счётчик; ошибка условия — текст под кнопкой.
5. Список (`apps/web/src/routes/deals/list/list-view.tsx` — сделки, контакты, организации; `apps/web/src/routes/tasks/tasks-page.tsx` — задачи): выбор фильтра со столбцами ставит их вместо текущих (и записывает в `localStorage`, как ручной выбор — `list-view.tsx:59-83`); столбец удалённого или скрытого от роли поля пропускается. Фильтр без столбцов столбцы не меняет. На канбане столбцы фильтра не применяются.
6. Переводы — `filters` (uk, ru).

## Where in code

- `packages/db/migrations/00NN_saved_filter_columns.ts` — новое; `packages/db/src/schema.ts`
- `packages/shared/src/saved-filters/**`
- `apps/api/src/saved-filters/**` и тесты
- `apps/web/src/components/filter-menu/**` (выбор фильтра отдаёт его `columns`), `apps/web/src/routes/deals/list/filter-editor.tsx`, `list-view.tsx`
- `apps/web/src/routes/tasks/tasks-page.tsx`, `task-columns.ts`
- `apps/web/src/locales/{uk,ru}/filters.json`
- тесты рядом

## Done when

- [ ] Тест API: `POST` с `columns` сохраняет и `GET` отдаёт их в том же порядке; `PATCH` с `null` снимает; неизвестный ключ и столбец контактов у фильтра сделок — `400` с `path`; 51 столбец — `400`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/columns.test.ts` exit 0 · mac - · 7a9c76ff818f14b97e72c24132e66524f004cc5f
  - evidence: review pass · PR #185 · - - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47453574656 · ci - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
- [ ] Тест редактора: галочка сохраняет текущие столбцы; без галочки `columns` не отправляется; «Попередній перегляд» показывает первые записи и число по условиям, не сохраняя фильтр и не меняя список.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/filter-editor.test.tsx` exit 0 · mac - · 7a9c76ff818f14b97e72c24132e66524f004cc5f
  - evidence: review pass · PR #185 · - - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47453574656 · ci - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
- [ ] Тест списка сделок: выбрать фильтр со столбцами — столбцы фильтра на месте; сменить столбцы, выбрать другой фильтр без столбцов — столбцы не меняются; столбец удалённого пользовательского поля пропущен. То же — на экране «Задачі».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/filter-columns.test.tsx` exit 0; `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 · mac - · 7a9c76ff818f14b97e72c24132e66524f004cc5f
  - evidence: review pass · PR #185 · - - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47453574656 · ci - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
- [ ] Тест красный на мутанте: если выбор фильтра перестаёт ставить его столбцы, тест списка падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · мутант list-view.tsx (выбор фильтра не ставит столбцы): `pnpm vitest run apps/web/src/routes/deals/list/filter-columns.test.tsx` exit 1, 2 теста красные · mac - · 7a9c76ff818f14b97e72c24132e66524f004cc5f
  - evidence: review pass · PR #185 · - - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
- [ ] Миграция применяется на чистую базу и на базу с фильтрами и откатывается.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/saved-filter-columns.test.ts` exit 0; `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 7a9c76ff818f14b97e72c24132e66524f004cc5f
  - evidence: review pass · PR #185 · - - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47453574656 · ci - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 7a9c76ff818f14b97e72c24132e66524f004cc5f
  - evidence: review pass · PR #185 · - - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47453574656 · ci - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47453574656 · ci - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
- [ ] Задание CI зелёное на ветке (ссылка на запуск).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47453574656 · ci - · ad4f9cd340f49e8f77cc771736a2cf72201d4fa9
- [ ] (manual) Владелец сверил галочку и «Попередній перегляд» с редактором нашего Pipedrive (отметка с датой в этом тикете).

## Результат

- **Мутант (пункт «Тест красный на мутанте»), проверен один раз, 2026-12-05.** В `apps/web/src/routes/deals/list/list-view.tsx` (функция `select`) условие `if (columns.length > 0)` заменено на `if (false)`: выбор фильтра перестаёт ставить его столбцы. `pnpm vitest run apps/web/src/routes/deals/list/filter-columns.test.tsx` → exit 1: красные «выбор фильтра со столбцами ставит их по порядку…» и «сменить столбцы и выбрать фильтр без столбцов…» (`expected [ 'Назва', 'Етап', 'Статус', …(4) ] to deeply equal [ 'Сума', 'Назва', 'Бал' ]`). Файл возвращён из сохранённой копии; без мутанта тест зелёный (4 из 4).
- **Решения ранней проверки (приняты оркестратором волны, 2026-12-05; подтвердить).** (а) Снять галочку у фильтра со столбцами — `PATCH` с `columns: null`, столбцы снимаются; у фильтра без столбцов без галочки `columns` не отправляется. (б) Пустой массив `columns` — `400 INVALID_FILTER` с `path: columns` (в OpenAPI — `minItems: 1`).
- **Trail.** Решено без владельца (оркестратор волны, 2026-12-05): дополнительно правились `apps/web/src/routes/deals/list/lists-api.ts` (необязательный `limit` страницы — «Попередній перегляд» просит `limit=10`), подставной `fake-lists-api.ts` (тот же `limit`) и `packages/db/src/project-isolation.test.ts` (список миграций — `0046_saved_filter_columns`).
- **«Попередній перегляд» задач.** Счётчика задач у API нет (API задач вне тикета): перегляд берёт существующий список экрана по условиям редактора со всеми статусами, число — длина ответа (до 1000, дальше — с «≈»), строки — первые 10. `tasks-screen-api.ts` не менялся: с `limit` число было бы не больше 10.
- **Ответ API.** `columns` в ответе — без столбцов пользовательских полей, которых тот, кто спрашивает, не видит (архив, удалено, скрыто от роли); не осталось ни одного — `null`. Список дополнительно пропускает такие столбцы сам, пока поля не загружены.
- **Канбан.** На канбане столбцы фильтра не применяются; галочки и «Попередній перегляд» в редакторе канбана нет — `kanban-page.tsx` (тикет 19) не передаёт редактору `columns` и `preview`.
