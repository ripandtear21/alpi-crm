# Выбор из справочника вместо поля для ID в условиях «Тип задачі», «Організація», «Товар» и других полях-ссылках

Type: task
Status: claimed 2026-12-05T15:37Z
Branch: crm-filters/32
Risk: —
Blocked by: None — can start immediately
Source: owner-check fail 2026-12-05 of crm-filters 11, item 6 — 30-rework-11-item-6.md (дефект 2 «блокирует»); .scratch/crm-filters/spec.md («Меню «Фільтр»», «+ Новий фільтр»; «Приёмка владельцем», шаги 7 и 13)

## Что сделать

Приоритет: **блокирует** приёмку (шаги 7 и 13: условие «Задача: тип = Передзвонити» через экран не собрать).

Что видел владелец: в редакторах фильтров сделок и контактов условия «Задача: Тип задачі», «Контакт: Організація» и «Товар» дают пустое текстовое поле — нужно вписать ID; «Передзвонити» не принимается («Заповніть значення в усіх умовах»). При просмотре сохранённого фильтра в поле виден голый ID (`ca68bdc7-…`). В фильтре задач тот же «Тип задачі» — список.

Причина в коде: строка условия (`apps/web/src/components/filter-menu/condition-row.tsx:655-681`) показывает список, только если для поля есть варианты `options[field]`; иначе поле типа `id` падает в текстовый ввод. Построители вариантов уже умеют товары и типы задач (`apps/web/src/routes/deals/list/filter-options.ts:20-65`, `DealFilterDirectories.products`, `.taskTypes`), но экраны передают только команды: `deals-list-page.tsx:381`, `kanban-page.tsx:523`, `contacts-list-page.tsx:165`, `organizations-list-page.tsx:143`. Экран задач передаёт типы (`tasks-page.tsx:284-287`) — поэтому там список работает. Для записей (организация, контакт, сделка) справочника в вариантах нет вовсе.

1. **Справочники.** Экраны сделок (список и канбан), контактов и организаций передают в варианты фильтра товары каталога (`GET /v1/products`) и типы задач (`GET /v1/task-types?archived=true` — архивный тип нужен, чтобы показать название в старом фильтре) через API меню (`filter-menu-api.ts`), как команды.
2. **Поиск записи.** Поля-ссылки на запись — организация, контакт, сделка (`organization`, `contact`, `deal`, `contact.organization`, `deal.organization`, `deal.contact` и т. п. — все поля `type: 'id'` в `FILTER_FIELDS`, `packages/shared/src/filters/index.ts`, у которых нет справочника) — выбираются полем поиска по названию (`GET /v1/search?q=`, от 2 символов, охват — как у быстрого поиска) с выбором из подсказок; операторы «одне з» / «жодне з» — несколько записей. Сохранённый id показывается названием записи (запрос записи по id); запись удалена или не видна — «запис недоступний» вместо id.
3. **Без текстового ввода ID.** Для каждого поля `type: 'id'` каждой сущности (`deals`, `contacts`, `organizations`, `tasks`) строка условия даёт список или поиск, но не текстовое поле. Причины проигрыша (`lostReason`, `deal.lostReason`) — списком, как в списке сделок (`deals-list-page.tsx:384`), и на канбане, и в фильтрах контактов и организаций.
4. Переводы — `filters` (uk, ru).

## Where in code

- `apps/web/src/components/filter-menu/condition-row.tsx` (выбор элемента значения для полей `id`), новый `apps/web/src/components/filter-menu/record-picker.tsx` (поиск записи), `filter-menu-api.ts` (товары, типы задач, поиск, запись по id), `fake-filter-menu-api.ts`
- `apps/web/src/routes/deals/list/filter-options.ts` (справочники контактов и организаций, причины проигрыша)
- `apps/web/src/routes/deals/list/deals-list-page.tsx`, `apps/web/src/routes/deals/kanban-page.tsx` (строка `dealFilterOptions`), `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`
- `apps/web/src/routes/tasks/tasks-page.tsx` — одна строка-обёртка `RecordLookupProvider` (разрешено оркестратором 2026-12-05, после слияния crm-pipedrive-look/35)
- `apps/web/src/locales/uk/filters.json`, `apps/web/src/locales/ru/filters.json`
- тесты рядом (`condition-row`/`filter-editor.test.tsx`, `filter-options.test.ts`, новый `record-picker.test.tsx`)

## Done when

- [ ] Тест редактора: в фильтрах сделок, контактов и организаций «Задача: Тип задачі» — список типов, выбор «Передзвонити» сохраняет его id; «Товар» — список товаров; «Контакт: Організація» (сделки) и «Організація» (контакты) — поиск по названию, выбор подсказки сохраняет id; при просмотре сохранённого фильтра — названия, а не id.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/reference-conditions.test.tsx apps/web/src/routes/tasks/tasks-record-conditions.test.tsx` exit 0 · mac - · 4bef952ff6eeb4b3582990f79f5b8e733504c03e
- [ ] Тест-перебор: для каждого поля `type: 'id'` в `FILTER_FIELDS` каждой сущности строка условия не рисует текстовое поле (`textbox` без подсказок поиска).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/record-picker.test.tsx` exit 0 · mac - · 4bef952ff6eeb4b3582990f79f5b8e733504c03e
- [ ] Тест: id удалённого товара, типа или организации в сохранённом фильтре показан как «запис недоступний», редактор не падает.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/record-picker.test.tsx apps/web/src/routes/deals/list/reference-conditions.test.tsx` exit 0 · mac - · 4bef952ff6eeb4b3582990f79f5b8e733504c03e
- [ ] `pnpm verify` зелёный.

## Результат
