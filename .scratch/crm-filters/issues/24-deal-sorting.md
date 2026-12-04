# Сортировка сделок как в Pipedrive: поля «Сортувати за» канбана, любая колонка списка, выбор канбана — за пользователем

Type: task
Status: done 2026-12-04T22:57Z
PR: #182
Branch: crm-filters/24
Blocked by: 08, 22
Source: ответ владельца 2026-12-03 о сортировке канбана («как в Pipedrive: кнопка „Сортувати за: …“ и стрелка направления; варианты как в нашем Pipedrive …; выбор запоминается за пользователем; по умолчанию — „Створено“, как сейчас у нас; в списке сделок — сортировка по любой колонке, в т.ч. час виграшу і програшу»); .scratch/crm-filters/spec.md («Меню «Фільтр»» — канбан, ответ 13); docs/research/pipedrive-filters.md («Сортировка канбана»); после 22 — общий `packages/shared/src/filters/**`; после 08 — общий `apps/web/src/routes/deals/list/**`

## Что сделать

Сейчас сделки сортируются только по `title`, `amount`, `createdAt`, `stageChangedAt`, `nextTask` (`SORTABLE_COLUMNS`, `packages/shared/src/filters/index.ts:389`) и пользовательским полям. Как в нашем Pipedrive:

1. **Поля сортировки сделок** (`SORTABLE_COLUMNS.deals` и `ORDER BY` выдачи `apps/api/src/deals/board.ts`, для списка и канбана, `/v1/deals?sort=` тоже): наступна задача, назва, сума, контакт (имя основного контакта), організація, очікувана дата закриття, створено, час оновлення, виконані задачі, задачі до виконання (число), кількість товарів, відповідальний (имя), а для списка — ещё каждая колонка списка, в том числе час виграшу і програшу и пользовательские поля. Пустые значения — в конце при обоих направлениях; при равенстве — по `id`, чтобы страницы курсора не теряли строк. Письма («последнее отправленное / полученное письмо») — после эпика почты, если он будет.
2. **Список сделок** — сортировка по любой видимой колонке нажатием на её заголовок (повторное нажатие — другое направление), как сейчас для пяти колонок.
3. **Выбор сортировки канбана запоминается за пользователем** в проекте (на сервере, не в браузере): новая таблица настроек вида пользователя в проекте или столбец рядом с `notification_setting` (`packages/db/src/schema.ts:1200`) — решает исполнитель по образцу `notification_setting`, с RLS и тестом изоляции; запрос сессии `GET/PUT` настройки (ключу API не нужен). Строки нет — по умолчанию «Створено», новые сверху (решение владельца 2026-12-03: «как сейчас у нас»).
4. Интерфейс «Сортувати за» на канбане — тикет 19: он берёт список полей и сохранённый выбор отсюда.

## Where in code

- `packages/shared/src/filters/index.ts` (`SORTABLE_COLUMNS`, `parseSort`) и его тесты
- `apps/api/src/deals/board.ts`, `apps/api/src/deals/openapi.ts` и их тесты
- новая миграция, `packages/db/src/schema.ts`, `packages/db/src/project-isolation.test.ts`
- `apps/api/src/view-settings/**` (новое) и регистрация маршрута в `apps/api/src/app.ts`
- `apps/web/src/routes/deals/list/**` кроме `filter-editor.tsx` и `filter-options.ts` (заголовки колонок списка)

## Done when

- [ ] Тест выдачи: сортировка по каждому полю п. 1 в обе стороны на embedded PostgreSQL; пустые значения в конце; страницы курсора при равных значениях без пропусков и повторов.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/sort.test.ts apps/api/src/filters/lists.test.ts apps/api/src/filters/custom-fields.test.ts` exit 0 · mac - · dd1c0230b86272e2fe9efab300c4e746f4a6c18f
  - evidence: review pass · PR #182 · - - · 4b554385860d8ca25fe437a71885f445d1acc731
- [ ] Тест списка: нажатие на заголовок любой колонки (в том числе «Час виграшу», «Час програшу», пользовательское поле) сортирует строки, повторное — в другую сторону.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/list/custom-fields.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx` exit 0 · mac - · dd1c0230b86272e2fe9efab300c4e746f4a6c18f
  - evidence: review pass · PR #182 · - - · 4b554385860d8ca25fe437a71885f445d1acc731
- [ ] Тест настройки: сохранённая сортировка канбана возвращается тому же пользователю в том же проекте; другой пользователь и другой проект её не видят (тест изоляции RLS); без строки — «Створено», новые сверху.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/view-settings/view-settings.test.ts packages/db/src/project-isolation.test.ts packages/shared/src/filters/sort.test.ts` exit 0 · mac - · dd1c0230b86272e2fe9efab300c4e746f4a6c18f
  - evidence: review pass · PR #182 · - - · 4b554385860d8ca25fe437a71885f445d1acc731
- [ ] Мутант: убрать `id` из конца `ORDER BY` — тест страниц курсора красный (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/sort.test.ts` exit 1 на мутанте без deal.id в ORDER BY (4 из 5 красные), exit 0 после возврата · mac - · dd1c0230b86272e2fe9efab300c4e746f4a6c18f
  - evidence: review pass · PR #182 · - - · 4b554385860d8ca25fe437a71885f445d1acc731
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47435438728 · ci - · 4b554385860d8ca25fe437a71885f445d1acc731
- [ ] Задание CI зелёное на ветке (ссылка на запуск).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47435438728 · ci - · 4b554385860d8ca25fe437a71885f445d1acc731

## Результат

- Мутант «убрать `id` из конца `ORDER BY`» (`apps/api/src/deals/board.ts`, `listDealsPage`, строка `.orderBy('deal.id', sort.direction)`), проверен один раз 2026-12-04: `pnpm vitest run apps/api/src/deals/sort.test.ts` — 4 из 5 тестов красные. Тест страниц курсора «равные и пустые значения на многих страницах» упал на `amount:asc: expected [ …(4) ] to deeply equal [ …(9) ]`: страницы по 2 потеряли 5 сделок из 9 с равной суммой. После возврата строки — 5 из 5 зелёные.
- Хранение выбора канбана — новая таблица `view_setting` (`packages/db/migrations/0045_view_settings.ts`) по образцу `notification_setting`: строка на пользователя в проекте, RLS, составной ключ на участника; маршрут сессии `GET/PUT /v1/view-settings` (`apps/api/src/view-settings/routes.ts`). Варианты и умолчание — `KANBAN_SORT_COLUMNS`, `DEFAULT_KANBAN_SORT` в `packages/shared/src/filters/index.ts`.
- Умолчание `GET /v1/deals` без `sort` не менялось — `stageChangedAt:desc` (контракт `/v1`); «Створено», новые сверху — умолчание сохранённого выбора канбана, его подставит тикет 19.
