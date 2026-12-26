# Code story — crm-history 17: Отмена двух операций в обратном порядке возвращает состояние до первой

Kind: pr · Epic: crm-history · Ticket: 17 · PR: - · Language: ru

## 1. Что было не так

Операция А меняет этап 1→2, операция Б — 2→3. Отменили Б, потом А — и сделка оставалась на этапе 2. Строки истории Б и её отмены движок считал чужой поздней правкой, хотя на записи от них ничего не осталось.
- Требование: [Отмена двух операций, вступление и п. 1](../issues/17-undo-reverse-order.md#что-сделать)

## 2. Какие строки истории можно не считать правкой

Code: `apps/api/src/history/undo/undone.ts:198-226` · key lines: 206, 208, 223
```ts
/** Что из истории одного поля записи (по порядку) отменено после отменяемых операций; null — ничего. */
function claimOf(history: readonly HistoryRow[], reverted: ReadonlySet<string>): Claim | null {
  const others = history.filter((row) => !row.own && !row.self)
  const ignored = new Set<HistoryRow>()
  for (const undoId of new Set(others.flatMap((row) => (row.undone ? [row.undo_id] : [])))) {
    const pair = others.filter((row) => row.undo_id === undoId)
    const [first] = pair
    const last = pair.at(-1)
    if (!first || !last || !reverted.has(placeOf(undoId, first.entity_id, first.field))) continue
    const between = history.slice(history.indexOf(first), history.indexOf(last))
    if (between.some((row) => row.own)) continue
    for (const row of pair) ignored.add(row)
  }
  const first = history.find((row) => ignored.has(row))
  if (!first) return null

  const own = history.filter((row) => row.own)
  const [firstOwn] = own
  const lastOwn = own.at(-1)
  if (lastOwn?.no_after) return null
  const before = firstOwn && !firstOwn.no_before ? [firstOwn.before] : []
  return {
    entityId: first.entity_id,
    field: first.field,
    rowIds: [...ignored].map((row) => row.id),
    expected: lastOwn ? [lastOwn.after, ...before] : null,
    self: history.find((row) => row.self),
  }
}
```

- Что делает: берёт историю одного поля записи и ищет пары «операция и её отмена». Пара не мешает, если отчёт отмены говорит «повернуто» об этой записи и этом поле, а между строками пары нет правок самой А. Сразу отдаёт и то, какое значение должно стоять сейчас (`expected`).
- Почему здесь: по тикету одного `undone_by` мало: отмена могла вернуть часть записей, поэтому сверяются операция, запись и поле. Правило лежит в новом файле, который назван в тикете.
- Без него: либо отмена А по-прежнему ничего не возвращала бы, либо не замечала бы того, что отмена Б пропустила.
- Требование: [Что сделать, п. 1 и 3](../issues/17-undo-reverse-order.md#что-сделать)
- Риски и пробелы test-ов: строка товара в отчёте отмены не связана с полем «товари» в истории сделки, поэтому такие строки по-прежнему мешают. Это граница тикета, тест на неё есть.

## 3. Одного отчёта мало: сверка со значением сейчас

Code: `apps/api/src/history/undo/undone.ts:170-179` · key lines: 174, 175
```ts
  const undone = new Set<string>()
  for (const claim of claims) {
    const { entityId, field, rowIds, self } = claim
    const expected = expectedOf(claim)
    const found = self ? self.before : now.get(entityId)?.get(field)
    if (found === undefined || !expected.some((value) => sameValue(field, value, found))) continue
    for (const id of rowIds) undone.add(id)
  }
  return undone
}
```

- Что делает: строки пары перестают мешать, только если сейчас стоит то, что оставила А, или уже прежнее, до неё. Значение не прочиталось — строки мешают.
- Почему здесь: синхронизация Pipedrive пишет значения и мимо истории. Такую правку не видно ни в отчёте отмены, ни в строках истории.
- Без него: отмена А затёрла бы значение, которое после отмены Б записал Pipedrive.
- Требование: [Что сделать, п. 2 и 5](../issues/17-undo-reverse-order.md#что-сделать)
- Риски и пробелы test-ов: если Pipedrive молча сменил валюту, а А меняла только сумму, сверять не с чем: сумма вернётся с новой валютой. Граница записана в тикете.

## 4. Где порядок в списке важен, а где нет

Code: `apps/api/src/history/undo/undone.ts:286-294` · key lines: 287, 288, 293
```ts
export function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (STATE_FIELDS.includes(field)) return (a === null) === (b === null)
  if (SET_FIELDS.includes(field) && Array.isArray(a) && Array.isArray(b)) {
    const within = (some: unknown[], all: unknown[]) =>
      some.every((x) => all.some((y) => isDeepStrictEqual(x, y)))
    return a.length === b.length && within(a, b) && within(b, a)
  }
  return isDeepStrictEqual(a, b)
}
```

- Что делает: у корзины и архива сравнивает только состояние, у меток и участников — состав без порядка, у остального — точное значение. Тем же сравнением пользуется и прежняя сверка полей в `engine.ts` (`fieldProblem`).
- Почему здесь: отмена Б возвращает участника в конец списка: люди те же, порядок другой. У телефонов и email первый — основной, там порядок важен.
- Без него: отмена А отказывалась бы вернуть участников, хотя их никто не менял.
- Требование: [Результат, «Сверка со значением сейчас»](../issues/17-undo-reverse-order.md#результат)
- Риски и пробелы test-ов: архив товара теперь тоже сверяется по состоянию, а не по времени. Отдельного теста на это нет.

## 5. Движок перестаёт видеть в них конфликт

Code: `apps/api/src/history/undo/engine.ts:720-737` · key lines: 723, 731
```ts
  const later = await sql<ConflictRow>`
    with ${touched}, foreign_last as (
      select distinct on (entity_id, field) *
      from line where not own and id <> all(${undoneIds})
      order by entity_id, field, recorded desc, id desc
    )
    select distinct on (l.entity_id, l.name) l.id, l.entity_id, l.name as field,
      l.recorded as occurred_at, l.actor_id, l.actor_api_key_id, l.actor_intake_source_id,
      l.after_last
    from foreign_last l
    join base b on b.entity_id = l.entity_id and b.field = l.field
    where l.after_last or b.before is null or case
      when l.field = any(${[...STATE_FIELDS]}::text[])
        then (l.after = 'null'::jsonb) is distinct from (b.before = 'null'::jsonb)
      else l.after is distinct from b.before
    end
    order by l.entity_id, l.name, l.recorded desc, l.id desc
  `.execute(trx)
```

- Что делает: ищет последнюю чужую правку поля, но без найденных строк. Всё остальное — человек, ключ, заявка, неотменённая операция — мешает, как раньше.
- Почему здесь: этот запрос назван в тикете. Такое же исключение стоит в расчёте итогового значения поля и в проверке правок созданной записи (`edited`).
- Без него: отмена А отвечала бы «змінено пізніше» по строкам Б, которой уже нет.
- Требование: [Что сделать, п. 1, 2 и 4](../issues/17-undo-reverse-order.md#что-сделать)
- Риски и пробелы test-ов: правка человека до Б, между Б и её отменой и после отмены проверена тестами; намеренная поломка «вместе с Б пропущена и правка человека» поймана.

## 6. Один поиск на порцию, под блокировками

Code: `apps/api/src/history/undo/action.ts:176-184` · key lines: 181
```ts
      if (!allowed) {
        await writeItems(trx, ctx.projectId, ctx.undoId, [skipWhole(ref, 'NO_PERMISSION')])
        return
      }
      // Под блокировками порции: значения, с которыми сверяются отменённые операции, не изменятся.
      portion.undone ??= await undoneEdits(trx, registry, ctx, operationIds, members)
      const { undone } = portion
      const unit: RecordRef[] = units.get(key) ?? [ref]
      for (const member of unit) done.add(recordKey(member))
```

- Что делает: перед первой записью порции ищет строки для всех её записей сразу и отдаёт найденное каждой. Предпросмотр зовёт ту же функцию порциями по 100 записей.
- Почему здесь: записи порции уже заблокированы, и значения, с которыми идёт сверка, не изменятся. Отчёт отмены не имеет индекса по записи, а миграций в тикете нет.
- Без него: отчёт на 10 000 строк читался бы на каждую запись.
- Требование: [Что сделать, п. 7 и 8](../issues/17-undo-reverse-order.md#что-сделать)
- Риски и пробелы test-ов: новые тесты выполняют отмену по одной записи на порцию и сверяют её с предпросмотром; полные порции прошли в замере на 10 000 сделок.

## 7. Отчёты давно законченных отмен не читаются

Code: `apps/api/src/history/undo/undone.ts:134-141` · key lines: 135, 139
```ts
  const pairOf = (row: HistoryRow) => placeOf(row.undo_id, row.entity_id, row.field)
  const late = new Set(rows.flatMap((row) => (row.late && !row.own ? [pairOf(row)] : [])))
  const reverted = await revertedPlaces(
    db,
    type,
    rows.filter((row) => row.undone && !row.own && late.has(pairOf(row))),
  )
  if (reverted.size === 0) return new Set()
```

- Что делает: отбрасывает пары, которые целиком записаны до начала А, и читает отчёты только для остальных.
- Почему здесь: первый замер показал, что предпросмотр замедляют именно прошлые круги «изменили и отменили». Отмене А они и так не мешают.
- Без него: у записей, которые много раз меняли и отменяли, предпросмотр был почти вдвое медленнее, чем в main.
- Требование: [Что сделать, п. 8](../issues/17-undo-reverse-order.md#что-сделать)
- Риски и пробелы test-ов: при отмене А отчёт Б читается по-прежнему: предпросмотр 1,50 → 2,43 с и 1,54 → 2,68 с на 10 000 сделок.

## 8. Контакты, между которыми ключ перенёс номер

Code: `apps/api/src/history/key-undo/contact-keys.ts:321-336` · key lines: 321, 323, 333
```ts
    const variants = [movesOf(history)]
    if (history.rows.some((row) => row.withdrawn && !row.own)) {
      variants.push(movesOf(history, (row) => row.withdrawn && !row.own))
    }
    // Общий номер объединяет группы всех, у кого его забрали и кому поставили.
    const groups = new Map<string, Set<string>>()
    const groupOf = (id: string) => {
      const group = groups.get(id) ?? new Set([id])
      groups.set(id, group)
      return group
    }
    for (const slot of new Set(variants.flatMap(({ taken }) => [...taken.keys()]))) {
      const [first = '', ...rest] = variants.flatMap(({ taken, placed }) => [
        ...(taken.get(slot) ?? []),
        ...(placed.get(slot) ?? []),
      ])
```

- Что делает: решает, какие контакты отменять вместе. Прежних и новых хозяев номера берёт из двух расчётов: со строками отменённых операций и без них.
- Почему здесь: какие строки не мешают, становится известно только внутри порции, а группы нужны раньше. Лишний контакт в группе решения не меняет.
- Без него: прежнему хозяину номер вернуть не удалось бы, а у нового его бы убрали: номер пропал бы у обоих.
- Требование: [Результат, решения исполнителя](../issues/17-undo-reverse-order.md#результат)
- Риски и пробелы test-ов: на каждый из двух расчётов есть свой тест и своя намеренная поломка. На 10 000 контактов вся отмена дольше main на 2,7–5,4 %, предпросмотр — в полтора-два раза; измерен только порядок «сначала main».

## 9. Что сознательно не меняли

- Миграций и новых индексов нет, экран отмены прежний.
- Товары сделки: строка, которую добавила А, остаётся, предпросмотр и отчёт это показывают.
- Отмену Б остановили и запустили снова: что вернула первая, по-прежнему мешает А.
- А — операция над задачами, а Б перевела задачу вместе со сделкой: отмена А эту задачу пропускает.
- Не этого тикета: отмена изменений ключа на 10 000 контактов и в main занимает около 15 минут, примерно в 11 раз дольше отмены 10 000 сделок. По коду доказано, что `units` в `contact-keys.ts` на каждой порции из 100 записей заново читает историю всех контактов операции; что на это уходит основное время — предположение, отдельно не измерялось. Другой возможный виновник: запросы на каждый контакт получают список всех 10 000 операций ключа, а у массовой операции она одна.
- Молчаливая смена валюты в Pipedrive: у массовой операции есть точный признак, у ключа нет; в этом тикете не делаем.

## 10. Как проверено

Локально тесты, lint и typecheck не запускались: по условию поручения они идут только на GitHub. Прогон [51866799324](https://github.com/ripandtear21/alpi-crm/actions/runs/51866799324) на проверочной ветке, код `069c890a`: формат, типы и все тесты зелёные, поймано 29 намеренных поломок из 29.

Замер на 10 000 сделок в том же прогоне, две пары: отмена одной операции +1 % и −3 % к main, отмена Б +1 % и +5 %. Отмену А сравнить нельзя: main возвращает 0 сделок, ветка — все 10 000.

Замер отмены изменений ключа на 10 000 контактов: одна операция 907 → 932 с (+2,7 %), отмена Б 911 → 960 с (+5,4 %). Измерена пара 1: сначала main, потом ветка. Пара 2 с обратным порядком ещё идёт, порядок «сначала ветка» пока не измерен. Отмену А сравнить нельзя: main возвращает 0 контактов, ветка — все 10 000.

CI этого PR на `0f7155ba` зелёный: [51877424788](https://github.com/ripandtear21/alpi-crm/actions/runs/51877424788).

Отдельным коммитом в PR попала правка не по теме, `packages/db/src/testing/leftovers.ts`. CI этого PR упал на прежней ошибке: уборка временных папок тестов принимала завершающийся сервер PostgreSQL за чужой, теперь она спрашивает о таком процессе ещё раз. В прогоне 51866799324 этой правки нет, её проверил CI этого PR.

## Проверить себя

1. Б отменили, и отчёт говорит «повернуто». Почему этого мало, чтобы отмена А вернула поле?
   - Ответ: после отмены Б значение мог записать Pipedrive мимо истории. Поле вернётся, только если сейчас стоит то, что оставила А, или уже прежнее значение.
   - Строки: `apps/api/src/history/undo/undone.ts:170-179`
2. Ключ менял этап дважды, а массовая операция А — между его запросами. Ключ отменили. Почему отмена А этап не тронет?
   - Ответ: между строками пары есть правка А. Отмена ключа вернула этап, который был до А, а не тот, что оставила А.
   - Строки: `apps/api/src/history/undo/undone.ts:207-208`
3. Зачем контактам второй расчёт, если отменённые строки и так учтены в первом?
   - Ответ: в первом номер у нового хозяина уже убран операцией Б, и связи с прежним не видно. Их отменили бы порознь, и номер мог пропасть у обоих.
   - Строки: `apps/api/src/history/key-undo/contact-keys.ts:321-336`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none — замечания первого раунда и узкой перепроверки исправлены; правки после неё (d378b925, 069c890a, e365d1c1) прочитал управляющий сессией, отдельного проверяющего на них не было.
> Consider: none
> Noted: валюта, которую Pipedrive сменил молча, — сумма возвращается с новой валютой (записано в границах тикета); правило «отменённая операция не мешает» у задач сделки описано отдельно; отмена ключа на 10 000 контактов и до ветки занимала 15 минут.
> Dismissed: правка человека затирается, гонка двух отмен, остановленная отмена, права и проекты — проверены, ошибок нет.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 649671
