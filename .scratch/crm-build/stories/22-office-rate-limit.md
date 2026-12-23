# Code story — crm-build 22: Сотрудники одного офиса не мешают друг другу войти и работать: ограничение частоты запросов

Kind: pr · Epic: crm-build · Ticket: 22 · PR: - · Language: ru

## 1. Что было не так

Better Auth считал запросы по адресу и пути. У офиса адрес один, поэтому шестой вход за минуту, четвёртый код 2FA за 10 секунд и сотое чтение сессии получали 429, хотя никто ничего не подбирал. На клиенте отказ чтения сессии ронял экран в «Something went wrong!».
- Требование: [Что сделать](../issues/22-office-rate-limit.md#что-сделать)

## 2. Чьи неудачи складываются вместе

Code: `apps/api/src/auth/attempt-limit.ts:126-146` · key lines: 131, 135, 136, 137, 142, 143, 144
```ts
  function rulesOf({ path, account, device }: Attempt): CountedRule[] {
    const byAddress = ADDRESS_RULES[path]
    if (account === null) return [{ rule: byAddress, by: ['ip'], from: 'new' }]
    // Вместе с неудачами известных браузеров: своя cookie не даёт к той же записи с того же адреса
    // больше попыток, чем было бы без неё.
    const together: CountedRule = { rule: byAddress, by: ['ip', 'account'], from: 'any' }
    if (device !== null) {
      return [
        together,
        { rule: byAddress, by: ['device'], from: 'known' },
        { rule: SIGN_IN_DEVICE_LIMIT, by: ['device'], from: 'known' },
        { rule: SIGN_IN_DEVICES_LIMIT, by: ['account'], from: 'known' },
      ]
    }
    return [
      together,
      { rule: byAddress, by: ['ip'], from: 'new' },
      { rule: SIGN_IN_ACCOUNT_IP_LIMIT, by: ['ip', 'account'], from: 'new' },
      { rule: SIGN_IN_ACCOUNT_LIMIT, by: ['account'], from: 'new' },
    ]
  }
```
- Что делает: задаёт, какие неудачные попытки считать и сколько их можно. Обычная попытка проверяется по адресу, по паре «запись и адрес» и по записи со всех адресов. Попытка из браузера, где эта запись уже входила с кодом 2FA, — по самому браузеру и по всем таким браузерам записи вместе.
- Почему здесь: библиотека считает по «адрес|путь» и не видит ни email, ни ответа; это записано в шапке файла. Прямая блокировка записи по email позволила бы постороннему закрыть вход сотруднику, поэтому у известного браузера свой счётчик.
- Без него: либо офис делит один предел, либо запись закрывает любой, кто знает email.
- Требование: [Что сделать, п. 2](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: числа выбраны без владельца и ждут подтверждения. Подбор с пяти и больше адресов закрывает вход из нового браузера, пока он идёт, а коллега с того же адреса — почти на 15 минут; на это есть тест. Каждый предел держит отдельный тест; мутанты без него падают.

## 3. Место занимается до проверки пароля

Code: `apps/api/src/auth/attempt-limit.ts:221-241` · key lines: 222, 228, 229, 235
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
        { 'Retry-After': String(seconds) },
      )
    }
  }
```
- Что делает: занимает место в пределе до проверки пароля или кода. Мест нет — ждёт, если их держат ещё не проверенные попытки соседей, иначе отвечает 429 с временем ожидания.
- Почему здесь: если считать неудачи после проверки, параллельные запросы все пройдут мимо предела. А если занятое место сразу значит отказ, то 30 одновременных верных входов вытеснят друг друга.
- Без него: двадцать параллельных паролей проверились бы все, или офис снова получал бы 429 утром.
- Требование: [Что сделать, п. 2 и 3](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: ожидание — не больше пяти секунд. Процесс, упавший на проверке, оставляет место занятым до конца окна: это считается неудачей, тест есть.

## 4. Удача возвращает место, любой другой выход его закрывает

Code: `apps/api/src/auth/attempt-limit.ts:244-271` · key lines: 249, 250, 253, 265, 267, 269
```ts
  async function after(ctx: HookContext): Promise<void> {
    const failed = isAPIError(ctx.context.returned)
    if (!failed) await forgetRevoked(ctx)
    const id = ctx.request && reserved.get(ctx.request)
    // Отказ закрывает `settle`: он видит и те выходы, после которых этот хук не вызывается.
    if (!ctx.request || !id || failed) return
    await db.deleteFrom('sign_in_attempt').where('id', '=', id).execute()
    reserved.delete(ctx.request)
    const user = ctx.context.newSession?.user
    if (user && ctx.path.startsWith('/two-factor/verify-')) await rememberDevice(ctx, user)
  }

  /**
   * Обработать запрос входа; чем бы он ни кончился, попытка закрыта. Без этого место после раннего
   * отказа или исключения считалось бы занятым, и соседи по адресу ждали бы его исхода.
   */
  async function settle(
    request: Request,
    handle: (request: Request) => Promise<Response>,
  ): Promise<Response> {
    try {
      return await handle(request)
    } finally {
      const id = reserved.get(request)
      // База не ответила — ответ не подменяем: через PENDING_FRESH_MS попытка и так неудача.
      if (id) await fail(id).catch(() => {})
    }
  }
