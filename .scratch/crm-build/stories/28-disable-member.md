# Code story — crm-build 28: Отключить сотрудника сразу, записи передать потом

Kind: pr · Epic: crm-build · Ticket: 28 · PR: - · Language: ru

## 1. Что было не так

Сотрудника с открытыми сделками нельзя было отключить: сервер отвечал отказом, пока все сделки не переданы. Всё это время уволенный входил в CRM. Передавались только открытые сделки, одному человеку или в очередь; контакты, организации и отдельные задачи оставались за ушедшим.
- Требование: [Что сделать](../issues/28-disable-member.md#что-сделать)

## 2. Отключение: сразу, вместе с сессиями

Code: `apps/api/src/members/service.ts:771-812` · key lines: 778, 779, 790, 803

```ts
export async function disableMember(
  ctx: MemberContext,
  userId: string,
): Promise<Outcome<MemberSummary>> {
  // Чужую учётную запись не блокируем: сначала — есть ли человек в проекте (строка участия не удаляется).
  const [member] = await listMembers(ctx.db, userId)
  if (!member) return refuse(404, 'MEMBER_NOT_FOUND')
  await lockAccount(ctx.db, { id: userId })
  const team = await lockLedTeam(ctx.db, userId)
  const target = await lockTarget(ctx, userId)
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
- Что делает: проверяет, что человек есть в проекте, блокирует учётную запись, команду и участие в одном порядке, ставит `disabled_at` и, если у человека не осталось ни одного действующего участия, удаляет его сессии. О сделках не спрашивает. Тимлида с команды снимает триггер базы.
- Почему здесь: функция названа в тикете; отказ `HAS_OPEN_DEALS` стоял в ней.
- Без него: вход остаётся открытым, пока записи не переданы.
- Требование: [Что сделать, пункты 1–3](../issues/28-disable-member.md#что-сделать)
- Риски и пробелы test-ов: в браузере проверено на тестовых данных: открытая раньше вкладка тимлида после обновления доступа не получает.

## 3. Запрос, начатый до отключения

Code: `apps/api/src/middleware/project-context.ts:120-129` · key lines: 125, 126

```ts
async function stillMember(trx: Transaction<Database>, userId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('project_member')
    .select('id')
    .where('user_id', '=', userId)
    .where((eb) => eb.or([eb('disabled_at', 'is', null), eb('disabled_at', '=', sql<Date>`now()`)]))
    .forShare()
    .executeTakeFirst()
  return row !== undefined
}
```
- Что делает: проверяет участие второй раз, перед фиксацией изменяющего запроса. Участие кончилось — запись откатывается, ответ 403. Исключение — человек отключил сам себя этим же запросом. Строка участия блокируется до фиксации, поэтому отключение ждёт записи, которая уже прошла проверку.
- Почему здесь: доступ к проекту для всех запросов по сессии решается в этом файле; тикет требует, чтобы после отключения не прошёл ни один запрос.
- Без него: долгая загрузка или сохранение, начатые за секунду до отключения, записались бы после него; без блокировки такая запись могла бы появиться сразу после ответа «отключён».
- Требование: [Что сделать, пункт 1](../issues/28-disable-member.md#что-сделать)
- Риски и пробелы test-ов: чтение, которое уже идёт, доходит до конца; выгрузка CSV проверяет доступ на каждой порции отдельно (`export/portion.ts`).

## 4. Содержимое файлов — после исхода запроса

Code: `packages/db/src/project.ts:91-117` · key lines: 107, 112, 115

```ts
export async function withProject<T>(
  db: Kysely<Database>,
  projectId: string,
  fn: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  if (!UUID.test(projectId)) {
    throw new Error(`id проекта должен быть uuid, получено: ${JSON.stringify(projectId)}`)
  }
  const actions: Pending = { committed: [], rolledBack: [] }
  let committing = false
  let result: T
  try {
    result = await db.transaction().execute(async (trx) => {
      pendingOf.set(trx, actions)
      await sql`select set_config('app.project_id', ${projectId}, true)`.execute(trx)
      const value = await fn(trx)
      committing = true
      return value
    })
  } catch (error) {
    // Оборвалась сама фиксация — база могла успеть записать: действия отката стёрли бы нужное.
    if (!committing) await runPending(actions.rolledBack)
    throw error
  }
  await runPending(actions.committed)
  return result
}
```
- Что делает: выполняет действия, которые обработчик отложил: после фиксации — одни, после отката — другие. Сбой такого действия пишется в журнал процесса и ответ не меняет.
- Почему здесь: через `withProject` идут все транзакции проекта: запросы, очистка корзины и загрузка из Pipedrive.
- Без него: сотрудник удаляет файл, его в этот момент отключают, запрос откатывается: строка файла вернулась бы, а содержимое уже стёрто.
- Требование: [Что сделать, пункт 1](../issues/28-disable-member.md#что-сделать)
- Риски и пробелы test-ов: если оборвалась сама фиксация, её исход неизвестен: не стирается ничего, и в хранилище может остаться лишний файл. Повтора после сбоя хранилища нет.

## 5. Кому достанется запись

Code: `apps/api/src/members/transfer-records.ts:223-242` · key lines: 227, 237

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
          and ${accessible(kind, actor, 'write')}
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

## 6. Отмена: только задачи своей сделки

Code: `apps/api/src/tasks/deal-transfer.ts:157-171` · key lines: 159, 170

```ts
export const maybeMovedWith = (dealIds: readonly string[]): RawBuilder<unknown> => sql`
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
      and l.task_deal_before = kept.id
  ))`
```
- Что делает: сначала отбирает задачи, которые сейчас привязаны к сделке (или к слитым в неё) либо были от неё отвязаны, и только их проверяет по истории операции.
- Почему здесь: отмена передачи возвращает задачи вместе со сделкой, а замер из тикета показал, что прежний запрос проходил историю всей операции на каждую сделку.
- Без него: на 20 тыс. сделок с задачами отмена за 9 минут не закончила ни одной порции.
- Требование: [Done when](../issues/28-disable-member.md#done-when)
- Риски и пробелы test-ов: миграция заполняет столбец `task_deal_before` у прежних строк и создаёт индекс: на это время запись в историю ждёт (3,7 с на 2 млн строк, из них 10 тыс. таких).

## 7. Ключ API с отключённым ответственным

Code: `apps/api/src/contacts/owner.ts:77-90` · key lines: 88

```ts
export async function newOwner<E extends { ok: false; code: string }>(
  db: Kysely<Database>,
  owner: { ok: true; value: string | null } | E,
  requested: string | null | undefined,
  actorId: string | null,
): Promise<{ ok: true; value: NewOwner } | E> {
  if (owner.ok) return ok({ ownerId: owner.value })
  const disabled =
    owner.code === 'OWNER_NOT_MEMBER' &&
    actorId === null &&
    !!requested &&
    (await isDisabledMember(db, requested))
  return disabled ? ok({ ownerId: null, warnings: ['OWNER_DISABLED'] }) : owner
}
```
- Что делает: создаёт запись без ответственного и возвращает предупреждение `OWNER_DISABLED`. Так — только для ключа и только если человек участник проекта, но отключён.
- Почему здесь: владельца новой записи контакты и организации проверяют в этом файле; сделки зовут эту же функцию после своей проверки прав.
- Без него: автоматизация, которая ставит ответственным ушедшего, получала бы 422, и заявка терялась бы.
- Требование: [Что сделать, пункт 8](../issues/28-disable-member.md#что-сделать)
- Риски и пробелы test-ов: задача по ключу с отключённым ответственным — по-прежнему 422: без ответственного задач не бывает.

## 8. Откат миграции

Code: `packages/db/migrations/0076_team_without_lead.ts:91-109` · key lines: 94, 99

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
  await sql`drop trigger change_log_task_deal on change_log`.execute(db)
  await sql`drop function public.change_log_task_deal()`.execute(db)
  await sql`alter table change_log drop column task_deal_before`.execute(db)
  await leadTrigger(db, LEAD_TRIGGER_BODY.refuse)
  await sql`alter table team alter column lead_user_id set not null`.execute(db)
}
```
- Что делает: закрывает запись в команды, считает команды без тимлида и отказывает, если такие есть.
- Почему здесь: тикет требует понятного отказа.
- Без него: откат упал бы на первой же команде с ошибкой базы, из которой не видно, что исправить.
- Требование: [Done when](../issues/28-disable-member.md#done-when)
- Риски и пробелы test-ов: нет известных.

## 9. Что сознательно не меняли

- Кто кого может отключать: `checkMemberChange` и `guardGroups` прежние. Row-level security и история — тоже.
- Ключи API, которые создал отключённый, работают дальше: у ключа своя роль.
- Права на отмену: инициатор с правом «масові операції» или администратор.
- Включение обратно не возвращает переданные записи.

## 10. Как проверено

- Тесты по одному файлу или папке, `pnpm vitest run <путь> --maxWorkers 1 --testTimeout 60000`, после слияния с main (миграция 0075, экраны телефонов), код выхода 0:
  - `packages/db/src` (183 теста): исход транзакции, миграция 0076 и её откат, изоляция проектов;
  - `apps/api/src/members` (69): отключение, передача, порядок блокировок; `apps/api/src/teams` (15), `apps/api/src/middleware` (11);
  - `apps/api/src/files` (8), `apps/api/src/trash` (34), `apps/api/src/pipedrive-sync` (1025);
  - папки `apps/api/src/`: `contacts` (143), `deals` (415), `tasks` (128), `history` (232), `merge` (131), `notes` (50), `bulk` (18), `intake` (131), `roles` (38), `export` (2);
  - `apps/web/src/`: `routes/deals/new-deal-dialog.test.tsx`, `routes/settings/members-page.test.tsx`, `routes/deals/list/inline-cell.test.tsx`.
- `pnpm lint`, `pnpm typecheck` и `gate fast` — код 0.
- Двадцать три правила по очереди выключены в коде (девять в первом круге, четырнадцать после ревью), среди них стирание файла до фиксации, `for share`, порядок блокировок и права на число записей: каждый раз хотя бы один тест падал.
- Замер на 20 тыс. сделок и 20 тыс. контактов и миграция на журнале в 2 млн строк — в «Результате» тикета; тесты замеров в репозиторий не вошли.
- Остальные тесты, `pnpm verify` и e2e выполняет CI, здесь они не запускались.

## Проверить себя

1. Почему номер получателя лежит в ключе записи, а не считается в каждой порции?
   - Ответ: порцию могут выполнить повторно после обрыва; номер в ключе отдаёт запись тому же человеку, и никто не получает лишнего.
   - Строки: `apps/api/src/members/transfer-records.ts:223-242`
2. Зачем проверять участие второй раз, если оно проверено в начале запроса?
   - Ответ: между началом и фиксацией человека могли отключить; без второй проверки его запись сохранилась бы уже после отключения.
   - Строки: `apps/api/src/middleware/project-context.ts:120-129`
3. Почему сессии удаляются не всегда?
   - Ответ: учётная запись одна на все проекты. Пока действует хотя бы одно участие, человек продолжает работать там с той же сессией.
   - Строки: `apps/api/src/members/service.ts:771-812`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> PR #481, узкая перепроверка головы 57cd2488: все пункты первого круга закрыты, каждая правка держится тестом. Содержимое файла стирается только после фиксации записи в базе.
>
> Act on: none
> CI: прогон 51513714445 на ddaddf0f — зелёный.
>
> Could not verify: взаимная блокировка при удалении команды одновременно с назначением записи не воспроизведена; скорость счётчика на 600 тыс. задач
> Consider: `apps/api/src/trash/purgers.ts:197`, `files/files.ts:279, 311` — при отказе хранилища после фиксации удалённый файл остаётся на диске (low); уборка вынесена в тикет crm-deals/27
> Noted: ключи API, созданные отключённым, работают дальше — вопрос владельцу
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 104720

Code: `apps/api/src/trash/purgers.ts:197-197` · key lines: 197

```ts
      for (const row of rows) afterCommit(trx, () => storage.delete(row.storage_key))
```
