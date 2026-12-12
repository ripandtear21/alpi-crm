# Code story — crm-pipedrive-sync 01: Клиент Pipedrive: API v2, страницы курсором, учёт бюджета токенов

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 01 · PR: - · Language: ru

## 1. Что было не так

Клиент `apps/api/src/pipedrive-filters/client.ts` ходил только в v1 и листал списки через `start`/`limit`. Основные сущности Pipedrive (сделки, контакты, организации, задачи) с 2026-08-01 есть только в v2, а v2 листает курсором. Расход дневного бюджета токенов клиент не считал. Предела расхода не было. Пауза между запросами была постоянной (100 мс). Ответ `403` от Cloudflare после `429` клиент принимал за обычную ошибку доступа, и следующий вызов снова шёл в Pipedrive.
- Требование: [Что сделать](../issues/01-pipedrive-client-v2-budget.md#что-сделать)

## 2. Вес запроса в токенах

Code: `apps/api/src/pipedrive-filters/client.ts:116-124` · key lines: 116
```ts
/**
 * Вес запроса в токенах (docs/research/pipedrive-sync.md, раздел 2): страница списка v2 — 10,
 * страница списка v1 — 20, changelog — 20, скачивание файла — 20, остальное — 10.
 */
export function requestWeight(path: string, kind: RequestKind): number {
  if (/\/(changelog|download)$/.test(path)) return 20
  if (kind === 'list') return path.startsWith('/api/v2/') ? 10 : 20
  return 10
}
```
- Что делает: даёт вес запроса по таблице тикета. Страница списка v2 стоит 10, страница списка v1 — 20, changelog и скачивание файла — 20, всё остальное — 10. Вид запроса (`list` или `one`) задаёт метод клиента: `getAll` и `getAllCursor` — `list`, `get` — `one`.
- Почему здесь: файл назван в «Where in code»; таблица весов — п. 3 тикета и раздел 2 `docs/research/pipedrive-sync.md`.
- Без него: расход не с чем сравнить с пределом `maxTokens`.
- Требование: [Что сделать, п. 3](../issues/01-pipedrive-client-v2-budget.md#что-сделать)
- Риски и пробелы test-ов: `get` по списку v1 (например, `get('/filters')` в выгрузке фильтров) считается как 10, а не 20: по пути список от объекта не отличить. Настоящие веса Pipedrive для запроса одного объекта меньше 10; таблица тикета их завышает. Сверка с настоящим расходом — пробный прогон, тикет 05.

## 3. Счётчик расхода и предел maxTokens

Code: `apps/api/src/pipedrive-filters/client.ts:161-175` · key lines: 161
```ts
  function charge(weight: number, what: string): void {
    if (blocked) throw blockedError()
    if (maxTokens !== null && spent + weight > maxTokens) {
      throw new PipedriveBudgetExceeded(
        `Бюджет токенов Pipedrive исчерпан: израсходовано ${spent} из ${maxTokens}, ${what} стоит ${weight}`,
      )
    }
    const day = utcDay(now())
    if (day !== today) {
      today = day
      spentToday = 0
    }
    spent += weight
    spentToday += weight
  }
```
- Что делает: перед каждой отправкой, включая повтор после `429`, проверяет блокировку и предел. Если запрос вывел бы расход за `maxTokens`, бросает `PipedriveBudgetExceeded`, и `fetch` не вызывается. Иначе прибавляет вес к общему счётчику и к счётчику суток (UTC); со сменой суток дневной счётчик обнуляется.
- Почему здесь: п. 3 и 4 тикета; проверка стоит до `send`, поэтому запрос сверх предела не уходит.
- Без него: фоновые загрузки (тикеты 19, 20) не смогут остановиться на своей доле суток.
- Требование: [Что сделать, п. 3–4](../issues/01-pipedrive-client-v2-budget.md#что-сделать); [Лимиты API](../spec.md#лимиты-api-тикеты-01-19-20)
- Риски и пробелы test-ов: вес списывается до ответа — и за запрос, который упал по сети. Сутки считаются по UTC; Pipedrive сбрасывает бюджет в полночь по поясу своего сервера, этот пояс не записан. Остаток самого Pipedrive (`x-ratelimit-*`, `x-daily-requests-left`) запоминается в `remember` и виден в `budget()`; название дневного заголовка `x-daily-requests-left` в документах проекта не подтверждено — его снимет тикет 05.

## 4. Один экземпляр — и v1, и v2

Code: `apps/api/src/pipedrive-filters/client.ts:219-226` · key lines: 219
```ts
    if (!SAFE_PATH.test(path)) throw new PipedriveError(`Недопустимый путь запроса к Pipedrive`)
    const url = new URL((VERSIONED_PATH.test(path) ? base.origin : base.href) + path)
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value))
    const what = `GET ${path}`
    const weight = requestWeight(path, kind)

    for (let attempt = 1; ; attempt++) {
      charge(weight, what)
```
- Что делает: путь с префиксом `/api/v2/`, `/api/v1/` или `/v1/` идёт от корня хоста (`base.origin`), путь без префикса — от `baseUrl` (по умолчанию прежний `https://api.pipedrive.com/v1`). Путь по-прежнему проверяется `SAFE_PATH`: только буквы, цифры и «/». `baseUrl` проверяет `parseBaseUrl`: только https, без логина, запроса и фрагмента.
- Почему здесь: п. 1 тикета — «одним экземпляром (путь с префиксом версии)».
- Без него: для v2 понадобился бы второй клиент со своим счётчиком, и общий расход разошёлся бы.
- Требование: [Что сделать, п. 1, 8](../issues/01-pipedrive-client-v2-budget.md#что-сделать)
- Риски и пробелы test-ов: прежние адреса выгрузки фильтров не изменились — это проверяют `client.test.ts`, `export.test.ts` и `cli/pipedrive-filters.test.ts` без правок.

## 5. 403 после 429 — остановка

Code: `apps/api/src/pipedrive-filters/client.ts:246-250` · key lines: 246
```ts
      if (res.status === 403 && rateLimited) {
        await res.body?.cancel()
        blocked = true
        throw blockedError()
      }
```
- Что делает: после ответа `429` (флаг `rateLimited` держится до первого успешного ответа) ответ `403` ставит клиент в состояние блокировки. Клиент бросает `PipedriveBlocked`; следующие вызовы бросают её же в `charge`, ничего не отправляя.
- Почему здесь: spec, «Лимиты API»: «`403` от Cloudflare после `429` — остановка до следующего запуска, не повторы».
- Без него: синхронизация продолжала бы стучаться в заблокированный API.
- Требование: [Что сделать, п. 6](../issues/01-pipedrive-client-v2-budget.md#что-сделать)
- Риски и пробелы test-ов: `403` без предшествующего `429` — по-прежнему обычная `PipedriveError` (отдельный тест). Блокировка живёт в экземпляре: новый экземпляр, созданный тем же процессом, снова пойдёт в Pipedrive.

## 6. Обход курсором

Code: `apps/api/src/pipedrive-filters/client.ts:300-318` · key lines: 300
```ts
    async *getAllCursor(path, query) {
      let cursor: string | null = null
      for (;;) {
        const pageQuery: Query = { ...query, limit: PAGE_LIMIT }
        if (cursor !== null) pageQuery.cursor = cursor
        const body = await request(path, pageQuery, 'list')
        if (body.data === null || body.data === undefined) return
        if (!Array.isArray(body.data)) {
          throw new PipedriveError(`Pipedrive прислал не список: GET ${path}`)
        }
        yield body.data
        const next = (body.additional_data as { next_cursor?: unknown } | null | undefined)
          ?.next_cursor
        if (typeof next !== 'string' || next === '') return
        // Тот же курсор ещё раз — бесконечный обход; число страниц не ограничено, а это — да.
        if (next === cursor) throw new PipedriveError(`Pipedrive вернул тот же курсор: GET ${path}`)
        cursor = next
      }
    },
```
- Что делает: асинхронный итератор отдаёт страницы по одной: следующая страница запрашивается, только когда вызывающий её просит. Останавливается на пустом или отсутствующем `next_cursor` и на `data: null`. Тот же курсор второй раз — ошибка, а не бесконечный обход. Курсор, переданный в `query`, служит точкой продолжения.
- Почему здесь: п. 2 тикета — «асинхронный итератор страниц, чтобы загрузка не держала всё в памяти».
- Без него: первичная загрузка (тикет 15) не получила бы сделки и контакты из v2.
- Требование: [Что сделать, п. 2](../issues/01-pipedrive-client-v2-budget.md#что-сделать)
- Риски и пробелы test-ов: предела числа страниц нет (у `getAll` он 1000): 500 тыс. задач по 500 — уже 1000 страниц. От цикла защищает только сравнение с прошлым курсором; цикл через два разных курсора не пойман.

## 7. Что сознательно не меняли

- Интерфейс `PipedriveClient` (только `get` и `getAll`) остался прежним: его реализует подставной клиент в `export.test.ts`, который тикет просит не править. Новые методы — в `PipedriveSyncClient`, его возвращает `createPipedriveClient`.
- Токен и раньше шёл в заголовке `x-api-token`, а не в адресе; тексты ошибок не берут тело ответа, заголовки и текст ошибки `fetch`.
- `PIPEDRIVE_MIN_INTERVAL_MS` остался (100 мс), теперь он выводится из `PIPEDRIVE_REQUESTS_PER_SECOND`.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-filters/client.test.ts apps/api/src/pipedrive-filters/export.test.ts apps/api/src/cli/pipedrive-filters.test.ts` — exit 0, 45 тестов.
- gate fast (lint и typecheck) — exit 0.
- Десять мутантов (пустой курсор, предел `maxTokens`, `403` после `429`, флаг блокировки, флаг `429`, остаток из заголовков, путь с версией, вес v2, смена суток, повтор курсора) — все роняют `client.test.ts`.
- Тест токена: текст, `String`, `stack` и `inspect` ошибок девяти сценариев (сеть, `401`, `429` подряд, `429` дневной, `403`, `429` и `403`, не JSON, курсор не список, бюджет), а также `String`, JSON и `inspect` клиента и `budget()` — без строки токена.

## Проверить себя

1. Почему проверка `maxTokens` стоит внутри цикла повторов, а не один раз перед ним?
   - Ответ: каждый повтор после `429` — отдельный запрос с тем же весом; проверка в `charge` перед каждой отправкой не пускает повтор сверх предела.
   - Строки: `apps/api/src/pipedrive-filters/client.ts:161-175`, `apps/api/src/pipedrive-filters/client.ts:219-226`
2. Что сделает клиент на втором вызове после пары ответов `429`, `403`?
   - Ответ: бросит `PipedriveBlocked` в `charge`, не вызвав `fetch`: флаг `blocked` ставится при `403` после `429` и больше не снимается.
   - Строки: `apps/api/src/pipedrive-filters/client.ts:161-162`, `apps/api/src/pipedrive-filters/client.ts:246-250`
3. Почему новые методы не добавлены в `PipedriveClient`?
   - Ответ: подставной клиент в `export.test.ts` объявлен как `PipedriveClient`; новые обязательные методы сломали бы typecheck теста, который тикет просит не менять.
   - Строки: `apps/api/src/pipedrive-filters/client.ts:45-78`, `apps/api/src/pipedrive-filters/export.test.ts:88-88`

## 9. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] `getAllCursor` не ограничен по числу страниц и ловит только повтор того же курсора (apps/api/src/pipedrive-filters/client.ts:300-318, :313): при чередовании двух курсоров без `maxTokens` обход бесконечен — хранить множество виденных курсоров или требовать `maxTokens` у фоновых загрузок (тикеты 15, 19).
> Noted: [low] `get('/filters')` весит 10 вместо 20 по таблице тикета (client.ts:277) — список v1 по пути не отличить; сверка с настоящими весами — тикет 05.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 60855
> Could not verify: принимает ли настоящий Pipedrive заголовок x-api-token в v2 и отдаёт ли x-daily-requests-left — проверит пробный прогон (тикет 05).

Code: `apps/api/src/pipedrive-filters/client.ts:300-318` · key lines: 300

```ts
    async *getAllCursor(path, query) {
      let cursor: string | null = null
      for (;;) {
        const pageQuery: Query = { ...query, limit: PAGE_LIMIT }
        if (cursor !== null) pageQuery.cursor = cursor
        const body = await request(path, pageQuery, 'list')
        if (body.data === null || body.data === undefined) return
        if (!Array.isArray(body.data)) {
          throw new PipedriveError(`Pipedrive прислал не список: GET ${path}`)
        }
        yield body.data
        const next = (body.additional_data as { next_cursor?: unknown } | null | undefined)
          ?.next_cursor
        if (typeof next !== 'string' || next === '') return
        // Тот же курсор ещё раз — бесконечный обход; число страниц не ограничено, а это — да.
        if (next === cursor) throw new PipedriveError(`Pipedrive вернул тот же курсор: GET ${path}`)
        cursor = next
      }
    },
```
