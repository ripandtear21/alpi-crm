# Code story — crm-tasks 20: Выключатель и свой срок у окна следующей задачи

Kind: pr · Epic: crm-tasks · Ticket: 20 · PR: - · Language: ru

## 1. Что было не так

После каждой выполненной задачи открывалось окно «Запланувати наступну задачу» со сроком на следующий рабочий день. Выключить его или поставить другой срок было нельзя.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)

## 2. Где лежит настройка

Code: `packages/db/migrations/0091_next_task_window.ts:14-23` · key lines: 17, 18, 19, 22
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table user_preference
      add column next_task_prompt boolean not null default true,
      add column next_task_days integer not null default 1,
      add constraint user_preference_next_task_days_range check (next_task_days between 0 and 30)
  `.execute(db)
  await sql`
    grant insert (next_task_prompt, next_task_days), update (next_task_prompt, next_task_days)
      on user_preference to alpi_app
```
- Что делает: добавляет в личные настройки два столбца — показывать ли окно и через сколько рабочих дней срок. Умолчания повторяют прежнее поведение.
- Почему здесь: пункт 2 тикета — настройка одна на все проекты. Таблица напоминаний, рядом с которой её просил тикет, своя в каждом проекте. Таблица `user_preference` — на человека, следующим сюда придёт часовой пояс.
- Без него: выключив окно в одном проекте, человек видел бы его в другом.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)
- Риски и пробелы test-ов: своя ли строка, решает условие в API, а не база: у таблицы нет политики по строкам, как и раньше. На это есть test в `apps/api/src/preferences/preferences.test.ts`.

## 3. Настройку спрашивают заново

Code: `apps/web/src/format/format-provider.tsx:258-275` · key lines: 260, 262, 273
```tsx
  const latestNextTask = useCallback(async (): Promise<NextTaskPreferences> => {
    const before = stored.current
    const answer = api && (await within(api.get(projectId), LATEST_TIMEOUT_MS))
    // Пока ждали, здесь сохранили своё: ответ мог прочитать настройки до записи.
    const fresh = answer && stored.current === before ? nextTaskOf(answer) : undefined
    if (fresh) {
      queryClient.setQueriesData<UserPreferences>(
        { queryKey: ['preferences', userId] },
        (old) => old && { ...old, ...fresh },
      )
    }
    const { userId: chooser, chosen } = choiceNow.current
    return {
      ...NEXT_TASK_DEFAULTS,
      ...(fresh ?? nextTaskOf(queryClient.getQueryData<UserPreferences>(queryKey))),
      ...(chooser === userId ? nextTaskOf(chosen) : {}),
    }
  }, [api, userId, projectId, queryClient, queryKey])
