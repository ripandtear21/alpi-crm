# Меню аватара и страница «Особисті налаштування»

Type: task
Status: done 2026-12-06T02:08Z
PR: #222
Branch: crm-pipedrive-look/06
Blocked by: 03, 04
Source: решение владельца 2026-12-04 (пункт 2 — «профиль»; пункт 3); .scratch/crm-pipedrive-look/spec.md («Каркас», «Профиль и личные настройки»); docs/research/pipedrive-parity.md (строки 1.8, 0.1, 0.3); экран Pipedrive — docs/research/pipedrive-screens.md (§1.4 «Меню пользователя», §0 «Персональные настройки»)

## Что сделать

Повторяет меню пользователя Pipedrive (`pipedrive-screens.md` §1.4) в объёме CRM.

1. Аватар в шапке (`layout/app-header.tsx`, сейчас `disabled`) — кнопка-меню: круг с инициалами, имя и email сверху, пункты «Особисті налаштування» и «Вийти» (`auth.signOut()` и переход на `/sign-in`). Управление с клавиатуры, роли ARIA меню.
2. Страница `/p/<код>/profile` (`apps/web/src/routes/profile/**`, маршрут в `router.tsx`): имя и email (только чтение), «Мова», «Формат дат і чисел» (`dmy` — «04.12.2026, 1 234,56 €», `us` — «Dec 4, 2026, €1,234.56»), «Формат часу» (24 / 12 годин), «Тема» (светлая / тёмная / как в системе), ссылки «Змінити пароль» (`/change-password`) и «Двофакторна автентифікація» (`/two-factor-setup`). Пример под каждым форматом. Изменение сохраняется сразу (`PUT /api/me/preferences`), экран применяет его без перезагрузки.
3. Переключатели языка и темы уходят из шапки (`app-header.tsx`) на эту страницу.
4. Переводы — `layout`, новое пространство `profile` (регистрация в `apps/web/src/i18n/resources.ts`).
5. `GLOSSARY.md` — термины «Боковая панель сделки», «Личные настройки», «Настройки вида» (тексты — spec.md, «Термины»).
6. Долг тикета 04 (узкий раунд PR #213, 2026-12-05): `apps/web/src/format/format-provider.tsx:69-74` — после `PUT` `cancelQueries(['preferences', userId])` отменяет `GET` открытого проекта Y без данных, и повторного запроса нет до фокуса окна. С переключателями формата на этой странице это становится достижимо: сменить формат дат в проекте X и, пока `PUT` в пути, перейти в проект Y, — Y показывает настройки X. Не отменять запрос открытого проекта или запросить его снова после отмены; тест на этот переход (воспроизведение — тест проверяющего тикета 04: `save({ dateFormat: 'us' })` при удержанных `GET` Y и `PUT`).

## Where in code

- `apps/web/src/layout/app-header.tsx`
- `GLOSSARY.md`
- `apps/web/src/routes/profile/**` (новое)
- `apps/web/src/router.tsx`
- `apps/web/src/i18n/resources.ts`
- `apps/web/src/format/format-provider.tsx` — п. 6
- `apps/web/src/locales/{uk,ru}/layout.json`, `profile.json` (новое)
- тесты рядом

## Done when

- [ ] Тест меню: открывается мышью и клавиатурой, «Вийти» вызывает выход и ведёт на `/sign-in`, «Особисті налаштування» открывает страницу.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/app-header.test.tsx` exit 0 · mac - · 785e0cd2bd6be3b837d727604722af15321b94e2
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/app-header.test.tsx apps/web/src/routes/auth/auth-pages.test.tsx` exit 0 (раунд 1: выход при 503 настоящего клиента) · mac - · fd47c2beefe6015d72721b00c12f1905b9c6e6ef
  - evidence: review pass · PR #222 · - - · e633e20f46baff8bd1c12e3613315616bcce6617
- [ ] Тест страницы: смена формата и времени сохраняется и сразу меняет пример; смена языка меняет интерфейс без перезагрузки; ссылки на смену пароля и 2FA ведут по адресам.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/profile/profile-page.test.tsx` exit 0 · mac - · 785e0cd2bd6be3b837d727604722af15321b94e2
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/profile/profile-page.test.tsx` exit 0 (раунд 1: отказ PUT по полям) · mac - · fd47c2beefe6015d72721b00c12f1905b9c6e6ef
  - evidence: review pass · PR #222 · - - · e633e20f46baff8bd1c12e3613315616bcce6617
- [ ] Тест: смена формата дат в проекте X и переход в проект Y, пока `PUT` в пути, — Y получает свои настройки с сервера (п. 6).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/format/format-provider.test.tsx` exit 0 · mac - · 785e0cd2bd6be3b837d727604722af15321b94e2
  - evidence: review pass · PR #222 · - - · e633e20f46baff8bd1c12e3613315616bcce6617
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/app-header.test.tsx apps/web/src/routes/profile/profile-page.test.tsx` exit 0 (axeViolations) · mac - · 785e0cd2bd6be3b837d727604722af15321b94e2
  - evidence: review pass · PR #222 · - - · e633e20f46baff8bd1c12e3613315616bcce6617
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px и 390 px).
  - evidence: screenshot pass · Playwright page.screenshot на собранном клиенте ветки (vite build + vite preview, API подменён): /tmp/cpl-w3/impl-06/shots/{profile,menu}-{1440,390}-{light,dark}.png · mac dev · 785e0cd2bd6be3b837d727604722af15321b94e2
  - evidence: screenshot pass · раунд 1, переснято после конца анимации меню: /tmp/cpl-w3/impl-06/shots-r1b/{profile,menu}-{1440,390}-{light,dark}.png (Playwright на собранном клиенте ветки, API подменён) · mac dev · fd47c2beefe6015d72721b00c12f1905b9c6e6ef
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 785e0cd2bd6be3b837d727604722af15321b94e2
  - evidence: review pass · PR #222 · - - · e633e20f46baff8bd1c12e3613315616bcce6617
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47588634465 · ci - · e633e20f46baff8bd1c12e3613315616bcce6617

