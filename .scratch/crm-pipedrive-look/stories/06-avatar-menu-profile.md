# Code story — crm-pipedrive-look 06: Меню аватара и страница «Особисті налаштування»

Kind: pr · Epic: crm-pipedrive-look · Ticket: 06 · PR: - · Language: ru

## 1. Что было не так

Аватар в шапке был выключенной кнопкой со знаком «?». Язык и тема переключались кнопками в шапке, а формат дат и времени из личных настроек (тикеты 03, 04) поменять было негде. Ещё был долг тикета 04: после `PUT /api/me/preferences` поставщик настроек отменял все запросы настроек пользователя. Если пользователь, пока шёл `PUT` в проекте X, переходил в проект Y, отменялся и `GET` проекта Y. У отменённого запроса нет данных, и сам он не повторяется, поэтому Y показывал настройки X до возврата фокуса в окно.
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), [Профиль и личные настройки](../spec.md#профиль-и-личные-настройки-тикеты-03-04-05-39-40-06-опись-0-14)

## 2. Открытый проект спрашивается снова, если его GET отменён без данных

Code: `apps/web/src/format/format-provider.tsx:74-100` · key lines: 78, 96, 98, 99
```ts
  // GET, который разминулся с PUT (любого проекта), мог прочитать настройки до записи: его ответ
  // отбрасываем. Отменённый запрос без данных сам не повторяется: закрытый проект спросят снова,
  // когда его откроют, а открытый сейчас (переход X→Y, пока шёл PUT, тикет 06) спрашиваем сразу
  // ниже — иначе он показывал бы настройки X до возврата фокуса в окно.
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
  // Открытый проект, чей GET отменён без данных, — спросить заново: ответ уже после записи.
  void queryClient.refetchQueries({
    queryKey: ['preferences', userId],
    type: 'active',
    predicate: (query) => others(query.queryKey) && query.state.data === undefined,
  })
```
- Что делает: отмена «разминувшихся» `GET` остаётся: их ответ мог быть прочитан до записи. После записи ответа `PUT` в кэш активный запрос другого проекта, у которого после отмены нет данных, запускается снова: его ответ приходит уже после записи. Проект, у которого данные в кэше есть, повторно не спрашивается: ему хватает переданных полей ответа `PUT`.
- Почему здесь: п. 6 тикета называет `format-provider.tsx:69-74` и разрешает оба пути: «не отменять запрос открытого проекта или запросить его снова после отмены». Выбран второй: отмену трогать нельзя, иначе `GET`, прочитавший настройки до записи, перезаписал бы кэш.
- Без него: Y остаётся на языке и формате X (тест «формат сохранён в X, пока открыт Y и его GET в пути» красный: `reads` остаются `[X, Y]`).
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), пункт 6; [Done when](../issues/06-avatar-menu-profile.md#done-when), пункт 3
- Риски и пробелы test-ов: мутант «без `refetchQueries`» и мутант «спрашивать снова и проекты с данными» красные в `format-provider.test.tsx`. Два быстрых `PUT` подряд, вернувшиеся не по порядку, по-прежнему не проверены (пробел тикета 04).

## 3. Меню аватара: «Вийти» ведёт на вход, только если сессия закрыта

Code: `apps/web/src/layout/app-header.tsx:81-90` · key lines: 83, 86, 87, 89
```tsx
  async function signOut(api: AuthApi) {
    try {
      await api.signOut()
    } catch {
      // Сессия на сервере не закрыта: экран входа показывать рано — пусть попробует ещё раз.
      toast(t('profileMenu.signOutFailed'), { tone: 'error' })
      return
    }
    await navigate({ to: '/sign-in' })
  }
```
- Что делает: пункт «Вийти» закрывает сессию (`auth.signOut()`) и переходит на `/sign-in`. Если сервер отказал, показывается уведомление, а пользователь остаётся на экране. Само меню — `ui/menu.tsx` (роли ARIA, стрелки, Esc, возврат фокуса); над пунктами — имя и email, на кнопке — инициалы (`initials`).
- Почему здесь: тикет называет `layout/app-header.tsx` и требует «`auth.signOut()` и переход на `/sign-in`». Почему при отказе не переходить — не записано в тикете; решение исполнителя: экран входа при живой сессии ввёл бы в заблуждение.
- Без него: аватар оставался бы выключенным, выйти из каркаса было бы нельзя.
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), пункт 1; [Done when](../issues/06-avatar-menu-profile.md#done-when), пункт 1
- Риски и пробелы test-ов: мутант «переход и при отказе» красный в `app-header.test.tsx`. Отказ проверен и с настоящим `createAuthApi`, которому `fetch` отвечает 503 (шаг 4). Кэш запросов при выходе не чистится — как и в экране настройки 2FA: ключи кэша содержат id пользователя.

## 4. Отказ API на выход — ошибка клиента входа (раунд 1)

Code: `apps/web/src/routes/auth/auth-api.ts:107-110` · key lines: 109
```ts
    async signOut() {
      const res = await post('/sign-out', {})
      if (!res.ok) throw new Error(`Выход не выполнен: API ответил ${res.status}`)
    },
```
- Что делает: `signOut` настоящего клиента входа отклоняется, если `/api/auth/sign-out` ответил не 2xx. Раньше ответ не читался, и 5xx или 403 выглядели как успешный выход.
- Почему здесь: замечание проверяющего PR #222 (раунд 1): меню аватара ловит отказ, но настоящий клиент его не сообщал. Правку `auth-api.ts` вне списка файлов разрешил оркестратор.
- Без него: при отказе сервера меню уводило бы на `/sign-in` при открытой сессии.
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), пункт 1
- Риски и пробелы test-ов: второй вызывающий — «Увійти іншим користувачем» на настройке 2FA: при отказе теперь сообщение «Не вдалося зв’язатися із сервером» и экран остаётся, успех ведёт на вход, как раньше (`auth-pages.test.tsx`). Мутант «без проверки `res.ok`» даёт три красных теста: `createAuthApi`, меню с 503 и настройка 2FA с 503.

