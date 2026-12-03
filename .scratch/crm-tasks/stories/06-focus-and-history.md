# Code story — crm-tasks 06: Блок «Фокус» в карточке и выполненные задачи в истории

Kind: pr · Epic: crm-tasks · Ticket: 06 · PR: - · Language: ru

## 1. Что было не так

Задачи можно ставить из вкладки «Задача» и окна (тикет 05), но на карточке их не видно: над историей сделки стояла заглушка «Фокус» с текстом «тут буде наступна задача», у контакта и организации блока не было совсем. Выполненные задачи пропадали бесследно: лента записи знала только изменения, заметки и файлы (`TIMELINE_KINDS = ['change', 'note', 'file']`), а `?type=task` отвечал 400.
- Требование: [Что сделать](../issues/06-focus-and-history.md#что-сделать), [Экраны](../spec.md#экраны)

## 2. Ветка `task` ленты: выполненные и удалённые задачи записи, только в охвате

Code: `apps/api/src/timeline/timeline.ts:198-219` · key lines: 202, 203, 204, 206, 208, 209, 217, 218
```ts
    case 'task': {
      // Выполненные и удалённые задачи записи в охвате чтения задач (тикет crm-tasks/06): одна
      // строка на задачу — удалённая показывается удалением (время и автор), иначе выполнением.
      // Задачи вне охвата и без права «задачи: смотреть» — taskReadPredicate (tasks/scope.ts).
      const linked =
        type === 'contact'
          ? sql`exists (select 1 from task_contact tc where tc.task_id = tk.id and tc.contact_id = ${id})`
          : sql`${sql.ref(`tk.${ENTITY_COLUMN[type]}`)} = ${id}`
      const inScope = taskScope ? taskReadPredicate(taskScope, sql.ref('tk.owner_id')) : sql`false`
      return sql`
        select 'task'::text as kind, tk.id, coalesce(tk.deleted_at, tk.done_at) as occurred_at,
          case when tk.deleted_at is null then tk.done_by else tk.deleted_by end as actor_id,
          case when tk.deleted_at is null then null::uuid else tk.deleted_by_api_key_id end
            as actor_api_key_id,
          null::text as field, null::jsonb as before, null::jsonb as after, null::text as text,
          null::timestamptz as updated_at, null::text as name, null::text as content_type,
          null::bigint as size, null::uuid as merged_deal_id, null::uuid as operation_id
        from task tk
        where ${linked}
          and (tk.done_at is not null or tk.deleted_at is not null)
          and ${inScope}`
    }
```
- Что делает: добавляет к `union all` ленты задачи записи — сделки по `deal_id`, организации по `organization_id`, контакта через людей задачи (`task_contact`). Берёт только выполненные или удалённые в корзину и только те, что роль видит по охвату задач. Время и автор строки — удаления, если задача в корзине, иначе выполнения.
- Почему здесь: тикет просит «новую ветку в `timelineRows` и `'task'` в `TIMELINE_KINDS`» (`apps/api/src/timeline/**` в списке файлов); бриф требует брать охват только из `apps/api/src/tasks/scope.ts` (тикет 03). Почему удалённая задача — одна строка «удалена», а не две (выполнение и удаление), не записано в тикете: так решено здесь, чтобы у строки ленты оставался один `id` (по нему ключ строки экрана и курсор).
- Без него: история не показала бы задачи вовсе; без `inScope` менеджер с охватом «свои» увидел бы в ленте своей сделки темы и результаты чужих задач, а роль без права «задачи: смотреть» — все задачи.
- Требование: [Done when](../issues/06-focus-and-history.md#done-when), пункты 1 и 4; [Права](../spec.md#права-тикет-03)
- Риски и пробелы test-ов: два мутанта (`inScope` = `true`; `ownerInScope` без проверки права) красят тест охвата — записано в «Результат» тикета. Задача, выполненная ключом API, приходит без автора (`done_by` пуст, ключа выполнения в таблице нет) и показывается от имени «Система».

## 3. Поля задачи — одним соединением снаружи объединения

Code: `apps/api/src/timeline/timeline.ts:315-333` · key lines: 318, 321, 332, 333
```ts
  const { rows } = await sql<TimelineRow>`
    select t.*, coalesce(u.name, k.name) as actor_name,
      o.kind as operation_kind, o.undo_of_id, uj.action as undo_of_action,
      tk.subject as task_subject, tt.name as task_type_name, tt.icon as task_type_icon,
      to_char(tk.start_date, 'YYYY-MM-DD') as task_start_date,
      to_char(tk.start_time, 'HH24:MI') as task_start_time, tk.done_at as task_done_at,
      tk.result as task_result, tk.deleted_at is not null as task_deleted,
      to_char(t.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
    from (${sql.join(
      kinds.map((kind) => branch(kind, type, entity.value.id, customFields, mergedIds, taskScope)),
      sql` union all `,
    )}) t
    left join "user" u on u.id = t.actor_id
    left join api_key k on k.id = t.actor_api_key_id
    left join history_operation o on o.id = t.operation_id
    left join history_operation uo on uo.id = o.undo_of_id
    left join bulk_job uj on uj.id = uo.bulk_job_id
    left join task tk on t.kind = 'task' and tk.id = t.id
    left join task_type tt on tt.id = tk.type_id
```
- Что делает: тема, тип со значком, начало, время выполнения, результат и признак корзины берутся соединением `task` и `task_type` только для строк вида `task`; ветки изменений, заметок и файлов не получают новых пустых столбцов. Дата и время читаются текстом (`to_char`), как в `tasks/store.ts`.
- Почему здесь: комментарий к `branch` требует одинаковых столбцов во всех ветках объединения; соединение снаружи сохраняет этот набор прежним. Почему даты текстом — записано в `apps/api/src/tasks/store.ts`: иначе драйвер сдвинет их часовым поясом процесса.
- Без него: в ответе была бы строка `task` без темы, типа и результата — экрану нечего показать.
- Требование: [Что сделать](../issues/06-focus-and-history.md#что-сделать), пункт 2
- Риски и пробелы test-ов: соединение читает `task` без условия охвата, но только по `id` строк, которые ветка `task` уже отобрала с охватом; отдельного теста на это нет.

## 4. «Фокус» читает открытые задачи записи под ключом ленты

Code: `apps/web/src/components/timeline/focus.tsx:89-104` · key lines: 90, 91, 96, 98
```tsx
  const open = useQuery({
    queryKey: [...root, 'focus'],
    queryFn: () => api.openTasks(projectId, entity, id),
  })
  const hasTasks = (open.data?.length ?? 0) > 0
  // Типы — тем же ключом, что форма задачи: один запрос на проект.
  const types = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => tasksApi.types(projectId),
    enabled: hasTasks,
  })
  const owners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners', 'filter'),
    queryFn: () => api.taskOwners(projectId),
    enabled: hasTasks,
  })
