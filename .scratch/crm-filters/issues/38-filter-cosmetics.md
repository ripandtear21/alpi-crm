# Косметика фильтров из приёмки: звёздочка у «Я», люди по алфавиту, исчезающее «Фільтр … збережено.», адрес без кавычек, имя поля «Неактивна (днів)»

Type: task
Status: done 2026-12-05T18:45Z
PR: #208
Branch: crm-filters/38
Risk: —
Blocked by: None — can start immediately
Source: owner-check fail 2026-12-05 of crm-filters 11, item 6 — 30-rework-11-item-6.md («плюс косметика из отчёта»); .scratch/crm-filters/spec.md («Меню «Фільтр»»: «Звёздочка — у каждой строки вкладок «Власники» и «Фільтри»»; адрес `?closed=1`)

## Что сделать

Приоритет: **косметика**. Пункт отчёта «„Фільтр“ вместо названия команды на кнопке» здесь не делается: его причина — пустой список команд у менеджера, исправляет тикет 33 (команды во «Власники»).

1. **Звёздочка у «Я».** Во «Власники» у строк «Усі» и «Я» нет звёздочки (`apps/web/src/components/filter-menu/filter-menu.tsx:240-255`; у людей и команд — `starAction`, строки 227, 235). «Я» получает звёздочку — это «Обране» человека с id самого пользователя (`PUT /v1/filter-favorites/users/:userId`, уже есть); в «Обране» строка подписана «Я». «Усі» — вопрос владельцу (ниже), до ответа без звёздочки.
2. **Люди по украинскому алфавиту.** «Ірина Остапчук» стоит перед «Адміністратор»: сервер сортирует по кодам символов (`apps/api/src/deals/board.ts:996`, `orderBy('u.name')`). Меню сортирует людей и команды само — `Intl.Collator('uk')` (в `filter-menu.tsx`, вкладки «Власники» и «Обране», строки 258-291); сервер не трогать (файл `board.ts` правит тикет 37).
3. **Сообщение о сохранении исчезает.** «Фільтр «…» збережено.» и «Фільтр видалено.» висят, пока не уйдёшь со страницы: `list-view.tsx:404`, `:412`; `kanban-page.tsx:573`, `:581`; `tasks-page.tsx:416`, `:424`; строка быстрых условий — `quick-conditions.tsx:145-147`. Сообщение-статус о сохранении и удалении фильтра скрывается через 5 секунд и при следующем выборе в меню; ошибки (`alert`) остаются. Общий способ — свойство автоскрытия у `Notice` (`apps/web/src/ui/feedback.tsx`) или маленький хук рядом, вызовы — по одной строке.
4. **Адрес без кавычек.** В адресе `q="[{\"field\":…}]"` и `closed="1"` вместо `q=[…]` и `closed=1` (`spec.md`: `?closed=1`): роутер по умолчанию пишет строки, похожие на JSON или число, в кавычках. `createRouter` (`apps/web/src/router.tsx:820`) получает свои `parseSearch` / `stringifySearch`: строки — как есть, без JSON-кавычек; старые ссылки с кавычками по-прежнему открываются (`closed` уже принимает `1` и `'1'` — `router.tsx:349-350`).
5. **Имя поля «Неактивна (днів)».** Проверка видела в дереве доступности безымянный `textbox`. В коде поле обёрнуто в `<label>` с текстом (`apps/web/src/routes/settings/pipelines-page.tsx:396-409`), то есть имя должно быть. Сначала тест: `getByRole('spinbutton', { name: 'Неактивна (днів)' })` в форме этапа; падает — исправить (явный `id`/`htmlFor` или `aria-label`); проходит — пункт закрыть тестом, в «Результат» записать, что дефект в коде не подтвердился.

Вопрос владельцу (не блокирует п. 1–5): звёздочка у «Усі» — в «Обране» хранятся фильтры, люди и команды; «Усі» — ни то, ни другое. Сделать звёздочку у «Усі» (нужен новый вид записи «Обране» в базе и API) или поправить `spec.md` «Звёздочка — у каждой строки» на «у каждой строки, кроме «Усі»»?

## Where in code

