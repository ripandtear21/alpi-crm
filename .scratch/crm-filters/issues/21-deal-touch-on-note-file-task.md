# Заметка, файл и выполненная задача обновляют «Час оновлення» сделки

Type: task
Status: done 2026-12-03T19:54Z
PR: #145
Branch: crm-filters/21
Blocked by: 01, 25
Source: ответ владельца 2026-12-03 на «Решено без владельца — подтвердить» («застой сбрасывают заметка, файл, выполненная задача — как в Pipedrive»; spec.md, ответ 8); .scratch/crm-filters/spec.md («Срок неактивности этапа» — «Час оновлення» и механизм); docs/research/pipedrive.md:130 (rotting в Pipedrive: счётчик сбрасывают выполненная активность, заметка, файл, письмо, изменение полей); после 01 — миграции идут по порядку номеров

## Что сделать

Сейчас `deal.updated_at` меняется только при изменении самой сделки (`apps/api/src/deals/deals.ts:386`, `apps/api/src/deals/bulk.ts`). От него считаются «Застояні» (тикет 06), отметка застоявшейся сделки (тикет 14) и условие «Час оновлення». В Pipedrive счётчик сбрасывают ещё заметка, файл и выполненная задача — делаем так же.

1. Новая миграция (номер — следующий в `main`): функция и три триггера базы, которые ставят `updated_at = now()` у не удалённой сделки (`deleted_at is null`) того же проекта:
   - `after insert on note` — у строки задан `deal_id` (`packages/db/migrations/0012_notes_files.ts:22-35`);
   - `after insert on file` — у строки задан `deal_id`;
   - `after update of done_at on task` — `old.done_at is null` и `new.done_at is not null`, у задачи задан `deal_id` (`packages/db/migrations/0036_tasks.ts:127`).
   **Уточнено при реализации (ранняя проверка 2026-12-03):** триггеры — уровня оператора с таблицами переходов (`for each statement`, `referencing … table`), а на `task` — `after update on task` без списка столбцов: PostgreSQL не допускает таблицы переходов вместе со списком столбцов, условие `done_at` проверяет функция. Строчный триггер не годится: массовое «виконано» (`apps/api/src/tasks/bulk.ts`) одним UPDATE меняет задачи разных сделок и брал бы сделки в порядке обхода строк — два встречных массовых действия сцеплялись бы (40P01, ответ 500). Функция блокирует сделки по порядку id в режиме `for no key update` (с `for key share` проверки внешнего ключа он не конфликтует) и не берёт блокировок, если подходящих строк нет. По той же причине `entityFor` (`apps/api/src/timeline/entity.ts`) берёт сделку перед записью заметки или файла `for no key update`, а не `for share`: две записи к одной сделке под `for share` сцеплялись бы в триггере.
   Триггер, а не код маршрутов: заметки, файлы и выполнение задач пишутся из нескольких мест (`apps/api/src/notes/notes.ts:175`, `apps/api/src/files/files.ts:230`, `apps/api/src/tasks/tasks.ts:373`, массовое выполнение — `apps/api/src/tasks/bulk.ts:103`), а триггер ловит все пути, как `deal_stage_live` (`packages/db/migrations/0010_deals.ts:237`).
2. Функция работает с правами вызывающего (без `security definer`): у роли приложения уже есть `update` столбца `updated_at` сделки (`DEAL_UPDATABLE`, `0010_deals.ts:278`), RLS `project_isolation` действует. Обновление только `updated_at` не задевает триггеры `before update of stage_id, status, deleted_at` и `lost_reason_id`.
3. Не сбрасывают счётчик: правка и удаление заметки, удаление файла, снятие отметки «выполнена», создание и правка невыполненной задачи (в Pipedrive запланированная активность гниение не останавливает), заметка и файл контакта или организации.
4. Событие `deal.updated` не шлётся: поля сделки не менялись. Журнал изменений сделки не пишется.
5. Типы таблиц в `packages/db/src/schema.ts` не меняются.
6. ADR 0003 (`docs/adr/0003-crm-ne-menyaet-sdelki-sama.md`) — дополнение: «Час оновлення» сделки (`updated_at`) — момент последней активности, как в Pipedrive; его сдвигают заметка, файл и выполненная задача сделки (решение владельца 2026-12-03); поля сделки по-прежнему меняются только тем, что названо в действии. «Змінено» в списке, CSV и сортировка по `updatedAt` сдвигаются вместе с ним (отзыв критика 2026-12-03, возражение 3).

## Where in code

- `packages/db/migrations/00NN_deal_touch.ts` — новое
- `apps/api/src/deals/updated-at-touch.test.ts` — новое (через маршруты заметок, файлов и задач на embedded PostgreSQL)
- `docs/adr/0003-crm-ne-menyaet-sdelki-sama.md` — дополнение
- `apps/api/src/timeline/entity.ts` — режим блокировки сделки в `entityFor` (`for no key update` вместо `for share`; добавлено с согласия оркестратора 2026-12-03, ранняя проверка)
- `apps/api/src/notes/migration.test.ts`, `packages/db/src/project-isolation.test.ts`, `apps/api/src/history/undo/migration.test.ts`, `apps/api/src/trash/migration.test.ts`, `apps/api/src/task-types/task-types.test.ts`, `packages/db/src/saved-filters.test.ts` — только строка `0040_deal_touch` в списках миграций (добавлено с согласия оркестратора 2026-12-03)

