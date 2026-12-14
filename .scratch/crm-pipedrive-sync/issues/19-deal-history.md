# История сделок из changelog Pipedrive: изменения полей и этапы с исходным временем и автором

Type: task
Status: claimed 2026-12-14T03:28Z
Branch: crm-pipedrive-sync/19
Risk: high
Blocked by: 16
Source: решение владельца 2026-12-04 (история изменений сделок переносится, контактов — нет; ADR 0008, отменяет «одно событие „импортировано“» `crm-mvp/11`); .scratch/crm-pipedrive-sync/spec.md («Модель данных», «Лимиты API»; решение владельца 2026-12-04 по вопросу В5 — доля бюджета 50 %); docs/research/pipedrive-sync.md (разделы 2.1, 3.2 — около 4,4 млн токенов, 2–4 ночи); возражение 1 критика (`docs/product/critic/crm-pipedrive-sync-2026-12-04.md`, принято оркестратором 2026-12-04): замена строк `change_log` — функцией `security definer`

## Что сделать

Доля бюджета по умолчанию — 50 % (решение владельца 2026-12-04 по вопросу В5, `spec.md`), настройка `PIPEDRIVE_SYNC_BACKGROUND_SHARE`.

1. `apps/api/src/pipedrive-sync/history.ts`: по сделке — `GET /v1/deals/{id}/changelog` (курсор), преобразование в строки `change_log` (`entity_type = 'deal'`, `field` — код поля CRM: системное поле или пользовательское по ссылке `field`; значения — как в CRM, варианты — id вариантов CRM), `occurred_at` и `actor_id` (`ensureMember`) — из Pipedrive. Поля без пары — пропускаются и считаются в итоге.
2. Замена, а не добавление, — через функции базы с правами владельца (`security definer`), потому что у роли приложения нет `DELETE` на `change_log` (`packages/db/migrations/0009_contacts.ts:179`; на этом держатся `0030_webinar_views.ts:21`, `0036_tasks.ts:205`) и нет записи в `deal_stage_entry` (`0043_deal_stage_entry.ts:61`). Права роли на эти таблицы не расширяются. Новая миграция:
   - столбец `change_log.source text null` (`'pipedrive'` у перенесённых строк; у своих строк CRM — `null`); тип — в `packages/db/src/schema.ts`;
   - `pipedrive_replace_deal_history(p_deal_id uuid, p_rows jsonb)` — в одной транзакции удаляет строки `change_log` с `entity_type = 'deal'`, `entity_id = p_deal_id` и `source = 'pipedrive'` и вставляет `p_rows` (поля `occurred_at`, `actor_id`, `field`, `before`, `after`) с `source = 'pipedrive'`;
   - `pipedrive_replace_stage_entries(p_deal_id uuid, p_entries jsonb)` — заменяет строки `deal_stage_entry` сделки строками «этап, время входа» из changelog (смены `stage_id`) плюс текущий этап;
   - требования к обеим функциям: `set search_path = pg_catalog, pg_temp` и полные имена таблиц, как у `deal_stage_entry_record` (0043); проект — только из `current_setting('app.project_id', true)`, пустой — ошибка; сделка `p_deal_id` должна существовать в этом проекте, иначе ошибка без изменений; функция `change_log` трогает только строки `source = 'pipedrive'` этой сделки; вызов только при `current_setting('app.sync_source', true) = 'pipedrive'` (флаг `withSyncProject`, тикет 02), иначе ошибка; `actor_id` вставляемых строк — участник этого проекта; размер `p_rows` — не больше 10 000 строк за вызов; `revoke execute ... from public`, `grant execute` только роли приложения.
3. `history.ts` пишет историю только этими функциями; условия фильтра «етап — був» и «увійшов на етап» (`crm-filters/15`) начинают работать по старым сделкам.
4. Фоновая задача pg-boss (`apps/api/src/jobs/jobs.ts`) ночью: сделки по очереди от новых к старым, место остановки — `pipedrive_cursor.backfill_state`; стоп, когда израсходована доля суток; сделки, изменённые после их прохода (по `updated_at`), — в очередь на повтор.
5. Откат истории (`crm-history`, `apps/api/src/history/**`) не предлагает и не выполняет откат строк `change_log` с `source = 'pipedrive'`: это перенесённое прошлое, а не изменение в CRM (ADR 0008, «Consequences»). Движок отката пропускает такие строки и называет их в отчёте.
6. Карточка сделки показывает перенесённую историю тем же видом, что и свою (`apps/api/src/history/**`, лента), — без правок экрана; если лента требует полей, которых нет, — отметить в «Результат», не править.

