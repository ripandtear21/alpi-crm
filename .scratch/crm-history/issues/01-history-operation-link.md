# Связь истории изменений с операцией

Type: task
Status: done 2026-12-02T02:18Z
PR: #55
Branch: crm-history/01
Risk: high
Blocked by: —
Source: .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункты 1, 2, 3, 6, 9, 13); docs/adr/0006-zashchita-ot-poteri-dannykh.md; .scratch/crm-history/spec.md («Модель данных»); docs/product/critic/crm-history-2026-12-02.md (возражения 2 и 3)

## Что сделать

Начинается после слияния эпика `crm-intake` целиком.

Сейчас строка `change_log` (`packages/db/migrations/0009_contacts.ts:138-152`) знает автора и время, но не операцию: массовые действия пишут автором только инициатора (`apps/api/src/deals/bulk.ts:140-142`, `apps/api/src/deals/transfer.ts:150`), а создание записи в историю не пишется вовсе (сделка ключом — `created_by = null`, `apps/api/src/deals/deals.ts:448-466`). Тикет даёт каждой операции id и связывает с ним историю, созданные и затронутые записи. Сам откат — тикет 03.

Миграция (следующий номер на момент работы), таблицы с `project_id` и RLS:

- `history_operation` — вид (`bulk`, `api_key_request`, `undo`), `bulk_job_id` или `api_key_id`, автор (пользователь или ключ — ровно один), начало и конец, `undo_until` (конец + 30 дней), `undone_by` — операция-откат. У отката — что он откатывает: id операции или ключ и период `from`–`to`. Роль приложения меняет только конец, `undo_until` и `undone_by`.
- `change_log.operation_id` — ссылка на операцию того же проекта (составной внешний ключ, как `actor_api_key_id` в `0019_api_keys.ts:170-177`); заполняется только при вставке, `UPDATE` у роли приложения по-прежнему нет.
- `history_operation_created` — что операция создала: вид (`deal`, `contact`, `organization`, `note`, `file`, `deal_product`) и id. Только добавление.
- `history_operation_record` — какие записи операция затронула: операция, вид записи, id записи; одна строка на пару «операция — запись». Пишется при каждой строке истории с `operation_id` и при каждой записи в `history_operation_created`. **Не удаляется** при окончательном удалении записи из корзины: `purge_from_trash` стирает историю записи (`packages/db/migrations/0027_contact_merge.ts:104-107` для сделок, `:137-140` для остальных), а эта таблица в функцию не входит и внешнего ключа на запись не имеет. Отсюда движок тикета 03 берёт список затронутых записей и узнаёт про окончательно удалённые — пропуск «остаточно видалено». Только добавление.

Как операция попадает в историю — без правки модулей сделок, контактов, заметок и файлов:

- **Ленивое создание.** Тот, кто начинает операцию, только кладёт в транзакцию её описание — локальные настройки транзакции (`set_config(..., true)`, как `app.project_id`): заранее выбранный id, вид, ключ или пользователь. Строка `history_operation` создаётся функцией базы при **первой** записи истории или созданного в этой транзакции (вставка с `on conflict do nothing`). Запрос, который ничего не записал, операции не оставляет.
- Триггер `before insert` на `change_log` ставит `operation_id` из настройки транзакции и пишет `history_operation_record`. Триггеры `after insert` на `deal`, `contact`, `organization`, `note`, `file`, `deal_product` пишут `history_operation_created` и `history_operation_record`, если в транзакции есть описание операции. Без описания (ручная правка по сессии, приём регистраций, система) — `operation_id = null`, как сейчас.
- **Запрос ключа** (`apps/api/src/middleware/project-context.ts:109-152`): изменяющий метод кладёт описание операции `api_key_request` в начале транзакции. Ответ `4xx` без записей и повтор по `Idempotency-Key` (обработчик не вызывается, `apps/api/src/http/idempotency.ts:29`) ничего не пишут — значит, и операции нет. Удачный запрос закрывает операцию, если она создана.
- **Массовая операция** (`apps/api/src/bulk/runner.ts`): каждая порция кладёт описание операции `bulk` с одним id на весь `bulk_job`; конец операции ставится при окончании (`done` и `failed`). Передача при отключении участника (`apps/api/src/members/transfer.ts`) идёт тем же исполнителем.
- Функции `apps/api/src/history/**` — положить описание, прочитать id операции текущей транзакции, закрыть операцию; ими же пользуется откат (тикет 03).

