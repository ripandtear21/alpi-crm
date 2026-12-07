# Панель «Налаштування стовпців»: поиск, порядок перетаскиванием, вкладки «Угода / Контакт / Організація»

Type: task
Status: done 2026-12-07T03:44Z
PR: #277
Branch: crm-pipedrive-look/15
Blocked by: 14
Source: решение владельца 2026-12-04 (пункт 2 — «колонки списков»); .scratch/crm-pipedrive-look/spec.md («Списки»); docs/research/pipedrive-parity.md (строка 5.7); экран Pipedrive — docs/research/pipedrive-screens.md (§2.4 «Настройка столбцов»); после `crm-filters/23`

## Что сделать

Повторяет панель «Настройка столбцов» Pipedrive (`pipedrive-screens.md` §2.4).

1. `components/column-panel/` (новое): шестерёнка в правом углу шапки таблицы открывает панель справа. Сверху поиск по названию колонки. «Видимі (N)» — список с флажками, порядок меняется перетаскиванием и с клавиатуры (кнопки «вище / нижче» или стрелки с модификатором — объявляются live-областью). «Невидимі» — вкладки «Угода / Контакт / Організація» (вкладки контакта и организации заполняет тикет 16; до него — только «Угода»). Внизу «Стовпці за замовчуванням», «Скасувати», «Зберегти».
2. Подключить вместо окна «Колонки списку» в `list-view.tsx` (сделки, контакты, организации) и вместо выбора колонок экрана задач (`tasks-page.tsx`). Сохранение — механизм тикета 14.
3. Порядок колонок таблицы — как в панели.
4. Переводы — `lists`, `tasks`.
5. Из отчёта о вёрстке (`/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md`, п. 13, скриншот `21-column-settings`): у старого окна нет «Скасувати», флажки читаются зигзагом. В новой панели флажки — одним столбцом сверху вниз (или `column-count: 2` сверху вниз), подвал «Скасувати» / «Зберегти» прилипает к низу — как окна тикета 49.

## Where in code

- `apps/web/src/components/column-panel/**` (новое)
- `apps/web/src/routes/deals/list/list-view.tsx`
- `apps/web/src/routes/tasks/tasks-page.tsx`
- `apps/web/src/locales/{uk,ru}/lists.json`, `tasks.json`
- `apps/web/src/routes/tasks/tasks-page-parts.tsx`, `apps/web/src/routes/tasks/tasks-page.css`, `apps/web/src/routes/deals/list/lists.css` — удаление старого окна «Колонки» (решение оркестратора 2026-12-07 на ранней проверке)
- `e2e/fields-acceptance.spec.ts` — приёмка полей открывала старое окно «Колонки списку» (добавлено исполнителем: без правки e2e в CI упадёт)
- тесты рядом

## Done when

- [ ] Тест панели: поиск находит колонку по части названия; флажок переносит колонку между «Видимі» и «Невидимі»; перетаскивание и клавиатура меняют порядок; «Скасувати» не меняет таблицу; «Стовпці за замовчуванням» возвращает набор по умолчанию.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/column-panel` exit 0 · mac - · bbc3ef78153befe9bad2244345dc5e60eed9ada7
  - evidence: review pass · PR #277 · - - · c0565c867365e6bcdd068e51f945cc49ee307a23
- [ ] Тест списка сделок и экрана задач: порядок колонок таблицы равен порядку в панели после «Зберегти».
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=2 apps/web/src/routes/deals/list apps/web/src/routes/tasks` exit 0 · mac - · bbc3ef78153befe9bad2244345dc5e60eed9ada7
  - evidence: review pass · PR #277 · - - · c0565c867365e6bcdd068e51f945cc49ee307a23
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/column-panel apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 · mac - · bbc3ef78153befe9bad2244345dc5e60eed9ada7
  - evidence: review pass · PR #277 · - - · c0565c867365e6bcdd068e51f945cc49ee307a23
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: screenshot pass · Playwright 1440 px, light и dark: 15-deals-list-gear, 15-deals-column-panel, 15-deals-column-panel-search, 15-tasks-column-panel (в отчёте исполнителя) · mac dev · bbc3ef78153befe9bad2244345dc5e60eed9ada7
  - evidence: review pass · PR #277 · - - · c0565c867365e6bcdd068e51f945cc49ee307a23
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · bbc3ef78153befe9bad2244345dc5e60eed9ada7
  - evidence: review pass · PR #277 · - - · c0565c867365e6bcdd068e51f945cc49ee307a23
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47738747830 · ci - · c0565c867365e6bcdd068e51f945cc49ee307a23

## Результат

- Панель `components/column-panel/` (боковая, подвал с кнопками прилипает к низу): поиск по части названия — среди видимых и во всех вкладках невидимых; «Видимі (N)» одним столбцом, порядок — перетаскиванием, кнопками «вище / нижче» и Alt + ↑ / ↓ на флажке, новое место объявляет live-область; «Стовпці за замовчуванням», «Скасувати», «Зберегти». Если набор и порядок совпали с колонками по умолчанию, «Зберегти» сбрасывает выбор (на сервер уходит null); тот же набор в другом порядке сохраняется списком.
- Шестерёнка «Налаштування стовпців» — кнопкой поверх правого угла шапки таблицы, а не отдельной колонкой: строки и подсчёт ячеек в тестах не меняются (решение оркестратора на ранней проверке).
- Вкладки «Невидимі»: в списках — по типу записи списка (сделки — «Угода», контакты — «Контакт», организации — «Організація»; колонки полей контакта и организации в сделках — тикет 16). На экране задач — «Задача» и «Контакт» (Email и телефон контакта), как «Задача / Контакт» в Pipedrive (решение оркестратора на ранней проверке).
- Старое окно «Колонки» удалено в обоих экранах (`ColumnsDialog`, `.tasks-columns`, `.list-columns`, ключи `lists.columns.*` и `tasks.screen.columns.*`).
