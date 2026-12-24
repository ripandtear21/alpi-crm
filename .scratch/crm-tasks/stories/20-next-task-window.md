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

Code: `apps/web/src/format/format-provider.tsx:269-288` · key lines: 271, 273, 286
```tsx
  const latestNextTask = useCallback(async (): Promise<NextTaskPreferences> => {
    const before = stored.current
    const answer = api && (await within(api.get(projectId), LATEST_TIMEOUT_MS))
    // Пока ждали, здесь сохранили своё: ответ мог прочитать настройки до записи.
    const fresh = answer && stored.current === before ? nextTaskOf(answer) : undefined
    if (answer && fresh) {
      // Первое чтение этого проекта не удалось — есть это: его и берём, если сервер замолчит.
      queryClient.setQueryData<UserPreferences>(queryKey, (old) => old ?? answer)
      queryClient.setQueriesData<UserPreferences>(
        { queryKey: ['preferences', userId] },
        (old) => old && { ...old, ...fresh },
      )
    }
    const { userId: chooser, chosen } = choiceNow.current
    return {
      ...NEXT_TASK_DEFAULTS,
      ...(fresh ?? nextTaskOf(lastRead(queryClient, userId))),
      ...(chooser === userId ? nextTaskOf(chosen) : {}),
    }
  }, [api, userId, projectId, queryClient, queryKey])
```
- Что делает: спрашивает у сервера обе настройки, кладёт их в кэш всех проектов и отдаёт ответ. Ответ, прочитанный до сохранения в этом окне, отбрасывает. Не сохранённый ещё выбор главнее ответа. Сервер молчит — берёт прочитанное последним в любом проекте этого человека.
- Почему здесь: пункт 2 тикета — действует на следующем же выполнении и на всех устройствах. Остальные личные настройки браузер спрашивает один раз при загрузке.
- Без него: выключив окно на телефоне, человек видел бы его на компьютере до перезагрузки.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)
- Риски и пробелы test-ов: окно ждёт один запрос, не дольше 3 секунд. Скорость на настоящем сервере не измерялась.

## 4. Сохранённое и ответы вразнобой

Code: `apps/web/src/format/format-provider.tsx:241-261` · key lines: 245, 248, 258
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

Code: `apps/web/src/components/task-form/next-task-prompt.tsx:42-58` · key lines: 48, 51, 53, 54
```tsx
  const latestNextTask = useLatestNextTask()
  // Два «виконано» подряд: окно — для последнего, в каком бы порядке ни ответил сервер.
  const lastTurn = useRef(0)
  const offerNext = useCallback(
    async (projectId: string, task: Task) => {
      if (!hasLinks(task)) return
      lastTurn.current += 1
      const turn = lastTurn.current
      const before = openDialogs()
      const { nextTaskPrompt, nextTaskDays } = await latestNextTask()
      // Пока ждали, человек открыл другое окно: поверх него своё не ставим.
      if (openDialogs().some((dialog) => !before.includes(dialog))) return
      if (nextTaskPrompt && turn === lastTurn.current) {
        setOffer({ projectId, task, days: nextTaskDays })
      }
    },
    [latestNextTask],
```
- Что делает: после «виконано» ждёт настройку и открывает окно со сроком из неё. Если за это время выполнили ещё одну задачу, окно только у последней. Если открыли другое окно, своё не ставит.
- Почему здесь: через этот обработчик идут все места, где отмечают «виконано», поэтому условие одно.
- Без него: условие пришлось бы повторить в форме, «Фокусе», метке и списке, и новое место его бы забыло.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)
- Риски и пробелы test-ов: пять мест проверены в `next-task-places.test.tsx`; колокольчик и «Додати» отдельно не проверены, у них та же форма.

## 6. Введённое не теряется

Code: `apps/web/src/components/task-form/next-task-prompt.tsx:74-90` · key lines: 86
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
          // Начатую задачу выключение окна не выбрасывает: окно остаётся, пока её не сохранят или
          // не нажмут «Пропустити». Отправленную — тоже: сервер может отказать.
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
- Риски и пробелы test-ов: исправленное обратно и отправка формы считаются вводом, окно тогда остаётся.

## 7. Перенос языка из Pipedrive

