# Фильтры контактов и организаций: условия по сделкам, задачам, товарам и связанным людям и организациям

Type: task
Status: done 2026-12-04T20:52Z
PR: #179
Branch: crm-filters/22
Risk: high
Blocked by: 07, 09, 17
Source: ответ владельца 2026-12-03 на «Решено без владельца — подтвердить» («фильтры контактов и организаций — с условиями по связанным записям: в Pipedrive фильтр контактов ставит условия по Задаче, Сделке, Организации, Человеку, Товару»; spec.md, ответ 12); .scratch/crm-filters/spec.md («Язык условий» — «Условия по связанным записям в фильтрах контактов и организаций»); docs/research/pipedrive-filters.md («По каким записям ставятся условия в фильтре сделок»); после 17 — цепочка 02 → 13 → 03 → 16 → 15 → 17 → 22 правит `packages/shared/src/filters/**` и `apps/api/src/filters/compile.ts`; после 07 и 09 — правит редактор и таблицу сопоставления переноса

## Что сделать

Сейчас фильтры контактов и организаций ставят условия только по своим полям. Как в Pipedrive, добавляем условия по связанным записям; префиксы и форма — те же, что у фильтра сделок (тикеты 03, 16) и задач (тикет 17).

1. Фильтр контактов (`packages/shared/src/filters/**`, SQL — `apps/api/src/filters/compile.ts`, `custom.ts`):
   - `organization.<поле>` — организация контакта (`contact.organization_id`), системные и пользовательские поля;
   - `deal.<поле>` — сделки, где контакт основной (`deal.primary_contact_id`; участие в сделке не считается — ответ 11), все поля фильтра сделок, кроме `task.*`, `product.*`, `contact.*`, `organization.*`, `registration.*`;
   - `task.<поле>` — задачи контакта (`task_contact`), поля задачи тикета 03;
   - `product.<поле>` и `product` — строки товаров сделок контакта.
2. Фильтр организаций: `contact.<поле>` — люди организации; `deal.<поле>` — сделки организации (`deal.organization_id`); `task.<поле>` — задачи организации (`task.organization_id`); `product.<поле>` и `product` — строки товаров её сделок.
3. Условие верно, если ему отвечает хотя бы одна связанная запись (`exists`), каждое условие проверяется отдельно; удалённые сделки, задачи и контакты не считаются; «порожньо» по связи — нет ни одной такой записи. Префиксы — один уровень.
4. Охват: условие по сделке или задаче вне охвата смотрящего (`apps/api/src/deals/scope.ts`, `apps/api/src/tasks/scope.ts`) не раскрывает её — только отвечает «да/нет» про контакт или организацию; ответ списка — те же правила охвата контактов, что сейчас. Пользовательское поле связанной записи, скрытое от роли, не применяется и считается в `unavailableConditions`; неизвестный код — `422 CUSTOM_FIELD_UNKNOWN`.
5. Редактор (`apps/web/src/routes/deals/list/filter-editor.tsx`, `filter-options.ts`): у контактов — группы полей «Людина», «Організація», «Угода», «Задача», «Товар»; у организаций — «Організація», «Людина», «Угода», «Задача», «Товар». Переводы `filters` (uk, ru).
6. Перенос (тикет 09): таблица сопоставления фильтров `people` и `org` получает условия по связанным записям — раньше они шли в отчёт как несопоставленные.
7. Префиксы у фильтров контактов и организаций — дополнение ADR тикета 13.

## Where in code

- `packages/shared/src/filters/**`
- `apps/api/src/filters/compile.ts`, `apps/api/src/filters/custom.ts`, тесты рядом (`lists.test.ts`, `custom-fields.test.ts` и новые)
- `apps/web/src/routes/deals/list/filter-editor.tsx`, `filter-options.ts`, тесты рядом; `apps/web/src/locales/{uk,ru}/filters.json`
- `apps/api/src/pipedrive-filters/**` кроме `export.ts`, `client.ts`, `import.ts`, `report.ts` и `starter.ts` (их правит тикет 29) — таблица сопоставления
- `docs/adr/**` — дополнение ADR тикета 13
- `apps/api/src/contacts/list.ts`, `apps/api/src/organizations/list.ts` — права роли и смотрящий в построитель фильтра (ранняя проверка, решение оркестратора волны 2026-12-04)
- `apps/web/src/components/filter-menu/condition-row.tsx` — группы полей и их порядок у контактов и организаций (там с тикета 07)
- `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx` — варианты значений полей связанных записей (relatedFilterOptions)

## Done when

