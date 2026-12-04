# Меню «Фільтр» (Обране, Власники, Фільтри, + Новий фільтр), строка закреплённых и редактор условий

Type: task
Status: done 2026-12-04T16:14Z
PR: #169
Branch: crm-filters/07
Blocked by: 03, 04, 13, 15, 16
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункты 1, 3; ответы на вопросы спецификации 4 и 5 — все условия Pipedrive, закреплённые фильтры); .scratch/crm-filters/spec.md («Меню «Фільтр»», «Язык условий»); docs/research/pipedrive-filters.md («Меню «Фильтр»», «Операторы по типам полей», «Относительные даты»)

## Что сделать

Компоненты без подключения к экранам (их подключают тикеты 08, 19 и 18), по виду нашего Pipedrive и дизайн-системе `docs/design/actum-design-system.md`:

1. `apps/web/src/components/filter-menu/` — кнопка с текущим выбором и выпадающее меню: поиск; вкладки «Обране», «Власники» («Усі», «Я», команды, люди — из `GET /v1/deals/owners` и `GET /v1/teams`), «Фільтри» (по алфавиту, как отдаёт API — решение владельца 2026-12-04, тикет 29; значок видимости, карандаш при `canEdit`, «умова недоступна» при `unavailableConditions > 0`); звёздочка у каждой строки — `PUT|DELETE` «Обране» тикета 04; булавка у фильтра — `PUT|DELETE /v1/filters/:id/pin`; «+ Новий фільтр». Режим без «Власники» — для контактов и организаций. Источник списка владельцев — свойство компонента (тикет 18 подставит владельцев задач). Управление с клавиатуры (стрелки, Enter, Esc), роли ARIA меню и вкладок.
2. Значение компонента — один выбор: `{ kind: 'all' } | { kind: 'filter', id } | { kind: 'owner', userId | 'me' } | { kind: 'team', teamId }` плюс быстрые условия; функция «выбор → дерево условий и `filter_id`» для запросов (команда — условие `owner in_team`).
3. Строка закреплённых фильтров — отдельный компонент в `components/filter-menu/`: закреплённые пользователя по порядку (`pinned` из `GET /v1/filters`), нажатие выбирает фильтр, выбранный подсвечен; перетаскивание меняет порядок (`PUT /v1/filter-pins/order`). Подключает тикет 19.
4. Редактор `apps/web/src/routes/deals/list/filter-editor.tsx`: операторы по типам полей тикета 02 (подписи uk/ru по таблице `spec.md`); относительные даты тикета 13 — список значений Pipedrive (`docs/research/pipedrive-filters.md`, «Относительные даты») плюс «N днів тому / вперед» своим числом, «час неактивності» у дат сделки; поля сгруппированы по записям — «Угода», «Контакт», «Організація», «Товар», «Задача», «Реєстрація» (тикеты 03, 16), «Етап — був» и «Увійшов на етап» (тикет 15); группы «І» / «АБО» как сейчас; кнопки «Застосувати», «Зберегти» (название, видимость «Тільки я» / «Моя команда» / «Увесь проект» — доступные по правам), «Зберегти як новий», «Видалити». Фильтр без `canEdit` открывается только для чтения с «Зберегти як новий» (решение владельца 2026-12-04: встроенных фильтров как особого случая нет, API меняет тикет 29). Варианты значений — `filter-options.ts` (товары, команды, типы задач, этапы всех воронок).
5. Строка быстрого условия «Додати умову» — отдельный компонент рядом с меню: одно-несколько условий поверх выбора, «Зберегти як фільтр».
6. Переводы — новое пространство `filters` (uk, ru), регистрация в `apps/web/src/i18n/**`.

## Where in code

- `apps/web/src/components/filter-menu/**` — новое
- `apps/web/src/routes/deals/list/filter-editor.tsx`, `apps/web/src/routes/deals/list/filter-options.ts`
- `apps/web/src/locales/{uk,ru}/filters.json` — новое; `apps/web/src/i18n/**`
- тесты рядом

## Done when

- [ ] Тесты компонента: поиск находит фильтр, человека и команду по части названия; звёздочка переносит строку во «Обране» и обратно; булавка закрепляет фильтр; выбор владельца снимает выбранный фильтр и наоборот; без «Власники» в режиме контактов.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/filter-menu.test.tsx` exit 0 · mac - · c871ab27761fbb16067cbd71decc9f7a51a6a7e5
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu` exit 0 · mac - · d0664ae4eb692b0292f9d2c04a4d34d08b3dc1e5
  - evidence: review pass · PR #169 · - - · 4cd2293e3aabf39027bf561cb0faa8a9f3c8404f
