# Условие фильтра «Мітка» и колонка «Мітка» в списке сделок

Type: task
Status: open
Blocked by: 01
Source: .scratch/crm-pipedrive-look/spec.md («Модель данных», «Списки»); docs/research/pipedrive-parity.md (строки 4.7, 5.5); docs/research/pipedrive-screens.md (§6 «Лиды»: «Все метки», §2.4 — колонки); после `crm-filters/22` и `crm-filters/24` (последние в цепочке `packages/shared/src/filters/**`)

## Что сделать

1. Язык условий (`packages/shared/src/filters/**`): поле сделки `labels` — операторы «містить будь-яку з», «не містить жодної з», «порожньо», «не порожньо»; значения — id меток проекта. Компилятор (`apps/api/src/filters/compile.ts`) — подзапрос `exists` по `deal_label_link`. Неизвестная метка — `INVALID_FILTER` с `path`.
2. Колонка `labels` в `LIST_COLUMNS.deals`; ячейка — цветные чипы (`list-view.tsx`).
3. Редактор фильтра (`routes/deals/list/filter-options.ts`): поле «Мітка» с выбором меток.
4. Переводы — `filters`.

## Where in code

- `packages/shared/src/filters/**`
- `apps/api/src/filters/compile.ts`
- `apps/web/src/routes/deals/list/filter-options.ts`, `list-view.tsx` (ячейка)
- `apps/web/src/locales/{uk,ru}/filters.json`
- тесты рядом

## Done when

- [ ] Тест компилятора: каждое из четырёх условий находит нужные сделки; метка другого проекта — `INVALID_FILTER`.
- [ ] Тест редактора: условие «Мітка містить …» собирается в дерево, которое принимает `parseFilter`.
- [ ] Тест списка: колонка «Мітка» показывает чипы.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
