# История этапов сделки: условия «етап — був» и «увійшов на етап»

Type: task
Status: done 2026-12-04T13:22Z
PR: #164
Branch: crm-filters/15
Blocked by: 13, 16, 20
Source: решения владельца 2026-12-03 (ответ на вопросы спецификации 4 — «етап — був», «увійшов на етап»); .scratch/crm-filters/spec.md («Язык условий» — «История этапов»); docs/research/pipedrive-filters.md («Операторы по типам полей» — этап, «вошёл на этап»)

## Что сделать

1. Новая миграция: таблица `deal_stage_entry` — `id`, `project_id`, `deal_id`, `stage_id`, `entered_at`; составные ключи `(project_id, deal_id)` на `deal` (каскадное удаление) и `(project_id, stage_id)` на `stage`; индекс `(project_id, deal_id, stage_id, entered_at desc)`; RLS `project_isolation`, права роли приложения. Типы — `packages/db/src/schema.ts`.
2. Запись — триггером базы на `deal`: `after insert` и `after update of stage_id` (когда этап изменился), со временем `stage_changed_at`; так её получают все пути смены этапа — карточка, массовая операция (`apps/api/src/deals/bulk.ts:339`), канбан, ключ API, откат.
3. Прошлое — той же миграцией: из `change_log` (`entity_type = 'deal'`, `field = 'stageId'`, `after` — новый этап, `occurred_at` — время) и текущего этапа сделки (`stage_id`, `stage_changed_at`), без дублей; для сделок без записей о смене этапа — только текущий этап.
4. Условия в `packages/shared/src/filters/**` и `apps/api/src/filters/compile.ts`:
   - оператор этапа `was` («був»): значение — этап или список этапов; сделка когда-либо стояла на одном из них (в том числе сейчас);
   - поле `stageEntered` («увійшов на етап»): значение `{ stage, at? }`; `eq`/`neq` без `at` — входила / не входила на этап; `lt|lte|gt|gte` с `at` (дата или относительная дата тикета 13) — по времени последнего входа на этот этап.
5. Перед началом — сверить форму «увійшов на етап» и «етап — був» с выгрузкой владельца (тикет 20, коды `/v1/filters/helpers`). Расхождение с `spec.md` — поправить условие и `spec.md`, записать в «Результат».

## Where in code

- `packages/db/migrations/**` — новая миграция (таблица, триггер, заполнение прошлого)
- `packages/db/src/schema.ts` — `DealStageEntryTable`
- `packages/db/src/project-isolation.test.ts` — `deal_stage_entry` в проверке RLS
- `packages/shared/src/filters/**`
- `apps/api/src/filters/compile.ts`
- `apps/web/src/locales/uk/lists.json`, `apps/web/src/locales/ru/lists.json` — подпись оператора «був» (добавлено после раннего обзора: новый оператор без неё не собирается)
- `apps/web/src/routes/deals/list/fake-lists-api.ts` — ветка `was` подставного клиента
- `apps/web/src/routes/deals/list/filter-editor.tsx` — скрыть `stageEntered` и «був» до тикета 07
- `apps/api/src/notes/migration.test.ts`, `apps/api/src/task-types/task-types.test.ts`, `apps/api/src/history/undo/migration.test.ts`, `apps/api/src/deals/updated-at-touch.test.ts`, `apps/api/src/trash/migration.test.ts` — 0043 в списках миграций при откате и повторном применении; `apps/api/src/deals/deals.test.ts` — откат 0043 перед откатом 0010 (добавлено после красного CI, круг 1)
- тесты рядом

## Done when

- [ ] Тест триггера: создание сделки, смена этапа карточкой, массовой операцией и ключом API — каждая пишет строку; смена другого поля — нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/stage-history.test.ts packages/db/src/deal-stage-entry.test.ts` exit 0 · mac - · bda1a27222e601348ffdbf1eb09d08866f096e04
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=3 apps/api/src/filters/stage-history.test.ts packages/db/src/deal-stage-entry.test.ts` exit 0 · mac - · 53f7c0afe9af50a6eceb83eead86599292d2974d
  - evidence: review pass · PR #164 · - - · e0a717168951b0787a3131de7e9df3217c4c174f
