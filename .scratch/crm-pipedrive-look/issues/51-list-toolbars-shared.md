# Панели списков сделок, контактов и организаций — на общем компоненте панели

Type: task
Status: done 2026-12-07T08:49Z
PR: #290
Branch: crm-pipedrive-look/51
Blocked by: 12, 18, 27, 50
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 2, часть п. 19 про список; скриншоты `03-deals-list`, `03-deals-list-full`, `09-contacts-list`, `11-organizations-list` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экраны Pipedrive — `docs/research/pipedrive-screens.md` §2.4 (панель), §4.2, §4.4. Блокирован: 12 — переключатель видов и «+ Угода» на панели списка сделок (в работе, `deals-list-page.tsx`); 50 — общий компонент панели; 18 — последний в цепочке `list-view.tsx` (14 → 15 → 16 → 17 → 18), правит и `contacts-list-page.tsx`, `organizations-list-page.tsx`; 27 — правит `list-view.tsx` (ячейка «Мітки», PR #249).

## Что сделать

Сейчас панель списка — 3–5 строк: кнопка создания и «Знайдено: N» в разных строках, фильтр «Усі … ▾» выше и круглее (38 px, радиус 10 px), чем «Налаштування стовпців» и «Вивантажити CSV» (30 px, пилюли), выбор «Усі воронки» растянут на 1356 px, «Додати умову» вплотную к таблице.

1. Все три списка — на компоненте панели тикета 50. Строка 1: слева переключатель видов (только у сделок, тикет 12) и кнопка создания («+ Угода», «+ Людина», «+ Організація»); справа счётчик, выбор воронки (только у сделок), фильтр, «⋯». Строка 2: «Додати умову» слева, «Показати закриті угоди» справа (у сделок).
2. Все кнопки панели одной высоты (32–36 px, как у канбана в тикете 50) и одного радиуса.
3. Выбор воронки — шириной 200–240 px.
4. «Вивантажити CSV» — пункт меню «⋯» (как «Экспортировать результаты фильтра» в Pipedrive §2.4).
5. «Налаштування стовпців» — шестерёнка в шапке таблицы: если тикет 15 её уже поставил, здесь только убрать старую кнопку из панели, если осталась.
6. Отступ 12 px между строкой «Додати умову» и таблицей.
7. Кнопки создания «+ Угода» (тикет 12 поставил её лавандовой), «+ Людина», «+ Організація» — зелёные, на варианте кнопки создания из тикета 50 (решение владельца 2026-12-06, записано в тикете 50).
8. Заголовки списков здесь не трогать: видимый H1 раздела убирает тикет 63 вместе с названием в верхней панели.

## Where in code

- `apps/web/src/routes/deals/list/list-view.tsx` (панель, CSV, кнопка колонок), `apps/web/src/routes/deals/list/lists.css`
- `apps/web/src/routes/deals/list/deals-list-page.tsx`
- `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`
- `apps/web/src/components/organization-form/create-toolbar.tsx`, `create-toolbar.css`
- `apps/web/src/components/page-toolbar/**` (компонент тикета 50; правки только если нужен новый слот)
- `apps/web/src/locales/{uk,ru}/lists.json`
- тесты рядом (`lists.test.tsx`, тесты страниц контактов и организаций)

## Done when

- [ ] Тест списков: кнопка создания и счётчик в одной строке панели; «Вивантажити CSV» в меню «⋯» и выгружает как раньше; на списке сделок есть переключатель видов (тикет 12), нет ссылки «Воронка продаж».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx apps/web/src/components/page-toolbar apps/web/src/i18n/i18n.test.ts --testTimeout=30000 --maxWorkers=2` exit 0 (describe тикета crm-pipedrive-look/51 в lists.test.tsx, тесты панели контактов и организаций) · mac - · 570765c8d605fe3083f83694303b1b1da8cccb4e
  - evidence: review pass · PR #290 · - - · 939d78ab5e14bf367cf668cd7685f39aaec5b860
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px трёх списков: панель в 2 строки, одна высота и радиус кнопок, выбор воронки не шире 240 px, отступ до таблицы 12 px.
  - evidence: review pass · PR #290 · - - · 939d78ab5e14bf367cf668cd7685f39aaec5b860
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx apps/web/src/components/page-toolbar apps/web/src/i18n/i18n.test.ts --testTimeout=30000 --maxWorkers=2` exit 0 (axe панели трёх списков в happy-dom) · mac - · 570765c8d605fe3083f83694303b1b1da8cccb4e
  - evidence: review pass · PR #290 · - - · 939d78ab5e14bf367cf668cd7685f39aaec5b860
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx apps/web/src/components/page-toolbar apps/web/src/i18n/i18n.test.ts --testTimeout=30000 --maxWorkers=2` exit 0 (новый ключ toolbar.more в uk и ru) · mac - · 570765c8d605fe3083f83694303b1b1da8cccb4e
  - evidence: review pass · PR #290 · - - · 939d78ab5e14bf367cf668cd7685f39aaec5b860
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47781726237 · ci - · 939d78ab5e14bf367cf668cd7685f39aaec5b860

## Результат
