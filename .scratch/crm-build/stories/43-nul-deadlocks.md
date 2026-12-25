# Code story — crm-build 43: Символ NUL в тексте и взаимные блокировки в базе

Kind: pr · Epic: crm-build · Ticket: 43 · PR: - · Language: ru

## 1. Что было не так

- PostgreSQL не хранит символ с кодом 0. Запросы людей и ключей с ним уже получали отказ 400, а запись Pipedrive с таким символом не попадала в CRM.
- Ночная очистка событий и запись неудачной доставки брали одни и те же строки в разном порядке. База прерывала одну из них: взаимная блокировка.
- То же бывало у правки списка валют и правки сделки.
- Требование: [Что сделать](../issues/43-nul-deadlocks.md#что-сделать)

## 2. Символ убирается, остальной текст остаётся

Code: `packages/shared/src/nul.ts:20-37` · key lines: 22, 26, 35, 36
```ts
/** Значение JSON без символа с кодом 0: в строках и ключах, на любой глубине. */
export function withoutNul(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll(NUL, '')
  if (Array.isArray(value)) return value.map(withoutNul)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key.replaceAll(NUL, ''), withoutNul(item)]),
  )
}

/**
 * JSON.parse для данных, где отказ потерял бы запись (Pipedrive): символ с кодом 0 убирается,
 * остальной текст остаётся.
 */
export function parseJsonWithoutNul(text: string): unknown {
  const value: unknown = JSON.parse(text)
  return jsonMayHaveNul(text) ? withoutNul(value) : value
}
```
- Что делает: разбирает JSON и убирает символ из строк и ключей на любой глубине. Обход идёт, только если в тексте есть запись `\u0000`.
- Почему здесь: `nul.ts` назван в тикете. Функция нужна в трёх местах: клиент Pipedrive, старый архив загрузки, старый файл фильтров.
- Без него: запись с символом база не примет, и она потеряется.
- Требование: [Входы, где бывает символ с кодом 0](../issues/43-nul-deadlocks.md#1-входы-где-бывает-символ-с-кодом-0)
- Риски и пробелы test-ов: шесть знаков `\u0000` обычным текстом остаются, на это есть тест. Одиночные половинки эмодзи — другая ошибка, здесь не менялась.

## 3. Одно место для всех ответов Pipedrive

Code: `apps/api/src/pipedrive-filters/client.ts:496-503` · key lines: 500
```ts
    let body: unknown
    try {
      // Символ с кодом 0 база не хранит, и запись с ним не попала бы в CRM: он убирается здесь,
      // одним местом для загрузки, опроса, сверки, истории, файлов и фильтров (тикет crm-build/43).
      body = parseJsonWithoutNul(await res.text())
    } catch {
      throw new PipedriveBrokenAnswer(`Pipedrive прислал не JSON: ${what}`)
    }
```
- Что делает: каждый ответ Pipedrive читается уже без символа.
- Почему здесь: через клиент идут загрузка, опрос, сверка, история, файлы и фильтры. Решение убирать символ в одном месте записано в тикете.
- Без него: чистить пришлось бы в каждой сущности. Раньше это делала только история сделок, её отдельная функция удалена.
- Требование: [Что сделать](../issues/43-nul-deadlocks.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет загрузку организации, контакта, сделки, своего поля, задачи и заметки и опрос контакта. Записи, пропущенные раньше, отдельно не дочитываются.

## 4. Очистка сначала берёт адреса

Code: `apps/api/src/jobs/webhook-purge.ts:26-46` · key lines: 28, 30, 32, 35, 42
```ts
async function purgeBatch(trx: Kysely<Database>, cutoff: Date, limit: number): Promise<number> {
  await trx
    .selectFrom('webhook_endpoint')
    .select('id')
    .orderBy('id')
    // Не FOR UPDATE: рассылка (fanout.ts) вставляет доставки новых событий, не дожидаясь очистки.
    .forNoKeyUpdate()
    .execute()
  const result = await trx
    .deleteFrom('webhook_event')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('webhook_event')
        .select('id')
        .where('created_at', '<', cutoff)
        .orderBy('created_at')
        .limit(limit),
    )
    .executeTakeFirst()
  return Number(result.numDeletedRows)
}
```
- Что делает: блокирует адреса проекта, потом удаляет порцию старых событий. Доставки уходят вместе с событием.
- Почему здесь: запись попытки, повторы и отключение тоже сначала берут адрес. Теперь порядок у всех один.
- Без него: очистка держала бы событие и ждала доставку, а доставщик держал бы доставку и ждал событие.
- Требование: [Очистка событий](../issues/43-nul-deadlocks.md#2-очистка-событий)
- Риски и пробелы test-ов: пока удаляется порция, запись попыток ждёт, поэтому в порции не больше 1000 событий. Сколько длится такая порция, не измеряли.

## 5. Ответ адреса не теряется вместе с доставкой

Code: `apps/api/src/events/deliver.ts:243-263` · key lines: 246, 251
```ts
  // Доставку вместе с событием удалила ночная очистка (jobs/webhook-purge.ts), пока шёл запрос.
  // Попытку записать не к чему, а ответ адреса всё равно меняет его состояние. Дальше доставка не
  // исчезнет: очистка сначала берёт адрес.
  const kept = await trx
    .selectFrom('webhook_delivery')
    .select('id')
    .where('id', '=', deliveryId)
    .executeTakeFirst()
  if (kept) {
    await trx
      .insertInto('webhook_delivery_attempt')
      .values({
        project_id: projectId,
        delivery_id: deliveryId,
        status_code: result.statusCode,
        error: result.error,
        duration_ms: result.durationMs,
        response_body: result.responseBody,
      })
      .execute()
  }
```
- Что делает: взяв адрес, доставщик проверяет, что доставка ещё есть. Если её удалила очистка, попытка не пишется, а состояние адреса обновляется ниже.
- Почему здесь: проверка стоит после блокировки адреса. Очистка берёт адрес первой, поэтому дальше доставка не исчезнет.
- Без него: запись попытки падала бы с ошибкой внешнего ключа. Адрес, ответивший 410, остался бы включённым.
- Требование: [Очистка событий](../issues/43-nul-deadlocks.md#2-очистка-событий)
- Риски и пробелы test-ов: проверены успех, неудача и 410. Порядок в тесте задают блокировки, а не время.

## 6. Правка валюты блокирует только её

Code: `apps/api/src/currencies/currencies.ts:93-106` · key lines: 98, 104
```ts
async function lockCurrencies(
  db: Kysely<Database>,
  projectId: string,
  code?: string,
): Promise<CurrencyRow[]> {
  await lockList(db, projectId)
  const list = db
    .selectFrom('project_currency')
    .select(COLUMNS)
    .where('project_id', '=', projectId)
    .orderBy('code')
  if (code !== undefined) await list.where('code', '=', code).forUpdate().execute()
  return list.execute()
}
```
- Что делает: правки списка одного проекта идут по очереди. Строка блокируется только у меняемой валюты.
- Почему здесь: `lockCurrencies` названа в тикете. Очередь держится на отдельной блокировке проекта, как у меток сделок.
- Без него: архивация держала бы EUR и ждала UAH, а сделка в UAH ждала бы EUR.
- Требование: [Валюта](../issues/43-nul-deadlocks.md#3-валюта)
- Риски и пробелы test-ов: остался очень редкий случай. Сделка впервые в проекте использует сразу две валюты, а в этот миг меняют порядок списка или валюту по умолчанию.

## 7. Что сознательно не меняли

- Правила, принятые раньше: отказ 400 у запросов людей и ключей, замена символа в журнале входящих, очистка имени файла.
- `contacts/http.ts`: запрос с символом до него не доходит.
- Обход JSON у заявок и у Pipedrive не объединён: у заявок есть ещё замена половинок эмодзи.

## 8. Как проверено

- Локально ничего не запускали: так сказано в поручении. Всё шло на GitHub, на ветке `bench/crm-build-43`; в main её не вливают.
- Прогон [51856474617](https://github.com/ripandtear21/alpi-crm/actions/runs/51856474617), код `f7a45a40`, красный: ошибка в запросе нового теста и формат другого теста.
- Прогон [51858139949](https://github.com/ripandtear21/alpi-crm/actions/runs/51858139949), код `09ae0d47`, зелёный целиком: формат, типы, все тесты, 30 намеренных поломок из 30.
- С прежним порядком блокировок тесты очистки и валют падают с `deadlock detected`.

## Проверить себя

1. Почему в запросе человека символ — это отказ, а в ответе Pipedrive он молча убирается?
   - Ответ: человек или программа могут исправить запрос. Отказ принять запись Pipedrive потерял бы её целиком.
   - Строки: `packages/shared/src/nul.ts:30-37`
2. Почему очистка берёт адреса, хотя сами адреса не меняет?
   - Ответ: с адреса начинают все, кто меняет доставки. Очистка ждёт своей очереди там и ещё ничего не держит.
   - Строки: `apps/api/src/jobs/webhook-purge.ts:27-33`
3. Адрес ответил 410, но очистка уже удалила эту доставку. Что будет?
   - Ответ: попытка не запишется, повтора не будет, а адрес всё равно отключится.
   - Строки: `apps/api/src/events/deliver.ts:282-286`