## Where in code

- `packages/db/migrations/**` — новая миграция (столбец `change_log.source`, две функции); `packages/db/src/schema.ts`; тесты базы со списком миграций
- `apps/api/src/pipedrive-sync/history.ts` (новое) и тест
- `apps/api/src/jobs/jobs.ts`
- `apps/api/src/history/**` — только пропуск строк `source = 'pipedrive'` в откате и его тест

## Done when

- [ ] Тест (поддельный changelog): смены этапа, суммы и пользовательского поля — строки `change_log` с временем и автором из Pipedrive; `deal_stage_entry` — этапы со временем входа из Pipedrive.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/timeline apps/api/src/deals apps/api/src/cli apps/api/src/filters/stage-history.test.ts apps/api/src/config.test.ts` exit 0 · mac - · e6b42074b0aea3aef2f1fe9e5c4517fc5bcd445c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/timeline apps/api/src/deals apps/api/src/filters/stage-history.test.ts` exit 0 (после перебазирования) · mac - · 97d12a73
- [ ] Тест: повтор по той же сделке — те же строки, без дублей; свои строки `change_log` CRM (не из Pipedrive) не тронуты.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/timeline apps/api/src/deals apps/api/src/cli apps/api/src/filters/stage-history.test.ts apps/api/src/config.test.ts` exit 0 · mac - · e6b42074b0aea3aef2f1fe9e5c4517fc5bcd445c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/timeline apps/api/src/deals apps/api/src/filters/stage-history.test.ts` exit 0 (после перебазирования) · mac - · 97d12a73
- [ ] Тест: фильтр «Етап — був „…“» находит перенесённую сделку, которая сейчас на другом этапе.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/timeline apps/api/src/deals apps/api/src/cli apps/api/src/filters/stage-history.test.ts apps/api/src/config.test.ts` exit 0 · mac - · e6b42074b0aea3aef2f1fe9e5c4517fc5bcd445c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/timeline apps/api/src/deals apps/api/src/filters/stage-history.test.ts` exit 0 (после перебазирования) · mac - · 97d12a73
- [ ] Тест: предел доли бюджета — задача останавливается и продолжает со следующей сделки при следующем запуске.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/timeline apps/api/src/deals apps/api/src/cli apps/api/src/filters/stage-history.test.ts apps/api/src/config.test.ts` exit 0 · mac - · e6b42074b0aea3aef2f1fe9e5c4517fc5bcd445c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/timeline apps/api/src/deals apps/api/src/filters/stage-history.test.ts` exit 0 (после перебазирования) · mac - · 97d12a73
- [ ] Тест: обе функции не трогают сделки другого проекта (вызов в контексте проекта B с id сделки проекта A — ошибка, без изменений); без флага `app.sync_source` — ошибка; строки `change_log` с `source is null` той же сделки не удалены.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/timeline apps/api/src/deals apps/api/src/cli apps/api/src/filters/stage-history.test.ts apps/api/src/config.test.ts` exit 0 · mac - · e6b42074b0aea3aef2f1fe9e5c4517fc5bcd445c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/timeline apps/api/src/deals apps/api/src/filters/stage-history.test.ts` exit 0 (после перебазирования) · mac - · 97d12a73
- [ ] Тест: откат изменений за период по сделке с перенесённой историей не трогает строки `source = 'pipedrive'` и называет их в отчёте.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/history.test.ts apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/pipedrive-sync/poll.test.ts apps/api/src/pipedrive-sync/reconcile.test.ts apps/api/src/pipedrive-sync/fields.test.ts apps/api/src/pipedrive-sync/entities.test.ts` exit 0 · mac - · e6b42074b0aea3aef2f1fe9e5c4517fc5bcd445c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/timeline apps/api/src/deals apps/api/src/filters/stage-history.test.ts` exit 0 (после перебазирования) · mac - · 97d12a73
- [ ] Тест: роль приложения не может напрямую `DELETE` строку `change_log` и `INSERT` в `deal_stage_entry` (ошибка прав) — права роли не расширились.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/history.test.ts apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/pipedrive-sync/poll.test.ts apps/api/src/pipedrive-sync/reconcile.test.ts apps/api/src/pipedrive-sync/fields.test.ts apps/api/src/pipedrive-sync/entities.test.ts` exit 0 · mac - · e6b42074b0aea3aef2f1fe9e5c4517fc5bcd445c
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history apps/api/src/pipedrive-filters packages/db/src/project-isolation.test.ts apps/api/src/timeline apps/api/src/deals apps/api/src/filters/stage-history.test.ts` exit 0 (после перебазирования) · mac - · 97d12a73
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — функция `security definer`, изоляция проектов.

