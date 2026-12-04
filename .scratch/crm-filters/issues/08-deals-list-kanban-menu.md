# Меню «Фільтр» в списках сделок, контактов и организаций, выбор меню в адресе, переход на /v1/filters

Type: task
Status: done 2026-12-04T18:57Z
PR: #177
Branch: crm-filters/08
Blocked by: 05, 06, 07, 12
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункты 1, 2; решения спецификации подтверждены владельцем 2026-12-03); само исправление «фильтр сбрасывается после карточки» — тикет 12 (docs/product/critic/crm-filters-2026-12-03.md, возражение 2); канбан вынесен в тикет 19 после ответа владельца 5 (канбан как в Pipedrive); .scratch/crm-filters/spec.md («Меню «Фільтр»»); .scratch/crm-rates/issues/03-seed-and-acceptance.md («Результат», ручная приёмка шаг 2 — расхождение статусов списка и канбана)

## Что сделать

1. Список сделок (`apps/web/src/routes/deals/list/deals-list-page.tsx`, `list-view.tsx`): вместо кнопки «Фільтр» и меню «Збережені» (`list-view.tsx:170-172, 244-272, 305`) — меню тикета 07, рядом выбор воронки («Усі воронки» или одна), «Додати умову» и счётчик «N угод» (`/v1/deals/count`). По умолчанию все статусы (как сейчас, `lists-api.ts:235`), статус — условием фильтра. Запросы — с `filter_id` и `filter=` (быстрые условия).
2. Выбор меню в адресе — поверх механизма тикета 12 (дерево условий и владелец уже в адресе и `localStorage`): добавить `filter_id`, `team` и `q` (быстрые условия) в параметры адреса списка и канбана (маршруты `apps/web/src/router.tsx`, `dealsRoute` 273, `dealsListRoute` 296), а для канбана ещё `sort` и `closed` — их использует тикет 19, чтобы не трогать `router.tsx`. В `localStorage` — тем же способом, что тикет 12. Фильтр, который стал невидим или удалён, — сброс на «Усі» с сообщением.
3. Контакты и организации — то же меню без «Власники» и воронки (`apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`, общий `list-view.tsx`).
4. Экраны переходят на `/v1/filters` (`lists-api.ts` и фейковые API для тестов — сохранённые фильтры читает только он); `/v1/saved-filters` снять из `apps/api/src/app.ts` (строка 173).
5. Переводы — `lists` (uk, ru).
6. Массовые операции «все по фильтру» (`list-view.tsx`, `selection: { filter }`) берут весь выбор меню, а не только быстрые условия: сохранённый фильтр, владелец или команда, воронка и быстрые условия разворачиваются в одно дерево условий (`parseSelection` в `apps/api/src/bulk/routes.ts` принимает только `ids` или `filter`; API массовых операций не меняется). Число сделок операции равно счётчику списка (отзыв критика 2026-12-03, возражение 1).
7. Раскладка меню «Фільтр» на экране (найдено ревью тикета 07, PR #169): `text-overflow: ellipsis` у названия фильтра не срабатывает — кнопка получает `display: flex` от `.ui-popup__item` (`apps/web/src/ui/ui.css:421-422`), нужен `display: block` у `.filter-menu__main` (`apps/web/src/components/filter-menu/filter-menu.css:78-84`); при ширине 375 px от названия остаётся один символ, при 320 px строка шире списка — метки не сжимаются (`filter-menu.css:91-96, 102-103`). Проверка — Playwright на подключённом меню, ширины 1280, 375 и 320 px. Файл `apps/web/src/components/filter-menu/filter-menu.css` — в списке файлов тикета.

## Where in code

- `apps/web/src/routes/deals/list/**` кроме `filter-editor.tsx`, `filter-options.ts`
- `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`
- `apps/web/src/router.tsx`
- `apps/web/src/components/filter-menu/filter-menu.css` — раскладка (пункт 7)
- `apps/web/src/locales/{uk,ru}/lists.json`
- `apps/api/src/app.ts` — снять `/v1/saved-filters`
- тесты рядом

## Done when

- [ ] Тест экрана списка: по умолчанию видны сделки всех статусов; выбор фильтра «Усі програні» — только проигранные; счётчик совпадает с числом строк; «Власники → команда» — сделки участников команды.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/list-menu.test.tsx apps/web/src/routes/deals/list/list-selection.test.ts apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/list/custom-fields.test.tsx` exit 0 · mac - · 5ecd662916454666a5a53ec111cdfcba0ee3f0aa
  - evidence: review pass · PR #177 · - - · b355dc795e257f88e6c5d0039c826dec14ae2baf
- [ ] Тест выбора меню в адресе (Playwright): выбрать сохранённый фильтр, команду и быстрое условие в списке, открыть сделку, вернуться назад — выбор на месте; перейти в канбан — тот же фильтр в адресе.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47396878977 · ci - · b355dc795e257f88e6c5d0039c826dec14ae2baf
- [ ] Тест: «все по фильтру» с выбранным сохранённым фильтром, командой и воронкой отправляет дерево, которое выбирает ровно сделки счётчика; при пустом быстром условии не уходит пустое дерево.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/list-menu.test.tsx apps/web/src/routes/deals/list/list-selection.test.ts apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/list/custom-fields.test.tsx` exit 0 · mac - · 5ecd662916454666a5a53ec111cdfcba0ee3f0aa
  - evidence: review pass · PR #177 · - - · b355dc795e257f88e6c5d0039c826dec14ae2baf
- [ ] Тест: удалённый фильтр в адресе — сброс на «Усі» с сообщением, без ошибки.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/list-menu.test.tsx apps/web/src/routes/deals/list/list-selection.test.ts apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/list/custom-fields.test.tsx` exit 0 · mac - · 5ecd662916454666a5a53ec111cdfcba0ee3f0aa
  - evidence: review pass · PR #177 · - - · b355dc795e257f88e6c5d0039c826dec14ae2baf
- [ ] Тест: списки контактов и организаций — меню без «Власники», выбор фильтра контактов меняет строки.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/list-menu.test.tsx apps/web/src/routes/deals/list/list-selection.test.ts apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/list/custom-fields.test.tsx` exit 0 · mac - · 5ecd662916454666a5a53ec111cdfcba0ee3f0aa
  - evidence: review pass · PR #177 · - - · b355dc795e257f88e6c5d0039c826dec14ae2baf
- [ ] Тест: старый путь `/v1/saved-filters` отвечает `404`, экраны работают через `/v1/filters`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/legacy-path.test.ts apps/api/src/filters/lists.test.ts apps/api/src/filters/custom-fields.test.ts` exit 0 · mac - · 5ecd662916454666a5a53ec111cdfcba0ee3f0aa
  - evidence: review pass · PR #177 · - - · b355dc795e257f88e6c5d0039c826dec14ae2baf
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47396878977 · ci - · b355dc795e257f88e6c5d0039c826dec14ae2baf

## Результат
