# Каркас: верхняя панель на одной оси, инициалы только из букв, фон на всю высоту страницы

Type: task
Status: open
Blocked by: 21, 48, 53, 57, 61
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 18, 21; скриншоты всех экранов, для фона — `06-deal-card-full`, `10-contact-page-full`, `12-organization-page-full` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §1.2; spec «Каркас» (`.scratch/crm-pipedrive-look/spec.md:131`). Блокирован: 21 правит `app-header.tsx` (быстрое добавление «+»); 48 правит `app-layout.css` (п. 2); 57 правит `search-bar.css`; 53 и 61 правят `deal-header.tsx` и `deal-card.tsx`, где заменяется `initials`.

## Что сделать

Верхняя панель (п. 18): выбор проекта, поиск и «Дублів: 7» разной высоты (34, 38 и 26 px); в аватаре «А(» — второй знак взят из «(тестовий)»; счётчик «1» залезает на колокольчик и почти касается аватара; логотип повторён и в шапке, и в левом меню.

1. Контролы панели — высота 36 px, аватар 32 px, `align-items: center`.
2. Инициалы — только из букв (`initials`, `app-header.tsx:129`, берёт первый знак слова, в том числе скобку). Та же логика есть в `components/deal-card/deal-card.tsx:30` и `routes/deals/$dealId/deal-header.tsx:321` — вынести одну функцию и взять её во всех трёх местах.
3. Счётчик уведомлений: `top: -4px; right: -6px`, до аватара 16 px.
4. Второй логотип: убрать знак из шапки (`app-header__brand`), оставить логотип первым пунктом левой панели — так spec (`spec.md:133`: порядок левой панели начинается с логотипа) и Pipedrive (§1.1, §1.2: в верхней панели слева — название раздела, а не логотип). На телефоне, где левая панель скрыта за кнопкой меню, знак в шапке оставить. Название раздела в шапке — вопрос тикета 50.

Фон (п. 21): сетка и градиент кончаются около 900 px, при прокрутке видна граница посреди блока.

5. Сначала воспроизвести в браузере прокруткой: у `body` уже `background-attachment: fixed` (`apps/web/src/styles/base.css:27`), а свечение `body::before` — `position: fixed; height: 70vh` (`base.css:29–36`); граница может быть артефактом снимка во всю высоту страницы. Если граница видна и при прокрутке — найти контейнер, который рисует свой фон на высоту экрана (`app-layout.css`, `min-height: calc(100vh - var(--header-h))` на `:162`), и перенести фон на `html`/`body` с `min-height: 100%`. Если это артефакт снимка — записать в «Результат» и ничего не менять.

## Where in code

- `apps/web/src/layout/app-header.tsx`, `apps/web/src/layout/app-layout.css`
- `apps/web/src/layout/duplicates-counter.tsx`, `apps/web/src/layout/notifications-bell.tsx`, `notifications-bell.css`
- `apps/web/src/components/project-switcher/project-switcher.tsx`
- `apps/web/src/components/search-bar/search-bar.css` (высота поля)
- `apps/web/src/components/deal-card/deal-card.tsx`, `apps/web/src/routes/deals/$dealId/deal-header.tsx` (только замена `initials` на общую функцию)
- `apps/web/src/styles/base.css`
- тесты рядом (`app-header.test.tsx`)

## Done when

- [ ] Тест `initials`: «Анна (тестовий)» → «А», «Анна Коваль» → «АК», имя без букв → первая буква email; во всех трёх местах одна функция.
- [ ] Тест шапки: знака-логотипа в шапке нет, ссылка-логотип в левой панели есть.
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: контролы шапки одной высоты на одной оси, счётчик не налезает на колокольчик; длинная страница сделки прокручена вниз — фон без границы.
- [ ] Проверка axe без нарушений.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
