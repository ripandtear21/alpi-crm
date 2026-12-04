# Опрос изменений и ночная полная сверка: удаления, объединения, очередь перечитывания

Type: task
Status: open
Risk: high
Blocked by: 15
Source: решения владельца 2026-12-04 (синхронизация Pipedrive → CRM до дня перехода; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Поток изменений», «Идемпотентность», «Конфликты»; решение владельца 2026-12-04 по вопросу В4 — удаление в Pipedrive → корзина CRM); docs/research/pipedrive-sync.md (разделы 3.3, 4 — вариант A, 4.1 — п. 5–7)

## Что сделать

Решение владельца 2026-12-04 по вопросу В4 (`spec.md`): удалённое в Pipedrive — в корзину CRM, не стирать.

1. `apps/api/src/pipedrive-sync/poll.ts` — опрос: по каждой сущности реестра (`entities.ts`, тикет 15) «изменённые с `last_update_time`», запись обычным путём, сдвиг курсора только после записи пачки; `/v1/recents` для типов задач; описания полей — раз в час. Перед опросом — обработка очереди `pipedrive_inbox` (её наполняет приёмник вебхука — тикет 18, перенесён в эпик запуска; до него очередь пуста): каждая строка — перечитать запись по id и записать, отметить `processed_at`. Экспорт `requestRefresh(entity, pipedriveId)` — поставить перечитывание в очередь pg-boss (им пользуется приёмник вебхука в эпике запуска).
2. `apps/api/src/pipedrive-sync/reconcile.ts` — ночная сверка: полный список id и `update_time` каждой сущности против ссылок CRM: нет в CRM — дописать; в CRM есть, в Pipedrive нет (или `is_deleted`) — `trashLinked` (В4); `merged_to_id` / `merged_from_id` — `mergeLinked`; разные `update_time` — перечитать. Итог сверки — числа и суммы сделок по воронкам и этапам в обеих системах — сохраняется для тикета 21 (в `pipedrive_cursor.backfill_state` сущности `reconcile` или отдельной строкой той же таблицы).
3. Задачи pg-boss в `apps/api/src/jobs/jobs.ts`: опрос каждые 10 минут (`PIPEDRIVE_SYNC_POLL_MINUTES`), сверка ночью (`PIPEDRIVE_SYNC_RECONCILE_CRON`, пояс — как у задач НБУ); работают, только если задан `PIPEDRIVE_API_TOKEN` и есть проект в зеркале; один запуск за раз (singleton очереди).
4. `apps/api/src/config.ts` (`readApiEnv`) и `.env.example`: `PIPEDRIVE_API_TOKEN`, `PIPEDRIVE_SYNC_POLL_MINUTES`, `PIPEDRIVE_SYNC_RECONCILE_CRON`, `PIPEDRIVE_SYNC_BACKGROUND_SHARE` (все необязательные; переменные вебхука добавляет тикет 18 в эпике запуска; в `.env.example` — пустые значения).
5. Предел расхода опроса и сверки — клиентом (тикет 01); `PipedriveBlocked` — задача завершается с записью в журнал, следующая — по расписанию.
6. Ссылка на стёртую запись: задача очистки корзины (`apps/api/src/trash/purge.ts`) не удаляет строку `external_link`, а у `entity_id` нет внешнего ключа (`0001_project_isolation.ts:64-75`). Если `findLinked` вернул id записи, которой больше нет, опрос и сверка удаляют эту ссылку и создают запись заново как новую. Тест: запись удалена в Pipedrive, стёрта очисткой корзины, восстановлена в Pipedrive — следующий проход создаёт её заново, без ошибки уникальности ссылки.

## Where in code

- `apps/api/src/pipedrive-sync/poll.ts`, `reconcile.ts` (новое) и тесты
- `apps/api/src/jobs/jobs.ts`
- `apps/api/src/config.ts`, `apps/api/src/config.test.ts`, `.env.example`

## Done when

- [ ] Тест (поддельный Pipedrive): изменённая сделка после опроса — в CRM; курсор сдвинулся; второй опрос без изменений не пишет ничего.
- [ ] Тест: событие со старым `update_time` после нового — CRM хранит новое.
- [ ] Тест: сверка — сделка, удалённая в Pipedrive, в корзине CRM, не стёрта; контакт, объединённый в Pipedrive, — ссылка у победителя, проигравший в корзине; пропущенная опросом запись дописана.
- [ ] Тест: строка `pipedrive_inbox` обработана один раз, `processed_at` проставлен.
- [ ] Тест: без `PIPEDRIVE_API_TOKEN` или без проекта в зеркале задачи не ставятся; токен не попадает в журнал задач.
- [ ] Тест: `PipedriveBlocked` — задача завершается, курсор не сдвинут.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — удаления и объединения (потеря данных), токен в окружении.

## Результат
