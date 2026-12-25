# Code story — crm-build 35: Свой часовой пояс у сотрудника: экран

Kind: pr · Epic: crm-build · Ticket: 35 · PR: - · Language: ru

## 1. Что было не так

Сервер уже считал день по поясу сотрудника, а экран показывал часы проекта и брал «сегодня» из часов компьютера. Выбрать свой пояс было негде.
- Требование: [Что сделать](../issues/35-personal-time-zone-screen.md#что-сделать)

## 2. Пояс проекта и пояс смотрящего

Code: `apps/web/src/format/zones.ts:24-29` · key lines: 27, 28
```ts
export function zonesOf(project: string | undefined, personal: string | null | undefined): Zones {
  const base = project ?? browserZone()
  // Пояс, которого этот браузер не знает, не действует: иначе экран не открылся бы вовсе.
  const own = personal != null && !sameTimeZone(personal, base) && isTimeZone(personal)
  return { project: base, viewer: own ? personal : base }
}
```

- Что делает: собирает два пояса экрана. Личный не выбран или равен поясу проекта — оба одинаковы.
- Почему здесь: `format/` — место из тикета, и все экраны уже берут формат отсюда. Одинаковые пояса — признак «экран прежний»: переводы возвращают ту же задачу.
- Без него: каждый экран сам решал бы, чьи часы показать.
- Требование: [Что сделать, п. 1 и 2](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: пояс, которого не знает этот браузер, не действует, и человек видит часы проекта без объяснения. Тест проверяет выдуманное имя, а не список настоящего старого браузера.

## 3. Задача: часы проекта ↔ часы смотрящего

Code: `apps/web/src/format/zones.ts:42-60` · key lines: 43, 45, 52
```ts
function moveTimes<T extends TaskTimes>(task: T, from: string, to: string): T {
  if (from === to || task.startDate === null || task.startTime === null) return task
  const clock = (date: string, time: string) => {
    const wall = wallClockIn(to, instantOf({ date, time }, from))
    return { date: wall.date, time: wall.time.slice(0, 5) }
  }
  const start = clock(task.startDate, task.startTime)
  // Времени конца нет — день конца идёт за часами начала.
  let end = clock(task.endDate ?? task.startDate, task.endTime ?? task.startTime)
  // Осенью час повторяется, и конец по часам мог бы стать раньше начала.
  if (`${end.date}T${end.time}` < `${start.date}T${start.time}`) end = start
  return {
    ...task,
    startDate: start.date,
    startTime: start.time,
    endDate: end.date,
    endTime: task.endTime === null ? null : end.time,
  }
}
```

- Что делает: переводит начало и конец задачи на другие часы. Задача на день и без даты — та же.
- Почему здесь: сам перевод — в общем с сервером модуле (`instantOf`, `wallClockIn`); здесь только поля задачи.
- Без него: задача, поставленная в Киеве на 17:00, в Нью-Йорке читалась бы как 17:00 вместо 10:00.
- Требование: [Что сделать, п. 2–4](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: в повторный час осенью конец по часам стал бы раньше начала — тогда показано начало. Тест проходит каждый час четырёх дней перевода часов, кроме двух особых.

## 4. Что уходит из формы

Code: `apps/web/src/components/task-form/task-draft.ts:187-203` · key lines: 190, 198, 202
```ts
export function requestOf(draft: TaskDraft, stored: Task | undefined, zones: Zones): TaskInput {
  const typed = toInput(draft)
  const sent = toProject(typed, zones)
  if (!stored || !ownClock(zones)) return sent
  const seen = toViewer(stored, zones)
  const sameStart = typed.startDate === seen.startDate && typed.startTime === seen.startTime
  // Без времени конца его момент задаёт время начала.
  const sameEnd =
    typed.endDate === seen.endDate &&
    typed.endTime === seen.endTime &&
    (typed.endTime !== null || sameStart)
  const { startDate, startTime } = sameStart ? stored : sent
  const { endDate, endTime } = sameEnd ? stored : sent
  // Тронутое и прежнее могли попасть в разные половины повторного часа.
  const reversed = `${endDate}T${endTime ?? startTime}` < `${startDate}T${startTime}`
  return reversed ? sent : { ...sent, startDate, startTime, endDate, endTime }
}
```

- Что делает: переводит введённое в часы проекта. Нетронутые начало и конец берёт из сохранённой задачи, без перевода туда и обратно.
- Почему здесь: файл назван в тикете; черновик и тело запроса уже были здесь.
- Без него: первый из двух повторных часов обратно не переводится, и правка одной темы сдвигала бы задачу на час.
- Требование: [Что сделать, п. 3](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: первый повторный час ввести нельзя, он читается как второй. Предупреждения в форме нет — ограничение в «Результате».

## 5. Срок задачи в «Фокусе»

Code: `apps/web/src/components/timeline/focus.tsx:73-89` · key lines: 79, 81, 88
```ts
export function taskDue(
  task: Pick<Task, 'startDate' | 'endDate' | 'startTime' | 'endTime'>,
  zones: Zones,
  now = new Date(),
): Due {
  if (task.startDate === null || task.endDate === null) return 'undated'
  const today = todayIn(zones.viewer, now)
  const end = task.endTime ?? task.startTime
  const clock = wallClockIn(zones.project, now)
  const overdue =
    end === null
      ? task.endDate < today
      : `${task.endDate}T${end}:00` < `${clock.date}T${clock.time}`
  if (overdue) return 'overdue'
  const { startDate } = toViewer(task, zones)
  return startDate !== null && startDate <= today ? 'today' : 'future'
}
```

- Что делает: день сравнивает с «сегодня» смотрящего, время — с часами проекта.
- Почему здесь: только «Фокус» считает срок на экране; у списка и метки его присылает сервер. Правило то же, что у него.
- Без него: «Фокус» брал «сегодня» из часов компьютера и мог разойтись со списком задач.
- Требование: [Что сделать, п. 5](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: совпадение с сервером проверяет сквозной сценарий — в поясе, где сейчас другое число, чем в Киеве.

## 6. Когда настройки перечитываются

Code: `apps/web/src/format/format-provider.tsx:233-237` · key lines: 234, 237
```ts
    refetchOnWindowFocus: ({ state }) =>
      (state.data ? state.data.timeZone : remembered) === null ? true : 'always',
    // Формат и язык меняет этот клиент (save), повторно спрашивать сервер незачем; окно следующей
    // задачи перечитывает latestNextTask.
    staleTime: Number.POSITIVE_INFINITY,
```

- Что делает: при возврате в окно спрашивает сервер только у того, кто пояс уже выбирал.
- Почему здесь: смена на другом устройстве видна только так, а у человека без настройки лишнего запроса быть не должно.
- Без него: пояс, выбранный на ноутбуке, вкладка на другом компьютере не узнала бы до перезагрузки.
- Требование: [Что сделать, п. 6](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: кто выбрал первый пояс на другом устройстве, увидит его здесь после обновления страницы или следующего «виконано». Управляющая сессия согласилась; ограничение — в «Результате» и в подсказке настройки.

## 7. Пояс сменился — списки заново

Code: `apps/web/src/format/format-provider.tsx:326-344` · key lines: 330, 331, 343
```ts
  const answered = isPlaceholderData ? undefined : data?.timeZone
  const previous = useRef(answered)
  useEffect(() => {
    if (answered === undefined) return
    rememberZone(userId, answered)
    const changed = previous.current !== undefined && previous.current !== answered
    previous.current = answered
    if (!changed) return
    // Другие проекты этого человека — с тем же поясом; списки сервер считал по прежнему.
    queryClient.setQueriesData<UserPreferences>(
      {
        queryKey: ['preferences', userId],
        predicate: ({ state }) =>
          (state.data as UserPreferences | undefined)?.timeZone !== answered,
      },
      (old) => old && { ...old, timeZone: answered },
    )
    void queryClient.invalidateQueries({ queryKey: [PROJECT_QUERY_ROOT] })
  }, [answered, userId, queryClient])
```

- Что делает: запоминает пояс из ответа сервера в браузере. Если он сменился — обновляет настройки других проектов и перечитывает списки.
- Почему здесь: ответ сервера один для своей смены, другой вкладки и другого устройства — правило одно на все три.
- Без него: «Сьогодні» в открытом списке осталось бы отобранным по прежнему дню.
- Требование: [Что сделать, п. 6](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: первый ответ сменой не считается, иначе списки читались бы дважды у всех. Введённое в открытых формах остаётся: это держат тест формы и сквозной сценарий.

## 8. Предложение пояса компьютера

Code: `apps/web/src/layout/time-zone-offer.tsx:23-25` · key lines: 23, 24, 25
```ts
  if (timeZone === undefined || timeZoneOffered === undefined || answer === 'kept') return null
  if (timeZoneOffered !== null && sameTimeZone(timeZoneOffered, computer)) return null
  if (!differ) return null
```

- Что делает: молчит, пока не пришли настройки, если об этом поясе уже спрашивали или если часы весь ближайший год одинаковы.
- Почему здесь: полоса — в каркасе, рядом с полосой зеркала: видна на любом экране.
- Без него: вопрос мигал бы при каждом открытии и появлялся бы у человека с Бухарестом вместо Киева.
- Требование: [Что сделать, п. 1](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: сервер хранит только последний предложенный пояс. Кто возвращается в прежний после вопроса о новом, получит вопрос ещё раз.

## 9. Дата выигрыша — день проекта

Code: `apps/web/src/routes/deals/moment-field.tsx:29-38` · key lines: 35, 36
```ts
export function useMomentField(whose: 'viewer' | 'project'): MomentField {
  const viewer = useFormat()
  const project = useProjectFormat()
  const zoneHint = useZoneHint()
  // Пояс — с которым окно открылось: сменили его в другой вкладке — введённое не сдвигается.
  const [{ format, hint }] = useState({
    format: whose === 'project' ? project : viewer,
    hint: zoneHint(whose),
  })
  const dateProblem = useDateProblem()
```

- Что делает: поле даты берёт часы проекта для выигрыша и проигрыша и часы человека для создания. Пояс — тот, с которым окно открылось.
- Почему здесь: поле одно на все окна сделки, поэтому правило не повторяется в каждом.
- Без него: продажа одного дня попадала бы у двух сотрудников в разные дни отчёта.
- Требование: [Что сделать, п. 4](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: человек с другими часами вводит не своё время — об этом говорит подпись под полем.

## 10. Запрет часов компьютера

Code: `apps/web/src/format/no-direct-intl.test.ts:18-25` · key lines: 19, 24
```ts
const COMPUTER_CLOCK = [
  /\.\s*[gs]et(?:FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds)\s*\(/,
  /\bgetTimezoneOffset\b/,
  /\bresolvedOptions\s*\(\s*\)\s*\.\s*timeZone\b/,
  /\bto(?:Date|Time)String\s*\(/,
  /\b(?:new\s+Date|Date\.parse)\s*\(\s*`[^`]*T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?`/,
  /\btoISOString\s*\(\s*\)\s*\.\s*(?:slice|split|substring)\b/,
]
```

- Что делает: роняет тест, если экран вне `format/` читает часы компьютера.
- Почему здесь: такой же запрет на прямой `Intl` уже был в этом файле.
- Без него: новый экран снова взял бы «сегодня» из `new Date()`, и заметил бы это только человек в другом поясе.
- Требование: [Что сделать, п. 8](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: правило ищет по тексту. Часы, спрятанные за переменной, оно не увидит; их ловят прогоны тестов экрана с компьютером в трёх поясах.

## 11. Что сознательно не меняли

- Ответы API: время задач приходит и уходит часами проекта. На сервере — только две мелочи по проверке #530: имя пояса начинается с буквы, тест сравнивает число команд SQL точно.
- Экран человека без личного пояса: ни подписи, ни лишнего запроса.
- Время задачи в журнале операций — часами проекта с подписью: дата и время там отдельные строки.

## 12. Как проверено

Локально тесты не запускались: по условию поручения они идут на GitHub, на ветке bench. Тесты экрана прошли с компьютером в трёх поясах — UTC, Нью-Йорк, Токио. Там же — намеренные поломки правил и сквозной сценарий в браузере с компьютером в Нью-Йорке. Сценарий прошёл, но оставлял сделку, которая мешала сценарию приёмки; теперь он сделок не создаёт. Номера запусков и то, что не проверено, — в «Результате» тикета. Результата CI на итоговом коммите на момент записи нет.

## Проверить себя

1. Человек в Нью-Йорке открыл задачу 1 ноября в повторный час и поправил только тему. Почему время не сдвинется?
   - Ответ: начало и конец в черновике равны показанным, поэтому берутся из сохранённой задачи. С сохранённой они совпадают и в запрос не попадают.
   - Строки: `apps/web/src/components/task-form/task-draft.ts:187-203`
2. Пояс сменили в другой вкладке, а здесь открыта форма с 09:00. Что уйдёт на сервер?
   - Ответ: 09:00 прежнего пояса. Форма запомнила пояса при открытии, и подпись у полей показывает её пояс, а не новый.
   - Строки: `apps/web/src/components/task-form/task-draft.ts:187-203`
3. Человек без личного пояса вернулся в окно. Сколько запросов настроек уйдёт?
   - Ответ: ни одного: `timeZone` равен null, а данные не устаревают сами.
   - Строки: `apps/web/src/format/format-provider.tsx:233-237`
