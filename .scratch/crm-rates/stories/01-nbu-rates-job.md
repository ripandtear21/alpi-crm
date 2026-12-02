# Code story — crm-rates 01: Курсы НБУ: таблица по датам и ежедневная загрузка фоновой задачей

Kind: pr · Epic: crm-rates · Ticket: 01 · PR: - · Language: ru

## 1. Что было не так

Кода курсов в CRM не было. Итогам сделок в гривнах (тикет 02 эпика) нужен официальный курс НБУ на дату, а за выходные — последний рабочий курс. Тикет заводит таблицу курсов, загрузку из НБУ, функцию «курс на дату» и фоновую задачу, которая дважды в день догружает недостающие даты.
- Требование: [Что сделать](../issues/01-nbu-rates-job.md#что-сделать), [Модель](../spec.md#модель)

## 2. Таблица курсов без project_id и RLS

Code: `packages/db/migrations/0035_exchange_rate.ts:15-27` · key lines: 18, 19, 20, 22, 26
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table exchange_rate (
      rate_date date not null,
      currency text not null check (currency in ('EUR', 'USD')),
      rate numeric(18, 6) not null check (rate > 0),
      source text not null default 'nbu' check (source in ('nbu', 'seed')),
      fetched_at timestamptz not null default now(),
      primary key (rate_date, currency)
    )
  `.execute(db)
  await sql`grant select, insert, update on exchange_rate to alpi_app`.execute(db)
}
```
- Что делает: одна строка — курс одной валюты на одну дату. Первичный ключ `(rate_date, currency)` не даёт задвоить курс. Роль приложения читает, добавляет и правит строки, но не удаляет.
- Почему здесь: тикет называет `packages/db/migrations/**`. Спецификация решила, что курс НБУ — общий справочник, а не данные проекта, поэтому у таблицы нет `project_id` и RLS.
- Без него: курсы негде хранить, и правило «последний курс не позже даты» потребовало бы ходить в НБУ на каждый запрос итогов.
- Требование: [Done when](../issues/01-nbu-rates-job.md#done-when), пункт 1
- Риски и пробелы test-ов: `apps/api/src/rates/migration.test.ts` сравнивает права роли приложения на таблицы и столбцы до и после миграции. Права на функции и последовательности не сравниваются: миграция их не создаёт.

## 3. Запрос к НБУ: таймаут и ошибки без тела ответа

Code: `apps/api/src/rates/nbu.ts:56-84` · key lines: 58, 61, 63, 69, 74, 75, 77
```ts
): Promise<NbuRate | null> {
  const what = `курс ${currency} на ${date}`
  const timeoutMs = options.timeoutMs ?? NBU_TIMEOUT_MS
  // Таймер setTimeout, а не AbortSignal.timeout: его подменяют поддельные часы теста.
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal
  const url = `${NBU_EXCHANGE_URL}?valcode=${currency}&date=${date.replaceAll('-', '')}&json`
  let body: unknown
  try {
    const res = await options.fetch(url, { signal, headers: { accept: 'application/json' } })
    if (!res.ok) {
      await res.body?.cancel()
      throw new NbuError(`НБУ ответил ${res.status} на запрос: ${what}`)
    }
    body = await res.json()
  } catch (error) {
    if (error instanceof NbuError) throw error
    if (timeout.signal.aborted) {
      throw new NbuError(`НБУ не ответил за ${timeoutMs / 1000} с: ${what}`, { cause: error })
    }
    if (error instanceof SyntaxError) throw new NbuError(`НБУ прислал не JSON: ${what}`)
    // Сбой сети или остановка задачи: текст ошибки fetch данных ответа не несёт.
    throw new NbuError(`НБУ недоступен: ${what}`, { cause: error })
  } finally {
    clearTimeout(timer)
  }
  return parseRate(body, currency, what)
}
```
- Что делает: запрашивает курс одной валюты на дату по постоянному адресу. Через 10 с запрос обрывается. Ошибка HTTP, таймаут, не-JSON и сбой сети становятся `NbuError` с валютой, датой и кодом ответа.
- Почему здесь: тикет задаёт адрес, разбор `rate` и `exchangedate` и таймаут 10 с. Таймер — `setTimeout`, а не `AbortSignal.timeout`, чтобы тест на поддельных часах проверил значение по умолчанию (комментарий в строке 59).
- Без него: зависший НБУ держал бы задачу до её срока в pg-boss (30 минут), а текст ответа НБУ попадал бы в журнал задач.
- Требование: [Done when](../issues/01-nbu-rates-job.md#done-when), пункт 2
- Риски и пробелы test-ов: настоящий НБУ тесты не вызывают: формат ответа взят из записанного образца с выдуманными числами (`apps/api/src/rates/fixtures/`). Если НБУ изменит формат, задача упадёт с «непонятный ответ» — это видно в журнале задач.

## 4. Курс на дату: наибольший rate_date не позже даты

Code: `apps/api/src/rates/store.ts:53-64` · key lines: 54, 59, 60, 61
```ts
): Promise<RateOnDate | null> {
  if (currency === 'UAH') return { rate: 1, rateDate: date }
  const row = await db
    .selectFrom('exchange_rate')
    .select([sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('day'), 'rate'])
    .where('currency', '=', currency)
    .where('rate_date', '<=', date)
    .orderBy('rate_date', 'desc')
    .limit(1)
    .executeTakeFirst()
  return row ? { rate: Number(row.rate), rateDate: row.day } : null
}
```
- Что делает: берёт последнюю строку валюты не позже даты. Суббота и воскресенье получают курс пятницы. UAH — всегда 1. Если строк нет — `null`.
- Почему здесь: правило «курс на дату D — строка с наибольшим `rate_date <= D`» записано в спецификации: так выходные и праздники не требуют календаря. Дату «сегодня» функция не вычисляет — её передаёт вызывающий (`todayIn`).
- Без него: в субботу и воскресенье курса бы не было, и итог в гривнах пропадал бы на выходных.
- Требование: [Done when](../issues/01-nbu-rates-job.md#done-when), пункты 4 и 5
- Риски и пробелы test-ов: мутант `=` вместо `<=` проверен один раз — падает тест выходных (раздел «Результат» тикета). Курс приходит числом JavaScript: шести знаков `numeric(18, 6)` для итогов хватает.

## 5. Окно догрузки: от отстающей валюты до завтра

Code: `apps/api/src/rates/load.ts:44-64` · key lines: 45, 47, 49, 53, 60
```ts
  const lastByCurrency = new Map(last.map((r) => [r.currency, r.day]))
  const starts = RATE_CURRENCIES.map((currency) => {
    const day = lastByCurrency.get(currency)
    return day === undefined ? addDays(options.today, -NBU_BACKFILL_DAYS) : addDays(day, 1)
  }).sort()
  const to = addDays(options.today, 1)

  const dates: IsoDate[] = []
  let saved = 0
  for (let date = starts[0] ?? to; date <= to; date = addDays(date, 1)) {
    const rates = await fetchNbuRates(date, {
      fetch: options.fetch,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    // Каждая дата — сразу в базу: повтор после сбоя продолжит с первой несохранённой.
    await saveRates(db, rates)
    dates.push(date)
    saved += rates.length
  }
  return { dates, saved }
```
- Что делает: начало окна — день после последней строки `nbu` той валюты, что отстаёт. Если строк `nbu` у валюты нет — 30 дней назад. Конец — завтра. Каждая дата сохраняется сразу.
- Почему здесь: тикет задаёт окно «от последней строки `nbu` (или 30 дней назад) до завтра включительно». Строки `seed` в расчёт начала не входят, поэтому задача их перезаписывает. Выбор «отстающей валюты» в тикете не записан: так, если на завтра пришёл только EUR, следующий запуск запросит завтра снова, а не пропустит USD.
- Без него: после сбоя повтор начинал бы с 30 дней назад или пропускал бы даты, а выдуманные курсы seed оставались бы вместо настоящих.
- Требование: [Done when](../issues/01-nbu-rates-job.md#done-when), пункт 3
- Риски и пробелы test-ов: если задача не работала долго (например, три месяца), окно начнётся с последней строки `nbu` и будет длинным. Каждая дата — два запроса подряд, срок задачи — 30 минут.

## 6. Задача rates-nbu: обработчик и два расписания

Code: `apps/api/src/jobs/jobs.ts:369-378` · key lines: 369, 373, 374
```ts
  const ratesFetch = options.ratesFetch ?? fetch
  await boss.work(QUEUES.ratesNbu, polling, async (batch) => {
    for (const job of batch) {
      await loadNbuRates(options.db, {
        fetch: ratesFetch,
        today: todayIn(TIMEZONE),
        signal: job.signal,
      })
    }
  })
```
- Что делает: обработчик очереди `rates-nbu` вызывает догрузку с «сегодня» по Киеву и сигналом задачи. Расписания — 16:30 и 09:00 по `Europe/Kyiv`, их различает ключ pg-boss (`afternoon`, `morning`).
- Почему здесь: тикет называет `QUEUES`, обработчики `boss.work` и `boss.schedule` в `apps/api/src/jobs/jobs.ts`. `ratesFetch` подставляют тесты: сеть в тестах не ходит.
- Без него: курсы не загружались бы сами, и итогам тикета 02 было бы не на чем считать.
- Требование: [Что сделать](../issues/01-nbu-rates-job.md#что-сделать), пункт 3
- Риски и пробелы test-ов: `apps/api/src/jobs/jobs.test.ts` проверяет оба расписания, ошибку задачи (состояние `retry`) и загрузку через pg-boss на подставном НБУ. Срабатывание по cron в тестах не проверяется.

## 7. Что сознательно не меняли

Курсы не отдаются через `/v1` и не показываются на экранах — это тикет 02. Выдуманные курсы `pnpm seed` — тикет 03. Вне исходной трассы, по решению оркестратора после ранней проверки: в `packages/db/src/project-isolation.test.ts` в жёсткие списки миграций, таблиц и отката добавлена `0035_exchange_rate`; в `apps/api/src/bulk/bulk.test.ts` у `startJobs` стоит `schedule: false`, чтобы расписание `rates-nbu` не вызвало настоящий НБУ из теста. Полный `pnpm test` нашёл ещё три теста миграций с жёсткими списками наката и отката (`apps/api/src/notes/migration.test.ts`, `apps/api/src/trash/migration.test.ts`, `apps/api/src/history/undo/migration.test.ts`): в них тоже добавлена `0035_exchange_rate`.

## 8. Как проверено

`pnpm vitest run apps/api/src/rates apps/api/src/jobs packages/db/src/project-isolation.test.ts` — exit 0, 62 теста. `pnpm vitest run apps/api/src/bulk/bulk.test.ts` — exit 0. Мутант `=` вместо `<=` в `apps/api/src/rates/store.ts:59`: `pnpm vitest run apps/api/src/rates/rates.test.ts` — exit 1, красный тест выходных. Восемь мутантов самопроверки в `store.ts`, `load.ts` и `nbu.ts` (UAH, `source = 'nbu'` при замене, только строки `nbu` в начале окна, отстающая валюта, конец окна — завтра, 30 дней, пустой ответ, чужая валюта) — каждый красит хотя бы один тест. `gate fast` — exit 0. `pnpm verify` — exit 0, 1609 тестов.

## Проверить себя

1. Почему начало окна догрузки считается по валюте, которая отстаёт, а не по последней строке `nbu` вообще?
   - Ответ: если на завтра НБУ уже дал EUR, но ещё не дал USD, общий максимум сдвинул бы окно за завтра, и курс USD на этот день не запросился бы никогда. По отстающей валюте следующий запуск запросит завтра снова.
   - Строки: `apps/api/src/rates/load.ts:44-49`
2. Почему строки `seed` перезаписываются, хотя начало окна по ним не считается?
   - Ответ: начало окна берётся только из строк `nbu`, поэтому даты с выдуманными курсами попадают в окно и запрашиваются. Сохранение при конфликте ключа ставит `source = 'nbu'` и настоящий курс.
   - Строки: `apps/api/src/rates/load.ts:44-64`
3. Что вернёт `rateOn` для EUR на воскресенье, если строки есть на пятницу и на понедельник?
   - Ответ: курс и дату пятницы: берётся наибольший `rate_date` не позже воскресенья, а понедельник позже.
   - Строки: `apps/api/src/rates/store.ts:53-64`

## 9. Что нашёл review и что осталось

> VERIFIED
> Consider: none
> Noted: [low] .scratch/crm-rates/stories/01-nbu-rates-job.md:3 — в заголовке Code story `PR: -`, номер PR #94 не вписан
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 90161 + 63284 = 153445
> could not verify: полный pnpm verify локально не запускался (его выполняет зелёное задание CI «verify и build» на той же голове); срабатывание по настоящему cron и ответы настоящего НБУ не проверялись.

Code: `.scratch/crm-rates/stories/01-nbu-rates-job.md:3-3` · key lines: 3

```md
Kind: pr · Epic: crm-rates · Ticket: 01 · PR: - · Language: ru
```
