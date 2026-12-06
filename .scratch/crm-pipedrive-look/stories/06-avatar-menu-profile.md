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
- Риски и пробелы test-ов: мутант «переход и при отказе» красный в `app-header.test.tsx`. Кэш запросов при выходе не чистится — как и в экране настройки 2FA: ключи кэша содержат id пользователя.

## 4. Блок над пунктами меню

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

## 5. Страница: выбор применяется сразу, отказ сервера виден

Code: `apps/web/src/routes/profile/profile-page.tsx:34-47` · key lines: 36, 39, 42, 43, 46
```tsx
  const { t, i18n } = useTranslation('profile')
  const format = useFormat()
  const preferences = usePreferences()
  const savePreferences = useSavePreferences()
  const [failed, setFailed] = useState(false)
  const [theme, setTheme] = useState(readThemeChoice)

  const language = isLanguage(i18n.resolvedLanguage) ? i18n.resolvedLanguage : DEFAULT_LANGUAGE
  const dateFormat = preferences.dateFormat ?? DEFAULT_DATE_FORMAT
  const timeFormat = preferences.timeFormat ?? DEFAULT_TIME_FORMAT

  async function save(change: UserPreferencesUpdate) {
    setFailed(!(await savePreferences(change)))
  }
```
- Что делает: поля страницы читают действующие настройки (`usePreferences()` — ответ сервера и поверх него выбор в окне) и сохраняют через `useSavePreferences()`. Выбор применяется в окне сразу, `PUT` идёт в фоне; `save` теперь возвращает `false` при отказе, и под полями появляется сообщение. Примеры под форматами строятся тем же `useFormat()`, что и экраны, поэтому меняются вместе с выбором.
- Почему здесь: тикет называет `routes/profile/**` и `format-provider.tsx`; показать отказ `PUT` на странице профиля просил `shortcut:` тикета 04.
- Без него: пример не менялся бы при выборе, а отказ сервера оставался бы незаметным до перезагрузки.
- Требование: [Что сделать](../issues/06-avatar-menu-profile.md#что-сделать), пункт 2; [Done when](../issues/06-avatar-menu-profile.md#done-when), пункт 2
- Риски и пробелы test-ов: мутанты «отказ не показывается» и «пример времени не по формату» красные в `profile-page.test.tsx`. Формат примера денег (`1 234,56 €`, `€1,234.56`) проверен только для `uk`.

## 6. Тема «Як у системі»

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

## 7. Подписка на тему системы — в шапке каркаса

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

## 8. Что сознательно не меняли

- Маршруты `/change-password` и `/two-factor-setup` не трогали: ссылки ведут по адресам, но пускают туда только при первом входе. Это долг в «Результате» тикета (решение оркестратора, подтвердить).
- `LanguageSwitcher` и `ThemeSwitcher` остались: ими пользуются экраны входа (`routes/auth/auth-screen.tsx`).
- Тест «переключение языка меняет тексты шапки, меню и страницы» из `app-layout.test.tsx` перенесён в `profile-page.test.tsx`: язык теперь меняется на странице.

## 9. Как проверено

- `pnpm vitest run` по семи файлам (`format-provider`, `app-header`, `profile-page`, `app-layout`, `i18n`, `menu`, `theme-switcher`) — exit 0, 71 тест.
- Восемь мутантов правил тикета — каждый даёт exit 1 в тестах своего модуля.
- `gate fast` — exit 0 (lint, typecheck).
- Скриншоты страницы и открытого меню, светлая и тёмная тема, 1440 и 390 px — Playwright на собранном клиенте с подменённым API, ошибок страницы нет.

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
