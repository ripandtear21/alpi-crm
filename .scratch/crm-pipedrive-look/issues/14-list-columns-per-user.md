# Колонки списков сделок, контактов, организаций и задач — за пользователем на сервере

Type: task
Status: done 2026-12-07T02:01Z
PR: #269
Branch: crm-pipedrive-look/14
Blocked by: 13
Source: .scratch/crm-pipedrive-look/spec.md («Модель данных» — настройки вида, «Списки»); docs/research/pipedrive-parity.md (строки 5.7, 18.7, замечание критика 8); после `crm-filters/23` (столбцы фильтра) и `crm-filters/24`

## Что сделать

Сейчас выбор колонок — в `localStorage` (`list-view.tsx`, `readColumns`/`storeColumns`; `routes/tasks/task-columns.ts`, `readTaskColumns`/`storeTaskColumns`): на другом компьютере он пропадает.

1. Настройки вида (`apps/api/src/view-settings/**`): наборы колонок `deals`, `contacts`, `organizations`, `tasks` — упорядоченный список ключей (до 100). Ключи проверяет общий список колонок (`LIST_COLUMNS`, `TASK_COLUMNS`, `custom.<id>`); неизвестный — `400`. Удалённое или скрытое от роли поле при чтении пропускается.
2. Клиенты (`lists-api.ts`, `tasks-screen-api.ts` и фейки): чтение и запись. Порядок колонок сохраняется (сейчас при чтении он сбрасывается к порядку `TASK_COLUMNS`).
3. Порядок выбора: колонки выбранного фильтра (`crm-filters/23`) → настройка на сервере → по умолчанию. `localStorage` больше не пишется; прочитанный старый выбор один раз переносится на сервер.

## Where in code

- `apps/api/src/view-settings/**`
- новая миграция и `packages/db/src/schema.ts` — если в таблице настроек вида `crm-filters/24` нет места для наборов колонок
- `apps/web/src/routes/deals/list/list-view.tsx`, `lists-api.ts`, `fake-lists-api.ts`
- `apps/web/src/routes/tasks/task-columns.ts`, `tasks-screen-api.ts`, `fake-tasks-screen-api.ts`
- `apps/web/src/routes/deals/list/stored-columns.ts` (новый: общий хук колонок списков и задач) и `apps/web/src/routes/tasks/tasks-page.tsx` (минимальная правка: колонки из хука вместо `localStorage`) — добавлено оркестратором после раннего просмотра
- тесты рядом

## Done when

- [ ] Тест API: наборы колонок сохраняются и читаются в порядке; неизвестный ключ — 400; другой пользователь их не видит.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/view-settings/view-settings.test.ts` exit 0; `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 52eabcdadf921dd5c0245a90cc879f8e3fc29a92
  - evidence: test-run pass · `pnpm vitest run apps/api/src/view-settings/view-settings.test.ts` exit 0 · mac - · 2b2d10c5cc641bee1706cf86bcbd48887efaacd6
  - evidence: review pass · PR #269 · - - · 7579cd301db2c45c3ac0713db1a14bd2cfeaa942
- [ ] Тест списка: выбор колонок переживает перезагрузку и новый браузерный контекст того же пользователя; колонки фильтра главнее; старый выбор из `localStorage` перенесён один раз.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0; `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/list/filter-columns.test.tsx` exit 0; `pnpm vitest run apps/web/src/routes/deals/list/custom-fields.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 · mac - · 52eabcdadf921dd5c0245a90cc879f8e3fc29a92
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0; `pnpm vitest run apps/web/src/routes/deals/list/filter-columns.test.tsx` exit 0; `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 · mac - · 2b2d10c5cc641bee1706cf86bcbd48887efaacd6
  - evidence: review pass · PR #269 · - - · 7579cd301db2c45c3ac0713db1a14bd2cfeaa942
- [ ] Скриншоты не нужны: вид экрана не меняется.
  - evidence: commit pass · crm-pipedrive-look/14: колонки списков и задач за пользователем на сервере — разметка экранов не менялась · - - · 52eabcdadf921dd5c0245a90cc879f8e3fc29a92
  - evidence: commit pass · crm-pipedrive-look/14: перенос старого выбора колонок без недоступных полей, отказ 400 его удаляет, записи по одной — разметка экранов не менялась · - - · 2b2d10c5cc641bee1706cf86bcbd48887efaacd6
  - evidence: review pass · PR #269 · - - · 7579cd301db2c45c3ac0713db1a14bd2cfeaa942
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47731681290 · ci - · 7579cd301db2c45c3ac0713db1a14bd2cfeaa942

## Результат

- Миграция `0058_view_setting_list_columns`: `view_setting.list_columns` — jsonb-объект `{ deals?, contacts?, organizations?, tasks? }` с массивами ключей колонок; база проверяет форму (`view_setting_list_columns_shape`), ключи — API.
- API: отдельные маршруты `GET` и `PUT /v1/view-settings/columns/:list` (`deals`, `contacts`, `organizations`, `tasks`; другой список — 404); общий `GET /v1/view-settings` не менялся. Ключи проверяет `parseFilterColumns` по одному (до 100, без повторов); неизвестный ключ и поле не из каталога роли — 400 `INVALID_VIEW_SETTING` с путём `columns.<номер>` (в `/v1/filters` такое поле — 422 `CUSTOM_FIELD_UNKNOWN`; расхождение принято на раннем просмотре). Запись меняет только свой список.
- Веб: общий хук `apps/web/src/routes/deals/list/stored-columns.ts` (`useStoredColumns`) для списков и экрана «Задачі» (`useTaskColumns` в `task-columns.ts`, правка `tasks-page.tsx`). Колонки выбранного фильтра записываются на сервер как ручной выбор (как раньше в браузер). Старый выбор из `localStorage` переносится на сервер один раз, только после успешного пустого ответа; при ошибке чтения не переносится.
- Доработка, раунд 1: перенос ждёт загрузки полей списка и отбрасывает колонки полей в архиве, удалённых и скрытых от роли, и повторы — сервер отклонил бы весь набор. Отказ 400 на перенос удаляет старый выбор из браузера; 5xx и сеть — выбор остаётся, перенос при следующем открытии. Записи колонок на сервер идут по одной (из ждущих — последняя), ответ переноса не перезаписывает кэш после выбора на экране. Подставные клиенты списков и задач проверяют ключи, как сервер.
- Порядок колонок с сервера сохраняется; окно «Колонки» по-прежнему ставит выбранные колонки в порядке списка — перестановка в тикете 15.
