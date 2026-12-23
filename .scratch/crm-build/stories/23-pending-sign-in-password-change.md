# Code story — crm-build 23: Смена пароля отменяет вход, начатый со старым паролем; мелочи полосы «сессия не читается»

Kind: pr · Epic: crm-build · Ticket: 23 · PR: - · Language: ru

## 1. Что было не так

Вход идёт в два шага: пароль, затем код 2FA. Better Auth до 10 минут помнит, что пароль принят, и о смене пароля не знает. Верный код открывал сессию и после смены пароля, и после отзыва сессий, и после отключения участника. Заблокированная запись отказ уже получала.
- Требование: [Что сделать](../issues/23-pending-sign-in-password-change.md#что-сделать)

## 2. Начатый вход получает отметку

Code: `apps/api/src/auth/pending-sign-in.ts:38-68` · key lines: 51, 59, 66, 67
```ts
  async function started(
    { identifier, value: userId }: { identifier: string; value: string },
    ctx: HookContext | null,
  ): Promise<void> {
    if (!isPendingSignIn(identifier)) return
    await marks()
      .where('user_id', '=', userId)
      .where('seen_at', '<', String(Date.now() - PENDING_MAX_AGE_MS))
      .execute()
    // Пока проверялся пароль, его могли сменить. Чтение с блокировкой ждёт начатую смену, а новая
    // дождётся конца этой транзакции и увидит отметку.
    const account = await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('known_device')
        .values({ id: identifier, user_id: userId, account: PENDING, seen_at: Date.now() })
        .execute()
      return trx
        .selectFrom('account')
        .select('password')
        .where('user_id', '=', userId)
        .where('provider_id', '=', 'credential')
        .forShare()
        .executeTakeFirst()
    })
    const password: unknown = ctx?.body?.password
    const valid =
      typeof password === 'string' &&
      !!account?.password &&
      (await ctx?.context.password.verify({ hash: account.password, password }))
    if (!valid) await marks().where('id', '=', identifier).execute()
  }
```
- Что делает: когда библиотека запомнила начатый вход, кладёт строку с тем же номером в таблицу известных браузеров, читает действующий хеш пароля и ещё раз сверяет с ним присланный пароль. Не сошлось — отметка стирается, вход отменён с самого начала.
- Почему здесь: известный браузер и начатый вход отменяют одни и те же события, и на них уже есть триггеры миграции 0064. Так учтён и пароль, изменённый в обход API, а новая миграция не нужна.
- Без него: пароль проверили, тут же его сменили, а отметка появилась после смены — и старый пароль открыл бы сессию.
- Требование: [Что сделать, п. 1](../issues/23-pending-sign-in-password-change.md#что-сделать)
- Риски и пробелы test-ов: на каждый вход с 2FA хеш проверяется второй раз. Чтение с блокировкой ждёт незаписанную смену; оба порядка держат отдельные тесты.

## 3. Отменённый вход забывается до проверки кода

Code: `apps/api/src/auth/pending-sign-in.ts:74-84` · key lines: 80, 83
```ts
  async function before(ctx: HookContext): Promise<void> {
    const id = await pendingId(ctx)
    if (!id) return
    const mark = await db
      .selectFrom('known_device')
      .select('id')
      .where('id', '=', id)
      .where('account', '=', PENDING)
      .executeTakeFirst()
    if (!mark) await ctx.context.internalAdapter.deleteVerificationByIdentifier(id)
  }
```
- Что делает: отметки нет — удаляет и запись библиотеки. Дальше библиотека отвечает сама, как на истёкший вход, а журнал и счётчик попыток работают обычным путём.
- Почему здесь: после проверки кода резервный код был бы уже потрачен, а неверные коды шли бы в счётчик, который закрывает запись на 15 минут.
- Без него: владелец старого пароля тратил бы попытки чужой записи, а человек терял бы резервный код.
- Требование: [Что сделать, п. 1](../issues/23-pending-sign-in-password-change.md#что-сделать)
- Риски и пробелы test-ов: в журнале у такого отказа нет имени человека, как и при истёкшем входе. Входы, начатые до обновления сервера, отметки не имеют: пароль придётся ввести ещё раз.

## 4. Сессия сначала создаётся, потом снимается отметка

Code: `apps/api/src/auth/pending-sign-in.ts:90-109` · key lines: 98, 102, 108
```ts
  async function after(ctx: HookContext): Promise<void> {
    const created = ctx.context.newSession
    // Сессия до запроса есть — это не вход, а настройка 2FA.
    if (!created || ctx.context.session) return
    let valid = false
    try {
      const id = await pendingId(ctx)
      // Отмена, которая ещё идёт, держит строку: удаление её дождётся.
      const mark = id && (await marks().where('id', '=', id).returning('id').executeTakeFirst())
      valid = !!mark
    } finally {
      if (!valid) {
        await ctx.context.internalAdapter.deleteSession(created.session.token)
        ctx.context.setNewSession(null)
      }
    }
    if (valid) return
    const { INVALID_TWO_FACTOR_COOKIE } = TWO_FACTOR_ERROR_CODES
    ctx.context.returned = APIError.from('UNAUTHORIZED', INVALID_TWO_FACTOR_COOKIE)
  }
```
- Что делает: после верного кода снимает отметку. Снимать нечего — вход отменили, пока код проверялся: сессия удаляется, ответ становится отказом.
- Почему здесь: порядок закрывает гонку. Отмена успела раньше — это видно по отметке. Позже — сессия уже есть в базе, и её закроет тот, кто закрывает сессии. Удаление, а не чтение, ждёт ещё не записанную отмену.
- Без него: пароль, сменённый между проверкой кода и созданием сессии, оставлял бы сессию со старым паролем.
- Требование: [Что сделать, п. 1](../issues/23-pending-sign-in-password-change.md#что-сделать)
- Риски и пробелы test-ов: отказ подменяет ответ в контексте библиотеки; при её обновлении это держит тест гонки. В этой гонке резервный код всё же тратится.

## 5. Сессии закрываются ещё раз

Code: `apps/api/src/auth/attempt-limit.ts:286-304` · key lines: 297, 300, 301
```ts
  async function forgetRevoked(ctx: HookContext): Promise<void> {
    const { session, returned } = ctx.context
    let userId: string | undefined
    let kept: string | undefined
    if (ctx.path === REVOKE_USER_PATH) userId = String(ctx.body.userId)
    else if (REVOKE_OWN_PATHS.has(ctx.path)) {
      userId = session?.user.id
      if (ctx.path === '/revoke-other-sessions') kept = session?.session.token
    } else if (ctx.path === '/change-password') {
      // Токен новой сессии в ответе есть, только если остальные закрыты.
      kept = (returned as { token?: string | null } | undefined)?.token ?? undefined
      if (kept) userId = session?.user.id
    }
    if (!userId) return
    await db.deleteFrom('known_device').where('user_id', '=', userId).execute()
    let raced = db.deleteFrom('session').where('user_id', '=', userId)
    if (kept) raced = raced.where('token', '<>', kept)
    await raced.execute()
  }
```
- Что делает: после отзыва сессий и смены пароля забывает браузеры и начатые входы, затем снова удаляет сессии человека, кроме той, что ему остаётся.
- Почему здесь: файл назван в тикете. Библиотека удаляет сессии раньше, чем записан новый пароль, и вход, законченный между этими шагами, её удаление не видит.
- Без него: такая сессия жила бы дальше, хотя человек закрыл все.
- Требование: [Что сделать, п. 2](../issues/23-pending-sign-in-password-change.md#что-сделать)
- Риски и пробелы test-ов: смена пароля без просьбы закрыть сессии чужих не трогает, на это есть тест; наш клиент просит всегда.

## 6. Фокус после полосы

Code: `apps/web/src/layout/session-notice.tsx:85-102` · key lines: 91, 99
```tsx
function useFocusReturn(region: HTMLElement) {
  useLayoutEffect(() => {
    let previous: HTMLElement | null = null
    const remember = (node: EventTarget | null) => {
      if (!(node instanceof HTMLElement) || node === document.body || region.contains(node)) return
      const kept = previous?.isConnected && previous.matches(FIELD)
      if (node.matches(FIELD) || !kept) previous = node
    }
    const onFocusIn = (event: FocusEvent) => remember(event.target)
    remember(document.activeElement)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      // Очистка идёт до удаления узла: кнопка ещё на странице.
      if (region.contains(document.activeElement)) previous?.focus()
    }
  }, [region])
}
```
- Что делает: пока полоса видна, помнит последнее поле, где был человек. Исчезает кнопка с фокусом — возвращает его туда.
- Почему здесь: файл назван в тикете. Очистка эффекта идёт до удаления кнопки, поэтому ещё видно, что фокус на ней.
- Без него: после удачного повтора фокус пропадал, и с клавиатуры приходилось идти к полю с начала страницы.
- Требование: [Что сделать, п. 4](../issues/23-pending-sign-in-password-change.md#что-сделать)
- Риски и пробелы test-ов: проверено в happy-dom и Chromium, в Safari — нет. Пустая область полосы больше не скрыта через display: none, но настоящей программой чтения с экрана это не проверялось.

## 7. Как проверено

- `pnpm vitest run apps/api/src/auth/pending-sign-in.test.ts --maxWorkers 1` exit 0: каждое событие, вход соседа, гонки. На прежнем коде красные 19 из 21.
- `pnpm vitest run apps/api/src/auth/attempt-limit.test.ts --maxWorkers 1` exit 0: пределы и известные браузеры без изменений.
- `pnpm vitest run apps/web/src/layout/session-notice.test.tsx --maxWorkers 1` exit 0: полоса и фокус.
- Мутанты в копии дерева: 10 на сервере и 5 на клиенте; что нашли двое выживших — в «Результате» тикета.

## Проверить себя

1. Почему сессия создаётся раньше, чем снимается отметка, а не наоборот?
   - Ответ: иначе отмена между этими шагами не увидела бы ни отметки, ни сессии, и сессия осталась бы.
   - Строки: `apps/api/src/auth/pending-sign-in.ts:90-109`
2. Почему пароль сверяется второй раз, хотя вход его только что проверил?
   - Ответ: между проверкой и отметкой пароль могли сменить, а стирать отметку было ещё нечего.
   - Строки: `apps/api/src/auth/pending-sign-in.ts:38-68`
3. Почему после смены пароля сессии удаляются ещё раз, если библиотека их уже удалила?
   - Ответ: она удаляет их до записи нового пароля, и вход, законченный между шагами, остался бы.
   - Строки: `apps/api/src/auth/attempt-limit.ts:286-304`

## 8. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-build/23, проверена голова d6023c53 (линза правильности, главное — защита входа).
> - Смена и сброс пароля, временный пароль, отзыв сессий и отключение отменяют вход, начатый со старым паролем; вход соседа продолжается.
> - Гонки: шесть кругов «смена пароля, два кода и вход со старым паролем» оставляют одну сессию — у того, кто сменил; ответов 500 нет.
> - Отметка начатого входа не даёт льгот известного браузера и не используется дважды; второй фактор не обходится; пределы попыток прежние.
>
> Проверено: pending-sign-in 21/21, attempt-limit 39/39, auth 15/15, session-notice 19/19, story-check — 0; мутанты красные.
>
> CI: прогон 51240116048 на d6023c53 — зелёный.
>
> Could not verify: программа чтения с экрана, Safari, замер времени ответа.
> Consider: none
> Noted: `apps/web/src/layout/session-notice.tsx:90-91` [low] — под окном без полей фокус после повтора уходит со страницы, как и раньше. Решено без владельца, подтвердить: отдельного текста «пароль сменили» на экране кода нет; отключение в одном проекте отменяет начатый вход целиком.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 197415

Code: `apps/web/src/layout/session-notice.tsx:90-91` · key lines: 90

```tsx
      const kept = previous?.isConnected && previous.matches(FIELD)
      if (node.matches(FIELD) || !kept) previous = node
```
