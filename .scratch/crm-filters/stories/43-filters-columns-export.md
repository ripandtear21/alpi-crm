# Code story — crm-filters 43: Недостающие отборы, колонки и полная выгрузка сделок

Kind: pr · Epic: crm-filters · Ticket: 43 · PR: - · Language: ru

## 1. Что было не так

Сделки нельзя было отобрать по телефону и email контакта, по вебинару и меткам UTM Content и UTM Term. В списке не было колонок с ожидаемой датой закрытия, временем обновления и товарами. Выгрузка не выводила поля контакта и организации, а «Наступна задача» и «Мітки» оставляла пустыми. Перед телефоном в файле стоял апостроф.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)

## 2. Телефон и email: все номера и адреса контакта

Code: `apps/api/src/filters/compile.ts:461-472` · key lines: 465, 470

```ts
function contactKeyCondition(kind: keyof typeof CONTACT_KEYS) {
  const { table, matches } = CONTACT_KEYS[kind]
  return (condition: FilterCondition): RawBuilder<SqlBool> => {
    const any = rowExists(sql`from ${table} k where k.contact_id = contact.id`)
    if (condition.op === 'not_empty') return any
    if (condition.op === 'empty') return sql<SqlBool>`(not ${any})`
    const found = matches(condition)
    if (!found) throw new Error(`оператор ${condition.op} у ${kind} контакта`)
    // Подходящие номера собираются один раз, а не ищутся у каждого контакта (crm-build/24).
    return sql<SqlBool>`(contact.id in (select k.contact_id from ${table} k where ${found}) is true)`
  }
}
```

- Что делает: «есть» и «нет» проверяют, есть ли у контакта хоть один номер или адрес. «Содержит» и «равно» сначала находят подходящие номера или адреса, потом берут их контакты. Телефон сравнивается по цифрам, которые база хранит в `phone_digits`.
- Почему здесь: тикет называет этот файл и требует учитывать все номера и адреса. Проверки охвата в этой функции нет: её ставит `relatedRecordCondition` в том же файле, одну для всех полей `contact.*`.
- Без него: условие по телефону пришлось бы сравнивать с записью «как введено», и скобки или пробелы мешали бы найти номер.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: новый индекс для поиска по части номера не добавлен. Время на полном объёме — в «Результате» тикета.

## 3. Полный номер — ещё и в международном виде

Code: `apps/api/src/filters/compile.ts:441-450` · key lines: 441, 447, 450

```ts
      const typed = phoneSearchDigits(String(value))
      const has = (digits: string) => sql<SqlBool>`k.phone_digits like ${CAST.text(`%${digits}%`)}`
      // Полный номер — ещё и в международном виде, как в быстром поиске (phoneQuery): лишний ноль
      // («+380 (067) …») не мешает. Введённые цифры ищутся всегда: «067 … доб. 12» и «8 (067) …»
      // хранятся без кода страны. Когда они — часть полного номера, хватает их одних.
      const phone = phoneQuery(String(value))
      const full = 'full' in phone ? phone.full.replace('+', '') : typed
      return full.includes(typed)
        ? sql<SqlBool>`(${has(typed)})`
        : sql<SqlBool>`(${has(typed)} or ${has(full)})`
```

- Что делает: введённые цифры ищутся всегда. Полный номер ищется ещё и в международном виде, если введённые цифры — не его часть.
- Почему здесь: международный вид даёт `phoneQuery`, общая функция с быстрым поиском. Одного его мало: «067 … доб. 12» и «8 (067) …» хранятся без кода страны.
- Без него: по «+380 (067) 123-45-67» отбор искал бы цифры с лишним нулём и нашёл бы ноль сделок.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: своё поле типа «телефон» ищет часть номера по прежнему правилу, лишний ноль там по-прежнему мешает. Это было до тикета.

## 4. Вебинар и метки — без охвата контакта

Code: `apps/api/src/filters/compile.ts:584-587` · key lines: 585, 587

