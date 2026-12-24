# Code story — crm-filters 43: Недостающие отборы, колонки и полная выгрузка сделок

Kind: pr · Epic: crm-filters · Ticket: 43 · PR: - · Language: ru

## 1. Что было не так

Сделки нельзя было отобрать по телефону и email контакта, по вебинару и меткам UTM Content и UTM Term. В списке не было колонок с ожидаемой датой закрытия, временем обновления и товарами. Выгрузка не выводила поля контакта и организации, а «Наступна задача» и «Мітки» оставляла пустыми. Перед телефоном в файле стоял апостроф.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)

## 2. Телефон и email: все номера и адреса контакта

Code: `apps/api/src/filters/compile.ts:450-461` · key lines: 454, 459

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
- Риски и пробелы test-ов: часть номера ищется перебором всех номеров проекта, индекса нет. Время на полном объёме — в «Результате» тикета.

## 3. Вебинар и метки — только у заявки видимого контакта

Code: `apps/api/src/filters/compile.ts:574-579` · key lines: 578

```ts
    'registration.webinar': {
      column: ref('r.webinar'),
      cast: 'text',
      via: 'registration',
      inContactScope: true,
    },
```

- Что делает: признак `inContactScope` добавляет к условию проверку, что контакт заявки в охвате читателя и не в корзине. Такой же признак у UTM Content и UTM Term. Заявка вне охвата не подходит ни одному оператору, и «пусто» тоже.
- Почему здесь: тикет требует, чтобы отбор по заявке видел только контакты в охвате. Признак уже был у адреса страницы заявки.
- Без него: сотрудник с чужой сделкой узнавал бы вебинар чужого клиента по счётчику списка.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: прежние условия (UTM Source, UTM Medium, UTM Campaign, форма, дата заявки) охват контакта не проверяют: так их описывает ADR 0007, и пункт 8 тикета велит оставить прежние фильтры как есть. Вопрос владельцу записан в «Результате».

## 4. Колонки последней заявки

Code: `apps/api/src/deals/list-columns.ts:50-91` · key lines: 55, 75, 77, 82

```ts
export async function lastRegistrations(
  ctx: DealContext,
  dealIds: readonly string[],
  fields: readonly DealRegistrationField[],
): Promise<Map<string, DealLastRegistration>> {
  if (dealIds.length === 0 || !can(ctx.permissions, 'contacts', 'view')) return new Map()
  const rows = await ctx.db
    .selectFrom('registration as r')
    .distinctOn('r.deal_id')
    .select([
      'r.deal_id',
      'r.webinar',
      'r.utm_source as utmSource',
      'r.utm_medium as utmMedium',
      'r.utm_campaign as utmCampaign',
      'r.utm_content as utmContent',
      'r.utm_term as utmTerm',
    ])
    .where('r.deal_id', 'in', [...dealIds])
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('contact')
          .select('contact.id')
          .where(sql<SqlBool>`contact.id = r.contact_id`)
          .where('contact.deleted_at', 'is', null)
          .where((inner) =>
            contactScopePredicate(inner, ctx.permissions.scopes.contacts.read, ctx.viewer),
          ),
      ),
    )
    .orderBy('r.deal_id')
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .execute()
  return new Map(
    rows.map((row) => [
      row.deal_id ?? '',
      Object.fromEntries(fields.map((field) => [field, row[field]])),
    ]),
  )
}
```

- Что делает: для сделок страницы берёт одним запросом самую новую заявку среди видимых читателю. Без права смотреть контакты не отдаёт ничего.
- Почему здесь: тикет просит вебинар и UTM последней заявки и запрещает показывать чужие контакты.
- Без него: колонка показывала бы метки заявки чужого контакта, хотя отбор по ним уже закрыт.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: если последняя заявка принадлежит чужому контакту, читатель видит предыдущую видимую. О том, что есть более новая, экран не говорит.

## 5. Товары — одним запросом на страницу

Code: `apps/api/src/deals/list-columns.ts:22-43` · key lines: 32, 38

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

## 6. Выгрузка: у каждой колонки есть значение

Code: `apps/api/src/export/deals.ts:206-219` · key lines: 218

```ts
function dealCell(
  deal: BoardDeal,
  column: string,
  names: Names,
  language: ExportLanguage,
  custom: { fields: readonly CatalogField[]; names: CustomNames },
): CsvValue {
  const field = customColumnField(column, custom.fields)
  if (field) {
    return customCell(field, customValues(deal, field.via)[field.code], custom.names, language)
  }
  // readColumns пропускает только колонки LIST_COLUMNS и поля каталога.
  return DEAL_CELLS[column as keyof typeof DEAL_CELLS](deal, names, language)
}
```