## Результат

- Меню аватара — `ui/menu.tsx` с новым необязательным `header` (имя и email над пунктами; фокус на него не встаёт). Вне проекта пункта «Особисті налаштування» нет: страница живёт в адресе проекта.
- Страница `/p/<код>/profile` — `routes/profile/profile-page.tsx`: поля-списки «Мова», «Формат дат і чисел», «Формат часу», «Тема»; под форматами — пример текущего выбора (дата и сумма 1234,56 €, время 15:13). Отказ `PUT` показывается сообщением под полями (закрыт `shortcut:` тикета 04 в `format-provider.tsx`); сообщение держится, пока последнее сохранение хоть одного поля отклонено: успех другого поля и опоздавший ответ старого `PUT` того же поля его не снимают.
- Тема «Як у системі» — `clearStoredTheme()` в `layout/theme.ts`; подписка на тему системы перенесена из переключателя темы в шапку каркаса (`app-header.tsx`). Переключатели языка и темы остались на экранах входа.
- П. 6: после `PUT` активный запрос другого проекта, отменённый без данных, спрашивается снова (`refetchQueries`, `format-provider.tsx`); проект с данными в кэше повторно не спрашивается.
- Решено без владельца, подтвердить (решения оркестратора 2026-12-06):
  1. Ссылки «Змінити пароль» и «Двофакторна автентифікація» — только адреса `/change-password` и `/two-factor-setup`. Долг: эти маршруты открываются лишь при первом входе (временный пароль, 2FA не включена); пользователь со сменённым паролем и включённой 2FA попадает с них на `/`. Смена пароля и управление 2FA для такого пользователя — отдельный тикет.
  2. Вне списка файлов оркестратор разрешил `apps/web/src/ui/menu.tsx` (prop `header`), `apps/web/src/layout/theme.ts` (`readSavedTheme`, `clearStoredTheme`) и в раунде 1 `apps/web/src/routes/auth/auth-api.ts` (`signOut` при отказе API). Стили шапки в `layout/app-layout.css` — правка вне списка, принята оркестратором.
- Раунд 1: `signOut` клиента входа (`routes/auth/auth-api.ts`) отклоняется, если `/api/auth/sign-out` ответил не 2xx. Меню аватара тогда показывает уведомление и остаётся на экране; «Увійти іншим користувачем» на настройке 2FA показывает «Не вдалося зв’язатися із сервером» вместо перехода на вход при открытой сессии.