- [ ] Тест заполнения прошлого: сделка с двумя сменами этапа в `change_log` получает три строки (начальный этап — из `before` первой смены) с верными временами; повтор миграции не дублирует.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/deal-stage-entry.test.ts` exit 0 · mac - · bda1a27222e601348ffdbf1eb09d08866f096e04
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=3 packages/db/src/deal-stage-entry.test.ts` exit 0 · mac - · 53f7c0afe9af50a6eceb83eead86599292d2974d
  - evidence: review pass · PR #164 · - - · e0a717168951b0787a3131de7e9df3217c4c174f
- [ ] Тест условий на embedded PostgreSQL: «Етап — був „Встреча проведена“» — сделки, которые там были, в том числе ушедшие дальше и проигранные; «Увійшов на етап „Встреча проведена“ після 1 листопада» и «— цей тиждень» — по времени входа в поясе проекта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/stage-history.test.ts` exit 0 · mac - · bda1a27222e601348ffdbf1eb09d08866f096e04
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=3 apps/api/src/filters/stage-history.test.ts` exit 0 · mac - · 53f7c0afe9af50a6eceb83eead86599292d2974d
  - evidence: review pass · PR #164 · - - · e0a717168951b0787a3131de7e9df3217c4c174f
- [ ] Тест изоляции: строки `deal_stage_entry` проекта A не видны в контексте B; условие «був» в контексте B не видит истории A.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts apps/api/src/filters/stage-history.test.ts` exit 0 · mac - · bda1a27222e601348ffdbf1eb09d08866f096e04
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=3 packages/db/src/project-isolation.test.ts apps/api/src/filters/stage-history.test.ts` exit 0 · mac - · 53f7c0afe9af50a6eceb83eead86599292d2974d
  - evidence: review pass · PR #164 · - - · e0a717168951b0787a3131de7e9df3217c4c174f
- [ ] Тест красный на мутанте: если триггер не срабатывает при массовой смене этапа, тест триггера падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · мутант `after update of title on deal` — `pnpm vitest run apps/api/src/filters/stage-history.test.ts` exit 1; восстановлено — exit 0 · mac - · bda1a27222e601348ffdbf1eb09d08866f096e04
  - evidence: review pass · PR #164 · - - · e0a717168951b0787a3131de7e9df3217c4c174f
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47341593031 · ci - · e0a717168951b0787a3131de7e9df3217c4c174f

Проверка: линза безопасности (`security`) — RLS новой таблицы.

## Результат

Сделано в ветке `crm-filters/15`:

