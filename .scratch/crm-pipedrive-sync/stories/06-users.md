# Code story — crm-pipedrive-sync 06: Пользователи Pipedrive: активные и отключённые, участие в проектах

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 06 · PR: - · Language: ru

## 1. Что было не так

Синхронизации нечем было поставить пользователя Pipedrive в запись CRM: ответственный сделки и автор заметки — участники проекта, а учётных записей и участия для людей из Pipedrive не было. Отключённых в Pipedrive надо переносить отключёнными (решение владельца, ADR 0008). Ещё критик возразил: менеджер должен заранее посмотреть CRM, пока проект — зеркало Pipedrive, а у перенесённого пользователя пароля нет.
- Требование: [Что сделать](../issues/06-users.md#что-сделать)

## 2. Блокировка — только учётной записи, созданной синхронизацией

Code: `apps/api/src/pipedrive-sync/users.ts:138-159` · key lines: 138, 139, 145, 155, 156
```ts
    if (!existing.hasAccount) {
      if (banned && !existing.banned) {
        await trx
          .updateTable('user')
          .set({ banned: true, ban_reason: SYNC_BAN_REASON, updated_at: sql`now()` })
          .where('id', '=', existing.id)
          .execute()
      } else if (!banned && existing.banned && existing.ban_reason === SYNC_BAN_REASON) {
        await trx
          .updateTable('user')
          .set({ banned: false, ban_reason: null, updated_at: sql`now()` })
          .where('id', '=', existing.id)
          .execute()
      }
    }
    return { pipedriveId: pdUser.id, userId: existing.id, active: pdUser.active, created: false }
  })
  await resolveIssue(db, { ...key, code: 'UNKNOWN_USER' })
  if (synced.created && synced.active) {
    await raiseIssue(db, { ...key, code: 'NEW_USER', blocking: false })
  }
  return synced
```

- Что делает: учётную запись без строки `account` (её завела синхронизация: другие пути создают её сразу с паролем) блокирует, когда пользователь отключён в Pipedrive, и снимает только свою блокировку (`SYNC_BAN_REASON`). Закрывает проблему `UNKNOWN_USER` прежнего прохода и открывает `NEW_USER` для нового активного пользователя.
- Почему здесь: тикет, п. 2 — «`banned = true` только если пользователь создан синхронизацией»; признака «создан синхронизацией» в базе нет, а миграции брифом запрещены, поэтому признак — отсутствие пароля. Снятие своей блокировки при обратном включении тикет не описывает: без него перенесённый менеджер, которого включили обратно, не вошёл бы в день перехода.
- Без него: синхронизация заблокировала бы существующего участника CRM с тем же email, а пользователь, включённый обратно в Pipedrive, остался бы заблокированным навсегда.
- Требование: [Что сделать, п. 2 и 5](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: после временного пароля (п. 6) у пользователя есть `account`, и отключение в Pipedrive его уже не блокирует, только отключает участие через `ensureMember`. Гонку с выдачей пароля закрывает блокировка строки `"user"` в обоих местах; тестом гонка не проверена.

## 3. Конфликт ссылок — блокирующая `UNKNOWN_USER`, а не ошибка

Code: `apps/api/src/pipedrive-sync/users.ts:190-202` · key lines: 190, 191, 198, 200, 201
```ts
  const linked = await findLinked(trx, 'user', user.pipedriveId)
  const otherLink = await trx
    .selectFrom('external_link')
    .select('id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', 'user')
    .where('source', '=', 'pipedrive')
    .where('entity_id', '=', user.userId)
    .where('external_id', '<>', String(user.pipedriveId))
    .executeTakeFirst()
  if ((linked !== null && linked !== user.userId) || otherLink) {
    return { userId: null, issue: issue('UNKNOWN_USER', true) }
  }
```

- Что делает: если id Pipedrive в проекте уже связан с другим пользователем CRM или этот пользователь CRM связан с другим id Pipedrive, участие не создаётся, ссылка не меняется, вызывающему возвращается проблема `UNKNOWN_USER` (блокирующая).
- Почему здесь: тикет, п. 4 — email, который уже у другого пользователя CRM с другой ссылкой. Ссылки `external_link` живут в проекте (RLS), а `upsertUser` работает вне проекта, поэтому конфликт виден только здесь. `link` из `links.ts` в таком случае бросает ошибку — тикет 02 оставляет перевод ссылки `relink`.
- Без него: запись сделки падала бы с ошибкой `link` или ставила ответственным чужого человека.
- Требование: [Что сделать, п. 4](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: проблему открывает вызывающий (`raiseIssue` своей транзакцией): у `ensureMember` есть только транзакция записи. Тикеты записи сделок и задач должны это сделать; здесь проверен только возвращаемый объект. Если в Pipedrive сменили email на новый, `upsertUser` заводит вторую учётную запись (видна по `NEW_USER`), а `ensureMember` её не связывает.

## 4. Отключение участия без обратного включения

Code: `apps/api/src/pipedrive-sync/users.ts:230-247` · key lines: 230, 231, 233, 241, 242, 243, 246
```ts
  } else if (!user.active && member.disabled_at === null) {
    try {
      await inSavepoint(trx, () =>
        trx
          .updateTable('project_member')
          .set({ disabled_at: sql`now()`, disabled_by: null, updated_at: sql`now()` })
          .where('project_id', '=', projectId)
          .where('user_id', '=', user.userId)
          .execute(),
      )
    } catch (error) {
      const state = sqlState(error)
      if (state !== MEMBER_IS_TEAM_LEAD && state !== LAST_ADMIN) throw error
      problem = issue('MEMBER_NOT_DISABLED', false)
    }
  }
  await link(trx, 'user', user.userId, user.pipedriveId)
  return { userId: user.userId, issue: problem }
```

- Что делает: отключённый в Pipedrive — участие отключается (`disabled_at`), включённый обратно — участие не трогается. Если база не даёт отключить (тимлид — `TM002`, последний администратор — `AR002`), участие остаётся, вызывающему уходит не блокирующая проблема `MEMBER_NOT_DISABLED`.
- Почему здесь: тикет, п. 3 — «участие отключается, обратно не включается»; роль и команда не меняются. Отказ базы в тикете не описан; точка сохранения `inSavepoint` — тот же приём, что в `members/service.ts`.
- Без него: отключение тимлида в Pipedrive обрывало бы транзакцию записи сделки целиком.
- Требование: [Что сделать, п. 3](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: код `MEMBER_NOT_DISABLED` придуман здесь, экрана проблем (тикет 21) он ещё не знает. Случай последнего администратора тестом не проверен, только тимлид.

## 5. Права выдающего пароль во всех проектах пользователя

Code: `apps/api/src/members/service.ts:523-548` · key lines: 524, 532, 533, 535, 536, 541, 546
```ts
async function deniedInOtherProjects(ctx: MemberContext, userId: string): Promise<boolean> {
  const projects = await ctx.db
    .selectFrom('project')
    .select('id')
    .where('id', '<>', ctx.projectId)
    .orderBy('id')
    .execute()
  let denied = false
  for (const { id } of projects) {
    await setTransactionProject(ctx.db, id)
    const target = await lockMember(ctx.db, id, userId)
    if (!target) continue
    const actor = await loadMemberAccess(ctx.db, ctx.actor.userId)
    if (!actor || !can(actor.permissions, 'users_roles', 'edit')) {
      denied = true
      break
    }
    const groups = actor.isAdmin ? [] : await loadFieldGroupRefs(ctx.db)
    if (checkMemberChange({ ...actor, userId: ctx.actor.userId }, target, groups) !== null) {
      denied = true
      break
    }
  }
  if (projects.length > 0) await setTransactionProject(ctx.db, ctx.projectId)
  return denied
}
```

- Что делает: обходит все другие проекты, переключая проект транзакции; где у пользователя есть участие (включённое или отключённое), у выдающего должно быть включённое участие с «пользователи и роли: изменять» и правила `guard.ts` над этим участником. В конце возвращает текущий проект транзакции.
- Почему здесь: тикет, п. 6 — учётная запись общая (ADR 0001), иначе `403 MEMBER_IN_OTHER_PROJECTS`. Чужие строки `project_member` под RLS не видны, функции базы для этого нет, а миграция запрещена брифом; таблица `project` без RLS, поэтому список проектов читается. Отключённое участие считается: его могут включить позже, и пароль, известный выдавшему, откроет и тот проект.
- Без него: администратор ALPI узнал бы пароль пользователя «Франча» и вошёл бы туда под ним.
- Требование: [Что сделать, п. 6](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: переключение `app.project_id` внутри транзакции запроса — новый для кода приём; ошибка по дороге откатывает весь запрос, так что переключённый проект дальше не используется. Тест проверяет, что журнал после проверки «Франча» записан в ALPI. Обход идёт по всем проектам: проектов два-три, при сотнях нужна функция базы.

## 6. Выдача: порядок проверок и запись пароля в той же транзакции

Code: `apps/api/src/members/service.ts:565-603` · key lines: 567, 576, 578, 581, 582, 584, 593, 598, 602, 603
```ts
  // Сначала учётная запись: так две выдачи из разных проектов (и блокировка синхронизацией,
  // pipedrive-sync/users.ts) идут по очереди, а не крест-накрест через строки участия.
  const account = await ctx.db
    .selectFrom('user as u')
    .select((eb) =>
      eb
        .exists(eb.selectFrom('account as a').select('a.id').whereRef('a.user_id', '=', 'u.id'))
        .as('hasPassword'),
    )
    .where('u.id', '=', userId)
    .forUpdate('u')
    .executeTakeFirst()
  const target = account ? await lockMember(ctx.db, ctx.projectId, userId) : null
  if (!account || !target || target.disabled) return refuse(404, 'MEMBER_NOT_FOUND')
  const failure = checkMemberChange(ctx.actor, target, await guardGroups(ctx))
  if (failure) return refuse(403, failure)
  if (account.hasPassword) return refuse(409, 'MEMBER_HAS_PASSWORD')
  if (await deniedInOtherProjects(ctx, userId)) return refuse(403, 'MEMBER_IN_OTHER_PROJECTS')

  const password = temporaryPassword()
  const context = await auth.$context
  await ctx.db
    .insertInto('account')
    .values({
      id: randomUUID(),
      account_id: userId,
      provider_id: 'credential',
      user_id: userId,
      password: await context.password.hash(password),
    })
    .execute()
  await ctx.db
    .updateTable('user')
    .set({ must_change_password: true, updated_at: sql`now()` })
    .where('id', '=', userId)
    .execute()
  // Пароля в журнале нет: только факт выдачи.
  await record(ctx, { action: 'member.password_issued', entity: { type: 'user', id: userId } })
  return ok({ member: await memberSummary(ctx.db, userId), temporaryPassword: password })
```

- Что делает: блокирует строку `"user"`, затем участие; отказывает 404 (не участник, отключён), 403 (правила `guard.ts`), 409 `MEMBER_HAS_PASSWORD` (уже есть `account`), 403 `MEMBER_IN_OTHER_PROJECTS`. Хэш пароля считает функция Better Auth, строка `account`, флаг `must_change_password` и запись журнала `member.password_issued` (без пароля) пишутся в транзакции проекта.
- Почему здесь: тикет называет `apps/api/src/members/service.ts` и `createMember` как образец пароля. `auth.api.setUserPassword` не подходит: эндпоинт выключен (`DISABLED_AUTH_PATHS`) и требует владельца системы; `createAccount` Better Auth пишет своим подключением, вне транзакции и журнала.
- Без него: пароль можно было бы выдать дважды или участнику, у которого он уже есть, — то есть сбросить чужой пароль.
- Требование: [Что сделать, п. 6](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: только сессия держится на общем правиле `apiKeyAuth` (маршрут без `apiKeyRoute`); тест ключом API это проверяет. Запрет записи в режиме зеркала (тикет 04) здесь не проверен — тест лишь ставит проектам флаг `pipedrive_mirror`.

## 7. Кнопка только у включённого участника без пароля

Code: `apps/web/src/routes/settings/members-page.tsx:331-344` · key lines: 331, 338, 339, 341
```tsx
        {!member.disabled && !member.hasPassword && (
          <>
            {' '}
            <Button
              size="sm"
              type="button"
              disabled={pending}
              aria-label={t('members.issuePasswordOf', { name: who })}
              onClick={onIssuePassword}
            >
              {t('members.issuePassword')}
            </Button>
          </>
        )}
```

- Что делает: показывает «Видати тимчасовий пароль» участнику без пароля; пароль показывает то же окно, что у новой учётной записи, — один раз.
- Почему здесь: тикет называет `members-page.tsx` и требует кнопку «у такого участника». Признак `hasPassword` приходит в `GET /members` (тип `MemberListEntry` в `packages/shared/src/members.ts`).
- Без него: кнопка была бы у всех, и администратор получал бы `409`.
- Требование: [Что сделать, п. 6](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: вид кнопки снимком экрана не проверен, только ролью и текстом.

## 8. Что сознательно не меняли

- Миграции нет: «создан синхронизацией» — отсутствие `account`, права в других проектах — переключением проекта транзакции.
- Вне списка файлов тикета пришлось тронуть `packages/shared/src/audit.ts` (код `member.password_issued`), `packages/shared/src/members.ts` (коды отказов и `MemberListEntry`), `apps/web/src/routes/settings/audit-page.tsx` и переводы `audit.json`: без них запись журнала не типизируется и не подписана на экране журнала.
- Подкоманды CLI нет: тикет 05 создаёт CLI, `fetchUsers`, `upsertUser` и `ensureMember` он вызовет позже.

## 9. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/api/src/teams/teams.test.ts apps/api/src/deals/transfer.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/web/src/routes/settings/audit-page.test.tsx` — exit 0, 97 тестов.
- `gate fast` — exit 0 (lint и typecheck).
- Восемь мутантов (роль «менеджер», `disabled_at` нового участия, отключение только отключённых, блокировка только без `account`, конфликт ссылок, 409 при пароле, 403 за другие проекты, 404 отключённому) — каждый роняет тест; мутант конфликта ссылок сначала выжил, тест дописан.

## Проверить себя

1. Почему синхронизация не блокирует учётную запись, у которой есть строка `account`, даже если пользователь отключён в Pipedrive?
   - Ответ: строка `account` значит, что учётную запись завели не синхронизацией (или уже выдали пароль); такого участника CRM синхронизация не блокирует, только отключает его участие.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:138-159`
2. Что увидит администратор ALPI, выдавая пароль пользователю, у которого есть отключённое участие во «Франче», а сам он во «Франче» не состоит?
   - Ответ: `403 MEMBER_IN_OTHER_PROJECTS`: отключённое участие тоже считается, а участия выдающего во «Франче» нет.
   - Строки: `apps/api/src/members/service.ts:523-548`
3. Почему `ensureMember` возвращает проблему, а не открывает её сам?
   - Ответ: у него только транзакция записи; проблема должна пережить откат записи, поэтому вызывающий открывает её `raiseIssue` своей транзакцией.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:190-202`