- [ ] Тест контактов на embedded PostgreSQL: «Угода: етап = …», «Задача: тип = Передзвонити», «Організація: назва містить …», «Товар = START» — верные контакты; участник сделки (не основной контакт) под «Угода: …» не попадает; две строки «Задача: …» могут подойти разным задачам.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/contact-organization.test.ts apps/api/src/pipedrive-filters/map.test.ts` exit 0 · mac - · 5c5b21c8c279b449c723eab6ec90872cd8535fc3
  - evidence: review pass · PR #179 · - - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] Тест организаций: «Контакт: мова = uk», «Угода: статус = Виграно», «Задача: виконана = так» — верные организации; организация без сделок — только под «Угода — порожньо».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/contact-organization.test.ts apps/api/src/pipedrive-filters/map.test.ts` exit 0 · mac - · 5c5b21c8c279b449c723eab6ec90872cd8535fc3
  - evidence: review pass · PR #179 · - - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] Тест охвата: менеджер с охватом сделок «свои» с условием «Угода: сума більше 1000» получает контакты, но `GET` сделки вне охвата по-прежнему `404`; удалённая сделка контакт не добавляет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/contact-organization.test.ts apps/api/src/pipedrive-filters/map.test.ts` exit 0 · mac - · 5c5b21c8c279b449c723eab6ec90872cd8535fc3
  - evidence: review pass · PR #179 · - - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] Тест скрытого поля: условие по пользовательскому полю сделки из скрытой от роли группы в фильтре контактов не применяется и есть в `unavailableConditions`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/contact-organization.test.ts apps/api/src/pipedrive-filters/map.test.ts` exit 0 · mac - · 5c5b21c8c279b449c723eab6ec90872cd8535fc3
  - evidence: review pass · PR #179 · - - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] Тест изоляции: условия по связанным записям не видят строк другого проекта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/contact-organization.test.ts apps/api/src/pipedrive-filters/map.test.ts` exit 0 · mac - · 5c5b21c8c279b449c723eab6ec90872cd8535fc3
  - evidence: review pass · PR #179 · - - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] Тест редактора: поля «Угода», «Задача», «Товар» у контактов и организаций собираются в дерево, которое принимает `parseFilter`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/ apps/api/src/pipedrive-filters/ apps/api/src/contacts/ apps/web/src/components/filter-menu/ apps/web/src/routes/deals/list/ packages/shared/src/filters/` exit 0 · mac - · 5c5b21c8c279b449c723eab6ec90872cd8535fc3
  - evidence: review pass · PR #179 · - - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] Тест переноса: фильтр `people` с условием по сделке на выдуманной выгрузке переносится, а не уходит в отчёт.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/ apps/api/src/pipedrive-filters/ apps/api/src/contacts/ apps/web/src/components/filter-menu/ apps/web/src/routes/deals/list/ packages/shared/src/filters/` exit 0 · mac - · 5c5b21c8c279b449c723eab6ec90872cd8535fc3
  - evidence: review pass · PR #179 · - - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] Тест красный на мутанте: если условие `deal.*` фильтра контактов перестаёт исключать удалённые сделки, тест охвата падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/contact-organization.test.ts -t "охват"` exit 1 on a copy without deal.deleted_at is null, exit 0 restored · mac - · 5c5b21c8c279b449c723eab6ec90872cd8535fc3
  - evidence: review pass · PR #179 · - - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47414532358 · ci - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80
- [ ] Задание CI зелёное на ветке (ссылка на запуск).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47414532358 · ci - · 796cbf0292cc011d743f4e9e55e2fcd1eda4ed80

Проверка: max-review и линза безопасности (`security`) — охват сделок и задач в подзапросах, скрытые поля связанных записей.

## Результат

- **Мутант (пункт «Тест красный на мутанте»), проверен один раз на копии `compile.ts`, 2026-12-04.** Из строк сделок контакта (`RECORD_ROWS.contacts.deal`) убрано `deal.deleted_at is null`. `pnpm vitest run apps/api/src/filters/contact-organization.test.ts -t "охват"` → exit 1: падает «менеджер с охватом сделок «свои» и «Угода: сума більше 1000» …», `AssertionError: expected [ …(2) ] to deeply equal [ Array(1) ]` на `contact-organization.test.ts:514` — контакт удалённой сделки попал в выдачу. Файл возвращён; тот же тест без мутанта зелёный.
- **Trail.** Решено без владельца (оркестратор волны, 2026-12-04): trail дополнен файлами `apps/api/src/contacts/list.ts`, `apps/api/src/organizations/list.ts`, `apps/web/src/components/filter-menu/condition-row.tsx`, `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`; подтвердить.
- **Решения ранней проверки (приняты оркестратором волны, 2026-12-04; подтвердить).** (а) «Порожньо» по любому префиксу у контактов и организаций — ни у одной связанной записи в охвате нет значения, отсутствие записей тоже подходит. (б) Задачи — только в охвате чтения задач смотрящего, в отличие от фильтра сделок; записано в дополнении ADR 0007. (в) Строки товаров — только не удалённых и не слитых сделок в охвате сделок и с правом смотреть сделки. (г) `deal.*` принимает «час неактивності».
- **Не сделано: варианты значений «Товар» и «Задача: тип» на страницах контактов и организаций.** `relatedFilterOptions` принимает товары и типы задач, но у `ListsApi` (`apps/web/src/routes/deals/list/lists-api.ts`, вне trail) нет методов их загрузки; страницы передают только воронки, этапы, людей и команды. Тот же пробел у списка сделок. Нужен отдельный тикет.
