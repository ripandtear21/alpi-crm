# Задачи: одна панель для списка и календаря

Type: task
Status: open
Blocked by: 15, 48, 50
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 3; скриншоты `13-tasks-list`, `14-calendar-week` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экраны Pipedrive — `docs/research/pipedrive-screens.md` §5.1, §5.2; spec («Задачи», `.scratch/crm-pipedrive-look/spec.md:170`). Блокирован: 15 и 48 правят `tasks-page.tsx`; 50 — общий компонент панели.

## Что сделать

Сейчас панель задач — 4 ряда, над таблицей зазор около 60 px; «Я ▾» (36 px, радиус 10 px) рядом с чипами 30 px; 22 иконки типов одним рядом; переключатель «Список / Календар» на списке слева, на календаре справа; кнопка создания на списке «+ Задача», на календаре серая «Нова задача».

1. Одна панель для обоих видов на компоненте тикета 50. Ряд 1: сегментный переключатель «Список | Календар» и «+ Задача» слева, справа счётчик и фильтр. Ряд 2: «Усі» и типы слева, период справа (`justify-content: space-between`).
2. Типы сверх 12–14 — в «▾» с флажками (так spec, `spec.md:170`, и Pipedrive §5.1).
3. «Я ▾» — пилюля 30 px, как чипы.
4. Отступ от панели до таблицы 12–16 px.
5. На календаре кнопка создания — та же «+ Задача», что на списке.

## Вопрос владельцу

**Цвет главной кнопки создания.** Отчёт (п. 3) просит «+ Задача» «в цвете главной кнопки», потому что зелёная — единственная такая в приложении. Spec и тикеты эпика требуют зелёную кнопку создания, как в Pipedrive: `.scratch/crm-pipedrive-look/spec.md:170` («зелёная «+ Задача»»), `issues/35-tasks-new-button-type-chips.md:17`, `issues/12-deals-list-switcher-new-deal.md:10` («зелёная «+ Угода»»), `issues/20-new-contact-org-buttons.md:12` («зелёная «+ Людина»»); Pipedrive — `docs/research/pipedrive-screens.md:146`, `:544`. При этом spec берёт цвета из дизайн-системы (`spec.md:129`), а у неё главная кнопка — лавандовая (`docs/design/actum-design-system.md:211`, `:1094`), и «+ Угода» на канбане сейчас лавандовая. Варианты: (А) все кнопки создания («+ Угода», «+ Людина», «+ Організація», «+ Задача») зелёные, как в Pipedrive — правило записать в spec «Подтверждено владельцем»; (Б) все — главная кнопка дизайн-системы, а зелёные в тикетах 12, 20, 35 — заменить. До ответа цвет не менять: кнопки только выравниваются.

## Where in code

- `apps/web/src/routes/tasks/tasks-page.tsx`, `tasks-page.css`
- `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx`, `tasks-calendar-page.css`
- `apps/web/src/components/task-type-chips/task-type-chips.tsx`, `task-type-chips.css`
- `apps/web/src/components/view-switcher/**` или `ui-segmented` в `apps/web/src/ui/ui.css` (переключатель «Список | Календар»)
- `apps/web/src/locales/{uk,ru}/tasks.json`, `calendar.json`
- тесты рядом

## Done when

- [ ] Тест: на списке и календаре одна и та же панель — переключатель и «+ Задача» слева в одном порядке; типов в ряду не больше 14, остальные в «▾».
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px списка и календаря: панель в 2 ряда, переключатель на одном месте, отступ до таблицы 12–16 px.
- [ ] Проверка axe без нарушений.
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