## Результат

Сделано (ветка `crm-pipedrive-sync/19`):

- Миграция `packages/db/migrations/0061_pipedrive_deal_history.ts`: столбец `change_log.source` (`null` или `'pipedrive'`), функции `pipedrive_replace_deal_history` и `pipedrive_replace_stage_entries` (`security definer`, `search_path = pg_catalog, pg_temp`, полные имена таблиц; проект — только из `app.project_id` и только в зеркале (`project.pipedrive_mirror`; вышедший из зеркала — ошибка, входы в этапы, записанные CRM после перехода, не стираются); только при `app.sync_source = 'pipedrive'`; сделка проекта со ссылкой Pipedrive, строка сделки блокируется `for no key update`; не больше 10 000 строк; автор — участник проекта; `EXECUTE` только у `alpi_app`). Функция истории отказывает и внутри описанной операции истории (`app.history_operation`), чтобы перенесённые строки не стали частью операции.
- Роль приложения: табличный `INSERT` на `change_log` заменён правом `INSERT` по столбцам — всем, кроме `source`. Пометить строку «из Pipedrive» можно только функцией; `DELETE` на `change_log` и запись в `deal_stage_entry` роли по-прежнему не даны (тест базы).
- `apps/api/src/pipedrive-sync/history.ts`: changelog сделки (`GET /v1/deals/{id}/changelog`, курсор, не больше 100 страниц) → строки `change_log` (системные поля — коды CRM, пользовательские — `custom.<code>` по ссылке поля, варианты — id вариантов CRM через `customValueMapper` из `fields.ts`) и этапы `deal_stage_entry`. Входы в этапы строятся по каждой стороне смены этапа отдельно: этап, удалённый в Pipedrive или из воронки другого проекта, не выбрасывает вход в сопоставленный этап. Сумма и название — по правилам `toDeal` (`MAX_AMOUNT`, `MAX_TITLE_LENGTH`, пустое название — `Pipedrive <id>`); символ U+0000 из значений убирается. Пропуски считаются в итоге по причинам: `no_field` (поле без пары), `unmapped_value`, `same_value`, `truncated` (больше 10 000 строк — остаются новейшие 10 000). Автор — участник проекта по почте пользователя Pipedrive без учёта регистра (`ensureOwner`), неизвестный — `null`.
- Ночная задача pg-boss `pipedrive-history` (`PIPEDRIVE_QUEUES.history`, `apps/api/src/jobs/jobs.ts`): `30 3 * * *` по Киеву, после сверки; одна за раз (`exclusive`), без повторов, срок 12 ч. Сначала очередь повтора, затем сделки по id Pipedrive от новых к старым порциями по 200; перед каждой сделкой — заново список проектов зеркала и копии сделки (без копии changelog не запрашивается). Состояние — `pipedrive_cursor` строка `deal_history` (`backfill_state`, модуль `history-state.ts`): место остановки, очередь повтора (не больше 1000), отказы по сделкам, расход суток, ход прохода `done` / `total` (для страницы состояния, тикет 21) и итог последнего запуска `lastRun`; итог пишется и в журнал.
- Отказ по одной сделке (ответ Pipedrive, ошибка базы `DB_<SQLSTATE>`, другое `ERROR`) — в итоге и на повтор следующим запуском, не больше 3 запусков; запуск идёт дальше. Обрывают запуск только остановка расхода, 401, 429 без конца, сеть до Pipedrive и потеря соединения с базой.
- Опрос ставит на повтор сделки с `update_time` не старше курсора сделок (до сохранения курсора), сверка — переписанные сделки; только уже пройденные.
- Клиенты Pipedrive задач синхронизации одного процесса (`pipedriveClients`, `jobs.ts`) идут через общий порядок запросов `createRateGate` (`pipedrive-filters/client.ts`): опрос, сверка, перечитывание и история вместе — не больше 10 запросов в секунду, признак `429` общий (`403` после `429` любого из них — блокировка для всех).
- Откат истории (`apps/api/src/history/undo/engine.ts`): строки `source = 'pipedrive'` не откатываются и не считаются правками после; запись со строками Pipedrive за время откатываемых операций получает строку отчёта «не откатывается» (`NOT_UNDOABLE`, `detail = 'PIPEDRIVE_HISTORY'`; ограничение `history_undo_item_detail` расширено в 0061).
- Лента карточки (`apps/api/src/timeline/timeline.ts`) читает `change_log` без условия на `source` и сортирует по `occurred_at`: перенесённая история показывается тем же видом, что и своя, на своём месте по времени. Правок экрана нет, недостающих полей нет.

