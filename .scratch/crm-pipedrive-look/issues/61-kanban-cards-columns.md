# Канбан: карточки без владельца той же высоты, колонки до низа доски, шаг иконок боковой панели

Type: task
Status: done 2026-12-07T03:44Z
PR: #275
Branch: crm-pipedrive-look/61
Blocked by: 50
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 4, 5 и часть п. 6 про иконки навигации боковой панели; скриншоты `01-deals-kanban`, `22-manager-kanban`, `02-kanban-deal-panel` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §2.2, §2.3, §3.1. Блокирован тикетом 50: оба правят `kanban-page.tsx` и `kanban.css` (а через него — после 12 и 48).

## Что сделать

Карточки (п. 4): у карточек без владельца «Взяти в роботу» стоит отдельной строкой, а нижняя строка слева пуста — такие карточки выше остальных на 60 px. У застоявшихся сделок красная точка вплотную к заголовку и при длинном названии наедет на текст.

1. «Взяти в роботу» — в нижнюю строку на место аватара: кнопка высотой 24 px слева, метка задачи и «⋯» справа.
2. Заголовку — `padding-right: 16 px` под точку застоя (или точка — в нижнюю строку).
3. Подпись «без відповідального» остаётся — в одной нижней строке с кнопкой «Взяти в роботу».

Колонки (п. 5): рамка колонки кончается там, где кончаются её карточки, низ доски рваный; пустая колонка показывает блок «Угод немає» высотой 78 px; у пустого этапа «0 ₴» без «≈», текст сдвинут относительно соседних.

4. Колонки — на всю высоту доски (`min-height: 100%`), одинаковый фон, без рамки.
5. Пустая колонка — пустая, как в Pipedrive (§2.2: «только заголовок и €0»), или бледная подпись без рамки.
6. Итог в шапке — один формат у всех этапов, «≈ 0 ₴ · 0 угод» (решение владельца по итогу, `spec.md:311`).

Боковая панель (п. 6): иконки «×», «↗», «⌃», «⌄» на левом краю панели идут с шагом 22, 48, 72, 107 px.

7. Шаг 32 px.

## Решение владельца

2026-12-06 («делай все что надо»): плашку «без відповідального» на карточке канбана оставить, как решил тикет 10 (`.scratch/crm-pipedrive-look/issues/10-kanban-card-pipedrive.md:15`); предложение отчёта (п. 4) убрать её не принимается.

## Where in code

- `apps/web/src/components/deal-card/deal-card.tsx`, `deal-card.css`
- `apps/web/src/routes/deals/kanban-page.tsx` (колонка, пустое состояние, итог), `apps/web/src/routes/deals/kanban.css` (колонки, `.deal-panel__rail`)
- `apps/web/src/routes/deals/deal-panel.tsx`
- `apps/web/src/routes/deals/list/uah-total.tsx` не править: его правит тикет 59; формат пустого итога — в `kanban-page.tsx`
- `apps/web/src/locales/{uk,ru}/deals.json`
- тесты рядом (`kanban-page.test.tsx`, тест `deal-card`)

## Done when

- [ ] Тест карточки: без владельца «Взяти в роботу» в нижней строке; высота разметки карточки не растёт на строку.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-card/deal-card.test.tsx apps/web/src/components/deal-card/deal-card-css.test.ts` exit 0 · mac - · 4a9ec94373d25a27929f52050baf27d1cabc8443
  - evidence: review pass · PR #275 · - - · 349ac7a1a79396e9be2e09fd45ad82286ca2ddcc
- [ ] Тест колонки: у пустого этапа итог «≈ 0 ₴ · 0 угод» в том же формате, что у непустого.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/kanban-css.test.ts` exit 0 · mac - · 4a9ec94373d25a27929f52050baf27d1cabc8443
  - evidence: review pass · PR #275 · - - · 349ac7a1a79396e9be2e09fd45ad82286ca2ddcc
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px канбана менеджера: колонки до низа доски, пустая колонка без блока с рамкой, карточки без владельца той же высоты; боковая панель — иконки с шагом 32 px.
  - evidence: review pass · PR #275 · - - · 349ac7a1a79396e9be2e09fd45ad82286ca2ddcc
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-card/deal-card.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 · mac - · 4a9ec94373d25a27929f52050baf27d1cabc8443
  - evidence: review pass · PR #275 · - - · 349ac7a1a79396e9be2e09fd45ad82286ca2ddcc
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 4a9ec94373d25a27929f52050baf27d1cabc8443
  - evidence: review pass · PR #275 · - - · 349ac7a1a79396e9be2e09fd45ad82286ca2ddcc
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47736582281 · ci - · 349ac7a1a79396e9be2e09fd45ad82286ca2ddcc

## Результат

- Плашка «без відповідального» стоит в строке суммы справа (`deal-card.tsx`, `.deal-card__money`), а не в нижней строке с «Взяти в роботу», как просил п. 3. В колонке 184 px у карточки 152 px ширины; плашка (около 126 px), кнопка (около 93 px), метка задачи и «⋯» (по 24 px) в одну строку не помещаются, а перенос вернул бы лишнюю строку. Плашка остаётся (решение владельца 2026-12-06), карточка без ответственного той же высоты, что с ответственным; у длинной суммы плашка обрезается «…», полный текст — в подсказке. Если плашка нужна именно в нижней строке — это вопрос владельцу: тогда либо карточка выше на строку, либо шире колонка (тикет 11).
- Нижняя строка не переносится: «Взяти в роботу» 24 px (12 px шрифт) слева, метка задачи и «⋯» по 24 px справа; если места меньше, кнопка обрезается «…».
- Пустой этап: подпись «Угод немає.» оставлена бледной, без рамки — по ней ждут загрузку e2e (`e2e/acceptance.spec.ts:284`).
- Итог пустого этапа «≈ 0 ₴» рисует `kanban-page.tsx`; `list/uah-total.tsx` не тронут (тикет 59).
- Скриншоты (стенд на фейках, Playwright, 1440 и 390 px, обе темы) приложены к отчёту исполнителя; строки evidence для п. 3 нет — пиксели не проверял человек.
