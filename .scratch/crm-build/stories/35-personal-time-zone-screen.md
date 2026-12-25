# Code story — crm-build 35: Свой часовой пояс у сотрудника: экран

Kind: pr · Epic: crm-build · Ticket: 35 · PR: - · Language: ru

## 1. Что было не так

Сервер уже считал день по поясу сотрудника, а экран показывал часы проекта и брал «сегодня» из часов компьютера. Выбрать свой пояс было негде.
- Требование: [Что сделать](../issues/35-personal-time-zone-screen.md#что-сделать)

## 2. Пояс проекта и пояс смотрящего

Code: `apps/web/src/format/zones.ts:32-37` · key lines: 35, 36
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

Code: `apps/web/src/format/zones.ts:50-68` · key lines: 51, 53, 60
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
  if (!stored) return sent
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

## 5. Дата, которую ещё печатают

Code: `apps/web/src/format/zones.ts:94-98` · key lines: 96, 97
```ts
export function typedInstant(value: string, zone: string): Date | null {
  const [date = '', time = ''] = value.split('T')
  if (!isCalendarDay(date)) return null
  return instantOf({ date, time: CLOCK.test(time) ? time : '00:00' }, zone)
}
```

- Что делает: превращает введённое в момент, только если такой день есть. Иначе — null, и подпись считается по сегодняшнему дню.
- Почему здесь: рядом с переводами. Все подписи, которые считаются при отрисовке из поля, берут момент отсюда.
- Без него: первая же стёртая цифра даты роняла форму задачи у человека с личным поясом, и введённое пропадало. Так и было до проверки этого PR.
- Требование: [Что сделать, п. 3](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: четыре вида негодного ввода и стёртая дата проверены в форме, набор по клавишам — в сквозном сценарии, только в Chromium.

## 6. Перенос в полосе «Весь день»

Code: `apps/web/src/components/task-calendar/task-move.ts:82-104` · key lines: 86, 96, 99
```ts
export function taskMove(task: DayColumnTask, target: TaskDropTarget): MovedTimes {
  const from = task.startDate ?? target.date
  const to = task.endDate ?? from
  const span = Math.max(daysBetween(from, to), 0)
  const inAllDay = target.time === null && task.startTime !== null && isAllDay(task)
  if (target.time === undefined || inAllDay) {
    const shift = daysBetween(from, target.date)
    return {
      startDate: target.date,
      startTime: task.startTime,
      endDate: addDays(to, shift),
      endTime: task.endTime,
    }
  }
  if (target.time === null) {
    return {
      startDate: target.date,
      startTime: null,
      endDate: addDays(target.date, span),
      endTime: null,
    }
  }
  const start = toMs(target.date, target.time)
```

- Что делает: задача со временем, которая уже стоит в полосе, при переносе в полосу другого дня меняет только дни. Из сетки часов в полосу — время снимается.
- Почему здесь: все переносы календаря считает эта функция; календарь только переводит итог в часы проекта.
- Без него: звонок 16:30–17:30 по Киеву у человека в Токио идёт через полночь и стоит в полосе; перенос стирал бы время у всех.
- Требование: [Что сделать, п. 3](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: правило новое и для человека без личного пояса — его задача через полночь тоже сохраняет время. Снять его теперь можно в форме задачи.

## 7. Срок задачи в «Фокусе»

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

## 8. Когда настройки перечитываются

Code: `apps/web/src/format/format-provider.tsx:227-231` · key lines: 228, 231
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

## 9. Пояс сменился — списки заново

Code: `apps/web/src/format/format-provider.tsx:328-346` · key lines: 332, 333, 345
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

## 10. Предложение пояса компьютера

Code: `apps/web/src/layout/time-zone-offer.tsx:32-34` · key lines: 32, 33, 34
```ts
  if (timeZone === undefined || timeZoneOffered === undefined || answer === 'kept') return null
  if (computer === null || !differ) return null
  if (timeZoneOffered !== null && sameTimeZone(timeZoneOffered, computer)) return null
```

- Что делает: молчит, пока не пришли настройки, если пояс компьютера не распознан (`EET`), если часы весь ближайший год одинаковы или если об этом поясе уже спрашивали.
- Почему здесь: полоса — в каркасе, рядом с полосой зеркала: видна на любом экране.
- Без него: вопрос мигал бы при каждом открытии и появлялся бы у человека с Бухарестом вместо Киева.
- Требование: [Что сделать, п. 1](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: сервер хранит только последний предложенный пояс. Человек с двумя компьютерами в разных чужих поясах получает вопрос при каждом переходе между ними. Хранить список решили не делать.

## 11. Дата выигрыша — день проекта

Code: `apps/web/src/routes/deals/moment-field.tsx:30-37` · key lines: 34, 35, 36
```ts
export function useMomentField(whose: 'viewer' | 'project'): MomentField {
  const viewer = useFormat()
  const project = useProjectFormat()
  // Пояс — с которым окно открылось: сменили его в другой вкладке — введённое не сдвигается.
  const [format] = useState(whose === 'project' ? project : viewer)
  const [zones] = useState(useZones())
  const zoneHint = useZoneHint(zones)
  const dateProblem = useDateProblem()
```

- Что делает: поле даты берёт часы проекта для выигрыша и проигрыша и часы человека для создания. Пояс — тот, с которым окно открылось.
- Почему здесь: поле одно на все окна сделки, поэтому правило не повторяется в каждом.
- Без него: продажа одного дня попадала бы у двух сотрудников в разные дни отчёта.
- Требование: [Что сделать, п. 4](../issues/35-personal-time-zone-screen.md#что-сделать)
- Риски и пробелы test-ов: человек с другими часами вводит не своё время — об этом говорит подпись под полем.

## 12. Запрет часов компьютера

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

## 13. Что сознательно не меняли

- Ответы API: время задач приходит и уходит часами проекта. На сервере — только две мелочи по проверке #530: имя пояса начинается с буквы, тест сравнивает число команд SQL точно.
- Экран человека без личного пояса: ни подписи, ни лишнего запроса. Одно отличие: в полосе «Весь день» календаря у задач со временем оно теперь видно, и перенос внутри полосы его не снимает.
- Время задачи в журнале операций — часами проекта с подписью: дата и время там отдельные строки. Даты в записи нет — вместо сдвига «час проєкту».
- Список предложенных поясов: сервер помнит один. Два компьютера в разных чужих поясах — вопрос при каждом переходе между ними.

## 14. Как проверено

Локально тесты не запускались: по условию поручения они идут на GitHub, на ветке bench. Тесты экрана прошли с компьютером в трёх поясах — UTC, Нью-Йорк, Токио. Там же — намеренные поломки правил; среди них прежний код недописанной даты и переноса в полосе. Сквозной сценарий в браузере с компьютером в Нью-Йорке набирает дату по клавишам; его и всё остальное проверяет CI этого PR. Номера запусков и то, что не проверено, — в «Результате» тикета. CI зелёный на коммите `356c6efe`; после него добавлены только тексты тикета и слияние с main.

## Проверить себя

1. Человек в Нью-Йорке открыл задачу 1 ноября в повторный час и поправил только тему. Почему время не сдвинется?
   - Ответ: начало и конец в черновике равны показанным, поэтому берутся из сохранённой задачи. С сохранённой они совпадают и в запрос не попадают.
   - Строки: `apps/web/src/components/task-form/task-draft.ts:187-203`
2. Пояс сменили в другой вкладке, а здесь открыта форма с 09:00. Что уйдёт на сервер?
   - Ответ: 09:00 прежнего пояса. Форма запомнила пояса при открытии, и подпись у полей показывает её пояс, а не новый.
   - Строки: `apps/web/src/components/task-form/task-draft.ts:187-203`
3. Человек без личного пояса вернулся в окно. Сколько запросов настроек уйдёт?
   - Ответ: ни одного: `timeZone` равен null, а данные не устаревают сами.
   - Строки: `apps/web/src/format/format-provider.tsx:227-231`

## 15. Что нашёл review и что осталось

> VERIFIED
>
> Время задач переводится при показе и вводе, сроки не сдвигаются. Обе ошибки первого раунда (падение формы при недописанной дате, потеря времени при переносе в календаре) и найденная следом (удалённая задача открывалась из кэша как живая) исправлены, узкая перепроверка на 356c6efe — VERIFIED.
> Act on: none
> CI: прогон 51710937785 на c4500b98 — зелёный.
>
> Could not verify: Safari и Firefox не смотрели
> Consider: `apps/web/src/components/task-form/task-dialog.tsx:78` — ответ 5xx закрывает открытую форму, как и раньше в main; `apps/web/src/query-timeout.ts:14` — ответ 404 повторяется три раза, удалённая задача видна ещё около 7 секунд
> Noted: `apps/web/src/format/remembered-zone.ts:27` — отказ сервера в поясе запоминается на устройстве бессрочно; предложенный пояс хранится один на человека
> Dismissed: none
> Review depth: max — четыре проверяющих и две узкие перепроверки исправлений, scale 2026-12
> Review tokens: not measured

Code: `apps/web/src/components/task-form/task-dialog.tsx:78-78` · key lines: 78

```tsx
    if (loadFailed(task)) {
```

Code: `apps/web/src/query-timeout.ts:14-14` · key lines: 14

```ts
/** Текст отказа чтения: предел времени — свой, иначе `fallback` экрана. */
```

Code: `apps/web/src/format/remembered-zone.ts:27-27` · key lines: 27

```ts
const REFUSED = 'alpi.refused-time-zone'
```