```
- Что делает: при удаче удаляет только свою строку, а после кода 2FA делает браузер известным. `settle` оборачивает весь обработчик входа: чем бы запрос ни кончился, оставшаяся попытка записана как неудача.
- Почему здесь: удача возвращает ровно одно место и не обнуляет счётчик, иначе подбирающий чередовал бы чужие пароли со своим верным входом. А хук `after` библиотека не зовёт после раннего отказа и исключения, поэтому закрывать попытку только в нём нельзя.
- Без него: удачные входы расходовали бы предел офиса, как раньше, а отказ «новый пароль совпадает с текущим» держал бы соседей в ожидании до пяти секунд.
- Требование: [Что сделать, п. 2](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: тесты есть на ранний отказ, исключение и обрыв соединения. Журнал входов пишется раньше счётчика: отказ счётчика не оставляет вход без записи, это тоже тест. База не ответила при закрытии — попытка станет неудачей сама через 10 секунд.

## 5. Кого и когда забывают известные браузеры

Code: `packages/db/migrations/0064_sign_in_attempt.ts:75-87` · key lines: 76, 80, 84, 85
```ts
  await sql`
    create trigger forget_known_devices after insert or update of password on account
      for each row execute function public.forget_known_devices()
  `.execute(db)
  await sql`
    create trigger forget_known_devices after update of banned on "user"
      for each row when (new.banned) execute function public.forget_known_devices()
  `.execute(db)
  await sql`
    create trigger forget_known_devices after update of disabled_at on project_member
      for each row when (old.disabled_at is null and new.disabled_at is not null)
      execute function public.forget_known_devices()
  `.execute(db)
```
- Что делает: удаляет номера браузеров человека, когда меняется или выдаётся пароль, когда учётную запись блокируют и когда участника отключают в проекте.
- Почему здесь: пароль и блокировку меняют разные места: Better Auth, выдача временного пароля, синхронизация Pipedrive, команда создания владельца. Триггер действует на всех. Отзыв всех сессий по строкам таблицы не отличить от выхода, его обрабатывает `forgetRevoked` в ограничителе.
- Без него: украденная cookie давала бы отдельные попытки и после смены пароля.
- Требование: [Что сделать, п. 2](../issues/22-office-rate-limit.md#что-сделать)
- Риски и пробелы test-ов: у каждого события свой тест. Браузер, из которого человек сменил пароль, тоже забыт и снова станет известным после входа с кодом. Номер выдаётся только за такой вход.

## 6. Чтение сессии и общий потолок

Code: `apps/api/src/auth/auth.ts:255-260` · key lines: 256, 259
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

## 7. Клиент: «не прочиталось» — не «вышел»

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
- Риски и пробелы test-ов: ответ «не вошёл» и вход другого человека идут прежним путём: тесты crm-pipedrive-look/77 не менялись. Молчащий сервер — обрыв через 15 секунд (`auth-api.ts`), тест есть. Кнопка повтора в открытом модальном окне лежит внутри него (`layout/session-notice.tsx`), это проверяют компонентный и сквозной тесты.

## 8. Один проверенный адрес клиента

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
- Риски и пробелы test-ов: поведение проверено настоящим Caddy на локальном адресе, но не на Railway: из каких адресов приходит его прокси, документация не говорит. Не настроено — API пишет предупреждение в журнал, но только про внутренний адрес (на сервере в локальной сети оно может быть лишним); прокси с публичным адресом ловит ручная проверка из `.env.example`.

## 9. Как проверено

- `pnpm vitest run apps/api/src/auth/ --maxWorkers 1` exit 0: офис, подборы, параллельные запросы, известные браузеры, незакрытые попытки, адрес.
- `pnpm vitest run apps/web/src/user-switch.test.tsx`, `apps/web/src/session-cache.test.tsx`, `apps/web/src/layout/session-notice.test.tsx` exit 0: клиент.
- `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0: миграция вперёд и назад.
- Мутанты в копии дерева: первый круг — 15 на сервере и 9 на клиенте, доработки — ещё 9 на сервере и 3 на клиенте; все пойманы.

## Проверить себя

1. Почему неудачные пароли из известного браузера считаются отдельно, а не вместе с остальными попытками к этой записи?
   - Ответ: иначе посторонний, зная email, заполнил бы предел записи и закрыл вход сотруднику.
   - Строки: `apps/api/src/auth/attempt-limit.ts:132-139`
2. Что сломается, если записывать неудачу после проверки пароля, а не занимать место до неё?
   - Ответ: параллельные запросы увидят одинаковый счётчик и все пройдут проверку сверх предела.
   - Строки: `apps/api/src/auth/attempt-limit.ts:221-226`
3. Почему отозванная сессия не читается без ограничений, хотя её cookie подписана верно?
   - Ответ: предел снимает только действующая сессия, найденная в базе, а не наличие cookie.
   - Строки: `apps/api/src/auth/auth.ts:257-259`

## 10. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-build/22, проверена голова 66867a05: вся ветка на fd8b7bac (второй круг и полное ревью), правки после него отдельно.
> - Известные браузеры одной записи делят общий предел; смена пароля и отзыв сессий снимают признак известного браузера.
> - Числа в «Результате» тикета совпадают с кодом, прежний уровень защиты от подбора сохранён, исключения названы там же.
> - Полоса «сессия не читается» работает и поверх открытого окна, введённое не теряется.
>
> Проверено: attempt-limit 39/39, session-notice 10/10, toast 32/32, dialog 40/40, story-check — 0; мутанты красные; снимки на 1280 и 390 px просмотрены.
>
> CI: прогон 51220362197 на 66867a05 — зелёный.
>
> Could not verify: настоящий Caddy и прокси Railway, программа чтения с экрана.
> Consider: none
> Noted: `apps/web/src/layout/session-notice.css:15` [low] — программа чтения с экрана может не объявить полосу. Решено без владельца, подтвердить: все новые пределы из таблиц тикета.
> Dismissed: none
> Review depth: max — Risk: high в тикете, scale 2026-12
> Review tokens: 329231 (последний круг)

Code: `apps/web/src/layout/session-notice.css:15-15` · key lines: 15

```css
.session-notice:empty {
```
