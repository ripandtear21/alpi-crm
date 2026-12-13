# Code story — crm-pipedrive-sync 06: Пользователи Pipedrive: активные и отключённые, участие в проектах

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 06 · PR: - · Language: ru

## 1. Что было не так

Синхронизации нечем было поставить пользователя Pipedrive в запись CRM: ответственный сделки и автор заметки — участники проекта, а учётных записей и участия для людей из Pipedrive не было. Отключённых в Pipedrive надо переносить отключёнными (решение владельца, ADR 0008). Ещё критик возразил: менеджер должен заранее посмотреть CRM, пока проект — зеркало Pipedrive, а у перенесённого пользователя пароля нет. После max-review владелец решил доработать два места: наличие пароля читалось в одном запросе с блокировкой строки и видело старый снимок, а новое участие синхронизации открывало доступ во второй проект учётной записи, которой администратор другого проекта выдал временный пароль. Повторный max-review нашёл взаимоблокировку блокировки `FOR UPDATE` со ссылками на `"user"` — исправлено в раунде 3.
- Требование: [Что сделать](../issues/06-users.md#что-сделать)

## 2. Пароль и блокировку учётной записи — только после блокировки строки `"user"`

Code: `apps/api/src/members/service.ts:209-239` · key lines: 213, 219, 221, 222, 237
```ts
export async function lockAccount(
  db: Kysely<Database>,
  by: { id: string } | { email: string },
): Promise<LockedAccount | null> {
  const locked = await db
    .selectFrom('user')
    .select('id')
    .where((eb) =>
      'id' in by ? eb('id', '=', by.id) : eb(sql<string>`lower(email)`, '=', by.email),
    )
    .forNoKeyUpdate()
    .executeTakeFirst()
  if (!locked) return null
  const row = await db
    .selectFrom('user as u')
    .select([
      'u.banned',
      'u.ban_reason',
      'u.must_change_password',
      hasPassword('u.id').as('has_password'),
    ])
    .where('u.id', '=', locked.id)
    .executeTakeFirstOrThrow()
  return {
    id: locked.id,
    banned: row.banned,
    banReason: row.ban_reason,
    hasPassword: Boolean(row.has_password),
    mustChangePassword: row.must_change_password,
  }
}
```

- Что делает: сначала `SELECT … FOR NO KEY UPDATE` строки `"user"` (по id или по email), потом отдельным запросом читает `banned`, `ban_reason`, `must_change_password` и есть ли строка `account`. Этим пользуются все три места, которые меняют пароль, блокировку или участие учётной записи: выдача временного пароля, `upsertUser`, `ensureMember`.
- Почему здесь: решение владельца 2026-12-13 в тикете — «наличие пароля (`account`) и блокировку читать отдельным запросом после блокировки строки `"user"`». В READ COMMITTED подзапрос в том же `SELECT … FOR UPDATE` видит снимок до ожидания блокировки; отдельный запрос берёт новый снимок и видит строку `account`, которую зафиксировала транзакция, державшая блокировку. Режим `FOR NO KEY UPDATE` — по max-review раунда 2 (PR #326, комментарий 7678526054): `FOR UPDATE` конфликтует с `FOR KEY SHARE`, который берёт каждая вставка со ссылкой на `"user"` (журнал, сессия, `disabled_by`). Тикет называет `apps/api/src/members/service.ts`.
- Без него: две одновременные выдачи пароля обе видели «пароля нет» и писали две строки `account` и две записи журнала (уникального индекса на `account(user_id, provider_id)` нет); синхронизация, отключавшая пользователя во время выдачи, блокировала учётную запись, у которой уже есть пароль, — и эту блокировку потом никто не снимает. С `FOR UPDATE`: запись синхронизации держит строку администратора X, X выдаёт пароль B — журнал ждёт строку X, синхронизация ждёт строку B, 40P01 и ответ 500.
- Требование: [Решение владельца 2026-12-13](../issues/06-users.md#done-when)
- Риски и пробелы test-ов: гонки проверены тестами с транзакцией, которая держит строку `"user"` как выдача пароля, и ожиданием по `pg_stat_activity` (подключение встало в очередь на блокировку). Сама первая выдача в тесте — не настоящий запрос, а те же шаги в транзакции теста. Взаимоблокировку проверяет тест «запись синхронизации держит учётную запись администратора, а он выдаёт пароль»: с `FOR UPDATE` он красный (40P01). Уникальный индекс не добавлен: нужна миграция вне списка файлов тикета.

## 3. Блокировка — только учётной записи, созданной синхронизацией

Code: `apps/api/src/pipedrive-sync/users.ts:187-213` · key lines: 187, 188, 193, 195, 200, 201, 209, 211
```ts
    const ban = banned && !existing.banned
    const unban = !banned && existing.banned && existing.banReason === SYNC_BAN_REASON
    // Блокировку синхронизация меняет только у учётной записи без пароля и только если та не
    // связана с другим пользователем Pipedrive: при таком конфликте (п. 4 тикета) ensureMember
    // вернёт UNKNOWN_USER, а чужую учётную запись блокировать или разблокировать нельзя.
    if (
      !existing.hasPassword &&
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

- Что делает: учётную запись без строки `account` (её завела синхронизация: другие пути создают её сразу с паролем) блокирует, когда пользователь отключён в Pipedrive, и снимает только свою блокировку (`SYNC_BAN_REASON`); учётную запись, связанную с другим пользователем Pipedrive, не трогает (шаг 4). `existing` приходит из `lockAccount` (шаг 2). Закрывает проблему `UNKNOWN_USER` прежнего прохода и открывает `NEW_USER` для нового активного пользователя.
- Почему здесь: тикет, п. 2 — «`banned = true` только если пользователь создан синхронизацией»; признака «создан синхронизацией» в базе нет, а миграции брифом запрещены, поэтому признак — отсутствие пароля. Снятие своей блокировки при обратном включении тикет не описывает: без него перенесённый менеджер, которого включили обратно, не вошёл бы в день перехода.
- Без него: синхронизация заблокировала бы существующего участника CRM с тем же email, а пользователь, включённый обратно в Pipedrive, остался бы заблокированным навсегда.
- Требование: [Что сделать, п. 2 и 5](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: после временного пароля (п. 6) у пользователя есть `account`, и отключение в Pipedrive его уже не блокирует, только отключает участие через `ensureMember` — это долг тикету 16. Поэтому заблокированной учётной записи пароль не выдаётся (`409 MEMBER_BANNED`, шаг 9). Гонку с выдачей пароля проверяет тест «отключён в Pipedrive, пока администратор выдаёт пароль».

## 4. Чужую учётную запись синхронизация не блокирует и не разблокирует

Code: `apps/api/src/pipedrive-sync/users.ts:112-142` · key lines: 118, 121, 130, 131, 135, 140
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
    await setTransactionProject(trx, id)
    const row = await trx
      .selectFrom('external_link')
      .select('id')
      .where('project_id', '=', id)
      .where('entity_type', '=', 'user')
      .where('source', '=', PIPEDRIVE_SOURCE)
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
  await setTransactionProject(trx, '')
  return conflict
}
```

- Что делает: перед тем как поставить или снять свою блокировку, `upsertUser` ищет во всех проектах ссылку `user`, по которой учётная запись связана с другим id Pipedrive, или id Pipedrive — с другой учётной записью. Нашлась — блокировка не меняется; участие и проблему `UNKNOWN_USER` решает `ensureMember`.
- Почему здесь: тикет, п. 4 — email, который уже у другого пользователя CRM с другой ссылкой, даёт только `UNKNOWN_USER`. `upsertUser` работает вне проекта, а ссылки `external_link` живут в проектах под RLS, поэтому проверка переключает проект транзакции — той же `setTransactionProject`, что `deniedInOtherProjects` (шаг 8). Таблица `"user"` без RLS, поэтому после проверки проект снимается.
- Без него: отключённый в Pipedrive пользователь с email чужой учётной записи без пароля заблокировал бы её (найдено ревью раунда 1), а включённый — снял бы блокировку настоящего владельца.
- Требование: [Что сделать, п. 2 и 4](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: проверка обходит все проекты и идёт только тогда, когда блокировку надо менять; проектов два-три, при сотнях нужна функция базы. Тест кладёт ссылку только в проект B — проверка находит её в другом проекте.

## 5. Конфликт ссылок — блокирующая `UNKNOWN_USER`, а не ошибка

Code: `apps/api/src/pipedrive-sync/users.ts:245-257` · key lines: 245, 246, 253, 255, 256
```ts
  const linked = await findLinked(trx, 'user', user.pipedriveId)
  const otherLink = await trx
    .selectFrom('external_link')
    .select('id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', 'user')
    .where('source', '=', PIPEDRIVE_SOURCE)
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

## 6. Новое участие учётной записи с несменённым временным паролем — отключённым, проблема `MEMBER_NEEDS_REVIEW`

Code: `apps/api/src/pipedrive-sync/users.ts:259-300` · key lines: 259, 267, 274, 278, 287, 288, 296
```ts
  const findMember = () =>
    trx
      .selectFrom('project_member')
      .select('disabled_at')
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.userId)
      .forUpdate()
      .executeTakeFirst()
  let member = await findMember()
  let problem: PipedriveIssue | null = null
  if (!member) {
    // Учётная запись блокируется только здесь, перед новым участием: выдача пароля
    // (members/service.ts) ждёт этой транзакции и увидит новое участие в проверке других
    // проектов, а пароль, выданный раньше, lockAccount видит после ожидания блокировки. Строки
    // участия ещё нет, так что порядок «сначала "user", потом участие» не нарушается.
    const account = await lockAccount(trx, { id: user.userId })
    if (!account) throw new Error(`учётной записи ${user.userId} нет`)
    // Пока ждали блокировку, другая запись синхронизации могла создать это участие (она тоже
    // держала учётную запись) — тогда участие уже есть, вставка дала бы 23505.
    member = await findMember()
    if (!member) {
      const role = await trx
        .selectFrom('role')
        .select('id')
        .where('project_id', '=', projectId)
        .where('template_key', '=', 'manager')
        .executeTakeFirst()
      if (!role) throw new Error(`в проекте ${projectId} нет роли «менеджер» (шаблон manager)`)
      const needsReview = user.active && account.mustChangePassword
      if (needsReview) problem = issue('MEMBER_NEEDS_REVIEW', false)
      await trx
        .insertInto('project_member')
        .values({
          project_id: projectId,
          user_id: user.userId,
          role_id: role.id,
          team_id: null,
          disabled_at: user.active && !needsReview ? null : sql<Date>`now()`,
        })
        .execute()
    }
  }
```

- Что делает: участия нет — `ensureMember` блокирует учётную запись перед вставкой участия (строки участия ещё нет, так что порядок «сначала `"user"`, потом участие», как у выдачи пароля, не нарушается). Пользователь активен в Pipedrive, а временный пароль ещё не сменён (`must_change_password`) — участие «менеджер» создаётся отключённым, и вызывающему возвращается проблема `MEMBER_NEEDS_REVIEW` (не блокирующая). Со своим паролем участие включённое. После ожидания блокировки участие читается заново: его могла создать другая запись синхронизации, которая держала ту же учётную запись, — тогда вставки нет, и дальше идёт ветка «участие есть». Участие уже есть — учётная запись не блокируется, участие не трогается, проблема заново не поднимается.
- Почему здесь: решение владельца 2026-12-13 в тикете — «новое участие учётной записи с временным паролем синхронизация создаёт отключённым и поднимает проблему — против доступа во второй проект». Проверка `MEMBER_IN_OTHER_PROJECTS` (п. 6) идёт только в момент выдачи пароля, а пароль открывает все проекты учётной записи (ADR 0001). Признак сужен до `must_change_password` по max-review раунда 2: владелец сказал «с временным паролем», spec.md — «активный — включённое»; после смены пароль администратору другого проекта неизвестен. Блокировка только в ветке создания — тоже по max-review: иначе запись синхронизации держала бы учётные записи всех своих участников до конца. Код проблемы придуман здесь; экрана проблем ещё нет (тикет 21), поэтому подписи uk/ru нет.
- Без него: администратор ALPI выдаёт пароль менеджеру, который пока только в ALPI; позже синхронизация «Франча» заводит ему включённое участие — и пароль, известный администратору ALPI, открывает «Франч». Без блокировки `"user"` в `ensureMember` выдача пароля, шедшая параллельно, не видна: участие создавалось включённым.
- Требование: [Решение владельца 2026-12-13](../issues/06-users.md#done-when)
- Риски и пробелы test-ов: мутант «не блокировать `"user"`» роняет два теста — новое участие ждёт выдачу пароля, и выдача ждёт новое участие (`403 MEMBER_IN_OTHER_PROJECTS`): с `FOR NO KEY UPDATE` ключ вставки участия выдачу уже не задерживает, держит только явная блокировка. Мутант «блокировать на каждом вызове» роняет тест, где `upsertUser` не ждёт записи с существующим участием. Мутант «не читать участие заново после блокировки» роняет тест двух записей одного нового пользователя в одном проекте (23505 `project_member_project_id_user_id_key`, найдено max-review раунда 3). Участие, созданное в ту же минуту экраном участников (`createMember`, `addExistingMember`), учётную запись не блокирует — такая гонка по-прежнему даёт 23505 и откат записи. Две записи синхронизации с теми же пользователями в обратном порядке могут взаимно блокироваться на вставках участия и ссылок — долг тикетам 15/16 (записи по одной или повтор при 40P01). Проблема не видна до экрана проблем (тикет 21): в списке такое участие — обычное отключённое.

## 7. Отключение участия без обратного включения

Code: `apps/api/src/pipedrive-sync/users.ts:301-318` · key lines: 301, 302, 304, 312, 313, 314, 317
```ts
  if (member && !user.active && member.disabled_at === null) {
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

- Что делает: участие есть (или его только что создала другая запись) и пользователь отключён в Pipedrive — участие отключается (`disabled_at`), включённый обратно — участие не трогается. Если база не даёт отключить (тимлид — `TM002`, последний администратор — `AR002`, коды берутся из `members/service.ts`), участие остаётся, вызывающему уходит не блокирующая проблема `MEMBER_NOT_DISABLED`.
- Почему здесь: тикет, п. 3 — «участие отключается, обратно не включается»; роль и команда не меняются. Отказ базы в тикете не описан; точка сохранения `inSavepoint` — тот же приём, что в `members/service.ts`.
- Без него: отключение тимлида в Pipedrive обрывало бы транзакцию записи сделки целиком.
- Требование: [Что сделать, п. 3](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: код `MEMBER_NOT_DISABLED` придуман здесь, экрана проблем (тикет 21) он ещё не знает. Оба отказа базы проверены тестами: тимлид и последний администратор отдельного проекта.

## 8. Права выдающего пароль во всех проектах пользователя

Code: `apps/api/src/members/service.ts:594-619` · key lines: 595, 603, 604, 606, 607, 612, 617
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
- Риски и пробелы test-ов: переключение `app.project_id` внутри транзакции запроса — новый для кода приём; ошибка по дороге откатывает весь запрос, так что переключённый проект дальше не используется. Тест проверяет, что журнал после проверки «Франча» записан в ALPI. Участие, которое синхронизация создаёт в ту же минуту, проверка видит: выдача ждёт строку `"user"` (шаг 6). Обход идёт по всем проектам: проектов два-три, при сотнях нужна функция базы.

## 9. Выдача: порядок проверок и запись пароля в той же транзакции

Code: `apps/api/src/members/service.ts:637-672` · key lines: 640, 641, 642, 644, 645, 650, 651, 662, 667, 671
```ts
  // Сначала учётная запись: так две выдачи из разных проектов, блокировка синхронизацией и новое
  // участие синхронизации (pipedrive-sync/users.ts) идут по очереди, а не крест-накрест через
  // строки участия; пароль и блокировку lockAccount читает уже после блокировки.
  const account = await lockAccount(ctx.db, { id: userId })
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

- Что делает: блокирует учётную запись (`lockAccount`, шаг 2, `FOR NO KEY UPDATE`), затем участие; отказывает 404 (не участник, отключён), 403 (правила `guard.ts`), 409 `MEMBER_HAS_PASSWORD` (уже есть `account`), 409 `MEMBER_BANNED` (учётная запись заблокирована), 403 `MEMBER_IN_OTHER_PROJECTS`. Хэш пароля считает функция Better Auth, строка `account`, флаг `must_change_password` и запись журнала `member.password_issued` (без пароля) пишутся в транзакции проекта.
- Почему здесь: тикет называет `apps/api/src/members/service.ts` и `createMember` как образец пароля. `auth.api.setUserPassword` не подходит: эндпоинт выключен (`DISABLED_AUTH_PATHS`) и требует владельца системы; `createAccount` Better Auth пишет своим подключением, вне транзакции и журнала.
- Без него: пароль можно было бы выдать дважды или участнику, у которого он уже есть, — то есть сбросить чужой пароль. Без `MEMBER_BANNED` (найдено ревью раунда 1): пользователь отключён в Pipedrive, участие ещё включено — пароль выдан (200), вход — 403, а после обратного включения в Pipedrive учётная запись осталась бы заблокированной.
- Требование: [Что сделать, п. 6](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: вторая выдача, пока первая держит учётную запись, проверена тестом: `409 MEMBER_HAS_PASSWORD`, одна строка `account`. Экран показывает текст отказа (`members.errors.MEMBER_BANNED`, uk/ru); кнопка у заблокированного участника видна — признака блокировки в `MemberListEntry` нет. Только сессия держится на общем правиле `apiKeyAuth` (маршрут без `apiKeyRoute`); тест ключом API это проверяет. Запрет записи в режиме зеркала (тикет 04) здесь не проверен — тест лишь ставит проектам флаг `pipedrive_mirror`.

## 10. Кнопка только у включённого участника без пароля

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
- Почему здесь: тикет называет `members-page.tsx` и требует кнопку «у такого участника». Признак `hasPassword` приходит в `GET /members` (тип `MemberListEntry` в `packages/shared/src/members.ts`); в API его считает общая функция `hasPassword` из `members/service.ts`.
- Без него: кнопка была бы у всех, и администратор получал бы `409`.
- Требование: [Что сделать, п. 6](../issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: вид кнопки снимком экрана не проверен, только ролью и текстом.

## 11. Что сознательно не меняли

- Миграции нет: «создан синхронизацией» — отсутствие `account`, права в других проектах — переключением проекта транзакции. Уникального индекса `account(user_id, provider_id)` тоже нет: двойную выдачу закрывает блокировка строки `"user"`, а миграция — вне списка файлов тикета.
- Вне списка файлов тикета пришлось тронуть `packages/shared/src/audit.ts` (код `member.password_issued`), `packages/shared/src/members.ts` (коды отказов, в том числе `MEMBER_BANNED`, и `MemberListEntry`), `apps/web/src/routes/settings/audit-page.tsx` и переводы `audit.json`: без них запись журнала не типизируется и не подписана на экране журнала.
- Подкоманды CLI нет: тикет 05 создаёт CLI, `fetchUsers`, `upsertUser` и `ensureMember` он вызовет позже.
- После выдачи пароля отключение в Pipedrive не лишает входа, пока `ensureMember` не отключит участие, — долг тикету 16.

## 12. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/api/src/teams/teams.test.ts apps/api/src/deals/transfer.test.ts apps/web/src/routes/settings/members-page.test.tsx apps/web/src/routes/settings/audit-page.test.tsx` — exit 0, 97 тестов.
- `gate fast` — exit 0 (lint и typecheck).
- Восемь мутантов (роль «менеджер», `disabled_at` нового участия, отключение только отключённых, блокировка только без `account`, конфликт ссылок, 409 при пароле, 403 за другие проекты, 404 отключённому) — каждый роняет тест; мутант конфликта ссылок сначала выжил, тест дописан.
- Раунд 1 после ревью: `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` — exit 0. Два мутанта — без отказа `MEMBER_BANNED` и без проверки чужой ссылки перед блокировкой — роняют по тесту.
- Раунд 2 после max-review: `pnpm vitest run apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` — exit 0, 63 теста; `pnpm vitest run apps/api/src/teams/teams.test.ts apps/api/src/deals/transfer.test.ts` — exit 0; `gate fast` — exit 0. Четыре мутанта — пароль в одном запросе с блокировкой у выдачи и у `upsertUser`, новое участие без взгляда на пароль, `ensureMember` без блокировки `"user"` — роняют по тесту.
- Раунд 3 после max-review: `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts apps/api/src/pipedrive-sync/users.test.ts apps/api/src/members/members.test.ts apps/web/src/routes/settings/members-page.test.tsx` — exit 0, 77 тестов; `gate fast` — exit 0. Мутанты `FOR UPDATE` вместо `FOR NO KEY UPDATE` (40P01, ответ 500), блокировка учётной записи на каждом вызове `ensureMember`, `needsReview` по любому паролю — роняют по тесту; четыре мутанта раунда 2 снова красные.
- Раунд 4 после max-review: тот же прогон плюс `apps/api/src/events/delivery.test.ts` — exit 0, 94 теста; `gate fast` — exit 0. Мутант «не читать участие заново после блокировки» роняет тест двух одновременных записей; мутанты раунда 3 и `ensureMember` без блокировки снова красные.

## Проверить себя

1. Почему пароль читается вторым запросом после блокировки строки, и почему блокировка — `FOR NO KEY UPDATE`?
   - Ответ: в READ COMMITTED подзапрос видит снимок, взятый до ожидания блокировки, и не видит строку `account` транзакции, которая держала блокировку; второй запрос берёт новый снимок. `FOR NO KEY UPDATE` не конфликтует с `FOR KEY SHARE` вставок со ссылкой на `"user"` (журнал), поэтому выдача пароля и запись синхронизации не блокируют друг друга взаимно.
   - Строки: `apps/api/src/members/service.ts:209-239`
2. Почему синхронизация не блокирует учётную запись, у которой есть строка `account`, даже если пользователь отключён в Pipedrive?
   - Ответ: строка `account` значит, что учётную запись завели не синхронизацией (или уже выдали пароль); такого участника CRM синхронизация не блокирует, только отключает его участие.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:187-213`
3. Пользователю выдали временный пароль в ALPI; потом синхронизация «Франча» ставит его ответственным сделки. Что будет с его участием во «Франче», и что — если он уже сменил пароль?
   - Ответ: пока пароль не сменён, участие «менеджер» создаётся отключённым и `ensureMember` возвращает `MEMBER_NEEDS_REVIEW`; после смены пароля (`must_change_password` снят) участие создаётся включённым.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:259-300`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> Доработка круга 4 (c7c87693): регрессия третьего круга (две одновременные записи синхронизации одного нового пользователя в одном проекте → 23505 на `project_member`) исправлена. Третий круг подтверждён проверкой отчёта исполнителя ранее.
>
> Act on: ничего.
>
> Noted:
> - `apps/api/src/pipedrive-sync/users.ts:278` — после `lockAccount` участие читается заново; строки `project_member` по-прежнему берутся только после `"user"`, новой взаимоблокировки нет. Найденное участие идёт в ветку «отключить при отключённом в Pipedrive» (`:299`).
> - Вторая запись возвращает `issue: null`, `MEMBER_NEEDS_REVIEW` фиксирует та запись, что создала участие — ожидаемо.
> - Известный долг: записи синхронизации в обратном порядке (40P01) — тикеты 15/16; гонка `createMember`/`addExistingMember` против `ensureMember` (23505) — вне тикета.
> - Падение `apps/api/src/events/delivery.test.ts` в CI 49152217479 (deadlock на DELETE) с тикетом не связано: перезапуск упавшего задания зелёный, удаляемые таблицы не ссылаются на `"user"`. Нестабильный тест — кандидат в отдельный тикет.
>
> Проверено: скрипт гонки на c7c87693 — обе записи `ok`; vitest по 3 файлам (62 теста) exit 0; мутант R4 — красный (`duplicate key … project_member_project_id_user_id_key`); `pnpm lint` exit 0, `pnpm typecheck` exit 0.
> Не удалось проверить: `delivery.test.ts` локально не запускался проверяющим.
>
> Review depth: low
> Review tokens: 34227
>
> Could not verify: параллельные записи синхронизации (вызывающих пока нет, тикеты 15/16); delivery.test.ts локально проверяющим не запускался

Code: `apps/api/src/pipedrive-sync/users.ts:278-278` · key lines: 278

```ts
    member = await findMember()
```
