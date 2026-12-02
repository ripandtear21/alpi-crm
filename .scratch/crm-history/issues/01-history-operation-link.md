# Связь истории изменений с операцией

Type: task
Status: open
Risk: high
Blocked by: —
Source: .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункты 1, 2, 6, 9, 13); docs/adr/0006-zashchita-ot-poteri-dannykh.md; .scratch/crm-history/spec.md («Модель данных»)

## Что сделать

Начинается после слияния эпика `crm-intake` целиком.

Сейчас строка `change_log` (`packages/db/migrations/0009_contacts.ts:138-152`) знает автора и время, но не операцию: массовые действия пишут автором только инициатора (`apps/api/src/deals/bulk.ts:140-142`, `apps/api/src/deals/transfer.ts:150`), а создание записи в историю не пишется вовсе (сделка ключом — `created_by = null`, `apps/api/src/deals/deals.ts:448-466`). Тикет даёт каждой операции id и связывает с ним историю и созданные записи. Сам откат — тикет 02.

Миграция (следующий номер на момент работы), таблицы с `project_id` и RLS:

- `history_operation` — вид (`bulk`, `api_key_request`, `undo`), `bulk_job_id` или `api_key_id`, автор (пользователь или ключ — ровно один), начало и конец, `undo_until` (конец + 30 дней), `undone_by` — операция-откат. У отката — что он откатывает: id операции или ключ и период `from`–`to`. Роль приложения меняет только конец, `undo_until` и `undone_by`.
- `change_log.operation_id` — ссылка на операцию того же проекта (составной внешний ключ, как `actor_api_key_id` в `0019_api_keys.ts:170-177`); заполняется только при вставке, `UPDATE` у роли приложения по-прежнему нет.
- `history_operation_created` — что операция создала: вид (`deal`, `contact`, `organization`, `note`, `file`, `deal_product`) и id. Только добавление.

Код:

- `ChangeAuthor` (`apps/api/src/change-log/record.ts`) получает `operationId`; `recordChanges` пишет его в каждую строку.
- Исполнитель массовых операций (`apps/api/src/bulk/runner.ts`) создаёт `history_operation` вида `bulk` при старте `bulk_job` и закрывает при окончании (`done` и `failed`); `BulkContext` (`apps/api/src/bulk/registry.ts:22-29`) несёт `operationId`; действия `deals/bulk.ts` и `deals/transfer.ts` передают его в автора.
- Изменяющий запрос ключа (`apps/api/src/middleware/project-context.ts:109-152`) создаёт операцию вида `api_key_request` в начале транзакции запроса и кладёт её в контекст; удачный запрос закрывает её, неудачный откатывает транзакцию вместе с ней. Повтор по `Idempotency-Key` операции не создаёт. Обработчики ключа (сделки, контакты, организации, заметки) берут автора с `operationId` из контекста.
- Создание сделки, контакта, организации, заметки (и файла и строки товаров — функции общие с сессией, хотя ключу они пока закрыты) внутри операции пишет строку в `history_operation_created`.
- Ручные правки по сессии вне массовой операции — `operation_id = null`, как сейчас.

Решено без владельца — подтвердить: отдельные таблицы операции, а не вычисление по автору и времени; одна операция на каждый изменяющий запрос ключа; операции до выкладки не откатываются.

## Where in code

- `packages/db/migrations/**` — новая миграция: таблицы операции и созданного, столбец операции в истории
- `packages/db/src/schema.ts` — типы новых таблиц и столбца
- `apps/api/src/history/**` — новое: запись и закрытие операции, запись созданного
- `apps/api/src/change-log/record.ts` — `operationId` в `ChangeAuthor`
- `apps/api/src/bulk/runner.ts` — операция на каждый `bulk_job`
- `apps/api/src/bulk/registry.ts` — `operationId` в `BulkContext`
- `apps/api/src/deals/bulk.ts` — автор с операцией
- `apps/api/src/deals/transfer.ts` — автор с операцией
- `apps/api/src/members/transfer.ts` — передача при отключении участника
- `apps/api/src/middleware/project-context.ts` — операция на изменяющий запрос ключа
- `apps/api/src/deals/deals.ts` — автор с операцией, запись созданной сделки
- `apps/api/src/deals/lines.ts` — запись созданной строки товаров
- `apps/api/src/contacts/**` — автор с операцией, запись созданного контакта
- `apps/api/src/organizations/**` — автор с операцией, запись созданной организации
- `apps/api/src/notes/**` — запись созданной заметки
- `apps/api/src/files/**` — запись созданного файла

## Done when

- [ ] Миграция применяется на чистую базу и откатывается.
- [ ] Тест изоляции: `history_operation` и `history_operation_created` проекта A не видны в контексте B без фильтра в коде; `change_log.operation_id` не ссылается на операцию другого проекта (ошибка внешнего ключа).
- [ ] Тест: массовый архив пишет одну операцию `bulk` со ссылкой на `bulk_job`; у всех её строк `change_log` — этот `operation_id`; ручная правка той же сделки тем же человеком в ту же минуту — `operation_id = null`.
- [ ] Тест: изменяющий запрос ключа — одна операция `api_key_request`; созданная им сделка и заметка — в `history_operation_created`; запрос, ответивший ошибкой, операции не оставляет; повтор по `Idempotency-Key` — новой операции нет; `GET` операции не создаёт.
- [ ] Тест: у роли приложения нет `UPDATE` на `change_log` и `DELETE` на новых таблицах.
- [ ] `pnpm verify` зелёный.
