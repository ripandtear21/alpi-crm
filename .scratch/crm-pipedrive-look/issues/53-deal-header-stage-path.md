# Карточка сделки: шапка в одну строку и полоса этапов на всю ширину

Type: task
Status: done 2026-12-07T00:01Z
PR: #265
Branch: crm-pipedrive-look/53
Blocked by: —
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 6, 8; скриншоты `02-kanban-deal-panel`, `06-deal-card`, `06b-deal-card-with-note` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §3.2

## Что сделать

Шапка (п. 6): заголовок около 40 px в две строки; имя владельца переносится и тут же повторяется в выборе владельца; аватар сжат в овал 22×32; карандаш ниже середины заголовка (в `06` — отдельно от него); хлебные крошки около 11 px серым.

1. Строка 1: заголовок 26–28 px, `flex: 1; min-width: 0`, длинное название обрезается многоточием (полное — в `title`); карандаш 16 px вплотную к заголовку. Справа в той же строке, `align-items: center`: [аватар 32×32 + имя + подпись «Власник» ▾][Виграно][Програно][⋯] — как §3.2. Отдельный выбор владельца убрать: смена владельца — из меню у имени. Имени — `white-space: nowrap`.
2. Хлебные крошки «Воронка → Етап» — 13 px, синими ссылками (§3.2, строка 3).

Полоса этапов (п. 8): названия обрезаны многоточием, хотя справа есть место; зелёные шевроны около 140 × 22 px.

3. Все сегменты `flex: 1 1 0` на всю ширину, высота 28–32 px; полное название — в `title`. Текст «N дн. · Етап» тикета 34 сохраняется.
4. Будущие этапы — серый текст без фона, как в Pipedrive и как сделал тикет 34; серые шевроны не делать. Правка из п. 3 (ширина и высота сегментов) их вид не меняет.

Шаг иконок навигации боковой панели (тоже п. 6) — в тикете 61 (стили панели в `kanban.css`).

## Решение владельца

2026-12-06 («делай все что надо»): будущие этапы — серый текст без фона, как в Pipedrive (`docs/research/pipedrive-screens.md:356`) и тикете 34 (`.scratch/crm-pipedrive-look/issues/34-stage-path-days-all-stages.md:13`). Светло-серые шевроны из отчёта (п. 8) не делать.

## Where in code

- `apps/web/src/routes/deals/$dealId/deal-header.tsx` (шапка, `StagePath`, выбор владельца, `initials`)
- `apps/web/src/routes/deals/$dealId/deal-card.css`
- `apps/web/src/routes/deals/$dealId/deal-card-page.tsx` (если там раскладка шапки)
- `apps/web/src/locales/{uk,ru}/deal-card.json`
- тесты рядом (`deal-card-page.test.tsx`)

## Done when

- [ ] Тест шапки: одна строка — заголовок, владелец, «Виграно», «Програно», «⋯»; отдельного выбора владельца нет, смена владельца из меню у имени работает; у длинного заголовка полное название в `title`.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 (describe «шапка в одну строку и полоса этапов») · mac - · 1f5e376f6980ed77648a5e343da732f54679e2aa
  - evidence: review pass · PR #265 · - - · da21b60a5da28895404e2afc56607d67e386bb38
- [ ] Тест полосы: каждому этапу полное название в `title`.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 (тест «каждому этапу полосы — полное название в title») · mac - · 1f5e376f6980ed77648a5e343da732f54679e2aa
  - evidence: review pass · PR #265 · - - · da21b60a5da28895404e2afc56607d67e386bb38
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: страница `/deals/<id>` и боковая панель канбана — заголовок в одну строку, аватар круглый 32×32, полоса на всю ширину, названия этапов не обрезаны при свободном месте.
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 (axe шапки uk и ru, с открытым меню владельца) · mac - · 1f5e376f6980ed77648a5e343da732f54679e2aa
  - evidence: review pass · PR #265 · - - · da21b60a5da28895404e2afc56607d67e386bb38
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 1f5e376f6980ed77648a5e343da732f54679e2aa
  - evidence: review pass · PR #265 · - - · da21b60a5da28895404e2afc56607d67e386bb38
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47717940434 · ci - · da21b60a5da28895404e2afc56607d67e386bb38

## Результат
