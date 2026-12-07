# Панель над канбаном: три строки как в Pipedrive, одна высота контролов, края по доске

Type: task
Status: done 2026-12-07T02:00Z
PR: #266
Branch: crm-pipedrive-look/50
Blocked by: 12, 48
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 1, 19; скриншоты `01-deals-kanban`, `22-manager-kanban`, `16-avatar-menu`, `03-deals-list` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §2.1. Блокирован тикетами 12 (панель списка сделок, в работе — общий компонент панели строится после неё) и 48 (п. 1 правит `kanban-page.tsx`).

## Что сделать

Сейчас панель над канбаном занимает около 200 px, элементы одной строки стоят на разной высоте (38 и 33 px), подпись «Воронка» сдвигает выбор воронки вниз, «+ Угода» ниже остальных, закреплённые фильтры — голые ссылки, края ссылок не совпадают с краями доски.

1. Общий компонент панели раздела (`components/page-toolbar/**`, новое): строки `display: flex; align-items: center`, все контролы одной высоты 36 px и одного радиуса; слоты «слева» и «справа». Его же берут панели списков (тикет 51) и задач (тикет 52).
2. Канбан на этом компоненте, порядок §2.1:
   - строка 1: [переключатель видов][+ Угода] … [счётчик «N угод»][воронка ▾][фильтр ▾][⋯];
   - строка 2: закреплённые фильтры слева — чипы 30 px (сейчас ссылки), справа «↓ Сортувати за: … ▾» с промежутком 4 px между стрелкой и текстом;
   - строка 3: «Додати умову» слева, «Показати закриті угоди» справа.
3. Подпись «Воронка» над выбором воронки убрать (доступное имя остаётся у `select`/кнопки).
4. Края: у ссылок и чипов панели нет горизонтального padding; левый и правый края всех строк совпадают с краями доски (сейчас 72 против 60 px слева, 1404 против 1416 px справа).
5. Заголовок «Угоди» здесь не трогать: видимый H1 раздела убирает тикет 63 вместе с названием в верхней панели.
6. Кнопка создания — зелёная, как в Pipedrive. Этот тикет заводит её вид для всех панелей: токен цвета (светлая и тёмная тема, контраст текста не ниже 4.5:1) в `apps/web/src/styles/tokens.css` и вариант кнопки создания в компоненте панели. На канбане «+ Угода» сейчас лавандовая (главная кнопка дизайн-системы) — перевести на зелёную без тени. Списки («+ Угода», которую тикет 12 сделал лавандовой, «+ Людина», «+ Організація») переводит тикет 51, «+ Задача» — тикет 52.

## Решение владельца

2026-12-06 («делай все что надо»): видимый H1 разделов убрать, название раздела — в верхней панели, как в Pipedrive (`docs/research/pipedrive-screens.md:68`); то и другое делает тикет 63. Кнопки создания («+ Угода», «+ Людина», «+ Організація», «+ Задача») — зелёные, как в Pipedrive (`pipedrive-screens.md:146`), а не главная лавандовая кнопка дизайн-системы.

## Where in code

- `apps/web/src/components/page-toolbar/**` (новое)
- `apps/web/src/styles/tokens.css` (зелёный цвет кнопки создания), `apps/web/src/styles/tokens.test.ts`
- `apps/web/src/routes/deals/kanban-page.tsx`, `apps/web/src/routes/deals/kanban.css`
- `apps/web/src/components/view-switcher/view-switcher.css` (высота 36 px)
- `apps/web/src/components/filter-menu/pinned-filters.tsx`, `quick-conditions.tsx`, `filter-menu.css`
- `apps/web/src/locales/{uk,ru}/deals.json` (если меняются подписи)
- тесты рядом (`kanban-page.test.tsx`)

## Done when

- [ ] Тест канбана: порядок элементов в трёх строках как в §2.1; у выбора воронки есть доступное имя без видимой подписи; закреплённые фильтры — кнопки; «+ Угода» — вариант кнопки создания.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 (describe тикета crm-pipedrive-look/50) · mac - · d04c7fadc94198254d42f02d33771394481c71f1
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 и `pnpm vitest run apps/web/src/components/page-toolbar` exit 0 (доработка PR #266: кнопка закрытых сделок у правого края строки 3) · mac - · d721f243fdd54b6c522e3c46e4f01ef6f2377fab
  - evidence: review pass · PR #266 · - - · bb0c0868ad07898b4f5ceece32e8a59fc1302e4d
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: все контролы строки на одной оси, высота 36 px, края строк совпадают с краями доски; панель не выше 3 строк.
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/components/page-toolbar` exit 0 (axe панели в happy-dom) · mac - · d04c7fadc94198254d42f02d33771394481c71f1
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/page-toolbar` exit 0 (axe панели в happy-dom) · mac - · d721f243fdd54b6c522e3c46e4f01ef6f2377fab
  - evidence: review pass · PR #266 · - - · bb0c0868ad07898b4f5ceece32e8a59fc1302e4d
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 (новых строк нет) · mac - · d04c7fadc94198254d42f02d33771394481c71f1
  - evidence: review pass · PR #266 · - - · bb0c0868ad07898b4f5ceece32e8a59fc1302e4d
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47721362886 · ci - · bb0c0868ad07898b4f5ceece32e8a59fc1302e4d

## Результат
