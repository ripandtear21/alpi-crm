# Code story — crm-pipedrive-sync 05: Пробный прогон: числа нашего Pipedrive без персональных данных

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 05 · PR: - · Language: ru

## 1. Что было не так

Решения владельца 2026-12-04 (вопросы В1, В3, В5, В11, В12, В13) зависят от чисел нашего Pipedrive: сколько сделок без контакта, сколько пар «контакт и воронка» с двумя открытыми сделками, какие валюты, какой расход бюджета, с какой даты начинается changelog. Этих чисел не было: в `docs/research/pipedrive-sync.md` они помечены «проверить». Команды, которая сняла бы их без персональных данных в отчёте, не было.
- Требование: [Что сделать](../issues/05-probe.md#что-сделать)

## 2. Заголовки лимита — обёртка над fetch

Code: `apps/api/src/pipedrive-sync/probe.ts:172-191` · key lines: 176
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

Code: `apps/api/src/pipedrive-sync/probe.ts:194-223` · key lines: 210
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
    result.stopped =
      error instanceof PipedriveBudgetExceeded
        ? `${error.message}. Предел прогона — --max-tokens ${options.maxTokens}; отчёт неполный`
        : error.message
  }
  result.limits = recorder.headers()
  result.budget = client.budget()
  return result
}
```
- Что делает: создаёт клиента с пределом `maxTokens` (флаг `--max-tokens`, по умолчанию 100 000). Если клиент отказал отправить запрос сверх предела (`PipedriveBudgetExceeded`), заблокирован или Pipedrive ответил ошибкой на обязательный шаг, прогон останавливается, а то, что уже посчитано, остаётся в результате с причиной остановки.
- Почему здесь: п. 7 тикета и пункт «Done when» про `--max-tokens 50`. Писать неполный отчёт, а не ничего, — выбор этой реализации, в тикете он не записан.
- Без него: прогон, упёршийся в предел на последнем шаге, терял бы всё посчитанное.
- Требование: [Что сделать, п. 7](../issues/05-probe.md#что-сделать); [Done when](../issues/05-probe.md#done-when)
- Риски и пробелы test-ов: расход считается по весу запроса из таблицы клиента (тикет 01), а не по настоящему счёту Pipedrive; `/v1/leads/archived` по документации стоит 40, клиент считает 20. Сутки клиент считает по UTC, Pipedrive — по поясу своего сервера; отчёт об этом пишет.

## 4. Шаг, который не удался, не останавливает прогон

Code: `apps/api/src/pipedrive-sync/probe.ts:231-240` · key lines: 236
```ts
  async function stage(name: string, fn: () => Promise<void>): Promise<void> {
    log(`Шаг: ${name}`)
    try {
      await fn()
    } catch (error) {
      if (error instanceof PipedriveBudgetExceeded || error instanceof PipedriveBlocked) throw error
      if (!(error instanceof PipedriveError)) throw error
      result.skipped.push({ stage: name, reason: error.message })
    }
  }
```
- Что делает: каждый шаг после пользователей идёт через `stage`. Ошибка ответа Pipedrive (например, `404` на `GET /v1/leads/archived`) записывается в раздел «Не посчитано», и прогон идёт дальше. Предел бюджета и блокировка пробрасываются и останавливают прогон. Ошибка не от Pipedrive (ошибка кода) тоже пробрасывается.
- Почему здесь: не записано в тикете. В документах проекта не подтверждены `GET /v1/leads/archived`, `include_fields` у сделок v2 и поле `note_id` у файлов («Что не проверено» в `docs/research/pipedrive-sync.md`); один неверный путь не должен стоить владельцу целого прогона.
- Без него: один отсутствующий эндпоинт обрывал бы отчёт на середине.
- Требование: [Что сделать](../issues/05-probe.md#что-сделать)
- Риски и пробелы test-ов: пользователи читаются без `stage` — их ошибка (например, `401`) останавливает прогон сразу; это проверено тестом CLI с ответом `401`.

## 5. Правила CRM на одном проходе по сделкам

Code: `apps/api/src/pipedrive-sync/probe.ts:311-320` · key lines: 312, 315
```ts
    const person = id(d.person_id)
    if (person === null) {
      deals.withoutContact++
      if (status === 'open' && !deleted) deals.withoutContactOpen++
    } else if (status === 'open' && !deleted) {
      const pair = `${person}:${pipeline}`
      pairs.set(pair, (pairs.get(pair) ?? 0) + 1)
    }
    inc(deals.currencies, currencyCode(d.currency))
    if (status === 'lost' && isEmptyValue(d.lost_reason)) deals.lostWithoutReason++
