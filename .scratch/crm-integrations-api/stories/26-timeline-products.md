# Code story — crm-integrations-api 26: Лента сделки: изменение товаров показано словами, а не «[object Object]»

Kind: pr · Epic: crm-integrations-api · Ticket: 26 · PR: - · Language: ru

## 1. Что было не так

Когда в сделке меняют товары, API пишет в историю поле `products`: весь список строк до и весь список после. Лента этого поля не знала и печатала значения через `String()`, поэтому человек видел «products: [object Object] → [object Object]».
- Требование: [Что сделать](../issues/26-timeline-products.md#что-сделать)

## 2. Разница двух списков

Code: `apps/web/src/routes/deals/$dealId/deal-products-change.tsx:55-70` · key lines: 56, 62
```tsx
function diffLines(before: Line[], after: Line[]): LineChange[] {
  const old = new Map(before.map((line) => [line.key, line]))
  const kept = new Set(after.map((line) => line.key))
  const added = after.filter((line) => !old.has(line.key))
  const removed = before.filter((line) => !kept.has(line.key))
  const changed = after.flatMap((line): LineChange[] => {
    const was = old.get(line.key)
    if (!was || (was.quantity === line.quantity && was.unitPrice === line.unitPrice)) return []
    return [{ kind: 'changed', before: was, after: line }]
  })
  return [
    ...added.map((line): LineChange => ({ kind: 'added', before: null, after: line })),
    ...removed.map((line): LineChange => ({ kind: 'removed', before: line, after: null })),
    ...changed,
  ]
}
```
- Что делает: сравнивает списки по ключу строки (её id) и возвращает добавленные, убранные и изменённые строки. Изменённой считается строка, у которой другое количество или цена.
- Почему здесь: тикет просит показывать только изменившиеся строки, а API истории без нужды не менять. Поэтому разница считается в клиенте.
- Без него: пришлось бы печатать оба списка целиком, и большой список ломал бы ленту.
- Требование: [Что сделать](../issues/26-timeline-products.md#что-сделать)
- Риски и пробелы test-ов: если строки различаются только другим полем (например, итогом), лента пишет «рядки не змінилися»; это закрыто тестом.

## 3. Длинный список: пять строк и «ще N»

Code: `apps/web/src/routes/deals/$dealId/deal-products-change.tsx:188-195` · key lines: 189, 192
```tsx
      <ul className="timeline__change-list">
        {shown.map((change) => (
          <li key={`${change.kind}-${(change.after ?? change.before)?.key}`}>{describe(change)}</li>
        ))}
        {changes.length > SHOWN && (
          <li>{t('changes.products.more', { n: changes.length - SHOWN })}</li>
        )}
      </ul>
```
- Что делает: несколько изменений показывает списком, не больше пяти строк, остальные — числом. Одно изменение выше в этой же функции выводится в одну строку с подписью поля.
- Почему здесь: «первые и „ще N“» требует тикет; почему именно пять, владелец не решал, в «Результате» это вынесено на подтверждение.
- Без него: слияние сделок с десятками товаров давало бы запись во весь экран.
- Требование: [Что сделать](../issues/26-timeline-products.md#что-сделать)
- Риски и пробелы test-ов: раскрыть скрытые строки нельзя. Вид длинного списка проверен на снимке с подставленной записью, а не настоящим слиянием.

## 4. Валюта до и после изменения

Code: `apps/web/src/routes/deals/$dealId/deal-changes.tsx:174-191` · key lines: 179, 184, 187, 188
```tsx
export function currenciesAt(
  item: TimelineItem,
  items: readonly TimelineItem[],
  current: string | null,
): ChangeCurrencies {
  if (item.change && mergedFrom(item.change) !== null) return { before: null, after: null }
  let before = current
  let after = current
  for (const { occurredAt, change } of items) {
    // Записи — новые сверху, время — ISO в UTC: строки сравниваются как время.
    if (occurredAt < item.occurredAt) break
    if (change?.field !== 'currency' || mergedFrom(change) !== null) continue
    if (typeof change.before !== 'string') continue
    before = change.before
    if (occurredAt > item.occurredAt) after = change.before
  }
  return { before, after }
}
```
- Что делает: идёт от нынешней валюты сделки назад по сменам валюты и находит ту, что была при изменении товаров. Смена с тем же временем — часть того же действия (слияние или его откат): она отделяет валюту цен «было» от валюты цен «стало». У изменения слитой сделки обе — `null`, и цена показывается без знака валюты.
- Почему здесь: в истории у цены валюты нет, а тикет просит цену с валютой сделки. Лента грузится от новых записей к старым, поэтому все более новые смены валюты уже загружены.
- Без него: после смены валюты сделки старая запись «100 ₴» читалась бы как «100 €», хотя цены строк не пересчитываются. А откат слияния, вернувший сделку из USD в EUR, показал бы убранный товар по 15 € вместо 15 $.
- Требование: [Что сделать](../issues/26-timeline-products.md#что-сделать)
- Риски и пробелы test-ов: если запись о валюте с тем же временем попала на следующую, ещё не загруженную страницу ленты, цены «было» до нажатия «Показати ще» стоят в новой валюте; теста на это нет.

## 5. Незнакомое поле с объектом

Code: `apps/web/src/components/timeline/raw-value.ts:9-20` · key lines: 11, 13, 19
```ts
function plain(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (Array.isArray(value)) return value.map(plain).join(value.some(isObject) ? '; ' : ', ') || '—'
  if (!isObject(value)) return String(value)
  const parts = Object.entries(value).map(([key, item]) => `${key}: ${plain(item)}`)
  return parts.join(', ') || '—'
}

export function rawValue(value: unknown): string {
  const text = plain(value)
  return isObject(value) && text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text
}
```
- Что делает: список выводит через запятую, объект — парами «ключ: значение», пустое — прочерком. Объект или список длиннее 200 знаков обрезается, обычная строка — нет.
- Почему здесь: одну функцию берут и общая лента (`timeline.tsx`), и лента сделки (`deal-changes.tsx`): раньше `String()` стоял в обеих.
- Без него: следующее поле с объектом снова дало бы «[object Object]».
- Требование: [Done when](../issues/26-timeline-products.md#done-when)
- Риски и пробелы test-ов: ключи объекта остаются именами API, перевода у них нет.

## 6. Что сознательно не меняли

- API истории и `packages/shared`: в записи уже есть id строки, название, количество и цена.
- Отчёт отката в «Історії операцій»: он показывает только название поля, без значений.

## 7. Как проверено

Новые тесты красные до правки. Тесты ленты, пользовательских полей, переводов и карточек сделки, контакта и организации — exit 0 (302 теста); новые прогнаны пять раз. Восемь мутантов в копии дерева красные. `gate fast` — exit 0.

После ревью добавлены тесты на слияние со сменой валюты и его откат и на десять email контакта; оба красные до правки. Изменённые файлы тестов прогнаны по одному, новые тесты — пять раз, exit 0.

На локальном стенде e2e с данными сида товар добавлен, изменён и убран через интерфейс, запись в ленте снята в светлой и тёмной теме.

## Проверить себя

1. Почему строки сопоставляются по id строки, а не по товару?
   - Ответ: один товар может стоять в сделке двумя строками с разным количеством или ценой. По товару они слились бы, и лента показала бы изменение, которого не было.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-products-change.tsx:55-64`
2. Сделку перевели из гривны в евро. В какой валюте лента покажет цену товара, добавленного до этого?
   - Ответ: в гривне. От нынешней валюты функция идёт назад и берёт значение «до» у каждой более новой смены валюты.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-changes.tsx:180-190`

## 8. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-integrations-api/26, проверена голова aa7c3195.
> - Изменение товаров в ленте сделки показано словами: что добавлено, убрано, изменено, с количеством и ценой в валюте сделки на тот момент. «[object Object]» нет и у незнакомых полей.
> - Замечания прошлого отказа исправлены: после отката слияния цена стоит в прежней валюте; список email не обрезается.
> - Скриншоты в светлой и тёмной теме, 1440 и 390 px, читаются.
>
> Проверено: `deal-changes` — 0 (25), `timeline` — 0 (6), тесты тикета в `deal-card-page` — 0, story-check — 0; за два круга шесть мутантов красные.
>
> CI: прогон 51060232364 на a765c717 — зелёный.
>
> Could not verify: откат слияния в браузере не смотрели, только тестами.
> Consider:
> - [low] `apps/web/src/routes/deals/$dealId/deal-changes.tsx:187` — две смены валюты с одним временем путаются; в CRM такого пути нет.
> Noted: если смена валюты попала на следующую страницу ленты, цена «было» стоит в новой валюте до нажатия «Показати ще» — записано в Code story.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 291700
