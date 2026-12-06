# Колонки списка контактов: открытые и закрытые сделки, дата следующей задачи, «Власник»

Type: task
Status: claimed 2026-12-06T11:44Z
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
- [ ] Тест списка: колонки по умолчанию в порядке Pipedrive, с «Власник»; контакт без владельца — пустая ячейка.
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