- Что делает: берёт вывод колонки из таблицы `DEAL_CELLS`. Тип таблицы требует запись для каждой колонки списка, поэтому новая колонка без вывода не проходит проверку типов.
- Почему здесь: тикет называет этот файл и требует выводить все выбранные колонки с теми же значениями, что на экране. Строки берёт та же функция, что и список, поэтому скрытое на экране пусто и в файле.
- Без него: колонка без вывода молча получалась бы пустой, как раньше «Мітки».
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: даты в файле остались в прежнем виде (время в UTC), на экране — день. Часовой пояс — отдельный тикет.

## 7. Апостроф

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

- Что делает: ставит апостроф тексту, который Excel принял бы за формулу. Исключение одно — значение из необязательного «+», цифр, пробелов, скобок и дефисов.
- Почему здесь: тикет называет этот файл и описывает, что считать телефоном. Имя клиента приходит снаружи, поэтому остальная защита прежняя.
- Без него: телефон в файле начинался бы с апострофа, а без защиты формула из имени клиента выполнилась бы при открытии.
- Требование: [Что сделать](../issues/43-filters-columns-export.md#что-сделать)
- Риски и пробелы test-ов: значение с минусом в начале телефоном не считается и остаётся с апострофом. Открытие файла в самом Excel не проверялось.

## 8. Экран просит тяжёлые колонки только когда они выбраны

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

## 9. Что сознательно не меняли

- Права ролей, изоляцию проектов, row-level security, миграции. Индекс не добавлен.
- Формат сохранённых фильтров и прежние условия по заявке.
- Набор колонок по умолчанию и порядок строк.
- Перенос видов из Pipedrive: новых колонок и условий он пока не знает, это соседний эпик.

## 10. Как проверено

- `gate fast` — код 0 (`lint` и `typecheck`), после слияния с main `3fab9011`.
- `pnpm vitest run <файл> --maxWorkers 1 --testTimeout 60000`, код 0, после слияния: `apps/api/src/filters/contact-keys.test.ts` — утечки по списку, канбану, счётчику, итогу, сводке, выгрузке и массовому действию через новое общее окно.
- То же, код 0, до слияния с main: `packages/shared/src/filters/{index,sort,deal-list-columns,deal-related-columns,contact-columns,contact-organization}.test.ts`; `apps/api/src/export/csv.test.ts`; `apps/api/src/deals/{list-columns,related-columns,trashed-contact-columns,sort,list-actions}.test.ts`; `apps/api/src/filters/{lists,deal-records}.test.ts`; `apps/web/src/components/filter-menu/condition-row.test.tsx`; `apps/web/src/routes/deals/list/lists.test.tsx`.
- Порчи кода: убран охват контакта у `contact.phone` и `contact.email`, убран охват у `registration.webinar` — обе поймал `contact-keys.test.ts`. Порчи UTM Term, колонок заявки, апострофа и «телефон без цифр» не прогнаны: очередь местных тестов стояла дольше 15 минут.
- Снимки 390 и 1440 px, светлая тема на украинском и тёмная на русском: `.scratch/crm-filters/evidence/43-*.png`. Лишней ширины страницы нет, отбор по телефону меняется с клавиатуры. Сняты до слияния с main.
- Оставлено CI: `pnpm verify`, e2e, повтор `lists.test.tsx` после слияния (в нём новый тест окна массовых действий с отбором по телефону — локально не прогнан), `filter-editor.test.tsx`, `view-settings.test.ts`.
- Скорость: 220 тысяч сделок и 154 тысячи контактов на GitHub Actions. Новые отборы у администратора, менеджера и тимлида — до 1 с, кроме «вебінар містить», которому подходят все заявки: до 2,1 с у администратора. Таблицы — в «Результате» тикета.

## Проверить себя

1. Менеджер видит чужую сделку, но не её контакт. Он выбирает «телефон нет» и «телефон содержит 067». Что он получит?
   - Ответ: ни в одном случае этой сделки не будет. Контакт вне охвата не отвечает ни одному оператору, иначе по разнице счётчиков можно было бы узнать номер.
   - Строки: `apps/api/src/filters/compile.ts:450-461`
2. У сделки две заявки, последняя — от чужого контакта. Что покажет колонка «Вебінар (остання реєстрація)»?
   - Ответ: вебинар предыдущей заявки, если её контакт читателю виден. Чужая заявка не считается, как будто её нет.
   - Строки: `apps/api/src/deals/list-columns.ts:50-91`
3. Кто-то добавит в список ещё одну колонку и забудет про выгрузку. Что произойдёт?
   - Ответ: проверка типов не пройдёт, потому что таблица вывода обязана иметь запись для каждой колонки. Пустого столбца в файле не будет.
   - Строки: `apps/api/src/export/deals.ts:206-219`
