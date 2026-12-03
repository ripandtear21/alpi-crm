# Колокольчик CRM: напоминание о задаче и «вам призначили задачу»

Type: task
Status: done 2026-12-03T04:58Z
PR: #115
Branch: crm-tasks/11
Risk: high
Blocked by: 04, 05
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункт 9); .scratch/crm-tasks/spec.md («Решено без владельца — подтвердить»)

## Что сделать

1. Новая миграция: `notification` — `project_id`, `user_id` (получатель), `kind` (`task_reminder` | `task_assigned`), `task_id`, `count` (для «передали N задач»), `actor_user_id`/`actor_api_key_id`, `task_start_at timestamptz` (начало задачи, о котором напомнили; у `task_assigned` — пусто), `created_at`, `read_at`; уникальность напоминания `(task_id, user_id, kind, task_start_at)` — задача не напоминает дважды о том же начале, а после переноса на другое время напомнит снова. `notification_setting` — `project_id`, `user_id`, `reminder_minutes` (0, 5, 10, 15, 30, 60; по умолчанию 15). RLS на обеих таблицах; кроме RLS проекта — каждый видит только свои строки (условие `user_id = текущий` в каждом запросе API).
2. API `apps/api/src/notifications/`: `GET /v1/notifications` (свои, новые сверху, курсор), `GET /v1/notifications/unread-count`, `POST /v1/notifications/read` (`ids` или все), `GET/PUT /v1/notifications/settings`. Только сессией (ключом API — `403`).
3. «Вам призначили задачу»: при создании или изменении задачи, если ответственный — другой человек, чем автор изменения, запись в той же транзакции (`apps/api/src/tasks/**`); функция записи уведомления экспортируется из `apps/api/src/notifications/` — массовая передача (тикет 09) пишет через неё одно уведомление «вам передали N задач».
4. Фоновая задача pg-boss `task-reminders` раз в минуту (`apps/api/src/jobs/jobs.ts`: `QUEUES` 85, обработчик, расписание 346-352): по каждому проекту внутри `withProject` находит невыполненные задачи со временем, у которых начало через `reminder_minutes` ответственного или меньше и ещё не наступило, и пишет напоминание, если его нет. Очистка уведомлений старше 30 дней — та же задача раз в сутки или отдельное расписание, как `webhook-purge.ts`.
5. Колокольчик: кнопку `apps/web/src/layout/app-header.tsx:49-57` включить; число непрочитанных (перечитывать раз в 30 с, как `apps/web/src/layout/duplicates-counter.tsx`); выпадающий список — текст, задача (клик — `TaskDialog`), время; «Позначити все прочитаним»; выбор «Нагадувати за: 0 / 5 / 10 / 15 / 30 / 60 хв» прямо в выпадающем списке (`GET/PUT /v1/notifications/settings`) — отдельной страницы личных настроек в клиенте нет. Переводы — `apps/web/src/locales/{uk,ru}/layout.json` (ключ `notifications` есть, строка 44).

## Where in code

- `packages/db/migrations/**` — новая миграция; `packages/db/src/schema.ts`
- `packages/db/src/project-isolation.test.ts` — новые таблицы
- `apps/api/src/notifications/**` — новое
- `apps/api/src/tasks/**` — запись «вам призначили»
- `apps/api/src/jobs/jobs.ts`, `apps/api/src/jobs/jobs.test.ts`
- `apps/api/src/app.ts`
- `apps/web/src/layout/app-header.tsx`, `apps/web/src/layout/notifications-bell.tsx` — новое
- `apps/web/src/locales/{uk,ru}/layout.json`
- тесты рядом

## Done when

- [ ] Миграция применяется на чистую базу и откатывается.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 425947eed832d80e77c775bdb4d0bd7f13878a9e
  - evidence: review pass · PR #115 · - - · 8a27b02455362b39784294a369831c10c04cbe2b
- [ ] Тест изоляции: уведомления проекта A не видны в контексте B; пользователь не видит и не отмечает прочитанными чужие уведомления того же проекта (`404` или пусто).
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts apps/api/src/notifications/notifications.test.ts` exit 0 · mac - · 425947eed832d80e77c775bdb4d0bd7f13878a9e
  - evidence: review pass · PR #115 · - - · 8a27b02455362b39784294a369831c10c04cbe2b
- [ ] Тест напоминаний с подменённым временем: задача через 10 минут при настройке 15 — одно напоминание; повторный запуск задачи — не дублирует; после переноса задачи на другое время — новое напоминание; выполненная задача и задача без времени — без напоминания; настройка 5 — напоминание только за 5 минут.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notifications/reminders.test.ts apps/api/src/jobs/jobs.test.ts` exit 0 · mac - · 425947eed832d80e77c775bdb4d0bd7f13878a9e
  - evidence: review pass · PR #115 · - - · 8a27b02455362b39784294a369831c10c04cbe2b