Code: `apps/api/src/pipedrive-sync/view-settings.ts:323-335` · key lines: 329, 330, 331, 332
```ts
    const written = await db
      .insertInto('user_preference')
      .values({ user_id: userId, ...locale })
      .onConflict((oc) =>
        oc
          .column('user_id')
          .doUpdateSet({ ...locale, updated_at: sql`now()` })
          .where('user_preference.language', 'is', null)
          .where('user_preference.date_format', '=', DEFAULT_DATE_FORMAT)
          .where('user_preference.time_format', '=', DEFAULT_TIME_FORMAT),
      )
      .returning('user_id')
      .executeTakeFirst()
```
- Что делает: пишет язык и форматы из Pipedrive и в уже существующую строку, если они там ещё по умолчанию.
- Почему здесь: раньше строка означала, что человек сам выбрал язык или формат. Теперь она появляется и от выключения окна.
- Без него: кто выключил окно до переноса, остался бы без своего языка и форматов.
- Требование: [Что сделать](../issues/20-next-task-window.md#что-сделать)
- Риски и пробелы test-ов: кто сам вернул всё к умолчаниям, неотличим от того, кто не выбирал. Повторный перенос вернёт ему значения из Pipedrive.

## 8. Что сознательно не меняли

- Окно само задачу не создаёт. Массовые действия и задачи из API его не касаются.
- Настройки напоминаний, их значения и адреса API.
- «Сегодня» по часам компьютера: это crm-build/34.

## 9. Как проверено

- Прогон `51682070072` на коде `0b448c57`: 161 файл test-ов, 3098 из 3098; lint и проверка типов — exit 0.
- `next-task-places.test.tsx` — пять мест с «виконано», в каждом окно включено и выключено.
- `next-task-prompt.test.tsx` — сроки 0, 1 и 5 через выходные, изменение на другом устройстве, введённое в окне, отказ сервера, другое окно на экране.
- `preferences.test.ts` — одна настройка на все проекты, чужую не видно и не изменить; `next-task-window.test.ts` — миграция вперёд и назад.
- `view-settings.test.ts` — перенос языка и форматов в строку, которая появилась от выключения окна.
- 46 намеренных поломок: 45 поймал этот прогон, последнюю — усиленный test в прогоне `51682696500`.
- 12 снимков на выдуманных данных: `.scratch/crm-tasks/evidence/20-*`.
- Не проверено: окно с настоящим сервером в браузере, кроме e2e в CI.

## Проверить себя

1. Окно выключили на телефоне. Почему на компьютере, где страница открыта с утра, оно больше не появится?
   - Ответ: при каждом «виконано» браузер спрашивает настройку у сервера заново и только потом решает.
   - Строки: `apps/web/src/components/task-form/next-task-prompt.tsx:48-54`
2. Человек изменил срок, пока ответ с прежним сроком ещё в пути. Какой срок подставится?
   - Ответ: новый. Ответ, прочитанный до записи, отбрасывается, а пока запись не подтверждена, главнее выбор этого окна.
   - Строки: `apps/web/src/format/format-provider.tsx:271-286`
3. Нажали «Більше не показувати» и сразу начали печатать тему. Закроется ли окно, когда сервер ответит?
   - Ответ: нет. Ввод проверяется после ответа, и окно остаётся.
   - Строки: `apps/web/src/components/task-form/next-task-prompt.tsx:86-86`

## 10. Что нашёл review и что осталось

> VERIFIED
>
> Настройка окна «Запланировать следующую задачу» одна на все проекты человека, умолчание прежнее, старый клиент новые поля не сбрасывает. Четыре замечания первого раунда закрыты, узкая перепроверка на eb950ab7 — VERIFIED; все намеренные поломки пойманы.
> Act on: none
> CI: прогон 51683161799 на eb950ab7 — зелёный.
>
> Could not verify: задержка окна на настоящем сервере; одновременная запись настроек человеком и переносом из Pipedrive — только по коду
> Consider: `apps/web/src/components/task-form/next-task-prompt.tsx:34` — боковая панель сделки, колокольчик и меню «Фільтр» не считаются открытым окном, фокус может перейти в окно задачи
> Noted: при второй отметке «виконано» в доли секунды перед показом первого окна остаётся окно первой задачи
> Dismissed: none
> Review depth: medium — один проверяющий, correctness, и узкая перепроверка, scale 2026-12
> Review tokens: 331273

Code: `apps/web/src/components/task-form/next-task-prompt.tsx:34-34` · key lines: 34

```tsx
const openDialogs = () => [...document.querySelectorAll('dialog[open]')]
```
