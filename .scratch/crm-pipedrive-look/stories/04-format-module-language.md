# Code story — crm-pipedrive-look 04: Модуль формата дат и денег и язык из личных настроек

Kind: pr · Epic: crm-pipedrive-look · Ticket: 04 · PR: - · Language: ru

## 1. Что было не так

Даты, время и деньги экраны писали сами: 46 вызовов `Intl.*` и `toLocaleDateString` в `apps/web/src`, каждый со своими опциями и всегда по языку интерфейса. Личные настройки «Формат дат і чисел» (`dmy`/`us`) и «Формат часу» (`24h`/`12h`) из тикета 03 клиент не читал, а язык жил только в `localStorage` браузера. Тикет просит один модуль формата по настройкам, поставщик настроек в каркасе с хуком `useFormat()` и язык из настроек сервера; перевод экранов на модуль — тикеты 05, 39 и 40.
- Требование: [Что сделать](../issues/04-format-module-language.md#что-сделать)

## 2. Чем писать: `dmy` — по языку интерфейса, `us` — en-US; календарный день без сдвига пояса

Code: `apps/web/src/format/format.ts:117-145` · key lines: 121, 137, 139, 141, 144
```ts
export function createFormat(settings: FormatSettings): Format {
  const { language, dateFormat, timeFormat, timeZone } = settings
  const us = dateFormat === 'us'
  // Запись чисел и дат: `dmy` — по языку интерфейса (uk и ru пишут одинаково), `us` — en-US.
  const locale = us ? US_LOCALE : language

  const dateTimeFormats = new Map<string, Intl.DateTimeFormat>()
  function dateTimeFormat(
    formatLocale: string,
    options: Intl.DateTimeFormatOptions,
  ): Intl.DateTimeFormat {
    const key = `${formatLocale}|${JSON.stringify(options)}`
    let format = dateTimeFormats.get(key)
    if (!format) {
      format = new Intl.DateTimeFormat(formatLocale, options)
      dateTimeFormats.set(key, format)
    }
    return format
  }

  function instant(value: DateInput): Instant {
    if (typeof value === 'string') {
      const day = DAY.exec(value)
      if (day) {
        return { ms: Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])), timeZone: 'UTC' }
      }
    }
    return { ms: new Date(value).getTime(), timeZone }
  }
```
- Что делает: `dmy` пишет числа и даты по языку интерфейса (`uk` и `ru` дают одинаковые `04.12.2026` и `10 455 €`), `us` — по `en-US`, поэтому и подписи (месяц, день недели) при `us` английские. Строка `YYYY-MM-DD` — календарный день: форматируется в UTC и не сдвигается поясом браузера. Остальное — момент времени в поясе настроек, без пояса — в поясе браузера. Форматтеры `Intl` кешируются на экземпляр: списки вызывают их на каждую строку.
- Почему здесь: тикет называет `apps/web/src/format/**` и примеры записи для `dmy` и `us`; «Часовой пояс — проекта, как сейчас» — сейчас экраны пишут моменты в поясе браузера, а календарные дни с `timeZone: 'UTC'` (например `deal-sidebar.tsx:244`).
- Без него: срок сделки `2026-12-04` у пользователя западнее UTC показывался бы 3 декабря.
- Требование: [Что сделать](../issues/04-format-module-language.md#что-сделать), п. 1
- Риски и пробелы test-ов: пояс проекта (`project.timezone`) клиенту не приходит; поле `timeZone` в настройках есть, но каркас его не задаёт. Мутант «день без UTC» красный в `format.test.ts`.

## 3. Время: 12-часовой формат — всегда «3:13 PM»

Code: `apps/web/src/format/format.ts:184-194` · key lines: 185, 186, 188, 189
```ts
    formatTime(value, options) {
      // AM/PM — латиницей и при украинском языке (иначе ICU пишет «дп»/«пп»).
      const timeLocale = timeFormat === '12h' ? US_LOCALE : locale
      const clock = typeof value === 'string' ? CLOCK.exec(value) : null
      if (clock) {
        const ms = Date.UTC(1970, 0, 1, Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0))
        const formatOptions = { ...timeOptions(options?.seconds), timeZone: 'UTC' }
        return tidy(dateTimeFormat(timeLocale, formatOptions).format(ms))
      }
      return text(value, timeLocale, timeOptions(options?.seconds))
    },
```
- Что делает: при `12h` время пишется по `en-US`, иначе ICU для `uk` даёт «3:13 пп». Строка `HH:MM` (время задачи) — время на часах, без пояса. Пробел перед AM/PM `tidy` делает неразрывным, при любой версии ICU.
- Почему здесь: спецификация задаёт `12h` — `3:13 PM`; почему AM/PM латиницей и при украинском языке, в спецификации не записано, это следствие примера.
- Без него: полночь и полдень при `12h` по-украински вышли бы «12:00 дп» и «12:00 пп».
- Требование: [Done when](../issues/04-format-module-language.md#done-when), п. 1
- Риски и пробелы test-ов: браузеры со старой ICU могут отличаться в других пробелах; тесты идут на ICU Node. Мутант `hour12` → `h11` красный.

## 4. Поставщик: выбор в окне главнее ответа сервера, язык сервера главнее браузера

Code: `apps/web/src/format/format-provider.tsx:119-149` · key lines: 124, 125, 130, 136, 141, 145
```tsx
  // Выбор в этом окне — за пользователем: другой пользователь в той же вкладке его не получит.
  const [choice, setChoice] = useState<{ userId: string; chosen: Partial<UserPreferences> }>({
    userId,
    chosen: {},
  })
  const chosen = choice.userId === userId ? choice.chosen : undefined
  const preferences = useMemo(() => ({ ...data, ...chosen }), [data, chosen])

  // Язык сервера главнее сохранённого в браузере; выбор в этом окне главнее ответа сервера.
  const language = preferences.language
  useEffect(() => {
    if (language) applyServerLanguage(i18n, language)
  }, [i18n, language])

  const save = useCallback(
    (change: UserPreferencesUpdate) => {
      if (!api) return
      setChoice((previous) => ({
        userId,
        chosen: withChange(previous.userId === userId ? previous.chosen : {}, change),
      }))
      api.update(change, projectId).then(
        (saved) => storeSaved(queryClient, userId, queryKey, change, saved),
        // shortcut: отказ PUT не показывается — выбор действует в этом окне до перезагрузки,
        // потом снова настройки сервера; показать ошибку, когда настройки переедут в профиль
        // (тикет 06).
        () => undefined,
      )
    },
    [api, userId, projectId, queryClient, queryKey],
  )
```
- Что делает: язык и формат — это ответ `GET /api/me/preferences`, а поверх него выбор, сделанный в этом окне (`save`). Язык из этого набора ставится в i18n и записывается в `localStorage`. Пока ответа нет, `useFormat()` даёт `dmy` и `24h`, а язык — из `localStorage`. Выбор привязан к id пользователя: другой пользователь в той же вкладке его не получит.
- Почему здесь: тикет, п. 2 и 3 — «`localStorage` — только до ответа сервера», «пока настройки грузятся — значения по умолчанию, без мигания». Выбор поверх ответа сервера добавлен в раунде 1: проверяющий нашёл откат языка старым ответом другого проекта из кэша.
- Без него: ответ GET, разминувшийся с PUT, или старый ответ другого проекта в кэше возвращал бы прежний язык поверх выбора; при отказе PUT язык откатывался бы сразу.
- Требование: [Done when](../issues/04-format-module-language.md#done-when), п. 3, 4
- Риски и пробелы test-ов: отказ `PUT` не показывается (комментарий `shortcut:`, до тикета 06). Два быстрых PUT подряд могут вернуться не по порядку: окно покажет последний выбор, а в кэше может остаться предпоследний. Теста на это нет. Мутанты «без выбора поверх ответа» и «выбор без привязки к пользователю» красные в `format-provider.test.tsx`.

## 5. Ответ PUT — в кэш всех проектов пользователя

Code: `apps/web/src/format/format-provider.tsx:62-92` · key lines: 75, 76, 79, 84, 86, 87
```tsx
async function storeSaved(
  queryClient: QueryClient,
  userId: string,
  current: QueryKey,
  change: UserPreferencesUpdate,
  saved: UserPreferences,
): Promise<void> {
  // GET, который разминулся с PUT (любого проекта), мог прочитать настройки до записи: его ответ
  // отбрасываем. Отменённый запрос без данных остаётся без данных и сам не повторяется: сервер
  // спросят снова при следующем открытии проекта или при возврате фокуса в окно. Если это
  // открытый сейчас проект (переход X→Y, пока шёл PUT), до этого он показывает прежние настройки
  // и выбор в окне. Сейчас на экране этого не видно: переключатель всегда шлёт `language`, язык
  // держит выбор в окне, а формат — прежние настройки того же пользователя; долг — тикету 06.
  await queryClient.cancelQueries({ queryKey: ['preferences', userId] })
  queryClient.setQueryData(current, saved)
  const others = (key: QueryKey) => JSON.stringify(key) !== JSON.stringify(current)
  const changed: Partial<UserPreferences> = {}
  if (change.language) changed.language = saved.language
  if (change.dateFormat) changed.dateFormat = saved.dateFormat
  if (change.timeFormat) changed.timeFormat = saved.timeFormat
  queryClient.setQueriesData<UserPreferences>(
    { queryKey: ['preferences', userId], predicate: (query) => others(query.queryKey) },
    (old) => old && { ...old, ...changed },
  )
  if (change.language === null) {
    queryClient.removeQueries({
      queryKey: ['preferences', userId],
      predicate: (query) => others(query.queryKey),
    })
  }
}
```
- Что делает: GET любого проекта, который ещё в пути, отменяется: он мог прочитать настройки до записи. Текущему проекту в кэш идёт весь ответ PUT. Другим проектам — только переданные поля: язык по умолчанию у каждого проекта свой. Снятый выбор языка (`null`) удаляет кэш других проектов.
- Почему здесь: кэш с `staleTime: Infinity` разделён по проектам (язык проекта — тикет 03). Находка проверяющего в раунде 1: после PUT обновлялся только ключ текущего проекта.
- Без него: после выхода и повторного входа в той же вкладке проект Y показал бы старый язык из кэша без нового запроса.
- Требование: [Done when](../issues/04-format-module-language.md#done-when), п. 3
- Риски и пробелы test-ов: отменённый GET без данных сам не повторяется — сервер спросят при следующем открытии проекта или при возврате фокуса в окно. Если это открытый сейчас проект (переход X→Y, пока шёл PUT), до этого он показывает прежние настройки и выбор в окне; на экране это не видно, пока переключатель шлёт `language`, долг — тикету 06. Снятие выбора (`null`) клиент пока не отправляет; ветка проверена тестом через `useSavePreferences`. Мутанты без отмены GET, без записи в другие проекты, с переносом языка проекта X в Y и без сброса кэша при `null` красные.

## 6. Переключатель языка пишет настройки

Code: `apps/web/src/layout/language-switcher.tsx:23-26` · key lines: 24, 25
```tsx
          onClick={() => {
            void i18n.changeLanguage(language)
            savePreferences({ language })
          }}
```
- Что делает: язык меняется сразу, выбор уходит `PUT { language }`. На экранах входа поставщика нет — `useSavePreferences()` там ничего не делает, язык меняется только в браузере.
- Почему здесь: тикет называет `layout/language-switcher.tsx`: «Переключатель языка пишет `PUT /api/me/preferences`».
- Без него: выбор языка не переживал бы вход с другого браузера.
- Требование: [Что сделать](../issues/04-format-module-language.md#что-сделать), п. 3
- Риски и пробелы test-ов: мутант без `savePreferences` красный.

## 7. Каркас: поставщик с проектом из адреса

Code: `apps/web/src/router.tsx:217-224` · key lines: 219, 224
```tsx
  // Личные настройки (тикет crm-pipedrive-look/04) — с проектом из адреса: его язык получает
  // тот, кто свой не выбирал.
  const projectId = projects.find((project) => project.code === code)?.id
  // Провайдер кэша — тот же клиент, что в main.tsx: каркас (строка поиска) работает и там,
  // где выше провайдера нет (тесты маршрутов).
  return (
    <QueryClientProvider client={queryClient}>
      <FormatProvider api={preferences} userId={session.user.id} projectId={projectId}>
```
- Что делает: `AppShell` оборачивает каркас в `FormatProvider` с id пользователя и проектом из адреса: кто язык не выбирал, получает язык проекта (тикет 03). Клиент настроек в контексте роутера необязателен: тесты маршрутов его не передают и получают формат по умолчанию, браузеру его передаёт `main.tsx`.
- Почему здесь: тикет называет `router.tsx` («только поставщик в `AppShell`») и `main.tsx`.
- Без него: настройки не читались бы нигде.
- Требование: [Что сделать](../issues/04-format-module-language.md#что-сделать), п. 2
- Риски и пробелы test-ов: адрес без проекта (`/`) спрашивает настройки без проекта, затем с проектом после перехода; у пользователя без своего языка в русском проекте язык на мгновение может быть украинским. Тест `router.test.tsx` проверяет только GET с проектом и русскую шапку.

## 8. Что сознательно не меняли

- Вызовы `Intl` в экранах — тикеты 05, 39, 40; соответствие «вызов → функция» — в «Результате» тикета.
- `formatMoney` из `deal-card.tsx` остался и вызывает модуль (тикет, п. 4); `formatMoney` из `deal-products.tsx` — тикет 05.
- Переключатели языка и формата в профиле — тикет 06.

## 9. Как проверено

- `pnpm vitest run --no-file-parallelism apps/web/src/format apps/web/src/router.test.tsx apps/web/src/layout apps/web/src/i18n` — exit 0, 149 тестов (раунд 1).
- `gate fast` — exit 0, `[gate] green (fast)`. Десять мутантов первого раунда и восемь мутантов раунда 1 красные.

## Проверить себя

1. Почему срок сделки `2026-12-04` не сдвигается на 3 декабря у пользователя в Нью-Йорке, а момент `2026-12-04T22:30:00Z` у пользователя в Киеве показывается 5 декабря?
   - Ответ: строка `YYYY-MM-DD` — календарный день, она форматируется в UTC; момент времени — в поясе настроек или браузера.
   - Строки: `apps/web/src/format/format.ts:137-145`
2. Пользователь выбрал «RU» в проекте X; кэш проекта Y хранит старый ответ с `uk`. Почему при переходе в Y язык остаётся русским и сейчас, и после повторного входа в каркас?
   - Ответ: сейчас — выбор в окне лежит поверх ответа сервера; после повторного входа — ответ PUT записан и в кэш Y (только переданное поле `language`).
   - Строки: `apps/web/src/format/format-provider.tsx:78-85`
3. Почему при `12h` украинский интерфейс показывает «PM», а не «пп»?
   - Ответ: при `12h` время пишется по `en-US`, как в примере спецификации `3:13 PM`.
   - Строки: `apps/web/src/format/format.ts:186`

## 10. Что нашёл review и что осталось

> NARROW: VERIFIED
> Noted: [low, debt тикета 06] apps/web/src/format/format-provider.tsx:70 — после PUT cancelQueries(['preferences', userId]) отменяет GET открытого проекта Y без данных; повтор только при фокусе окна или новом открытии. В #213 недостижимо (переключатель языка всегда шлёт language), станет достижимо с переключателями формата в тикете 06.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 115000 (узкий раунд: 2 скептика + узкий гейт; раунды 1–2 — в своих вердиктах)
>
> Не проверено: гонка в живом браузере; gate full локально (только CI).

Code: `apps/web/src/format/format-provider.tsx:70-70` · key lines: 70

```tsx
  // отбрасываем. Отменённый запрос без данных остаётся без данных и сам не повторяется: сервер
```
