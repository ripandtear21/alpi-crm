# Code story — crm-deals 22: Товары сделки: скидка, налог, примечание, дробное количество

Kind: pr · Epic: crm-deals · Ticket: 22 · PR: - · Language: ru

## 1. Что было не так

У товара в сделке было только целое количество и цена. 2,5 часа консультации превращались в 3, а скидку, налог и примечание из Pipedrive записать было некуда. Сумма по товарам расходилась с Pipedrive. Теперь эти поля есть в базе, в API и в карточке сделки. Сумму сделки товары по-прежнему сами не меняют.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)

## 2. Правило скидки суммой — одна строка

Code: `packages/shared/src/deal-lines.ts:21-26` · key lines: 26
```ts
/**
 * Правило скидки суммой. `line` — рабочее предположение: так считает Pipedrive по сообщению
 * https://devcommunity.pipedrive.com/t/7460, официальной формулы нет, проверит пробный прогон
 * (crm-pipedrive-sync/33). Менять — здесь: расчёт, границы скидки и описание API следуют за ним.
 */
export const AMOUNT_DISCOUNT_RULE: AmountDiscountRule = 'line'
```
- Что делает: задаёт, к чему относится скидка суммой: ко всей строке (`line`) или к каждой единице (`unit`).
- Почему здесь: пункт 2 тикета: официальной формулы у Pipedrive нет, скидка на всю строку — рабочее предположение. Его проверит пробный прогон, поэтому правило лежит в одном месте.
- Без него: смена правила потребовала бы правок на сервере, на экране и в описании API по отдельности.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)
- Риски и пробелы test-ов: само предположение числами Pipedrive ещё не подтверждено. Оба варианта расчёта — в `packages/shared/src/deal-lines.test.ts`.

## 3. Сумма строки

Code: `packages/shared/src/deal-lines.ts:118-139` · key lines: 123, 124, 128, 137
```ts
/** Цена × количество минус скидка — точно, до налога и округления. */
function discounted(line: LineAmounts, rule: AmountDiscountRule): Exact {
  const quantity = exact(line.quantity)
  const price = exact(line.unitPrice)
  const discount = exact(line.discount ?? 0)
  if (line.discountType === 'amount') {
    return rule === 'unit'
      ? times(minus(price, discount), quantity)
      : minus(times(price, quantity), discount)
  }
  return addPercent(times(price, quantity), { units: -discount.units, scale: discount.scale })
}

/** Сумма строки с копейками. `rule` передаёт только сверка вариантов (pipedrive-sync/probe.ts). */
export function lineTotal(
  line: LineAmounts,
  rule: AmountDiscountRule = AMOUNT_DISCOUNT_RULE,
): number {
  const net = discounted(line, rule)
  const total = line.taxMethod === 'exclusive' ? addPercent(net, exact(line.tax ?? 0)) : net
  return toNumber(rounded(total, 2), 2)
}
```
- Что делает: считает цену × количество, вычитает скидку, прибавляет налог только при способе «сверху» и один раз округляет до копейки. Числа внутри — целые `BigInt` со своей точностью.
- Почему здесь: пункт 2 тикета: одна функция в `@alpi/shared` на сервер и экран, порядок действий записан там же.
- Без него: двоичные дроби меняли бы копейки: 1,005 округлялось бы до 1,00, а не до 1,01.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)
- Риски и пробелы test-ов: трудные числа — в `packages/shared/src/deal-lines.test.ts`; совпадение с `numeric` PostgreSQL для обоих правил — в `apps/api/src/deals/line-total.test.ts`. Где Pipedrive округляет налог, неизвестно.

## 4. Сверка с Pipedrive берёт ту же функцию

Code: `apps/api/src/pipedrive-sync/probe.ts:1044-1069` · key lines: 1056
```ts
export function matchSum(item: Record<string, unknown>): { match: SumMatch; withTax: boolean } {
  const sum = numberOrNull(item.sum)
  if (sum === null) return { match: 'missing', withTax: false }
  const amounts = {
    unitPrice: numberOrNull(item.item_price) ?? 0,
    quantity: numberOrNull(item.quantity) ?? 1,
    discount: numberOrNull(item.discount) ?? 0,
    discountType: 'amount',
    tax: numberOrNull(item.tax) ?? 0,
  } as const
  const compare = (taxMethod: TaxMethod): SumMatch => {
    const same = (rule: AmountDiscountRule) => {
      const total = lineTotal({ ...amounts, taxMethod }, rule)
      return Math.abs(Math.round(sum * 100) - Math.round(total * 100)) <= 1
    }
    const line = same('line')
    const unit = same('unit')
    return line ? (unit ? 'both' : 'line') : unit ? 'unit' : 'none'
  }
  const match = compare('none')
  if (match !== 'none' || item.tax_method !== 'exclusive' || amounts.tax <= 0) {
    return { match, withTax: false }
  }
  const taxed = compare('exclusive')
  return { match: taxed, withTax: taxed !== 'none' }
}
```
- Что делает: сравнивает поле `sum` из Pipedrive с расчётом по обоим правилам, с налогом и без него.
- Почему здесь: тикет просит сверить расчёт с числами пробного прогона; второй формулы для этого нет.
- Без него: прогон подтверждал бы не ту формулу, по которой CRM считает деньги.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)
- Риски и пробелы test-ов: на настоящих данных прогон ещё не делали; на выдуманных — `apps/api/src/pipedrive-sync/probe.test.ts`.

