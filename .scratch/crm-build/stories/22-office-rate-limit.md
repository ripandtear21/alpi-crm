# Code story — crm-build 22: Сотрудники одного офиса не мешают друг другу войти и работать: ограничение частоты запросов

Kind: pr · Epic: crm-build · Ticket: 22 · PR: - · Language: ru

## 1. Что было не так

Better Auth считал запросы по адресу и пути. У офиса адрес один, поэтому шестой вход за минуту, четвёртый код 2FA за 10 секунд и сотое чтение сессии получали 429, хотя никто ничего не подбирал. На клиенте отказ чтения сессии ронял экран в «Something went wrong!».
- Требование: [Что сделать](../issues/22-office-rate-limit.md#что-сделать)

## 2. Чьи неудачи складываются вместе

Code: `apps/api/src/auth/attempt-limit.ts:103-122` · key lines: 108, 112, 113, 118, 119, 120
```ts
  function rulesOf({ path, account, device }: Attempt): CountedRule[] {
    const byAddress = ADDRESS_RULES[path] ?? CODE_RATE_LIMIT
    if (account === null) return [{ rule: byAddress, by: ['ip'] as const }]
    // Вместе с неудачами известных браузеров: своя cookie не даёт к той же записи с того же адреса
    // больше попыток, чем было бы без неё.
    const together = { rule: byAddress, by: ['ip', 'account'] as const, everyone: true }
    if (device !== null) {
      return [
        together,
        { rule: byAddress, by: ['device'] as const },
        { rule: SIGN_IN_DEVICE_LIMIT, by: ['device'] as const },
      ]
    }
    return [
      together,
      { rule: byAddress, by: ['ip'] as const },
      { rule: SIGN_IN_ACCOUNT_IP_LIMIT, by: ['ip', 'account'] as const },
      { rule: SIGN_IN_ACCOUNT_LIMIT, by: ['account'] as const },
    ]
  }
```
- Что делает: задаёт, какие неудачные попытки считать и сколько их можно. Обычная попытка проверяется по адресу, по паре «запись и адрес» и по записи со всех адресов. Попытка из браузера, где эта запись уже входила с кодом 2FA, — по самому браузеру.
- Почему здесь: библиотека считает по «адрес|путь» и не видит ни email, ни ответа; это записано в шапке файла. Прямая блокировка записи по email позволила бы постороннему закрыть вход сотруднику, поэтому у известного браузера свой счётчик.
- Без него: либо офис делит один предел, либо запись закрывает любой, кто знает email.
- Требование: [Что сделать, п. 2](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: числа выбраны без владельца и ждут подтверждения. Подбор с пяти и больше адресов закрывает вход из нового браузера, пока он идёт. Каждый предел держит отдельный тест; мутанты без него падают.

## 3. Место занимается до проверки пароля

Code: `apps/api/src/auth/attempt-limit.ts:194-215` · key lines: 195, 201, 202, 208
```ts
    for (let step = 0; ; step++) {
      const taken = await take(attempt, Date.now())
      if (typeof taken === 'string') {
        reserved.set(ctx.request, taken)
        return
      }
      // Место может освободиться сейчас же: соседи по офису ещё проверяют свои пароли.
      if (taken.mayFree && step < WAIT_STEPS) {
        await sleep(WAIT_STEP_MS)
        continue
      }
      const seconds = taken.mayFree
        ? 1
        : Math.max(1, Math.ceil((taken.retryAt - Date.now()) / 1000))
      throw new APIError(
        'TOO_MANY_REQUESTS',
        { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Please try again later.' },
        // X-Retry-After — как у ограничителя Better Auth.
        { 'Retry-After': String(seconds), 'X-Retry-After': String(seconds) },
      )
    }
  }
```
- Что делает: занимает место в пределе до проверки пароля или кода. Мест нет — ждёт, если их держат ещё не проверенные попытки соседей, иначе отвечает 429 с временем ожидания.
- Почему здесь: если считать неудачи после проверки, параллельные запросы все пройдут мимо предела. А если занятое место сразу значит отказ, то 30 одновременных верных входов вытеснят друг друга.
- Без него: двадцать параллельных паролей проверились бы все, или офис снова получал бы 429 утром.
- Требование: [Что сделать, п. 2 и 3](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: ожидание — не больше пяти секунд. Процесс, упавший на проверке, оставляет место занятым до конца окна: это считается неудачей, тест есть.

## 4. Удача возвращает место

Code: `apps/api/src/auth/attempt-limit.ts:227-240` · key lines: 229, 230, 237, 239
```ts
    const id = reserved.get(ctx.request)
    if (!id) return
    if (isAPIError(ctx.context.returned)) {
      await db.updateTable('sign_in_attempt').set({ pending: false }).where('id', '=', id).execute()
      await db
        .deleteFrom('sign_in_attempt')
        .where('at', '<', String(Date.now() - KEEP_SECONDS * 1000))
        .execute()
      return
    }
    await db.deleteFrom('sign_in_attempt').where('id', '=', id).execute()
    const email = ctx.context.newSession?.user.email
    if (email && ctx.path.startsWith('/two-factor/verify-')) await rememberDevice(ctx, email)
  }
```
- Что делает: при отказе оставляет попытку в таблице и удаляет старые строки. При удаче удаляет только свою строку, а после кода 2FA делает браузер известным.
- Почему здесь: удача возвращает ровно одно место и не обнуляет счётчик. Иначе подбирающий чередовал бы чужие пароли со своим верным входом.
- Без него: удачные входы расходовали бы предел офиса, как раньше.
- Требование: [Что сделать, п. 2](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: cookie браузера украдена — к одной этой записи появляются отдельные 10 попыток за 15 минут с других адресов. С того же адреса за минуту по-прежнему пять на всех.

## 5. Чтение сессии и общий потолок

Code: `apps/api/src/auth/auth.ts:250-255` · key lines: 251, 254
```ts
      customRules: {
        ...Object.fromEntries(ATTEMPT_LIMITED_PATHS.map((path) => [path, ADDRESS_REQUEST_LIMIT])),
        // Клиент читает сессию на каждом переходе. С действующей сессией предела нет, как и у
        // остального API; без неё — общее умолчание на адрес.
        '/get-session': async (request, rule) => ((await hasSession(request)) ? false : rule),
      },
```
- Что делает: на путях входа и кода заменяет числа библиотеки общим потолком 100 запросов за 10 секунд. Чтение сессии не ограничивает, если сессия действует; без неё предел прежний.
- Почему здесь: это штатная настройка библиотеки; место названо в тикете. Сессия проверяется по базе, а не по наличию cookie: поддельная и отозванная остаются под пределом.
- Без него: 30 человек, открывающих страницу раз в 2 секунды, получали бы 429.
- Требование: [Что сделать, п. 1](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: чтение сессии обращается к базе дважды, зато не пишет в `rate_limit`. Под нагрузкой не измерялось.

## 6. Клиент: «не прочиталось» — не «вышел»

Code: `apps/web/src/session-cache.ts:109-126` · key lines: 116, 118, 121, 123
```ts
  async function readUntilAnswered(turn: number): Promise<Session | null> {
    for (let failures = 0; ; failures += 1) {
      try {
        const session = await auth.getSession()
        if (turn === reads) setTrouble(null)
        return session
      } catch (error) {
        if (turn !== reads) return latest
        const refused = error instanceof SessionReadError ? error : null
        setTrouble(refused?.status === 429 ? 'busy' : 'offline')
        const step = Math.min(failures, RETRY_PAUSES_MS.length - 1)
        await pause(
          Math.min(refused?.retryAfterMs ?? RETRY_PAUSES_MS[step] ?? MAX_PAUSE_MS, MAX_PAUSE_MS),
        )
        if (turn !== reads) return latest
      }
    }
  }
```
- Что делает: повторяет чтение сессии, пока сервер не ответит. Пауза — из ответа сервера. Если начался новый переход, прежнее чтение отдаёт его ответ и больше не спрашивает.
- Почему здесь: пока чтение не закончилось, маршрутизатор держит открытый экран, и введённое остаётся. Сессию читают все маршруты с входом, поэтому правило одно на всех.
- Без него: обрыв сети ронял бы открытую страницу вместе с начатой правкой.
- Требование: [Что сделать, п. 4](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: ответ «не вошёл» и вход другого человека идут прежним путём: тесты crm-pipedrive-look/77 не менялись. Полоса с сообщением снимками не проверена.

## 7. Один проверенный адрес клиента

Code: `apps/web/Caddyfile:5-11` · key lines: 7, 8, 9
```caddyfile
{
	servers {
		trusted_proxies static {$CADDY_TRUSTED_PROXIES:127.0.0.1/32}
		trusted_proxies_strict
		client_ip_headers {$CADDY_CLIENT_IP_HEADER:X-Forwarded-For}
	}
}
```
- Что делает: называет прокси, которым Caddy верит, и заголовок с адресом клиента. Дальше Caddy передаёт API ровно один адрес.
- Почему здесь: все пределы держатся на адресе. На Railway перед Caddy стоит прокси платформы: без настройки у всех клиентов был бы его адрес.
- Без него: на Railway вся система делила бы один счётчик, а подделать адрес можно было бы заголовком.
- Требование: [Что сделать, п. 6](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: поведение проверено настоящим Caddy на локальном адресе, но не на Railway: из каких адресов приходит его прокси, документация не говорит. Не настроено — API пишет предупреждение в журнал.

## 8. Как проверено

- `pnpm vitest run apps/api/src/auth/ --maxWorkers 1` exit 0: офис, подборы, параллельные запросы, адрес.
- `pnpm vitest run apps/web/src/user-switch.test.tsx` и `apps/web/src/session-cache.test.tsx` exit 0: клиент.
- Мутанты в копии дерева: 15 на сервере и 9 на клиенте, все пойманы.

## Проверить себя

1. Почему неудачные пароли из известного браузера считаются отдельно, а не вместе с остальными попытками к этой записи?
   - Ответ: иначе посторонний, зная email, заполнил бы предел записи и закрыл вход сотруднику.
   - Строки: `apps/api/src/auth/attempt-limit.ts:109-115`
2. Что сломается, если записывать неудачу после проверки пароля, а не занимать место до неё?
   - Ответ: параллельные запросы увидят одинаковый счётчик и все пройдут проверку сверх предела.
   - Строки: `apps/api/src/auth/attempt-limit.ts:194-199`
3. Почему отозванная сессия не читается без ограничений, хотя её cookie подписана верно?
   - Ответ: предел снимает только действующая сессия, найденная в базе, а не наличие cookie.
   - Строки: `apps/api/src/auth/auth.ts:252-254`