Решено без владельца — подтвердить: отдельные таблицы операции, а не вычисление по автору и времени; одна операция на каждый изменяющий запрос ключа; операции до выкладки не откатываются.

## Where in code

- `packages/db/migrations/*_history_operation.ts` — новая миграция: таблицы операции, созданного и затронутого, столбец операции в истории, функции и триггеры
- `packages/db/src/schema.ts` — типы новых таблиц и столбца операции в `ChangeLogTable`
- `apps/api/src/history/**` — новое: описание операции в транзакции, id текущей операции, закрытие
- `apps/api/src/bulk/runner.ts` — описание операции на каждую порцию, закрытие при окончании
- `apps/api/src/middleware/project-context.ts` — описание операции на изменяющий запрос ключа

## Done when

- [ ] Миграция применяется на чистую базу и откатывается.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/migration.test.ts` exit 0 · mac - · 8aa2126084f2ff715f9eed177e598f17fd512d8a
  - evidence: review pass · PR #55 · - - · fa4604b55b779859c996e210cda97e397b8dcf58
- [ ] Тест изоляции: `history_operation`, `history_operation_created` и `history_operation_record` проекта A не видны в контексте B без фильтра в коде; `change_log.operation_id` не ссылается на операцию другого проекта (ошибка внешнего ключа).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/history.test.ts` exit 0 (describe «изоляция проектов») · mac - · 8aa2126084f2ff715f9eed177e598f17fd512d8a
  - evidence: review pass · PR #55 · - - · fa4604b55b779859c996e210cda97e397b8dcf58
- [ ] Тест: массовый архив — одна операция `bulk` со ссылкой на `bulk_job`; у всех её строк `change_log` — этот `operation_id`, все сделки — в `history_operation_record`; ручная правка той же сделки тем же человеком в ту же минуту — `operation_id = null`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/history.test.ts` exit 0 (describe «массовая операция») · mac - · 8aa2126084f2ff715f9eed177e598f17fd512d8a
  - evidence: review pass · PR #55 · - - · fa4604b55b779859c996e210cda97e397b8dcf58
- [ ] Тест: изменяющий запрос ключа — одна операция `api_key_request`; созданная им сделка и заметка — в `history_operation_created` и `history_operation_record`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/history.test.ts` exit 0 (изменяющий запрос — одна операция api_key_request) · mac - · 8aa2126084f2ff715f9eed177e598f17fd512d8a
  - evidence: review pass · PR #55 · - - · fa4604b55b779859c996e210cda97e397b8dcf58
- [ ] Тест: запрос ключа с ответом `4xx` без записей, повтор по `Idempotency-Key` и `GET` операции не оставляют (строк `history_operation` не прибавилось).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/history.test.ts` exit 0 (ответ 4xx, повтор по Idempotency-Key и GET) · mac - · 8aa2126084f2ff715f9eed177e598f17fd512d8a
  - evidence: review pass · PR #55 · - - · fa4604b55b779859c996e210cda97e397b8dcf58
- [ ] Тест: окончательное удаление из корзины сделки, затронутой операцией, стирает её историю, но строка `history_operation_record` остаётся.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/history.test.ts` exit 0 (describe «окончательное удаление из корзины») · mac - · 8aa2126084f2ff715f9eed177e598f17fd512d8a
  - evidence: review pass · PR #55 · - - · fa4604b55b779859c996e210cda97e397b8dcf58
