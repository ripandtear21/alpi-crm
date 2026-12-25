# Code story — crm-build 38: Валюты проекта: список в настройках, часть 1 — список и проверка валюты

Kind: pr · Epic: crm-build · Ticket: 38 · PR: - · Language: ru

## 1. Что было не так

Валют было три — EUR, UAH, USD. Они стояли в коде примерно в 40 местах и в проверках таблиц. Четвёртую без программиста и миграции было не завести, а лишнюю — не убрать.
- Требование: [Что сделать](../issues/38-currency-list.md#что-сделать)

## 2. Валюту сделки сверяет список проекта

Code: `packages/db/migrations/0096_project_currencies.ts:177-188` · key lines: 178, 179, 182, 185
```ts
    if (name === 'deal') {
      await sql`lock table deal in exclusive mode`.execute(db)
      await mark(db, sql`select distinct project_id, currency as code from deal`)
      await sql`
        alter table deal add constraint deal_currency_fkey
          foreign key (project_id, currency) references project_currency (project_id, code)
      `.execute(db)
      await sql`
        create trigger project_currency_used after insert or update of currency on deal
          for each row execute function project_currency_used('currency')
      `.execute(db)
    }
```
- Что делает: останавливает записи сделок, отмечает уже использованные валюты и ставит внешний ключ на список того же проекта. Дальше отметку ставит триггер.
- Почему здесь: таблица сделок блокируется последней, после чтения истории: блокировка держится до конца миграции, поэтому брать её раньше — значит дольше держать записи.
- Без него: в сделку можно было бы записать код вне списка или удалить валюту, которая в сделках есть.
- Требование: [Что сделать](../issues/38-currency-list.md#что-сделать)
- Риски и пробелы test-ов: на 221 тыс. сделок запись ждала не дольше 421 мс, чтение — 8 мс (прогон 51783687050); на настоящей базе не измеряли. Валюта, которую сменили в последней сделке, пока читалась история, может остаться без отметки, а запрос, начатый до миграции, — сцепиться с ней: обновлять лучше при остановленном сервере.

## 3. Прежние проверки снимаются последними

Code: `packages/db/migrations/0096_project_currencies.ts:225-229` · key lines: 227, 229
```ts
  // Последними: DROP CONSTRAINT останавливает и чтения, до конца транзакции.
  await sql`
    alter table intake_source_field drop constraint intake_source_field_currency_values
  `.execute(db)
  await sql`alter table deal drop constraint deal_currency_check`.execute(db)
```
- Что делает: убирает две проверки с тремя кодами, когда внешние ключи уже стоят.
- Почему здесь: эта команда останавливает и чтения, до конца транзакции, а все миграции идут одной транзакцией. После неё таблицы больше не читаются.
- Без него: чтения сделок ждали бы вместе с записями: до перестановки — до 701 мс на том же объёме (прогон 51781007406).
- Требование: [Done when](../issues/38-currency-list.md#done-when)
- Риски и пробелы test-ов: порядок команд тестом не закреплён, его видно только в замере.

## 4. Откат не теряет новые валюты

Code: `packages/db/migrations/0096_project_currencies.ts:232-244` · key lines: 236, 238
```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  // Записанная валюта есть в списке всегда: в сделке и источнике её держит внешний ключ, в деньгах
  // своего поля — отметка first_used_at. Поэтому довольно списка.
  const { rows } = await sql<{ code: string }>`
    select distinct code from project_currency where code not in (${codes}) order by code
  `.execute(db)
  if (rows.length > 0) {
    throw new Error(
      `откат 0096_project_currencies: в списках проектов есть другие валюты (${rows
        .map((row) => row.code)
        .join(', ')}), прежняя схема их не хранит`,
    )
  }
```
- Что делает: до любых изменений ищет в списках валюты вне трёх прежних. Нашёл хотя бы одну — откат останавливается и называет её.
- Почему здесь: прежняя схема знает только три кода.
- Без него: откат упал бы на прежней проверке, без понятной причины.
- Требование: [Done when](../issues/38-currency-list.md#done-when)
- Риски и пробелы test-ов: порядок, валюта по умолчанию и архив при откате пропадают: хранить их прежней схеме негде.

## 5. Что можно записать

Code: `apps/api/src/currencies/store.ts:60-75` · key lines: 65, 71, 73, 74
```ts
export async function checkCurrency(
  db: Kysely<Database>,
  code: CurrencyCode | undefined,
  current?: CurrencyCode,
): Promise<'unknown' | 'archived' | null> {
  if (code === undefined || code === current) return null
  const row = await db
    .selectFrom('project_currency')
    .select('archived_at')
    .where(OWN_PROJECT)
    .where('code', '=', code)
    .forKeyShare()
    .executeTakeFirst()
  if (!row) return 'unknown'
  return row.archived_at === null ? null : 'archived'
}
```
- Что делает: валюта вне списка — «неизвестна», архивная — «в архиве», прежняя валюта записи проходит всегда. Найденная строка списка заперта до конца транзакции.
- Почему здесь: в `store.ts` собраны проверки списка по базе для сделок, отборов, заявок и загрузки.
- Без него: правка любого поля старой сделки в архивной валюте получила бы отказ, а архив и удаление могли бы пройти между проверкой и записью.
- Требование: [Что сделать](../issues/38-currency-list.md#что-сделать)
- Риски и пробелы test-ов: деньги своих полей лежат в JSON, внешнего ключа у них нет: их проверяет `packages/shared/src/fields/values.ts` по тому же списку. Правка списка и правка сделки в редком случае блокируют друг друга, один запрос база прервёт.

## 6. Использованную валюту не удалить

Code: `apps/api/src/currencies/currencies.ts:179-194` · key lines: 183, 185, 186
```ts
async function deleteCurrency(c: Ctx) {
  const db = c.get('db')
  const projectId = c.get('projectId')
  const code = c.req.param('code')
  const row = (await lockCurrencies(db, projectId)).find((item) => item.code === code)
  if (!row) return fail(c, refuse(404, 'NOT_FOUND'))
  if (row.is_default) return fail(c, refuse(409, 'CURRENCY_DEFAULT'))
  if (row.first_used_at !== null) return fail(c, refuse(409, 'CURRENCY_IN_USE'))
  await db
    .deleteFrom('project_currency')
    .where('project_id', '=', projectId)
    .where('code', '=', row.code)
    .execute()
  await note(c, 'currency.deleted', { name: row.code }, row.code)
  return c.body(null, 204)
}
```
- Что делает: запирает список и отказывает, если валюта стоит по умолчанию или её хоть раз записали.
- Почему здесь: тикет разрешает удалять только неиспользованную валюту; использованная уходит в архив.
- Без него: отмена изменений вернула бы сделку или цену в валюте, которой в списке нет.
- Требование: [Что сделать](../issues/38-currency-list.md#что-сделать)
- Риски и пробелы test-ов: вернуть удалённую валюту до crm-build/40 нельзя: добавление закрыто, экран об этом говорит.

## 7. Отбор по валюте

Code: `apps/api/src/filters/compile.ts:1242-1253` · key lines: 1248, 1250, 1251
```ts
export async function parseNewFilter(
  db: Kysely<Database>,
  entity: ConditionEntity,
  value: unknown,
  custom: readonly CatalogField[],
): Promise<ReturnType<typeof parseFilter>> {
  const parsed = parseFilter(entity, value, custom)
  if (!parsed.ok) return parsed
  const path = await unknownFilterCurrency(db, entity, parsed.filter)
  if (path === null) return parsed
  return { ok: false, error: { path, message: 'такой валюты в проекте нет' } }
}
```
- Что делает: разбирает отбор и сверяет валюты в нём со списком. Архивная годится, незнакомая — ошибка с путём условия.
- Почему здесь: разбор и проверка — одна функция для списков, сохранённых отборов и массовых операций, чтобы проверку нельзя было забыть.
- Без него: отбор с опечаткой в валюте молча показал бы пустой список.
- Требование: [Что сделать](../issues/38-currency-list.md#что-сделать)
- Риски и пробелы test-ов: сохранённый отбор при чтении не перепроверяется: по удалённой валюте он ничего не найдёт.

## 8. Переезд сделки между проектами

Code: `apps/api/src/pipedrive-sync/deals.ts:746-765` · key lines: 749, 759, 762
```ts
  const listed = await projectCurrencies(trx, { lock: true, archivedUsable: true })
  const withMoved = (codes: readonly string[]): ProjectCurrencies =>
    new Map([...listed, ...codes.map((code) => [code, { archived: false }] as const)])
  const forAmount = withMoved(leaving ? [leaving.currency] : [])
  const resolved = await check(trx, projectId, pd, row, issues, forAmount)
  if (resolved === null) return blocked
  const owner = await ensureOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
  if (owner.blocked) return blocked

  const { contactId, trashedContactId } = resolved.contact
  // Деньгам своих полей — их прежние и валюта суммы: она уже принята и встанет в список, и повтор той же
  // версии (fillCustomValues) иначе дописал бы значение, которое переезд отбросил.
  const mapped = await mapCustomValues(trx, 'deal', raw, ctx.fields, {
    currencies: withMoved([pd.currency ?? '', ...moneyCurrencies(leaving?.custom)]),
  })
  // Переезд не меняет ни суммы, ни валюты и не отказывает: чужая валюта встаёт в список архивной.
  await keepMovedCurrencies(
    trx,
    [pd.currency ?? '', ...moneyCurrencies(mapped.custom)].filter((code) => !listed.has(code)),
  )
```
- Что делает: сумме годится список проекта и прежняя валюта самой сделки. Денежному полю — ещё его прежние валюты и валюта суммы. Чего в списке нет, встаёт в него сразу архивным.
- Почему здесь: сделка меняет проект только при загрузке из Pipedrive.
- Без него: переезд в проект без этой валюты нарушил бы внешний ключ или изменил бы сумму.
- Требование: [Done when](../issues/38-currency-list.md#done-when)
- Риски и пробелы test-ов: валюта, сменённая вместе с переездом, по-прежнему `UNKNOWN_CURRENCY`. Записанные деньги поля контакта и организации так не переезжают: незнакомая валюта там — `UNMAPPED_FIELD`.

## 9. Лид без валюты

Code: `apps/api/src/pipedrive-sync/leads.ts:478-481` · key lines: 479
```ts
  // Умолчание — только новой сделке: в настройках его меняют, а сумма записанной должна остаться той же.
  const currency = pd.currency ?? row?.currency ?? (await defaultCurrency(trx))
  const currencies = await projectCurrencies(trx, { lock: true, archivedUsable: true })
  verdict(UNKNOWN_CURRENCY, currencies.has(currency))
```
- Что делает: названная валюта, иначе прежняя валюта сделки, и только у новой сделки — валюта проекта по умолчанию.
- Почему здесь: раньше умолчание было постоянным, EUR. Теперь его меняют в настройках.
- Без него: после смены умолчания новая версия лида превратила бы 500 EUR в 500 UAH.
- Требование: [Что не менять](../issues/38-currency-list.md#что-не-менять)
- Риски и пробелы test-ов: записанной сделке умолчание больше нигде не ставится; это проверено чтением кода, а тест есть только на лид.

## 10. Что сознательно не меняли

- Суммы, валюты и порядок записанных сделок, права ролей, разделение проектов, применённые миграции.
- Цены товаров и курс: по-прежнему три валюты, их меняют crm-build/39 и crm-build/40. До этого добавление закрыто и на экране, и на сервере.
- Хранение сумм: копейки остаются у любой валюты, по стандарту берётся только показ. 150,50 JPY будет показано целым — решить в crm-build/40.

## 11. Как проверено

- Локально ничего не запускали: так сказано в поручении. Формат, типы, tests и намеренные поломки — на GitHub, ветки `bench/crm-build-38*`; в main их не вливают. Последний прогон — [51786206841](https://github.com/ripandtear21/alpi-crm/actions/runs/51786206841), код `1019c2c8`: зелёный целиком, 72 поломки из 72.
- `packages/db/src/project-currencies.test.ts` — миграция вперёд и назад, отметки использования, отказ отката.
- `apps/api/src/currencies/currencies.test.ts` — права, архив, удаление, порядок, сделка, свои поля, отборы, заявки, копия, слияние, отмена, ключ API, две одновременные транзакции.
- `apps/api/src/pipedrive-sync/deals.test.ts` и `leads.test.ts` — переезд, архивная валюта, лид без валюты.
- `apps/web/src/routes/settings/currencies-page.test.tsx` — экран и выбор валюты.
- Обновление базы с 221 тыс. сделок — прогон 51783687050: 909 ответов API и 70 запросов по валютам, итогам и выгрузке без отличий, списки и канбан не медленнее.
- Снимки экрана на выдуманных данных, 390 и 1440 px, обе темы, uk и ru: `.scratch/crm-build/evidence/38-*`.

## Проверить себя

1. USD убрали в архив, а у старой сделки в USD правят сумму. Почему сохранение проходит?
   - Ответ: валюта сделки не меняется, а прежнюю валюту записи проверка пропускает. Архив закрывает только новый выбор.
   - Строки: `apps/api/src/currencies/store.ts:65`
2. Сделка в SEK переехала в проект, где SEK нет. Можно ли потом выбрать там SEK для новой сделки?
   - Ответ: нет. SEK встала в список сразу архивной: она держит записанную сумму, но для выбора закрыта.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:762-765`
3. Умолчание сменили с EUR на UAH, и пришла новая версия старого лида с суммой без валюты. В какой валюте будет сделка?
   - Ответ: в прежней, EUR. Умолчание получает только новая сделка.
   - Строки: `apps/api/src/pipedrive-sync/leads.ts:479`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none
> Consider: архивная валюта своего поля при переносе истории изменений из Pipedrive тестом не проверена; список валют на экране обновляется до 5 минут.
> Noted: 150,50 JPY покажется целым числом — решить в crm-build/40 до включения добавления; редкая взаимная блокировка настройки списка с правкой сделки; валюта, заменённая во время миграции, может остаться без отметки использования — обновлять лучше при остановленном сервере.
> Dismissed: чужой проект, архив или удаление одновременно с записью, отмена слияния, итоги в гривне для трёх валют — проверены, ошибок нет.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 1204139