```ts
    // Вебинар и две метки (тикет crm-filters/43) — у всех заявок сделки, как остальные метки.
    'registration.webinar': { column: ref('r.webinar'), cast: 'text', via: 'registration' },
    'registration.utmContent': { column: ref('r.utm_content'), cast: 'text', via: 'registration' },
    'registration.utmTerm': { column: ref('r.utm_term'), cast: 'text', via: 'registration' },
```

- Что делает: условия смотрят любую заявку сделки, как прежние метки UTM. Проверки контакта у них нет.
- Почему здесь: управляющая сессия решила, что вебинар и метки видит каждый, кто видит сделку. Так же их показывает карточка сделки. Решение записано в ADR 0007.
- Без него: новые метки вели бы себя иначе, чем UTM Campaign рядом с ними.
- Требование: [Результат](../issues/43-filters-columns-export.md#результат)
- Риски и пробелы test-ов: телефон, email и адрес страницы заявки остаются закрытыми. Тест проверяет, что в той же строке и в файле они пустые.

## 5. Колонки последней заявки

Code: `apps/api/src/deals/list-columns.ts:47-76` · key lines: 55, 67

```ts
export async function lastRegistrations(
  { db }: Pick<DealContext, 'db'>,
  dealIds: readonly string[],
  fields: readonly DealRegistrationField[],
): Promise<Map<string, DealLastRegistration>> {
  if (dealIds.length === 0) return new Map()
  const rows = await db
    .selectFrom('registration')
    .distinctOn('deal_id')
    .select([
      'deal_id',
      'webinar',
      'utm_source as utmSource',
      'utm_medium as utmMedium',
      'utm_campaign as utmCampaign',
      'utm_content as utmContent',
      'utm_term as utmTerm',
    ])
    .where('deal_id', 'in', [...dealIds])
    .orderBy('deal_id')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute()
  return new Map(
    rows.map((row) => [
      row.deal_id ?? '',
      Object.fromEntries(fields.map((field) => [field, row[field]])),
    ]),
  )
}
```

- Что делает: для сделок страницы берёт одним запросом самую новую заявку и оставляет запрошенные поля.
- Почему здесь: тикет просит вебинар и UTM последней заявки. Доступ к самой сделке уже проверил список.
- Без него: заявки пришлось бы читать отдельно для каждой сделки.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: пустое поле последней заявки значением прошлой не подменяется.

## 6. Товары — одним запросом на страницу

Code: `apps/api/src/deals/list-columns.ts:19-40` · key lines: 29, 35

```ts
export async function dealProductSummaries(
  { db }: Pick<DealContext, 'db'>,
  dealIds: readonly string[],
): Promise<Map<string, DealProductSummary>> {
  const byDeal = new Map<string, DealProductSummary>()
  if (dealIds.length === 0) return byDeal
  const rows = await db
    .selectFrom('deal_product as l')
    .innerJoin('product as p', 'p.id', 'l.product_id')
    .select(['l.deal_id', 'p.name'])
    .where('l.deal_id', 'in', [...dealIds])
    .orderBy('l.created_at')
    .orderBy('l.id')
    .execute()
  for (const { deal_id, name } of rows) {
    const summary = byDeal.get(deal_id) ?? { names: [], lines: 0 }
    summary.lines += 1
    if (!summary.names.includes(name)) summary.names.push(name)
    byDeal.set(deal_id, summary)
  }
  return byDeal
}
```

- Что делает: собирает названия товаров по порядку строк без повторов и число строк. Экран и выгрузка складывают из этого один и тот же текст функцией `dealProductsText`.
- Почему здесь: тикет требует названия и число строк одним запросом на страницу.
- Без него: пришлось бы спрашивать товары каждой сделки отдельно или показывать только число.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: очень длинный перечень на экране обрезан многоточием, полный текст в подсказке и в выгрузке.

## 7. Выгрузка: у каждой колонки есть значение

Code: `apps/api/src/export/deals.ts:193-206` · key lines: 205

```ts
function dealCell(
  deal: BoardDeal,
  column: string,
  names: Names,
  language: ExportLanguage,
  custom: { fields: readonly CatalogField[]; names: CustomNames },
): CsvValue {
  const field = customFieldOf(custom.fields, column)
  if (field) {
    return customCell(field, customValues(deal, field.via)[field.code], custom.names, language)
  }
  // readDealsQuery пропускает только колонки LIST_COLUMNS и поля каталога.
  return DEAL_CELLS[column as keyof typeof DEAL_CELLS](deal, names, language)
}
```

- Что делает: берёт вывод колонки из таблицы `DEAL_CELLS`. Тип таблицы требует запись для каждой колонки списка, поэтому новая колонка без вывода не проходит проверку типов.
- Почему здесь: тикет называет этот файл и требует выводить все выбранные колонки с теми же значениями, что на экране. Строки берёт та же функция, что и список, поэтому скрытое на экране пусто и в файле.
- Без него: колонка без вывода молча получалась бы пустой, как раньше «Мітки».
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: даты в файле остались в прежнем виде (время в UTC), на экране — день. Часовой пояс — отдельный тикет.

## 8. Апостроф

Code: `apps/api/src/export/csv.ts:39-46` · key lines: 43

```ts
export function csvCell(value: CsvValue): string {
  if (value === null) return ''
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? '1' : '0'
  const formula = /^[=+\-@\t\r]/.test(value) && !PHONE.test(value)
  const text = formula ? `'${value}` : value
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}
```

- Что делает: ставит апостроф тексту, который Excel принял бы за формулу. Исключение одно — телефон: «+», дальше цифры, пробелы, скобки и дефисы.
- Почему здесь: тикет называет этот файл и описывает, что считать телефоном. Имя клиента приходит снаружи, поэтому остальная защита прежняя.
- Без него: телефон в файле начинался бы с апострофа, а без защиты формула из имени клиента выполнилась бы при открытии.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: значение с минусом в начале телефоном не считается и остаётся с апострофом. Открытие файла в самом Excel не проверялось.

## 9. Экран просит тяжёлые колонки только когда они выбраны

Code: `apps/web/src/routes/deals/list/list-view.tsx:449-451` · key lines: 450, 451

```tsx
  const isRequested = (key: string) =>
    allColumns[key]?.record !== undefined || allColumns[key]?.onRequest === true
  const requestedColumns = shownColumns.filter(isRequested)
