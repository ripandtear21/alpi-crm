# Code story — crm-build 28: Отключить сотрудника сразу, записи передать потом

Kind: pr · Epic: crm-build · Ticket: 28 · PR: - · Language: ru

## 1. Что было не так

Сотрудника с открытыми сделками нельзя было отключить: сервер отвечал отказом, пока все сделки не переданы. Всё это время уволенный входил в CRM. Передавались только открытые сделки, одному человеку или в очередь; контакты, организации и отдельные задачи оставались за ушедшим.
- Требование: [Что сделать](../issues/28-disable-member.md#что-сделать)

## 2. Отключение: сразу, вместе с сессиями

Code: `apps/api/src/members/service.ts:743-781` · key lines: 747, 748, 759, 772

```ts
export async function disableMember(
  ctx: MemberContext,
  userId: string,
): Promise<Outcome<MemberSummary>> {
  await lockAccount(ctx.db, { id: userId })
  const team = await lockLedTeam(ctx.db, userId)
  const target = await lockMember(ctx.db, ctx.projectId, userId)
  if (!target) return refuse(404, 'MEMBER_NOT_FOUND')
  const failure = checkMemberChange(ctx.actor, target, await guardGroups(ctx))
  if (failure) return refuse(403, failure)
  if (target.disabled) return ok(await memberSummary(ctx.db, userId))
  try {
    await inSavepoint(ctx.db, () =>
      ctx.db
        .updateTable('project_member')
        .set({
          disabled_at: sql`now()`,
          disabled_by: ctx.actor.userId,
          updated_at: sql`now()`,
        })
        .where('project_id', '=', ctx.projectId)
        .where('user_id', '=', userId)
        .execute(),
    )
  } catch (error) {
    // Последний администратор (AR002) — отказ базы.
    return dbRefusal(error)
  }
  await sql`
    delete from session where user_id = ${userId}
      and not exists (select 1 from public.user_projects(${userId}))
  `.execute(ctx.db)
  await record(ctx, {
    action: 'member.disabled',
    entity: { type: 'user', id: userId },
    ...(team ? { details: { ledTeam: team } } : {}),
  })
  return ok(await memberSummary(ctx.db, userId))
}
```
- Что делает: блокирует учётную запись, команду и участие в одном порядке, ставит `disabled_at` и, если у человека не осталось ни одного действующего участия, удаляет его сессии. О сделках не спрашивает. Тимлида с команды снимает триггер базы.
- Почему здесь: функция названа в тикете; отказ `HAS_OPEN_DEALS` стоял в ней.
- Без него: вход остаётся открытым, пока записи не переданы.
- Требование: [Что сделать, пункты 1–3](../issues/28-disable-member.md#что-сделать)
- Риски и пробелы test-ов: в браузере проверено на тестовых данных: открытая раньше вкладка тимлида после обновления доступа не получает.

## 3. Запрос, начатый до отключения

Code: `apps/api/src/middleware/project-context.ts:116-124` · key lines: 121

```ts
async function stillMember(trx: Transaction<Database>, userId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('project_member')
    .select('id')
    .where('user_id', '=', userId)
    .where((eb) => eb.or([eb('disabled_at', 'is', null), eb('disabled_by', '=', userId)]))
    .executeTakeFirst()
  return row !== undefined
}
```
- Что делает: проверяет участие второй раз, перед фиксацией изменяющего запроса. Участие кончилось — запись откатывается, ответ 403. Исключение — человек отключил сам себя этим же запросом.
- Почему здесь: доступ к проекту для всех запросов по сессии решается в этом файле; тикет требует, чтобы после отключения не прошёл ни один запрос.
- Без него: долгая загрузка или сохранение, начатые за секунду до отключения, записались бы после него.
- Требование: [Что сделать, пункт 1](../issues/28-disable-member.md#что-сделать)
- Риски и пробелы test-ов: чтение, которое уже идёт, доходит до конца; выгрузка CSV проверяет доступ на каждой порции отдельно (`export/portion.ts`).

## 4. Кому достанется запись

Code: `apps/api/src/members/transfer-records.ts:230-249` · key lines: 234, 244

```ts
  async select(trx, _filter, ctx) {
    const { fromUserId, kinds, toUserIds } = paramsOf(ctx)
    const actor = actorOf(ctx)
    const keys: string[] = []
    for (const kind of kinds.filter((k) => mayTransfer(actor, k, toUserIds))) {
      const table = TABLES[kind]
      const { rows } = await sql<{ id: string }>`
        select id from ${sql.table(table)}
        where ${sql.ref(`${table}.owner_id`)} = ${fromUserId} and ${HELD[kind]}
          and ${writable(kind, actor)}
        order by id
      `.execute(trx)
      for (const { id } of rows) {
        // Счёт общий на все виды: поровну и внутри вида, и всего.
        const recipient = toUserIds.length === 0 ? '' : `:${keys.length % toUserIds.length}`
        keys.push(`${table}:${id}${recipient}`)
      }
    }
    return keys
  },
```
- Что делает: один раз, при старте, собирает записи всех выбранных видов и сразу записывает в каждый ключ номер получателя — по кругу.
- Почему здесь: это действие в общем реестре массовых операций: порции, повтор, ход и журнал ошибок даёт готовый исполнитель, как просит тикет.
- Без него: после обрыва получатель считался бы заново, и часть записей ушла бы не тому; виды пришлось бы передавать отдельными операциями с отдельной отменой.
- Требование: [Что сделать, пункты 4 и 5](../issues/28-disable-member.md#что-сделать)
- Риски и пробелы test-ов: записи, которые появились у человека после старта, в эту передачу не попадают: они видны в счётчике.

## 5. Отмена: только задачи своей сделки

Code: `apps/api/src/tasks/deal-transfer.ts:157-171` · key lines: 159, 170

```ts
const maybeMovedWith = (dealIds: readonly string[]): RawBuilder<unknown> => sql`
  c.entity_id = any(array(
    with recursive kept as (
      select d.project_id, d.id from deal d
        where d.id = any(${[...dealIds]}::uuid[]) and d.merged_into_id is null
      union all
      select d.project_id, d.id from kept
        join deal d on d.project_id = kept.project_id and d.merged_into_id = kept.id
    )
    select t.id from kept join task t on t.project_id = kept.project_id and t.deal_id = kept.id
      where t.deleted_at is null
    union
    select l.entity_id from kept join change_log l on l.project_id = kept.project_id
      and l.entity_type = 'task' and l.field = 'dealId' and l.before #>> '{}' = kept.id::text
  ))`
```
- Что делает: сначала отбирает задачи, которые сейчас привязаны к сделке (или к слитым в неё) либо были от неё отвязаны, и только их проверяет по истории операции.
- Почему здесь: отмена передачи возвращает задачи вместе со сделкой, а замер из тикета показал, что прежний запрос проходил историю всей операции на каждую сделку.
- Без него: на 20 тыс. сделок с задачами отмена за 9 минут не закончила ни одной порции.
- Требование: [Done when](../issues/28-disable-member.md#done-when)
- Риски и пробелы test-ов: индекс по истории (`change_log_task_deal_idx`) создаётся в миграции обычной командой: на время создания запись в историю ждёт.

## 6. Ключ API с отключённым ответственным

Code: `apps/api/src/contacts/owner.ts:79-89` · key lines: 86

```ts
export async function checkNewOwner(
  db: Kysely<Database>,
  requested: string | null | undefined,
  actorId: string | null,
): Promise<Outcome<NewOwner, OwnerErrorCode>> {
  const owner = await checkOwner(db, defaultOwner(requested, actorId), undefined)
  if (owner.ok) return ok({ ownerId: owner.value })
  return actorId === null && requested && (await isDisabledMember(db, requested))
    ? ok(WITHOUT_DISABLED_OWNER)
    : owner
}
```
- Что делает: создаёт запись без ответственного и возвращает предупреждение `OWNER_DISABLED`. Так — только для ключа и только если человек участник проекта, но отключён.
- Почему здесь: владельца новой записи контакты и организации проверяют в этом файле; сделки берут отсюда же готовый ответ.
- Без него: автоматизация, которая ставит ответственным ушедшего, получала бы 422, и заявка терялась бы.
- Требование: [Что сделать, пункт 8](../issues/28-disable-member.md#что-сделать)
- Риски и пробелы test-ов: задача по ключу с отключённым ответственным — по-прежнему 422: без ответственного задач не бывает.

## 7. Откат миграции

Code: `packages/db/migrations/0076_team_without_lead.ts:63-79` · key lines: 66, 71

```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в команды до конца миграции: иначе команда без тимлида могла бы появиться после
  // подсчёта.
  await sql`lock table team in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from team where lead_user_id is null
  `.execute(db)
  const without = rows[0]?.n ?? 0
  if (without > 0) {
    throw new Error(
      `откат 0076_team_without_lead невозможен: команд без тимлида — ${without}. Назначьте им тимлида или удалите команды; данные не изменены.`,
    )
  }
  await sql`drop index change_log_task_deal_idx`.execute(db)
  await leadTrigger(db, LEAD_TRIGGER_BODY.refuse)
  await sql`alter table team alter column lead_user_id set not null`.execute(db)
}
```
- Что делает: закрывает запись в команды, считает команды без тимлида и отказывает, если такие есть.
- Почему здесь: тикет требует понятного отказа.
- Без него: откат упал бы на первой же команде с ошибкой базы, из которой не видно, что исправить.
- Требование: [Done when](../issues/28-disable-member.md#done-when)
- Риски и пробелы test-ов: нет известных.

## 8. Что сознательно не меняли

- Кто кого может отключать: `checkMemberChange` и `guardGroups` прежние. Row-level security и история — тоже.
- Ключи API, которые создал отключённый, работают дальше: у ключа своя роль.
- Права на отмену: инициатор с правом «масові операції» или администратор.
- Включение обратно не возвращает переданные записи.

## 9. Как проверено

- Тесты по одному файлу или папке, `pnpm vitest run <путь> --maxWorkers 1 --testTimeout 60000`, после переноса ветки на main с миграцией 0075, код выхода 0:
  - `packages/db/src/team-without-lead.test.ts` (2 теста), `packages/db/src/project-isolation.test.ts` (80);
  - `apps/api/src/members/members.test.ts` (36), `apps/api/src/members/transfer.test.ts` (26), папки `apps/api/src/`: `teams`, `contacts`, `deals`, `tasks`, `history`, `intake`, `export`, `saved-filters`, `events`, `bulk`, `roles`, `audit`, `auth`, `merge`, `middleware`, `webhook-endpoints`;
  - папки `apps/web/src/`: `routes/settings`, `routes/deals`, `routes/contacts`, `components/filter-menu`, `components/timeline`.
- `gate fast` (lint и типы) — код 0.
- Девять правил по очереди выключены в коде, в том числе вторая проверка участия, права передачи, обрыв выгрузки и отказ отката: каждый раз хотя бы один тест падал.
- Замер на 20 тыс. сделок и 20 тыс. контактов сделан до переноса на main, его файл в репозиторий не вошёл; числа — в «Результате» тикета.
- `pnpm verify` и e2e выполняет CI, здесь они не запускались.

## Проверить себя

1. Почему номер получателя лежит в ключе записи, а не считается в каждой порции?
   - Ответ: порцию могут выполнить повторно после обрыва; номер в ключе отдаёт запись тому же человеку, и никто не получает лишнего.
   - Строки: `apps/api/src/members/transfer-records.ts:230-249`
2. Зачем проверять участие второй раз, если оно проверено в начале запроса?
   - Ответ: между началом и фиксацией человека могли отключить; без второй проверки его запись сохранилась бы уже после отключения.
   - Строки: `apps/api/src/middleware/project-context.ts:116-124`
3. Почему сессии удаляются не всегда?
   - Ответ: учётная запись одна на все проекты. Пока действует хотя бы одно участие, человек продолжает работать там с той же сессией.
   - Строки: `apps/api/src/members/service.ts:743-781`
