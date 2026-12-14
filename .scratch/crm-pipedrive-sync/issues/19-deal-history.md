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
- [ ] Тест: повтор по той же сделке — те же строки, без дублей; свои строки `change_log` CRM (не из Pipedrive) не тронуты.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
- [ ] Тест: фильтр «Етап — був „…“» находит перенесённую сделку, которая сейчас на другом этапе.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
- [ ] Тест: предел доли бюджета — задача останавливается и продолжает со следующей сделки при следующем запуске.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
- [ ] Тест: обе функции не трогают сделки другого проекта (вызов в контексте проекта B с id сделки проекта A — ошибка, без изменений); без флага `app.sync_source` — ошибка; строки `change_log` с `source is null` той же сделки не удалены.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
- [ ] Тест: откат изменений за период по сделке с перенесённой историей не трогает строки `source = 'pipedrive'` и называет их в отчёте.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
- [ ] Тест: роль приложения не может напрямую `DELETE` строку `change_log` и `INSERT` в `deal_stage_entry` (ошибка прав) — права роли не расширились.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` exit 0 · mac - · e936e5d83fafd319ecbe890090447eec26a99c04
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — функция `security definer`, изоляция проектов.

## Результат

Сделано (ветка `crm-pipedrive-sync/19`):

- Миграция `packages/db/migrations/0061_pipedrive_deal_history.ts`: столбец `change_log.source` (`null` или `'pipedrive'`), функции `pipedrive_replace_deal_history` и `pipedrive_replace_stage_entries` (`security definer`, `search_path = pg_catalog, pg_temp`, полные имена таблиц; проект — только из `app.project_id`; только при `app.sync_source = 'pipedrive'`; сделка проекта со ссылкой Pipedrive, строка сделки блокируется `for no key update`; не больше 10 000 строк; автор — участник проекта; `EXECUTE` только у `alpi_app`). Функция истории отказывает и внутри описанной операции истории (`app.history_operation`), чтобы перенесённые строки не стали частью операции.
- Роль приложения: табличный `INSERT` на `change_log` заменён правом `INSERT` по столбцам — всем, кроме `source`. Пометить строку «из Pipedrive» можно только функцией; `DELETE` на `change_log` и запись в `deal_stage_entry` роли по-прежнему не даны (тест базы).
- `apps/api/src/pipedrive-sync/history.ts`: changelog сделки (`GET /v1/deals/{id}/changelog`, курсор, не больше 100 страниц) → строки `change_log` (системные поля — коды CRM, пользовательские — `custom.<code>` по ссылке поля, варианты — id вариантов CRM через `customValueMapper` из `fields.ts`) и этапы `deal_stage_entry`. Пропуски считаются в итоге по причинам: `no_field` (поле без пары), `unmapped_value`, `same_value`, `truncated` (больше 10 000 строк — остаются новейшие 10 000). Автор — участник проекта по почте пользователя Pipedrive (`ensureOwner`), неизвестный — `null`.
- Ночная задача pg-boss `pipedrive-history` (`apps/api/src/jobs/jobs.ts`): `30 3 * * *` по Киеву, после сверки; одна за раз (`exclusive`), без повторов, срок 12 ч. Сначала очередь повтора, затем сделки по id Pipedrive от новых к старым порциями по 200; место остановки и расход суток — `pipedrive_cursor` строка `deal_history` (`backfill_state`). Опрос ставит на повтор сделки с `update_time` новее курсора сделок, сверка — переписанные сделки; только уже пройденные.
- Откат истории (`apps/api/src/history/undo/engine.ts`): строки `source = 'pipedrive'` не откатываются и не считаются правками после; запись со строками Pipedrive за время откатываемых операций получает строку отчёта «не откатывается» (`NOT_UNDOABLE`, `detail = 'PIPEDRIVE_HISTORY'`; ограничение `history_undo_item_detail` расширено в 0061).
- Лента карточки (`apps/api/src/timeline/timeline.ts`) читает `change_log` без условия на `source` и сортирует по `occurred_at`: перенесённая история показывается тем же видом, что и своя, на своём месте по времени. Правок экрана нет, недостающих полей нет.

Решено без владельца, подтвердить:

- Доля бюджета считается от суточного бюджета токенов `DAILY_TOKENS = 2 700 000` (оценка `docs/research/pipedrive-sync.md`, раздел 3.1); расход суток (UTC) копится в состоянии задачи. Настоящий бюджет аккаунта из API не читается: при другом тарифе константу нужно поправить.
- Задача истории не берёт общую блокировку синхронизации: опрос и сверка не пропускаются из-за неё. Каждая сделка пишется своей транзакцией, функция базы блокирует строку сделки.
- Скорость задачи истории — 5 запросов в секунду (`HISTORY_REQUESTS_PER_SECOND`), чтобы оставить запас опросу.
- История пишется только в копию, где этот id Pipedrive — основной (`pipedriveIds`), и только в проектах зеркала после первичной загрузки.
- Отчёт отката называет перенесённую историю одной строкой на запись (поле `null`), если у записи есть строки Pipedrive за время откатываемых операций; более старая перенесённая история в отчёт не попадает — откат её и так не касается.

Не сделано / вне тикета:

- Экран отчёта отката (`apps/web/src/routes/settings/history/undo-dialog.tsx`) показывает `detail` только у `REFUSED`: строка Pipedrive видна как «Не скасовується» без пояснения. Перевод для `PIPEDRIVE_HISTORY` в `apps/web/src/locales/{uk,ru}/history.json` не добавлен — правка веба вне маршрута тикета.
- `pnpm verify` локально не запускался (правило владельца) — подтверждается CI PR.
