# Колонки полей контакта и организации в списке сделок

Type: task
Status: claimed 2026-12-07T03:56Z
Branch: crm-pipedrive-look/16
Blocked by: 15
Source: решение владельца 2026-12-04 (пункт 2 — «колонки списков»); .scratch/crm-pipedrive-look/spec.md («Списки»); docs/research/pipedrive-parity.md (строка 5.5); экран Pipedrive — docs/research/pipedrive-screens.md (§2.4: «Телефон (Person)», «Адрес электронной почты (Person)», значок человека); после `crm-filters/24` (правит `LIST_COLUMNS` и `board.ts`)

## Что сделать

1. Ключи колонок `contact.phone`, `contact.email`, `contact.custom.<id>`, `organization.address`, `organization.website`, `organization.custom.<id>` (`LIST_COLUMNS` в `packages/shared/src/filters/index.ts`). Колонки контакта — по основному контакту сделки.
2. Выдача списка (`apps/api/src/deals/board.ts`): значения этих колонок только когда они запрошены (параметр колонок списка), одним запросом без N+1; поля, скрытые от роли, и контакт вне охвата не отдаются (как `contactName`). OpenAPI.
3. Список (`list-view.tsx`, `custom-values.ts`): ячейки; телефон и email — ссылки `tel:` / `mailto:`; перед названием колонки — значок человека или здания и подпись «(Контакт)» / «(Організація)» в доступном имени. В панели столбцов (тикет 15) — вкладки «Контакт» и «Організація».
4. Сортировка по этим колонкам — нет (Pipedrive позволяет, но `crm-filters/24` её не делает; после запуска).
5. Переводы — `lists`.

## Where in code

- `packages/shared/src/filters/index.ts` (`LIST_COLUMNS`)
- `apps/api/src/deals/board.ts`, `apps/api/src/deals/openapi.ts`
- `apps/web/src/routes/deals/list/list-view.tsx`, `custom-values.ts`, `lists-api.ts`, `fake-lists-api.ts`
- `apps/web/src/components/column-panel/**` (вкладки)
- `apps/web/src/locales/{uk,ru}/lists.json`
- тесты рядом

## Done when

- [ ] Тест API: колонки контакта и организации отдаются только запрошенные; поле, скрытое от роли, не отдаётся; запрос с 3 такими колонками на 50 строк делает фиксированное число запросов к базе.
- [ ] Тест списка: добавить «Телефон (Контакт)» в панели — колонка с ссылкой `tel:`; своё поле организации — значение в ячейке.
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