## 5. База: новые столбцы

Code: `packages/db/migrations/0078_line_discount_tax_comment.ts:18-44` · key lines: 21, 22, 24, 28, 42
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table deal_product
      alter column quantity type numeric(13, 6),
      add column discount numeric(16, 4) not null default 0,
      add column discount_type text not null default 'percentage',
      add column tax numeric(7, 4) not null default 0,
      add column tax_method text not null default 'none',
      add column comment text,
      add constraint deal_product_discount_valid check (
        discount >= 0 and case discount_type
          when 'percentage' then discount <= 100
          when 'amount' then discount = round(discount, 2)
          else false
        end
      ),
      add constraint deal_product_tax_valid check (
        tax between 0 and 100 and tax_method in ('none', 'inclusive', 'exclusive')
      ),
      add constraint deal_product_comment_valid check (
        btrim(comment) <> '' and char_length(comment) <= 5000
      )
  `.execute(db)
  await sql`
    grant update (discount, discount_type, tax, tax_method, comment) on deal_product to alpi_app
  `.execute(db)
}
```
- Что делает: делает количество десятичным, добавляет скидку, налог и примечание с проверками и даёт роли приложения право их менять.
- Почему здесь: пункт 1 тикета; файл прежней миграции назван в тикете. Номер 0078, потому что 0075–0077 заняты.
- Без него: дробь и скидку негде было бы хранить.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)
- Риски и пробелы test-ов: предел «скидка не больше строки» база не проверяет, его держит API. Прежние суммы и отказ отката на каждом виде новых данных — в `packages/db/src/line-discount-tax-comment.test.ts`.

## 6. Границы скидки в API

Code: `apps/api/src/deals/lines.ts:131-143` · key lines: 139, 141, 142
```ts
/** Скидка строки, какой её запишет запрос: процент — до 100, сумма — с копейками и не больше строки. */
function checkDiscount(line: {
  quantity: number
  unitPrice: number
  discount: number
  discountType: DiscountType
}): Result<null> {
  if (line.discountType === 'percentage') {
    return line.discount <= 100 ? ok(null) : invalid('discount')
  }
  if (roundDecimal(line.discount, 2) !== line.discount) return invalid('discount')
  return discountFits(line) ? ok(null) : refuse(422, 'DISCOUNT_TOO_LARGE')
}
```
- Что делает: процент — не больше 100, сумма — с копейками и не больше строки; иначе отказ.
- Почему здесь: пункт 3 тикета. Код отказа `DISCOUNT_TOO_LARGE` — решение исполнителя, оно в «Результате».
- Без него: сумма строки могла бы стать отрицательной.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)
- Риски и пробелы test-ов: проверка идёт и при правке одного количества или цены: `apps/api/src/deals/line-terms.test.ts`.

## 7. Слияние сделок в разных валютах

Code: `apps/api/src/merge/deal-registry.ts:281-298` · key lines: 281, 287, 291
```ts
      const price = merged.currency === target ? null : line[PRICE_COLUMN[target]]
      return moved('deal_product', {
        itemId: line.id,
        value: {
          unitPrice: line.unit_price,
          convertedPrice: price,
          ...(price !== null && line.discount_type === 'amount' && Number(line.discount) !== 0
            ? {
                discount: {
                  before: line.discount,
                  after: rescaledDiscount(line.discount, line.unit_price, price),
                  quantity: line.quantity,
                },
              }
            : {}),
        } satisfies MovedLine,
      })
    })
```
- Что делает: когда цена строки переводится в валюту оставшейся сделки, скидка суммой меняется в той же доле. Прежнее значение запоминается для отката.
- Почему здесь: пункт 6 тикета: слияние переносит все поля строки, откат возвращает. Пересчёт в доле цены — решение исполнителя, оно в «Результате».
- Без него: скидка 100 UAH стала бы скидкой 100 EUR.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)
- Риски и пробелы test-ов: это решение о деньгах, владелец его не подтверждал. Пересчёт, откат и строка, которую правили после слияния, — в `apps/api/src/merge/deal-merge.test.ts`.

## 8. Откат слияния: когда строку вернуть нельзя

