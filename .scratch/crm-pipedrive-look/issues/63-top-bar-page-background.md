# Каркас: верхняя панель на одной оси, инициалы только из букв, фон на всю высоту страницы

Type: task
Status: open
Blocked by: 21, 48, 50, 51, 52, 53, 57, 59, 60, 61, 62, 65
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 18, 21; скриншоты всех экранов, для фона — `06-deal-card-full`, `10-contact-page-full`, `12-organization-page-full` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §1.2; spec «Каркас» (`.scratch/crm-pipedrive-look/spec.md:131`). Блокирован: 21 правит `app-header.tsx` (быстрое добавление «+»); 48 правит `app-layout.css` (п. 2); 57 правит `search-bar.css`; 53 и 61 правят `deal-header.tsx` и `deal-card.tsx`, где заменяется `initials`; 50, 51, 52, 59, 60, 62 правят страницы разделов, где скрывается `<h1>`.

## Что сделать

Верхняя панель (п. 18): выбор проекта, поиск и «Дублів: 7» разной высоты (34, 38 и 26 px); в аватаре «А(» — второй знак взят из «(тестовий)»; счётчик «1» залезает на колокольчик и почти касается аватара; логотип повторён и в шапке, и в левом меню.

1. Контролы панели — высота 36 px, аватар 32 px, `align-items: center`.
2. Инициалы — только из букв (`initials`, `app-header.tsx:129`, берёт первый знак слова, в том числе скобку). Та же логика есть в `components/deal-card/deal-card.tsx:30` и `routes/deals/$dealId/deal-header.tsx:321` — вынести одну функцию и взять её во всех трёх местах.
3. Счётчик уведомлений: `top: -4px; right: -6px`, до аватара 16 px.
4. Второй логотип: убрать знак из шапки (`app-header__brand`), оставить логотип первым пунктом левой панели — так spec (`spec.md:133`: порядок левой панели начинается с логотипа) и Pipedrive (§1.1, §1.2: в верхней панели слева — название раздела, а не логотип). На телефоне, где левая панель скрыта за кнопкой меню, знак в шапке оставить.
5. Название раздела — слева в верхней панели, как в Pipedrive (`docs/research/pipedrive-screens.md:68`; решение владельца 2026-12-06, записано в тикете 50). Этот тикет — единственный, кто его выводит: шапка берёт название по текущему адресу («Угоди», «Контакти», «Організації», «Задачі», «Налаштування» и т. п.; на странице записи — название раздела, к которому она относится). Текст — не заголовок. Переводы — `layout`.
6. Видимый `<h1>` экранов разделов убрать в этом же тикете: `<h1>` остаётся только для чтения с экрана (класс `.visually-hidden`, `apps/web/src/styles/base.css:125`). Экраны (строки на `main` 253e7b44 — перед правкой сверить):
   - канбан — `routes/deals/kanban-page.tsx:374`, `:460`, `:766`;
   - списки — `routes/deals/list/list-view.tsx:521` (сделки), `routes/contacts/contacts-list-page.tsx:55`, `routes/organizations/organizations-list-page.tsx:53`;
   - задачи — `routes/tasks/tasks-page.tsx:638`, `routes/tasks/calendar/tasks-calendar-page.tsx:240`.

Фон (п. 21): сетка и градиент кончаются около 900 px, при прокрутке видна граница посреди блока.

7. Сначала воспроизвести в браузере прокруткой: у `body` уже `background-attachment: fixed` (`apps/web/src/styles/base.css:27`), а свечение `body::before` — `position: fixed; height: 70vh` (`base.css:29–36`); граница может быть артефактом снимка во всю высоту страницы. Если граница видна и при прокрутке — найти контейнер, который рисует свой фон на высоту экрана (`app-layout.css`, `min-height: calc(100vh - var(--header-h))` на `:162`), и перенести фон на `html`/`body` с `min-height: 100%`. Если это артефакт снимка — записать в «Результат» и ничего не менять.

## Where in code

- `apps/web/src/layout/app-header.tsx`, `apps/web/src/layout/app-layout.css`
- `apps/web/src/layout/duplicates-counter.tsx`, `apps/web/src/layout/notifications-bell.tsx`, `notifications-bell.css`
- `apps/web/src/components/project-switcher/project-switcher.tsx`
- `apps/web/src/components/search-bar/search-bar.css` (высота поля)
- `apps/web/src/components/deal-card/deal-card.tsx`, `apps/web/src/routes/deals/$dealId/deal-header.tsx` (только замена `initials` на общую функцию)
- `apps/web/src/styles/base.css`
- `apps/web/src/routes/deals/kanban-page.tsx`, `apps/web/src/routes/deals/list/list-view.tsx`, `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`, `apps/web/src/routes/tasks/tasks-page.tsx`, `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx` (только скрыть `<h1>`)
- `apps/web/src/locales/{uk,ru}/layout.json` (названия разделов, если их ещё нет)
- тесты рядом (`app-header.test.tsx`)

## Done when

- [ ] Тест `initials`: «Анна (тестовий)» → «А», «Анна Коваль» → «АК», имя без букв → первая буква email; во всех трёх местах одна функция.
- [ ] Тест шапки: знака-логотипа в шапке нет, ссылка-логотип в левой панели есть; слева в шапке название раздела по адресу (канбан, список сделок, контакты, организации, задачи, страница сделки); на этих экранах `<h1>` есть и скрыт визуально.
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: контролы шапки одной высоты на одной оси, счётчик не налезает на колокольчик; длинная страница сделки прокручена вниз — фон без границы.
- [ ] Проверка axe без нарушений.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
