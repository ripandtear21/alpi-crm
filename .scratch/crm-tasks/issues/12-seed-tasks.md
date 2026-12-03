# Тестовые задачи в pnpm seed

Type: task
Status: done 2026-12-03T03:22Z
PR: #110
Branch: crm-tasks/12
Blocked by: 02, 04
Source: .scratch/crm-build/map.md (Notes: в каждом эпике — тестовые данные, тысячи сделок); .scratch/crm-tasks/spec.md («Приёмка владельцем»); .scratch/crm-history/issues/08-seed-operations-and-key-changes.md (образец)

## Что сделать

1. `apps/api/src/seed/tasks-plan.ts` и `tasks-store.ts` (образец — `seed/history-plan.ts`/`history-store.ts`), вызов из `apps/api/src/cli/seed.ts`:
   - у ~70 % открытых сделок — 1–3 невыполненные задачи стартовых типов (22 типа владельца из `spec.md`, в том числе три типа звонков); среди сделок с задачами — просроченные, сегодняшние (со временем и на день), будущие и на несколько дней, чтобы на канбане были все четыре цвета метки, а у ~30 % сделок — жёлтый ⚠;
   - выполненные задачи с «Результат» в прошлом — для истории;
   - ответственные — пользователи seed по их командам (для проверки охвата); часть задач привязана к контактам и организациям без сделки;
   - у менеджера `seed.manager02@example.com` — задача сегодня через 20 минут после запуска seed и задачи на этой неделе для календаря.
2. Детерминированно от зерна seed (`apps/api/src/seed/random.ts`), повторный запуск досоздаёт недостающее, `--reset` удаляет только созданное этой командой; масштаб — `--scale`.
3. Задачи пишутся напрямую в базу кодом seed (как сделки в `seed/store.ts`), без событий; `apps/api/src/tasks/**` не трогать.

## Where in code

- `apps/api/src/seed/**`
- `apps/api/src/cli/seed.ts`
- тесты рядом (`apps/api/src/seed/*.test.ts`)

## Done when

- [ ] Тест плана: при фиксированном зерне и дате у открытых сделок есть все четыре состояния метки; выполненные задачи с результатами есть.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/tasks-plan.test.ts` exit 0 · mac - · 116507a39bfbcd20c8de2eaaef0e0d64fb517ef3
  - evidence: review pass · PR #110 · - - · aeea68e9980ae86c8b78dcfaec1c971cfaeb8306
- [ ] Тест: повторный `runSeed` не дублирует задачи; `--reset` удаляет только задачи seed.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/tasks-store.test.ts` exit 0 · mac - · 116507a39bfbcd20c8de2eaaef0e0d64fb517ef3
  - evidence: review pass · PR #110 · - - · aeea68e9980ae86c8b78dcfaec1c971cfaeb8306
- [ ] Тест красный на мутанте: если `--reset` удаляет задачи без пометки seed, тест «удаляет только задачи seed» падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/tasks-store.test.ts` on the mutant without the seed mark: exit 1 (expected 3 hand tasks, 0 left) · mac - · 116507a39bfbcd20c8de2eaaef0e0d64fb517ef3
  - evidence: review pass · PR #110 · - - · aeea68e9980ae86c8b78dcfaec1c971cfaeb8306
- [ ] `pnpm seed` на чистой базе завершается с кодом 0 (вывод приложен к отчёту).
  - evidence: test-run pass · `pnpm seed` on a fresh embedded-postgres database exit 0; rerun exit 0; `pnpm seed --reset` exit 0 · mac - · 116507a39bfbcd20c8de2eaaef0e0d64fb517ef3
  - evidence: review pass · PR #110 · - - · aeea68e9980ae86c8b78dcfaec1c971cfaeb8306
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 (132 test files, 1742 tests) · mac - · 116507a39bfbcd20c8de2eaaef0e0d64fb517ef3
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47024470709 · ci - · aeea68e9980ae86c8b78dcfaec1c971cfaeb8306

## Результат

- План — `apps/api/src/seed/tasks-plan.ts` (свой генератор, сдвиг зерна 14), запись — `apps/api/src/seed/tasks-store.ts`, правила `--reset` — `apps/api/src/seed/store.ts` (`resetProjects`, `hasHandMadeData`, `deleteSeedApiKeys`). Пометка задачи seed — `external_link` с видом `task`, как у сделок: новая колонка и миграция не понадобились.
- Проект, созданный seed (`createProject` из `@alpi/db`), стартовых типов не получал — seed вставляет набор `STARTER_TASK_TYPES` сам, если в проекте нет ни одного типа.
- `--reset`: сначала удаляются задачи seed; сделка, контакт и организация seed, к которым руками поставили задачу, остаются (как с заметкой); проект с ручной задачей или со своим типом задачи (не из стартового набора) остаётся; тестовый ключ API, которым создали или удалили задачу, остаётся.
- Мутанты (проверено один раз, `apps/api/src/seed/tasks-store.test.ts`): `--reset` удаляет задачи проекта без условия пометки seed — тест «удаляет только задачи seed» красный (ожидалось 3 ручные задачи, осталось 0). Без защиты сделки, контакта, организации и без условия «в проекте есть задача» в `hasHandMadeData` — тоже красный, каждый.
- Раунд 2 (проверка PR #110): два новых теста `--reset` и их мутанты. Без условия «свой тип задачи не из стартового набора» в `hasHandMadeData` тест «проект seed со своим типом задачи остаётся» красный: проект «Франч» удалён. Без защиты задачи в `deleteSeedApiKeys` тест «тестовый ключ API seed, которым поставили задачу, остаётся» красный: сброс падает с ошибкой внешнего ключа `task_api_key_fkey`.
- `pnpm seed` на чистой базе (embedded-postgres во временной папке, полный объём): код 0, «ALPI»: задач 7639 (невыполненных 4888, выполненных 2751), «Франч»: 537 (372 и 165); повторный запуск — создано задач 0; `--reset` — «Удалено: задач 8176», проекты удалены целиком.
- Задачи «сегодня» и «через 20 минут» считаются от времени запуска; повторный запуск в другой день их не сдвигает и новых не досоздаёт (ключи стабильны) — для свежих дат нужен `pnpm seed --reset` и заново.