Code: `apps/api/src/merge/deal-registry.ts:243-264` · key lines: 250, 251, 253, 254, 256
```ts
function lineChangedSince(
  { unitPrice, convertedPrice, discount }: MovedLine,
  line: Pick<
    Selectable<Database['deal_product']>,
    'quantity' | 'unit_price' | 'discount' | 'discount_type'
  >,
): boolean {
  if (convertedPrice === null) return false
  if (Number(line.unit_price) !== Number(convertedPrice)) return true
  const current = line.discount_type === 'amount' ? Number(line.discount) : 0
  if (discount === undefined) return current !== 0
  if (line.discount_type !== 'amount' || current !== discount.after) return true
  return (
    Number(line.quantity) !== Number(discount.quantity) &&
    !discountFits({
      quantity: line.quantity,
      unitPrice,
      discount: discount.before,
      discountType: 'amount',
    })
  )
}
```
- Что делает: если слияние пересчитало цену, проверяет, не поменяли ли после него цену, скидку суммой или количество. Поменяли так, что прежние цена и скидка строке не подходят, — строка остаётся в сделке и попадает в отчёт отката.
- Почему здесь: пункт 6 тикета: откат возвращает поля строки; прежнее правило «изменённое после слияния не трогаем» распространено на скидку.
- Без него: строка 1 × 10 EUR со скидкой 9 EUR после отката стала бы 1 USD − 9 USD, то есть −8.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)
- Риски и пробелы test-ов: скидка, поставленная после слияния, смена процента на сумму, запись слияния до скидок и новое количество — в `apps/api/src/merge/deal-merge.test.ts`. Если слияние цену не меняло, строка возвращается с правками, как и раньше.

## 9. Экран: что отправить и что не так

Code: `apps/web/src/components/deal-products/deal-products.tsx:204-215` · key lines: 213, 214
```tsx
  const values: LineValues = {
    quantity,
    unitPrice,
    discount,
    discountType: draft.discountType,
    tax,
    taxMethod: draft.taxMethod,
    comment: draft.comment.trim() || null,
  }
  const samePrice = LINE_DISCOUNT_FIELDS.every((key) => values[key] === line[key])
  return samePrice || discountFits(values) ? { values } : { problem: 'discountTooLarge' }
}
```
- Что делает: собирает значения из полей и проверяет скидку той же функцией, что и сервер. Если количество, цена и скидка не менялись, скидка не проверяется.
- Почему здесь: пункт 8 тикета; файл назван в тикете.
- Без него: у строки, где скидка больше суммы после переноса, нельзя было бы поправить примечание.
- Требование: [Что сделать](../issues/22-line-discount-tax-comment.md#что-сделать)
- Риски и пробелы test-ов: сообщения и такой случай — в `apps/web/src/components/deal-products/deal-products.test.tsx`; вид — на снимках `.scratch/crm-deals/evidence/22-*.png`.

## 10. Что сознательно не меняли

Сумма сделки сама не пересчитывается. Загрузка из Pipedrive, как и раньше, округляет количество вверх, а скидку кладёт в служебную таблицу: перенос — crm-pipedrive-sync/36. Отрицательных цен нет. Правка строки ключом API отменой изменений ключа по-прежнему не возвращается.
- Требование: [Что не менять](../issues/22-line-discount-tax-comment.md#что-не-менять)

## 11. Как проверено

- `pnpm vitest run` по файлам тестов из шагов выше — код 0.
- `gate fast` (lint и проверка типов) — код 0.
- Тринадцать намеренных поломок новых правил — каждую поймал тест.
- Миграция на 600 тысячах выдуманных строк — от 2 до 6 секунд.
- Полный набор тестов и e2e выполняет CI.

## Проверить себя

1. Пробный прогон показал, что скидка суммой относится к единице. Что изменится после правки одной строки, а что упадёт?
   - Ответ: изменятся расчёт на сервере и экране, предел скидки и описание API. Упадут тесты с готовыми числами для действующего правила: так смена денег не пройдёт незаметно.
   - Строки: `packages/shared/src/deal-lines.ts:21-26`, `packages/shared/src/deal-lines.ts:118-139`
2. Менеджер уменьшил количество, а скидку суммой не трогал. Почему может прийти отказ?
   - Ответ: скидка могла стать больше новой суммы строки. Проверяется итоговая строка, а не только присланные поля.
   - Строки: `apps/api/src/deals/lines.ts:242-253`
3. Почему у налога «в цене» сумма строки не меняется, хотя ставка сохранена?
   - Ответ: налог уже внутри цены. Прибавляется он только при способе «сверху».
   - Строки: `packages/shared/src/deal-lines.ts:132-139`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> PR #487, узкая перепроверка головы e96d8abc: все пункты первого круга закрыты, отмена слияния в разных валютах не оставляет строку со скидкой больше её суммы.
>
> Act on: none
> CI: прогон 51521716650 на e96d8abc — зелёный.
>
> Could not verify: формула скидки суммой в Pipedrive — ждёт чисел пробного прогона; вид после правки CSS в браузере
> Consider: none
> Noted: миграция 0078 на 600 тыс. строк закрывает таблицу товаров на 2–6 с
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 231313