Решено без владельца, подтвердить:

- Доля бюджета считается от суточного бюджета токенов `DAILY_TOKENS = 2 700 000` (оценка `docs/research/pipedrive-sync.md`, раздел 3.1); расход суток (UTC) копится в состоянии задачи. Настоящий бюджет аккаунта из API не читается: при другом тарифе константу нужно поправить.
- Приоритет опроса и сверки (spec.md, «Лимиты API») — общим ограничителем частоты и общим признаком `429` на токен (вариант «б» ревью), а не блокировкой синхронизации (вариант «а»). Причина: опрос и сверка при занятой блокировке пропускают запуск (`busy`), сверка — до следующей ночи; история, державшая блокировку почти всё время, вытесняла бы их. Цена: общий порядок действует в одном процессе (`startJobs`); второй процесс с теми же задачами Pipedrive делил бы лимит без него. Задача истории не берёт блокировку; каждая сделка пишется своей транзакцией, функция базы блокирует строку сделки.
- Скорость задачи истории — 5 запросов в секунду (`HISTORY_REQUESTS_PER_SECOND`) внутри общих 10: при одновременном опросе ему остаётся не меньше половины.
- Право `INSERT` на `change_log` у роли приложения — по столбцам (все, кроме `source`, на момент миграции 0061): каждой будущей миграции, добавляющей столбец в `change_log`, нужен свой `GRANT INSERT (<столбец>)`, иначе запись истории CRM в него упадёт с ошибкой прав.
- Предел changelog — 100 страниц и 10 000 строк на сделку: у самых «тяжёлых» сделок старая часть истории не переносится (считается в итоге как `truncated`).
- Проход берёт сделки порциями по 200 (`PASS_BATCH`).
- Отказ по сделке повторяется не больше 3 запусков (`HISTORY_MAX_ATTEMPTS`), очередь повтора — не больше 1000 сделок (`HISTORY_RETRY_LIMIT`): лишние не ставятся, их перечитает следующее изменение в Pipedrive.
- История пишется только в копию, где этот id Pipedrive — основной (`pipedriveIds`), и только в проектах зеркала после первичной загрузки.
- Отчёт отката называет перенесённую историю одной строкой на запись (поле `null`), если у записи есть строки Pipedrive за время откатываемых операций; более старая перенесённая история в отчёт не попадает — откат её и так не касается.

Не сделано / вне тикета:

- Экран отчёта отката (`apps/web/src/routes/settings/history/undo-dialog.tsx`) показывает `detail` только у `REFUSED`: строка Pipedrive видна как «Не скасовується» без пояснения. Перевод для `PIPEDRIVE_HISTORY` в `apps/web/src/locales/{uk,ru}/history.json` не добавлен — правка веба вне маршрута тикета.
- `pnpm verify` локально не запускался (правило владельца) — подтверждается CI PR.
- Отложено ревью круга 1 в новый тикет: общее преобразование полей сделки для `deals.ts` и `history.ts`; денежные поля и поля `*_until` в changelog v1; доля бюджета от `x-daily-requests-left` вместо константы; история проектов, загруженных после конца прохода (`complete`).
