# Выпадающие списки и глобальный поиск не обрезаются; плашки статуса одного вида

Type: task
Status: done 2026-12-07T11:53Z
PR: #297
Branch: crm-pipedrive-look/57
Blocked by: 49
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 12; скриншоты `04-deals-list-filter-menu`, `20-global-search` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §1.6 (поиск), §2.1 (выпадающие списки). Блокирован тикетом 49: оба правят `apps/web/src/ui/ui.css`.

## Что сделать

Сейчас список «Усі угоди» обрезан посередине подписи «ЛЮДИ», сквозь низ просвечивает таблица; у выбранного пункта только полоска слева; глобальный поиск обрезан сразу после заголовка «Контакти», не видно, что ниже есть результаты; плашки «Програна» и «Архів» разной высоты и стиля.

1. Выпадающие списки (`.ui-popup`, меню фильтра): непрозрачный фон, `max-height` кратный высоте строки, своя прокрутка и тень снизу как признак прокрутки. Выбранная строка залита целиком.
2. Глобальный поиск: панель шириной около 760 px (как §1.6), в группе сделок 5–6 строк и ссылка «ще N»; панель не выходит за экран и прокручивается.
3. Плашки статуса (`Badge`: «Програна», «Виграна», «Архів» и другие) — одна высота и один стиль, различие только в цвете.

## Where in code

- `apps/web/src/ui/ui.css` (`.ui-popup`, `.ui-menu`, `.ui-combobox`, `.ui-badge*`), `apps/web/src/ui/menu.tsx`, `apps/web/src/ui/badge.tsx`
- `apps/web/src/components/filter-menu/filter-menu.tsx`, `filter-menu.css`
- `apps/web/src/components/search-bar/search-bar.tsx`, `search-bar.css`
- `apps/web/src/locales/{uk,ru}/layout.json` («ще N»)
- тесты рядом (`ui/menu.test.tsx`, тест поиска)

## Done when

- [ ] Тест поиска: при 10 найденных сделках видно 6 и ссылку «ще 4», ссылка показывает остальные.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/search-bar/search-bar.test.tsx` exit 0 · mac - · fb50eba48cf6099ec723ffdfcc9371bdb5a540e0
  - evidence: review pass · PR #297 · - - · 679472ae742daab3a3b351ddc5bc817abff454ba
- [ ] Тест меню: выбранный пункт помечен (`aria-checked`/`aria-selected`) и залит.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/ui/menu.test.tsx apps/web/src/components/filter-menu/` exit 0 · mac - · fb50eba48cf6099ec723ffdfcc9371bdb5a540e0
  - evidence: review pass · PR #297 · - - · 679472ae742daab3a3b351ddc5bc817abff454ba
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: открытое меню фильтра на списке сделок и панель поиска — ничего не обрезано, фон непрозрачный, есть тень прокрутки; плашки «Програна» и «Архів» одной высоты.
  - evidence: review pass · PR #297 · - - · 679472ae742daab3a3b351ddc5bc817abff454ba
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/search-bar/search-bar.test.tsx apps/web/src/components/filter-menu/filter-menu.test.tsx` exit 0 · mac - · fb50eba48cf6099ec723ffdfcc9371bdb5a540e0
  - evidence: review pass · PR #297 · - - · 679472ae742daab3a3b351ddc5bc817abff454ba
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · fb50eba48cf6099ec723ffdfcc9371bdb5a540e0
  - evidence: review pass · PR #297 · - - · 679472ae742daab3a3b351ddc5bc817abff454ba
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47813556471 · ci - · 679472ae742daab3a3b351ddc5bc817abff454ba

## Результат