## Done when

- [ ] Тест: заметка к сделке, файл к сделке, отметка задачи сделки выполненной (по одной и массово) — `updatedAt` сделки в `GET /v1/deals/:id` становится новее прежнего (подменённое время).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/updated-at-touch.test.ts` exit 0 (17 тестов) · mac - · 760667a2b091c1be1349c0eeb1157f360d6c809e
  - evidence: review pass · PR #145 · - - · cbd2c7357c1cf2dc0bdab1244d509160022a4a28
- [ ] Тест: правка заметки, удаление файла, снятие отметки «выполнена», новая невыполненная задача, заметка контакта сделки, задача без сделки — `updatedAt` сделки не меняется; удалённая в корзину сделка не меняется.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/updated-at-touch.test.ts` exit 0 (17 тестов) · mac - · 760667a2b091c1be1349c0eeb1157f360d6c809e
  - evidence: review pass · PR #145 · - - · cbd2c7357c1cf2dc0bdab1244d509160022a4a28
- [ ] Тест изоляции: заметка в контексте проекта A со ссылкой на сделку проекта B отклоняется базой, `updated_at` сделки B не меняется.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/updated-at-touch.test.ts` exit 0 (17 тестов) · mac - · 760667a2b091c1be1349c0eeb1157f360d6c809e
  - evidence: review pass · PR #145 · - - · cbd2c7357c1cf2dc0bdab1244d509160022a4a28
- [ ] Тест красный на мутанте: если убрать триггер на `task`, тест выполненной задачи падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · мутант без триггера на task: `pnpm vitest run apps/api/src/deals/updated-at-touch.test.ts` exit 1, красные 3 теста (одиночная и массовая отметка, два встречных массовых «виконано»); подробности в «Результат» · mac - · 760667a2b091c1be1349c0eeb1157f360d6c809e
  - evidence: review pass · PR #145 · - - · cbd2c7357c1cf2dc0bdab1244d509160022a4a28
- [ ] Миграция применяется на чистую базу и на базу с данными `pnpm seed` и откатывается.
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47168181496 · ci - · cbd2c7357c1cf2dc0bdab1244d509160022a4a28
- [ ] Задание CI зелёное на ветке (ссылка на запуск).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47168181496 · ci - · cbd2c7357c1cf2dc0bdab1244d509160022a4a28

## Результат

- Миграция `0040_deal_touch`: функция `public.deal_touch()` (права вызывающего, `search_path = pg_catalog, pg_temp`) и три триггера `deal_touch` уровня оператора с таблицами переходов — `after insert` на `note` и `file`, `after update` на `task` (переход `done_at` из null в не null проверяет функция). Сделки блокируются по порядку id `for no key update`; без подходящих строк блокировок нет.
- `entityFor` (`apps/api/src/timeline/entity.ts`) берёт сделку перед записью заметки или файла `for no key update` вместо `for share` — иначе две записи к одной сделке сцеплялись в триггере (тест давал [500, 201], 40P01). Решение принято без владельца (с согласия оркестратора): правка и удаление заметок и файлов одной сделки теперь идут последовательно. Защита от слияния прежняя — тест «заметка, файл… добавленные ко второй сделке во время слияния» в `apps/api/src/merge/deal-merge.test.ts` зелёный.
- Мутанты, по одному прогону `pnpm vitest run apps/api/src/deals/updated-at-touch.test.ts`: без триггера на `task` — красные 3 теста (одиночная и массовая отметка, два встречных массовых «виконано»); отдельно: без проверки `o.done_at is null` — красный «повторная отметка с другим результатом», без `d.deleted_at is null` — красный «сделка в корзине»; `forShare()` в `entityFor` — красный «две заметки к одной сделке одновременно»; `for update` в триггере — красный «две вставки заметок … мимо API»; без `order by d.id` — зелёные: `array_agg(distinct …)` уже отсортирован, у встречных операторов один план, сцепление не воспроизвелось.
- Миграция применяется на чистую базу и откатывается: тест в `updated-at-touch.test.ts` (откат до 0039 и повторное применение на базе с данными) и списки миграций в `packages/db/src/project-isolation.test.ts`. Данные `pnpm seed` вместе с триггерами проверяет задание CI `e2e`: стенд (`e2e/global-setup.ts` → `e2e/support/stack.ts`) накатывает все миграции, включая 0040, и потом запускает seed. Применение 0040 поверх уже заполненной базы проверяет откат и повторное применение в `updated-at-touch.test.ts`. Миграция только создаёт функцию и триггеры и строк не меняет.
- Сид (`apps/api/src/seed/history-store.ts:549`): заметки ключа к существующим сделкам теперь ставят сделке время запуска сида; демо «Застояні» — забота тикета 10.