## 5. Блок над пунктами меню

Code: `apps/web/src/ui/menu.tsx:138-145` · key lines: 144
```tsx
          id={menuId}
          role="menu"
          aria-label={label}
          className={cx('ui-popup', align === 'end' && 'ui-popup--end')}
          onKeyDown={onMenuKeyDown}
        >
          {header && <div role="none">{header}</div>}
          {items.map((item, index) => (
```
- Что делает: необязательный `header` рисуется первым внутри `role="menu"` обёрткой `role="none"`: читалка его прочтёт, но это не пункт — стрелки и фокус его пропускают.
- Почему здесь: оркестратор разрешил правку `ui/menu.tsx` вне списка файлов тикета вместо второго меню со своей логикой клавиатуры в шапке.
- Без него: имя и email пришлось бы делать выключенным пунктом меню или писать меню заново.
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), пункт 1
- Риски и пробелы test-ов: axe по шапке с открытым меню — без нарушений (`app-header.test.tsx`). Другие меню `header` не передают, их разметка не изменилась (`menu.test.tsx` зелёный).

## 6. Страница: выбор применяется сразу, отказ сервера виден по полям

Code: `apps/web/src/routes/profile/profile-page.tsx:36-66` · key lines: 36, 39, 42, 54, 56, 61, 62
```tsx
  const preferences = usePreferences()
  const savePreferences = useSavePreferences()
  // Поля, последнее сохранение которых сервер отклонил: пока такое есть — сообщение об отказе.
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  // Номер последнего сохранения каждого поля: ответ старого PUT, пришедший позже нового, не
  // решает, отклонено ли поле.
  const lastSave = useRef(new Map<string, number>())
  const saves = useRef(0)
  const [theme, setTheme] = useState(readThemeChoice)

  const language = isLanguage(i18n.resolvedLanguage) ? i18n.resolvedLanguage : DEFAULT_LANGUAGE
  const dateFormat = preferences.dateFormat ?? DEFAULT_DATE_FORMAT
  const timeFormat = preferences.timeFormat ?? DEFAULT_TIME_FORMAT

  async function save(change: UserPreferencesUpdate) {
    saves.current += 1
    const id = saves.current
    const fields = Object.keys(change)
    for (const field of fields) lastSave.current.set(field, id)
    const saved = await savePreferences(change)
    const latest = fields.filter((field) => lastSave.current.get(field) === id)
    if (latest.length === 0) return
    setFailed((previous) => {
      const next = new Set(previous)
      for (const field of latest) {
        if (saved) next.delete(field)
        else next.add(field)
      }
      return next
    })
  }
```
- Что делает: поля страницы читают действующие настройки (`usePreferences()` — ответ сервера и поверх него выбор в окне) и сохраняют через `useSavePreferences()`. Выбор применяется в окне сразу, `PUT` идёт в фоне; `save` возвращает `false` при отказе. Страница помнит поля, последнее сохранение которых отклонено, и показывает сообщение, пока такие есть. Ответ старого `PUT` поля, пришедший после нового, ничего не решает (номер сохранения в `lastSave`). Примеры под форматами строятся тем же `useFormat()`, что и экраны.
- Почему здесь: тикет называет `routes/profile/**` и `format-provider.tsx`; показать отказ `PUT` на странице профиля просил `shortcut:` тикета 04. Учёт по полям — замечание проверяющего PR #222 (раунд 1, Consider): при двух `PUT` подряд флаг ставил последний ответ.
- Без него: отказ первого `PUT` терялся бы за успехом второго, а опоздавший ответ старого `PUT` перекрывал бы ответ нового.
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), пункт 2; [Done when](../issues/06-avatar-menu-profile.md#done-when), пункт 2
- Риски и пробелы test-ов: мутанты «отказ не показывается», «последний ответ решает за всех», «без номера сохранения», «успех не снимает отказ» и «пример времени не по формату» красные в `profile-page.test.tsx`. Формат примера денег (`1 234,56 €`, `€1,234.56`) проверен только для `uk`.

## 7. Тема «Як у системі»

Code: `apps/web/src/routes/profile/theme-choice.ts:10-19` · key lines: 12, 17
```ts
/** Что выбрал пользователь в этом браузере; ничего — `system`. */
export function readThemeChoice(): ThemeChoice {
  return readSavedTheme() ?? 'system'
}

/** Запомнить выбор и сразу поставить тему на <html>; `system` — забыть выбор. */
export function storeThemeChoice(choice: ThemeChoice): void {
  if (choice === 'system') clearStoredTheme()
  else storeTheme(choice)
}
```
- Что делает: тема — не личная настройка сервера, она живёт в `localStorage` браузера (`layout/theme.ts`). Нет выбора — поле показывает «Як у системі»; выбрать его — стереть выбор (`clearStoredTheme`), и тема сразу берётся у системы.
- Почему здесь: тикет требует три варианта темы (светлая / тёмная / как в системе) и называет `routes/profile/**`; оркестратор разрешил экспорт чтения и сброса выбора в `layout/theme.ts`, чтобы не повторять чтение `localStorage`.
- Без него: «как в системе» выбрать было бы нельзя — сохранённая светлая или тёмная тема оставалась бы навсегда.
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), пункт 2
- Риски и пробелы test-ов: мутант «`system` не стирает выбор» красный в `profile-page.test.tsx`.