- Миграция `packages/db/migrations/0043_deal_stage_entry.ts`: таблица `deal_stage_entry`, составные ключи `(project_id, deal_id)` на `deal (project_id, id)` (каскадное удаление) и `(project_id, stage_id)` на `stage`, уникальный индекс `deal_stage_entry_idx (project_id, deal_id, stage_id, entered_at desc)`, RLS `project_isolation`, роли приложения — только `SELECT`. Запись — функция `deal_stage_entry_record()` (`SECURITY DEFINER`, `search_path = pg_catalog, pg_temp`, `plan_cache_mode = force_custom_plan`, `EXECUTE` у `PUBLIC` отозван): триггер `after insert` уровня оператора (таблица переходов `new_rows`) и строчный `after update of stage_id … when (old.stage_id is distinct from new.stage_id)`; время входа — `stage_changed_at`; `on conflict do nothing` — повтор того же входа в одной транзакции (A → B → A → B) не падает. Сделку триггер не трогает: рекурсии с `deal_touch` (0040) нет.
- Прошлое — `backfillStageEntries` той же миграции: начальный этап — `before` первой смены `stageId` со временем создания сделки, каждая смена — `after` с `occurred_at`, текущий этап — если смен нет или последняя смена ведёт не на него; учитываются только смены, чей этап есть в проекте сделки. Повтор не дублирует (уникальный индекс).
- Условия: `packages/shared/src/filters/index.ts` — оператор этапа `was` (id или список id), поле `stageEntered` (тип `stage_entry`, значение `StageEntryValue { stage, at? }`); `apps/api/src/filters/compile.ts` — `stageWasCondition`, `stageEnteredCondition` (время последнего входа — `max(entered_at)`), общая `dateCondition` для дат.
- Веб (пути добавлены в «Where in code» после раннего обзора): подпись оператора «був» в `apps/web/src/locales/{uk,ru}/lists.json`, ветка `was` в `fake-lists-api.ts`; редактор (`filter-editor.tsx`) пока не предлагает поле `stageEntered` и оператор «був» — подпись поля и поле ввода `{ stage, at }` и списка этапов делает тикет 07; уже записанное в фильтре условие остаётся выбранным.

Ключи и время вставки: `plan_cache_mode = force_custom_plan` у функции триггера — проверка внешних ключей вставленных строк планируется заново при каждой вставке. Общий план, закэшированный соединением, пока `deal` была маленькой, — полный просмотр `deal` на каждую строку истории. Замер `pnpm vitest run apps/api/src/filters/custom-fields.test.ts` (вставка 100 тыс. сделок нового проекта) со составным ключом: 131 с, exit 0; без работы триггера — 109 с. В первом круге ключ на сделку был простым (`deal (id)`) с неверным объяснением медленной вставки; после обзора (REJECTED, PR #164) ключ составной, как в пункте 1, а вставку строки «проект A, сделка B, этап A» отклоняет `deal_stage_entry_deal_fkey` (`packages/db/src/project-isolation.test.ts`; мутант с простым ключом — красный).

Пункт 5 (сверка формы): с выгрузкой владельца не сверено — файла выгрузки (`*.pipedrive-export.json`) нет, пункт 5 тикета 20 не проверен (нужен токен владельца). Сверено с таблицей `/v1/filters/helpers` в `docs/research/pipedrive-filters.md`: у «вошёл на этап» операторы даты (является, не является, после, до, точно или после, точно или до). Расхождение со `spec.md`: там `eq`/`neq` были только без `at`, а пункт «Done when» требует «— цей тиждень». Теперь `eq`/`neq` принимают и `at` — последний вход в этот день (период) / не в него; без `at` — входила / не входила. `spec.md` («История этапов») исправлен.

Мутант (пункт 5 «Done when», проверено один раз): в миграции `after update of stage_id on deal` заменено на `after update of title on deal` (триггер не срабатывает при смене этапа) — `pnpm vitest run apps/api/src/filters/stage-history.test.ts` код 1, красные все тесты файла, которым нужна история, среди них «создание, карточка, массовая операция, ключ API — по строке…» и «массовая смена этапа нескольких сделок — по строке у каждой». Файл восстановлен, тесты снова зелёные.

Красный CI, круг 1: тесты отката старых миграций не знали 0043. Пять тестов (`notes`, `task-types`, `history/undo`, `deals/updated-at-touch`, `trash`) сверяют список миграций при откате и повторном применении — 0043 добавлена в списки, как раньше 0042. `deals/deals.test.ts` вызывает `down` миграций, ссылающихся на `deal`, перед откатом 0010 — первым теперь вызывается `down` 0043 (без него `drop table deal` отклоняется: от неё зависит `deal_stage_entry`; проверено мутантом — тест красный).

Вне тикета: `apps/api/src/seed/history-store.ts:731` сдвигает `stage_changed_at` без смены этапа — у сид-сделок время входа в `deal_stage_entry` не сдвинется.
