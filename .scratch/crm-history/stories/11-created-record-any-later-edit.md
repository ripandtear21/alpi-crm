# Code story — crm-history 11: Созданное ключом защищает любая правка после него

Kind: pr · Epic: crm-history · Ticket: 11 · PR: - · Language: ru

## 1. Что было не так

Откат ключа API за период кладёт в корзину записи, которые ключ создал. Защищала запись от этого только правка человеком по сессии: движок искал строку истории с автором-пользователем и без операции. Сделку, которую потом поменял другой ключ, массовая операция или тот же ключ после конца периода, откат убирал в корзину. Регистрацию, которая после создания привязалась к сделке или контакту, откат не видел вовсе. Владелец 2026-12-02 решил: защищает любая правка, кроме самих откатываемых операций.
- Требование: [Что сделать](../issues/11-created-record-any-later-edit.md#что-сделать)

## 2. Движок: правка после создания — от любого автора, кроме своих операций

Code: `apps/api/src/history/undo/engine.ts:476-491` · key lines: 476, 487
```ts
  const ownIds = [...operationIds, ctx.undoId]
  const edited = new Map<string, LaterRow>()
  if (createdIds.length > 0) {
    const rows = await sql<LaterRow>`
      select distinct on (c.entity_id) c.id, c.entity_id, c.field, ${at('c.')} as occurred_at,
        c.actor_id, c.actor_api_key_id, c.actor_intake_source_id
      from change_log c
      join history_operation_created h
        on h.entity_type = c.entity_type and h.entity_id = c.entity_id
          and ${anyOf('h.operation_id', operationIds)}
      where c.entity_type = ${type} and c.entity_id in (${sql.join(createdIds)})
        and (c.operation_id is null or not ${anyOf('c.operation_id', ownIds)})
        and ${at('c.')} > h.created_at
      order by c.entity_id, ${at('c.')} desc
    `.execute(trx)
    for (const row of rows.rows) edited.set(row.entity_id, row)
```
- Что делает: правкой созданной записи считается любая строка её истории после создания, если её записала не откатываемая операция и не сам этот откат. Строка без операции (правка по сессии, приём регистраций) тоже считается. Автор и время самой поздней такой строки уходят в отчёт `CHANGED_AFTER_CREATE`.
- Почему здесь: тикет называет этот запрос (`engine.ts:470-486` до правки). Сам откат исключён потому, что удаление строки товаров откатом пишет строку `products` в историю её сделки, и это не правка сделки; диф и тест строк товаров это фиксируют.
- Без него: другой ключ, тот же ключ после периода и массовая операция не защищали бы запись — она уходила бы в корзину. Без `ctx.undoId` сделка ключа со своей строкой товаров защищала бы сама себя и оставалась на месте.
- Требование: [Что сделать](../issues/11-created-record-any-later-edit.md#что-сделать)
- Риски и пробелы test-ов: условие `operation_id is null or not … = any(…)` записано явно, потому что `not (null = any(…))` в SQL — null, и строка без операции выпала бы. Строки «системы» (без автора и без операции) тоже защищают запись; отдельного теста на такую строку нет.

## 3. Строка товаров: строки `products` сделки от любого автора

Code: `apps/api/src/history/key-undo/parts.ts:206-216` · key lines: 211
```ts
  const { rows } = await sql<EditRow>`
    select coalesce(recorded_at, occurred_at) as at, actor_id,
      actor_api_key_id as api_key_id, actor_intake_source_id as intake_source_id
    from change_log
    where entity_type = 'deal' and entity_id = ${dealId} and field = 'products'
      and ${notAmong('operation_id', operationIds)}
      and coalesce(recorded_at, occurred_at) > ${since}
    order by coalesce(recorded_at, occurred_at) desc
    limit 1
  `.execute(trx)
  return laterEdit(rows[0])
```
- Что делает: строку товаров, созданную ключом, защищает строка истории `products` её сделки после создания от любого автора, кроме операций, которые передал движок. В отчёт идут пользователь, ключ или источник — что записано в строке.
- Почему здесь: тикет называет `humanLinesEdit` в `parts.ts`; функция переименована в `linesEdit`.
- Без него: правка строк товаров другим ключом или массовой операцией не защищала бы строку ключа — откат удалял бы её.
- Требование: [Что сделать](../issues/11-created-record-any-later-edit.md#что-сделать)
- Риски и пробелы test-ов: массовые операции строки товаров сейчас не меняют, поэтому строка `products` массовой операции в тесте подготовлена вручную, в операции настоящей массовой смены этапа.

## 4. Сделка, контакт, организация: вложения и регистрации от любого автора

Code: `apps/api/src/history/key-undo/parts.ts:266-297` · key lines: 271, 277, 286
```ts
    async editAfter(trx, id, _since, operationIds) {
      const ops = sql`${[...operationIds]}::uuid[]`
      const notCreatedBy = (kind: AttachedType, alias: string) => sql`not exists (
        select 1 from history_operation_created h
        where h.entity_type = ${kind} and h.entity_id = ${sql.ref(`${alias}.id`)}
          and h.operation_id = any(${ops})
      )`
      // Регистрации — только у сделки и контакта: у организации их нет.
      const registrations =
        type === 'organization'
          ? sql``
          : sql`union all
            select r.created_at, null, null, r.intake_source_id::text
            from registration r where ${sql.ref(`r.${column}`)} = ${id}`
      const { rows } = await sql<EditRow>`
        select a.at, a.actor_id, a.api_key_id, a.intake_source_id
        from (
          select n.created_at as at, n.author_id::text as actor_id,
            n.author_api_key_id::text as api_key_id, null::text as intake_source_id
          from note n
          where ${sql.ref(`n.${column}`)} = ${id} and ${notCreatedBy('note', 'n')}
          union all
          select f.created_at, f.author_id::text, null, null
          from file f
          where ${sql.ref(`f.${column}`)} = ${id} and ${notCreatedBy('file', 'f')}
          ${registrations}
        ) a
        order by a.at desc
        limit 1
      `.execute(trx)
      return laterEdit(rows[0])
    },
```
- Что делает: правка сверх строк истории — заметка или файл, которые создала не откатываемая операция (автор — пользователь или ключ), и регистрация, привязанная к сделке или контакту. Раньше считались только заметки и файлы автора-пользователя, не созданные никакой операцией, и только у сделки.
- Почему здесь: тикет называет `DEAL_HUMAN_EDITS` в `parts.ts` и регистрацию, которую приём (`apps/api/src/intake/process.ts:352-388`) пишет без строки истории сделки. Заметки и файлы у контакта и организации тикет отдельно не называет; они добавлены по тому же ответу владельца 1 («любая правка после создания»), той же частью на каждый вид записи (`ENTITY_TYPES.map(attachedEdits)`).
- Без него: регистрация в сделке или контакте ключа и заметка другого ключа не защищали бы запись. Заметка самого откатываемого ключа защищала бы сделку, если бы фильтр по операциям пропал совсем: такую заметку отличает только `history_operation_created` с id откатываемых операций.
- Требование: [Что сделать](../issues/11-created-record-any-later-edit.md#что-сделать)
- Риски и пробелы test-ов: отсечки по времени нет, как и в тикете 05: вложение или регистрация, перенесённые слиянием на сделку ключа, тоже защищают её, а в отчёте время — их `created_at`, раньше создания сделки. Регистрации в тестах вставлены строкой, как их пишет приём, а не через маршрут приёма. Заметка другого ключа и файл человека покрыты тестами у сделки, контакта и организации.

## 5. Что сознательно не меняли

Конфликт поля (`engine.ts`, запрос `later`) уже считал правкой строку любого автора и не менялся. Сам откат в нём не исключён, как и до тикета. Откат массовой операции записей не создаёт — правило касается только отката ключа за период.

## 6. Как проверено

`pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts apps/api/src/history/undo/registry.test.ts` — exit 0, 51 тест. `pnpm vitest run apps/api/src/history` — exit 0, 93 теста. `gate fast` — exit 0 (lint и typecheck). Шесть мутантов красные. Условие «только человек» в движке: падают (б), (в), (г) и правка источника у контакта. Обработчик «только пользователь» в `parts.ts`: падают регистрация у сделки и контакта и заметки другого ключа. Без `ctx.undoId` в исключаемых операциях: падает тест строк товаров. Без части организации: падает тест организации. Файлы только по `deal_id`: падают файлы контакта и организации. Порядок `asc` вместо `desc` в запросе движка: падает проверка времени самой поздней правки.

## Проверить себя

1. Почему в список операций, правки которых не в счёт, входит сам откат?
   - Ответ: откат удаляет строки товаров раньше сделок и пишет строку `products` в историю сделки. Без исключения сделка ключа со своей строкой оказалась бы «изменена после создания» и не ушла бы в корзину.
   - Строки: `apps/api/src/history/undo/engine.ts:476-491`
2. Почему регистрацию видит обработчик, а не запрос движка по истории?
   - Ответ: приём регистраций привязывает регистрацию к сделке и контакту без строки в `change_log` этой записи. Запрос движка её не увидит; её находит `editAfter` по `registration.deal_id` и `registration.contact_id`.
   - Строки: `apps/api/src/history/key-undo/parts.ts:273-279`
3. Чем заметка самого откатываемого ключа отличается от заметки другого ключа в запросе обработчика?
   - Ответ: первая есть в `history_operation_created` с id одной из откатываемых операций, и `not exists` её отбрасывает; у второй операция другая, и она защищает сделку.
   - Строки: `apps/api/src/history/key-undo/parts.ts:266-272`

## 7. Что нашёл review и что осталось

> VERIFIED
> Noted: вне дифа, было до PR: packages/shared/src/history/index.ts:13 комментарий «потом руками»; engine.ts:452-466 запрос конфликтов полей не исключает строки самого отката.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 40452

Code: `packages/shared/src/history/index.ts:13-13` · key lines: 13

```ts
 * - CHANGED_AFTER_CREATE — «змінено після створення»: созданную операцией запись потом руками
```
