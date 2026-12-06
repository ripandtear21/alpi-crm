# Воронка и фильтр канбана запоминаются за пользователем на сервере

Type: task
Status: done 2026-12-06T18:36Z
PR: #254
Branch: crm-pipedrive-look/13
Blocked by: 11
Source: решение владельца 2026-12-04 по вопросу 7 spec.md — вариант А: решение 2026-12-04 «всё как в Pipedrive» заменяет в этой части решение 2026-12-03 (`.scratch/crm-filters/spec.md:171`: выбор канбана и списка — «в адресе страницы … и в `localStorage` браузера …, не на сервере»); воронка и выбор меню канбана хранятся на сервере за пользователем; решение владельца 2026-12-04 (пункт 1); .scratch/crm-pipedrive-look/spec.md («Модель данных» — настройки вида); docs/research/pipedrive-parity.md (строки 3.10, 18.7); после `crm-filters/24` (таблица настроек вида и `apps/api/src/view-settings/**`) и `crm-filters/19` (выбор канбана в адресе и `localStorage`)

## Что сделать

**Решение владельца 2026-12-04 по вопросу 7 — вариант А.** Решение 2026-12-03 (`.scratch/crm-filters/spec.md:171`: выбор канбана и списка — «в адресе страницы … и в `localStorage` браузера …, не на сервере») в части воронки и выбора меню канбана заменено: Pipedrive помнит воронку и фильтр за пользователем на любом компьютере (сверка 3.10). Адрес по-прежнему главнее, `localStorage` — до ответа сервера.

`crm-filters/24` хранит на сервере сортировку канбана. Здесь — воронка и выбор меню «Фільтр» канбана (фильтр, владелец или команда, быстрые условия, «закриті»), чтобы на другом компьютере открылся свой канбан.

1. Настройки вида пользователя в проекте (`apps/api/src/view-settings/**`, таблица `crm-filters/24`; новая миграция, если нужны столбцы): `kanbanPipelineId`, `kanbanSelection` (то же, что в адресе канбана). Неизвестная или удалённая воронка — как отсутствие значения. Сделки, фильтр которого стал невидим, — как у `crm-filters/08`.
2. Канбан (`kanban-page.tsx`, `readStoredPipeline` и `storeView`): порядок — адрес → настройка на сервере → `localStorage` → первая воронка. Смена воронки и выбора пишет на сервер (без лишних запросов: не чаще раза на изменение).
3. Клиент настроек вида — `apps/web/src/routes/deals/view-settings-api.ts` (если `crm-filters/24` положил его в другое место — там).

## Where in code

- `apps/api/src/view-settings/**`
- новая миграция (если нужна), `packages/db/src/schema.ts`
- `apps/web/src/routes/deals/kanban-page.tsx`
- `apps/web/src/routes/deals/view-settings-api.ts`
- тесты рядом

## Done when

- [ ] Тест API: настройка сохраняется за пользователем в проекте; другой пользователь её не видит; тест изоляции по проекту (если добавлены столбцы — существующий тест таблицы дополнен).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/view-settings/view-settings.test.ts` exit 0; `pnpm vitest run --no-file-parallelism packages/db/src/project-isolation.test.ts` exit 0 · mac - · 8f758700f4e369eb9c8aa69c808f167a65129acd
  - evidence: review pass · PR #254 · - - · 2498fd2c36e44d39f835efb3a6112399a642728b
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47684248439 · ci - · 2498fd2c36e44d39f835efb3a6112399a642728b
- [ ] Тест канбана: выбранная воронка и фильтр после перезагрузки и в новом браузерном контексте того же пользователя те же; адрес главнее настройки.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 · mac - · 8f758700f4e369eb9c8aa69c808f167a65129acd
  - evidence: review pass · PR #254 · - - · 2498fd2c36e44d39f835efb3a6112399a642728b
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47684248439 · ci - · 2498fd2c36e44d39f835efb3a6112399a642728b
- [ ] Скриншоты не нужны: вид экрана не меняется.
  - evidence: commit pass · crm-pipedrive-look/13: воронка и выбор канбана за пользователем на сервере — разметка экрана не менялась · - - · 8f758700f4e369eb9c8aa69c808f167a65129acd
  - evidence: review pass · PR #254 · - - · 2498fd2c36e44d39f835efb3a6112399a642728b
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: review pass · PR #254 · - - · 2498fd2c36e44d39f835efb3a6112399a642728b
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47684248439 · ci - · 2498fd2c36e44d39f835efb3a6112399a642728b

## Результат

- Миграция `0056_view_setting_kanban_view`: `view_setting.deal_kanban_pipeline_id` (ключ на воронку своего проекта, удаление воронки обнуляет только этот столбец) и `deal_kanban_selection` (jsonb-объект параметров адреса канбана).
- API `/v1/view-settings`: запись стала частичной — меняются только пришедшие `dealKanbanSort`, `kanbanPipelineId`, `kanbanSelection`. Тело без единой настройки — 400 `INVALID_VIEW_SETTING` с путём `''` (раньше — `dealKanbanSort`). Архивная воронка читается как `null`; на запись — только действующая воронка проекта.
- Клиент настроек вида — новый `apps/web/src/routes/deals/view-settings-api.ts` с контекстом (`useViewSettingsApi`), а не `deals-api.ts`: тот файл правит тикет 22 этой волны (принято ранней проверкой 2026-12-06). Канбан ждёт ответа сервера о настройках до первых запросов колонок; без ответа — память браузера.
- Тестовая сеть `apps/web/src/test/setup.ts` отвечает на `/api/v1/view-settings` настройками без выбора: без этого канбан в тестах без провайдера (`router.test.tsx`, `deal-panel.test.tsx`, `lists.test.tsx`, `deal-card-page.test.tsx`) ждал бы ответа вечно. Файл вне трассы — решение исполнителя, вынесено в отчёт.
- Долг на удаление после слияния тикета 22: `DealsApi.viewSettings`, `DealsApi.saveViewSettings` и тип `ViewSettings` в `apps/web/src/routes/deals/deals-api.ts` и их подстановки в `fake-deals-api.ts` (`settings`, `failSettings`, `viewSettings`, `saveViewSettings`) больше никем не вызываются.
