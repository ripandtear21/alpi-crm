# Code story — crm-history 15: Отмена изменений ключа возвращает название и сумму сделки и имена контактов

Kind: pr · Epic: crm-history · Ticket: 15 · PR: - · Language: ru

## 1. Что было не так

Администратор отменяет всё, что ключ API изменил за период. Возвращались архив, этап и ответственный сделки. Название, сумма, валюта и имена контакта оставались такими, какими их записал ключ: в отчёте стояло «Не скасовується». Предпросмотр показывал только числа, без полей и значений.
- Требование: [Что сделать](../issues/15-key-undo-title-amount-names.md#что-сделать)

## 2. Поля сделки: таблица столбцов

Code: `apps/api/src/history/key-undo/fields.ts:193-223` · key lines: 196, 200, 208, 220
```ts
export const DEAL_FIELDS_UNDO_PART = columnFieldsPart({
  entityType: 'deal',
  fields: {
    title: { column: 'title', valid: (value) => isText(value, MAX_TITLE_LENGTH) },
    amount: {
      column: 'amount',
      // numeric приходит из базы строкой, а в истории и ответах API сумма — число.
      read: Number,
      valid: (value) => typeof value === 'number' && value >= 0 && value <= MAX_AMOUNT,
    },
    currency: {
      column: 'currency',
      valid: (value) => DEAL_CURRENCIES.some((currency) => currency === value),
    },
  },
  linked: [MONEY_FIELDS],
  async refusals(trx, records, _ctx, operationIds) {
    const money = records.filter(({ values }) =>
      values.some(({ field }) => MONEY_FIELDS.some((f) => f === field)),
    )
    if (money.length === 0) return new Map()
    const kept = await dealsKeepingLines(
      trx,
      money.map((r) => r.id),
      operationIds,
    )
    return new Map(
      [...kept].map((id) => [id, new Map(MONEY_FIELDS.map((f) => [f, 'DEAL_HAS_PRODUCTS']))]),
    )
  },
})
```
- Что делает: описывает три поля сделки — столбец, вид значения и проверку прежнего значения. Общая фабрика `columnFieldsPart` по этой таблице читает нынешние значения, пишет прежние и строки истории. `linked` связывает сумму и валюту. `refusals` отказывает паре, если у сделки останутся строки товаров.
- Почему здесь: тикет называет папку `apps/api/src/history/key-undo/`. Тикет 16 добавит другие поля по тем же правилам: поле-столбец — ещё одна строка таблицы.
- Без него: движок не знает этих полей и отвечает «не скасовується».
- Требование: [Что сделать](../issues/15-key-undo-title-amount-names.md#что-сделать)
- Риски и пробелы test-ов: поля другого вида (телефоны, свои поля) этой таблицей не описать, им нужна своя часть. Проверка валюты идёт по нынешнему списку валют: валюту, которую из него уберут, отмена не вернёт.

## 3. Какие строки товаров мешают вернуть сумму

Code: `apps/api/src/history/key-undo/fields.ts:174-187` · key lines: 178, 179, 185
```ts
  const kept = new Set<string>()
  for (const line of rows) {
    if (kept.has(line.deal_id)) continue
    const removed =
      line.created_at !== null &&
      !(await DEAL_PRODUCT_UNDO_BASE.editAfter?.(
        trx,
        line.id,
        new Date(line.created_at),
        operationIds,
      ))
    if (!removed) kept.add(line.deal_id)
  }
  return kept
```
- Что делает: находит сделки, у которых после отмены останутся строки товаров. Строка, созданная откатываемыми операциями и никем потом не изменённая, не считается: отмена удалит её раньше, чем дойдёт до сделки.
- Почему здесь: тикет требует показать причину и пропустить сумму, которую считают строки товаров. Проверка правки строки — та же `editAfter`, по которой движок решает, удалять ли строку.
- Без него: отмена меняла бы сумму сделки, у которой есть товары, или отказывала бы там, где строки добавил сам ключ.
- Требование: [Что сделать](../issues/15-key-undo-title-amount-names.md#что-сделать)
- Риски и пробелы test-ов: на каждую строку, созданную ключом, — отдельный запрос. Для тысяч строк за период скорость не измерялась.

## 4. Движок: чужая правка после первого изменения ключа

Code: `apps/api/src/history/undo/engine.ts:523-528` · key lines: 526, 527
```ts
  const conflicts = new Map<string, ConflictRow>()
  for (const row of later.rows) conflicts.set(`${row.entity_id}/${row.field}`, row)
  const conflictOf = (id: string, field: string): ConflictRow | undefined => {
    const row = conflicts.get(`${id}/${groupOf(field)}`)
    return row && (row.after_last || handler.inspected.has(field)) ? row : undefined
  }
```
- Что делает: отвечает, есть ли у поля чужая правка. У новых полей конфликт — любая чужая строка истории после первого изменения ключа. У прежних полей — только после последнего. Для суммы и валюты ищется правка любого из двух.
- Почему здесь: тикет называет `engine.ts` и правило решения 3. Строгое правило для правки между изменениями ключа решено без владельца, подтвердить.
- Без него: ключ сменил название, человек исправил, ключ сменил ещё раз — отмена вернула бы самое первое название, и правка человека пропала бы.
- Требование: [Что сделать](../issues/15-key-undo-title-amount-names.md#что-сделать)
- Риски и пробелы test-ов: у этапа, ответственного, архива и текста заметки прежнее поведение осталось: правка между двумя изменениями ключа там теряется.

## 5. Движок: сверка значения с историей

Code: `apps/api/src/history/undo/engine.ts:381-389` · key lines: 382, 384, 385
```ts
function fieldProblem(target: TargetField, state: UndoFieldState | undefined): FieldProblem | null {
  if (target.unknown || !state) return { reason: 'NOT_UNDOABLE' }
  // Значение записали мимо истории (синхронизация Pipedrive): тоже поздняя правка, автора нет.
  if (!isDeepStrictEqual(state.current, target.after)) return { reason: 'CHANGED_AFTER' }
  if (state.refusal !== undefined && !target.settled) {
    return { reason: 'REFUSED', detail: state.refusal }
  }
  return null
}
```
- Что делает: сравнивает значение в базе с последним значением, которое записал ключ. Не совпало — кто-то записал мимо истории, поле не трогается. Прежнего значения в истории нет — вернуть нечего. Отказ обработчика (строки товаров, негодное значение) — причина на поле.
- Почему здесь: синхронизация Pipedrive не пишет историю, поэтому одной проверки по истории мало. Правило решено без владельца, подтвердить.
- Без него: отмена затёрла бы значение, пришедшее из синхронизации, а у старых строк истории без прежнего значения записала бы пустое.
- Требование: [Что сделать](../issues/15-key-undo-title-amount-names.md#что-сделать)
- Риски и пробелы test-ов: автор такой правки неизвестен, в отчёте его нет. Проверено прямой записью в базу, а не настоящей синхронизацией.

## 6. Контакты порции блокируются раньше сделок

Code: `apps/api/src/history/undo/action.ts:210-223` · key lines: 213, 220, 221
```ts
async function lockContacts(trx: Transaction<Database>, keys: readonly string[]): Promise<void> {
  const ids = keys.flatMap((key) => {
    const ref = parseRecordKey(key)
    return ref?.entityType === 'contact' ? [ref.entityId] : []
  })
  if (ids.length === 0) return
  await trx
    .selectFrom('contact')
    .select('id')
    .where('id', 'in', ids)
    .orderBy('id')
    .forUpdate()
    .execute()
}
```
- Что делает: в начале порции блокирует строки её контактов по порядку id. Сделки блокируются позже, когда движок до них доходит.
- Почему здесь: отмена идёт от сделок к контактам, а слияние, корзина контакта и правка сделки берут контакт первым. Тикет меняет контакты и сделки в одной порции, поэтому порядок стал важен.
- Без него: отмена держала бы сделку и ждала контакт, а параллельное слияние — наоборот. База сняла бы одну из транзакций с ошибкой взаимной блокировки.
- Требование: [Что сделать](../issues/15-key-undo-title-amount-names.md#что-сделать)
- Риски и пробелы test-ов: тест держит контакт и ждёт сделку в одной параллельной транзакции. Настоящее слияние в нём не запускается.

## 7. Предпросмотр: значения только тому, кто видит запись

Code: `apps/api/src/history/preview.ts:16-23` · key lines: 17, 20, 21
```ts
  if (!changes) return counts
  const shown = changes.slice(0, UNDO_PREVIEW_FIELDS)
  const titles = await recordTitles(c, shown)
  const rows = shown.map((row) => {
    const title = titles.get(titleKey(row.entityType, row.entityId)) ?? null
    return { ...row, title, change: title === null ? null : row.change }
  })
  return { ...counts, changes: { total: changes.length, rows } }
```
- Что делает: добавляет к полям названия записей и убирает значения, если название смотрящему не выдано. Строк не больше 200, `total` — сколько всего.
- Почему здесь: названия выдаёт `titles.ts` по праву «смотреть» и охвату чтения. То же правило закрывает и значения. Предел в 200 строк решён без владельца, подтвердить.
- Без него: инициатор массовой операции с широким правом изменять и узким правом смотреть увидел бы названия чужих сделок.
- Требование: [Что сделать](../issues/15-key-undo-title-amount-names.md#что-сделать)
- Риски и пробелы test-ов: встроенные поля по ролям сейчас не скрываются. Скрытое поле проверено подставным обработчиком; настоящие скрытые поля придут с тикетом 16.

## 8. Окно отмены: «було — стане»

Code: `apps/web/src/routes/settings/history/undo-dialog.tsx:527-538` · key lines: 530, 532, 537
```tsx
function ChangeText({ change }: { change: UndoPreviewField['change'] }) {
  const { t } = useTranslation('history')
  const format = useFormat()
  if (change === null) return t('dialog.changeHidden')
  const text = (value: unknown) => {
    if (value === null || value === undefined || value === '') return t('dialog.emptyValue')
    return typeof value === 'number'
      ? format.formatNumber(value, { maximumFractionDigits: 2 })
      : `«${String(value)}»`
  }
  return t('dialog.change', { from: text(change.from), to: text(change.to) })
}
```
- Что делает: печатает прежнее и будущее значение поля. Числа — по настройкам формата, пустое — словом, закрытые значения — фразой без самих значений.
- Почему здесь: тикет называет `undo-dialog.tsx`. Строки предпросмотра и отчёта рисует один и тот же список.
- Без него: администратор подтверждал бы отмену, не видя, какие названия и суммы вернутся.
- Требование: [Что сделать](../issues/15-key-undo-title-amount-names.md#что-сделать)
- Риски и пробелы test-ов: на 375 px окно не снималось, снимки только 1440 px.

## 9. Что сознательно не меняли

Телефоны, email, свои поля, дата закрытия и организация остаются «Не скасовується» — это тикет 16. Правило конфликта прежних полей не менялось. Событий у названия, суммы и имён нет и при обычной правке, поэтому отмена их не добавляет. `titles.ts` не менялся: его правит PR #444.

## 10. Как проверено

`pnpm vitest run apps/api/src/history/key-undo/fields.test.ts --maxWorkers 1 --testTimeout 60000` — exit 0, 28 тестов, пять прогонов подряд. По одному файлу, exit 0: `key-undo.test.ts`, `undo.test.ts`, `registry.test.ts`, `undo-events.test.ts`, `history/routes.test.ts`, `history.test.ts`, `bulk-undo.test.ts`, `crm-history.acceptance.test.ts`, `api-keys-page.test.tsx`, `history-page.test.tsx`. `gate fast` — exit 0. 14 мутантов в копии дерева красные: среди них «без блокировки строк», «контакты порции не блокируются заранее», «правка между изменениями ключа — не конфликт», «сумма и валюта не связаны», «значения записи вне охвата раскрыты». Полный набор и e2e проверяет CI.

## Проверить себя

1. Ключ сменил только сумму сделки, потом человек сменил валюту. Что сделает отмена и почему?
   - Ответ: сумму не вернёт и покажет «змінено після операції» с этим человеком. Старая сумма в новой валюте — другие деньги, поэтому правка валюты — конфликт и для суммы.
   - Строки: `apps/api/src/history/undo/engine.ts:525-528`, `apps/api/src/history/key-undo/fields.ts:208`
2. Ключ добавил в сделку товар и сменил сумму. Вернётся ли сумма?
   - Ответ: да, если строку товара никто потом не менял: отмена удаляет её раньше, чем доходит до сделки. Если строку правил человек, она остаётся, и сумма пропускается с причиной.
   - Строки: `apps/api/src/history/key-undo/fields.ts:174-187`
3. Человек сменил название после предпросмотра, но до запуска отмены. Почему его правка не пропадёт?
   - Ответ: отмена не пользуется предпросмотром, а считает план заново. Строка сделки к этому времени заблокирована, поэтому между проверкой и записью её никто не изменит.
   - Строки: `apps/api/src/history/undo/engine.ts:530-542`, `apps/api/src/history/undo/engine.ts:436`
