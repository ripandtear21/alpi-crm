# Модель синхронизации: флаг зеркала, маршрут воронок, курсоры, вебхуки, проблемы, несопоставленные значения, время из Pipedrive

Type: task
Status: done 2026-12-12T23:49Z
PR: #317
Branch: crm-pipedrive-sync/02
Risk: high
Blocked by: —
Source: решения владельца 2026-12-04 (ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Модель данных», «Запись»); docs/research/pipedrive-sync.md (раздел 4.1); отзыв на PR #172 (2026-12-04): права роли приложения на столбцы времени и на `project`, RLS у `pipedrive_issue`

## Что сделать

1. Новая миграция:
   - `project.pipedrive_mirror boolean not null default false`, `project.pipedrive_switched_at timestamptz`. У роли приложения на `project` только `select` (`packages/db/migrations/0001_project_isolation.ts:95`) — так и остаётся (п. 7);
   - таблицы аккаунта (без `project_id`, без RLS): `pipedrive_route` (`pipedrive_pipeline_id integer unique`, `project_id` → `project`, `pipeline_code text`), `pipedrive_cursor` (`entity text primary key`, `last_update_time`, `last_poll_at`, `last_full_at`, `backfill_state jsonb`), `pipedrive_inbox` (`meta_id text unique`, `entity`, `action`, `pipedrive_id`, `received_at`, `processed_at`); роли приложения — `select, insert, update, delete` на них;
   - `pipedrive_issue` (`entity`, `pipedrive_id`, `project_id` null, `code`, `blocking`, `first_seen_at`, `last_seen_at`, `resolved_at`; уникальность открытой проблемы `(entity, pipedrive_id, code, project_id)`) — **с RLS**: политика `project_isolation` видит только строки текущего проекта, строки без проекта роли приложения напрямую не видны. Проблемы без проекта (например `NO_ROUTE`, `UNKNOWN_USER` до выбора проекта) пишутся и читаются только функциями `security definer` `pipedrive_account_issue_raise(...)`, `pipedrive_account_issue_resolve(...)`, `pipedrive_account_issues()` (п. 8);
   - `pipedrive_unmapped` (`project_id`, `entity_type`, `entity_id`, `data jsonb`, уникальность `(project_id, entity_type, entity_id)`) — с RLS `project_isolation`;
   - функция `deal_touch` (миграция 0040) пропускает строки, когда `current_setting('app.sync_source', true) = 'pipedrive'`;
   - функция `pipedrive_apply_source_times` (п. 6).
2. Типы — `packages/db/src/schema.ts`.
3. `apps/api/src/pipedrive-sync/context.ts` — `withSyncProject(db, projectId, fn)`: `withProject` и `set local app.sync_source = 'pipedrive'` в той же транзакции.
4. `apps/api/src/pipedrive-sync/links.ts` — `findLinked(trx, entityType, pipedriveId)`, `link(trx, entityType, entityId, pipedriveId)`, `relink(...)` (объединение: перевести ссылку), `linkedIds(trx, entityType)` (для сверки); `source = 'pipedrive'`; `entity_type` — список из `spec.md`, «Модель данных».
5. В том же `links.ts` — `raiseIssue(db, { entity, pipedriveId, projectId, code, blocking })` и `resolveIssue(...)`: с `projectId` — обычная запись в `withProject`, без — функции аккаунта из п. 1. Одна точка для всех тикетов записи, чтобы тикеты волны 2 и дальше не делили файлов.
6. **Время из Pipedrive.** Роль приложения не может вставить `deal.created_at`, `stage_changed_at`, `updated_at` (`DEAL_INSERTABLE`, `0010_deals.ts:41-57`; `grant insert` — 277), `note.created_at` (`0012_notes_files.ts:90-94`) и такие же столбцы контакта, организации, файла и задачи (и `deal_product.created_at` — время брони и покупки пакета для тикета 27, если роль приложения его не пишет: сверить с правами `0011_products.ts`); триггер `deal_stage_entry` при вставке сделки записывает вход в этап «сейчас» (`0043_deal_stage_entry.ts:74`). Права роли не расширяются: время пишет функция `security definer` `pipedrive_apply_source_times(p_entity text, p_id uuid, p_times jsonb)` — тот же подход, что у функций истории тикета 19. Требования:
   - белый список «сущность → столбцы времени» в самой функции: только столбцы времени, которые роль приложения не может писать сама (сверить со списками `INSERTABLE`/`UPDATABLE` миграций 0009, 0010, 0011, 0012, 0036 и записать список в миграции; `deal_product.created_at` — в списке, если роль приложения не пишет его сама); неизвестная сущность или ключ `p_times` — ошибка без изменений;
   - `set search_path = pg_catalog, pg_temp`, полные имена таблиц (как `deal_stage_entry_record`, 0043);
   - проект — только из `current_setting('app.project_id', true)`, пустой — ошибка; запись `p_id` должна быть в этом проекте **и** иметь внешнюю ссылку `source = 'pipedrive'` в этом проекте — запись, созданную в CRM, функция не трогает;
   - работает только при `current_setting('app.sync_source', true) = 'pipedrive'` (флаг `withSyncProject`), иначе ошибка;
   - для сделки после записи `stage_changed_at` функция ставит `entered_at` строки `deal_stage_entry` (эта сделка, её текущий этап) равным `stage_changed_at` — так вход в этап при вставке берётся из Pipedrive, а не «сейчас». Смену этапа при обновлении сделки синхронизация пишет одним `UPDATE` вместе со `stage_changed_at` (оба столбца роли разрешены, `DEAL_UPDATABLE`, `0010_deals.ts:61-80`), и триггер `deal_stage_entry_update` берёт время из той же строки;
   - `revoke execute ... from public`, `grant execute` только роли приложения.
