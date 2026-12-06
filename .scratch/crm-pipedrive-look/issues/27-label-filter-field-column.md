# Поле «Мітки» в редакторе фильтра и колонка «Мітки» в списке сделок

Type: task
Status: claimed 2026-12-06T14:03Z
Branch: crm-pipedrive-look/27
Blocked by: 01, 44
Source: решение оркестратора 2026-12-04 по новому порядку эпиков: условие «Мітки», его компилятор и перенос — тикет 44 этого эпика (перенесён из `crm-integrations-api/09`), здесь только интерфейс; .scratch/crm-pipedrive-look/spec.md («Модель данных», «Списки»); docs/research/pipedrive-parity.md (строки 4.7, 5.5); docs/research/pipedrive-screens.md (§2.4 — колонки списка); после 44 (условие `labels`) и 42 (`labelIds` в строке списка, через 01); после `crm-filters/23` и `crm-filters/24` (редактор и `LIST_COLUMNS`)

## Что сделать

Язык условий и компилятор не трогать: условие `labels` со всеми восемью операторами поля с несколькими вариантами — `eq` («є» — ровно этот набор), `neq` («не є»), `contains` («є всі»), `not_contains` («немає всіх»), `in` («є будь-яка з»), `not_in` («немає жодної з»), `empty` («порожньо»), `not_empty` («не порожньо») — делает тикет 44.

1. Редактор фильтра (`routes/deals/list/filter-options.ts`): поле «Мітки» в группе «Угода» (и через префикс `deal.` — в фильтрах контактов, организаций и задач, если редактор их показывает) с подписями восьми операторов uk/ru (подписи — как у других полей с несколькими вариантами в `filter-options.ts`) и выбором меток — `LabelChip` и список тикета 01. Метка, удалённая после сохранения фильтра, показывается «видалена мітка».
2. Колонка `labels` в `LIST_COLUMNS.deals` (`packages/shared/src/filters/index.ts`) — «Мітки», ячейка — чипы тикета 01 (`list-view.tsx`). Сортировки по ней нет.
3. Переводы — `filters`.

## Where in code

- `apps/web/src/routes/deals/list/filter-options.ts`
- `packages/shared/src/filters/index.ts` (только `LIST_COLUMNS.deals`)
- `apps/web/src/routes/deals/list/deals-list-page.tsx` (ячейка колонки; ячейки задаются здесь, а не в `list-view.tsx`)
- `apps/web/src/routes/deals/list/lists-api.ts`, `apps/web/src/routes/deals/list/fake-lists-api.ts` (`labelIds` в строке списка)
- `apps/web/src/components/filter-menu/condition-row.tsx`, `apps/web/src/components/filter-menu/filter-menu.css` (значение поля типа `id_set`: флажки с чипами меток, подписи операторов)
- `apps/web/src/routes/tasks/tasks-page.tsx` (одна строка: метки из `useConditionDirectories`)
- `apps/web/src/locales/{uk,ru}/filters.json`, `apps/web/src/locales/{uk,ru}/lists.json` (заголовок колонки)
- `packages/shared/src/filters/sort.test.ts` и другие тесты рядом

## Done when

- [ ] Тест редактора: каждый из восьми операторов, в том числе «Мітки = A» (`eq`) для приёмки spec.md, собирается в дерево, которое принимает `parseFilter`; удалённая метка — «видалена мітка».
- [ ] Тест списка: колонка «Мітки» показывает чипы меток строки.
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
