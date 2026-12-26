# Code story — crm-history 18: Отмена в обратном порядке не возвращает сумму или валюту отменённой операции

Kind: pr · Epic: crm-history · Ticket: 18 · PR: - · Language: ru

## 1. Что было не так

Сделка 100 UAH. Ключ API ставит сумму 150. А — массовая операция, снова 100 UAH. Ключ меняет валюту на EUR. Отменили изменения ключа: снова 100 UAH. Отменили А — и сделка получала 150 UAH, сумму уже отменённого ключа, а отчёт писал «повернуто». До crm-history/17 (#562) отмена А такую сделку пропускала.
- Требование: [Вступление, сценарии 1 и 2](../issues/18-undo-linked-fields.md#что-сделать)

## 2. Чтобы судить о сумме, нужны правки всех авторов

Code: `apps/api/src/history/undo/undone.ts:180-186` · key lines: 184, 185
```ts
    from change_log c
    left join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
    where c.entity_type = ${type} and c.entity_id = any(${[...ids]}::uuid[]) and c.source is null
      and ${fields ? sql`c.field = any(${[...fields]}::text[])` : sql`true`}
      and (o.id = any(${ops}) or o.undone_by is not null or o.kind = 'undo'
        or c.field = any(${[...groups.keys()]}::text[]))
    order by ${AT}, c.id
```

- Что делает: кроме строк отменяемых операций, отменённых операций и отмен, запрос читает все строки у полей, которые возвращаются группой: сумма и валюта, воронка и этап, поля закрытия, даты задачи, выполнение и результат.
- Почему здесь: по тикету иначе не видно, что сумму до А поставил человек. Запрос тот же, что в crm-history/17, отдельного нет.
- Без него: сумма человека выглядела бы суммой отменённого ключа, и отмена А её не вернула бы.
- Требование: [Результат, «Чтение истории»](../issues/18-undo-linked-fields.md#результат)
- Риски и пробелы test-ов: на длинной истории предпросмотр отмены одной операции с этапом медленнее main на 30 и 43 %. Управляющая сессия это приняла. Что причина в чтении всех авторов — вывод по коду, отдельно не измеряли.

## 3. Отчёт об одной сделке не зависит от соседней

Code: `apps/api/src/history/undo/undone.ts:236-255` · key lines: 241, 250
```ts
async function readReports(
  db: Kysely<Database>,
  type: string,
  rows: readonly HistoryRow[],
): Promise<Reports> {
  const read = new Set(rows.map((row) => reportOf(row.undo_id, row.entity_id)))
  if (rows.length === 0) return { read, reverted: new Set() }
  const undoIds = [...new Set(rows.map((row) => row.undo_id))]
  const entityIds = [...new Set(rows.map((row) => row.entity_id))]
  const items = await sql<{ undo_id: string; entity_id: string; field: string }>`
    select undo_id, entity_id, field from history_undo_item
    where undo_id = any(${undoIds}::uuid[]) and entity_type = ${type}
      and entity_id = any(${entityIds}::uuid[]) and field is not null and outcome = 'reverted'
  `.execute(db)
  const own = items.rows.filter((item) => read.has(reportOf(item.undo_id, item.entity_id)))
  return {
    read,
    reverted: new Set(own.map((item) => placeOf(item.undo_id, item.entity_id, item.field))),
  }
}
```

- Что делает: читает отчёты отмен одним запросом на порцию, но оставляет только те, строки которых есть у самой записи после начала А.
- Почему здесь: по тикету предпросмотр и выполнение должны совпадать. Запрос берёт все отмены у всех записей порции, поэтому лишнее отбирается сразу после него.
- Без него: предпросмотр считает сделки вместе, отмена может считать их другими порциями, и по одной сделке вышли бы разные ответы.
- Требование: [Что сделать, п. 17](../issues/18-undo-linked-fields.md#что-сделать)
- Риски и пробелы test-ов: тест сверяет предпросмотр на две сделки с отменой по одной сделке на порцию.

## 4. Вернула ли отмена поле

Code: `apps/api/src/history/undo/undone.ts:258-274` · key lines: 267, 271, 273
```ts
function isReturned(
  undoId: string,
  earlier: readonly HistoryRow[],
  { read, reverted }: Reports,
): boolean {
  const pair = earlier.filter((row) => row.undo_id === undoId)
  const [first] = pair
  const last = pair.at(-1)
  if (!first || !last) return false
  if (read.has(reportOf(undoId, first.entity_id))) return reverted.has(pairOf(first))
  // Отчёт отмены, законченной до отменяемых операций, не читается: о ней говорит её строка. Строки
  // нет, если операция вернула значение сама; правил поле между её строками кто-то ещё — отмена его
  // пропустила.
  if (pair.some((row) => !row.undone)) return true
  const between = earlier.slice(earlier.indexOf(first), earlier.indexOf(last))
  return sameValue(first.field, last.after, first.before) && between.every((row) => row.paired)
}
```

- Что делает: если отчёт отмены прочитан, верит ему. Если отмена закончилась до А и отчёт не читался, смотрит на историю: есть строка отмены — вернула; операция сама вернула значение и никто между её строками поле не менял — тоже считается вернувшейся.
- Почему здесь: по тикету отчёты отмен, законченных до А, не читаются, как и в crm-history/17.
- Без него: операция, чья отмена сумму пропустила, выпала бы из счёта, и отмена А не вернула бы её сумму, хотя она осталась в силе.
- Требование: [Что сделать, п. 13, 14 и 16](../issues/18-undo-linked-fields.md#что-сделать)
- Риски и пробелы test-ов: если операция сменила сумму и сама вернула, а её отмена в этой сделке ничего не изменила, по истории не видно, до А её отменили или после. Сумма остаётся как есть. Граница записана в тикете.

## 5. Каким было бы поле без отменённых операций

Code: `apps/api/src/history/undo/undone.ts:284-318` · key lines: 303, 308, 313
```ts
function staleFields(
  rows: readonly HistoryRow[],
  reports: Reports,
  groups: ReadonlyMap<string, string>,
): Set<string> {
  const stale = new Set<string>()
  for (const history of historiesOf(rows, (field) => groups.get(field)).values()) {
    const start = history.findIndex((row) => row.own)
    if (start === -1) continue
    const since = history.slice(start)
    for (const field of new Set(since.flatMap((row) => (row.own ? [row.field] : [])))) {
      const base = since.find((row) => row.field === field && !row.self)
      const earlier = history.slice(0, start).filter((row) => row.field === field)
      const [first] = earlier
      if (!base || !first) continue
      const undoIds = new Set(earlier.flatMap((row) => (row.paired ? [row.undo_id] : [])))
      const returned = new Set([...undoIds].filter((id) => isReturned(id, earlier, reports)))
      const left = earlier.filter((row) => !returned.has(row.undo_id))
      const last = left.at(-1)
      const expected = last ? last.after : first.before
      const isStale = (row: HistoryRow) => row.undone && reports.reverted.has(pairOf(row))
      const source = earlier.findLast(
        (row) => sameValue(field, row.after, base.before) && (left.includes(row) || isStale(row)),
      )
      if (!source || !isStale(source)) continue
      // То же значение могла оставить и другая строка, а поле до отменённой операции уже сменилось: её
      // первая правка после той строки застала другое.
      const rest = last ? earlier.slice(earlier.indexOf(last)) : earlier
      const found = rest.find((row) => row.undo_id === source.undo_id)?.before
      if (sameValue(field, base.before, expected) && sameValue(field, base.before, found)) continue
      stale.add(`${base.entity_id}/${field}`)
    }
  }
  return stale
}
```

- Что делает: берёт историю поля до первой правки А в группе и убирает операции, которые отменили и вернули. Поле помечается, если значение, к которому вернула бы отмена А, последней поставила такая операция и оно не совпало с оставшимся. Совпало — смотрит, что застала первая правка этой операции после оставшейся строки: другое значение — тоже помечается.
- Почему здесь: тикет называет `undone.ts` среди своих файлов. Момент «до первой правки А в группе» — тот же, откуда движок берёт «было».
- Без него: отмена А ставила бы сумму или валюту уже отменённой операции и писала «повернуто».
- Требование: [Что сделать, п. 1, 8–10, 15 и 19](../issues/18-undo-linked-fields.md#что-сделать)
- Риски и пробелы test-ов: в редких сочетаниях операций отменённая сумма всё ещё может вернуться, а в других сумма остаётся без нужды. Сценарии записаны в границах тикета. Два сценария возврата выведены чтением кода, тестов на них нет.

## 6. Движок пропускает помеченное поле

Code: `apps/api/src/history/undo/engine.ts:508-513` · key lines: 513
```ts
  // Уже как было: сделке вернул контакт его собственный возврат из корзины раньше в этом откате.
  if (sameValue(field, state.current, target.before)) return null
  // Значение записали мимо истории (синхронизация Pipedrive): тоже поздняя правка, автора нет.
  if (!sameValue(field, state.current, target.after)) return { reason: 'CHANGED_AFTER' }
  // Вернулось бы значение операции, которую уже отменили: у отмены нет и автора правки.
  if (stale) return { reason: 'CHANGED_AFTER' }
```

- Что делает: помеченное поле получает причину «змінено пізніше» (`CHANGED_AFTER`) без автора. Вместе с ним пропускается вся группа.
- Почему здесь: по тикету правило действует в сверке поля перед возвратом. Какие строки истории не мешают, оно не меняет, поэтому созданная ключом сделка по-прежнему уходит в корзину.
- Без него: пометка ничего бы не значила, и отмена А вернула бы отменённую сумму.
- Требование: [Что сделать, п. 6 и 11](../issues/18-undo-linked-fields.md#что-сделать)
- Риски и пробелы test-ов: у сделки, которой отказал бы и обработчик, причина теперь «змінено пізніше», а не отказ. Отдельного теста на это нет.

## 7. Что сознательно не меняли

- Возврат уже отменённой суммы в двух редких сценариях. Он появился в #562, выведен чтением кода. Управляющая сессия 2026-12-26 решила правило больше не менять.
- Отмену ключа остановили и повторили, а А потом снова сменила сумму: возвращается сумма ключа. Так же в main (проверено запуском) и до #562 (по коду).
- Лишние пропуски при трёх и четырёх чередующихся операциях: сумма остаётся как есть, отчёт говорит «змінено пізніше». Решила управляющая сессия 2026-12-26.
- Созданная запись не уходит в корзину, если отменённая операция добавляла к ней заметку, файл или товар.

## 8. Как проверено

Локально тесты, lint и typecheck не запускались: по условию поручения они идут только на GitHub.

- Без правки: в прогоне [51889159420](https://github.com/ripandtear21/alpi-crm/actions/runs/51889159420) упали ровно два новых теста из 64, оба сценария тикета.
- Полный прогон [51895949966](https://github.com/ripandtear21/alpi-crm/actions/runs/51895949966) на `9fc7c957`: формат, типы, все тесты и граница зелёные, поймано 53 намеренные поломки из 53. После него менялись только тексты.
- Замер [51891423129](https://github.com/ripandtear21/alpi-crm/actions/runs/51891423129), 10 000 сделок, main → ветка (код `adbaef54`): вся отмена от −9,7 до +7,1 %. Предпросмотр отмены одной операции с этапом на длинной истории 2,8 → 3,7 с и 3,5 → 5,0 с, поэтому два задания замера красные: в них стоит предел 20 %. Контакты ещё считаются.

## Проверить себя

1. Ключ отменили, у сделки ровно те 100 UAH, которые оставила А. Почему этого мало, чтобы отменить А?
   - Ответ: неверно не нынешнее значение, а то, к которому вернула бы отмена. До А стояла сумма ключа, а его уже отменили.
   - Строки: `apps/api/src/history/undo/undone.ts:305-308`
2. Оставшаяся строка и отменённый ключ ставили одну и ту же сумму. Как правило решает, чья она?
   - Ответ: смотрит, что застала первая правка ключа после оставшейся строки. Застала другую сумму — значит, прежняя к тому времени уже сменилась, и нынешнюю поставил ключ.
   - Строки: `apps/api/src/history/undo/undone.ts:311-313`
3. Почему из прочитанных отчётов часть отбрасывается?
   - Ответ: запрос берёт отмены всей порции. Без отбора ответ по сделке зависел бы от того, какие сделки попали в порцию вместе с ней, и предпросмотр мог бы разойтись с отменой.
   - Строки: `apps/api/src/history/undo/undone.ts:250-254`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none — независимый проверяющий последнего коммита кода (9fc7c957) нашёл два редких случая, где возвращается уже отменённая сумма; в main так же. Управляющая сессия (не владелец) приняла их как известное ограничение. После 9fc7c957 менялись только тикет и Code story, их прочитал управляющий сессией.
> Consider: none
> Noted: предпросмотр отмены одной операции с этапом на 10 000 сделок с длинной историей дольше на 30–43 % (на 1–1,5 с), вся отмена в пределах 20 %; замер контактов ещё идёт.
> Dismissed: обычная отмена одной операции и двух подряд, расхождение предпросмотра и выполнения, корзина, контакты, права и чужой проект — проверены, ошибок нет.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 1822172
