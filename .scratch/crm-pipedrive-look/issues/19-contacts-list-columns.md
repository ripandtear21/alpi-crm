# Колонки списка контактов: открытые и закрытые сделки, дата следующей задачи, «Власник»

Type: task
Status: done 2026-12-06T13:52Z
PR: #246
Branch: crm-pipedrive-look/19
Blocked by: 46
Source: решение владельца 2026-12-04 (пункт 2 — «колонки списков»); .scratch/crm-pipedrive-look/spec.md («Списки»; решение владельца 2026-12-04, ответ D — «Власник» у контактов, как в Pipedrive); docs/research/pipedrive-parity.md (строка 11.3); экран Pipedrive — docs/research/pipedrive-screens.md (§4.2 «Список контактов»); после `crm-filters/24` (правит `LIST_COLUMNS`); после 46 (владелец контакта `ownerId` в API и условие фильтра)

## Что сделать

1. Ключи колонок `openDeals`, `closedDeals`, `nextTaskDate`, `owner` в `LIST_COLUMNS.contacts` (`packages/shared/src/filters/index.ts`).
2. Выдача (`apps/api/src/contacts/list.ts`): число открытых и закрытых сделок, где контакт основной, и дата ближайшей невыполненной задачи контакта; считаются только сделки и задачи в охвате смотрящего. Только запрошенные колонки, без N+1. OpenAPI.
3. Колонка «Власник» — имя владельца контакта (тикет 46), как колонка «Владелец» Pipedrive; сортировка по имени. Колонки по умолчанию, как в Pipedrive: Ім'я, Організація, Email, Телефон, Закриті угоди, Відкриті угоди, Дата наступної задачі, Власник.
4. Переводы — `lists`.

## Where in code

- `packages/shared/src/filters/index.ts` (`LIST_COLUMNS.contacts`)
- `apps/api/src/contacts/list.ts`, `apps/api/src/contacts/openapi.ts`
- `apps/web/src/routes/contacts/contacts-list-page.tsx`
- `apps/web/src/routes/deals/list/lists-api.ts`, `fake-lists-api.ts`
- `apps/web/src/locales/{uk,ru}/lists.json`
- тесты рядом

## Done when

- [ ] Тест API: числа сделок и дата задачи верны; сделки и задачи вне охвата менеджера с охватом «свои» не считаются; запрос на 50 строк — фиксированное число запросов к базе.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/contacts/list-columns.test.ts` exit 0 · mac - · b98e304a0cbccd10fbf88f46a7d841e66ff6b413
  - evidence: review pass · PR #246 · - - · bbbc8af95c64c05f55097d5fe6020a05af208d55
- [ ] Тест списка: колонки по умолчанию в порядке Pipedrive, с «Власник»; контакт без владельца — пустая ячейка.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx` exit 0 · mac - · b98e304a0cbccd10fbf88f46a7d841e66ff6b413
  - evidence: review pass · PR #246 · - - · bbbc8af95c64c05f55097d5fe6020a05af208d55
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx` exit 0 · mac - · b98e304a0cbccd10fbf88f46a7d841e66ff6b413
  - evidence: review pass · PR #246 · - - · bbbc8af95c64c05f55097d5fe6020a05af208d55
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #246 · - - · bbbc8af95c64c05f55097d5fe6020a05af208d55
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · b98e304a0cbccd10fbf88f46a7d841e66ff6b413
  - evidence: review pass · PR #246 · - - · bbbc8af95c64c05f55097d5fe6020a05af208d55
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47654472994 · ci - · bbbc8af95c64c05f55097d5fe6020a05af208d55

## Результат

- Сделки в архиве в «Закриті угоди» и «Відкриті угоди» не считаются — как список сделок по умолчанию и правило «одна открытая неархивная сделка» (crm-deals/05): колонка не показывает больше сделок, чем пользователь найдёт в списке. Решено без владельца, подтвердить (решение оркестратора на ранней проверке 2026-12-06). Не считаются и сделки в корзине и слитые с другой сделкой.
- «Дата наступної задачі» — по людям задачи (`task_contact`), как условия фильтра контактов по задачам (crm-filters/22); просроченная невыполненная задача — тоже ближайшая, как в Pipedrive.
- Выдача `/v1/contacts/list` считает только колонки из параметра `columns`, без него — все. Экран пока `columns` не передаёт (`list-view.tsx` вне трассы): параметр колонок списка в `ListView` — тикет 16. До него экран получает все три колонки — два запроса на страницу, без запроса на строку.
- OpenAPI не менялся: `/v1/contacts/list` — маршрут только для сессии, его нет в `/api/v1/openapi.json`; `ownerId` в `ContactSchema` уже добавил тикет 46.
