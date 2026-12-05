# Code story — crm-pipedrive-look 07: Левая панель иконками в порядке Pipedrive и стартовый экран — канбан

Kind: pr · Epic: crm-pipedrive-look · Ticket: 07 · PR: - · Language: ru

## 1. Что было не так

Левое меню было текстовым, шириной 216 px, в порядке Угоди, Контакти, Організації, Задачі. В Pipedrive — узкая панель около 56 px только с иконками, задачи идут сразу после сделок, подпись видна подсказкой. Адрес `/p/<код>/` показывал заглушку `home-page.tsx` с проверкой `/api/health`: после входа менеджер видел её, а не канбан.
- Требование: [Что сделать](../issues/07-icon-nav-start-screen.md#что-сделать), [Каркас](../spec.md#каркас-тикеты-06-07-21-опись-pipedrive-1114)

## 2. Пункты — в порядке Pipedrive, у каждого своя иконка

Code: `apps/web/src/layout/app-nav.tsx:20-33` · key lines: 23, 24, 25
```tsx
// Порядок — как в левой панели Pipedrive (тикет crm-pipedrive-look/07,
// docs/research/pipedrive-screens.md §1.1): разделы без аналога в CRM пропущены.
export const NAV_SECTIONS = [
  { to: '/p/$code/deals', section: 'deals', label: 'nav.deals', Icon: DealsIcon },
  { to: '/p/$code/tasks', section: 'tasks', label: 'nav.tasks', Icon: TasksIcon },
  { to: '/p/$code/contacts', section: 'contacts', label: 'nav.contacts', Icon: ContactsIcon },
  {
    to: '/p/$code/organizations',
    section: 'organizations',
    label: 'nav.organizations',
    Icon: OrganizationsIcon,
  },
  { to: '/p/$code/reports', section: 'reports', label: 'nav.reports', Icon: ReportsIcon },
  { to: '/p/$code/settings', section: 'settings', label: 'nav.settings', Icon: SettingsIcon },
```
- Что делает: задаёт порядок Угоди, Задачі, Контакти, Організації, Звіти, Налаштування и иконку каждого пункта. Иконки — свои inline-SVG в `nav-icons.tsx` (сетка 16, обводка 1.5, `aria-hidden`). «Дублі» по-прежнему добавляется последним и только с правом.
- Почему здесь: тикет называет `app-nav.tsx` и `nav-icons.tsx` среди своих файлов; порядок взят из описи Pipedrive §1.1.
- Без него: меню осталось бы в старом порядке, и тест порядка в `app-layout.test.tsx` красный.
- Требование: [Done when](../issues/07-icon-nav-start-screen.md#done-when), пункт 1
- Риски и пробелы test-ов: мутант «Задачі и Контакти поменяны местами» даёт красный тест. Форму иконок тест не проверяет — её покажут скриншоты, они не в этом PR.

## 3. Подпись — имя ссылки и подсказка, на телефоне — рядом с иконкой

Code: `apps/web/src/layout/app-nav.tsx:55-74` · key lines: 57, 64, 71
```tsx
  // Широкий экран — узкая панель иконок, подпись — подсказка при наведении и фокусе. Телефон
  // (меню по кнопке в шапке) — подпись рядом с иконкой.
  const rail = !useMediaQuery(MOBILE_MEDIA_QUERY)
  const { current } = useCurrentProject()
  const duplicatesAllowed = Boolean(useDuplicateCounts(duplicates).data)

  const logo = (
    <>
      <span className="ui-mark" aria-hidden="true" />
      <span className="app-nav__label">{t('nav.home')}</span>
    </>
  )

  return (
    <nav
      id={NAV_ID}
      className={rail ? 'app-nav app-nav--rail' : 'app-nav'}
      aria-label={t('nav.label')}
      hidden={hidden}
    >
```
- Что делает: на широком экране панель получает класс `app-nav--rail`. Подпись пункта — текст внутри ссылки, поэтому она же доступное имя ссылки. На телефоне класса нет, подпись видна рядом с иконкой.
- Почему здесь: признак «телефон» уже есть в `use-media-query.ts`, его же берёт каркас. `app-layout.tsx` нет в списке файлов тикета, поэтому меню читает его само.
- Без него: стили не отличили бы узкую панель от меню телефона.
- Требование: [Done when](../issues/07-icon-nav-start-screen.md#done-when), пункты 1 и 3
- Риски и пробелы test-ов: мутант «признак перевёрнут» даёт красный тест. Видимость подписи — CSS, в happy-dom стили не применяются: тест проверяет класс и текст подписей, а не то, как они выглядят.

## 4. Подсказка скрыта только визуально

Code: `apps/web/src/layout/app-layout.css:201-222` · key lines: 212, 213, 218, 219
```css
.app-nav--rail .app-nav__label {
  position: absolute;
  top: 50%;
  left: calc(100% + var(--s-2));
  padding: var(--s-1) var(--s-2);
  border-radius: var(--r-inner);
  background: var(--ink);
  color: var(--bg);
  font-size: var(--fs-chip);
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  clip-path: inset(50%);
  transform: translateY(-50%);
  transition: opacity var(--dur-fast);
}

.app-nav--rail .app-nav__link:hover .app-nav__label,
.app-nav--rail .app-nav__link:focus-visible .app-nav__label {
  opacity: 1;
  clip-path: none;
}
```
- Что делает: в узкой панели подпись скрыта только визуально (`opacity` и `clip-path`, не `display: none`) и всплывает справа при наведении и фокусе с клавиатуры.
- Почему здесь: тикет требует, чтобы подпись была и подсказкой, и доступным именем ссылки. `display: none` или `visibility: hidden` убрали бы её из имени.
- Без него: подпись стояла бы рядом с иконкой и раздвигала панель шириной 56 px.
- Требование: [Что сделать](../issues/07-icon-nav-start-screen.md#что-сделать), пункт 1
- Риски и пробелы test-ов: подсказку при наведении в браузере тест не проверяет. Подсказка не закрывается клавишей Escape.

## 5. Логотип ведёт на канбан и не бывает активным

Code: `apps/web/src/layout/app-nav.tsx:75-87` · key lines: 80, 82
```tsx
      {current ? (
        // Логотип ведёт на стартовый экран проекта — канбан (адрес `/p/<код>/` переходит на
        // него). Только точное совпадение: стартовый экран сразу уходит на канбан, и логотип не
        // отмечен активным рядом с «Угоди».
        <Link
          to="/p/$code"
          params={{ code: current.code }}
          activeOptions={{ exact: true }}
          className="app-nav__link app-nav__logo"
          onClick={onNavigate}
        >
          {logo}
        </Link>
```
- Что делает: логотип — ссылка на стартовый экран проекта. С `exact: true` она активна только на `/p/<код>/`, а этот адрес сразу уходит на канбан, поэтому `aria-current` стоит только на «Угоди».
- Почему здесь: в спецификации логотип ведёт на канбан последней воронки; почему выбран адрес стартового экрана, а не `/deals` напрямую — чтобы логотип не дублировал отметку «Угоди».
- Без него: без `exact` ссылка `/p/<код>` активна на любом экране проекта, и `aria-current` было бы у двух пунктов.
- Требование: [Каркас](../spec.md#каркас-тикеты-06-07-21-опись-pipedrive-1114)
- Риски и пробелы test-ов: мутант «`exact: false`» даёт красный тест «логотип ведёт на канбан».

## 6. Стартовый экран — канбан

Code: `apps/web/src/router.tsx:286-294` · key lines: 291, 292
```tsx
// Стартовый экран проекта — канбан (тикет crm-pipedrive-look/07): после входа и по логотипу
// менеджер попадает на него, канбан сам открывает последнюю воронку.
const indexRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/p/$code/deals', params: { code: params.code }, replace: true })
  },
})
```
- Что делает: адрес `/p/<код>/` заменяется в истории адресом канбана. Воронку выбирает сам канбан, параметры адреса не передаются.
- Почему здесь: тикет называет `indexRoute` в `router.tsx`; судьбу заглушки оставил исполнителю — она удалена, её больше не видит никто.
- Без него: после входа открылась бы пустая заглушка.
- Требование: [Done when](../issues/07-icon-nav-start-screen.md#done-when), пункт 2
- Риски и пробелы test-ов: мутант «без перехода» даёт красный тест. `replace: true` нужно, чтобы «назад» не возвращал на стартовый адрес, — тест этого не проверяет.

## 7. Что сознательно не меняли

- Пространство переводов `home` (`locales/*/home.json`, `i18n/resources.ts`) осталось: этих файлов нет в списке тикета. Теперь его никто не читает.
- `app-layout.tsx` не меняли: меню само узнаёт, телефон это или нет.
- В `routes/auth/auth-pages.test.tsx` после входа ждём `/p/alpi/deals` вместо `/p/alpi` — следствие нового стартового экрана, правка согласована с оркестратором.

## 8. Как проверено

- `pnpm vitest run apps/web/src/layout/app-layout.test.tsx` — exit 0, 10 тестов: порядок, имена, `aria-current`, «Дублі» с правом и без, `/p/<код>/`, логотип, меню телефона, axe на панели и на меню телефона.
- `pnpm vitest run apps/web/src/routes/auth/auth-pages.test.tsx apps/web/src/i18n/i18n.test.ts apps/web/src/layout/app-layout.test.tsx` — exit 0, 43 теста.
- Пять мутантов (порядок, `exact` логотипа, признак узкой панели, право на «Дублі», переход стартового экрана) — каждый даёт exit 1 в `app-layout.test.tsx`.
- `gate fast` — exit 0 (lint, typecheck).
- Раунд 1 доработки (красный e2e в CI: помощник входа `signIn` в `e2e/support/app.ts` ждал старый адрес `/p/<код>/`): теперь он ждёт `/p/<код>/deals` с параметрами и заголовок «Угоди»; те же ожидания поправлены в `e2e/acceptance.spec.ts` и `e2e/fields-acceptance.spec.ts`. `pnpm exec playwright test --project desktop` — exit 0, 9 тестов.

## Проверить себя

1. Почему подпись в узкой панели скрыта через `clip-path` и `opacity`, а не `display: none`?
   - Ответ: подпись — единственный текст ссылки и её доступное имя; `display: none` убрало бы её из имени, и ссылка осталась бы без имени.
   - Строки: `apps/web/src/layout/app-layout.css:212-213`
2. Почему логотип не отмечен активным на канбане, хотя ведёт туда?
   - Ответ: он ссылается на `/p/<код>` с `exact: true`; на этом адресе никто не остаётся — стартовый экран сразу уходит на канбан.
   - Строки: `apps/web/src/layout/app-nav.tsx:80-82`

## 9. Что нашёл review и что осталось

> VERIFIED (08b2b3c319c572d818372bca6623e2dfb924a5e2): перебазирование без изменения диффа тикета — git patch-id совпадает с проверенным ddda8e1c26c7b942aed1c5bb83a996374b6368a7 (e4e7997b17b530ef798e713770957f7586755ab7). CI зелёный: https://github.com/ripandtear21/alpi-crm/actions/runs/47539107108
> Не проверено: закрытие подсказки клавишей Escape (WCAG 1.4.13); полный test/e2e локально (правило проекта).