- [ ] Тест: у роли приложения нет `UPDATE` на `change_log` и `DELETE` на новых таблицах.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/history.test.ts` exit 0 (describe «права роли приложения») · mac - · 8aa2126084f2ff715f9eed177e598f17fd512d8a
  - evidence: review pass · PR #55 · - - · fa4604b55b779859c996e210cda97e397b8dcf58
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 8aa2126084f2ff715f9eed177e598f17fd512d8a
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46786843941 · ci - · fa4604b55b779859c996e210cda97e397b8dcf58

## Результат

- Миграция `packages/db/migrations/0031_history_operation.ts`: таблицы `history_operation`, `history_operation_created`, `history_operation_record` с `project_id` и RLS, столбец `change_log.operation_id` (составной внешний ключ `change_log_operation_fkey`), функция `history_operation_ensure` (`:172`) и триггеры: `change_log_operation` (before insert на `change_log`, `:212`) и `<таблица>_history_operation` (after insert на `deal`, `contact`, `organization`, `note`, `file`, `deal_product`).
- `apps/api/src/history/operation.ts`: `describeOperation`, `currentOperationId`, `bulkOperationId`, `closeOperation`, `UNDO_WINDOW_DAYS = 30`.
- `apps/api/src/bulk/runner.ts`: описание `bulk` в каждой порции (`:197`), закрытие при `done` (`:267`) и в `failBulkJob` (`:104`) — значит, и при `PROCESSING_FAILED` из очереди мёртвых задач.
- `apps/api/src/middleware/project-context.ts`: описание `api_key_request` на изменяющий метод (`:133`), закрытие после обработчика без ошибки (`:153`).
- `packages/db/src/project-isolation.test.ts` правлен вне трейла по разрешению оркестратора: в списки миграций, таблиц и таблиц под RLS дописаны `0031_history_operation` и три новые таблицы.

Решено без владельца — подтвердить:

1. Автор операции — `actor_id` (пользователь) или `api_key_id` (ключ), ровно один (`history_operation_one_actor`, `:77`). У запроса ключа `api_key_id` — и ссылка, и автор; отдельного `actor_api_key_id` нет.
2. Одна операция на массовую операцию: `unique (project_id, bulk_job_id)` (`:70`). id берётся у уже созданной строки или выбирается новым (`bulkOperationId`). Начало операции — время первой порции, которая что-то записала.
3. `change_log.operation_id` ставит только триггер: значение из описания операции или `null`. Значение, переданное в `INSERT`, не принимается.
4. Вставка в три новые таблицы — только из функций миграции с `SECURITY DEFINER`. У роли приложения на них только `SELECT` (`:158`) и `UPDATE (finished_at, undo_until, undone_by)` на `history_operation` (`:159`). `INSERT`, `DELETE`, `TRUNCATE` нет. Описание операции (автор, вид) по-прежнему кладёт код приложения. База сверяет только проект: проект записи должен совпадать с `app.project_id` (`:185`). Автор с самой записью не сверяется: у созданной сделки нет столбца автора-ключа.
5. `undo_until` — ровно `finished_at + 720 часов` (проверка `history_operation_undo_until`, `:94`). Часы, а не сутки: сложение суток зависит от часового пояса сеанса.
6. `undone_by` ссылается только на операцию вида `undo`: внешний ключ на `(project_id, id, kind)` через вычисляемый столбец `undone_by_kind` (`:62`).
7. Операция запроса ключа закрывается при любом ответе без ошибки обработчика, а не только при `< 400`. Если ответ `4xx` что-то записал, его транзакция всё равно фиксируется. Если операции нет, закрытие ничего не делает.
8. Задача отката (тикет 03) пойдёт тем же исполнителем. Сейчас исполнитель кладёт вид `bulk` для любой задачи; описание вида `undo` для задачи `history.undo` — работа тикета 03 (`OperationDescription` его уже допускает).
9. Одна операция на каждый изменяющий запрос ключа. Операции, сделанные до выкладки, связи не имеют и не откатываются (как в тикете).