## 8. Подписка на тему системы — в шапке каркаса

Code: `apps/web/src/layout/app-header.tsx:28-32` · key lines: 32
```tsx
export function AppHeader({ menuToggle, search, duplicates }: AppHeaderProps) {
  const { t } = useTranslation(['layout', 'common'])

  // Пока выбора темы нет, тема идёт за системой без перезагрузки (layout/theme.ts).
  useEffect(() => followSystemTheme(() => {}), [])
```
- Что делает: пока выбора темы нет, каркас ставит тему системы на `<html>` при её смене — на любом экране.
- Почему здесь: подписку держал переключатель темы в шапке; он ушёл на страницу профиля (пункт 3 тикета), и оркестратор попросил держать подписку в каркасе.
- Без него: каркас перестал бы следить за темой системы; на это опирается e2e `crm-rates-acceptance.spec.ts`.
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), пункт 3
- Риски и пробелы test-ов: мутант «без подписки в шапке» красный в `profile-page.test.tsx` (тест «каркас идёт за темой системы и вне страницы профиля»).

## 9. Что сознательно не меняли

- Маршруты `/change-password` и `/two-factor-setup` не трогали: ссылки ведут по адресам, но пускают туда только при первом входе. Это долг в «Результате» тикета (решение оркестратора, подтвердить).
- `LanguageSwitcher` и `ThemeSwitcher` остались: ими пользуются экраны входа (`routes/auth/auth-screen.tsx`).
- Тест «переключение языка меняет тексты шапки, меню и страницы» из `app-layout.test.tsx` перенесён в `profile-page.test.tsx`: язык теперь меняется на странице.

## 10. Как проверено

- `pnpm vitest run` по девяти файлам (`format-provider`, `app-header`, `profile-page`, `app-layout`, `i18n`, `menu`, `theme-switcher`, `auth-pages`, `change-password-page`) — exit 0, 95 тестов.
- Двенадцать мутантов правил тикета (восемь в первом раунде, четыре в раунде 1) — каждый даёт exit 1 в тестах своего модуля.
- `gate fast` — exit 0 (lint, typecheck).
- Скриншоты страницы и открытого меню, светлая и тёмная тема, 1440 и 390 px — Playwright на собранном клиенте с подменённым API, ошибок страницы нет; снимок меню — после конца анимации появления (palette-in, 160 мс).

## Проверить себя

1. Почему после `PUT` не убрали отмену `GET`, а добавили повторный запрос?
   - Ответ: отменённый `GET` мог прочитать настройки до записи; без отмены его старый ответ перезаписал бы кэш. Повтор нужен только открытому проекту, оставшемуся без данных.
   - Строки: `apps/web/src/format/format-provider.tsx:78-99`
2. Почему подписка на тему системы теперь в шапке, а не на странице профиля?
   - Ответ: тема должна идти за системой на любом экране каркаса, а не только когда открыт профиль; раньше это делал переключатель темы в шапке.
   - Строки: `apps/web/src/layout/app-header.tsx:31-32`
3. Что увидит пользователь, если сервер не закрыл сессию по «Вийти»?
   - Ответ: уведомление об ошибке; адрес не меняется, экрана входа нет.
   - Строки: `apps/web/src/layout/app-header.tsx:84-88`

## 11. Что нашёл review и что осталось

> VERIFIED
> Noted: оба пункта первого раунда исправлены (снимки меню — /tmp/cpl-w3/impl-06/shots-r1b/; signOut проверяет res.ok, auth-api.ts:107-110); пункт Consider (отказ по полям, profile-page.tsx:38-66) исправлен сверх списка.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 98492 + 54406 = 152898
>
> could not verify: снимки страницы профиля второго раунда не открывались (страница в доработке не менялась); полные pnpm test и e2e не запускались по правилу проекта.