```
- Что делает: спрашивает у сервера обе настройки, кладёт их в кэш всех проектов и отдаёт ответ. Ответ, прочитанный до сохранения в этом окне, отбрасывает. Не сохранённый ещё выбор главнее ответа.
- Почему здесь: пункт 2 тикета — действует на следующем же выполнении и на всех устройствах. Остальные личные настройки браузер спрашивает один раз при загрузке.
- Без него: выключив окно на телефоне, человек видел бы его на компьютере до перезагрузки.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)
- Риски и пробелы test-ов: окно ждёт один запрос, не дольше 3 секунд. Скорость на настоящем сервере не измерялась.

## 4. Сохранённое и ответы вразнобой

Code: `apps/web/src/format/format-provider.tsx:230-250` · key lines: 234, 237, 247
```tsx
        async (answer) => {
          // Окно следующей задачи берём из ответа, только если позже его поля не меняли: ответы
          // двух PUT могут прийти в обратном порядке. Иначе — то, что уже в кэше.
          const cached = queryClient.getQueryData<UserPreferences>(queryKey)
          const own = fields.filter((field) => lastSave.current.get(field) === id)
          const saved: UserPreferences = {
            ...answer,
            ...nextTaskOf(cached),
            ...Object.fromEntries(own.map((field) => [field, answer[field]])),
          }
          if (own.length > 0) stored.current += 1
          await storeSaved(queryClient, userId, queryKey, change, saved)
          // Сохранено — дальше главнее сервер: поле могут изменить на другом устройстве.
          const now = choiceNow.current
          const confirmed = own.filter((field) => lastSave.current.get(field) === id)
          if (confirmed.length > 0 && now.userId === userId) {
            const chosen = { ...now.chosen }
            for (const field of confirmed) delete chosen[field]
            choose({ userId, chosen })
          }
          return true
```
- Что делает: берёт из ответа только те поля окна, которые позже не меняли. Сохранённое поле убирает из выбора этого окна.
- Почему здесь: выбор в окне главнее сервера и держится до перезагрузки. Для языка так и осталось, а для окна следующей задачи это спрятало бы изменение с другого устройства.
- Без него: два быстрых изменения срока при ответах в обратном порядке вернули бы первое.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)
- Риски и пробелы test-ов: порядок, в котором сервер записал два быстрых изменения, не проверяется, как и раньше у форматов.

## 5. Показывать ли окно

Code: `apps/web/src/components/task-form/next-task-prompt.tsx:39-52` · key lines: 45, 47, 48
```tsx
  const latestNextTask = useLatestNextTask()
  // Два «виконано» подряд: окно — для последнего, в каком бы порядке ни ответил сервер.
  const lastTurn = useRef(0)
  const offerNext = useCallback(
    async (projectId: string, task: Task) => {
      if (!hasLinks(task)) return
      lastTurn.current += 1
      const turn = lastTurn.current
      const { nextTaskPrompt, nextTaskDays } = await latestNextTask()
      if (nextTaskPrompt && turn === lastTurn.current) {
        setOffer({ projectId, task, days: nextTaskDays })
      }
    },
    [latestNextTask],
```
- Что делает: после «виконано» ждёт настройку и открывает окно со сроком из неё. Если за это время выполнили ещё одну задачу, окно только у последней.
- Почему здесь: через этот обработчик идут все места, где отмечают «виконано», поэтому условие одно.
- Без него: условие пришлось бы повторить в форме, «Фокусе», метке и списке, и новое место его бы забыло.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)
- Риски и пробелы test-ов: пять мест проверены в `next-task-places.test.tsx`; колокольчик и «Додати» отдельно не проверены, у них та же форма.

## 6. Введённое не теряется

Code: `apps/web/src/components/task-form/next-task-prompt.tsx:68-84` · key lines: 80
```tsx
  const edited = useRef(false)
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('next.title')}
      className="task-dialog"
      footer={
        <TurnOff
          // Начатую задачу выключение окна не выбрасывает: окно остаётся до «Зберегти» и
          // «Пропустити».
          onSaved={() => {
            if (!edited.current) onClose()
          }}
        />
      }
    >
```
- Что делает: после «Більше не показувати» закрывает окно, только если в форме ничего не ввели. Проверка идёт после ответа сервера, поэтому ввод во время сохранения тоже считается.
- Почему здесь: пункт 3 тикета. О вводе сообщает сама форма, свойством `onEdited`.
- Без него: человек, который начал задачу и выключил окно, потерял бы набранное.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)
- Риски и пробелы test-ов: исправленное обратно считается вводом, окно тогда остаётся.

## 7. Что сознательно не меняли

- Окно само задачу не создаёт. Массовые действия и задачи из API его не касаются.
- Настройки напоминаний, их значения и адреса API.
- «Сегодня» по часам компьютера: это crm-build/34.

## 8. Как проверено

- Прогон `51679843741` на коде `32212db7`: 159 файлов test-ов, 3059 из 3059; проверка типов — exit 0.
- `next-task-places.test.tsx` — пять мест с «виконано», в каждом окно включено и выключено.
- `next-task-prompt.test.tsx` — сроки 0, 1 и 5 через выходные, изменение на другом устройстве, введённое в окне, отказ сервера.
- `preferences.test.ts` — одна настройка на все проекты, чужую не видно и не изменить; `next-task-window.test.ts` — миграция вперёд и назад.
- 36 намеренных поломок, каждую ловит test.
- 12 снимков на выдуманных данных: `.scratch/crm-tasks/evidence/20-*`.
- Lint того прогона нашёл одну ошибку в test-е. Она исправлена, проверяет её CI этого PR.
- Не проверено: окно с настоящим сервером в браузере, кроме e2e в CI.

## Проверить себя

1. Окно выключили на телефоне. Почему на компьютере, где страница открыта с утра, оно больше не появится?
   - Ответ: при каждом «виконано» браузер спрашивает настройку у сервера заново и только потом решает.
   - Строки: `apps/web/src/components/task-form/next-task-prompt.tsx:45-48`
2. Человек изменил срок, пока ответ с прежним сроком ещё в пути. Какой срок подставится?
   - Ответ: новый. Ответ, прочитанный до записи, отбрасывается, а пока запись не подтверждена, главнее выбор этого окна.
   - Строки: `apps/web/src/format/format-provider.tsx:260-273`
3. Нажали «Більше не показувати» и сразу начали печатать тему. Закроется ли окно, когда сервер ответит?
   - Ответ: нет. Ввод проверяется после ответа, и окно остаётся.
   - Строки: `apps/web/src/components/task-form/next-task-prompt.tsx:80-80`