```
- Что делает: берёт невыполненные задачи записи из `/v1/tasks?deal|contact|organization=…&done=false` (API отдаёт их по времени начала и уже в охвате чтения), типы — клиентом задач тикета 05, имена ответственных — `/v1/tasks/owners?for=filter`. Ключ «Фокуса» лежит под корнем ленты записи, поэтому «виконано» (`useCompleteTask` сбрасывает `projectQueryKey(projectId, 'timeline')`), сохранение формы и удаление перечитывают «Фокус» вместе с историей.
- Почему здесь: тикет называет `apps/web/src/components/timeline/focus.tsx`; ранняя проверка приняла чтение задач через `TimelineApi` и попросила брать типы через `useTasksApi().types`, без своего метода. Почему ответственные — `for=filter`: в `GET /v1/tasks/owners` это охват чтения задач (spec, «API и события»), а видимые задачи — именно его.
- Без него: после «виконано» задача оставалась бы в «Фокусе», пока карточку не откроют заново; типы грузились бы вторым запросом с другим ключом.
- Требование: [Done when](../issues/06-focus-and-history.md#done-when), пункты 2 и 3
- Риски и пробелы test-ов: тесты идут на подменных клиентах; адреса настоящего клиента проверяет `timeline-api.test.ts` подменным `fetch`. Стенд с настоящим API не поднимался.

## 5. Просрочено и сегодня — по часам браузера

Code: `apps/web/src/components/timeline/focus.tsx:49-61` · key lines: 54, 55, 58, 59, 60
```tsx
export function taskDue(
  task: Pick<Task, 'startDate' | 'endDate' | 'startTime' | 'endTime'>,
  now = new Date(),
): Due {
  const today = todayIso(now)
  const end = task.endTime ?? task.startTime
  const overdue =
    end === null
      ? task.endDate < today
      : `${task.endDate}T${end}` < `${today}T${pad(now.getHours())}:${pad(now.getMinutes())}`
  if (overdue) return 'overdue'
  return task.startDate <= today ? 'today' : 'future'
}
```
- Что делает: просрочена — конец прошёл (время конца, нет его — время начала; задача на день — со следующего дня после даты конца), как фильтр `overdue` API в `apps/api/src/tasks/list.ts`; сегодня — уже началась и не просрочена. Срок попадает в разметку атрибутом `data-due` и классом `focus__when--…`; цвет даёт CSS (шаг 6).
- Почему здесь: тикет просит «просроченные красным, сегодняшние зелёным»; правило «сегодня — время ещё не прошло или задача на день» записано в spec («Решено без владельца — подтвердить», метка).
- Без него: даты в «Фокусе» не отличались бы, и просроченный звонок не бросался бы в глаза.
- Требование: [Что сделать](../issues/06-focus-and-history.md#что-сделать), пункт 1
- Риски и пробелы test-ов: «сейчас» — по часам браузера, а spec требует часовой пояс проекта; клиент его не знает (комментарий `shortcut:` в коде). Если пояс браузера и проекта разные, граница дня сдвигается. Мутант с обратным условием `overdue` красит тест.

## 6. Красный и зелёный — токенами текста, а не `--*-ink`

Code: `apps/web/src/components/timeline/timeline.css:245-251` · key lines: 246, 250
```css
.focus__when--overdue {
  color: var(--danger);
}

