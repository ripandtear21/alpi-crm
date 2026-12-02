# Code story — crm-history 06: События отката для внешней автоматизации

Kind: pr · Epic: crm-history · Ticket: 06 · PR: - · Language: ru

## 1. Что было не так

Откат (тикет 03) пишет обычные события сделок той же транзакцией, что и изменение. Внешняя автоматизация не могла отличить их от правок человека. Она не знала и того, когда откат закончился. Тикет добавляет в `data` событий, записанных откатом, поле `reason`. В конце отката пишется одно событие `operation.undone` с итогом. Каталог событий меняется только добавлением полей (ADR 0004, тонкое тело).
- Требование: [Что сделать](../issues/06-undo-events.md#что-сделать)

## 2. Причина берётся из описания операции в транзакции

Code: `apps/api/src/events/emit.ts:50-61` · key lines: 56, 59, 60
```ts
export async function undoReason(db: Kysely<Database>): Promise<EventReason | null> {
  // Описание операции — локальная настройка транзакции `app.history_operation`
  // (history/operation.ts, describeOperation): у отката `id` — сам откат, `undo_of_id` —
  // откатываемая операция (нет — откат ключа за период). Вне транзакции — пустая строка.
  const { rows } = await sql<{ kind: string | null; id: string | null; of: string | null }>`
    select o ->> 'kind' as kind, o ->> 'id' as id, o ->> 'undo_of_id' as of
    from (select nullif(current_setting('app.history_operation', true), '')::jsonb as o) s
  `.execute(db)
  const operation = rows[0]
  if (operation?.kind !== 'undo' || !operation.id) return null
  return { type: 'undo', operation_id: operation.of ?? null, undo_id: operation.id }
}
```
- Что делает: читает описание операции текущей транзакции. Для операции вида `undo` возвращает `{ type: 'undo', operation_id, undo_id }`, для любой другой — `null`.
- Почему здесь: тикет требует, чтобы `emitEvent` брал причину из операции текущей транзакции (тикет 01). Модули сделок и контактов про откат не знают: события изменений отката пишут те же `emitDealChanges` и `emitEvent`.
- Без него: событие `deal.unarchived` от отката выглядело бы как снятие архива человеком.
- Требование: [Что сделать](../issues/06-undo-events.md#что-сделать)
- Риски и пробелы test-ов: имя настройки `app.history_operation` повторено здесь, а не взято из `history/operation.ts`: этот файл вне trail тикета. При откате ключа за период `operation_id` равен `null`. Это решение принято без владельца, его нужно подтвердить; оно записано в тикете.

## 3. emitEvent кладёт причину в тело и берёт id сущности из entityFact

Code: `apps/api/src/events/emit.ts:76-93` · key lines: 76, 85, 91
```ts
  const reason = await undoReason(author.db)
  const body = {
    type,
    timestamp: occurredAt.toISOString(),
    data: {
      event_id: id,
      project_id: author.projectId,
      ...facts,
      actor,
      ...(reason ? { reason } : {}),
    },
  } as EventBody<T>
  const problem = eventBodyProblem(body)
  if (problem !== null) throw new Error(`событие ${type}: ${problem}`)
  const entity = EVENT_CATALOG[type].entity
  const entityFact: string = eventEntityFact(type)
  const entityId = (facts as Record<string, unknown>)[entityFact]
  if (typeof entityId !== 'string') throw new Error(`событие ${type}: нет ${entityFact}`)
```
- Что делает: добавляет `reason` только когда он есть. Тело по-прежнему проходит схему каталога. id сущности для `webhook_event.entity_id` берётся из факта `entityFact`, по умолчанию это `<entity>_id`.
- Почему здесь: файл назван в тикете. Сущность `operation.undone` — сам откат (`undo_id`): при откате ключа за период `operation_id` равен `null`, а `entity_id` обязателен. Решение принято без владельца, записано в тикете.
- Без него: для `operation.undone` id сущности брался бы из `operation_id`. При откате ключа за период там `null`, и событие не записалось бы.
- Требование: [Что сделать](../issues/06-undo-events.md#что-сделать)
- Риски и пробелы test-ов: на каждое событие приходится ещё один запрос `current_setting`, в том числе в массовых операциях. Число запросов не измерялось.

## 4. Каталог проверяет reason и новые виды фактов

Code: `packages/shared/src/events/index.ts:354-362` · key lines: 357, 358
```ts
function reasonProblem(value: unknown): string | null {
  if (!isObject(value)) return 'data.reason: ожидается { type, operation_id, undo_id }'
  return (
    keysProblem(value, ['type', 'operation_id', 'undo_id'], 'data.reason') ??
    (value.type === 'undo' ? null : 'data.reason.type: ожидается undo') ??
    factProblem('uuid_or_null', value.operation_id, 'data.reason.operation_id') ??
    factProblem('uuid', value.undo_id, 'data.reason.undo_id')
  )
}
```
- Что делает: `reason`, если он есть, должен содержать ровно `type: 'undo'`, `operation_id` (uuid или null) и `undo_id` (uuid). В `eventBodyProblem` поле `reason` разрешено в `data` любого типа события, но не обязательно. Новые виды фактов: `count`, `uuid_or_null`, `time_or_null`, `operation_kind`. В схеме описания API `reason` указан среди свойств `data`, но не среди обязательных.
- Почему здесь: каталог — один источник правды для сервера, `/api/v1/openapi.json` и экрана вебхуков (шапка `packages/shared/src/events/index.ts`).
- Без него: в `reason` могло бы попасть лишнее поле, а проверка тела перестала бы быть строгой.
- Требование: [Что сделать](../issues/06-undo-events.md#что-сделать)
- Риски и пробелы test-ов: правило «`entityFact` — факт этого типа вида `uuid`» проверяет `tsc` через тип `EventEntityFactsChecked` и тест каталога. Мутант `entityFact: 'operation_id'` даёт ошибку TS2344.

## 5. operation.undone — в конце отката, той же транзакцией

Code: `apps/api/src/history/undo/action.ts:187-199` · key lines: 189, 198
```ts
    async finish(trx, job) {
      const undoId = undoIdOf(job.params)
      const counts = await undoCounts(trx, undoId)
      await audit.record(trx, job.projectId, {
        action: 'history.undone',
        actorId: job.initiatorId,
        ip: null,
        entity: { type: 'history_operation', id: undoId },
        details: { bulkJobId: job.bulkJobId, counts },
      })
      // Внешней автоматизации — одно событие в конце отката той же транзакцией (тикет 06).
      await emitOperationUndone(trx, job, undoId, counts)
    },
```
- Что делает: после записи `history.undone` в журнал пишет `operation.undone` с теми же числами, от имени того, кто откатывает. Исполнитель массовых операций зовёт `finish` в транзакции последней порции, перед `closeOperation`.
- Почему здесь: тикет требует одно событие в конце отката, той же транзакцией, что закрывает откат. Остановленный целиком откат (`failBulkJob`) `finish` не зовёт, поэтому события нет.
- Без него: автоматизация не узнала бы, что откат закончился и сколько записей вернулось.
- Требование: [Что сделать](../issues/06-undo-events.md#что-сделать)
- Риски и пробелы test-ов: откат с пустым списком записей исполнитель сразу завершает без `finish`. У такого отката нет ни `history.undone`, ни `operation.undone`. Тестами это не покрыто: операции без затронутых записей на практике не бывает.

## 6. Факты operation.undone: операция или ключ и период

Code: `apps/api/src/history/undo/events.ts:32-56` · key lines: 35, 51
```ts
  if (undo.undo_of_id === null) {
    return {
      undo_id: undoId,
      operation_id: null,
      kind: 'api_key',
      api_key_id: undo.undo_api_key_id,
      period_from: iso(undo.undo_from),
      period_to: iso(undo.undo_to),
      ...numbers,
    }
  }
  const target = await db
    .selectFrom('history_operation')
    .select(['kind', 'api_key_id'])
    .where('id', '=', undo.undo_of_id)
    .executeTakeFirstOrThrow()
  return {
    undo_id: undoId,
    operation_id: undo.undo_of_id,
    kind: target.kind === 'bulk' ? 'bulk' : 'api_key',
    api_key_id: target.api_key_id,
    period_from: null,
    period_to: null,
    ...numbers,
  }
```
- Что делает: для отката ключа за период возвращает id ключа и период, `operation_id` равен `null`. Для отката одной операции возвращает её id и вид: `bulk` или `api_key` для запроса ключа, а у запроса ключа ещё и id ключа. Числа `reverted` и `skipped` считаются по записям из отчёта отката.
- Почему здесь: тикет называет состав события («id откатываемой операции (для ключа — id ключа и период), id отката, вид, число вернувшихся и пропущенных»). Числа по записям, а не по полям, — решение без владельца, записано в тикете.
- Без него: событие не говорило бы, что именно откатили.
- Требование: [Что сделать](../issues/06-undo-events.md#что-сделать)
- Риски и пробелы test-ов: откат ключа за период проверен через движок (`startUndo`), маршрутов тикета 05 ещё нет.

## 7. Что сознательно не меняли

Обработчики полей массовых действий (снять архив и др.) делает тикет 04. Поэтому `undo-events.test.ts` подключает тестовую часть, которая возвращает `archivedAt` с историей и `emitDealChanges`, как сделает тикет 04. Сигнатуры реестра и движка отката не менялись. Текст `DESCRIPTION` в `apps/api/src/openapi/openapi.ts` не обновлён: файл вне trail тикета. `apps/api/src/history/undo/migration.test.ts` не трогали: его правит тикет 02.

## 8. Как проверено

`pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` — exit 0, 99 тестов на настоящем PostgreSQL. `pnpm vitest run apps/web/src/routes/settings/webhooks apps/web/src/i18n` — exit 0. `gate fast` — exit 0. Восемь мутантов красные: без причины, `operation_id` всегда `null`, id сущности из `<entity>_id`, без `emitOperationUndone`, вид всегда `bulk`, без проверки `reason.type`, без проверки «число от 0», без `reason` в схеме API. Ещё один мутант, `entityFact: 'operation_id'`, ломает `tsc`.

Доработка после красного CI. Тест «410 отключает адрес…» в `apps/api/src/events/delivery.test.ts` был неустойчив, и не из-за этого PR. Он создавал два события и ждал две отменённые доставки. Но если ответ 410 на первое событие успевал отключить адрес раньше, чем шла рассылка второго, доставки для второго события не появлялось: `fanout.ts` создаёт доставки только для активных адресов. Теперь ожидающая доставка создаётся до первой попытки: событие пишется раньше адреса, а строка доставки ставится с повтором через час и без задачи. Тест ждёт условия, а не времени. Мутант «отключение не отменяет ожидающие доставки» тест ловит.

## Проверить себя

1. Почему у событий отката изменений ключа за период `reason.operation_id` равен `null`, и как автоматизация связывает их с итогом?
   - Ответ: откат за период откатывает все операции ключа, одной операции нет. Связь идёт через `undo_id`: он тот же, что в `operation.undone`, где есть ключ и период.
   - Строки: `apps/api/src/events/emit.ts:50-61`
2. Почему остановленный целиком откат не пишет `operation.undone`, хотя события того, что он успел вернуть, остаются?
   - Ответ: событие пишет `finish`, а исполнитель зовёт его только когда задача стала `done`. Остановка идёт через `failBulkJob`, без `finish`. Порции, которые уже зафиксированы, оставили свои события с `reason`.
   - Строки: `apps/api/src/history/undo/action.ts:187-199`
3. Почему сущность `operation.undone` — откат, а не откатываемая операция?
   - Ответ: `webhook_event.entity_id` обязателен, а при откате ключа за период откатываемой операции нет. `entityFact: 'undo_id'` берёт id отката.
   - Строки: `apps/api/src/events/emit.ts:76-93`

## 9. Что нашёл review и что осталось

> VERIFIED
> Второй круг: пункт первого круга исправлен — все шесть строк evidence в .scratch/crm-history/issues/06-undo-events.md:36-46 ссылаются на 324cb83 (входит в ветку), 720ed3a не осталось, `ticket evidence crm-history 06` — 6 of 6 verified; код между 324cb83 и 816a40e не менялся; тесты events/history/shared events — 124 passed, gate fast green.
> Consider: [low] apps/api/src/events/emit.ts:76 — лишний запрос current_setting на каждое событие (~100 на порцию массовой операции); можно вычислять reason один раз на порцию.
> Noted: [low] apps/api/src/events/delivery.test.ts:469-476 — заранее вставленная доставка без задачи в очереди: проверка «больше нет попыток» для неё пустая; попытку по отключённому адресу отсекает deliver.ts:149-150, покрыто тестом «отключённый адрес не получает ничего».
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 76336 + 30400 = 106736
> - could not verify: полный pnpm verify локально не запускался (ci-ok на 324cb83 зелёный); шести прогонов с перемешиванием мало, чтобы исключить падение 1 из 14.

Code: `.scratch/crm-history/issues/06-undo-events.md:36-46` · key lines: 36

```md
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
- [ ] Тест: обычное снятие архива руками — событие без поля `reason`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
- [ ] Тест: откат ключа за период — одно `operation.undone` с id ключа и периодом.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
- [ ] Тест: вебхук, подписанный на `operation.undone`, получает его доставкой (`apps/api/src/events/deliver.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
- [ ] `/api/v1/openapi.json` описывает `operation.undone` и поле `reason`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
```

Code: `apps/api/src/events/emit.ts:76-76` · key lines: 76

```ts
  const reason = await undoReason(author.db)
```

Code: `apps/api/src/events/delivery.test.ts:469-476` · key lines: 469

```ts
      expect((await deliveries(gone.endpoint.id)).map((d) => d.state)).toEqual([
        'cancelled',
        'cancelled',
      ])
    })
    // Один ответ 410 — и больше ни одной попытки.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(requestsTo('/gone')).toHaveLength(1)
```
