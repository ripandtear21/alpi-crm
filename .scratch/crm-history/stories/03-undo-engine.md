# Code story — crm-history 03: Движок отката: конфликты, корзина, пропуски, права и отчёт

Kind: pr · Epic: crm-history · Ticket: 03 · PR: - · Language: ru

## 1. Что было не так

Тикет 01 связал строки истории с операцией, но откатывать было нечем. Тикетам 04 (откат массовой операции) и 05 (откат изменений ключа API за период) нужен общий движок. Он берёт затронутые записи из `history_operation_record`, решает по истории, какое поле вернуть, а какое не трогать, пропускает записи в корзине, слитые и окончательно удалённые, проверяет права того, кто откатывает, и пишет отчёт. Сам откат — фоновая задача исполнителя массовых операций.
- Требование: [Что сделать](../issues/03-undo-engine.md#что-сделать)

## 2. Конфликт поля — по истории, в порядке вставки строк

Code: `apps/api/src/history/undo/engine.ts:413-429` · key lines: 421, 426, 427, 428
```ts
  // Поле → самая поздняя строка другой операции или ручной правки не раньше последней строки
  // откатываемых операций (одна транзакция — одна операция, поэтому равное время — тоже чужое).
  const later = await sql<LaterRow>`
    select distinct on (c.entity_id, c.field) c.id, c.entity_id, c.field,
      ${at('c.')} as occurred_at, c.actor_id, c.actor_api_key_id, c.actor_intake_source_id
    from change_log c
    join (
      select entity_id, field, max(${at('')}) as last_at
      from change_log
      where entity_type = ${type} and entity_id in (${inIds})
        and ${anyOf('operation_id', operationIds)}
      group by entity_id, field
    ) t on t.entity_id = c.entity_id and t.field = c.field
    where c.entity_type = ${type} and ${at('c.')} >= t.last_at
      and (c.operation_id is null or not ${anyOf('c.operation_id', operationIds)})
    order by c.entity_id, c.field, ${at('c.')} desc
  `.execute(trx)
```
- Что делает: для каждого поля, которое меняли откатываемые операции, находит самую позднюю строку истории другой операции или ручной правки, вставленную не раньше их последней строки. Такое поле не трогается и идёт в отчёт с `CHANGED_AFTER`, автором и временем этой строки (время — тоже вставки строки, как порядок). Порядок — по `change_log.recorded_at` (время вставки, `clock_timestamp()`, миграция 0032), а не по `occurred_at`: `occurred_at` — начало транзакции запроса. Правки одной записи упорядочены блокировкой её строки, а откат читает историю после `FOR UPDATE` записи. Список операций — одним параметром-массивом: у отката ключа за период их может быть больше 65535.
- Почему здесь: тикет требует «по истории, а не сравнением значений» (решено без владельца — подтвердить). Сравнение во времени идёт в базе: в JS отметки времени теряют микросекунды. Время вставки — находка max-review: правка из транзакции, начатой раньше операции и записанной после неё, по `occurred_at` выглядела бы более ранней, и откат её затирал.
- Без него: откат перезаписал бы правку человека, другого ключа или источника регистраций. Мутант «условие `>=` → `> now()`» роняет три теста. Тест двух параллельных транзакций (правка начата до операции, записана после неё, пока откат ждёт блокировку строки сделки) красный на мутантах «по `occurred_at`», «значение по умолчанию `now()`» и «без `FOR UPDATE` сделки». Тест 66 001 операции ключа красный на мутантах со списком параметров.
- Требование: [Done when](../issues/03-undo-engine.md#done-when)
- Риски и пробелы test-ов: правка между двумя строками откатываемых операций (ключ → человек → ключ) конфликтом не считается — так написано в тикете (пункт 1 «Результата»). История до миграции 0032 (`recorded_at` пуст) упорядочена по-старому, по `occurred_at`.

## 3. Проверки запуска: 404, 409, 403 — под блокировкой операции

Code: `apps/api/src/history/undo/engine.ts:162-182` · key lines: 174, 176, 179, 180, 182
```ts
    if (!UUID.test(target.operationId)) return fail(404, 'OPERATION_NOT_FOUND')
    const query = trx
      .selectFrom('history_operation')
      .select([
        'id',
        'kind',
        'actor_id',
        'undone_by',
        'finished_at',
        sql<boolean>`undo_until < now()`.as('expired'),
      ])
      .where('id', '=', target.operationId)
    const op = await (lock ? query.forUpdate() : query).executeTakeFirst()
    if (!op) return fail(404, 'OPERATION_NOT_FOUND')
    if (op.kind === 'undo') return fail(409, 'UNDO_NOT_UNDOABLE')
    const subject: UndoSubject =
      op.kind === 'bulk' ? { kind: 'bulk', initiatorId: op.actor_id ?? '' } : { kind: 'api_key' }
    if (!mayUndo(access, actorId, subject)) return fail(403, 'UNDO_FORBIDDEN')
    if (op.undone_by !== null) return fail(409, 'OPERATION_ALREADY_UNDONE')
    if (op.finished_at === null) return fail(409, 'OPERATION_IN_PROGRESS')
    if (op.expired) return fail(409, 'UNDO_EXPIRED')
```
- Что делает: операция чужого проекта не видна из-за RLS — 404. Откат отката — 409. Право: массовую операцию откатывает её инициатор с «массовыми операциями» или администратор, запрос ключа — только администратор (`mayUndo`). Уже откаченная, незаконченная и просроченная операция — 409. При запуске строка операции заблокирована (`FOR UPDATE`) до конца транзакции.
- Почему здесь: коды и права перечислены в тикете («Запуск», «Права»). Блокировка — решение этого PR: второй одновременный запуск ждёт первый и видит `undone_by`.
- Без него: два одновременных запуска отменили бы операцию дважды. Тест гонки держит транзакцию первого открытой, ждёт блокировки второго в `pg_stat_activity` и ждёт 409. Мутант без `FOR UPDATE` тест роняет.
- Требование: [Что сделать](../issues/03-undo-engine.md#что-сделать)
- Риски и пробелы test-ов: срок считает база (`undo_until < now()`); тест сдвигает операцию на 31 день служебным подключением.

## 4. Операция отката создаётся при запуске

Code: `apps/api/src/history/undo/engine.ts:632-650` · key lines: 639, 644, 648
```ts
  await describeOperation(trx, {
    kind: 'undo',
    id: undoId,
    actorId: request.actorId,
    bulkJobId: job.id,
    target: request.target,
  })
  await sql`select history_undo_begin()`.execute(trx)
  const marked = await trx
    .updateTable('history_operation')
    .set({ undone_by: undoId })
    .where(anyOf('id', operationIds))
    .where('undone_by', 'is', null)
    .returning('id')
    .execute()
  // Строки заблокированы с проверки (resolveTarget): расхождение — ошибка, транзакция откатится.
  if (marked.length !== operationIds.length) {
    throw new Error('откат: откатываемую операцию пометили одновременно')
  }
```
- Что делает: кладёт в транзакцию описание операции `undo`. Функция базы `history_undo_begin()` (миграция 0032) создаёт строку отката. Потом откатываемые операции получают `undone_by`.
- Почему здесь: тикет требует ставить `undone_by` при старте, а внешний ключ `undone_by` требует уже существующую строку отката. Тикет 01 создаёт операцию лениво, при первой строке истории, а роль приложения не вставляет в `history_operation`. Функция создаёт только операцию вида `undo`; тест ждёт `42501` без описания и с описанием `bulk`.
- Без него: `undone_by` ставить было бы не на что до первой записи отката, и второй запуск прошёл бы, пока задача стоит в очереди.
- Требование: [Что сделать](../issues/03-undo-engine.md#что-сделать)
- Риски и пробелы test-ов: функция `SECURITY DEFINER`; проект берётся из `app.project_id` транзакции, как в `history_operation_ensure` тикета 01.

## 5. Запись — в своей точке сохранения; отказ не останавливает остальные

Code: `apps/api/src/history/undo/engine.ts:686-708` · key lines: 689, 695, 697, 704
```ts
  const handler = registry.get(plan.ref.entityType)
  let items = plan.items
  if (plan.action.kind !== 'none' && handler) {
    await sql`savepoint undo_record`.execute(trx)
    try {
      if (plan.action.kind === 'trash') await handler.trash?.(trx, plan.ref.entityId, ctx)
      else await handler.revert?.(trx, plan.ref.entityId, plan.action.values, ctx)
      await sql`release savepoint undo_record`.execute(trx)
    } catch (error) {
      await sql`rollback to savepoint undo_record`.execute(trx)
      await sql`release savepoint undo_record`.execute(trx)
      const code = refusalCode(error)
      if (!(error instanceof UndoRefusal)) {
        console.error(`откат ${ctx.undoId}: ${recordKey(plan.ref)}`, error)
      }
      const whole =
        code === 'PERMISSION_DENIED'
          ? skipWhole(plan.ref, 'NO_PERMISSION')
          : skipWhole(plan.ref, 'REFUSED', { detail: code })
      items = [...items.filter((i) => i.outcome === 'skipped'), whole]
    }
  }
  await writeItems(trx, ctx.projectId, ctx.undoId, items)
```
- Что делает: выполняет план одной записи. Отказ модуля или базы откатывает только эту запись. Запись идёт в отчёт целиком с `REFUSED` и кодом (`OPEN_DEAL_EXISTS`, `CONTACT_HAS_DEALS`, `DB_23502`…) или с `NO_PERMISSION`, если модуль отказал по правам.
- Почему здесь: тикет — «Отказ базы на одной записи … запись пропускается с кодом причины; остальные откатываются» (решено без владельца — подтвердить).
- Без него: отказ базы прервал бы порцию, а без отката к точке сохранения транзакция порции осталась бы прерванной. Мутант без `rollback to savepoint` роняет тест пропусков.
- Требование: [Done when](../issues/03-undo-engine.md#done-when)
- Риски и пробелы test-ов: текст чужой ошибки в отчёт не идёт, только код; сама ошибка пишется в журнал сервера. Ошибка базы при планировании записи (до `executePlan`: взаимная блокировка на `FOR UPDATE`, отказ чтения) ловится своей точкой сохранения `undo_apply` в `action.ts` и тоже идёт в отчёт как `REFUSED` с `DB_<SQLSTATE>`; тест — деление на ноль в `states` организации, `DB_22012`.

## 6. Права на порцию идут в отчёт отката

Code: `apps/api/src/bulk/runner.ts:256-263` · key lines: 259
```ts
  const access = await loadMemberAccess(trx, job.initiator_id)
  // Отклонённые записи действие с `denied` записывает само (откат — в свой отчёт).
  if (!access || !allowed(access, action)) {
    if (action.denied) await action.denied(trx, portion, 'PERMISSION_DENIED', info)
    else {
      portion.forEach((_, i) => {
        fail(i, 'PERMISSION_DENIED')
      })
```
- Что делает: если у откатывающего пропало участие в проекте, записи порции откат пишет в свой отчёт с `NO_PERMISSION`, а не в журнал ошибок массовой операции. Право на сам откат действие проверяет на каждой порции и тоже пишет `NO_PERMISSION`.
- Почему здесь: файл назван в тикете; хук `denied` — по раннему обзору: иначе отчёт и числа `history.undone` расходились бы с тем, что было.
- Без него: записи порции оказались бы только в `bulk_job_error`. Тест отнимает после запуска «массовые операции» или участие и ждёт `NO_PERMISSION` у всех записей при пустом журнале ошибок. Оба мутанта (`denied` и проверка права в `action.ts`) красные.
- Требование: [Что сделать](../issues/03-undo-engine.md#что-сделать)
- Риски и пробелы test-ов: заблокированный владельцем системы откатывающий останавливает задачу целиком (`INITIATOR_BANNED`), как у любой массовой операции.

## 7. Откат — внутреннее действие

Code: `apps/api/src/bulk/routes.ts:211-215` · key lines: 214
```ts
      // Внутреннее действие (откат операций, тикет crm-history/03) запускает только свой модуль:
      // для этого маршрута его нет — как неизвестного.
      const found = typeof body.action === 'string' ? actions.get(body.action) : undefined
      const action = found?.internal ? undefined : found
      if (!action || typeof body.action !== 'string') {
```
- Что делает: общий маршрут запуска массовых операций не знает `history.undo` и отвечает `400 UNKNOWN_ACTION`, строки `bulk_job` нет.
- Почему здесь: по раннему обзору: проверка в `validate` необязательна и не знает вызывающего. Файл вне трейла, правка названа в «Результате» тикета.
- Без него: запуск через общий маршрут всё равно не прошёл бы: `validate` действия (`action.ts:122`) всегда отказывает, и маршрут отвечает `400 INVALID_PARAMS` (а без выбора — `400 INVALID_SELECTION`). Флаг — второй уровень защиты: если `validate` когда-нибудь ослабят, общий маршрут всё равно не создаст задачу отката. Мутант без флага роняет тест маршрута, потому что код ответа меняется с `UNKNOWN_ACTION` на `INVALID_PARAMS`. Задача с чужим откатом, вставленная в обход API, падает на сверке задачи и инициатора с операцией отката (`action.ts`, тест подложной задачи).
- Требование: [Что сделать](../issues/03-undo-engine.md#что-сделать)
- Риски и пробелы test-ов: not recorded

## 8. Реестр обработчиков — из частей

Code: `apps/api/src/history/undo/registry.ts:188-196` · key lines: 190, 193
```ts
  if (owners.size > 0) {
    handler.revert = async (trx, id, values, ctx) => {
      const unknown = values.find((v) => !owners.has(v.field))
      if (unknown) throw new Error(`откат «${type}»: поле ${unknown.field} без обработчика`)
      for (const part of parts) {
        const own = values.filter((v) => owners.get(v.field) === part)
        if (own.length > 0) await part.revert?.(trx, id, own, ctx)
      }
    }
```
- Что делает: обработчик вида записи собирается из частей. Поля объединяются, а каждое значение уходит части, которой это поле принадлежит. Две части с одним полем, двумя `states` или без основы — ошибка сборки.
- Почему здесь: по раннему обзору: тикеты 04 и 05 оба добавляют поля сделки, и единый Map «вид → обработчик» затёр бы одну часть другой. Части перечисляются в `apps/api/src/index.ts`.
- Без него: тикетам 04 и 05 пришлось бы править один и тот же обработчик сделки в `records.ts`, которого нет в их трейлах.
- Требование: [Что сделать](../issues/03-undo-engine.md#что-сделать)
- Риски и пробелы test-ов: юнит-тест сборки — без базы, на заглушках.

## 9. Остановленный откат снимает пометку «откачено»

Code: `apps/api/src/bulk/runner.ts:109-129` · key lines: 109, 117, 120
```ts
  const stopped = await trx
    .updateTable('bulk_job')
    .set({ status: 'failed', failure, finished_at: sql`now()` })
    .where('id', '=', bulkJobId)
    .where('status', 'in', ['queued', 'running'])
    .returning('id')
    .executeTakeFirst()
  await closeOperation(trx, { bulkJobId })
  if (stopped) {
    await trx
      .updateTable('history_operation')
      .set({ undone_by: null })
      .where('undone_by', 'in', (eb) =>
        eb
          .selectFrom('history_operation as undo')
          .select('undo.id')
          .where('undo.bulk_job_id', '=', bulkJobId)
          .where('undo.kind', '=', 'undo'),
      )
      .execute()
  }
```
- Что делает: когда исполнитель останавливает откат целиком (`INITIATOR_BANNED`, исчерпаны повторы pg-boss), у откатываемых операций снимается `undone_by`. Повторный откат доделывает остальное. Поля, которые первый откат уже вернул, повторный видит как более позднюю правку другой операции (`CHANGED_AFTER`, автор — тот, кто откатывал) и не трогает. Задачу, которая уже завершилась, `failBulkJob` не меняет, и пометка остаётся.
- Почему здесь: `spec.md` требует, чтобы остановленное можно было доделать; находка проверки PR (решено без владельца — подтвердить, пункт 9 «Результата»).
- Без него: остановленный откат навсегда оставлял бы операцию «откаченной»: повтор — `409 OPERATION_ALREADY_UNDONE`, а откат отката запрещён. Тест останавливает откат после первой порции и ждёт снятой пометки, повторного отката остального и одной строки истории отката на сделку. Мутанты «не снимать» и «снимать и у завершённой задачи» красные.
- Требование: [Что сделать](../issues/03-undo-engine.md#что-сделать)
- Риски и пробелы test-ов: гонка «остановка ещё не зафиксирована — новый запуск» проверена: новый запуск ждёт блокировку строки операции и видит снятую пометку. Повторный откат идёт новой задачей; `history.undone` у остановленного не пишется.

## 10. Поле значения `custom.<код>` в отчёте

Code: `packages/db/migrations/0032_history_undo.ts:48-52` · key lines: 51
```ts
      -- Поле в именах API или custom.<код> (как change_log_field_check, 0017); null — вся запись.
      field text check (
        (field ~ '^[a-zA-Z][a-zA-Z0-9_]*$' and char_length(field) <= 60)
        or field ~ '^custom\.[a-z][a-z0-9_]{0,62}$'
      ),
```
- Что делает: отчёт пускает те же имена полей, что история (`change_log_field_check` из миграции 0017). Поле значения без обработчика идёт в отчёт как `NOT_UNDOABLE`, остальные поля записи возвращаются.
- Почему здесь: находка max-review: прежний CHECK ронял вставку отчёта (23514), и вся запись уходила в `REFUSED`, хотя предпросмотр обещал вернуть её поля.
- Без него: операция, менявшая `title` и `custom.<код>`, не откатывала и `title`. Тест «title и custom.<код>» сверяет итог с предпросмотром; мутант со старым CHECK красный.
- Требование: [Done when](../issues/03-undo-engine.md#done-when)
- Риски и пробелы test-ов: откат самих значений `custom.<код>` — не в этом тикете.

## 11. Поле, итог которого уже равен цели

Code: `apps/api/src/history/undo/engine.ts:387-403` · key lines: 388, 394, 401
```ts
  const firsts = await sql<{ entity_id: string; field: string; before: unknown; settled: boolean }>`
    select f.entity_id, f.field, f.before, f.before is not distinct from l.after as settled
    from (
      select distinct on (entity_id, field) entity_id, field, before
      from change_log
      where entity_type = ${type} and entity_id in (${inIds})
        and ${anyOf('operation_id', operationIds)}
      order by entity_id, field, ${at('')}, id
    ) f
    join (
      select distinct on (entity_id, field) entity_id, field, after
      from change_log
      where entity_type = ${type} and entity_id in (${inIds})
        and ${anyOf('operation_id', operationIds)}
      order by entity_id, field, ${at('')} desc, id desc
    ) l on l.entity_id = f.entity_id and l.field = f.field
  `.execute(trx)
```
- Что делает: для каждого поля сравнивает `after` последней строки откатываемых операций с `before` первой. Если операции поменяли поле и вернули (title A → B → A, корзина и восстановление), поле в отчёте вернувшееся, а обработчик его не получает и функцию модуля не зовёт. Предпросмотр считает так же.
- Почему здесь: находка повторного max-review: откат звал `restoreDeal` на живой сделке (409 `NOT_IN_TRASH`), и вся запись уходила в `REFUSED`, хотя предпросмотр обещал вернуть поля. Правило в движке, а не в обработчике: части тикетов 04 и 05 получают только поля, которые действительно надо менять.
- Без него: запись с таким полем целиком пропускалась, а у обработчиков без отказа появлялась лишняя строка истории «A → A». Тест «поменяли и вернули» ждёт, что строки истории отката у этого поля нет; мутанты «без проверки» и «последняя строка = первая» красные.
- Требование: [Done when](../issues/03-undo-engine.md#done-when)
- Риски и пробелы test-ов: сравнение — равенство JSON. Поле, у которого одно и то же состояние записано разными значениями (время удаления в корзину), решает обработчик: основа сделки сверяет «в корзине или нет» с текущим состоянием заблокированной строки (`records.ts:95`). Ключ API не кладёт сделку в корзину через API, поэтому тесты пишут такие запросы ключа прямо в транзакции с описанием операции.

## 12. Что сознательно не меняли

Маршруты отката, поля сделок массовых действий и события (`reason`, `operation.undone`) — тикеты 04–06. `apps/api/src/history/operation.ts` не тронут: `UNDO_WINDOW_DAYS` там повторяет константу из `packages/shared/src/history`. У новых кодов журнала пустое краткое описание на экране журнала; текст — для экранов тикетов 07 и 09.

## 13. Как проверено

`pnpm vitest run apps/api/src/history/undo` — exit 0, 30 тестов на настоящем PostgreSQL. `pnpm test` — exit 0, 1456 тестов. `gate fast` (lint, typecheck) — exit 0. 17 мутантов (конфликт, охват, внутреннее действие, `denied`, право администратора, вид в `history_undo_begin`, правка человеком у созданного, право на порцию, сверка задачи и инициатора, слияние, корзина, точка сохранения, срок, повтор, блокировка, первое «было») — все красные. Доработка по проверке PR: ещё 4 мутанта (не снимать `undone_by`, снимать и у завершённой задачи, пробросить ошибку планирования, без отката к точке сохранения `undo_apply`) — все красные. Раунд 2 (max-review): ещё 7 мутантов (старый CHECK поля, конфликт и созданное по `occurred_at`, `recorded_at` по умолчанию `now()`, без `FOR UPDATE` сделки, список операций отдельными параметрами в двух местах) — все красные. Раунд 3 (повторный max-review): ещё 6 мутантов (без правила «итог уже равен цели», последняя строка вместо первой, без сверки корзины в основе сделки, обе правки сразу, 404 как «нет прав», время правки в отчёте по `occurred_at`) — все красные.

## Проверить себя

1. Почему для отката нужна своя функция базы, если операции тикета 01 создаются сами при первой строке истории?
   - Ответ: при запуске откатываемым операциям ставится `undone_by`, а внешний ключ требует, чтобы строка отката уже существовала. До первой строки истории отката её ещё нет, а вставлять в `history_operation` роль приложения не может.
   - Строки: `apps/api/src/history/undo/engine.ts:632-650`
2. Что получит в отчёте запись, на которой модуль сделок отказал (`OPEN_DEAL_EXISTS`), и что станет с остальными записями порции?
   - Ответ: изменения записи откатятся к точке сохранения, в отчёт она пойдёт целиком с `REFUSED` и этим кодом в `detail`; остальные записи откатываются дальше.
   - Строки: `apps/api/src/history/undo/engine.ts:686-708`
3. Почему правка, сделанная после операции в ту же миллисекунду, всё равно считается конфликтом?
   - Ответ: сравнение `occurred_at >= last_at` делается в базе с микросекундами, а равное время у строк разных транзакций считается чужой правкой: одна транзакция пишет только одну операцию.
   - Строки: `apps/api/src/history/undo/engine.ts:382-397`

## 14. Что нашёл review и что осталось

> VERIFIED; debt: apps/api/src/history/undo/engine.ts:223 — anyOf(column: string) принимает любую строку, опечатка в имени столбца видна только при выполнении; перечислить имена в типе
> Noted: [low] debt engine.ts:223 — тип column у anyOf
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 69205
> could not verify: полный pnpm test не запускал (зелёный ci-ok на 49b1b3d); мутанты реализатора M29–M34, M27 по номерам не повторял — вместо них свои M1–M3 на те же правила.

Code: `apps/api/src/history/undo/engine.ts:223-223` · key lines: 223

```ts
function anyOf(column: string, ids: readonly string[]) {
```
