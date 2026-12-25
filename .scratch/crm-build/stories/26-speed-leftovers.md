# Code story — crm-build 26: Скорость на 220 тыс. сделок

Kind: pr · Epic: crm-build · Ticket: 26 · PR: - · Language: ru

## 1. Что было не так

Большая часть экранов на 220 тысячах сделок укладывалась в секунду. Не укладывались отдельные роли и запросы: «все сделки, только свои контакты», сортировка по контакту, слово, которое есть у каждого. Отмена 70 000 сделок у человека со списком воронок падала.
- Требование: [Что сделать](../issues/26-speed-leftovers.md#что-сделать)

## 2. Охват контактов — одним набором

Code: `apps/api/src/contacts/scope.ts:143-154` · key lines: 145, 150, 153
```ts
function openContactIds(scope: Exclude<Scope, 'all'>, viewer: Viewer): RawBuilder<unknown> {
  const eb = expressionBuilder<Database, 'contact'>()
  const own = eb.or(OWN_CONTACT_RULES.map((rule) => rule(eb, scope, viewer)))
  const deals = sql`d.deleted_at is null and d.merged_into_id is null
    and ${dealInScope(dealColumns('d'), scope, viewer)}`
  return sql`
    select contact.id from contact where ${own}
    union all
    select d.primary_contact_id from deal d where ${deals}
    union all
    select p.contact_id from deal_participant p join deal d on d.id = p.deal_id where ${deals}`
}
```

- Что делает: собирает id всех контактов, которые открывают их владелец, создатель и видимые сделки, основной контакт и участники.
- Почему здесь: `contacts/scope.ts` — единственное место правила охвата; правила владельца и создателя берутся из того же списка, что у остальных экранов.
- Без него: роль «все сделки, только свои контакты» ждала счётчик «телефон є» 2,5 с: база читала сделки каждого контакта отдельно.
- Требование: [Что сделать, п. 7 и 10](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: правило о сделках записано второй раз, рядом с DEAL_RULE. Разойтись им не дают `contacts/scope.test.ts` (набор равен прежним правилам у каждого охвата) и `deals/contact-scope-lists.test.ts` (18 сочетаний охватов и ключ API).

## 3. Отбор сделок по контакту

Code: `apps/api/src/filters/compile.ts:851-855` · key lines: 852, 855
```ts
const dealContactExists: RecordExists = (own, _scope, viewer) => sql<SqlBool>`(
  (deal.primary_contact_id in (
    select contact.id from contact
    where contact.deleted_at is null and contact.merged_into_id is null and ${own}) is true)
  and ${dealContactInScopeSql(viewer)})`
```

- Что делает: контакт подходит по полям и виден. Чаще всего видимость решает сама сделка, остальные контакты сверяются с набором: оба условия — в `dealContactInScopeSql`.
- Почему здесь: через это условие идут все отборы сделок по имени, телефону и email — страница, счётчик, итог и выгрузка.
- Без него: набор был бы готов, но отбор по-прежнему проверял бы контакт у каждой сделки.
- Требование: [Что сделать, п. 7 и 10](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: у этой же роли узкий отбор стал дольше на 25–35 мс (7 цифр телефона: 351 → 386). «Не містить» по-прежнему не находит сделку с невидимым контактом — это проверяет тест списков.

## 4. Сортировка сделок по контакту

Code: `apps/api/src/deals/board.ts:574-588` · key lines: 577, 586
```ts
const sortContact = (ctx: DealContext) => {
  const { read } = ctx.permissions.scopes.contacts
  // В выдаче — только видимые сделки (dealsWhere).
  const scope = dealsShowTheirContacts(ctx.scope.read, read) ? 'all' : read
  return ctx.db
    .selectFrom('contact')
    .select([
      'contact.id',
      sortableContactName(
        sql`concat_ws(' ', contact.first_name, nullif(contact.last_name, ''))`,
      ).as('name'),
    ])
    .where(contactSetPredicate(scope, ctx.viewer))
    .as('sort_contact')
}
```

- Что делает: готовит имена контактов отдельной выборкой, которую список присоединяет один раз. Если охват контактов не уже охвата сделок, видимость уже доказана сделкой.
- Почему здесь: сортировки списка описаны в этом файле; имя из корзины закрывает то же выражение, что и раньше.
- Без него: имя искалось подзапросом у каждой из 220 тысяч сделок: 0,9 с у администратора и 2,8 с у роли «контакты свои».
- Требование: [Что сделать, п. 14](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: ошибка в сравнении охватов выдала бы порядком чужие имена. Её ловит намеренная поломка: проверка охвата снята — падают 8 тестов из 21. У роли «контакты свои» остаётся 1,02–1,03 с при цели 1 с.

## 5. Слово, которое есть почти у каждого

Code: `apps/api/src/search/match.ts:126-144` · key lines: 135, 137
```ts
export async function rankedRows<T>(
  db: Kysely<Database>,
  build: (matches: TextMatches) => { execute(): Promise<T[]> },
  count = GROUP_ROWS,
  few?: () => Promise<T[] | null>,
  nearest?: NearestSearch<T>,
): Promise<T[]> {
  for (const threshold of STRONG_SIMILARITIES) {
    await setSimilarityThreshold(db, threshold)
    if (threshold === 1 && nearest && (await isCommonText(db, nearest.match, 'similar'))) {
      const rows = await nearest.find()
      if (rows.length >= count) return rows
    }
    const rows = await build('similar').execute()
    if (rows.length >= count) return rows
  }
  await setSimilarityThreshold(db, WORD_SIMILARITY_THRESHOLD)
  return (await few?.()) ?? build('all').execute()
}
```

- Что делает: если слово есть хотя бы у четверти из 200 контактов, сначала ищет среди первых 3000 записей в порядке выдачи. Не набралось — прежний поиск.
- Почему здесь: ступени поиска уже были здесь, и ими пользуются шапка, окна и список контактов.
- Без него: похожесть считалась у всех 150 тысяч контактов: 1,7–3,9 с вместо 0,14–0,23 с.
- Требование: [Что сделать, п. 14](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: проба по 200 контактам решает только путь, не ответ. Тест сравнивает первые записи с полным поиском и отдельно — случай, когда свой клиент далеко в списке.

## 6. То же слово на экране «Дублі»

Code: `apps/api/src/search/match.ts:181-187` · key lines: 184, 185
```ts
    if (await isCommonText(db, match, 'all')) {
      // Слово почти у всех: имена сравниваются только у `ids`, а не у каждого контакта проекта.
      const found = await sql<{ id: string }>`
        select id from ${asked.select(sql`${CONTACT_NAME}`.as('text'))} named
        where ${textMatch(match.q, match.pattern, 'all')}`.execute(db)
      return new Set(found.rows.map((row) => row.id))
    }
```

- Что делает: сравнивает имена только у контактов, которые уже попали в группы дублей.
- Почему здесь: группы собраны до поиска, и здесь известны их id.
- Без него: поиск «имя и слово у всех» на «Дублях» шёл 1,6–2,0 с вместо 0,5–0,9 с.
- Требование: [Что сделать, п. 13 и 14](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: у обычного слова остаётся прежний путь по индексу. Выдачу обоих путей сверяет тест.

## 7. Запрос из двух знаков

Code: `apps/api/src/search/match.ts:77-81` · key lines: 78, 80
```ts
export function textCandidates(view: string, q: string, pattern: string, matches: TextMatches) {
  if (matches === 'similar' || q.length > 2) return candidates(view, textMatch(q, pattern, matches))
  return sql<string>`(${candidates(view, sql`text ilike ${pattern}`)}
    union ${candidates(view, textMatch(q, pattern, 'similar'))})`
}
```

- Что делает: ищет подстроку и похожие слова двумя запросами и складывает найденное.
- Почему здесь: через эту функцию кандидатов берут контакты, сделки и организации.
- Без него: цифры «06» в шапке искались 0,84–0,88 с вместо 0,37–0,43 (95 %, EPYC 7763): индекс две буквы не ищет, и похожесть считалась у каждой строки.
- Требование: [Что сделать, п. 13](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: две буквы в шапке и в окне сделки не ускорились, в main почти столько же: «ма» у администратора — 1,2 с в шапке при цели 0,5 и 1,3 с в окне сделки при цели 1. Поиск всеми написаниями вместо ILIKE пробовали, выигрыша не было, код убран. `search/two-characters.test.ts` сверяет ответы API и проходит на прежнем коде тоже.

## 8. День периода — готовой датой

Code: `apps/api/src/tasks/list.ts:364-372` · key lines: 369, 372
```ts
    const start = query.period.endsWith('_week')
      ? sql`cast(date_trunc('week', ${today}) as date)`
      : today
    // День — готовой датой: внутри условия база его заранее не знает, ждёт треть всех задач и
    // выбирает долгий план (тикет crm-build/26). Считает его по-прежнему она, часами проекта.
    const { day } = await ctx.db
      .selectNoFrom(sql<string>`cast(${start} as text)`.as('day'))
      .executeTakeFirstOrThrow()
    const base = dateSql(day)
```

- Что делает: сначала спрашивает у базы понедельник или сегодняшний день, потом ставит его в запрос числом.
- Почему здесь: с личным поясом день уже приходил готовым; эта ветка — для тех, у кого пояс проекта.
- Без него: база не знала день заранее, ждала треть всех задач и выбирала долгий план: 222 мс вместо 69.
- Требование: [Что сделать, п. 18](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: на одну короткую команду больше. Полночь между двумя командами не страшна: момент «сейчас» у запроса один.

## 9. Отмена больше 65 535 сделок

Code: `apps/api/src/deals/scope.ts:81-96` · key lines: 92
```ts
export async function closedDealIds(
  db: Kysely<Database>,
  access: PipelineAccess,
  ids: readonly (string | null)[],
): Promise<ReadonlySet<string>> {
  const asked = [...new Set(ids.filter((id) => id !== null))]
  if (access === 'all' || asked.length === 0) return new Set()
  const rows = await db
    .selectFrom('deal')
    .select('id')
    // Массивом: параметров в запросе не больше 65 535, а у массовой операции сделок бывает больше.
    .where(sql<SqlBool>`id = any(${asked}::uuid[])`)
    .where(sql<SqlBool>`not ${pipelineInAccess(sql.ref('pipeline_id'), access)}`)
    .execute()
  return new Set(rows.map((row) => row.id))
}
```

- Что делает: передаёт все id одним параметром-массивом.
- Почему здесь: сделки закрытых воронок убирает из отчёта отмены только эта функция.
- Без него: у человека со списком воронок предпросмотр и запуск отмены 70 000 сделок отвечали 500.
- Требование: [Что сделать, п. 19](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: на 70 000 сделок проверено замером: предпросмотр 8,5–8,9 с, запуск 9,1 с. До конца фоновую отмену такого размера не ждали.

## 10. Ночная очистка корзины

Code: `apps/api/src/deals/store.ts:360-373` · key lines: 362, 364
```ts
export async function lockDealChains(db: Kysely<Database>, ids: readonly string[]) {
  const { rows } = await sql<{ id: string }>`
    with recursive chain(id) as (
      select d.id from deal d where d.id = any(${[...ids]}::uuid[])
      union
      select d.id from deal d join chain on d.merged_into_id = chain.id
    )
    select id from chain
  `.execute(db)
  return lockDeals(
    db,
    rows.map((row) => row.id),
  )
}
```

- Что делает: одной командой находит слитые сделки всей цепочки и блокирует их вместе с просроченными.
- Почему здесь: блокировка сделок одна на слияние, откат и очистку; остальные запросы рядом тоже перешли на массив.
- Без него: очистка больше 65 535 просроченных сделок упёрлась бы в предел параметров, а цепочки читались бы по одной.
- Требование: [Что сделать, п. 20](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: названный в тикете запрос по контактам уже передавал массив с #488; тот же предел нашёлся рядом, у сделок, файлов и в отмене строк товаров. Тесты берут 66 000 записей каждого вида.

## 11. Тело без размера

Code: `apps/api/src/app.ts:329-336` · key lines: 334, 335
```ts
        // Увеличенный предел — только телу с объявленным размером: размер сверяется по заголовку, и
        // без входа такое тело не читается. Тело без размера предел читает целиком, до проверки
        // входа, поэтому ему — обычный (тикет crm-build/26).
        // `has`, как у самого bodyLimit: пустой заголовок — тоже заголовок.
        const { headers } = c.req.raw
        if (!headers.has('content-length') || headers.has('transfer-encoding')) {
          return usualBody(c, next)
        }
```

- Что делает: даёт увеличенный предел только запросу, который назвал размер тела. Остальным — обычные 100 КБ.
- Почему здесь: пределы тела выбираются здесь, до проверки входа.
- Без него: до 3 МБ от человека без входа сервер читал целиком и лишь потом отвечал 401.
- Требование: [Что сделать, п. 15](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: клиент API, который шлёт большое тело потоком, без размера, теперь получит 413. Браузер и обычные библиотеки размер называют.

## 12. «Рахуємо…» в выборе

Code: `apps/web/src/routes/deals/list/list-view.tsx:672-676` · key lines: 676
```tsx
  const known = count.isError ? undefined : count.data
  /** Число текстом — одно на счётчик, выбор и массовое действие; ещё считается или не вышло — словами. */
  const total = known
    ? `${formatter.formatNumber(known.count)}${known.approximate ? '+' : ''}`
    : t(count.isError ? 'countUnknown' : 'countPending')
```

- Что делает: пока счётчик считает — «Рахуємо…», при отказе — «кількість невідома».
- Почему здесь: этот текст один на счётчик, строку выбора и окно массового действия.
- Без него: выбор «всё по фильтру» говорил «кількість невідома», хотя число вот-вот придёт.
- Требование: [Что сделать, п. 8](../issues/26-speed-leftovers.md#что-сделать)
- Риски и пробелы test-ов: смена отбора снимает выбор, поэтому увидеть это при обычной работе трудно; на снимках счётчик сброшен намеренно.

## 13. Что сознательно не меняли

- Общую нагрузку 20 менеджеров: она и раньше укладывалась в цель, и правки её не ускоряют. Выигрыш — у отдельных ролей и запросов.
- Перегрузку без пауз: на слабом процессоре четверть ответов дольше 2 с. Решение управляющей сессии — ради неё код не усложнять.
- Сочетания отборов задач по дате создания контакта: до 1,6 с у тимлида. Пробный вариант с набором людей выигрыша не дал.
- Новых индексов и миграций нет: сортировка и отбор по дате создания укладываются в 0,5 с и без индекса.
- Соединения `uuid::text` в переносе Pipedrive только измерены.

## 14. Как проверено

Локально ничего не запускалось: по условию поручения тесты и замеры идут на GitHub. Обе версии мерились в одном запуске, на одной машине, по очереди; ответы сверялись посимвольно. Отличались только 80 ответов счётчика: прежняя версия отдавала «10 000+», новая — точное число. Тесты прав и поиска по двум знакам проходят и на прежнем коде. Каждое новое правило ломали намеренно, тесты поймали все поломки. Числа, номера запусков и то, что не проверено, — в «Результате» тикета.

## Проверить себя

1. Роль видит все сделки, но только свои контакты. Почему сортировка не ставит чужие имена по алфавиту?
   - Ответ: Охват контактов уже охвата сделок, поэтому список имён собирается только из набора видимых. Сделка с чужим контактом имени не получает и стоит как пустая.
   - Строки: `apps/api/src/deals/board.ts:574-588`
2. Слово есть у всех, а свой клиент — на 99 999-м месте. Найдёт ли его менеджер?
   - Ответ: Да. Среди первых 3000 записей нужных не набралось, и поиск идёт прежним путём по всем.
   - Строки: `apps/api/src/search/match.ts:126-144`
3. Запрос «ІК» и контакт «Erika» со знаком кельвина вместо «k». Кто его находит?
   - Ответ: Подстрока через ILIKE: она сводит оба знака к одной строчной букве. Похожие слова его не нашли бы: совпадение в середине слова.
   - Строки: `apps/api/src/search/match.ts:77-81`
