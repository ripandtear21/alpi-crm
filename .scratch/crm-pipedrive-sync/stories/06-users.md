# Code story — crm-pipedrive-sync 06: Пользователи Pipedrive: активные и отключённые, участие в проектах

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 06 · PR: - · Language: ru

## 1. Что было не так

Синхронизации нечем было поставить пользователя Pipedrive в запись CRM: ответственный сделки и автор заметки — участники проекта, а учётных записей и участия для людей из Pipedrive не было. Отключённых в Pipedrive надо переносить отключёнными (решение владельца, ADR 0008). Ещё критик возразил: менеджер должен заранее посмотреть CRM, пока проект — зеркало Pipedrive, а у перенесённого пользователя пароля нет.
- Требование: [Что сделать](../issues/06-users.md#что-сделать)

## 2. Блокировка — только учётной записи, созданной синхронизацией

Code: `apps/api/src/pipedrive-sync/users.ts:180-206` · key lines: 180, 181, 186, 188, 193, 194, 202, 204
```ts
    const ban = banned && !existing.banned
    const unban = !banned && existing.banned && existing.ban_reason === SYNC_BAN_REASON
    // Блокировку синхронизация меняет только у учётной записи без пароля и только если та не
    // связана с другим пользователем Pipedrive: при таком конфликте (п. 4 тикета) ensureMember
    // вернёт UNKNOWN_USER, а чужую учётную запись блокировать или разблокировать нельзя.
    if (
      !existing.hasAccount &&
      (ban || unban) &&
      !(await linkedToOtherPipedriveUser(trx, existing.id, pdUser.id))
    ) {
      await trx
        .updateTable('user')
        .set({
          banned: ban,
          ban_reason: ban ? SYNC_BAN_REASON : null,
          updated_at: sql`now()`,
        })
        .where('id', '=', existing.id)
        .execute()
    }
    return { pipedriveId: pdUser.id, userId: existing.id, active: pdUser.active, created: false }
  })
  await resolveIssue(db, { ...key, code: 'UNKNOWN_USER' })
  if (synced.created && synced.active) {
    await raiseIssue(db, { ...key, code: 'NEW_USER', blocking: false })
  }
  return synced
```

- Что делает: учётную запись без строки `account` (её завела синхронизация: другие пути создают её сразу с паролем) блокирует, когда пользователь отключён в Pipedrive, и снимает только свою блокировку (`SYNC_BAN_REASON`); учётную запись, связанную с другим пользователем Pipedrive, не трогает (шаг 3). Закрывает проблему `UNKNOWN_USER` прежнего прохода и открывает `NEW_USER` для нового активного пользователя.
- Почему здесь: тикет, п. 2 — «`banned = true` только если пользователь создан синхронизацией»; признака «создан синхронизацией» в базе нет, а миграции брифом запрещены, поэтому признак — отсутствие пароля. Снятие своей блокировки при обратном включении тикет не описывает: без него перенесённый менеджер, которого включили обратно, не вошёл бы в день перехода.
- Без него: синхронизация заблокировала бы существующего участника CRM с тем же email, а пользователь, включённый обратно в Pipedrive, остался бы заблокированным навсегда.
- Требование: [Что сделать, п. 2 и 5](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: после временного пароля (п. 6) у пользователя есть `account`, и отключение в Pipedrive его уже не блокирует, только отключает участие через `ensureMember`. Поэтому заблокированной учётной записи пароль не выдаётся (`409 MEMBER_BANNED`, шаг 7): иначе строка `account` навсегда оставила бы блокировку синхронизации. Гонку с выдачей пароля закрывает блокировка строки `"user"` в обоих местах; тестом гонка не проверена.

## 3. Чужую учётную запись синхронизация не блокирует и не разблокирует

Code: `apps/api/src/pipedrive-sync/users.ts:93-123` · key lines: 99, 102, 111, 112, 116, 121
```ts
async function linkedToOtherPipedriveUser(
  trx: Transaction<Database>,
  userId: string,
  pipedriveId: number,
): Promise<boolean> {
  const externalId = String(pipedriveId)
  const projects = await trx.selectFrom('project').select('id').orderBy('id').execute()
  let conflict = false
  for (const { id } of projects) {
    await sql`select set_config('app.project_id', ${id}, true)`.execute(trx)
    const row = await trx
      .selectFrom('external_link')
      .select('id')
      .where('project_id', '=', id)
      .where('entity_type', '=', 'user')
      .where('source', '=', 'pipedrive')
      .where((eb) =>
        eb.or([
          eb.and([eb('entity_id', '=', userId), eb('external_id', '<>', externalId)]),
          eb.and([eb('external_id', '=', externalId), eb('entity_id', '<>', userId)]),
        ]),
      )
      .executeTakeFirst()
    if (row) {
      conflict = true
      break
    }
  }
  await sql`select set_config('app.project_id', '', true)`.execute(trx)
  return conflict
}
```

- Что делает: перед тем как поставить или снять свою блокировку, `upsertUser` ищет во всех проектах ссылку `user`, по которой учётная запись связана с другим id Pipedrive, или id Pipedrive — с другой учётной записью. Нашлась — блокировка не меняется; участие и проблему `UNKNOWN_USER` решает `ensureMember`.
- Почему здесь: тикет, п. 4 — email, который уже у другого пользователя CRM с другой ссылкой, даёт только `UNKNOWN_USER`. `upsertUser` работает вне проекта, а ссылки `external_link` живут в проектах под RLS, поэтому проверка переключает проект транзакции — тот же приём, что `deniedInOtherProjects` (шаг 6). Таблица `"user"` без RLS, поэтому после проверки проект снимается.
- Без него: отключённый в Pipedrive пользователь с email чужой учётной записи без пароля заблокировал бы её (найдено ревью раунда 1), а включённый — снял бы блокировку настоящего владельца.
- Требование: [Что сделать, п. 2 и 4](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: проверка обходит все проекты и идёт только тогда, когда блокировку надо менять; проектов два-три, при сотнях нужна функция базы. Тест кладёт ссылку только в проект B — проверка находит её в другом проекте.

## 4. Конфликт ссылок — блокирующая `UNKNOWN_USER`, а не ошибка

Code: `apps/api/src/pipedrive-sync/users.ts:237-249` · key lines: 237, 238, 245, 247, 248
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

## 5. Отключение участия без обратного включения

Code: `apps/api/src/pipedrive-sync/users.ts:277-294` · key lines: 277, 278, 280, 288, 289, 290, 293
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
- Риски и пробелы test-ов: код `MEMBER_NOT_DISABLED` придуман здесь, экрана проблем (тикет 21) он ещё не знает. Оба отказа базы проверены тестами: тимлид и последний администратор отдельного проекта.

## 6. Права выдающего пароль во всех проектах пользователя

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

## 7. Выдача: порядок проверок и запись пароля в той же транзакции

Code: `apps/api/src/members/service.ts:566-610` · key lines: 568, 571, 577, 580, 582, 583, 588, 589, 591, 600, 605, 609, 610
```ts
  // Сначала учётная запись: так две выдачи из разных проектов (и блокировка синхронизацией,
  // pipedrive-sync/users.ts) идут по очереди, а не крест-накрест через строки участия.
  const account = await ctx.db
    .selectFrom('user as u')
    .select((eb) => [
      'u.banned',
      eb
        .exists(eb.selectFrom('account as a').select('a.id').whereRef('a.user_id', '=', 'u.id'))
        .as('hasPassword'),
    ])
    .where('u.id', '=', userId)
    .forUpdate('u')
    .executeTakeFirst()
  const target = account ? await lockMember(ctx.db, ctx.projectId, userId) : null
  if (!account || !target || target.disabled) return refuse(404, 'MEMBER_NOT_FOUND')
  const failure = checkMemberChange(ctx.actor, target, await guardGroups(ctx))
  if (failure) return refuse(403, failure)
  if (account.hasPassword) return refuse(409, 'MEMBER_HAS_PASSWORD')
  // Заблокированной учётной записи (отключён в Pipedrive — блокировка синхронизации, или
  // заблокирован администратором) пароль не выдаётся: войти она не может, а строка `account`
  // лишила бы синхронизацию права снять свою блокировку (pipedrive-sync/users.ts трогает
  // блокировку только у учётной записи без пароля).
  if (account.banned) return refuse(409, 'MEMBER_BANNED')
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

- Что делает: блокирует строку `"user"`, затем участие; отказывает 404 (не участник, отключён), 403 (правила `guard.ts`), 409 `MEMBER_HAS_PASSWORD` (уже есть `account`), 409 `MEMBER_BANNED` (учётная запись заблокирована), 403 `MEMBER_IN_OTHER_PROJECTS`. Хэш пароля считает функция Better Auth, строка `account`, флаг `must_change_password` и запись журнала `member.password_issued` (без пароля) пишутся в транзакции проекта.
- Почему здесь: тикет называет `apps/api/src/members/service.ts` и `createMember` как образец пароля. `auth.api.setUserPassword` не подходит: эндпоинт выключен (`DISABLED_AUTH_PATHS`) и требует владельца системы; `createAccount` Better Auth пишет своим подключением, вне транзакции и журнала.
- Без него: пароль можно было бы выдать дважды или участнику, у которого он уже есть, — то есть сбросить чужой пароль. Без `MEMBER_BANNED` (найдено ревью раунда 1): пользователь отключён в Pipedrive, участие ещё включено — пароль выдан (200), вход — 403, а после обратного включения в Pipedrive учётная запись осталась бы заблокированной: у неё уже есть `account`, и синхронизация свою блокировку не снимает.
- Требование: [Что сделать, п. 6](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: выбран отказ, а не снятие блокировки синхронизации при любой строке `account`: так правило шага 2 («блокировку трогает только у учётной записи без пароля») остаётся верным. Сценарий проверен тестом целиком: отказ 409, пароля нет, обратное включение снимает блокировку, пароль выдаётся, вход 200. Экран показывает текст отказа (`members.errors.MEMBER_BANNED`, uk/ru); кнопка у заблокированного участника видна — признака блокировки в `MemberListEntry` нет. Только сессия держится на общем правиле `apiKeyAuth` (маршрут без `apiKeyRoute`); тест ключом API это проверяет. Запрет записи в режиме зеркала (тикет 04) здесь не проверен — тест лишь ставит проектам флаг `pipedrive_mirror`.

## 8. Кнопка только у включённого участника без пароля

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

## 9. Что сознательно не меняли

- Миграции нет: «создан синхронизацией» — отсутствие `account`, права в других проектах — переключением проекта транзакции.
- Вне списка файлов тикета пришлось тронуть `packages/shared/src/audit.ts` (код `member.password_issued`), `packages/shared/src/members.ts` (коды отказов, в том числе `MEMBER_BANNED`, и `MemberListEntry`), `apps/web/src/routes/settings/audit-page.tsx` и переводы `audit.json`: без них запись журнала не типизируется и не подписана на экране журнала.
- Подкоманды CLI нет: тикет 05 создаёт CLI, `fetchUsers`, `upsertUser` и `ensureMember` он вызовет позже.

## 10. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/api/src/teams/teams.test.ts apps/api/src/deals/transfer.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/web/src/routes/settings/audit-page.test.tsx` — exit 0, 97 тестов.
- `gate fast` — exit 0 (lint и typecheck).
- Восемь мутантов (роль «менеджер», `disabled_at` нового участия, отключение только отключённых, блокировка только без `account`, конфликт ссылок, 409 при пароле, 403 за другие проекты, 404 отключённому) — каждый роняет тест; мутант конфликта ссылок сначала выжил, тест дописан.
- Раунд 1 после ревью: `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` — exit 0. Два мутанта — без отказа `MEMBER_BANNED` и без проверки чужой ссылки перед блокировкой — роняют по тесту.

## Проверить себя

1. Почему синхронизация не блокирует учётную запись, у которой есть строка `account`, даже если пользователь отключён в Pipedrive?
   - Ответ: строка `account` значит, что учётную запись завели не синхронизацией (или уже выдали пароль); такого участника CRM синхронизация не блокирует, только отключает его участие.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:180-206`
2. Что увидит администратор ALPI, выдавая пароль пользователю, у которого есть отключённое участие во «Франче», а сам он во «Франче» не состоит?
   - Ответ: `403 MEMBER_IN_OTHER_PROJECTS`: отключённое участие тоже считается, а участия выдающего во «Франче» нет.
   - Строки: `apps/api/src/members/service.ts:523-548`
3. Почему `ensureMember` возвращает проблему, а не открывает её сам?
   - Ответ: у него только транзакция записи; проблема должна пережить откат записи, поэтому вызывающий открывает её `raiseIssue` своей транзакцией.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:237-249`
