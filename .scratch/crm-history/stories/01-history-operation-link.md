# Code story — crm-history 01: Связь истории изменений с операцией

Kind: pr · Epic: crm-history · Ticket: 01 · PR: - · Language: ru

## 1. Что было не так

Строка `change_log` знала автора и время, но не операцию. Массовое действие пишет автором только инициатора. Создание записи в историю не пишется вовсе. Поэтому откат «ровно того, что сделала эта операция» (тикеты 03–05) не мог найти свои строки. Тикет даёт каждой операции (массовая операция, изменяющий запрос ключа API, откат) id и связывает с ним строки истории, созданные и затронутые записи. Модули сделок, контактов, заметок и файлов при этом не меняются.
- Требование: [Что сделать](../issues/01-history-operation-link.md#что-сделать)

## 2. Операция создаётся базой при первой записи — из описания в транзакции

Code: `packages/db/migrations/0031_history_operation.ts:172-199` · key lines: 182, 185, 196
```ts
    create function public.history_operation_ensure(p_project_id uuid)
      returns uuid
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      d jsonb := nullif(current_setting('app.history_operation', true), '')::jsonb;
      op uuid;
    begin
      if d is null then
        return null;
      end if;
      if p_project_id is distinct from nullif(current_setting('app.project_id', true), '')::uuid then
        raise exception 'операция описана в транзакции другого проекта'
          using errcode = 'insufficient_privilege';
      end if;
      op := (d ->> 'id')::uuid;
      insert into public.history_operation (id, project_id, kind, bulk_job_id, api_key_id,
          actor_id, undo_of_id, undo_api_key_id, undo_from, undo_to)
        values (op, p_project_id, d ->> 'kind', (d ->> 'bulk_job_id')::uuid,
          (d ->> 'api_key_id')::uuid, d ->> 'actor_id', (d ->> 'undo_of_id')::uuid,
          (d ->> 'undo_api_key_id')::uuid, (d ->> 'undo_from')::timestamptz,
          (d ->> 'undo_to')::timestamptz)
        on conflict (id) do nothing;
      return op;
    end
    $$
```
- Что делает: читает описание операции из локальной настройки транзакции `app.history_operation`. Описания нет — возвращает `null`. Иначе проверяет, что проект записи — проект транзакции, вставляет строку `history_operation` (`on conflict (id) do nothing`) и отдаёт её id.
- Почему здесь: тикет требует ленивого создания функцией базы при первой записи истории или созданного («Ленивое создание»). `SECURITY DEFINER` — по раннему ревью: вставка в новые таблицы только через функции, не прямым `INSERT` роли приложения.
- Без него: операция создавалась бы заранее, и запрос с ответом `4xx` или повтор по `Idempotency-Key` оставляли бы пустые операции. Удалять их роли приложения было бы нечем: `DELETE` у неё нет.
- Требование: [Что сделать](../issues/01-history-operation-link.md#что-сделать)
- Риски и пробелы test-ов: функция обходит RLS. id операции чужого проекта упирается во внешние ключи `(project_id, operation_id)`: тест «change_log.operation_id не ссылается на операцию другого проекта» ждёт `23503`. Проверка проекта (строка 185) срабатывает только при записи служебной ролью с описанием. Роль приложения сюда не попадает из-за RLS, поэтому тестом проверка не покрыта.

## 3. Триггер истории: operation_id — только из описания, запись — в затронутые

Code: `packages/db/migrations/0031_history_operation.ts:205-221` · key lines: 212, 217
```ts
    create function public.change_log_operation()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      new.operation_id := public.history_operation_ensure(new.project_id);
      if new.operation_id is not null then
        insert into public.history_operation_record (project_id, operation_id, entity_type,
            entity_id)
          values (new.project_id, new.operation_id, new.entity_type, new.entity_id)
          on conflict do nothing;
      end if;
      return new;
    end
    $$
```
- Что делает: перед вставкой строки `change_log` ставит `operation_id` из описания (или `null`) и пишет пару «операция — запись» в `history_operation_record`.
- Почему здесь: тикет называет триггер `before insert` на `change_log`. Значение из `INSERT` перезаписывается — это решение этого PR (пункт 3 «Результата»): роль приложения не может сослаться на операцию мимо описания.
- Без него: массовый архив не давал бы ни одной строки с `operation_id` и ни одной затронутой сделки. Мутант `if false` на вставке в затронутые валит три теста.
- Требование: [Done when](../issues/01-history-operation-link.md#done-when)
- Риски и пробелы test-ов: `history_operation_record` не имеет внешнего ключа на запись, и `purge_from_trash` её не трогает. Тест окончательного удаления сделки проверяет, что строка остаётся.

## 4. Запрос ключа: описание до обработчика, закрытие после

Code: `apps/api/src/middleware/project-context.ts:131-153` · key lines: 131, 133, 153
```ts
      const operationId = SAFE_METHODS.has(c.req.method) ? null : randomUUID()
      if (operationId) {
        await describeOperation(trx, {
          kind: 'api_key_request',
          id: operationId,
          apiKeyId: apiKey.id,
        })
      }
      await trx
        .updateTable('api_key')
        .set({ last_used_at: sql`now()` })
        .where('id', '=', apiKey.id)
        .where('revoked_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb('last_used_at', 'is', null),
            eb('last_used_at', '<', sql<Date>`now() - ${LAST_USED_PRECISION}::interval`),
          ]),
        )
        .execute()
      await next()
      if (c.error) throw c.error
      if (operationId) await closeOperation(trx, { id: operationId })
```
- Что делает: изменяющий метод (не `GET`, `HEAD`, `OPTIONS`) получает новый id и описание `api_key_request` в начале транзакции. После обработчика без ошибки операция закрывается, если она создана: `closeOperation` ставит конец и `undo_until`.
- Почему здесь: тикет называет `apps/api/src/middleware/project-context.ts` и правило «удачный запрос закрывает операцию, если она создана». Закрытие и при `4xx`, если что-то записано, — решение без владельца (пункт 7 «Результата»).
- Без него: строки истории запроса ключа остались бы без операции. Если убрать закрытие, падают два теста, проверяющие `finished_at`.
- Требование: [Что сделать](../issues/01-history-operation-link.md#что-сделать)
- Риски и пробелы test-ов: описание на `GET` ничего не меняет (мутант выжил): `GET` ничего не пишет, операции нет и так. Повтор по `Idempotency-Key` не вызывает обработчик — тест сверяет число операций до и после.

## 5. Массовая операция: один id на все порции

Code: `apps/api/src/bulk/runner.ts:197-202` · key lines: 199
```ts
  await describeOperation(trx, {
    kind: 'bulk',
    id: await bulkOperationId(trx, job.id),
    bulkJobId: job.id,
    actorId: job.initiator_id,
  })
```
- Что делает: каждая порция кладёт описание `bulk` с id уже созданной операции этого `bulk_job` или новым. Конец ставится при `done` в той же транзакции, что последняя порция, и в `failBulkJob` — значит, и при остановке из очереди мёртвых задач.
- Почему здесь: тикет называет `apps/api/src/bulk/runner.ts`: «каждая порция кладёт описание операции `bulk` с одним id на весь `bulk_job`; конец — при `done` и `failed`». Порции идут по очереди под блокировкой строки `bulk_job`. `unique (project_id, bulk_job_id)` не даст второй операции на одну задачу.
- Без него: каждая порция была бы своей операцией, и откат массовой операции (тикет 04) видел бы только её часть.
- Требование: [Done when](../issues/01-history-operation-link.md#done-when)
- Риски и пробелы test-ов: тест гонит 5 сделок порциями по 2 и ждёт одну операцию; отдельный тест — `failed` после первой порции. Задача отката (`history.undo`, тикет 03) пока получает вид `bulk`. Вид `undo` для неё — тикет 03.

## 6. Права и проверки: только чтение и закрытие у роли приложения

Code: `packages/db/migrations/0031_history_operation.ts:154-163` · key lines: 158, 159
```ts
  // Роль приложения только читает три таблицы и закрывает операцию (конец, undo_until, undone_by).
  // Вставляют только функции ниже (SECURITY DEFINER): строку операции, созданного и затронутого
  // нельзя записать мимо строки истории или созданной записи. Удаления нет ни у кого, кроме
  // каскада от проекта.
  await sql`grant select on history_operation to alpi_app`.execute(db)
  await sql`grant update (finished_at, undo_until, undone_by) on history_operation to alpi_app`.execute(
    db,
  )
  await sql`grant select on history_operation_created to alpi_app`.execute(db)
  await sql`grant select on history_operation_record to alpi_app`.execute(db)
```
- Что делает: роль приложения читает три таблицы и меняет только `finished_at`, `undo_until`, `undone_by`. `INSERT`, `DELETE`, `TRUNCATE` нет. Проверки таблицы требуют `undo_until` ровно `finished_at + 720 часов`, а внешний ключ через `undone_by_kind` пропускает в `undone_by` только операцию вида `undo`.
- Почему здесь: правило проекта — у роли приложения нет `UPDATE` на `change_log` и `DELETE` на новых таблицах. Отказ от прямого `INSERT`, проверка `undo_until` и вида в `undone_by` — по раннему ревью.
- Без него: код приложения мог бы записать операцию или затронутую запись, которой не было, или продлить окно отката.
- Требование: [Done when](../issues/01-history-operation-link.md#done-when)
- Риски и пробелы test-ов: тест прав проверяет `has_table_privilege` и столбцы `UPDATE`; второй тест ждёт `42501` на прямую вставку, `23503` на `undone_by` к запросу ключа и `23514` на `undo_until` + 31 сутки. Автор операции с самой записью не сверяется: у созданной сделки нет столбца автора-ключа (пункт 4 «Результата»).

## 7. Что сознательно не меняли

Модули сделок, контактов, заметок и файлов и `recordChanges` не тронуты: связь ставят триггеры. Откат, его права и экран — тикеты 03–09. `packages/db/src/project-isolation.test.ts` правлен вне трейла по разрешению оркестратора: только списки миграций и таблиц.

## 8. Как проверено

`pnpm vitest run apps/api/src/history` — exit 0, 11 тестов на настоящем PostgreSQL. `pnpm vitest run apps/api packages/db` — exit 0. `pnpm verify` — exit 0. `gate fast` — exit 0. Мутанты (закрытие при `done`, в `failBulkJob`, в запросе ключа; вставка в затронутые; `INSERT` роли приложения) — красные. `apps/api/src/cli/seed.test.ts` один раз упал в `pnpm verify` и один раз отдельно, потом пять прогонов подряд зелёные. Связь с этим PR не найдена.

## Проверить себя

1. Почему запрос ключа с ответом `4xx` не оставляет операции, хотя описание кладётся до обработчика?
   - Ответ: строку операции создаёт функция базы только при первой записи истории или созданного. Описание без записей — только настройка транзакции, и она исчезает с транзакцией.
   - Строки: `packages/db/migrations/0031_history_operation.ts:172-199`
2. Почему значение `operation_id` из `INSERT` в `change_log` не принимается?
   - Ответ: триггер всегда ставит его из описания или `null`. Так код приложения не может сослаться на операцию без строки затронутой записи и мимо описания.
   - Строки: `packages/db/migrations/0031_history_operation.ts:205-221`
3. Как все порции массовой операции попадают в одну операцию?
   - Ответ: каждая порция берёт id уже созданной операции этого `bulk_job` (или новый, пока операции нет), порции идут по очереди под блокировкой строки `bulk_job`, а `unique (project_id, bulk_job_id)` не даст второй строки.
   - Строки: `apps/api/src/bulk/runner.ts:197-202`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] packages/db/migrations/0031_history_operation.ts:212 — нет теста на то, что operation_id из INSERT отбрасывается триггером (мутант coalesce(new.operation_id, …) проходит все 11 тестов apps/api/src/history)
> Noted: [low] packages/db/migrations/0031_history_operation.ts:185 — нет теста на отказ history_operation_ensure при несовпадении проекта записи с app.project_id (запасная защита; основную держат FK (project_id, operation_id) и RLS)
> Noted: [note] 0031:190-196 и apps/api/src/history/operation.ts:83 — код приложения может привязать строки к существующей операции своего проекта; автор не сверяется — решение «Результата» тикета, п. 4, вынесено владельцу
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 63018

Code: `packages/db/migrations/0031_history_operation.ts:212-212` · key lines: 212

```ts
      new.operation_id := public.history_operation_ensure(new.project_id);
```

Code: `packages/db/migrations/0031_history_operation.ts:185-185` · key lines: 185

```ts
      if p_project_id is distinct from nullif(current_setting('app.project_id', true), '')::uuid then
```

Code: `apps/api/src/history/operation.ts:83-83` · key lines: 83

```ts
  operation: OperationDescription,
```