7. **Кто ставит и снимает `pipedrive_mirror`.** Служебная роль (владелец таблиц, `MIGRATION_DATABASE_URL`), как `createProject` (`packages/db/src/project.ts:9`) и CLI `project-preset` (`apps/api/src/cli/project-preset.ts:4, 86`): функция `setPipedriveMirror(db, projectId, on)` в `packages/db/src/project.ts` (при `on = false` пишет и `pipedrive_switched_at`). Её вызывают команда `load` (тикет 15) и день перехода (`for-launch/22`) подключением служебной роли; роли приложения права на `update project` не дают.
8. Функции аккаунта для `pipedrive_issue` (п. 1): те же требования к `search_path` и `revoke/grant`; `pipedrive_account_issues()` отдаёт только строки с `project_id is null` и без названий записей (только id, коды, время). Маршрут, который их показывает, — только администратору системы (тикет 21).

## Where in code

- `packages/db/migrations/**` — новая миграция; `packages/db/src/schema.ts`; `packages/db/src/project-isolation.test.ts`; тесты базы со списком миграций
- `packages/db/src/project.ts` (`setPipedriveMirror`), `packages/db/src/index.ts` (экспорт) и тест
- `apps/api/src/pipedrive-sync/context.ts`, `apps/api/src/pipedrive-sync/links.ts` (новое) и их тесты

## Done when

- [ ] Тест изоляции: строки `pipedrive_unmapped` и `pipedrive_issue` проекта A не видны и не меняются в контексте B; строка `pipedrive_issue` без проекта не видна роли приложения обычным `select` и видна через `pipedrive_account_issues()`.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: `withSyncProject` — новая заметка к сделке не меняет `deal.updated_at`; та же вставка через `withProject` без флага — меняет (триггер 0040 работает как раньше).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/context.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: `link` дважды с тем же id Pipedrive — одна строка; `findLinked` в другом проекте — `null`; `relink` переводит ссылку на другую запись.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/links.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: `raiseIssue` дважды — одна открытая проблема с обновлённым `last_seen_at`; `resolveIssue` закрывает её; то же для проблемы без проекта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/links.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест `pipedrive_apply_source_times`: у перенесённой сделки после вставки `created_at`, `updated_at`, `stage_changed_at` — из Pipedrive, строка `deal_stage_entry` текущего этапа — со временем из Pipedrive; у заметки — `created_at` из Pipedrive. Ошибка без изменений: без флага `app.sync_source`; сделка без ссылки `pipedrive`; сделка другого проекта; столбец вне белого списка.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/context.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: роль приложения не может напрямую вставить `deal.created_at` и изменить `project.pipedrive_mirror` (ошибка прав); `setPipedriveMirror` служебной ролью ставит и снимает флаг, снятие пишет `pipedrive_switched_at`.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: `pipedrive_mirror` по умолчанию `false` у новых и существующих проектов.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49041790333 · ci - · 6422b174cdeb34fd6f1ce1621104979fa5c3d779

Проверка: max-review и линза безопасности (`security`) — RLS, функции `security definer`, права роли приложения на таблицы аккаунта и `project`, обход триггера только с флагом транзакции.

## Результат

- Дополнение по решению оркестратора (PR #317): миграция 0059 добавляет индекс `external_link_entity_idx (project_id, entity_type, source, entity_id)`. Причина — тикет 03 читает номер Pipedrive по записи CRM на каждом ответе сделки, контакта, организации и на каждой странице списка (`pipedriveIds` в `apps/api/src/contacts/contacts.ts`), а после первичной загрузки (тикет 15) external_link вырастет; уникальный ключ таблицы начинается с `external_id` и этому поиску не помогает.
