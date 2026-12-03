# Code story — crm-filters 20: Выгрузка фильтров нашего Pipedrive: использованные за 30 дней по last_used_time, токен владельца

Kind: pr · Epic: crm-filters · Ticket: 20 · PR: - · Language: ru

## 1. Что было не так

Перенести фильтры Pipedrive в CRM (тикет 09) нельзя без данных: у CRM и у агентов доступа к Pipedrive нет. Нужна команда, которой владелец на своей машине своим токеном выгрузит в файл фильтры, которыми пользовались за последние 30 дней, их условия и справочники для сопоставления. Токен даёт полный доступ к аккаунту Pipedrive, а в файле окажутся имена и email сотрудников, поэтому команда только читает, токен нигде не остаётся, а файл не должен попасть в git.
- Требование: [Что сделать](../issues/20-pipedrive-filters-export.md#что-сделать), [Перенос фильтров из Pipedrive](../spec.md#перенос-фильтров-из-pipedrive-тикеты-20-09)

## 2. Каждый запрос — GET на постоянный адрес, токен только в заголовке, без редиректов

Code: `apps/api/src/pipedrive-filters/client.ts:78-85` · key lines: 81, 82, 83
```ts
    const timer = setTimeout(() => timeout.abort(), timeoutMs)
    try {
      return await doFetch(url, {
        method: 'GET',
        headers: { accept: 'application/json', 'x-api-token': token },
        redirect: 'error',
        signal: timeout.signal,
      })
```
- Что делает: единственное место, где клиент обращается к сети. Метод всегда `GET`, токен — в заголовке `x-api-token`, а не в адресе. Ответ-перенаправление считается ошибкой.
- Почему здесь: тикет называет `client.ts` и требует «только `GET`», токен «в заголовке `x-api-token`» (пункт 1 «Что сделать»). Запрет редиректов — решение этого PR: fetch переносит свои заголовки на адрес перенаправления, и токен ушёл бы чужому хосту.
- Без него: при перенаправлении с `api.pipedrive.com` токен отправился бы по новому адресу; токен в адресе мог бы попасть в журналы прокси и в текст ошибок.
- Требование: [Что сделать](../issues/20-pipedrive-filters-export.md#что-сделать), пункты 1 и 2
- Риски и пробелы test-ов: тест проверяет метод, заголовок, отсутствие токена в адресе и `redirect: 'error'` на подменённом fetch (мутанты «POST» и «без redirect» красные). Как настоящий Pipedrive отвечает на этот запрос, не проверено: нужен токен владельца.

## 3. Путь собирается только из проверенных сегментов; на 429 — пауза и повтор

Code: `apps/api/src/pipedrive-filters/client.ts:98-120` · key lines: 99, 100, 106, 109, 114, 119
```ts
  async function request(path: string, query: Query | undefined): Promise<Record<string, unknown>> {
    if (!SAFE_PATH.test(path)) throw new PipedriveError(`Недопустимый путь запроса к Pipedrive`)
    const url = new URL(PIPEDRIVE_API_URL + path)
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value))
    const what = `GET ${path}`

    for (let attempt = 1; ; attempt++) {
      const res = await send(url, what)
      if (res.status === 429) {
        await res.body?.cancel()
        const wait = retryWaitMs(res.headers, attempt)
        if (wait > PIPEDRIVE_MAX_RETRY_WAIT_MS) {
          throw new PipedriveError(
            `Pipedrive ответил 429 на ${what}: исчерпан дневной лимит запросов, повторите после его сброса`,
          )
        }
        if (attempt >= PIPEDRIVE_MAX_ATTEMPTS) {
          throw new PipedriveError(
            `Pipedrive ответил 429 на ${what} ${attempt} раз подряд: лимит запросов, повторите позже`,
          )
        }
        await sleep(wait)
        continue
```
- Что делает: адрес — константа `https://api.pipedrive.com/v1` плюс путь из сегментов букв и цифр (`SAFE_PATH`): «..», «//», «?», «#» и «@» не проходят. На `429` клиент ждёт столько, сколько велит `retry-after` или `x-ratelimit-reset` (без них — 2 с × номер попытки), и повторяет до 5 раз. Пауза дольше минуты означает исчерпанный дневной бюджет — тогда сразу ошибка. В тексте ошибок — метод, путь и код ответа, без тела ответа.
- Почему здесь: тикет требует постоянный адрес, «не берётся из ввода», и «паузы и повтор по `429` по лимитам Pipedrive» (пункт 1 «Что сделать»); лимиты — `docs/research/pipedrive.md:231-235`. Проверка пути нужна потому, что id фильтра в `/filters/:id` приходит из ответа Pipedrive. Кроме того, `send` держит между запросами не меньше 100 мс — 20 запросов за 2 секунды, окно тарифа Lite.
- Без него: id вида `1/../../users` из ответа увёл бы запрос на другой путь; без повтора выгрузка падала бы на первом `429` посреди сотни запросов условий.
- Требование: [Done when](../issues/20-pipedrive-filters-export.md#done-when), пункт 2
- Риски и пробелы test-ов: точная семантика `x-ratelimit-reset` у Pipedrive (секунды до сброса окна) взята из `docs/research/pipedrive.md`, на живом аккаунте не проверена. Пагинация `getAll` поддерживает только `start`/`limit`; курсорную пагинацию v1 этих справочников не встречали.

## 4. Выбор фильтров — по `last_used_time` или ровно по списку id

Code: `apps/api/src/pipedrive-filters/export.ts:97-108` · key lines: 102, 103, 106
```ts
export function selectFilters<T extends FilterListItem>(
  filters: readonly T[],
  selection: Selection,
  now: Date,
): T[] {
  if ('only' in selection) return filters.filter((f) => selection.only.has(f.id))
  const since = now.getTime() - selection.usedWithinDays * DAY_MS
  return filters.filter((f) => {
    const ms = parseLastUsed(f.last_used_time)
    return typeof ms === 'number' && ms >= since
  })
}
```
- Что делает: с `--only` берёт ровно перечисленные id. Иначе — фильтры, которыми пользовались не раньше чем за N дней до момента выгрузки; ни разу не использованные (`null`) и с непонятной датой не выбираются. `parseLastUsed` читает формат v1 «ГГГГ-ММ-ДД ЧЧ:ММ:СС» как UTC.
- Почему здесь: тикет называет `export.ts` и правило выбора (пункт 1 «Что сделать»); 30 дней — ответ владельца на вопрос 1 спецификации.
- Без него: в выгрузку и в перенос попали бы все ~1000 фильтров сделок, включая 733 давно забытых (`docs/research/pipedrive-filters.md:8`).
- Требование: [Какие фильтры](../spec.md#перенос-фильтров-из-pipedrive-тикеты-20-09), [Done when](../issues/20-pipedrive-filters-export.md#done-when), пункты 1 и 4
- Риски и пробелы test-ов: что Pipedrive отдаёт `last_used_time` в UTC, не проверено на живом аккаунте; ошибка пояса сдвинула бы границу на несколько часов. Мутант «берёт все фильтры» — красный (5 тестов).

## 5. Токен — только из окружения и вычищается из любого вывода

Code: `apps/api/src/cli/pipedrive-filters.ts:100-108` · key lines: 102, 108
```ts
    return 2
  }
  const token = deps.env.PIPEDRIVE_API_TOKEN?.trim() ?? ''
  if (!token) {
    out.error('Не задана переменная окружения PIPEDRIVE_API_TOKEN (токен API Pipedrive)')
    return 1
  }
  // Предохранитель: какой бы текст ни пришёл в ошибку, токена в выводе не будет.
  const redact = (text: string) => text.replaceAll(token, '***')
```
- Что делает: токен берётся только из `PIPEDRIVE_API_TOKEN`: аргумента для него нет, неизвестный аргумент даёт код 2, и текст ошибки разбора аргументов не печатается (он повторил бы аргумент). Всё, что команда пишет в вывод, проходит через `redact`.
- Почему здесь: пункт 2 «Что сделать» — токен не пишется ни в файл, ни в вывод, ни в сообщения об ошибках. `redact` — второй рубеж: клиент и так не кладёт ни тело ответа, ни текст ошибки fetch в свои сообщения.
- Без него: токен, вставленный в команду аргументом, остался бы в истории терминала; любой будущий текст ошибки с телом ответа мог бы показать токен.
- Требование: [Done when](../issues/20-pipedrive-filters-export.md#done-when), пункт 3
- Риски и пробелы test-ов: `redact` ловит только точное совпадение строки токена. Тест на `401` с токеном в теле ответа проверяет и клиент, и команду; мутант «тело ответа в тексте ошибки» ловит тест клиента, а вывод команды остаётся чистым благодаря `redact`.

## 6. Файл выгрузки не попадает в git и читается только владельцем

Code: `apps/api/src/cli/pipedrive-filters.ts:127-133` · key lines: 128, 131, 132
```ts
    })
    const file = resolve(deps.cwd, parsed.out)
    // Права 0600: в файле имена и email сотрудников. mode у writeFile действует только при
    // создании файла, поэтому у перезаписанного файла права выставляются ещё раз.
    await writeFile(file, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
    await chmod(file, 0o600)
    out.log(`Файл выгрузки: ${redact(file)}`)
```
- Что делает: пишет выгрузку с правами 0600. Раньше, при разборе аргументов, команда отказывает, если имя `--out` не кончается на `.pipedrive-export.json`, — эта маска добавлена в `.gitignore`. Относительный путь считается от папки вызова (`INIT_CWD`, его выставляет pnpm), а не от `apps/api`.
- Почему здесь: пункт 2 «Что сделать» — `--out` обязателен, маска `*.pipedrive-export.json` в `.gitignore`. Обязательный суффикс — решение этого PR: так маска покрывает файл, где бы владелец его ни положил.
- Без него: файл с именами и email, сохранённый в папке репозитория под другим именем, мог бы уйти в коммит.
- Требование: [Что сделать](../issues/20-pipedrive-filters-export.md#что-сделать), пункт 2
- Риски и пробелы test-ов: на Windows права POSIX не действуют, тест проверяет их только на других системах. `git add -f` маска не останавливает.

## 7. Что сознательно не меняли

- Корневой `package.json` не трогали: его нет в списке файлов тикета. Поэтому из корня команда запускается как `pnpm --filter @alpi/api pipedrive-filters export …`, а короткое `pnpm pipedrive-filters` работает из `apps/api`. Инструкция пишет первый вариант.
- Раздел «Перенос» инструкции и команда `import` — тикет 09.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-filters apps/api/src/cli` — exit 0, 6 файлов, 58 тестов (новые — 26).
- Мутанты, по одному, каждый откачен: выбор без `last_used_time`, `POST` вместо `GET`, без `redirect: 'error'`, без повтора на `429`, без проверки пути, тело ответа в тексте ошибки, права 0644, без проверки суффикса `--out`, `--only` не учитывается — каждый даёт exit 1.
- `pnpm --filter @alpi/api pipedrive-filters export --out x.json` — exit 2 (суффикс); без `PIPEDRIVE_API_TOKEN` — exit 1, ни одного запроса.
- `gate fast` — exit 0 (lint, typecheck).
- Выгрузка настоящего Pipedrive — не проверено: нужен токен владельца.

## Проверить себя

1. Почему клиент запрещает редиректы, хотя Pipedrive API их не использует?
   - Ответ: fetch при перенаправлении отправляет те же заголовки на новый адрес, и `x-api-token` ушёл бы чужому хосту; `redirect: 'error'` обрывает запрос.
   - Строки: `apps/api/src/pipedrive-filters/client.ts:81-83`
2. Pipedrive прислал в списке фильтр с id `"1/../../users"`. Что произойдёт?
   - Ответ: выгрузка остановится с ошибкой: `listFilters` требует целый положительный id, а `request` всё равно не пропустил бы путь с «..» через `SAFE_PATH`.
   - Строки: `apps/api/src/pipedrive-filters/client.ts:99-100`
3. Фильтр сделок ни разу не использовался. Попадёт ли он в выгрузку без `--only`, и где его видно?
   - Ответ: не попадёт: `parseLastUsed(null)` даёт `null`, а выбор берёт только число не раньше `since`; в сводке он посчитан в «ни разу».
   - Строки: `apps/api/src/pipedrive-filters/export.ts:104-106`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] apps/api/src/cli/pipedrive-filters.ts:25 — подсказка USAGE печатает `pnpm pipedrive-filters export …`, из корня репозитория такой команды нет; [low] apps/api/src/cli/pipedrive-filters.ts:131 — файл выгрузки не проходит redact (сейчас Pipedrive токен в теле не отдаёт, утечки нет).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 73124
>
> - Утверждение 7: ручной пункт 5 (выгрузка настоящего Pipedrive) остаётся `[ ]`, в «Результат» записано «не проверено: нужен токен владельца».
> Не проверено:

Code: `apps/api/src/cli/pipedrive-filters.ts:25-25` · key lines: 25

```ts
const USAGE = `Использование: PIPEDRIVE_API_TOKEN=… pnpm pipedrive-filters export --out <файл>${EXPORT_FILE_SUFFIX} [--used-within-days ${DEFAULT_USED_WITHIN_DAYS}] [--only <файл со списком id>]`
```

Code: `apps/api/src/cli/pipedrive-filters.ts:131-131` · key lines: 131

```ts
    await writeFile(file, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
```
