# Таблица задач: ширины колонок, обрезка текста, горизонтальная прокрутка

Type: task
Status: done 2026-12-12T15:18Z
PR: #303
Blocked by: 52, 59
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 15; скриншот `13-tasks-list` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §5.1. Блокирован: 52 правит `tasks-page.tsx`, `tasks-page.css` (а через него — после 15 и 48); 59 правит `lists.css` и `ui.css` (таблицы), которые подключает список задач.

## Что сделать

Сейчас колонка «Тема» шириной 120 px, поэтому строки вырастают до 90–110 px; колонка email занимает 260 px почти пустых; последняя колонка обрезана правым краем без признака горизонтальной прокрутки; метка «Нове» висит отдельно от темы.

1. Минимальные ширины: «Тема» 240–280 px, «Угода» 180 px; узкие колонки (email, телефон) — по содержимому.
2. Ячейкам — `white-space: nowrap` и многоточие, полный текст в `title`.
3. Таблица в обёртке с `overflow-x: auto` и тенью у правого края, пока есть что прокручивать.
4. «Нове» — сразу за текстом темы.

## Where in code

- `apps/web/src/routes/tasks/tasks-page.tsx`, `tasks-page.css`
- `apps/web/src/routes/tasks/task-columns.ts` (ширины колонок, если задаются там; порядок колонок не менять — его хранит тикет 14)
- тесты рядом (`tasks-page.test.tsx`)

## Done when

- [ ] Тест: у ячеек темы, сделки и контакта полный текст в `title`; «Нове» внутри ячейки темы.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/` exit 0 (99 tests, describe «ячейки в одну строку (тикет crm-pipedrive-look/60)») · mac - · e2ab794dd30637cb0149188ee45fc2680f50e927
  - evidence: review pass · PR #303 · - - · ba20687d42ee5b3181e6ceab117aea6996d3bff4
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: строка задачи в одну строку высотой как в тикете 59, последняя колонка видна прокруткой, тень у правого края.
  - evidence: review pass · PR #303 · - - · ba20687d42ee5b3181e6ceab117aea6996d3bff4
- [ ] Проверка axe без нарушений (прокручиваемая область доступна с клавиатуры).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/` exit 0 (axe на прокручиваемой области: region с именем, tabIndex 0) · mac - · e2ab794dd30637cb0149188ee45fc2680f50e927
  - evidence: review pass · PR #303 · - - · ba20687d42ee5b3181e6ceab117aea6996d3bff4
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/48989118214 · ci - · ba20687d42ee5b3181e6ceab117aea6996d3bff4

## Результат
