# Модель синхронизации: флаг зеркала, маршрут воронок, курсоры, вебхуки, проблемы, несопоставленные значения

Type: task
Status: open
Risk: high
Blocked by: —
Source: решения владельца 2026-12-04 (ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Модель данных», «Запись»); docs/research/pipedrive-sync.md (раздел 4.1)

## Что сделать

1. Новая миграция:
   - `project.pipedrive_mirror boolean not null default false`, `project.pipedrive_switched_at timestamptz`;
   - таблицы аккаунта (без `project_id`): `pipedrive_route` (`pipedrive_pipeline_id integer unique`, `project_id` → `project`, `pipeline_code text`), `pipedrive_cursor` (`entity text primary key`, `last_update_time`, `last_poll_at`, `last_full_at`, `backfill_state jsonb`), `pipedrive_inbox` (`meta_id text unique`, `entity`, `action`, `pipedrive_id`, `received_at`, `processed_at`), `pipedrive_issue` (`entity`, `pipedrive_id`, `project_id` null, `code`, `blocking`, `first_seen_at`, `last_seen_at`, `resolved_at`; уникальность открытой проблемы `(entity, pipedrive_id, code)`); роли приложения — `select, insert, update, delete` на них;
   - `pipedrive_unmapped` (`project_id`, `entity_type`, `entity_id`, `data jsonb`, уникальность `(project_id, entity_type, entity_id)`) — с RLS `project_isolation`;
   - функция `deal_touch` (миграция 0040) пропускает строки, когда `current_setting('app.sync_source', true) = 'pipedrive'`.
2. Типы — `packages/db/src/schema.ts`.
3. `apps/api/src/pipedrive-sync/context.ts` — `withSyncProject(db, projectId, fn)`: `withProject` и `set local app.sync_source = 'pipedrive'` в той же транзакции.
4. `apps/api/src/pipedrive-sync/links.ts` — `findLinked(trx, entityType, pipedriveId)`, `link(trx, entityType, entityId, pipedriveId)`, `relink(...)` (объединение: перевести ссылку), `linkedIds(trx, entityType)` (для сверки); `source = 'pipedrive'`; `entity_type` — список из `spec.md`, «Модель данных».
5. В том же `links.ts` — `raiseIssue(db, { entity, pipedriveId, projectId, code, blocking })` и `resolveIssue(...)` для проблем синхронизации: одна точка для всех тикетов записи, чтобы тикеты волны 2 и дальше не делили файлов.

## Where in code

- `packages/db/migrations/**` — новая миграция; `packages/db/src/schema.ts`; `packages/db/src/project-isolation.test.ts`; тесты базы со списком миграций
- `apps/api/src/pipedrive-sync/context.ts`, `apps/api/src/pipedrive-sync/links.ts` (новое) и их тесты

## Done when

- [ ] Тест изоляции: строка `pipedrive_unmapped` проекта A не видна и не меняется в контексте B.
- [ ] Тест: `withSyncProject` — новая заметка к сделке не меняет `deal.updated_at`; та же вставка через `withProject` без флага — меняет (триггер 0040 работает как раньше).
- [ ] Тест: `link` дважды с тем же id Pipedrive — одна строка; `findLinked` в другом проекте — `null`; `relink` переводит ссылку на другую запись.
- [ ] Тест: `raiseIssue` дважды — одна открытая проблема с обновлённым `last_seen_at`; `resolveIssue` закрывает её.
- [ ] Тест: `pipedrive_mirror` по умолчанию `false` у новых и существующих проектов.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — RLS, права роли приложения на таблицы аккаунта, обход триггера только с флагом транзакции.

## Результат
