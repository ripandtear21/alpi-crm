# Таблицы: шапка на одной оси, числа вправо, строки ниже, итог и действия на своих местах

Type: task
Status: done 2026-12-07T13:12Z
PR: #299
Branch: crm-pipedrive-look/59
Blocked by: 51, 57
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 11, 23; скриншоты `03-deals-list`, `03-deals-list-full`, `09-contacts-list`, `18-trash` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §2.4 (таблица). Блокирован: 51 правит `list-view.tsx`, `lists.css` и страницы списков (а через него — после цепочки `list-view.tsx` 14–18 и тикета 27); 57 правит `apps/web/src/ui/ui.css`.

## Что сделать

Таблица (п. 11): чекбокс в шапке на 4 px выше подписей; заголовок «Вартість» слева, значения справа; суммы жирным моноширинным шрифтом с перечёркнутым нулём; строка 48 px — на экран входит 11 строк; в таблице контактов числа сделок прижаты влево.

1. Шапке таблицы — `vertical-align: middle` (чекбокс и подписи на одной оси).
2. Числовые колонки (суммы, счётчики сделок в контактах и организациях) и их заголовки — вправо.
3. Высота строки — 36 px или меньше (в Pipedrive около 31 px, `pipedrive-screens.md:256`).
4. Суммы и числа в таблицах — основным шрифтом (Fixel) с `font-variant-numeric: tabular-nums`, обычной жирности; не Martian Mono (`--ff-meta`). Это отступление от дизайн-системы, подтверждённое владельцем 2026-12-06 (spec, «Подтверждено владельцем 2026-12-06»).

Итоги и действия (п. 23): итог «163 угоди ≈ …» прилип к таблице (отступ 6 px); «Показати ще» слева; в корзине кнопки действий прижаты влево, справа 115 px пустоты.

5. Итог списка в гривнах «≈ N ₴» остаётся на виду под таблицей (в ⓘ не прятать); ему — отступ 12–16 px от таблицы.
6. «Показати ще» — по центру под таблицей.
7. Колонка действий в корзине — вправо (`justify-content: flex-end`).

## Решение владельца

2026-12-06 («делай все что надо»):

1. **Шрифт цифр.** Суммы в таблицах — основным шрифтом (Fixel) с `font-variant-numeric: tabular-nums`, не моноширинным Martian Mono дизайн-системы (`docs/design/actum-design-system.md:105`, `:1078`).
2. **Итог под таблицей.** Итог списка в гривнах «≈ N ₴» (`uah-total.tsx`, решение `crm-rates`) остаётся на виду и в ⓘ у счётчика не прячется (в Pipedrive сумма — по ⓘ, `docs/research/pipedrive-screens.md:285`); только отступ 12–16 px от таблицы.

## Where in code

- `apps/web/src/ui/table.tsx`, `apps/web/src/ui/ui.css` (`.ui-table*`)
- `apps/web/src/routes/deals/list/list-view.tsx`, `lists.css`, `uah-total.tsx`
- `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx` (выравнивание числовых колонок)
- `apps/web/src/routes/settings/trash-page.tsx`
- тесты рядом (`ui/table.test.tsx`)

## Done when

- [ ] Тест таблицы: числовые колонки и их заголовки помечены выравниванием вправо (класс или атрибут колонки).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/ui/table.test.tsx apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · 19a89c1f15179513b2bee747257ca47bcce524b2
  - evidence: review pass · PR #299 · - - · 116375f6e14be685feed1f5c08dd1d49f4fc758a
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: список сделок, контактов, корзина — чекбокс шапки на оси подписей, суммы и их заголовки справа, строка не выше 36 px, «Показати ще» по центру, действия корзины справа.
  - evidence: review pass · PR #299 · - - · 116375f6e14be685feed1f5c08dd1d49f4fc758a
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/contacts/contacts-list-page.test.tsx` exit 0 (axe на таблице корзины и контактов) · mac - · 19a89c1f15179513b2bee747257ca47bcce524b2
  - evidence: review pass · PR #299 · - - · 116375f6e14be685feed1f5c08dd1d49f4fc758a
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47820447448 · ci - · 116375f6e14be685feed1f5c08dd1d49f4fc758a

## Результат
