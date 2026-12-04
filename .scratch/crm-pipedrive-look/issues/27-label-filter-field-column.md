# Поле «Мітки» в редакторе фильтра и колонка «Мітки» в списке сделок

Type: task
Status: open
Blocked by: 01
Source: решение оркестратора 2026-12-04 по отзыву критика (возражение 1): условие «Мітки», его компилятор и перенос — `crm-integrations-api/09`, здесь только интерфейс; .scratch/crm-pipedrive-look/spec.md («Модель данных», «Списки»); docs/research/pipedrive-parity.md (строки 4.7, 5.5); docs/research/pipedrive-screens.md (§2.4 — колонки списка); после `crm-integrations-api/09` (условие `labels`) и `crm-integrations-api/07` (`labelIds` в строке списка); после `crm-filters/23` и `crm-filters/24` (редактор и `LIST_COLUMNS`)

## Что сделать

Язык условий и компилятор не трогать: условие `labels` со всеми восемью операторами поля с несколькими вариантами — `eq` («є» — ровно этот набор), `neq` («не є»), `contains` («є всі»), `not_contains` («немає всіх»), `in` («є будь-яка з»), `not_in` («немає жодної з»), `empty` («порожньо»), `not_empty` («не порожньо») — делает `crm-integrations-api/09`.

1. Редактор фильтра (`routes/deals/list/filter-options.ts`): поле «Мітки» в группе «Угода» (и через префикс `deal.` — в фильтрах контактов, организаций и задач, если редактор их показывает) с подписями восьми операторов uk/ru (подписи — как у других полей с несколькими вариантами в `filter-options.ts`) и выбором меток — `LabelChip` и список тикета 01. Метка, удалённая после сохранения фильтра, показывается «видалена мітка».
2. Колонка `labels` в `LIST_COLUMNS.deals` (`packages/shared/src/filters/index.ts`) — «Мітки», ячейка — чипы тикета 01 (`list-view.tsx`). Сортировки по ней нет.
3. Переводы — `filters`.

## Where in code

- `apps/web/src/routes/deals/list/filter-options.ts`
- `packages/shared/src/filters/index.ts` (только `LIST_COLUMNS.deals`)
- `apps/web/src/routes/deals/list/list-view.tsx` (ячейка)
- `apps/web/src/locales/{uk,ru}/filters.json`
- тесты рядом

## Done when

- [ ] Тест редактора: каждый из восьми операторов, в том числе «Мітки = A» (`eq`) для приёмки spec.md, собирается в дерево, которое принимает `parseFilter`; удалённая метка — «видалена мітка».
- [ ] Тест списка: колонка «Мітки» показывает чипы меток строки.
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