```

- Что делает: колонки контакта, организации, товаров и последней заявки уходят в запрос списка, только если показаны. Выгрузке экран теперь отдаёт все показанные колонки.
- Почему здесь: набор колонок по умолчанию тикет не меняет, поэтому обычный список лишних запросов к базе не делает.
- Без него: товары и заявки читались бы для каждой страницы списка, даже если их никто не показывает.
- Требование: [Скорость](../issues/43-filters-columns-export.md#скорость)
- Риски и пробелы test-ов: нет известных.

## 10. Быстрое условие без цифр не снимается молча

Code: `apps/web/src/components/filter-menu/quick-conditions.tsx:121-123` · key lines: 123

```tsx
  const isBad = (draft: Draft) =>
    exceededLimit(draft) !== undefined ||
    ((hasBadDate(draft.value) || hasBadPhone(entity, draft)) && !complete(draft))
```

- Что делает: телефон без единой цифры считается недописанным условием, как недописанная дата. Прежнее условие остаётся в силе, у поля видна подсказка.
- Почему здесь: здесь решается, какие быстрые условия уходят в список.
- Без него: в поле стояло бы «олена», а список и «вибрати всі за фільтром» брали бы все сделки.
- Требование: [Результат](../issues/43-filters-columns-export.md#результат)
- Риски и пробелы test-ов: если годного условия в строке ещё не было, список показывает все сделки, как и с недописанной датой.

## 11. Что сознательно не меняли

- Права ролей, изоляцию проектов, row-level security, миграции. Индекс не добавлен.
- Формат сохранённых фильтров и прежние условия по заявке.
- Набор колонок по умолчанию и порядок строк.
- Перенос видов из Pipedrive: новых колонок и условий он пока не знает, это соседний эпик.

## 12. Как проверено

- `gate fast` — код 0 (`lint` и `typecheck`).
- `pnpm vitest run <файл> --maxWorkers 1 --testTimeout 60000`, код 0, после доработки: `apps/api/src/filters/{contact-keys,trashed-contact,lists}.test.ts`, `apps/api/src/deals/{list-columns,related-columns}.test.ts`, `apps/api/src/export/csv.test.ts`, `apps/api/src/search/search.test.ts`, `packages/shared/src/phone.test.ts`, `packages/shared/src/filters/{index,deal-list-columns}.test.ts`, `apps/web/src/components/filter-menu/{quick-conditions,condition-row}.test.tsx`, `apps/web/src/routes/deals/list/lists.test.tsx`.
- То же, код 0, до доработки: `packages/shared/src/filters/{sort,deal-related-columns,contact-columns,contact-organization}.test.ts`, `apps/api/src/deals/{trashed-contact-columns,sort,list-actions}.test.ts`, `apps/api/src/filters/deal-records.test.ts`.
- Пять порч кода, каждую поймал тест: снят охват контакта у телефона и email, полный номер ищется просто по цифрам, телефон без цифр принят сервером, быстрое условие без цифр снимается, минус в начале считается телефоном.
- Снимки 390 и 1440 px, светлая тема на украинском и тёмная на русском: `.scratch/crm-filters/evidence/43-*.png`. Лишней ширины страницы нет, отбор по телефону меняется с клавиатуры. Сняты до доработки; подсказки «Введіть хоча б одну цифру номера.» на них нет.
- Оставлено CI: `pnpm verify`, e2e, `filter-editor.test.tsx`, `view-settings.test.ts`.
- Скорость: 220 тысяч сделок и 154 тысячи контактов на GitHub Actions. У администратора, менеджера и тимлида все отборы — до 1 с, худший — 727 мс (запуск 51598222501). Дольше 1 с — «телефон є» и «телефон ИЛИ email ИЛИ вебинар» (счётчик и итог, до 2,4 с) у доступа «сделки все, контакты свои», которого в тикете нет. Вебинар, UTM Content и UTM Term отдельно стали быстрее, вместе с обычными — медленнее: было 54–149 мс, стало 146–235 мс.

## Проверить себя

1. Менеджер видит чужую сделку, но не её контакт. Он выбирает «телефон нет» и «телефон содержит 067». Что он получит?
   - Ответ: ни в одном случае этой сделки не будет. Контакт вне охвата не отвечает ни одному оператору, иначе по разнице счётчиков можно было бы узнать номер.
   - Строки: `apps/api/src/filters/compile.ts:461-472`
2. Тот же менеджер отбирает по вебинару этой сделки. Найдёт ли он её и что увидит в строке?
   - Ответ: найдёт, и вебинар в колонке будет. Телефон и email в той же строке пустые: метки видит каждый, кто видит сделку, а данные контакта — нет.
   - Строки: `apps/api/src/filters/compile.ts:584-587`
3. Кто-то добавит в список ещё одну колонку и забудет про выгрузку. Что произойдёт?
   - Ответ: проверка типов не пройдёт, потому что таблица вывода обязана иметь запись для каждой колонки. Пустого столбца в файле не будет.
   - Строки: `apps/api/src/export/deals.ts:193-206`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка 263249a7: все находки полной проверки исправлены, поиск по телефону находит номер с лишним нулём, с восьмёркой и с добавочным. После неё — только числа замера в двух документах (4c48e3c1), разницу смотрела управляющая сессия.
>
> Act on: none
> CI: прогон 51606415496 на 33154717 — зелёный.
>
> Could not verify: none
> Consider: none
> Noted: у доступа «сделки все, контакты свои» две строки замера дольше 1 с (счётчик «телефон є» 2,4 с), так было и до доработки — в тикет ускорения crm-build/26; «+380 67 …» не находит номер без кода страны с добавочным или восьмёркой, так было и раньше
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 288585