.focus__when--today {
  color: var(--win);
}
```
- Что делает: просроченная дата — `--danger`, сегодняшняя — `--win`; подпись «Видалено» в истории (`.timeline__task-state--deleted`) — тоже `--danger`. Это цвета, которые читаются на обычном фоне карточки в обеих темах.
- Почему здесь: проверка PR #113 (round 1) нашла, что первая версия красила эти подписи `--danger-ink` и `--win-ink`. В `apps/web/src/styles/tokens.css` это цвет текста поверх красной или зелёной заливки (белый в светлой теме, почти чёрный в тёмной); без заливки дата и «Видалено» были невидимы.
- Без него: «просрочено» и «сегодня» терялись бы именно там, где их должно быть лучше всего видно.
- Требование: [Что сделать](../issues/06-focus-and-history.md#что-сделать), пункт 1 («просроченные красным, сегодняшние зелёным»)
- Риски и пробелы test-ов: `timeline-css.test.ts` читает `timeline.css` с диска и падает, если правило без своей заливки красит текст токеном `--*-ink`, и проверяет токены трёх правил; мутанты «вернуть `--danger-ink` / `--win-ink`» в каждом из трёх правил красят тест. Контраст `--danger` и `--win` на фоне карточки числом не проверяется, а снимки экрана не снимались.

## 7. «Фокус» на трёх карточках

Code: `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx:304-313` · key lines: 305, 308, 311
```tsx
            focus={
              <Focus
                api={timeline}
                projectId={projectId}
                entity="contacts"
                id={contactId}
                currentUserId={user.id}
                permissions={access.data.permissions}
              />
            }
