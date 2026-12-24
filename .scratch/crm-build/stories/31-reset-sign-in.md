# Code story — crm-build 31: Сброс входа сотрудника, правка имени и email

Kind: pr · Epic: crm-build · Ticket: 31 · PR: - · Language: ru

## 1. Что было не так

Сотрудник забыл пароль или потерял телефон с кодами, и помочь ему никто не мог: временный пароль выдавался только тому, у кого пароля ещё нет. Имя и email сотрудника не правились. При этом ошибка в таком действии — это чужая учётная запись в чужих руках, поэтому половина кода здесь отвечает не на вопрос «как сбросить», а на вопрос «кому нельзя».
- Требование: [Что сделать](../issues/31-reset-sign-in.md#что-сделать)

## 2. Одна проверка «кому нельзя»

Code: `apps/api/src/members/service.ts:763-781` · key lines: 773, 774, 775, 777

```ts
async function lockForChange(
  ctx: MemberContext,
  userId: string,
  change: AccountChange,
): Promise<Outcome<{ account: LockedAccount; target: LockedMember }>> {
  // Чужую учётную запись не блокируем: сначала — есть ли человек в проекте.
  const [member] = await listMembers(ctx.db, userId)
  const account = member ? await lockAccount(ctx.db, { id: userId }) : null
  const target = account ? await lockTarget(ctx, userId) : null
  if (!account || !target) return refuse(404, 'MEMBER_NOT_FOUND')
  if (account.id === ctx.actor.userId) return refuse(403, 'OWN_ACCOUNT')
  if (isSystemOwner(account)) return refuse(403, 'SYSTEM_OWNER')
  const failure = await accountFailure(ctx.db, ctx.actor, target, change)
  if (failure) return refuse(403, failure)
  if (await deniedInOtherProjects(ctx, userId, change)) {
    return refuse(403, 'MEMBER_IN_OTHER_PROJECTS')
  }
  return ok({ account, target })
}
```

- Что делает: блокирует учётную запись и участие, потом отказывает для себя, для владельца системы, для того, кого этому человеку менять нельзя, и для того, над кем в другом его проекте нет такого же права. Первое нарушение и есть ответ. `change` говорит, что меняют: имя или вход.
- Почему здесь: тикет требует общую проверку с выдачей временного пароля и называет этот файл. Сброс, имя и email вызывают одну функцию.
- Без него: администратор одного проекта получил бы пароль, который открывает и другой проект. Или сменил бы email на свой, а потом сбросил вход.
- Требование: [Что сделать](../issues/31-reset-sign-in.md#что-сделать)
- Риски и пробелы test-ов: человека могут добавить в новый проект сразу после сброса; это то же, что с новой учётной записью, и здесь не решалось.

## 3. Вход меняет только администратор

Code: `apps/api/src/roles/guard.ts:200-202` · key lines: 201

```ts
export function checkSignInChange(actor: MemberAccess): GuardFailure | null {
  return actor.isAdmin ? null : 'SIGN_IN_ADMIN_ONLY'
}
```

- Что делает: сброс, новый email и временный пароль существующему участнику разрешает только администратору. `deniedInOtherProjects` проверяет то же в каждом другом проекте человека.
- Почему здесь: рядом правило о командах с той же причиной. Кто получил временный пароль, тот владеет учётной записью и видит её записи.
- Без него: кадровик с охватом «свои» сбросил бы вход коллеге с такими же правами, вошёл под ним и прочитал чужие сделки. Сравнение прав этого не видит: права одинаковые, записи разные.
- Требование: [Результат](../issues/31-reset-sign-in.md#результат)
- Риски и пробелы test-ов: это умолчание управляющей сессии, не слова владельца. Имя меняет прежнее право.

## 4. Код второго фактора того, кто действует

Code: `apps/api/src/members/members.ts:120-128` · key lines: 122, 124, 125, 126

```ts
async function refuseCode(c: Ctx, auth: Auth, code: unknown) {
  if (typeof code !== 'string' || !CODE.test(code)) return invalid(c, 'code')
  const checked = await auth.confirmCode(c.req.raw, c.get('session').user.id, code)
  if (checked === 'ok') return null
  if (checked === 'invalid') return fail(c, 403, 'SECOND_FACTOR_INVALID')
  if (checked === 'used') return fail(c, 403, 'SECOND_FACTOR_USED')
  c.header('Retry-After', checked.retryAfter)
  return c.json({ code: 'TOO_MANY_ATTEMPTS' satisfies MemberErrorCode }, 429)
}
```

- Что делает: принимает только шесть цифр, проверяет их функцией библиотеки входа и различает «неверный», «уже принят» и «попытки кончились».
- Почему здесь: тикет требует код перед сбросом и перед сменой email. Маршрут зовёт проверку до любого изменения.
- Без него: украденной сессии администратора хватило бы, чтобы забрать любую учётную запись.
- Требование: [Что сделать](../issues/31-reset-sign-in.md#что-сделать)
- Риски и пробелы test-ов: резервный код не принимается; администратор без телефона сам просит о сбросе другого администратора.

## 5. Один код — одно действие

Code: `apps/api/src/auth/accepted-codes.ts:26-47` · key lines: 32, 40, 43, 46

```ts
  async function after(ctx: HookContext): Promise<void> {
    const { returned } = ctx.context
    if (ctx.path !== TOTP_PATH || !ctx.request || isAPIError(returned)) return
    const { user } = returned as { user: { id: string } }
    const now = Date.now()
    await db
      .deleteFrom('accepted_code')
      .where('user_id', '=', user.id)
      .where('accepted_at', '<', String(now - KEEP_MS))
      .execute()
    const added = await db
      .insertInto('accepted_code')
      .values({
        user_id: user.id,
        code_hash: createHmac('sha256', secret).update(`${user.id}:${ctx.body.code}`).digest('hex'),
        accepted_at: now,
      })
      .onConflict((conflict) => conflict.doNothing())
      .returning('user_id')
      .executeTakeFirst()
    if (added) first.add(ctx.request)
  }
```

- Что делает: запоминает каждый верный код, при входе тоже. Действие подтверждает только тот запрос, который записал код первым.
- Почему здесь: библиотека принимает верный код сколько угодно раз, пока он не истёк, и зовёт этот хук после каждой удачной проверки.
- Без него: один подсмотренный код за полторы минуты сбросил бы несколько чужих входов.
- Требование: [Результат](../issues/31-reset-sign-in.md#результат)
- Риски и пробелы test-ов: код потрачен и тогда, когда действие потом отклонено. Вход принятый раньше код по-прежнему пускает.

## 6. Подбор кода через страницу библиотеки

Code: `apps/api/src/auth/attempt-limit.ts:230-235` · key lines: 231, 234

```ts
  async function sessionEmail(ctx: HookContext): Promise<string | undefined> {
    if (ctx.path !== TOTP_PATH) return undefined
    const session = await getSessionFromCtx(ctx, { disableRefresh: true })
    const user = session?.user as (User & { twoFactorEnabled?: boolean | null }) | undefined
    return user?.twoFactorEnabled ? user.email : undefined
  }
```

- Что делает: говорит ограничителю, на чью учётную запись считать неверный код. Раньше код, введённый внутри сессии, считался только на адрес.
- Почему здесь: тикет требует ограничивать тем же механизмом, что и вход, а он живёт в этом файле.
- Без него: с украденной сессией код подбирали бы через страницу входа библиотеки, а потом вводили верный в окно сброса.
- Требование: [Done when](../issues/31-reset-sign-in.md#done-when)
- Риски и пробелы test-ов: первую настройку второго фактора предел на учётную запись не касается, там кода ещё нет.

## 7. Сам сброс

Code: `apps/api/src/members/service.ts:830-843` · key lines: 831, 832, 838, 840

```ts
  await deleteSessions(ctx.db, userId)
  const password = await setTemporaryPassword(ctx.db, auth, account)
  await ctx.db.deleteFrom('two_factor').where('user_id', '=', userId).execute()
  await ctx.db
    .updateTable('user')
    .set({ two_factor_enabled: false })
    .where('id', '=', userId)
    .execute()
  await endSignIns(ctx.db, userId)
  // Пароля в журнале нет: только факт сброса.
  await record(ctx, { action: 'member.sign_in_reset', entity: { type: 'user', id: userId } })
  await notifyReset(ctx, userId)
  return ok({ member: await memberSummary(ctx.db, userId), temporaryPassword: password })
}
```

- Что делает: удаляет сессии, ставит временный пароль с обязательной сменой, убирает второй фактор и начатые входы, ещё раз удаляет сессии, пишет журнал и уведомление. Всё в одной транзакции.
- Почему здесь: рядом выдача временного пароля, и её запись пароля теперь общая. Почему сессии удаляются дважды, сказано в комментарии к функции.
- Без него: старая сессия или начатый вход пережили бы сброс.
- Требование: [Done when](../issues/31-reset-sign-in.md#done-when)
- Риски и пробелы test-ов: предел неудачных входов сброс не обнуляет. Кто его исчерпал, ждёт до 15 минут.

## 8. Смена пароля, начатая до сброса

Code: `apps/api/src/auth/sign-in-guard.ts:88-101` · key lines: 95, 101

```ts
    const changed = await db.transaction().execute(async (trx) => {
      await sql`select set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`.execute(trx)
      return trx
        .updateTable('account')
        .set({ password, updated_at: sql`now()` })
        .where('user_id', '=', credential.userId)
        .where('provider_id', '=', 'credential')
        .where('password', '=', credential.password)
        .returning('id')
        .executeTakeFirst()
    })
    if (!changed) throw refused()
    credential.password = password
    return false
```

- Что делает: пишет новый пароль, только пока в базе лежит тот, который проверили в начале запроса. `false` отменяет запись самой библиотеки.
- Почему здесь: библиотека проверяет старый пароль и пишет новый разными шагами, условия ей не передать.
- Без него: запрос со старым паролем, проверенным за миг до сброса, записал бы свой пароль поверх временного.
- Требование: [Done when](../issues/31-reset-sign-in.md#done-when)
- Риски и пробелы test-ов: ожидание чужой блокировки ограничено 5 секундами, дальше — ошибка запроса.

## 9. Вход и настройка, начатые до сброса

Code: `apps/api/src/auth/sign-in-guard.ts:113-148` · key lines: 114, 116, 145

```ts
    const same = await db.transaction().execute(async (trx) => {
      await trx.selectFrom('user').select('id').where('id', '=', userId).forNoKeyUpdate().execute()
      const now = await credentials(trx).where('u.id', '=', userId).executeTakeFirst()
      const unchanged = now?.email === credential.email && now.password === credential.password
      if (unchanged && ctx.path === CHANGE_PASSWORD_PATH) {
        // Пароль сменён — временного пароля больше нет.
        await trx
          .updateTable('user')
          .set({ must_change_password: false, updated_at: sql`now()` })
          .where('id', '=', userId)
          .execute()
      }
      if (!unchanged && setup) {
        await trx
          .deleteFrom('two_factor')
          .where('user_id', '=', userId)
          .where('verified', 'is not', true)
          .execute()
        await trx
          .updateTable('user')
          .set({ two_factor_enabled: false })
          .where('id', '=', userId)
          .where(({ not, exists, selectFrom }) =>
            not(exists(selectFrom('two_factor').select('id').where('user_id', '=', userId))),
          )
          .execute()
      }
      return unchanged
    })
    if (same || failed) return
    const created = ctx.context.newSession
    if (created) {
      await ctx.context.internalAdapter.deleteSession(created.session.token)
      ctx.context.setNewSession(null)
    }
    ctx.context.returned = refused()
```

- Что делает: в конце запроса под блокировкой учётной записи сверяет email и пароль с теми, с которыми он начался. Не совпали — сессия удаляется, следы настройки второго фактора убираются, ответ — отказ.
- Почему здесь: блокировка та же, что берёт сброс. Поэтому сброс либо уже виден, либо дождётся и удалит всё сам.
- Без него: вход, начатый с прежним паролем, открыл бы сессию уже после сброса.
- Требование: [Done when](../issues/31-reset-sign-in.md#done-when)
- Риски и пробелы test-ов: вход, который ждёт код, закрывают прежние отметки начатых входов; у них теперь сверяется и email.

## 10. Смена email и запросы самого человека

Code: `packages/db/migrations/0084_sign_in_reset_notice.ts:85-88` · key lines: 87

```ts
  await sql`alter table "user" drop constraint user_email_key`.execute(db)
  await sql`
    create unique index user_email_key on "user" (email) where email is not null
  `.execute(db)
```

- Что делает: ту же уникальность email держит частичный индекс. Обычный уникальный столбец база считает возможной целью внешнего ключа и меняет его только под полной блокировкой строки.
- Почему здесь: миграция ветки одна, и она ещё не в main.
- Без него: смена email ждала заметку или вход того же человека, а они ждали строку его участия — `deadlock detected`. Полная блокировка сразу не спасает: создание сделки, где человек сам ответственный, берёт эти строки в обратном порядке.
- Требование: [Результат](../issues/31-reset-sign-in.md#результат)
- Риски и пробелы test-ов: запрос `on conflict (email)` обязан повторять условие индекса; такой в коде один, в `pipedrive-sync/users.ts`.

## 11. Чей это человек в Pipedrive

Code: `apps/api/src/pipedrive-sync/users.ts:173-182` · key lines: 178, 180

```ts
function linkedAccount(
  links: readonly UserLink[],
  email: string,
  byEmail: string | undefined,
): string | null | undefined {
  if (links.length === 0) return undefined
  const link =
    links.find((item) => item.userId === byEmail) ?? links.find((item) => item.email === email)
  return link?.userId ?? null
}
```

- Что делает: для уже связанного id выбирает учётную запись. Подходит та, у которой этот email, или та, чей email в Pipedrive не менялся с прошлого раза. Иначе — `null`, и проход поднимает `UNKNOWN_USER`.
- Почему здесь: этой функцией пользуются и проход пользователей, и история сделок.
- Без него: новый человек на старом месте в Pipedrive получил бы учётную запись прежнего. А записи Ивана ушли бы Петру, которому в CRM отдали его старый email.
- Требование: [Done when](../issues/31-reset-sign-in.md#done-when)
- Риски и пробелы test-ов: новый id Pipedrive без связи по-прежнему находит человека по email; конфликт с чужой связью ловит `ensureMember`, но только в своём проекте.

## 12. Уведомление человеку

Code: `packages/db/migrations/0084_sign_in_reset_notice.ts:50-60` · key lines: 51, 56

```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await setChecks(db, { kinds: [...KINDS, RESET], alone: [REPEAT, RESET] })
  await sql`
    alter table notification
      add constraint notification_sign_in_reset_shape check (
        kind <> ${sql.lit(RESET)} or (
          count = 1 and actor_user_id is not null
          and num_nonnulls(task_id, task_start_at, actor_api_key_id) = 0
        )
      )
  `.execute(db)
```

- Что делает: добавляет вид уведомления «ваш вход скинуто». Автор обязателен, задачи нет.
- Почему здесь: тикет требует сказать человеку, что вход сброшен и кем. Список видов держит проверка в базе, поэтому нужна миграция.
- Без него: о сбросе, которого он не просил, человек узнал бы только из журнала, а журнал видят не все.
- Требование: [Что сделать](../issues/31-reset-sign-in.md#что-сделать)
- Риски и пробелы test-ов: уведомление пишется в каждом проекте, где человек включён, и хранится 30 дней, как остальные.

## 13. Отключение не ждёт список ключей

Code: `apps/web/src/routes/settings/members-page.tsx:207-220` · key lines: 212, 216

```tsx
  const disable = (member: MemberListEntry) =>
    run(async () => {
      const led = rights.isAdmin
        ? teams.data.filter((team) => team.leadUserId === member.userId)
        : []
      await api.disable(projectId, member.userId)
      if (led.length > 0 || transferable(member)) {
        setTransfer({ userId: member.userId, teamIds: led.map((team) => team.id) })
      } else {
        void keysToShow(member.userId).then((show) => {
          if (show) setKeysOf(member.userId)
        })
      }
    })
```

- Что делает: отключает и сразу заканчивает; ключи запрашивает отдельно и открывает окно, когда ответ пришёл.
- Почему здесь: остаток проверки crm-build/29, записан в «Результате» этого тикета.
- Без него: сеть пропала сразу после отключения — строка и кнопки зависали.
- Требование: [Результат](../issues/31-reset-sign-in.md#результат)
- Риски и пробелы test-ов: окно с ключами может появиться чуть позже отключения.

## 14. Что сознательно не меняли

- Обязательный второй фактор, правила блокировки входа и способ хранения паролей и кодов.
- Владельца системы, row-level security и прежние миграции.
- Чужую заметку и владельца контакта: это отдельный тикет.

## 15. Как проверено

- Локально, каждый файл отдельно, `pnpm vitest run <файл> --maxWorkers 1 --testTimeout 60000`, код 0. После доработки: сброс, имя и email — 53 теста, участники — 36, порядок блокировок — 7, начатые входы — 21, вход — 15, пределы попыток — 39, сотрудники и история Pipedrive — 27 и 26, миграция 0084 — 5, изоляция проектов — 80, уведомления — 8, повторная заявка — 6, режим зеркала — 11, экран сотрудников — 53. До доработки: колокольчик — 11.
- Новые тесты на права, одноразовый код и блокировки сначала прогнаны на коде до правки: 12 упали, смена email — с `deadlock detected`. Тесты на Pipedrive проверены порчей: с прежним правилом сопоставления они падают.
- `gate fast` (`pnpm lint` и `pnpm typecheck`) — код 0.
- Порчи кода: 39 в первом круге (три сначала не заметил ни один тест, тесты дописаны) и 31 в доработке. Ловится каждая.
- На стенде с настоящими базой и API. Первый круг: сброс, вход временным паролем, смена пароля, настройка второго фактора и уведомление о сбросе — до конца. Доработка: код, введённый при входе, сброс не подтверждает; у кадровика есть только кнопка «Ім’я».
- Полный набор тестов, `pnpm verify` и e2e выполняет CI, здесь они не запускались.

## Проверить себя

1. Администратор проекта «А» сбрасывает вход человеку, который есть ещё и в проекте «Б», где тот отключён. Почему отказ, если войти в «Б» он всё равно не может?
   - Ответ: пароль один на все проекты, а включить человека в «Б» могут позже. Отключённое участие считается так же, как включённое.
   - Строки: `apps/api/src/members/service.ts:763-781`
2. Человек меняет пароль, старый уже проверен, и в этот миг его вход сбросили. Чей пароль останется в базе и что увидит человек?
   - Ответ: временный. Условие на прежний хеш не пройдёт, запись не случится, человек получит отказ и войдёт заново.
   - Строки: `apps/api/src/auth/sign-in-guard.ts:88-101`
3. Зачем считать неверные коды на учётную запись и там, где код вводят не в окне сброса?
   - Ответ: обе проверки отвечают на один вопрос — верен ли код. Со второй страницей без предела первый предел обходится.
   - Строки: `apps/api/src/auth/attempt-limit.ts:230-235`
4. Администратор вошёл и сразу, тем же кодом, сбрасывает вход сотруднику. Что он увидит?
   - Ответ: «Цей код уже використано». Код записан при входе, нужен следующий.
   - Строки: `apps/api/src/auth/accepted-codes.ts:26-47`
5. Человеку сменили email в CRM, а его старый email отдали новому сотруднику. Кому достанутся сделки из Pipedrive?
   - Ответ: прежнему. В Pipedrive email не менялся, поэтому связь действует, хотя по email нашёлся бы другой.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:173-182`

## 16. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка исправлений после 09b059e5: все четыре пункта сделаны, новых ошибок уровня high и med нет.
>
> Act on: none
> CI: прогон 51581717485 на fe6d2ae1 — зелёный.
>
> Could not verify: падение тестов блокировки на прежнем коде — со слов исполнителя
> Consider: `pipedrive-sync/load-check.ts:123` и `docs/setup/pipedrive-sync.md:447` — у `UNKNOWN_USER` назвать вторую причину: email сменили в Pipedrive (в crm-pipedrive-sync/39)
> Noted: `members/service.ts:803` — `known_device` удаляется раньше `session`, при смене пароля в тот же миг возможен отказ по времени ожидания; `view-settings.ts:199` ищет человека только по email; роль автора не перечитывается под блокировкой, было до ветки
> Dismissed: полная блокировка строки `user` при смене email — даёт новую взаимную блокировку, вместо неё частичный индекс
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 69040

Code: `docs/setup/pipedrive-sync.md:447-447` · key lines: 447

```md
| `UNKNOWN_USER` — у ответственного нет email | * | нет | добавить email в Pipedrive |
```