```
- Что делает: для каждой сделки (обычные и архивные списки v2) считает сделки без контакта, открытые сделки по паре «контакт и воронка», валюты (только трёхбуквенный код, иное — «(не код ISO)») и проигранные без причины. В памяти — только счётчики и id; пары с двумя и больше сделками считаются после прохода (`probe.ts:369-376`).
- Почему здесь: п. 2 тикета; пороги — решения владельца по вопросам В11, В12 и В13 (`spec.md`, раздел «Решения владельца 2026-12-04»).
- Без него: решения «заглушка или новый тикет» (В11) и объём ручного сведения сделок (В12) принимались бы без чисел.
- Требование: [Что сделать, п. 2](../issues/05-probe.md#что-сделать); [В11–В13](../spec.md#решения-владельца-2026-12-04-по-вопросам-в1в16)
- Риски и пробелы test-ов: удалённые сделки Pipedrive хранит 30 дней — они идут в столбец «Удалённые» и в пары не входят. Архивная открытая сделка в пару входит; так ли считает правило CRM — не записано.

## 6. Адрес картинки — хост и шаблон без id и имён

Code: `apps/api/src/pipedrive-sync/probe.ts:779-798` · key lines: 788, 792
```ts
  const host = url.hostname.toLowerCase()
  const kind = /(^|\.)pipedrive(files)?\.com$|pipedrive/.test(host) ? 'Pipedrive' : 'внешний сайт'
  const segments = url.pathname.split('/').filter(Boolean)
  const numbers: number[] = []
  const shown = segments.map((segment, index) => {
    let decoded = segment
    try {
      decoded = decodeURIComponent(segment)
    } catch {}
    if (/^\d+$/.test(decoded)) {
      numbers.push(Number(decoded))
      return '{число}'
    }
    if (KNOWN_SEGMENTS.has(decoded.toLowerCase())) return decoded.toLowerCase()
    const ext = index === segments.length - 1 ? /\.([a-z0-9]{2,5})$/i.exec(decoded)?.[1] : undefined
    return ext ? `{…}.${ext.toLowerCase()}` : '{…}'
  })
  for (const value of url.searchParams.values())
    if (/^\d+$/.test(value)) numbers.push(Number(value))
  return { kind, pattern: `${url.protocol}//${host}/${shown.join('/')}`, numbers }
```
- Что делает: из адреса картинки оставляет хост и путь, где служебные слова из короткого списка (`api`, `files`, `download`, `images`…) показаны как есть, число — `{число}`, всё остальное — `{…}` (с расширением у последнего сегмента). Запрос отбрасывается. Числа из пути и запроса сверяются с id файлов из `/v1/files`.
- Почему здесь: п. 9 тикета — «только хост и шаблон пути без id и имён».
- Без него: имя клиента в пути картинки (`/photos/<имя>/…`) попало бы в отчёт.
- Требование: [Что сделать, п. 9](../issues/05-probe.md#что-сделать)
- Риски и пробелы test-ов: хост показывается целиком — личный домен на хосте картинки попал бы в отчёт; тикет хост просит. Сегмент из списка служебных слов показывается, даже если это чьё-то имя (`photo`, `media`).

## 7. Токен — только из окружения, и в выводе его нет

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

## 8. Что сознательно не меняли

- Клиент `apps/api/src/pipedrive-filters/client.ts` и `apps/api/src/pipedrive-sync/context.ts` — бриф велит их только читать. Поэтому заголовки лимита снимает обёртка над `fetch`, а не клиент.
- Корневой `package.json`: ярлыка `pnpm pipedrive-sync` нет, команда запускается как `pnpm --filter @alpi/api pipedrive-sync probe` — так же, как `pipedrive-filters`. Файл не в списке файлов тикета.
- База: пробный прогон в неё не ходит, поэтому `assertRestrictedRole` не вызывается. Комментарий в начале `cli/pipedrive-sync.ts` требует его от следующих подкоманд, которые пишут в базу.
- Комментарии заметок не считаются: только запросом на каждую заметку — отчёт пишет «не посчитано».

## 9. Как проверено

- `pnpm vitest run apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-sync/probe.test.ts` — exit 0, 25 тестов, поддельный Pipedrive (`probe-fake.ts`), сеть не ходит.
- gate fast (lint и typecheck) — exit 0.
- Восемь мутантов (порог пары, сделка без контакта, причина проигрыша, нет токена, код выхода при остановке, предел бюджета в `stage`, `{число}` в адресе картинки, пустая строка поля) — все роняют тесты.
- `pnpm --filter @alpi/api pipedrive-sync probe` без токена — exit 1 и подсказка; с неизвестной командой — exit 2.
- Прогон по настоящему Pipedrive не делался: это ручной шаг владельца.

## Проверить себя

1. Почему шаг «пользователи» не обёрнут в `stage`, а остальные обёрнуты?
   - Ответ: без пользователей нельзя посчитать неизвестных ответственных, а ошибка на первом же запросе (обычно `401` — токен не принят) значит, что и остальные шаги не пройдут; такой прогон останавливается сразу.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:242-245`, `apps/api/src/pipedrive-sync/probe.ts:231-240`
2. Что попадёт в отчёт, если прогон упрётся в `--max-tokens` на шаге заметок?
   - Ответ: всё, что посчитали шаги до заметок, плюс раздел «Не посчитано» с причиной; команда выйдет с кодом 1.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:210-219`, `apps/api/src/cli/pipedrive-sync.ts:136-144`
3. Почему открытые сделки без контакта не попадают в пары «контакт и воронка»?
   - Ответ: пара строится по id контакта; сделка без контакта считается отдельно, в «без контакта», и не может образовать пару.
   - Строки: `apps/api/src/pipedrive-sync/probe.ts:311-318`
