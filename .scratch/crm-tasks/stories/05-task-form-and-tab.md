# Code story — crm-tasks 05: Форма задачи: окно и вкладка «Задача» в карточке, календарь дня справа

Kind: pr · Epic: crm-tasks · Ticket: 05 · PR: - · Language: ru

## 1. Что было не так

API задач (`/v1/tasks`, тикет 04) уже в `main`, но в клиенте задачу поставить негде: во вкладке «Задача» ленты карточки стояла заглушка `composer.taskStub`, окна задачи и календаря дня не было. Следующие тикеты эпика (06 «Фокус», 07 метка, 08 «следующая задача», 09 список, 10 календарь, 11 колокольчик) открывают окно `TaskDialog`, отмечают «виконано» через `useCompleteTask` и рисуют день колонкой `DayColumn` — всё это даёт этот тикет.
- Требование: [Что сделать](../issues/05-task-form-and-tab.md#что-сделать), [Экраны](../spec.md#экраны)

## 2. Задача на день уходит с пустым временем, а не 00:00

Code: `apps/web/src/components/task-form/task-draft.ts:116-133` · key lines: 117, 123
```ts
export function toInput(draft: TaskDraft): TaskInput {
  const startTime = draft.startTime === '' ? null : draft.startTime
  return {
    typeId: draft.typeId,
    subject: textOrNull(draft.subject),
    startDate: draft.startDate,
    startTime,
    endDate: draft.endDate === '' ? draft.startDate : draft.endDate,
    endTime: startTime !== null && draft.endTime !== '' ? draft.endTime : null,
    priority: draft.priority === '' ? null : draft.priority,
    busy: draft.busy,
    note: textOrNull(draft.note),
    ownerId: draft.ownerId,
    dealId: draft.deal?.id ?? null,
    organizationId: draft.organization?.id ?? null,
    contactIds: draft.contacts.map((contact) => contact.id),
  }
}
```
- Что делает: переводит черновик формы в тело `POST /v1/tasks`. Пустое время начала — `null` (задача на день), время конца уходит только вместе с временем начала, пустая тема — `null` (API подставит название типа).
- Почему здесь: тикет называет `components/task-form/**`; правило «без времени — задача на день» и «`endTime` только вместе с `startTime`» записаны в спецификации и в схеме API (`apps/api/src/tasks/openapi.ts`).
- Без него: задача на день превратилась бы в задачу на 00:00 — в календаре она встала бы в начало сетки, а не строкой сверху, и стала бы просроченной с первой минуты дня.
- Требование: [Done when](../issues/05-task-form-and-tab.md#done-when), пункты 1 и 5
- Риски и пробелы test-ов: мутант `null` → `'00:00'` проверен один раз, тест задачи на день красный (записано в «Результат» тикета).

## 3. «Тривалість» двигает конец, считая время «наивным»

Code: `apps/web/src/components/task-form/task-draft.ts:68-73` · key lines: 71, 72
```ts
export function withDuration(draft: TaskDraft, minutes: number): TaskDraft {
  const start = toMinutes(draft.startDate, draft.startTime)
  if (start === null || draft.startTime === '') return draft
  const end = fromMinutes(start + minutes)
  return { ...draft, endDate: end.date, endTime: end.time }
}
```
- Что делает: конец задачи = начало + выбранная длительность; если конец уходит за полночь, меняется и дата конца. Минуты считаются через `Date.UTC`, без часового пояса браузера.
- Почему здесь: спецификация решила, что длительность не хранится, а «в форме поле «тривалість» пересчитывает конец» (раздел «Решено без владельца — подтвердить»). Время в API — в часовом поясе проекта; почему не пересчитывать его в пояс браузера — из диффа: иначе переход на летнее время сдвигал бы конец на час.
- Без него: выбор длительности ничего бы не менял, и задачу на 23:30–00:30 нельзя было бы поставить без ручной правки даты конца.
- Требование: [Done when](../issues/05-task-form-and-tab.md#done-when), пункт 1
- Риски и пробелы test-ов: тест проверяет 10:00 + 60, перенос начала на 23:30 с той же длительностью и 23:30 + 90 → 01:00 следующего дня. Перевод на летнее время отдельно не тестируется.

## 4. Сохранение: создать или изменить, затем «виконано» — через хук

Code: `apps/web/src/components/task-form/task-form.tsx:143-162` · key lines: 147, 148, 153, 156, 157, 159
```tsx
    mutationFn: async (value: TaskDraft) => {
      const input = toInput(value)
      let saved: Task
      if (stored) {
        const change = changedFields(inputOf(stored), input)
        saved =
          Object.keys(change).length > 0 ? await api.update(projectId, stored.id, change) : stored
      } else {
        saved = await api.create(projectId, input)
      }
      setStored(saved)
      const result = value.result === '' ? null : value.result
      if (value.done && (saved.doneAt === null || saved.result !== result)) {
        saved = await complete.mutateAsync({ taskId: saved.id, result })
      } else if (!value.done && saved.doneAt !== null) {
        saved = await api.reopen(projectId, saved.id)
      }
      setStored(saved)
      return saved
    },
```
- Что делает: новая задача — `POST`, существующая — `PATCH` только с изменёнными полями. Галочка «Позначити як виконане» с «Результат» закрывает задачу через `useCompleteTask`, снятая галочка — `reopen`. Созданная задача запоминается в `stored` сразу после ответа.
- Почему здесь: тикет требует, чтобы отметка «виконано» во всех местах шла через один хук `useCompleteTask` (его окно «следующая задача» добавит тикет 08). PATCH только изменённых полей и запоминание созданной задачи — решение из диффа, причина в тикете не записана: повтор после отказа «виконано» не создаёт вторую такую же задачу, а PATCH без `ownerId` не превращается в «передачу» задачи.
- Без него: форма отправляла бы «виконано» мимо хука, и окно тикета 08 не появлялось бы после формы.
- Требование: [Что сделать](../issues/05-task-form-and-tab.md#что-сделать), пункт 2; [Done when](../issues/05-task-form-and-tab.md#done-when), пункт 1
- Риски и пробелы test-ов: ветка «создано, но `complete` отказал, затем повтор» тестом не покрыта. Тесты окна проверяют PATCH только с темой и `reopen` без PATCH.

## 5. День ответственного перечитывается по ответственному и дате

Code: `apps/web/src/components/task-form/task-form.tsx:438-442` · key lines: 439, 440
```tsx
  const day = useQuery({
    queryKey: tasksQueryKey(projectId, 'day', draft.ownerId, date),
    queryFn: () => api.list(projectId, { from: date, to: date, owner: draft.ownerId, done: 'all' }),
    enabled: /^\d{4}-\d{2}-\d{2}$/.test(date),
  })
```
- Что делает: календарь справа берёт задачи ответственного, чей период задевает дату начала задачи формы (`GET /v1/tasks?from&to&owner&done=all`). Ответственный и дата входят в ключ кэша: смена любого из них — новый запрос.
- Почему здесь: тикет — «смена ответственного или даты перечитывает день». Отбор по периоду и `owner` — параметры списка API тикета 04.
- Без него: после смены ответственного справа остался бы чужой день.
- Требование: [Done when](../issues/05-task-form-and-tab.md#done-when), пункт 3
- Риски и пробелы test-ов: мутант без `ownerId` в ключе красит тест смены ответственного; тест смены даты добавлен по ранней проверке. Охват задач держит сервер: задачи ответственного вне охвата чтения в день не попадут.

## 6. Колонка дня: без времени и на несколько дней — сверху

Code: `apps/web/src/components/task-calendar/day-column.tsx:44-47` · key lines: 46
```tsx
/** Без времени или на несколько дней — строкой сверху дня. */
function isAllDay(task: DayColumnTask): boolean {
  return task.startTime === null || task.startDate !== task.endDate
}
```
- Что делает: делит задачи дня на строку «Без часу» над сеткой и блоки на сетке часов по длительности. Задача формы подсвечена (`aria-current`), сохранённая копия изменяемой задачи заменяется черновиком.
- Почему здесь: тикет называет файл `task-calendar/day-column.tsx` — его же возьмёт календарь тикета 10, где правило «задачи без времени и на несколько дней — строкой сверху дня» записано дословно.
- Без него: задача на несколько дней легла бы блоком на сетку одного дня с неверной высотой.
- Требование: [Done when](../issues/05-task-form-and-tab.md#done-when), пункт 3
- Риски и пробелы test-ов: положение блоков на сетке (проценты `top` и `height`) тестами не проверяется — только порядок и списки.

## 7. Отказ 403 — понятным текстом по полю отказа

Code: `apps/web/src/components/task-form/task-errors.ts:25-29` · key lines: 26, 27
```ts
    if (error.status === 403) {
      if (error.path === 'ownerId') return t('errors.ownerDenied')
      if (error.path === 'dealId') return t('errors.dealDenied')
      return t('errors.denied')
    }
```
- Что делает: отказ за охватом показывается в форме текстом на языке интерфейса: ответственный вне охвата записи задач, сделка вне охвата сделок или просто нет права. Код ответа и `PERMISSION_DENIED` в текст не попадают.
- Почему здесь: тикет требует «ошибка API (`403` за охватом) показана в форме понятным текстом uk/ru»; различать по `details.path` позволяет API тикета 04 (`apps/api/src/tasks/tasks.ts`).
- Без него: пользователь видел бы общий «не удалось сохранить» и не понял бы, что выбрать другого ответственного.
- Требование: [Done when](../issues/05-task-form-and-tab.md#done-when), пункт 4
- Риски и пробелы test-ов: тексты кодов 404 и 422 (`OWNER_NOT_MEMBER`, `TASK_TYPE_ARCHIVED`, `CONTACT_NOT_FOUND`) тестами не проверяются.

## 8. Вкладка «Задача» вместо заглушки

Code: `apps/web/src/components/timeline/timeline.tsx:124-145` · key lines: 138, 140
```tsx
/** Вкладка «Задача»: форма задачи к этой записи; после сохранения — снова пустая. */
function TaskTab({
  projectId,
  entity,
  id,
  currentUserId,
  onAdded,
}: TimelineProps & { onAdded: () => void }) {
  const [round, setRound] = useState(0)
  return (
    <TaskForm
      key={round}
      projectId={projectId}
      currentUserId={currentUserId}
      anchor={{ entity, id }}
      onSaved={() => {
        setRound((value) => value + 1)
        onAdded()
      }}
    />
  )
}
```
- Что делает: во вкладке «Задача» ленты — форма задачи к записи ленты (сделка, контакт или организация); из сделки форма сама подставляет её основной контакт и организацию. После сохранения форма пересоздаётся пустой, лента перечитывается.
- Почему здесь: тикет — «вкладка «Задача» в ленте карточки вместо заглушки `composer.taskStub` (`timeline.tsx:113-119`)». Клиент задач берётся из контекста `TasksApiProvider`, а не пропсом ленты: карточки сделки, контакта и организации тикет не правит (их файлы не в его списке), а окно задачи откроют и другие места.
- Без него: менеджер не мог бы поставить задачу из карточки.
- Требование: [Что сделать](../issues/05-task-form-and-tab.md#что-сделать), пункт 4; [Done when](../issues/05-task-form-and-tab.md#done-when), пункты 2 и 4
- Риски и пробелы test-ов: тест карточки сделки целиком с открытой вкладкой не написан — вкладку проверяет тест ленты с подменным клиентом.

## 9. Что сознательно не меняли

- Значок типа `TaskTypeIcon` форма импортирует из экрана настроек `apps/web/src/routes/settings/task-types-page.tsx`: файл не в списке тикета, перенос в `components/` — отдельным тикетом (решение ранней проверки).
- Карточки сделки, контакта и организации не тронуты: «Фокус» и задачи в истории — тикет 06.
- Время задач — в часовом поясе проекта, как в API; дата по умолчанию — «сегодня» по часам браузера.

## 10. Как проверено

`pnpm vitest run apps/web/src/components/task-form apps/web/src/components/task-calendar apps/web/src/components/timeline apps/web/src/i18n` — exit 0, 38 тестов. Мутанты (длительность, «виконано», архивный тип, подстановка из сделки, строка «без часу», ключ дня без ответственного, текст 403 по `ownerId`, задача на день с 00:00) — каждый красит свой тест. `gate fast` (lint и typecheck) — exit 0. `pnpm verify` — exit 0, 1755 тестов.

## Проверить себя

1. Менеджер отметил «виконано», задача создалась, но `complete` ответил отказом; он жмёт «Зберегти» ещё раз. Сколько задач будет в базе и почему?
   - Ответ: одна: созданная задача сохранена в `stored` сразу после `create`, и повтор идёт веткой изменения и `complete`, а не новым `create`.
   - Строки: `apps/web/src/components/task-form/task-form.tsx:146-153`
2. Почему смена ответственного в форме приводит к новому запросу дня, хотя никто не вызывает `refetch`?
   - Ответ: ответственный входит в ключ запроса дня; новый ключ — новый запрос TanStack Query.
   - Строки: `apps/web/src/components/task-form/task-form.tsx:439`
3. Задача с 10:00 10 декабря по 18:00 12 декабря: где её покажет колонка дня 11 декабря?
   - Ответ: строкой «Без часу» сверху: даты начала и конца разные, такая задача не ложится на сетку часов.
   - Строки: `apps/web/src/components/task-calendar/day-column.tsx:46`

## 11. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] apps/web/src/components/timeline/timeline.css:31 — селектор .timeline__stub больше не используется. [low] .scratch/crm-tasks/stories/05-task-form-and-tab.md:2 — в шапке Code story «PR: -», а PR #111 открыт. [low] apps/web/src/components/task-calendar/day-column.tsx:46 — задача через полночь (23:30–01:00) попадает в строку «Без часу», а не на сетку; поведение заявленное (тикет 10 записал его так же), подтвердить у владельца.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 116949
>
> could not verify: стенд с настоящим API и базой не поднимался — скриншоты сняты с подменным API; спецификация дизайна docs/design/actum-design-system.md построчно со снимками не сверялась

Code: `apps/web/src/components/timeline/timeline.css:31-31` · key lines: 31

```css
.timeline__stub,
```

Code: `.scratch/crm-tasks/stories/05-task-form-and-tab.md:2-2` · key lines: 2

```md

```

Code: `apps/web/src/components/task-calendar/day-column.tsx:46-46` · key lines: 46

```tsx
  return task.startTime === null || task.startDate !== task.endDate
```
