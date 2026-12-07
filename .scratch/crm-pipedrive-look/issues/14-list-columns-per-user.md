# Колонки списков сделок, контактов, организаций и задач — за пользователем на сервере

Type: task
Status: claimed 2026-12-06T23:09Z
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
- [ ] Тест списка: выбор колонок переживает перезагрузку и новый браузерный контекст того же пользователя; колонки фильтра главнее; старый выбор из `localStorage` перенесён один раз.
- [ ] Скриншоты не нужны: вид экрана не меняется.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
