# Code story — crm-integrations-api 03: Регистрации за период: GET /v1/registrations с курсором

Kind: pr · Epic: crm-integrations-api · Ticket: 03 · PR: - · Language: ru

## 1. Что было не так

Внешний сервис с ключом API мог прочитать одну регистрацию по id или регистрации одной сделки или контакта. Выгрузить все регистрации за сутки было нечем. Нужен список за период, который не теряет строк между страницами и не открывает персональных данных шире, чем прежние маршруты.
- Требование: [Что сделать, п. 2](../issues/03-registrations-list.md#что-сделать)

## 2. Видимость — та же выборка, что у прежних маршрутов

Code: `apps/api/src/registrations/registrations.ts:92-105` · key lines: 101, 102, 103
```ts
function selectVisible({ db, dealScope, viewer }: Reader) {
  return db
    .selectFrom('registration as r')
    .innerJoin('intake_source as s', 's.id', 'r.intake_source_id')
    .leftJoin('deal as d', 'd.id', 'r.deal_id')
    .selectAll('r')
    .select(['s.name as source_name', 'd.title as deal_title'])
    .select(isoMicros('r.created_at').as('cursor_at'))
    .where(
      sql<SqlBool>`case when r.deal_id is null then ${dealScope === 'all' ? sql`true` : sql`false`}
        else d.deleted_at is null and d.merged_into_id is null
          and ${dealInScope(sql.ref('d.owner_id'), dealScope, viewer)} end`,
    )
}
```

- Что делает: оставляет регистрации сделок в охвате чтения роли, не в корзине и не слитых. Регистрацию без сделки видит только охват «все». Функция существовала до тикета, новый список строится на ней.
- Почему здесь: тикет, п. 3 — те же правила, что у трёх прежних маршрутов, и фильтр в SQL, а не после выборки.
- Без него: ключ с охватом «свои» выгрузил бы регистрации чужих сделок. Отбор после выборки давал бы страницы короче `limit`. Мутанты «охват снят», «без сделки видна всем», «корзина» и «слитая» роняют `period.test.ts`.
- Требование: [Что сделать, п. 3](../issues/03-registrations-list.md#что-сделать)
- Риски и пробелы test-ов: у роли с узким охватом запрос читает и скрытые строки периода; на 10 000 скрытых — около 11 мс на тестовой базе. Охват «команда» отдельным тестом нового маршрута не проверен.

## 3. Период, источник и позиция курсора

Code: `apps/api/src/registrations/registrations.ts:249-262` · key lines: 255, 256, 257, 258, 260
```ts
export function selectPeriod(
  reader: Reader,
  { from, to, source }: Pick<RegistrationListQuery, 'from' | 'to' | 'source'>,
  after?: PagePosition,
) {
  // К UTC через Date: пояс дальше ±15:59 схема пропускает, а timestamptz — нет.
  const moment = (value: string) => sql`${new Date(value).toISOString()}::timestamptz`
  let query = selectVisible(reader).orderBy('r.created_at').orderBy('r.id')
  if (from !== undefined) query = query.where(sql<SqlBool>`r.created_at >= ${moment(from)}`)
  if (to !== undefined) query = query.where(sql<SqlBool>`r.created_at < ${moment(to)}`)
  if (source !== undefined) query = query.where('r.intake_source_id', '=', source)
  if (after) query = query.where(afterPosition(timeKey('r.created_at'), 'asc', 'r.id', after))
  return query
}
```

- Что делает: добавляет к видимым строкам промежуток `[from, to)`, источник и условие «после пары (created_at, id)», порядок — по приходу.
- Почему здесь: тикет, п. 2. Функция отдаёт запрос, а не строки, чтобы тест снимал план с того же запроса, что выполняет маршрут.
- Без него: без `id` в условии и порядке строки с равным временем терялись бы между страницами. Без приведения к UTC пояс `+23:00` дал бы ответ 500. Все эти мутанты роняют `period.test.ts`.
- Требование: [Что сделать, п. 2](../issues/03-registrations-list.md#что-сделать)
- Риски и пробелы test-ов: границы точны до миллисекунд — микросекунды в `from` и `to` отбрасываются.

## 4. Курсор: микросекунды и чужие значения

Code: `apps/api/src/registrations/registrations.ts:196-200` · key lines: 198, 199
```ts
function readCursor(raw: string | undefined, sort: string): PagePosition | null | undefined {
  if (raw === undefined) return undefined
  const position = decodePageCursor(raw, sort, 'timestamptz')
  return position && !position.v.startsWith('0000') ? position : null
}
```

- Что делает: разбирает курсор только своей сортировки. Год 0000 проходит общую проверку формы, но PostgreSQL его не принимает, поэтому такой курсор — `400`.
- Почему здесь: общий `apps/api/src/filters/page.ts` вне файлов тикета, поэтому проверка стоит в модуле регистраций.
- Без него: подделанный курсор отвечал бы 500 (мутант роняет `period.test.ts`). На базе проверено, что другие списки так и отвечают.
- Требование: [Done when](../issues/03-registrations-list.md#done-when)
- Риски и пробелы test-ов: для списков сделки и контакта год 0000 отдельным тестом не проверен, функция у них та же.

## 5. Страница и следующий курсор

Code: `apps/api/src/registrations/registrations.ts:203-219` · key lines: 209, 213, 216
```ts
async function pageOf(
  reader: Reader,
  query: ReturnType<typeof selectVisible>,
  limit: number,
  sort: string,
): Promise<Page<RegistrationView>> {
  const rows = await query.limit(limit + 1).execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    data: await toViews(reader, page),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(sort, { v: last.cursor_at, id: last.id })
        : null,
  }
}
```

- Что делает: берёт на строку больше `limit`, скрывает персональные данные через `toViews` и кладёт в курсор время последней строки до микросекунд.
- Почему здесь: эта сборка уже была в списках сделки и контакта; теперь она общая для трёх списков.
- Без него: курсор из `Date` обрезал бы время до миллисекунд и повторял строки. Мутанты «курсор до миллисекунд», «право контактов не проверено», «охват контактов снят» и по одному на `extra`, `view.extra`, `pageUrl`, `referrer` роняют `period.test.ts`.
- Требование: [Что сделать, п. 3](../issues/03-registrations-list.md#что-сделать)
- Риски и пробелы test-ов: регистрация, чья транзакция приёма закончилась позже соседней с большим `created_at`, курсором пропускается. Тест имитирует это вставкой строки задним числом, а не двумя одновременными транзакциями. Обход описан в OpenAPI: запас 10 минут по `from` и отбрасывание повторов по `id`.

## 6. Индекс под порядок выдачи

Code: `packages/db/migrations/0062_registration_created_idx.ts:8-12` · key lines: 10
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index registration_created_idx on registration (project_id, created_at, id)
  `.execute(db)
}
```

- Что делает: даёт выдаче порядок без сортировки, а проекту, периоду и курсору — условие индекса.
- Почему здесь: тикет, п. 1 называет индекс и столбцы.
- Без него: прежние индексы начинаются со сделки или контакта. Мутант «индекс без project_id» роняет тест плана.
- Требование: [Что сделать, п. 1](../issues/03-registrations-list.md#что-сделать)
- Риски и пробелы test-ов: индекс создаётся обычным `create index`, на это время запись в таблицу ждёт. Время создания на большой таблице не измерено.

## 7. Что сознательно не меняли

- Общий `apps/api/src/filters/page.ts` не правился: год 0000 в курсоре других списков остаётся ответом 500 и записан в «Результат».
- Пропуск поздно зафиксированной строки на сервере не закрыт: предела длительности приёма в коде нет, а задержка выдачи противоречит пункту 1 «Done when».

## 8. Как проверено

- `pnpm vitest run apps/api/src/registrations` — exit 0, 2 файла, 39 тестов; прежний `registrations.test.ts` не менялся.
- `pnpm vitest run packages/db/src/project-isolation.test.ts` — exit 0: миграция 0062 применяется, откатывается и применяется заново.
- `gate fast` — exit 0 (lint и typecheck).
- 20 мутантов в копии дерева. 19 красные сразу. «Порядок без id» выжил: порядок давал сам индекс. Тест дополнен чтением без индексов, и мутант стал красным.

## Проверить себя

1. Почему курсор хранит время строкой из базы, а не `createdAt` из ответа?
   - Ответ: база хранит микросекунды, а `createdAt` — миллисекунды. Обрезанное время меньше настоящего, и следующая страница повторила бы строки той же миллисекунды.
   - Строки: `apps/api/src/registrations/registrations.ts:203-219`
2. Сервис каждый час продолжает выгрузку точно с последнего `createdAt`. Что он может потерять?
   - Ответ: регистрацию, чей приём начался раньше последней полученной, а закончился после чтения. Нужен запас по `from` и отбрасывание повторов по `id`.
   - Строки: `apps/api/src/registrations/registrations.ts:249-262`
3. Ключ с охватом «свои» запросил 50 строк, а в периоде большинство сделок чужие. Почему страница полная?
   - Ответ: охват стоит в условии запроса, и `limit` считает уже видимые строки.
   - Строки: `apps/api/src/registrations/registrations.ts:92-105`

## 9. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-integrations-api/03, голова 3fbf5749. Узкая проверка последней правки (f260de60..3fbf5749): слияние свежего main, описания двух маршрутов, снятый export; код выборки, тесты и миграция не менялись.
> - Описания совпадают с кодом: закрыты имя, phone, phoneRaw, dialCode, email, адрес страницы, referrer, view.extra и extra (`apps/api/src/registrations/registrations.ts:136-169`).
> - Совет для выгрузки (from на 10 минут раньше, повторы по id) обещает только снизить риск пропуска.
>
> Проверено: тесты модуля registrations — 0 (39), gate fast — 0, story-check — 0. Полное ревью — в комментарии MAX-REVIEW.
>
> Could not verify: две одновременные транзакции приёма — пропуск поздней строки проверен вставкой задним числом.
> CI: прогон 50913666200 на 7786cd62 (код тикета прежний, из main пришла правка теста #375) — зелёный.
>
> Consider: none
> Noted: none
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 121862

Code: `apps/api/src/registrations/registrations.ts:136-169` · key lines: 136

```ts
    name: person(row.name),
    phone: person(row.phone),
    phoneRaw: person(row.phone_raw),
    dialCode: person(row.dial_code),
    email: person(row.email),
    form: row.form,
    webinar: row.webinar,
    planName: row.plan_name,
    pageUrl: person(row.page_url),
    referrer: person(row.referrer),
    utmSource: row.utm_source,
    utmMedium: row.utm_medium,
    utmCampaign: row.utm_campaign,
    utmTerm: row.utm_term,
    utmContent: row.utm_content,
    adId: row.ad_id,
    gclid: row.gclid,
    gbraid: row.gbraid,
    wbraid: row.wbraid,
    fbclid: row.fbclid,
    fbp: row.fbp,
    fbc: row.fbc,
    userAgent: row.user_agent,
    extra: contactVisible ? row.extra : {},
    // Просмотр вебинара (тикет crm-intake/08, миграция 0030): null view_updated_at — просмотра не
    // было. Лишние ключи платформы (view_extra) скрыты вне охвата контактов, как `extra`.
    view:
      row.view_updated_at === null
        ? null
        : {
            startedAt: iso(row.view_started_at),
            finishedAt: iso(row.view_finished_at),
            minutes: row.view_minutes,
            extra: contactVisible ? row.view_extra : null,
```