- [ ] Тест «вам призначили»: создание задачи на другого — одно уведомление ему; на себя — нет; передача ключом API — уведомление с автором-ключом.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notifications/task-assigned.test.ts` exit 0 · mac - · 425947eed832d80e77c775bdb4d0bd7f13878a9e
  - evidence: review pass · PR #115 · - - · 8a27b02455362b39784294a369831c10c04cbe2b
- [ ] Тест красный на мутанте: если список уведомлений не фильтрует по получателю, тест «чужие уведомления» падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notifications/notifications.test.ts` on the mutant exit 1, red as expected · mac - · 425947eed832d80e77c775bdb4d0bd7f13878a9e
  - evidence: review pass · PR #115 · - - · 8a27b02455362b39784294a369831c10c04cbe2b
- [ ] Тест экрана: колокольчик показывает число непрочитанных, список и «прочитано»; выбор «Нагадувати за 5 хв» отправляет `PUT /v1/notifications/settings` и показывается после перезагрузки.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/notifications-bell.test.tsx` exit 0 · mac - · 425947eed832d80e77c775bdb4d0bd7f13878a9e
  - evidence: review pass · PR #115 · - - · 8a27b02455362b39784294a369831c10c04cbe2b
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 425947eed832d80e77c775bdb4d0bd7f13878a9e
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47033555700 · ci - · 8a27b02455362b39784294a369831c10c04cbe2b

Проверка: max-review и линза безопасности (`security`) — новые таблицы, чужие уведомления.

## Результат

- Миграция `packages/db/migrations/0038_notifications.ts`: `notification` и `notification_setting` под RLS проекта; получатель — участник проекта (составной внешний ключ), задача и ключ-автор — того же проекта; уникальность напоминания `(task_id, user_id, kind, task_start_at)`. Окончательное удаление задачи и удаление ключа API (тестовые ключи `pnpm seed --reset`) уносят их уведомления (`on delete cascade`, строка 87): обнулить автора нельзя — у «призначили» он обязателен.
- API — `apps/api/src/notifications/routes.ts`, подключено в `apps/api/src/app.ts:192` как `/v1/notifications`; только сессией (ключ API — 403 `API_KEY_NOT_ALLOWED`). Каждый запрос — с `user_id = текущий` (список — `routes.ts:201`); задача уведомления показывается, только если она не в корзине и в охвате чтения задач пользователя, иначе `task: null`.
- «Вам призначили задачу» — `notifyTaskAssignment` (`apps/api/src/notifications/notifications.ts:51`): вызывается из `apps/api/src/tasks/tasks.ts` при создании (строка 347) и смене ответственного (строка 374) той же транзакцией, после всех проверок; себе — нет; несколько задач — одно уведомление «вам передали N задач» (для тикета 09).
- Фоновые задачи (`apps/api/src/jobs/jobs.ts`): `task-reminders` каждую минуту (`notifications/reminders.ts`), `notification-purge` ежедневно в 04:50 по Киеву (`notifications/purge.ts`, старше 30 дней).
- Колокольчик — `apps/web/src/layout/notifications-bell.tsx` (клиент, контекст клиента, выпадающий список, окно задачи `TaskDialog`), стили — `notifications-bell.css`, подключён в `app-header.tsx`.
- Мутант пункта 5 (проверено один раз): из списка (`routes.ts:201`) убрано условие `n.user_id = …` — тест «чужие уведомления: другой участник того же проекта их не видит и не отмечает прочитанными» упал: `expected [ …(4) ] to deeply equal [ Array(1) ]` (администратор увидел 4 уведомления вместо своего одного). Код возвращён.
- Решено без владельца, подтвердить: окно напоминания — [начало − минуты; начало + 1 минута) (`apps/api/src/notifications/reminders.ts:56`). Буква пункта 4 «Что сделать» — «и ещё не наступило»; без минуты запаса настройка 0 не напомнила бы никогда при запуске раз в минуту, цена — опоздавший до минуты запуск напоминает и после начала (принято на раннем обзоре).
- Решено без владельца, подтвердить (приняты на раннем обзоре): «только свои строки» держит условие `user_id` в API, а не политика RLS (фоновая задача пишет напоминания всем участникам проекта); клиент колокольчика — из контекста с настоящим клиентом по умолчанию, как клиент задач: `router.tsx` и `main.tsx` вне файлов тикета.