- `apps/web/src/components/filter-menu/filter-menu.tsx`, `filter-menu.test.tsx`
- `apps/web/src/ui/feedback.tsx` (автоскрытие) и его тест; одна строка у вызовов в `apps/web/src/routes/deals/list/list-view.tsx`, `apps/web/src/routes/deals/kanban-page.tsx`, `apps/web/src/routes/tasks/tasks-page.tsx`, `apps/web/src/components/filter-menu/quick-conditions.tsx`
- `apps/web/src/router.tsx` и тест маршрутов (`apps/web/src/router.test.tsx` или рядом)
- `apps/web/src/routes/settings/pipelines-page.tsx` и его тест
- `apps/web/src/locales/uk/filters.json`, `apps/web/src/locales/ru/filters.json` — подпись «Я» в «Обране», если нужна
- `apps/web/src/ui/feedback.test.tsx`, `apps/web/src/routes/deals/list/list-menu.test.tsx` — тесты автоскрытия (на экране списка)
- `apps/web/src/routes/deals/list/lists.test.tsx` — ссылка «Канбан»: `filter={…}` без JSON-кавычек
- `.scratch/crm-filters/stories/38-filter-cosmetics.md` — Code story PR

## Done when

- [ ] Тест меню: у «Я» есть звёздочка; нажатие — «Я» во «Обране»; люди во «Власники» идут по украинскому алфавиту («Адміністратор» перед «Ірина», «Ірина» после «Ігор»).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/filter-menu.test.tsx` exit 0 · mac - · 587173ec27be2893c8aa44067883a64ba97b785d
  - evidence: review pass · PR #208 · - - · c678d3a2e924c38a01e718df278b62b6879a9de5
- [ ] Тест: «Фільтр «…» збережено.» исчезает через 5 секунд (фейковые таймеры) и при выборе другого фильтра; сообщение об ошибке остаётся.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/ui/feedback.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx` exit 0 · mac - · 587173ec27be2893c8aa44067883a64ba97b785d
  - evidence: review pass · PR #208 · - - · c678d3a2e924c38a01e718df278b62b6879a9de5
- [ ] Тест роутера: выбор быстрого условия и «Показати закриті угоди» дают адрес `q=[…]` и `closed=1` без JSON-кавычек; старый адрес с `closed="1"` и `q="[…]"` открывает тот же выбор.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/router.test.tsx` exit 0 · mac - · 587173ec27be2893c8aa44067883a64ba97b785d
  - evidence: review pass · PR #208 · - - · c678d3a2e924c38a01e718df278b62b6879a9de5
- [ ] Тест: поле «Неактивна (днів)» находится по роли и имени.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/pipelines-page.test.tsx` exit 0 · mac - · 587173ec27be2893c8aa44067883a64ba97b785d
  - evidence: review pass · PR #208 · - - · c678d3a2e924c38a01e718df278b62b6879a9de5
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47555089409 · ci - · c678d3a2e924c38a01e718df278b62b6879a9de5

## Результат

1. «Я» во «Власники» получила звёздочку: это «Обране» человека с id вошедшего пользователя (`PUT/DELETE /v1/filter-favorites/users/:userId`). Меню получает id новым свойством `userId` от экрана (список, канбан, задачи). Во «Обране» эта запись подписана «Я», стоит первой среди людей и выбирает «Я». У «Усі» звёздочки нет — ждёт ответа владельца на вопрос выше; `spec.md` не менялся.
2. Люди и команды сортирует само меню через `Intl.Collator('uk')` — во «Власники», «Обране» и поиске; кириллица идёт перед латиницей. Фильтры остаются в порядке API. Сервер не тронут.
3. Новый хук `useAutoHide` в `apps/web/src/ui/feedback.tsx`: сообщение скрывается через 5 секунд (`NOTICE_HIDE_MS`). На трёх экранах автоскрытие помечено только у «Фільтр «…» збережено.» и «Фільтр видалено.» (поле `autoHide`). Остальные статусы (например «умова недоступна») и ошибки (`alert`) остаются. При выборе пункта меню сообщение и раньше сбрасывалось — теперь это закреплено тестом. Скрытый статус строки быстрых условий тоже исчезает через 5 секунд.
4. У роутера свои `parseSearch` / `stringifySearch` (`apps/web/src/router.tsx`). Строки пишутся как есть, объекты — JSON. Из адреса значения читаются строками. Старое значение в JSON-кавычках (`closed="1"`, `q="[…]"`) читается без них. Ссылка «Канбан» из списка теперь пишет `filter={…}` без кавычек.
5. Дефект в коде не подтвердился. Поле находится по роли `spinbutton` и имени «Неактивна (днів)» в форме каждого этапа, в том числе выключенное: имя даёт `<label>` вокруг поля. Пункт закрыт тестом, код поля не менялся.
