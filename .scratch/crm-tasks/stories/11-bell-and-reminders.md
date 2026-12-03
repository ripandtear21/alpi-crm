# Code story — crm-tasks 11: Колокольчик CRM: напоминание о задаче и «вам призначили задачу»

Kind: pr · Epic: crm-tasks · Ticket: 11 · PR: - · Language: ru

## 1. Что было не так

Кнопка колокольчика в шапке была отключена, таблицы уведомлений не было: менеджер не узнавал ни о задаче, которая вот-вот начнётся, ни о задаче, которую ему передали. Владелец решил: напоминание за 15 минут (настраивается), «вам призначили задачу» и хранение 30 дней. Главный риск тикета (`Risk: high`) — чужие уведомления: RLS отделяет только проекты, а уведомление принадлежит одному человеку внутри проекта.
- Требование: [Что сделать](../issues/11-bell-and-reminders.md#что-сделать), [Решено без владельца — подтвердить](../spec.md#решено-без-владельца--подтвердить)

## 2. Список: только свои, задача — только видимая

Code: `apps/api/src/notifications/routes.ts:194-205` · key lines: 197, 201
```ts
    from notification n
    left join task t on t.project_id = n.project_id and t.id = n.task_id
      and t.deleted_at is null
      and ${taskReadPredicate(scope, sql.ref('t.owner_id'))}
    left join "user" u on u.id = n.actor_user_id
    left join api_key k on k.project_id = n.project_id and k.id = n.actor_api_key_id
    where n.project_id = ${c.get('projectId')}
      and n.user_id = ${recipientOf(c)}
      and (${cursor === null}
        or (n.created_at, n.id) < (${cursor?.at ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    order by n.created_at desc, n.id desc
    limit ${limit + 1}
```
- Что делает: `GET /v1/notifications` отдаёт уведомления получателя из сессии, новые сверху, с курсором `(created_at, id)`. Тема и время задачи приходят, только если задача не в корзине и в охвате чтения задач пользователя; иначе `task: null`.
- Почему здесь: тикет требует условие `user_id = текущий` в каждом запросе API, кроме RLS проекта. Охват задач берётся из `tasks/scope.ts`: его комментарий называет уведомления среди потребителей `taskReadPredicate`.
- Без него: без строки 201 любой участник видит уведомления всего проекта. Без строки 197 менеджер с охватом «свои» видел бы тему задачи, которую передали другому.
- Требование: [Done when](../issues/11-bell-and-reminders.md#done-when), пункты 2 и 5
- Риски и пробелы test-ов: мутант без строки 201 красит тест «чужие уведомления…»; мутант без строки 197 — тест «задача уведомления не показывается…». Имя автора-пользователя берётся из `"user"` без охвата: имена участников проекта видны и в других справочниках, но отдельного решения об этом не записано.

## 3. «Прочитано»: только свои, чужие id молча пропускаются

Code: `apps/api/src/notifications/routes.ts:242-251` · key lines: 247, 249
```ts
  let query = c
    .get('db')
    .updateTable('notification')
    .set({ read_at: sql`now()` })
    .where('project_id', '=', c.get('projectId'))
    .where('user_id', '=', recipientOf(c))
    .where('read_at', 'is', null)
  if (ids !== undefined) query = query.where('id', 'in', ids as string[])
  const result = await query.executeTakeFirst()
  return ok({ updated: Number(result.numUpdatedRows) })
```
- Что делает: `POST /v1/notifications/read` с `ids` отмечает эти уведомления, без `ids` — все свои непрочитанные. Ответ — сколько отмечено. Чужой или несуществующий id даёт `updated: 0`, а не 404.
- Почему здесь: тикет допускает «404 или пусто». Пустой ответ одинаков для чужого и для несуществующего id, поэтому не выдаёт, есть ли такое уведомление.
- Без него: участник отмечал бы прочитанными уведомления коллеги, и тот не увидел бы напоминание.
- Требование: [Done when](../issues/11-bell-and-reminders.md#done-when), пункт 2
- Риски и пробелы test-ов: мутанты без условия `user_id` в «прочитано» и в числе непрочитанных красят тест «чужие уведомления…».

## 4. Запись «вам призначили»: одна функция для одной задачи и для массовой передачи

Code: `apps/api/src/notifications/notifications.ts:51-70` · key lines: 57, 64, 65
```ts
export async function notifyTaskAssignment(
  db: Kysely<Database>,
  assignment: TaskAssignment,
): Promise<void> {
  const taskIds = [...new Set(assignment.taskIds)]
  const [first] = taskIds
  if (first === undefined || assignment.recipientId === assignment.actorId) return
  await db
    .insertInto('notification')
    .values({
      project_id: assignment.projectId,
      user_id: assignment.recipientId,
      kind: 'task_assigned' satisfies NotificationKind,
      task_id: taskIds.length === 1 ? first : null,
      count: taskIds.length,
      actor_user_id: assignment.actorId,
      actor_api_key_id: assignment.actorApiKeyId,
    })
    .execute()
}
```
- Что делает: пишет одно уведомление новому ответственному. Себе не пишет. Одна задача — со ссылкой на неё; несколько — «вам передали N задач» без ссылки. Автор — пользователь или ключ API.
- Почему здесь: тикет требует, чтобы функция экспортировалась из `apps/api/src/notifications/`: массовая передача (тикет 09) пишет через неё, не правя модуль. Проверка «себе — нет» внутри функции, чтобы ни один вызывающий её не забыл.
- Без него: тикету 09 пришлось бы повторять форму уведомления. Форму держит и база: проверки `notification_task_or_count` и `notification_assigned_shape` в миграции 0038.
- Требование: [Что сделать](../issues/11-bell-and-reminders.md#что-сделать), пункт 3
- Риски и пробелы test-ов: массовая передача проверена прямым вызовом функции; маршрута массовой передачи ещё нет (тикет 09).

## 5. Вызов — той же транзакцией, только при смене ответственного

Code: `apps/api/src/tasks/tasks.ts:373-375` · key lines: 374
```ts
  if (contactIds) await replaceContacts(ctx, before.id, contactIds)
  if (changed.includes('owner_id')) await notifyOwner(ctx, values.owner_id, before.id)
  return ok(await finish(ctx, before, 'updated'))
```
- Что делает: изменение задачи пишет уведомление, только если сменился ответственный. Создание задачи вызывает то же самое (строка 347). Запись идёт после всех проверок и в транзакции запроса.
- Почему здесь: тикет называет `apps/api/src/tasks/**` и «запись в той же транзакции». Комментарий модуля задач записывает, почему проверки идут до записи: ответ 4xx фиксирует транзакцию запроса.
- Без него: перенос времени или правка темы давали бы ответственному лишние «вам призначили».
- Требование: [Done when](../issues/11-bell-and-reminders.md#done-when), пункт 4
- Риски и пробелы test-ов: мутант «уведомлять при любой правке» красит тест «передача задачи другому…»; тест отказа 403 проверяет, что отклонённый запрос уведомления не оставляет.

## 6. Напоминания: окно по минутам ответственного, один раз о каждом начале

Code: `apps/api/src/notifications/reminders.ts:35-57` · key lines: 41, 48, 54, 56, 57
```ts
          insert into notification (project_id, user_id, kind, task_id, task_start_at)
          select t.project_id, t.owner_id, ${'task_reminder' satisfies NotificationKind}, t.id,
            s.start_at
          from task t
          join project p on p.id = t.project_id
          join project_member m on m.project_id = t.project_id and m.user_id = t.owner_id
            and m.disabled_at is null
          left join notification_setting ns on ns.project_id = t.project_id
            and ns.user_id = t.owner_id
          cross join lateral (
            select (t.start_date + t.start_time) at time zone p.timezone as start_at
          ) s
          where t.project_id = ${id}
            and t.done_at is null
            and t.deleted_at is null
            and t.start_time is not null
            -- Сужение по дате (окно — не больше часа): день начала — вчера, сегодня или завтра.
            and t.start_date between (${at}::timestamptz at time zone p.timezone)::date - 1
              and (${at}::timestamptz at time zone p.timezone)::date + 1
            and s.start_at - make_interval(mins => coalesce(
              ns.reminder_minutes, ${DEFAULT_REMINDER_MINUTES})) <= ${at}::timestamptz
            and s.start_at > ${at}::timestamptz - ${GRACE}
          on conflict (task_id, user_id, kind, task_start_at) do nothing
```
- Что делает: раз в минуту (`task-reminders` в `jobs.ts`) по каждому проекту в `withProject` пишет напоминание ответственному, если до начала задачи осталось его число минут или меньше. Начало считается в часовом поясе проекта. Повтор о том же начале отсекает уникальный индекс; перенос на другое время даёт новое напоминание.
- Почему здесь: тикет, пункт 4 «Что сделать». Окно [начало − минуты; начало + 1 минута) — решено без владельца, подтвердить (записано в «Результат» тикета). Без минуты запаса настройка 0 не сработала бы никогда: запуск раз в минуту приходит уже после начала.
- Без него: строка 48 — напоминание о выполненной задаче; строка 41 — напоминание отключённому участнику; строка 56 — напоминание о давно начавшейся задаче.
- Требование: [Done when](../issues/11-bell-and-reminders.md#done-when), пункт 3
- Риски и пробелы test-ов: время подменено аргументом `now`; тест очереди в `jobs.test.ts` проверяет, что обработчик вызывает эту функцию с настоящим временем. Мутанты без строк 41, 48 и 56 красят каждый свой тест.

## 7. Внешние ключи: получатель, задача и ключ — своего проекта; удаление уносит уведомления

Code: `packages/db/migrations/0038_notifications.ts:82-87` · key lines: 82, 87
```ts
      constraint notification_recipient_fkey foreign key (project_id, user_id)
        references project_member (project_id, user_id) on delete cascade,
      constraint notification_task_fkey foreign key (project_id, task_id)
        references task (project_id, id) on delete cascade,
      constraint notification_api_key_fkey foreign key (project_id, actor_api_key_id)
        references api_key (project_id, id) on delete cascade
```
- Что делает: составные ключи `(project_id, …)` не дают записать в проект B получателя, задачу или ключ проекта A. Окончательное удаление задачи и удаление ключа API уносят их уведомления.
- Почему здесь: правило проекта «каждая новая таблица — project_id и RLS» (ADR 0001) и образец составных ключей задачи в 0036. Каскад по ключу API добавлен по раннему обзору: `pnpm seed --reset` удаляет свои тестовые ключи, а обнулить автора нельзя — у «призначили» он обязателен.
- Без него: `pnpm seed --reset` падал бы на ссылке уведомления на удаляемый ключ.
- Требование: [Done when](../issues/11-bell-and-reminders.md#done-when), пункты 1 и 2
- Риски и пробелы test-ов: каскад по ключу проверен тестом изоляции; сам `pnpm seed --reset` не запускался.

## 8. Колокольчик: окно задачи по клику и отметка «прочитано»

Code: `apps/web/src/layout/notifications-bell.tsx:220-225` · key lines: 223, 224
```ts
  function openTask(item: NotificationItem) {
    if (!item.task) return
    setOpen(false)
    setTaskId(item.task.id)
    if (item.readAt === null) markRead.mutate([item.id])
  }
```
- Что делает: клик по задаче в списке закрывает список, открывает окно задачи `TaskDialog` (тикет 05) и отмечает это уведомление прочитанным. Число непрочитанных перечитывается раз в 30 с; «Нагадувати за» сохраняется `PUT /v1/notifications/settings` прямо из списка.
- Почему здесь: тикет называет `notifications-bell.tsx` и `TaskDialog`; отдельной страницы личных настроек нет — это записано в спецификации (возражение критика 3).
- Без него: прочитанное уведомление продолжало бы висеть в числе на кнопке.
- Требование: [Done when](../issues/11-bell-and-reminders.md#done-when), пункт 6
- Риски и пробелы test-ов: клиент колокольчика — из контекста с настоящим клиентом по умолчанию. `app-layout.test.tsx` подставляет тихий клиент; остальные тесты маршрутов с полным деревом каркаса подставного клиента не дают, и их запрос числа непрочитанных уходит в настоящий `fetch` тестовой среды и тихо падает.

## 9. Что сознательно не меняли

`router.tsx`, `main.tsx` и `app-layout.tsx` не тронуты: их нет в файлах тикета, поэтому клиент колокольчика идёт через контекст, как клиент задач. Пользователь для окна задачи берётся из сессии маршрута каркаса (`useRouteContext`) в `app-header.tsx`. RLS по получателю не добавлялась: фоновая задача пишет напоминания всем участникам проекта, а контекст проекта не выставляет пользователя в базе. Списки миграций в тестах отката соседних модулей (`deals`, `notes`, `trash`, `history/undo`, `task-types`) дополнены 0038: новая миграция меняет порядок отката, и без этого их тесты падают.

## 10. Как проверено

`pnpm vitest run packages/db/src/project-isolation.test.ts` — exit 0, 46 тестов. `pnpm vitest run --project api --project db` — exit 0, 89 файлов, 1135 тестов. `pnpm vitest run --project web` — exit 0, 43 файла, 502 теста. `pnpm verify` — exit 0, 139 файлов, 1797 тестов. Мутант пункта 5 (список без условия получателя) — exit 1, тест «чужие уведомления…» красный: администратор увидел 4 уведомления вместо одного своего. Восемь мутантов самопроверки — каждый красит хотя бы один тест. `gate fast` — exit 0.

## Проверить себя

1. Почему на чужой id в `POST /v1/notifications/read` ответ — `updated: 0`, а не 404?
   - Ответ: условие `user_id` стоит в самом обновлении, и чужая строка просто не попадает в него. Ответ одинаков для чужого и несуществующего id и не выдаёт, есть ли такое уведомление.
   - Строки: `apps/api/src/notifications/routes.ts:242-251`
2. Задачу перенесли с 10:00 на 10:30, напоминание о 10:00 уже было. Придёт ли новое и почему не придёт третье?
   - Ответ: придёт: в уникальности участвует `task_start_at`, а у нового начала он другой. Третье о 10:30 отсечёт `on conflict … do nothing`.
   - Строки: `apps/api/src/notifications/reminders.ts:35-57`
3. Почему по ключу API уведомление удаляется каскадом, а не обнуляется?
   - Ответ: у «призначили» автор обязателен (ровно один из двух), обнулённый ключ нарушил бы проверку формы; каскад нужен, чтобы `pnpm seed --reset` мог удалить тестовые ключи.
   - Строки: `packages/db/migrations/0038_notifications.ts:82-87`

## 11. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] apps/web/src/layout/notifications-bell.css:50-57 — подпись «Нагадувати за» переносится на две строки (поле выбора забирает ширину); вопрос: время уведомления в поясе браузера, начало задачи — в поясе проекта
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 88160

Code: `apps/web/src/layout/notifications-bell.css:50-57` · key lines: 50

```css
.notifications__head,
.notifications__settings {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding: var(--s-1) var(--s-1) var(--s-2);
}
```
