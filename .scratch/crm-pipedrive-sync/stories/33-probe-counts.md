# Code story — crm-pipedrive-sync 33: Пробный прогон Pipedrive: сколько записей CRM переносит с изменениями

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 33 · PR: - · Language: ru

## 1. Что было не так

Загрузка переносит часть записей не один к одному: скидка в цену строки не входит, отрицательная цена становится нулём, у сделки остаются первые 20 меток, результат и важность задачи теряются. Владелец запустит пробный прогон на настоящих данных один раз, а отчёт не говорил, сколько таких записей. И не было видно, как Pipedrive считает скидку деньгами: на всю строку или на единицу.
- Требование: [Что сделать](../issues/33-probe-counts.md#что-сделать)

## 2. Строку товара судит сама загрузка

Code: `apps/api/src/pipedrive-sync/probe.ts:903-923` · key lines: 906, 908, 911, 916
```ts
function countLine(stat: DealLineStat, dealId: number, item: Rec): void {
  let unmapped: Rec
  try {
    unmapped = toDealProduct(item).unmapped
  } catch {
    stat.unreadable++
    return
  }
  const price = numberOrNull(unmapped.item_price)
  if (price !== null && price < 0) {
    stat.negativePrice.lines++
    stat.negativePrice.deals.add(dealId)
  }
  if (unmapped.discount === undefined || unmapped.discount_type !== 'amount') return
  stat.amountDiscount.lines++
  stat.amountDiscount.deals.add(dealId)
  const { match, withTax } = matchSum(item)
  stat.sums[match]++
  if (withTax) stat.withTax++
  if (match === 'none' && unmapped.tax !== undefined) stat.noneTaxed++
}
```

- Что делает: отдаёт строку той же функции, которой её разбирает загрузка. Что она отложила как «не легло в CRM», то прогон и считает. Строка, которую загрузка не разберёт, прогон не роняет, а идёт в отдельное число.
- Почему здесь: `probe.ts` назван в тикете, и там же сказано, что второй копии правил быть не должно.
- Без него: прогон и загрузка со временем разошлись бы. Например, цену −0,001 загрузка округляет до нуля, а своё правило назвало бы её отрицательной.
- Требование: [Что сделать, п. 1](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: `probe.test.ts` проверяет скидку суммой и процентом, цену −0,001, строку не той формы и товары удалённой сделки. Скидки на всю сделку прогон не видит: Pipedrive отдаёт их отдельным дорогим запросом.

## 3. Сверка суммы строки

Code: `apps/api/src/pipedrive-sync/probe.ts:931-947` · key lines: 932, 938, 939, 940, 945, 946
```ts
  const sum = numberOrNull(item.sum)
  if (sum === null) return { match: 'missing', withTax: false }
  const price = numberOrNull(item.item_price) ?? 0
  const quantity = numberOrNull(item.quantity) ?? 1
  const discount = numberOrNull(item.discount) ?? 0
  const compare = (factor: number): SumMatch => {
    const same = (value: number) =>
      Math.abs(Math.round(sum * 100) - Math.round(value * factor * 100)) <= 1
    const line = same(price * quantity - discount)
    const unit = same((price - discount) * quantity)
    return line ? (unit ? 'both' : 'line') : unit ? 'unit' : 'none'
  }
  const match = compare(1)
  const tax = item.tax_method === 'exclusive' ? (numberOrNull(item.tax) ?? 0) : 0
  if (match !== 'none' || tax <= 0) return { match, withTax: false }
  const taxed = compare(1 + tax / 100)
  return { match: taxed, withTax: taxed !== 'none' }
```

- Что делает: сравнивает `sum` из ответа Pipedrive с двумя вариантами, с точностью до копейки. Не сошлось, а налог стоит сверх цены — сравнивает ещё раз, прибавив налог, и помечает такую строку.
- Почему здесь: формулы в документации Pipedrive нет, и входит ли налог в `sum`, там не сказано — это записано в «Результате» тикета.
- Без него: скидку пришлось бы переносить по догадке. Строка без `sum` попала бы в «сошлось» или в «не сошлось», хотя сверять её не с чем.
- Требование: [Что сделать, п. 2](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют все пять исходов, копейку и две копейки, налог внутри цены и сверх неё. Настоящих строк никто не видел: если Pipedrive вычитает скидку после налога или умножает регулярный платёж, строка попадёт в «ни с одним».

## 4. Результат, важность и язык задачи

Code: `apps/api/src/pipedrive-sync/probe.ts:720-730` · key lines: 721, 722, 724, 728, 729
```ts
        variants.read++
        if (a.outcome === undefined) variants.outcomeMissing++
        if (!loadsTaskField('outcome')) countVariant(variants.outcome, a.outcome, outcomeOptions)
        if (a.priority === undefined) variants.priorityMissing++
        if (toTaskPriority(a.priority) === null) {
          countVariant(variants.priority, a.priority, priorityOptions)
        }
        for (const { code, custom, options, stat: language } of languages) {
          if (loadsTaskField(custom ? 'custom_fields' : code)) continue
          countVariant(language, custom ? rec(a.custom_fields)[code] : a[code], options)
        }
```

- Что делает: на тех же страницах задач считает результат, важность и поле языка по вариантам. `loadsTaskField` спрашивает у схемы загрузки, читает ли она поле: не читает — CRM не знает ни одного варианта. Важность загрузка читает, но понимает только `low`, `medium`, `high`; это решает её же функция `toTaskPriority`.
- Почему здесь: тикет просит брать «знает» из кода загрузки. Своего поля языка у задач Pipedrive нет, поэтому поле ищется по слову в названии — так записано в «Результате».
- Без него: владелец не узнал бы, что результаты и важность задач пропадут: `load` об этом не сообщает.
- Требование: [Что сделать, п. 1 и 4](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют вариант из справочника, важность словом, чужой номер, свободный текст с именем, поле, которого Pipedrive не прислал, и непрочитанный справочник. Поле языка с другим словом в названии прогон не узнает и напишет, что такого поля нет.

## 5. Каждая сделка спрашивается один раз

Code: `apps/api/src/pipedrive-sync/probe.ts:561-576` · key lines: 567, 571, 574
```ts
  async function readLines(
    ids: number[],
    each: (dealId: number, item: Rec) => void = () => {},
  ): Promise<void> {
    for (let i = 0; i < ids.length; i += DEAL_PRODUCTS_BATCH) {
      const batch = ids.slice(i, i + DEAL_PRODUCTS_BATCH)
      const items = await readCursor(client, DEAL_PRODUCTS_PATH, { deal_ids: batch.join(',') })
      for (const item of items) {
        const dealId = id(item.deal_id)
        if (dealId === null) continue
        if (unreadLines.has(dealId)) countLine(lines, dealId, item)
        each(dealId, item)
      }
      for (const dealId of batch) if (unreadLines.delete(dealId)) lines.dealsRead++
    }
  }
```

- Что делает: читает товары пачками по 100 сделок. Пачка считается, когда прочитана целиком; сделка уходит из списка непрочитанных. Прежний шаг «товары сделок с пакетом» идёт через ту же функцию, и его сделки второй раз не запрашиваются.
- Почему здесь: тикет просит использовать уже скачанные страницы. Остальные сделки читаются перед заметками, потому что список заметок по оценке самый дорогой.
- Без него: товары сделок с пакетом оплачивались бы дважды, а их строки вошли бы в счёт два раза.
- Требование: [Что сделать, п. 3](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет, что 154 сделки спрошены по одному разу и не больше 100 за запрос. Время на настоящем объёме не измерено.

## 6. Предел расхода — настоящий

Code: `apps/api/src/pipedrive-sync/probe.ts:68-75` · key lines: 69, 70
```ts
const REQUEST_COST: Readonly<Record<string, number>> = {
  '/api/v2/deals/archived': 50,
  [DEAL_PRODUCTS_PATH]: 20,
  '/api/v2/dealFields': 20,
  '/api/v2/personFields': 20,
  '/api/v2/organizationFields': 20,
  [TASK_FIELDS_PATH]: 20,
}
```

- Что делает: задаёт прогону цены запросов из описания API Pipedrive. Клиент получил необязательную настройку `weight`; без неё он считает как раньше.
- Почему здесь: общий вес клиента считает эти запросы по 10 токенов. Для всех его не меняли: клиент общий с загрузкой, историей и файлами, а загрузку тикет трогать запрещает.
- Без него: прогон с пределом 100 000 мог бы потратить больше и не заметить этого — на верхней оценке объёма на 40 тыс. токенов.
- Требование: [Сколько это стоит](../issues/33-probe-counts.md#сколько-это-стоит)
- Риски и пробелы test-ов: тест сверяет расход всего прогона на поддельных данных — 510 токенов. Цены прочитаны 2026-12-23; Pipedrive может их поменять. Предела по умолчанию на полном объёме может не хватить (38–203 тыс. токенов), поэтому инструкция до команды велит `--max-tokens 300000`.

## 7. Неполное число — не ноль

Code: `apps/api/src/pipedrive-sync/probe.ts:1245-1248` · key lines: 1246, 1247
```ts
function atLeast(n: number, complete: boolean): string {
  if (complete) return String(n)
  return n > 0 ? `не меньше ${n}` : 'неизвестно'
}
```

- Что делает: если прочитано не всё, найденное названо «не меньше N», а отсутствие находок — «неизвестно». Рядом стоит, у скольких сделок товары прочитаны.
- Почему здесь: это прямое требование тикета.
- Без него: прогон, оборванный на пределе, сказал бы «отрицательных цен 0», и по этому нулю решили бы, что проблемы нет.
- Требование: [Что сделать, п. 3](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: предел обрывает прогон на товарах и на второй странице задач; отдельно — до сделок. Обрыв посреди списка сделок даёт «не посчитано» для меток, как и для остальных чисел о сделках.

## 8. Что сознательно не меняли

Загрузка переносит всё как раньше: из неё только вынесены наружу правила, которые нужны прогону. Новых ограничений и миграций нет. Важность задач загрузка по-прежнему теряет молча: это находка в «Результате» тикета. Скидки на всю сделку не считаются.
- Требование: [Результат](../issues/33-probe-counts.md#результат)

## 9. Как проверено

- `gate fast` (lint и typecheck) — exit 0.
- `pnpm vitest run` по файлам `probe`, `pipedrive-filters/client`, `deal-products`, `labels`, `tasks`, `cli/pipedrive-sync`, `cli/local-stand` — exit 0, 189 тестов.
- Одиннадцать поломок по одной, каждую нашёл тест: понятная загрузке важность, не присланная важность, предел страниц, удалённая сделка, граница 20 меток, цена запроса, неполное как ноль, скидка процентом, повторный счёт сделки, налог, свободный текст в варианте.
- Настоящий Pipedrive не запрашивался.
- Требование: [Done when](../issues/33-probe-counts.md#done-when)

## Проверить себя

1. Почему строка с количеством 1 не помогает понять, как Pipedrive считает скидку?
   - Ответ: Оба варианта дают одно число, и она попадает в «с обоими».
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:939-941`
2. Прогон остановился на пределе, отрицательных цен среди прочитанного нет. Что будет в отчёте и почему не 0?
   - Ответ: «Неизвестно»: товары прочитаны не у всех сделок, и ноль обещал бы то, чего никто не проверял.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:1246-1247`
3. Загрузка начнёт переносить цену со скидкой. Почему число строк в прогоне изменится само?
   - Ответ: Прогон считает то, что загрузка отложила как не перенесённое; перестанет откладывать скидку — перестанет и считать.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:906-916`
