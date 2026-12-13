# Задачи (activities)

Type: task
Status: claimed 2026-12-13T22:50Z
Branch: crm-pipedrive-sync/13
Blocked by: 11, 29
Source: решение владельца 2026-12-04 (перенос задач; главное — сделки, контакты, задачи; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Запись»); .scratch/crm-tasks/spec.md (модель задачи)

## Что сделать

`apps/api/src/pipedrive-sync/tasks.ts`:

1. Преобразование задачи (`/api/v2/activities`): тип (по ссылке, тикет 07), тема, дата и время или день, длительность, важность (если есть), выполнена ли и когда, ответственный (`ensureMember`), сделка, контакт, организация (по ссылкам), заметка задачи — в поле, которое модель задачи `crm-tasks` использует для описания, «Результат» — если в Pipedrive есть отдельное поле, иначе пусто; `created_at`, `updated_at` из Pipedrive (столбцы, которые роль не может писать, — функцией `pipedrive_apply_source_times`, тикет 02).
2. Запись — `withSyncProject`; триггер `deal_touch` не сдвигает `updated_at` сделки; событий `task.*` нет.
3. Проект — проект сделки. Задача без сделки — в проект её контакта или организации; если у них копии в двух проектах — в ALPI (подтверждено владельцем 2026-12-04: копию задачи в оба проекта не делаем, чтобы её не выполняли дважды).
4. Связанная запись не пришла — `PENDING_LINK`.
5. Повтор и старое `update_time` — как у сделок.

## Where in code

- `apps/api/src/pipedrive-sync/tasks.ts` (новое) и тест
- общие помощники удаления, объединения, владельца и проблем — из тикета 29, не копировать из contacts.ts/deals.ts
- читает: `packages/db/migrations/0036_tasks.ts` (столбцы задачи), `apps/api/src/tasks/**` — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): задача на время, задача на день, выполненная задача — тип, сроки, отметка и время выполнения, ответственный, связи — как в Pipedrive.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/tasks.test.ts` exit 0 · mac - · 11e7cc81696c1d04da18b159ecf0e6e9b596d2cc
- [ ] Тест: после записи выполненной задачи `deal.updated_at` равен времени из Pipedrive, не «сейчас»; событий нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/tasks.test.ts` exit 0 · mac - · 11e7cc81696c1d04da18b159ecf0e6e9b596d2cc
- [ ] Тест: задача без сделки с контактом — в проекте контакта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/tasks.test.ts` exit 0 · mac - · 11e7cc81696c1d04da18b159ecf0e6e9b596d2cc
- [ ] Тест: повтор — без дублей; старое `update_time` не перезаписывает.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/tasks.test.ts` exit 0 · mac - · 11e7cc81696c1d04da18b159ecf0e6e9b596d2cc
- [ ] `pnpm verify` зелёный.

## Результат

- `apps/api/src/pipedrive-sync/tasks.ts`: `toTask` (преобразование `/api/v2/activities`), `taskTypeIds` (ключ типа `key_string` из `/v1/activityTypes` → id типа: задача Pipedrive называет тип ключом, ссылка типа тикета 07 — по id), `fetchTasks`, `scheduleOf` (сроки в поясе проекта), `upsertTask` (запись), `trashTask` (удаление для тикета 16). Тест — `tasks.test.ts`.
- Проект задачи — `targetProject` (`tasks.ts:397`): проект живой копии сделки; без сделки — копии основной персоны, без персоны — организации; копий несколько — ALPI (`defaultProjectId`, contacts.ts), без связей вовсе — ALPI. Копия в корзине — не связь. Проект не определить — PENDING_LINK аккаунта (блокирующая), задача не пишется.
- Ответственный — `ensureOwner` в проекте задачи; ответственного нет — автор задачи; нет обоих — новая блокирующая проблема `NO_OWNER` (у задачи CRM ответственный обязателен). Автор (`created_by`) — автор Pipedrive, иначе ответственный (в CRM у задачи ровно один автор).
- Тип и сделка обязательны (блокирующая PENDING_LINK); организации или людей в проекте нет — задача пишется без них, PENDING_LINK не блокирующая, та же версия досвязывает (`fillPendingLinks`).
- Перенос сделки в другой проект: `update_time` задачи при этом не меняется, поэтому та же версия пишет задачу в новый проект и кладёт копию старого в корзину; копия в корзине той же версии возвращается, только если в другом проекте есть живая копия (перенос обратно) — удалённую в Pipedrive та же версия не вернёт.
- Общий помощник: `trashRow` (`trash-links.ts:131`) принимает и `'task'` — одна строка типа, задачи не объединяются, остальные помощники объединения не тронуты.
- Решено без владельца, подтвердить:
  - важность: Pipedrive отдаёт id варианта; в CRM ложится только текст `low|medium|high`, остальное — в `pipedrive_unmapped`;
  - «Результат»: в API задачи Pipedrive отдельного поля нет — `result` пуст; `done_by` пуст (Pipedrive не говорит, кто отметил);
  - заметка задачи Pipedrive (HTML) — текстом (`noteToPlainText`): заметка задачи CRM — текст;
  - задача без даты — на день создания (в CRM дата обязательна), без длительности — без времени конца;
  - связь задачи с лидом (`lead_id`, тикет 17) — в `pipedrive_unmapped`.
- Имена полей v2 (`due_time` в UTC, `duration` `HH:MM`, `marked_as_done_time`, `participants`, `type` — ключ типа) взяты из документации и исследования, не из настоящего ответа: проверит пробный прогон или загрузка (тикеты 05, 15).
