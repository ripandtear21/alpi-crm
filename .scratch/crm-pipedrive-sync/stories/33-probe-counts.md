# Code story — crm-pipedrive-sync 33: Пробный прогон Pipedrive: сколько записей CRM переносит с изменениями

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 33 · PR: - · Language: ru

## 1. Что было не так

Загрузка переносит часть записей не один к одному: скидка в цену строки не входит, отрицательная цена становится нулём, у сделки остаются первые 20 меток, результат и важность задачи теряются. Владелец запустит пробный прогон на настоящих данных один раз, а отчёт не говорил, сколько таких записей. И не было видно, как Pipedrive считает скидку деньгами: на всю строку или на единицу.
- Требование: [Что сделать](../issues/33-probe-counts.md#что-сделать)

## 2. Строку товара судит сама загрузка

Code: `apps/api/src/pipedrive-sync/probe.ts:965-985` · key lines: 968, 970, 973, 978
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

Code: `apps/api/src/pipedrive-sync/probe.ts:993-1009` · key lines: 994, 1000, 1001, 1002, 1007, 1008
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
- Риски и пробелы test-ов: тесты проверяют все пять исходов, копейку и две копейки, дробное количество, налог внутри цены и сверх неё. Настоящих строк никто не видел: если Pipedrive вычитает скидку после налога или умножает регулярный платёж, строка попадёт в «ни с одним».

## 4. Результат, важность и язык задачи

Code: `apps/api/src/pipedrive-sync/probe.ts:772-783` · key lines: 773, 774, 778, 780, 782
```ts
        variants.read++
        if (!loadsTaskField('outcome')) countVariant(variants.outcome, a.outcome, outcomeOptions)
        if (toTaskPriority(a.priority) === null) {
          countVariant(variants.priority, a.priority, priorityOptions)
        }
        for (const { code, custom, options, stat: language } of languages) {
          if (loadsTaskField(custom ? 'custom_fields' : code)) continue
          // `custom_fields` без этого ключа — значения нет; `custom_fields` нет — неизвестно.
          const noAnswer = (custom ? a.custom_fields : a[code]) === undefined
          const value = custom ? rec(a.custom_fields)[code] : a[code]
          countVariant(language, noAnswer ? undefined : (value ?? null), options)
        }
```

- Что делает: на тех же страницах задач считает результат, важность и поле языка по вариантам. `loadsTaskField` спрашивает у схемы загрузки, читает ли она поле: не читает — CRM не знает ни одного варианта. Важность загрузка читает, но понимает только `low`, `medium`, `high`; это решает её же функция `toTaskPriority`. Поля в ответе нет совсем — задача считается отдельно, и число становится неполным.
- Почему здесь: тикет просит брать «знает» из кода загрузки. Своего поля языка у задач Pipedrive нет, поэтому поле ищется по слову в названии — так записано в «Результате».
- Без него: владелец не узнал бы, что результаты и важность задач пропадут: `load` об этом не сообщает.
- Требование: [Что сделать, п. 1 и 4](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют вариант из справочника, важность словом, чужой номер, свободный текст с именем, поле, которого Pipedrive не прислал, и непрочитанный справочник. Поле языка с другим словом в названии прогон не узнает и напишет, что поля с такими словами не нашёл.

## 5. Каждая сделка спрашивается один раз, а пустой ответ — не ноль

Code: `apps/api/src/pipedrive-sync/probe.ts:606-626` · key lines: 608, 612, 617, 623
```ts
    for (let i = 0; i < ids.length; i += DEAL_PRODUCTS_BATCH) {
      const batch = ids.slice(i, i + DEAL_PRODUCTS_BATCH)
      const items = await readCursor(client, DEAL_PRODUCTS_PATH, { deal_ids: batch.join(',') })
      const answered = new Set<number>()
      for (const item of items) {
        const dealId = id(item.deal_id)
        if (dealId === null) {
          lines.unreadable++
          continue
        }
        answered.add(dealId)
        if (unreadLines.has(dealId)) countLine(lines, dealId, item)
        each(dealId, item)
      }
      for (const dealId of batch) {
        const hasProducts = unreadLines.get(dealId)
        if (!unreadLines.delete(dealId)) continue
        if (hasProducts && !answered.has(dealId)) lines.dealsSilent++
        else lines.dealsRead++
      }
    }
```

- Что делает: читает товары пачками по 100 сделок. Пачка считается, когда прочитана целиком; сделка уходит из списка непрочитанных. Счётчик говорит, что товары у сделки есть, а строк не пришло — сделка не прочитана, и числа о строках неполные. Прежний шаг «товары сделок с пакетом» идёт через ту же функцию, и его сделки второй раз не запрашиваются.
- Почему здесь: тикет просит использовать уже скачанные страницы. Остальные сделки читаются перед заметками, потому что список заметок по оценке самый дорогой.
- Без него: товары сделок с пакетом оплачивались бы дважды, а их строки вошли бы в счёт два раза. Пустой ответ Pipedrive стал бы «скидок 0».
- Требование: [Что сделать, п. 3](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет, что 154 сделки спрошены по одному разу и не больше 100 за запрос; отдельно — пустой ответ, ответ без одной сделки и строку без `deal_id`. Пришла только часть строк сделки — прогон этого не заметит: со счётчиком он сверяет «есть или нет», а не число.

## 6. Предел расхода — настоящий

Code: `apps/api/src/pipedrive-sync/probe.ts:73-80` · key lines: 74, 75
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

Code: `apps/api/src/pipedrive-sync/probe.ts:1315-1331` · key lines: 1316, 1317, 1327, 1328, 1329
```ts
function atLeast(n: number, complete: boolean): string {
  if (complete) return String(n)
  return n > 0 ? `не меньше ${n}` : 'неизвестно'
}

/**
 * Чего в отчёте нет: непрошедшие шаги, шаг остановки и всё после него, сделки без строк товаров.
 * Пусто — посчитано всё, что прогон спросил. Полей, которых Pipedrive не прислал у записей
 * (`products_count`, `outcome`), здесь нет: повтор их не вернёт, и числа о них сами пишут
 * «не посчитано» или «неизвестно».
 */
export function probeGaps(result: ProbeResult): string[] {
  const gaps = result.skipped.map((s) => s.stage)
  if (result.lines?.dealsSilent) gaps.push(`строки товаров (сделок: ${result.lines.dealsSilent})`)
  if (result.stopped) gaps.push(result.step ? `«${result.step}» и все шаги после` : 'всё')
  return gaps
}
```

- Что делает: если прочитано не всё, найденное названо «не меньше N», а отсутствие находок — «неизвестно». `probeGaps` собирает, чего в отчёте нет. Из неё строится первая строка итога и отчёта, и по ней же команда выходит с кодом 1.
- Почему здесь: это прямое требование тикета: прогон запускают один раз.
- Без него: прогон, оборванный на пределе, сказал бы «отрицательных цен 0», и по этому нулю решили бы, что проблемы нет. Отчёт без заметок закончился бы кодом 0.
- Требование: [Что сделать, п. 3 и 7](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: предел обрывает прогон на товарах и на второй странице задач; отдельно — до сделок. Обрыв посреди списка сделок даёт «не посчитано» для всех чисел о сделках. Поле, которого Pipedrive не прислал, код выхода не меняет.

## 8. Короткий сбой прогон пережидает

Code: `apps/api/src/pipedrive-filters/client.ts:469-480` · key lines: 471, 477, 478
```ts
    for (let failures = 0; ; failures++) {
      try {
        return await requestOnce(path, query, kind)
      } catch (error) {
        const passing =
          error instanceof PipedriveBrokenAnswer ||
          error instanceof PipedriveUnavailable ||
          error instanceof PipedriveTimeout
        if (!passing || failures >= (options.retryFailures ?? 0)) throw error
        await sleep(PIPEDRIVE_FAILURE_WAIT_MS * 2 ** failures)
      }
    }
```

- Что делает: повторяет запрос после `5xx`, таймаута, обрыва сети и оборванного ответа — с паузой, которая каждый раз вдвое дольше. Повтор проходит через тот же счётчик расхода.
- Почему здесь: запросы шлёт клиент, и только он может посчитать повтор в расход. Клиент общий, поэтому повторы включает настройка `retryFailures`, а задаёт её один прогон.
- Без него: один ответ `500` на сотой странице стоил бы целого раздела отчёта, а продолжить с места остановки прогон не умеет.
- Требование: [Что сделать, п. 7](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют три вида сбоя, конец повторов, `404` без повтора и то, что без настройки запрос один. Сбой дольше полуминуты прогон не переждёт.

## 9. Обрыв не уносит посчитанного

Code: `apps/api/src/pipedrive-sync/probe.ts:345-350` · key lines: 347, 349
```ts
  const begin = async (step: string) => {
    log(`Шаг: ${step}`)
    result.step = step
    const stopped = 'прогон оборвался или ещё идёт'
    await options.save?.({ ...result, ...measure(), stopped })
  }
```

- Что делает: перед каждым шагом отдаёт команде посчитанное, уже помеченное неполным. Команда пишет его в `probe-<дата>.partial.md`, а в конце файл удаляет.
- Почему здесь: нехватку памяти и выключение компьютера перехватить нельзя, поэтому записать надо заранее. Шагов 16, отчёт маленький, стоит это ничего.
- Без него: десятки минут чтения и токены пропали бы вместе с процессом.
- Требование: [Что сделать, п. 7](../issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: тест читает файл, пока прогон идёт, и проверяет, что в нём нет имён. Числа шага, который шёл в момент обрыва, пропадают. Настоящую нехватку памяти тест не вызывает; замер памяти — в «Результате» тикета.

## 10. Что сознательно не меняли

Загрузка переносит всё как раньше: из неё только вынесены наружу правила, которые нужны прогону. Новых ограничений и миграций нет. Важность задач загрузка по-прежнему теряет молча: это находка в «Результате» тикета. Скидки на всю сделку не считаются. Повторы после сбоя у загрузки, опроса и истории не появились.
- Требование: [Результат](../issues/33-probe-counts.md#результат)

## 11. Как проверено

- `gate fast` (lint и typecheck) — exit 0.
- `pnpm vitest run` по файлам `probe`, `probe-incomplete`, `pipedrive-filters/client`, `deal-products`, `labels`, `tasks`, `poll`, `history`, `files`, `cli/pipedrive-sync`, `cli/local-stand` — exit 0, 294 теста.
- 27 поломок по одной, каждую нашёл тест. Среди них: пустой ответ о товарах как ноль, сбой без повтора, повтор у всех команд, `429` без остановки, код 0 при непосчитанном шаге, неполное как ноль, граница 20 меток, налог.
- Память на верхней оценке объёма — 193 МБ кучи; прежде одни заметки заняли бы около 4 ГБ.
- Настоящий Pipedrive не запрашивался.
- Требование: [Done when](../issues/33-probe-counts.md#done-when)

## Проверить себя

1. Почему строка с количеством 1 не помогает понять, как Pipedrive считает скидку?
   - Ответ: Оба варианта дают одно число, и она попадает в «с обоими».
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:1001-1003`
2. Прогон остановился на пределе, отрицательных цен среди прочитанного нет. Что будет в отчёте и почему не 0?
   - Ответ: «Неизвестно»: товары прочитаны не у всех сделок, и ноль обещал бы то, чего никто не проверял.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:1316-1317`
3. Загрузка начнёт переносить цену со скидкой. Почему число строк в прогоне изменится само?
   - Ответ: Прогон считает то, что загрузка отложила как не перенесённое; перестанет откладывать скидку — перестанет и считать.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:968-978`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> PR #467, проверена голова fbf43b9f. Пробный прогон Pipedrive показывает числа о скидках, отрицательных ценах, метках и непонятных значениях задач. Первый круг: отказ, неполный отчёт мог выглядеть полным. Все шесть находок исправлены, три намеренные поломки тесты ловят.
>
> Act on: none
> CI: прогон 51459383462 на fbf43b9f — зелёный.
>
> Could not verify: настоящие ответы Pipedrive; число автора о памяти (193 МБ кучи) не перемерялось
> Consider: none
> Noted: повторный прогон в тот же день перезаписывает отчёт (так было и раньше); если Pipedrive не прислал поле, об этом сказано в строке числа, а не в начале итога; часть пришедших строк товара не сверяется с `products_count`. Всё три — в работу над crm-pipedrive-sync/38
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 498452