- [ ] Тест строки закреплённых: показывает закреплённые по порядку, нажатие выбирает фильтр, перетаскивание отправляет новый порядок.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/pinned-filters.test.tsx` exit 0 · mac - · c871ab27761fbb16067cbd71decc9f7a51a6a7e5
  - evidence: review pass · PR #169 · - - · 4cd2293e3aabf39027bf561cb0faa8a9f3c8404f
- [ ] Тесты редактора: каждый оператор по типам и каждая относительная дата собираются в дерево, которое принимает `parseFilter`; поля контакта, организации, товара, задачи, «Етап — був», «Увійшов на етап» собираются тоже; фильтр без `canEdit` — только чтение и «Зберегти як новий» (решение владельца 2026-12-04, тикет 29); видимость «Увесь проект» не предлагается без права.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/filter-editor.test.tsx apps/web/src/routes/deals/list/filter-options.test.ts apps/web/src/components/filter-menu/selection.test.ts` exit 0 · mac - · c871ab27761fbb16067cbd71decc9f7a51a6a7e5
  - evidence: review pass · PR #169 · - - · 4cd2293e3aabf39027bf561cb0faa8a9f3c8404f
- [ ] Тест «Додати умову»: быстрое условие складывается с выбранным фильтром через «І», «Зберегти як фільтр» отправляет одно дерево.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/quick-conditions.test.tsx` exit 0 · mac - · c871ab27761fbb16067cbd71decc9f7a51a6a7e5
  - evidence: review pass · PR #169 · - - · 4cd2293e3aabf39027bf561cb0faa8a9f3c8404f
- [ ] Тест доступности: меню, вкладки и строка закреплённых управляются с клавиатуры (axe без нарушений, как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/filter-menu.test.tsx apps/web/src/components/filter-menu/pinned-filters.test.tsx` exit 0 · mac - · c871ab27761fbb16067cbd71decc9f7a51a6a7e5
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu` exit 0 · mac - · d0664ae4eb692b0292f9d2c04a4d34d08b3dc1e5
  - evidence: review pass · PR #169 · - - · 4cd2293e3aabf39027bf561cb0faa8a9f3c8404f
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · c871ab27761fbb16067cbd71decc9f7a51a6a7e5
  - evidence: review pass · PR #169 · - - · 4cd2293e3aabf39027bf561cb0faa8a9f3c8404f
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47367641504 · ci - · 4cd2293e3aabf39027bf561cb0faa8a9f3c8404f

## Результат

- Решение владельца 2026-12-04: «Усі відкриті без задач», «Усі програні», «Застояні» и «Старші трьох місяців» — обычные общие фильтры проекта. Клиент не читает `builtin`: нет режима «только чтение» по признаку встроенного, нет перевода имени и значка «Вбудований»; имя показывается как есть, правка и удаление зависят только от `canEdit`, порядок вкладки «Фільтри» — как отдаёт API. Изменение API — тикет crm-filters/29. Формулировки «Что сделать» (пункты 1, 4) и «Done when» исправлены по этому решению.
- Отступление от пункта 3: порядок строки закреплённых берётся из `GET /v1/filter-pins` (порядок пользователя), а не из признака `pinned` списка `GET /v1/filters` — у признака нет порядка.
- У «Усі» и «Я» во вкладке «Власники» звёздочки нет: это режимы выбора, а не записи; «Обране» тикета 04 хранит фильтры, людей и команды. Закреплено тестом `filter-menu.test.tsx`.
- Подтвердить (решение оркестратора без владельца): `axe-core` 4.14.1 добавлен в devDependencies `apps/web` для теста доступности.
- Подтвердить (решение оркестратора без владельца): `e2e/acceptance.spec.ts:248` — оператор даты «раніше / менше» заменён на «до» по таблице подписей `spec.md`.
- Редактор теперь предлагает «Увійшов на етап» и оператор «був» у этапа (раньше скрыты до этого тикета); тест `lists.test.tsx` обновлён. Ключи `filter.*` и `ops.*` в `lists.json` больше не используются — их убирает тикет 08 при подключении меню.
