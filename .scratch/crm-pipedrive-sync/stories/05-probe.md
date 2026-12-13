# Code story — crm-pipedrive-sync 05: Пробный прогон: числа нашего Pipedrive без персональных данных

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 05 · PR: - · Language: ru

## 1. Что было не так

Решения владельца 2026-12-04 (вопросы В1, В3, В5, В11, В12, В13) зависят от чисел нашего Pipedrive: сколько сделок без контакта, сколько пар «контакт и воронка» с двумя открытыми сделками, какие валюты, какой расход бюджета, с какой даты начинается changelog. Этих чисел не было: в `docs/research/pipedrive-sync.md` они помечены «проверить». Команды, которая сняла бы их без персональных данных в отчёте, не было.
- Требование: [Что сделать](../issues/05-probe.md#что-сделать)

## 2. Заголовки лимита — обёртка над fetch

Code: `apps/api/src/pipedrive-sync/probe.ts:180-199` · key lines: 184
```ts
export function recordLimitHeaders(inner: typeof fetch) {
  const seen = new Map<string, { first: string; last: string }>()
  const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await inner(input, init)
    res.headers.forEach((value, name) => {
      if (!LIMIT_HEADER.test(name)) return
      const shown = /^-?\d+(\.\d+)?$/.test(value.trim()) ? value.trim() : '(не число)'
      const prev = seen.get(name)
      seen.set(name, { first: prev?.first ?? shown, last: shown })
    })
    return res
  }) as typeof fetch
  return {
    fetch: wrapped,
    headers: (): LimitHeader[] =>
      [...seen.entries()]
        .map(([name, v]) => ({ name, ...v }))
        .sort((a, b) => a.name.localeCompare(b.name)),
  }
}
```
- Что делает: оборачивает `fetch`, который получает клиент Pipedrive. С каждого ответа запоминает заголовки, похожие на заголовки лимита (`ratelimit`, `daily`, `requests-left`, `retry-after`, `quota`, `token`): значение в первом и в последнем ответе. Значение не числом заменяется на «(не число)».
- Почему здесь: п. 5 тикета просит «заголовки `x-ratelimit-*` и другие заголовки лимита из ответа». Клиент `pipedrive-filters/client.ts` хранит только четыре известных заголовка, а бриф запрещает его менять.
- Без него: в отчёте были бы только четыре заголовка, которые клиент уже знает; неизвестные (например, настоящее имя дневного остатка) прогон бы не увидел.
- Требование: [Что сделать, п. 5](../issues/05-probe.md#что-сделать)
- Риски и пробелы test-ов: поддельный Pipedrive шлёт четыре заголовка лимита и один посторонний (`x-request-id`); тест проверяет, что посторонний не попал. Каких заголовков на самом деле присылает Pipedrive — покажет настоящий прогон.

## 3. Предел расхода и неполный отчёт

Code: `apps/api/src/pipedrive-sync/probe.ts:202-232` · key lines: 218
```ts
export async function probePipedrive(options: ProbeOptions): Promise<ProbeResult> {
  const recorder = recordLimitHeaders(options.fetch ?? fetch)
  const client = createPipedriveClient({
    token: options.token,
    maxTokens: options.maxTokens,
    fetch: recorder.fetch,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  })
  const result: ProbeResult = {
    date: options.now.toISOString().slice(0, 10),
    maxTokens: options.maxTokens,
    stopped: null,
    skipped: [],
    limits: [],
    budget: null,
  }
  try {
    await collect(client, result, options.log ?? (() => {}))
  } catch (error) {
    if (!(error instanceof PipedriveError)) throw error
    // Текст ошибок клиента — метод, путь и код ответа, без тела и без токена.
    const message = withoutIds(error.message)
    result.stopped =
      error instanceof PipedriveBudgetExceeded
        ? `${message}. Предел прогона — --max-tokens ${options.maxTokens}; отчёт неполный`
        : message
  }
  result.limits = recorder.headers()
  result.budget = client.budget()
  return result
}
```
- Что делает: создаёт клиента с пределом `maxTokens` (флаг `--max-tokens`, по умолчанию 100 000). Если клиент отказал отправить запрос сверх предела (`PipedriveBudgetExceeded`), заблокирован, упёрся в дневной лимит Pipedrive или Pipedrive ответил ошибкой на обязательный шаг, прогон останавливается, а то, что уже посчитано, остаётся в результате с причиной остановки.
- Почему здесь: п. 7 тикета и пункт «Done when» про `--max-tokens 50`. Писать неполный отчёт, а не ничего, — выбор этой реализации, в тикете он не записан.
- Без него: прогон, упёршийся в предел на последнем шаге, терял бы всё посчитанное.
- Требование: [Что сделать, п. 7](../issues/05-probe.md#что-сделать); [Done when](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: расход считается по весу запроса из таблицы клиента (тикет 01), а не по настоящему счёту Pipedrive; `/v1/leads/archived` по документации стоит 40, клиент считает 20. Сутки клиент считает по UTC, Pipedrive — по поясу своего сервера; отчёт об этом пишет.

## 4. Шаг, который не удался, не останавливает прогон — кроме бюджета, блокировки и дневного лимита

Code: `apps/api/src/pipedrive-sync/probe.ts:243-260` · key lines: 252, 257
```ts
  async function stage(name: string, fn: () => Promise<void>): Promise<boolean> {
    log(`Шаг: ${name}`)
    try {
      await fn()
      return true
    } catch (error) {
      if (
        error instanceof PipedriveBudgetExceeded ||
        error instanceof PipedriveBlocked ||
        error instanceof PipedriveDailyLimit
      ) {
        throw error
      }
      if (!(error instanceof PipedriveError)) throw error
      result.skipped.push({ stage: name, reason: withoutIds(error.message) })
      return false
    }
  }
```
- Что делает: каждый шаг после пользователей идёт через `stage`. Ошибка ответа Pipedrive (например, `404` на `GET /v1/leads/archived`) записывается в раздел «Не посчитано», и прогон идёт дальше. Предел бюджета, блокировка и исчерпанный дневной лимит (`PipedriveDailyLimit`) пробрасываются и останавливают прогон: следующие запросы всё равно не прошли бы. Ошибка не от Pipedrive (ошибка кода) тоже пробрасывается. `stage` возвращает, прошёл ли шаг целиком: от этого зависят числа следующих шагов (шаг 6).
- Почему здесь: продолжать после ошибки шага — не записано в тикете; в документах проекта не подтверждены `GET /v1/leads/archived`, `include_fields` у сделок v2 и поле `note_id` у файлов («Что не проверено» в `docs/research/pipedrive-sync.md`). Остановка на дневном лимите — решение владельца 2026-12-13 по max-review (тикет, раздел «Done when»).
- Без него: один отсутствующий эндпоинт обрывал бы отчёт на середине. Без `PipedriveDailyLimit` в условии дневной `429` шёл бы как ошибка шага: прогон слал бы запросы дальше, каждый получал бы `429`, а команда выходила бы с кодом 0.
- Требование: [Что сделать](../issues/05-probe.md#что-сделать); [Done when — решение владельца 2026-12-13](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: пользователи читаются без `stage` — их ошибка (например, `401`) останавливает прогон сразу; это проверено тестом CLI с ответом `401`. Дневной лимит проверен на поддельном `429` с `retry-after: 7200`; какой заголовок шлёт настоящий Pipedrive на дневном лимите — покажет только настоящий прогон.

## 5. Дневной лимит — отдельный класс ошибки клиента

Code: `apps/api/src/pipedrive-filters/client.ts:113-116` · key lines: 114
```ts
/** `429` с ожиданием дольше `PIPEDRIVE_MAX_RETRY_WAIT_MS`: исчерпан дневной лимит, ждать часы. */
export class PipedriveDailyLimit extends PipedriveError {
  override name = 'PipedriveDailyLimit'
}
```
- Что делает: клиент бросает `PipedriveDailyLimit` там, где раньше бросал общий `PipedriveError` с текстом про дневной лимит (`client.ts:239`) — на `429`, после которого ждать дольше минуты. Класс наследует `PipedriveError`, поэтому остальные места, которые ловят `PipedriveError`, ведут себя как раньше.
- Почему здесь: бриф доработки просит отдельный класс в клиенте вместо сравнения текста ошибки; клиент назван в брифе.
- Без него: пробный прогон отличал бы дневной лимит от прочих ошибок только по тексту сообщения.
- Требование: [Done when — решение владельца 2026-12-13](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: `429` с коротким ожиданием после пяти попыток — по-прежнему общий `PipedriveError`, и шаг попадает в «Не посчитано»; тест клиента проверяет, что это не `PipedriveDailyLimit`.

## 6. Правила CRM на одном проходе по сделкам

Code: `apps/api/src/pipedrive-sync/probe.ts:334-345` · key lines: 335, 339, 340
```ts
    // Архивная сделка — не открытая, даже со статусом open: в CRM она не в работе.
    const open = status === 'open' && !deleted && !archived
    const person = id(d.person_id)
    if (person === null) {
      deals.withoutContact++
      if (open) deals.withoutContactOpen++
    } else if (open) {
      const pair = `${person}:${pipeline}`
      pairs.set(pair, (pairs.get(pair) ?? 0) + 1)
    }
    inc(deals.currencies, currencyCode(d.currency))
    if (status === 'lost' && isEmptyValue(d.lost_reason)) deals.lostWithoutReason++
```
- Что делает: для каждой сделки (обычные и архивные списки v2) считает сделки без контакта, открытые сделки по паре «контакт и воронка», валюты (только трёхбуквенный код, иное — «(не код ISO)») и проигранные без причины. Открытая — со статусом `open`, не удалённая и не архивная. В памяти — только счётчики и id; пары с двумя и больше сделками считаются после прохода.
- Почему здесь: п. 2 тикета; пороги — решения владельца по вопросам В11, В12 и В13 (`spec.md`, раздел «Решения владельца 2026-12-04»). Архивные сделки исключены из открытых по замечанию max-review (PR #325); почему архивная сделка в CRM не в работе — не записано.
- Без него: решения «заглушка или новый тикет» (В11) и объём ручного сведения сделок (В12) принимались бы без чисел; без `!archived` архивные открытые сделки раздували бы пары и «открытые без контакта».
- Требование: [Что сделать, п. 2](../issues/05-probe.md#что-сделать); [В11–В13](../spec.md#решения-владельца-2026-12-04-по-вопросам-в1в16)
- Риски и пробелы test-ов: удалённые сделки Pipedrive хранит 30 дней — они идут в столбец «Удалённые» и в пары не входят. Архивные сделки со статусом `open` проверены тестом с двумя такими сделками одного контакта и одной без контакта.

## 7. Товары, участники, подписчики сделок и неудавшийся шаг «сделки» — «не посчитано», а не 0

Code: `apps/api/src/pipedrive-sync/probe.ts:408-418` · key lines: 408, 416, 417
```ts
  const known = (field: keyof typeof missing, n: number) => (missing[field] === 0 ? n : null)
  deals.withProducts = known('products', above.products0)
  deals.participantsAbove0 = known('participants', above.participants0)
  deals.participantsAbove1 = known('participants', above.participants1)
  deals.followersAbove0 = known('followers', above.followers0)
  deals.followersAbove1 = known('followers', above.followers1)
  // Шаг «сделки» или «поля» не прошёл целиком — числа неполные: в отчёт они не идут (шаг уже в
  // разделе «Не посчитано»), а не выдаются за настоящие нули.
  const dealNumbersKnown = dealsRead && fieldsRead
  if (dealsRead) result.deals = deals
  if (dealNumbersKnown) result.dealFields = dealCounter.stats()
```
- Что делает: `missing` — сколько сделок пришло без `products_count`, без `participants_count`, без `followers_count`, по каждому полю отдельно. Хоть одна сделка без поля — его числа `null` и печатаются как «не посчитано» в разделе сделок и в итоге; без `products_count` — ещё и «с товарами» в разделе «Пакет» (`probe.ts:474-475`). Шаг «сделки» не прошёл целиком — сделки, заполненность полей, поля брони и пакетов, раздел «Пакет» и changelog в результат не попадают; шаг «поля» не прошёл — нет заполненности полей сделок, контактов, организаций и полей брони и пакетов.
- Почему здесь: тикет просит «не посчитано» для чисел, которые не сосчитать (п. 1), и решение владельца 2026-12-13: «неизвестное — "не посчитано", а не 0». Считать каждое поле отдельно и не выдавать числа неудавшегося шага — замечания max-review (PR #325, оба круга).
- Без него: при отказе Pipedrive прислать одно из полей отчёт показывал бы 0 — например, «из них с товарами: 0», и владелец решил бы, что у сделок с «Пакетом» нет товаров; при обрыве списка сделок — неполные числа как настоящие.
- Требование: [Что сделать, п. 1 и 3](../issues/05-probe.md#что-сделать); [Done when — решение владельца 2026-12-13](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: проверено на подделке, где `products_count` убран у всех сделок; где `participants_count` убран у обычных, а `followers_count` — у архивных сделок; на `404` архивных сделок и `404` полей контактов. Отказ одного только списка архивных сделок убирает все числа сделок — это долг, записанный в тикете.

## 8. Каталог и файлы не прочитались — «не посчитано», а не 0

Code: `apps/api/src/pipedrive-sync/probe.ts:483-489` · key lines: 484, 486
```ts
  result.products = {
    names: catalogRead ? [...catalog.values()] : null,
    notVariants:
      catalogRead && fieldsRead
        ? [...catalog.values()].filter((name) => !variantNames.has(normalize(name)))
        : null,
  }
```
- Что делает: `catalogRead` — прошёл ли шаг «товары каталога». Не прошёл — число и названия товаров, «товары, которых нет среди вариантов полей «Пакет»» и у каждого «Пакета» «варианты, которых нет среди товаров каталога» (`probe.ts:476-478`) печатаются как «не посчитано». Так же `filesRead` — шаг «файлы»: не прошёл — «из них с файлом в `/v1/files`» и «картинок с id файла» у заметок — «не посчитано» (`probe.ts:613-614`).
- Почему здесь: решение владельца 2026-12-13 («неизвестное — "не посчитано", а не 0»); находки max-review второго круга (PR #325, комментарий 7678463917).
- Без него: при отказе каталога отчёт писал бы «товары каталога 0» и все варианты «Пакета» — «нет среди товаров каталога»; при отказе `/v1/files` — «картинок с id файла: 0», а этим числом решается вопрос тикетов 14 и 20.
- Требование: [Что сделать, п. 3 и 9](../issues/05-probe.md#что-сделать); [Done when — решение владельца 2026-12-13](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: проверено на `404` для `/api/v2/products` и для `/v1/files`. Если каталог прочитан, но не прошёл шаг «поля», «товары не среди вариантов» — тоже «не посчитано»; отдельного теста на это сочетание нет.

## 9. Адрес картинки — хост и шаблон без id и имён; id файла — только у адреса Pipedrive

Code: `apps/api/src/pipedrive-sync/probe.ts:830-858` · key lines: 833, 845, 851
```ts
  const host = url.hostname.toLowerCase()
  // Только домен pipedrive.com и его поддомены: `pipedrive.example.org` или
  // `pipedrive.com.example.org` — чужие сайты.
  const fromPipedrive = /(^|\.)pipedrive\.com$/.test(host)
  const segments = url.pathname.split('/').filter(Boolean)
  const decoded = segments.map((segment) => {
    try {
      return decodeURIComponent(segment)
    } catch {
      return segment
    }
  })
  let fileId: number | null = null
  const shown = decoded.map((segment, index) => {
    if (/^\d+$/.test(segment)) {
      if (fromPipedrive && fileId === null && decoded[index - 1]?.toLowerCase() === 'files') {
        fileId = Number(segment)
      }
      return '{число}'
    }
    if (KNOWN_SEGMENTS.has(segment.toLowerCase())) return segment.toLowerCase()
    const ext = index === segments.length - 1 ? IMAGE_EXTENSION.exec(segment)?.[1] : undefined
    return ext ? `{…}.${ext.toLowerCase()}` : '{…}'
  })
  return {
    kind: fromPipedrive ? 'Pipedrive' : 'внешний сайт',
    pattern: `${url.protocol}//${host}/${shown.join('/')}`,
    fileId,
  }
```
- Что делает: из адреса картинки оставляет хост и путь, где служебные слова из короткого списка (`api`, `files`, `download`, `images`…) показаны как есть, число — `{число}`, всё остальное — `{…}`; у последнего сегмента остаётся расширение, только если оно из списка расширений картинок (`IMAGE_EXTENSION`: png, jpg, gif, webp и подобные), иначе `olga.kim` дал бы `{…}.kim`. Запрос отбрасывается. Адрес Pipedrive — только домен `pipedrive.com` и его поддомены. id файла (`fileId`) берётся только у адреса Pipedrive и только из числа сразу после сегмента `files`; с id файлов из `/v1/files` сверяется только он.
- Почему здесь: п. 9 тикета — «только хост и шаблон пути без id и имён» и «есть ли такие файлы в `/v1/files`». Сверка только по адресу Pipedrive — решение владельца 2026-12-13 по max-review.
- Без него: имя клиента в пути картинки (`/photos/<имя>/…`) попало бы в отчёт. Без `fromPipedrive` и `files` перед числом картинка `https://cdn.example.org/images/2024/1/a.png?w=100` «совпала» бы с файлом 1, 100 или 2024, а хост с «pipedrive» в имени считался бы адресом Pipedrive — число «картинок с id файла» было бы завышено.
- Требование: [Что сделать, п. 9](../issues/05-probe.md#что-сделать); [Done when — решение владельца 2026-12-13](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: хост показывается целиком — личный домен на хосте картинки попал бы в отчёт; тикет хост просит, инструкция велит просмотреть таблицу перед отправкой. Сегмент из списка служебных слов показывается, даже если это чьё-то имя (`photo`, `media`). Хост файлов Pipedrive вне `pipedrive.com` (например, хранилище S3) будет «внешним сайтом» — какие адреса на самом деле в наших заметках, покажет настоящий прогон.

## 10. Номера записей в тексте ошибок — `{id}`

Code: `apps/api/src/pipedrive-sync/probe.ts:1260-1266` · key lines: 1265
```ts
/**
 * Текст ошибки клиента без чисел в пути: `GET /v1/deals/1234/changelog` →
 * `GET /v1/deals/{id}/changelog` — номер сделки не попадает в отчёт и итог.
 */
export function withoutIds(message: string): string {
  return message.replace(/\/\d+(?=[/?\s:,.;)]|$)/g, '/{id}')
}
```
- Что делает: в тексте ошибки клиента (метод, путь и код ответа) заменяет каждое число сразу после `/` на `{id}`. Через неё проходят причина неудавшегося шага (раздел «Не посчитано») и причина остановки (шаги 3 и 4). Остальные числа текста (код ответа, израсходованные токены) остаются.
- Почему здесь: в отчёте только числа и названия без персональных данных (раздел «Что сделать» тикета); номер сделки из пути `/v1/deals/{id}/changelog` нашла линза безопасности max-review второго круга (PR #325).
- Без него: отказ changelog одной сделки писал бы её номер в отчёт и в итог, который прикладывается к тикету.
- Требование: [Что сделать](../issues/05-probe.md#что-сделать); [Done when](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: заменяются только числа после `/`; число внутри сегмента (`/abc123`) осталось бы — у путей клиента таких нет. Проверено тестом с `500` на changelog сделки 1001 и тестом самой функции.

## 11. Токен — только из окружения, и в выводе его нет

Code: `apps/api/src/cli/pipedrive-sync.ts:112-120` · key lines: 113, 120
```ts
  const token = deps.env.PIPEDRIVE_API_TOKEN?.trim() ?? ''
  if (!token) {
    out.error(
      'Не задана переменная окружения PIPEDRIVE_API_TOKEN (токен API Pipedrive). Задайте её в терминале перед запуском: read -rs PIPEDRIVE_API_TOKEN && export PIPEDRIVE_API_TOKEN — инструкция в docs/setup/pipedrive-sync.md',
    )
    return 1
  }
  // Предохранитель: какой бы текст ни пришёл, токена в выводе и в отчёте не будет.
  const redact = (text: string) => text.replaceAll(token, '***')
```
- Что делает: без токена (или с токеном из пробелов) команда не делает ни одного запроса, выходит с кодом 1 и говорит, где задать токен. С токеном каждая строка вывода и текст отчёта проходят через `redact`.
- Почему здесь: пункт «Done when» про отсутствующий токен; правило токена — ADR 0008 и бриф («токен только из `PIPEDRIVE_API_TOKEN`, не появляется в выводе, логах, ошибках и файлах»). Так же сделано в `cli/pipedrive-filters.ts`.
- Без него: ошибка без подсказки, а случайный текст с токеном попал бы в отчёт.
- Требование: [Done when](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: `redact` заменяет только точную строку токена; закодированный токен (например, в адресе) не заменился бы — клиент токен в адрес не кладёт.

## 12. Что сознательно не меняли

- Долг по решению max-review второго круга (записан в «Результат» тикета): архивные сделки читаются в том же шаге, что и обычные; отказ changelog одной сделки убирает все образцы changelog.

- Клиент `apps/api/src/pipedrive-filters/client.ts` — только новый класс ошибки `PipedriveDailyLimit` (шаг 5), по брифу доработки; остальное в нём и `apps/api/src/pipedrive-sync/context.ts` бриф велит только читать. Поэтому заголовки лимита снимает обёртка над `fetch`, а не клиент. После дневного лимита сам клиент запросы не запрещает (как после блокировки) — останавливается пробный прогон.
- Корневой `package.json`: ярлыка `pnpm pipedrive-sync` нет, команда запускается как `pnpm --filter @alpi/api pipedrive-sync probe` — так же, как `pipedrive-filters`. Файл не в списке файлов тикета.
- База: пробный прогон в неё не ходит, поэтому `assertRestrictedRole` не вызывается. Комментарий в начале `cli/pipedrive-sync.ts` требует его от следующих подкоманд, которые пишут в базу.
- Комментарии заметок не считаются: только запросом на каждую заметку — отчёт пишет «не посчитано».

## 13. Как проверено

- `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts apps/api/src/pipedrive-filters/client.test.ts` — exit 0, 63 теста, поддельный Pipedrive (`probe-fake.ts`), сеть не ходит.
- gate fast (lint и typecheck) — exit 0.
- Первый круг: восемь мутантов (порог пары, сделка без контакта, причина проигрыша, нет токена, код выхода при остановке, предел бюджета в `stage`, `{число}` в адресе картинки, пустая строка поля) — все роняют тесты.
- Доработка по max-review: семь мутантов — хост с «pipedrive» в имени снова Pipedrive; id файла из любого числа; «с товарами» без `productsCounted`; дневной лимит не в условии `stage`; клиент бросает общий `PipedriveError`; `result.deals` при неудавшемся шаге; архивные сделки в открытых — все роняют тесты.
- Второй круг доработки: семь мутантов — названия каталога без `catalogRead`; варианты «Пакета» без `catalogRead`; связь с файлами без `filesRead`; участники и подписчики без счёта отсутствующих; `withoutIds` возвращает текст как есть; прежнее «любые 2–5 букв» как расширение; поля контактов без `fieldsRead` — все роняют тесты.
- `pnpm --filter @alpi/api pipedrive-sync probe` без токена — exit 1 и подсказка; с неизвестной командой — exit 2.
- Прогон по настоящему Pipedrive не делался: это ручной шаг владельца.

## Проверить себя

1. Почему шаг «пользователи» не обёрнут в `stage`, а остальные обёрнуты?
   - Ответ: без пользователей нельзя посчитать неизвестных ответственных, а ошибка на первом же запросе (обычно `401` — токен не принят) значит, что и остальные шаги не пройдут; такой прогон останавливается сразу.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:262-265`, `apps/api/src/pipedrive-sync/probe.ts:243-260`
2. Что попадёт в отчёт, если Pipedrive на шаге задач ответит `429` с ожиданием в два часа?
   - Ответ: всё, что посчитали шаги до задач, плюс «остановлено» с причиной про дневной лимит; лиды, файлы и заметки не запрашиваются; команда выйдет с кодом 1.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:249-255`, `apps/api/src/pipedrive-sync/probe.ts:218-228`, `apps/api/src/cli/pipedrive-sync.ts:136-144`
3. Картинка `https://pipedrive.example.org/v1/files/100/download`, в `/v1/files` есть файл 100. Совпадёт ли она с файлом и почему?
   - Ответ: нет — хост не домен `pipedrive.com` и не его поддомен, поэтому это внешний сайт, и `fileId` у него не берётся.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:833`, `apps/api/src/pipedrive-sync/probe.ts:845-847`
4. Шаг «товары каталога» ответил `404`. Что отчёт напишет у «Пакета» в строке «варианты, которых нет среди товаров каталога» и почему не «все варианты»?
   - Ответ: «не посчитано» — без прочитанного каталога сравнивать варианты не с чем; пустой каталог выдал бы все варианты как отсутствующие.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:476-478`, `apps/api/src/pipedrive-sync/probe.ts:483-489`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Пункты Act on повторного max-review (комментарий 7678463917) исправлены: при упавшем шаге или отсутствующем поле отчёт и итог пишут «не посчитано», а не 0.
>
> Act on: ничего.
>
> Consider:
> - `apps/api/src/pipedrive-sync/probe.ts:486` — сочетание «каталог прочитан, шаг "поля" не прошёл» даёт «не посчитано» у «товары не среди вариантов»; отдельного теста нет (Code story это оговаривает).
>
> Noted:
> - Три сценария воспроизведены на поддельном Pipedrive: каталог 403 → «не посчитано» в отчёте и итоге у каталога и «вариантов без товара»; `/v1/files` 500 → обе строки связи картинок с файлами «не посчитано»; нет `participants_count` → оба числа участников «не посчитано», подписчики посчитаны.
> - Других мест, где неизвестное выводится как 0, не найдено (`customKeysSeen`, лиды, упавшие «поля» и «воронки и этапы»).
> - `withoutIds` (`probe.ts:223`) покрывает единственный путь с номером — changelog сделки; query в текст ошибки клиент не пишет (`apps/api/src/pipedrive-filters/client.ts:225`).
> - Вне диффа: `probe.ts:564` — файл без `file_size` считается как 0 байт; `probe.ts:868` — при упавшем шаге «воронки и этапы» отчёт пишет «нет в списке воронок».
>
> Проверено: vitest по 3 файлам (63 теста) exit 0, `pnpm lint` exit 0, `pnpm typecheck` exit 0, story-check exit 0, все 7 мутантов красные.
> Не удалось проверить: есть ли `name` у строк `/api/v2/deals/products` в настоящем Pipedrive (`probe.ts:461`).
>
> Review depth: low
> Review tokens: 88768
>
> Could not verify: хосты картинок, заголовки дневного 429 и поле name у /api/v2/deals/products у настоящего Pipedrive — ручной прогон владельца

Code: `apps/api/src/pipedrive-sync/probe.ts:486-486` · key lines: 486

```ts
      catalogRead && fieldsRead
```

Code: `apps/api/src/pipedrive-filters/client.ts:225-225` · key lines: 225

```ts
    const url = new URL((VERSIONED_PATH.test(path) ? base.origin : base.href) + path)
```