```
- Что делает: передаёт блок в проп `focus` ленты (место между панелью ввода и историей уже было в `Timeline`). Так же подключены карточка сделки (вместо заглушки) и организации. Без права «задачи: смотреть» блок не рисуется; галочка, окно изменения и меню «Видалити» — по праву роли на задачи.
- Почему здесь: тикет называет три страницы карточек; «Фокус» у контакта и организации — решение spec «как в Pipedrive».
- Без него: блок был бы только компонентом без места на экране.
- Требование: [Done when](../issues/06-focus-and-history.md#done-when), пункт 3
- Риски и пробелы test-ов: охват записи задач «команда» клиент не проверяет (состава команд он не знает) — кнопки видны, лишнее отклонит сервер ответом 403, как у сделок (`deal-rights.ts`).

## 8. Что сознательно не меняли

- Ключи заглушки `focus.title` и `focus.next` в `apps/web/src/locales/{uk,ru}/deal-card.json` и стили `.deal-card__focus` в `deal-card.css` больше не используются, но файлы не в списке тикета — остались.
- Клиент задач `components/task-form/**` (тикеты 04 и 05) не тронут: «Фокус» берёт из него `useCompleteTask`, `TaskDialog` и типы; список по записи, ответственные «для фильтра» и удаление — в `TimelineApi`.
- Удалённая задача в истории — одна строка «Видалено»; отдельной строки о её выполнении нет.

## 9. Как проверено

`pnpm vitest run apps/api/src/timeline apps/web/src/components/timeline` — exit 0 (после правки цветов — и `timeline-css.test.ts`). Карточки: `pnpm vitest run` трёх файлов `*-card-page.test.tsx` — exit 0. Мутанты: охват ветки `task` (два вида), условие «выполнена или удалена», привязка к человеку, «просрочено», проверка права смотреть, меню удаления по праву, `done=false` клиента, `--danger-ink` / `--win-ink` в трёх правилах цвета — каждый красит свой тест. `gate fast` (lint и typecheck) — exit 0. `pnpm verify` — exit 1 из-за одного теста `apps/api/src/cli/seed.test.ts` (превышено время 180 с под нагрузкой полного прогона), этот тест отдельно — exit 0.

## Проверить себя

1. Менеджер с охватом задач «свои» открыл свою сделку, где коллега выполнил задачу. Что вернёт `GET /v1/deals/:id/timeline?type=task` и почему ответ не 404?
   - Ответ: пустой список: сделку он видит (охват сделок), а задачу коллеги отсекает `taskReadPredicate` в ветке `task`; охват задач не влияет на доступ к самой записи.
   - Строки: `apps/api/src/timeline/timeline.ts:206-218`
2. Почему после «виконано» в «Фокусе» задача исчезает, хотя `focus.tsx` сам ничего не сбрасывает?
   - Ответ: ключ запроса «Фокуса» лежит под корнем ленты записи, а `useCompleteTask` сбрасывает весь кэш лент проекта — «Фокус» и история перечитываются вместе.
   - Строки: `apps/web/src/components/timeline/focus.tsx:89-92`
3. Задача на день с датой конца вчера и задача сегодня в 09:00–09:30, а сейчас 10:00. Какой цвет у каждой?
   - Ответ: обе красные: у задачи на день прошла дата конца, у второй — время конца 09:30.
   - Строки: `apps/web/src/components/timeline/focus.tsx:54-59`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: тесты экрана «Фокуса» проверяют атрибут data-due, цвет даты — только тест CSS-токенов (timeline-css.test.ts); «просрочено/сегодня» в «Фокусе» считается по часам браузера, а не в поясе проекта; задача, выполненная ключом API, приходит в историю без автора (в task нет столбца ключа выполнения); ключи focus.* в deal-card.json и стили .deal-card__focus/.deal-card__stub остались неиспользуемыми
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 103062
