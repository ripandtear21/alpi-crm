# Условие «Мітки» в фильтрах сделок и перенос его из Pipedrive

Type: task
Status: open
Blocked by: 06
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — метки); .scratch/crm-integrations-api/spec.md («API по пробелам», 06–09 — «Фильтр»); .scratch/crm-filters/spec.md («Операторы по типам полей» — несколько вариантов; «Чего нет в модели CRM» — метка); docs/research/integrations/analytics-kwiga.md (lead-distributor пропускает сделки с меткой 66); после эпика `crm-filters` целиком — его цепочка правит те же файлы

## Что сделать

1. Язык условий (`packages/shared/src/filters/**`): системное поле сделки `labels` — операторы `in` («є будь-яка з»), `not_in` («немає жодної з»), `contains` («є всі»), `not_contains`, `empty`, `not_empty`; значение — список uuid меток (до 200, как прочие списки). Через префикс `deal.` поле доступно в фильтрах контактов, организаций и задач.
2. Компилятор (`apps/api/src/filters/compile.ts`): подзапрос `exists` по `deal_label_link` (таблица тикета 06) с параметрами, без подстановки значений в SQL. Метка, удалённая после сохранения фильтра, — условие не падает, а не совпадает.
3. Редактор фильтра (`apps/web/src/routes/deals/list/filter-editor.tsx`, `filter-options.ts`): поле «Мітки» с выбором из `GET /v1/deal-labels`; переводы uk/ru.
4. Перенос фильтров Pipedrive (`apps/api/src/pipedrive-filters/**`, таблица сопоставления — тикет `crm-filters/09`): условие по метке сопоставляется с меткой CRM по названию; нет метки с таким названием — строка отчёта, как прочие несопоставленные условия.
5. Столбец списка `labels` в `LIST_COLUMNS` сделок (`packages/shared/src/filters/index.ts`) — ключ для тикета 08.

## Where in code

- `packages/shared/src/filters/**`
- `apps/api/src/filters/**`
- `apps/web/src/routes/deals/list/filter-editor.tsx`, `filter-options.ts`, переводы `filters`
- `apps/api/src/pipedrive-filters/**` — только таблица сопоставления условий
- тесты рядом

## Done when

- [ ] Тест компилятора на embedded PostgreSQL: «Мітки — є будь-яка з A», «є всі A, B», «немає жодної з A», «порожньо», «не порожньо» дают верные сделки; фильтр контактов «Угода: мітки — є будь-яка з A» — верных людей.
- [ ] Тест изоляции: условие с меткой проекта A в контексте B ничего не находит.
- [ ] Тест `parseFilter`: неизвестный оператор и не-uuid значение — `INVALID_FILTER` с `path`.
- [ ] Тест переноса: фильтр Pipedrive с условием по метке «Назначена встреча» при метке CRM с тем же названием переносится, без неё — строка отчёта.
- [ ] Тест редактора (Vitest, `apps/web`): поле «Мітки» предлагает метки проекта.
- [ ] `pnpm verify` зелёный (CI).

Проверка: линза безопасности (`security`) — новое условие компилятора, параметры запроса.

## Результат
