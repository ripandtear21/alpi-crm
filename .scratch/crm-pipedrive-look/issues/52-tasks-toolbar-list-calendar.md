# Задачи: одна панель для списка и календаря

Type: task
Status: done 2026-12-07T05:35Z
PR: #280
Blocked by: 15, 48, 50
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 3; скриншоты `13-tasks-list`, `14-calendar-week` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экраны Pipedrive — `docs/research/pipedrive-screens.md` §5.1, §5.2; spec («Задачи», `.scratch/crm-pipedrive-look/spec.md:170`). Блокирован: 15 и 48 правят `tasks-page.tsx`; 50 — общий компонент панели.

## Что сделать

Сейчас панель задач — 4 ряда, над таблицей зазор около 60 px; «Я ▾» (36 px, радиус 10 px) рядом с чипами 30 px; 22 иконки типов одним рядом; переключатель «Список / Календар» на списке слева, на календаре справа; кнопка создания на списке «+ Задача», на календаре серая «Нова задача».

1. Одна панель для обоих видов на компоненте тикета 50. Ряд 1: сегментный переключатель «Список | Календар» и «+ Задача» слева, справа счётчик и фильтр. Ряд 2: «Усі» и типы слева, период справа (`justify-content: space-between`).
2. Типы сверх 12–14 — в «▾» с флажками (так spec, `spec.md:170`, и Pipedrive §5.1).
3. «Я ▾» — пилюля 30 px, как чипы.
4. Отступ от панели до таблицы 12–16 px.
5. На календаре кнопка создания — та же «+ Задача», что на списке: зелёная, на варианте кнопки создания из тикета 50.
6. Заголовки экранов задач здесь не трогать: видимый H1 раздела убирает тикет 63 вместе с названием в верхней панели.

## Решение владельца

2026-12-06 («делай все что надо»): вариант (А) — все кнопки создания («+ Угода», «+ Людина», «+ Організація», «+ Задача») зелёные, как в Pipedrive (`docs/research/pipedrive-screens.md:146`, `:544`; `spec.md:170`), а не главная лавандовая кнопка дизайн-системы. Вид кнопки заводит тикет 50 (и переводит канбан), списки переводит тикет 51, задачи — этот тикет. Видимый H1 разделов тоже убирается — это делает тикет 63 (решение записано в тикете 50).

## Where in code

- `apps/web/src/routes/tasks/tasks-page.tsx`, `tasks-page.css`
- `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx`, `tasks-calendar-page.css`
- `apps/web/src/components/task-type-chips/task-type-chips.tsx`, `task-type-chips.css`
- `apps/web/src/components/view-switcher/**` или `ui-segmented` в `apps/web/src/ui/ui.css` (переключатель «Список | Календар»)
- `apps/web/src/locales/{uk,ru}/tasks.json`, `calendar.json`
- тесты рядом

## Done when

- [ ] Тест: на списке и календаре одна и та же панель — переключатель и «+ Задача» слева в одном порядке; типов в ряду не больше 14, остальные в «▾».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx apps/web/src/components/task-type-chips --testTimeout=30000` exit 0 (describe тикета crm-pipedrive-look/52: одна форма панели, не больше 14 чипов) · mac - · 926cd87bd6873bc7bed26917775a4449df0e6b16
  - evidence: review pass · PR #280 · - - · d0a9a60630e14be10f0013e828a9a4a91cb3ec13
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px списка и календаря: панель в 2 ряда, переключатель на одном месте, отступ до таблицы 12–16 px.
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx --testTimeout=30000` exit 0 (axe панели списка и календаря в happy-dom) · mac - · 926cd87bd6873bc7bed26917775a4449df0e6b16
  - evidence: review pass · PR #280 · - - · d0a9a60630e14be10f0013e828a9a4a91cb3ec13
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 (из calendar.json uk и ru убраны неиспользуемые screen.* и newTask) · mac - · 926cd87bd6873bc7bed26917775a4449df0e6b16
  - evidence: review pass · PR #280 · - - · d0a9a60630e14be10f0013e828a9a4a91cb3ec13
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47752704309 · ci - · d0a9a60630e14be10f0013e828a9a4a91cb3ec13

## Результат
