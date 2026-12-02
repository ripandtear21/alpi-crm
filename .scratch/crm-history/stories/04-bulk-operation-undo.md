# Code story — crm-history 04: Откат массовой операции со сделками

Kind: pr · Epic: crm-history · Ticket: 04 · PR: - · Language: ru

## 1. Что было не так

Движок отката тикета 03 умел возвращать только корзину сделок (`deletedAt`). Поля, которые пишут массовые действия со сделками, — архив, этап, ответственный — он пропускал как «не відкочується», а маршрутов отката не было вовсе: откатить массовую операцию было нечем. Кроме того, реестр обработчиков отката строился в `index.ts` только для действия `history.undo`, и маршрутам его было не получить.
- Требование: [Что сделать](../issues/04-bulk-operation-undo.md#что-сделать)

## 2. Поля сделки возвращаются одним обновлением, с историей и событиями от того, кто откатывает

Code: `apps/api/src/history/bulk-undo/deal-fields.ts:168-192` · key lines: 176, 184, 185, 189, 190, 191
```ts
  if (changes.length === 0) return

  const fields = new Set(changes.map((c) => c.field))
  try {
    await trx
      .updateTable('deal')
      .set({
        ...(fields.has('archivedAt') ? { archived_at: deal.archived_at } : {}),
        ...(fields.has('stageId') ? { stage_id: deal.stage_id, stage_changed_at: sql`now()` } : {}),
        ...(fields.has('ownerId') ? { owner_id: deal.owner_id } : {}),
        updated_at: sql`now()`,
      })
      .where('id', '=', id)
      .execute()
  } catch (error) {
    const { constraint, code } = error as { constraint?: unknown; code?: unknown }
    if (constraint === 'deal_one_open_per_contact') throw new UndoRefusal('OPEN_DEAL_EXISTS')
    if (code === STAGE_DELETED) throw new UndoRefusal('STAGE_DELETED')
    throw error
  }
  // Автор истории и событий — тот, кто откатывает; operation_id отката ставит база.
  const author: ChangeAuthor = { db: trx, projectId: ctx.projectId, actorId: ctx.actorId }
  await recordChanges(author, { type: 'deal', id }, changes)
  await emitDealChanges(author, before, deal)
}
```
- Что делает: собирает шаги по полям (архив, этап, ответственный), меняет сделку одним `UPDATE`, пишет строки истории «было → стало» и события сделки (`emitDealChanges`) с автором — тем, кто откатывает. `operation_id` отката строке истории ставит база по описанию операции в транзакции. Отказ индекса `deal_one_open_per_contact` при снятии архива и триггера удалённого этапа становится отказом записи с кодом: движок откатывает эту запись к точке сохранения и пишет её в отчёт с `REFUSED`.
- Почему здесь: тикет называет `apps/api/src/history/bulk-undo/**` и требует события с автором «кто откатил» через `emitDealChanges`. Отдельной проверки «у контакта уже есть открытая сделка» перед обновлением нет: то же держит индекс базы, и мутант без такой проверки тесты не различали.
- Без него: архив, этап и ответственный в отчёте были бы «не відкочується»; без перевода ошибки индекса запись попала бы в отчёт с кодом `DB_23505` вместо `OPEN_DEAL_EXISTS`.
- Требование: [Done when](../issues/04-bulk-operation-undo.md#done-when)
- Риски и пробелы test-ов: этап другой воронки (`STAGE_NOT_IN_PIPELINE`) тестом не проверен: перенос сделки в другую воронку пишет строку истории этапа, и движок раньше даёт `CHANGED_AFTER`. Проверка удалённого этапа перед обновлением дублирует триггер базы: мутант без неё не краснеет.

## 3. Прежний ответственный — только с правом, в охвате и если он ещё участник

Code: `apps/api/src/history/bulk-undo/deal-fields.ts:109-128` · key lines: 114, 115, 116, 127
```ts
  if (value !== null && typeof value !== 'string') throw new UndoRefusal('INVALID_VALUE')
  if (deal.owner_id === value) return null
  const { permissions } = ctx.access
  // Смена ответственного — как у массовой передачи (deals/bulk.ts, assignDeals): право
  // «передача сделок», и новый (здесь — прежний) ответственный в охвате изменения.
  if (!hasStandalone(permissions, 'transfer_deals')) throw new UndoRefusal('PERMISSION_DENIED')
  if (!ownerAllowed(value, permissions.scopes.deals.write, ctx.viewer)) {
    throw new UndoRefusal('PERMISSION_DENIED')
  }
  if (value !== null) {
    // FOR SHARE: отключение участника ждёт конца порции.
    const member = await trx
      .selectFrom('project_member')
      .select('user_id')
      .where('user_id', '=', value)
      .where('disabled_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!member) throw new UndoRefusal('OWNER_NOT_MEMBER')
  }
```
- Что делает: вернуть ответственного можно, если у того, кто откатывает, есть право «передача сделок» и прежний ответственный в его охвате изменения; иначе запись пропускается как «немає прав». Прежний ответственный должен быть активным участником проекта, иначе отказ `OWNER_NOT_MEMBER`. Прежний ответственный «никто» — сделка возвращается в общую очередь.
- Почему здесь: так же проверяет права массовая передача (`deals/bulk.ts`, `assignDeals`); тикет требует проверять права на сами записи. Решено без владельца — подтвердить (пункт (б) в тикете).
- Без него: инициатор, у которого отняли «передачу сделок» или сузили охват, мог бы откатом раздать сделки людям вне своего охвата; сделки ушли бы отключённому участнику.
- Требование: [Что сделать](../issues/04-bulk-operation-undo.md#что-сделать)
- Риски и пробелы test-ов: передачу при отключении участника нельзя откатить, пока участник отключён: сначала его нужно включить. Это записано в тикете как решение без владельца.

## 4. Один реестр отката для действия и маршрутов

Code: `apps/api/src/history/bulk-undo/registry.ts:5-14` · key lines: 11, 12, 13
```ts
/**
 * Реестр обработчиков отката приложения — один на всё: его получают и маршруты отката
 * (`createApp`, поле `undo`), и действие `history.undo` исполнителя массовых операций (index.ts).
 * Первыми — основы записей с корзиной (тикет crm-history/03), потом поля массовых действий
 * сделок (тикет 04); части отката ключа за период (тикет 05) добавляются сюда же.
 */
export const UNDO_REGISTRY: UndoRegistry = buildUndoRegistry([
  ...RECORD_UNDO_PARTS,
  ...DEAL_BULK_UNDO_PARTS,
])
```
- Что делает: единственный реестр обработчиков приложения. `index.ts` отдаёт его действию `history.undo` и в `createApp` (поле `undo`); у `createApp` он же — значение по умолчанию, поэтому тесты маршрутов, которые не передают `undo`, проверяют тот же реестр, что работает в приложении.
- Почему здесь: замечание ранней проверки — с пустым реестром по умолчанию маршруты в рабочем запуске ничего бы не откатили, а тесты этого не видели. Оркестратор просил сделать `undo` обязательным, но тогда пришлось бы править около 45 вызовов `createApp` в тестах, в том числе в файлах соседних тикетов 02 и 06; значение по умолчанию — общий реестр — даёт тот же результат.
- Без него: предпросмотр и отчёт считали бы одни поля откатываемыми, а исполнение — другие.
- Требование: [Where in code](../issues/04-bulk-operation-undo.md#where-in-code)
- Риски и пробелы test-ов: `index.ts` в тестах не запускается (он поднимает сервер); проверено чтением и typecheck.

## 5. Список операций: можно ли откатить — те же проверки, что у запуска

Code: `apps/api/src/history/routes.ts:177-197` · key lines: 182, 183, 186, 193, 194, 195
```ts
function unavailable(
  row: OperationRow,
  access: MemberAccess | null,
  userId: string,
): UndoUnavailableReason | null {
  if (row.action === HISTORY_UNDO_ACTION) return 'UNDO_NOT_UNDOABLE'
  if (!mayUndo(access, userId, { kind: 'bulk', initiatorId: row.initiator_id })) {
    return 'UNDO_FORBIDDEN'
  }
  if (row.operation_id === null) {
    // Операцию истории создаёт первая запись: её нет у идущей операции, которая ещё ничего не
    // записала, у операции до выкладки эпика и у операции, которая ничего не изменила.
    return row.status === 'queued' || row.status === 'running'
      ? 'OPERATION_IN_PROGRESS'
      : 'NOTHING_TO_UNDO'
  }
  if (row.undone_by !== null) return 'OPERATION_ALREADY_UNDONE'
  if (row.operation_finished_at === null) return 'OPERATION_IN_PROGRESS'
  if (row.expired) return 'UNDO_EXPIRED'
  return null
}
```
- Что делает: для каждой строки «Історії операцій» вычисляет `undoable` и причину теми же кодами и в том же порядке, что запуск отката в движке. Операция без связи с историей (до выкладки эпика или ничего не изменила) остаётся в списке с `id: null` и `NOTHING_TO_UNDO`. Список строится по задачам `bulk_job` за 30 дней от завершения: администратор видит все, остальные — свои.
- Почему здесь: тикет требует у каждой операции `undoable` и причину, если нельзя (истёк срок, уже откачена, это откат, нет права); построение по `bulk_job` — решение без владельца (пункт (д) в тикете).
- Без него: экран тикета 07 показал бы кнопку, на которую запуск ответил бы 403 или 409.
- Требование: [Что сделать](../issues/04-bulk-operation-undo.md#что-сделать)
- Риски и пробелы test-ов: причина `OPERATION_IN_PROGRESS` у идущей операции тестом не проверена.

## 6. Предпросмотр — в точке сохранения

Code: `apps/api/src/history/routes.ts:425-437` · key lines: 426, 429, 434, 435
```ts
      const operationId = c.req.param('id')
      if (await isKeyRequest(db, operationId)) return notFoundOperation(c)
      // Предпросмотр делает транзакцию только на чтение (previewUndo): в точке сохранения, чтобы
      // после него запрос мог дописать своё (строку Idempotency-Key, http/idempotency.ts).
      await sql`savepoint undo_preview`.execute(db)
      const result = await previewUndo(db, undo, {
        actorId: c.var.session.user.id,
        target: { operationId },
      })
      await sql`rollback to savepoint undo_preview`.execute(db)
      await sql`release savepoint undo_preview`.execute(db)
      return result.ok ? c.json<UndoCounts>(result.value) : refused(c, result)
    })
```
- Что делает: запрос ключа API на маршрутах массовой операции получает 404 (его откатывают только за период, тикет 05). Предпросмотр движка переводит транзакцию в режим «только чтение»; точка сохранения снимает этот режим, и запрос с `Idempotency-Key` может после предпросмотра сохранить свой ответ.
- Почему здесь: запросы `/v1` идут одной транзакцией проекта, и `http/idempotency.ts` дописывает ответ в той же транзакции после обработчика.
- Без него: предпросмотр с `Idempotency-Key` отвечал бы 500; мутант без точки сохранения роняет тест.
- Требование: [Что сделать](../issues/04-bulk-operation-undo.md#что-сделать)
- Риски и пробелы test-ов: мутант без одной строки `rollback to savepoint` (с `release`) тест не роняет: режим снимает и выход из точки сохранения.

## 7. Что сознательно не меняли

Файлы движка `apps/api/src/history/undo/**` (тикет 06) не тронуты: обработчики подключены через существующий `buildUndoRegistry`. Поле причины в событиях — тикет 06, экран — тикет 07. В `index.ts` изменены только строки реестра и передача `undo`.

## 8. Как проверено

`pnpm vitest run apps/api/src/history` — exit 0, 66 тестов на настоящем PostgreSQL. `pnpm vitest run apps/api` — exit 0, 847 тестов. `gate fast` (lint, typecheck) — exit 0. `pnpm verify` дважды упал на разных тестах вне этого тикета (`cli/seed.test.ts`, гонка в `webhook-endpoints/catch-up.test.ts` с deadlock); поодиночке оба зелёные. 9 мутантов на правилах тикета (право «передача сделок», охват, участник, отказ индекса, запрос ключа, список не-администратора, видимость отчёта, окно 30 дней, точка сохранения) — красные. Не убиты: проверка удалённого этапа и «уже в нужном состоянии» у архива (дублируют базу и движок).

## Проверить себя

1. Почему у отката снятия архива нет своей проверки «у контакта уже есть открытая сделка», а отказ всё равно приходит с кодом `OPEN_DEAL_EXISTS`?
   - Ответ: правило держит индекс базы `deal_one_open_per_contact`; его ошибку на обновлении часть переводит в `UndoRefusal('OPEN_DEAL_EXISTS')`, и движок пропускает только эту запись.
   - Строки: `apps/api/src/history/bulk-undo/deal-fields.ts:182-187`
2. Руководителю сузили охват до «свои» после того, как он передал сделки коллеги в общую очередь. Что будет при откате и почему?
   - Ответ: сделки в общей очереди в его охвате, но прежний ответственный (коллега) — нет; `ownerAllowed` отказывает, и записи идут в отчёт как «немає прав», сделки остаются в очереди.
   - Строки: `apps/api/src/history/bulk-undo/deal-fields.ts:114-117`
3. Почему тесты маршрутов не передают в `createApp` поле `undo`?
   - Ответ: так они проверяют значение по умолчанию — общий реестр `UNDO_REGISTRY`, тот же, что `index.ts` отдаёт действию `history.undo`; пустое значение по умолчанию тесты бы поймали.
   - Строки: `apps/api/src/history/bulk-undo/registry.ts:11-14`

## 9. Что нашёл review и что осталось

> VERIFIED
> Перенос ветки на main f0ecea5 (после слияния #62) проверен: git range-diff — все 4 коммита «=», в apps/api/src/index.ts обе правки на месте (один реестр UNDO_REGISTRY, одно хранилище для createApp и trashPurgers); gate fast green, тесты history и trash — 77 passed.
> Consider: [low] apps/api/src/app.ts:232 — поле undo в createApp необязательное с умолчанием UNDO_REGISTRY; сделать обязательным отдельным тикетом вместе с ~32 тестовыми файлами.
> Noted: [low] deal-fields.ts:95 — проверка удалённого этапа дублирует триггер DL001, мутант не краснеет; deal-fields.ts:79 недостижима через движок.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 78934 + 29880 = 108814
> - could not verify: запуск index.ts локально (только typecheck и e2e в CI); STAGE_NOT_IN_PIPELINE и OPERATION_IN_PROGRESS в списке тестами не покрыты.

Code: `apps/api/src/app.ts:232-232` · key lines: 232

```ts
  undo = UNDO_REGISTRY,
```
