# Формы: поля «Нової угоди» и «Додати задачу» на одной сетке

Type: task
Status: done 2026-12-07T13:12Z
PR: #300
Branch: crm-pipedrive-look/58
Blocked by: 49
Source: отчёт о проверке вёрстки `~/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 14; скриншоты `05b-filter-editor-condition`, `08-new-deal-dialog`, `15-add-task-form` в `~/projects/alpi-crm-screens/all/`); экраны Pipedrive — `docs/research/pipedrive-screens.md` §5.3 (окно задачи), окно «+ Сделка» не осматривали (§8). Блокирован: 49 правит `task-form.tsx`, `task-form.css`, `new-deal-dialog.tsx`. Условие фильтра (бывший п. 1) перенесено в тикет 65 — редактор фильтра как в Pipedrive (просьба владельца 2026-12-07).

## Что сделать

1. ~~Условие фильтра~~ — перенесено в тикет 65 (окно редактора фильтра как в Pipedrive).
2. **«Нова угода».** Подпись «Організація» сдвинута на 2 px; «Новий контакт» стоит по центру отдельной строкой; «Пошук мітки» ниже остальных полей (34 против 38 px), список меток не помещается. Сделать: «Новий контакт» — справа в строке подписи «Контакт»; «Мітки» — закрытый выбор с чипами выбранных (мультиселект), список открывается выпадающим (`LabelPicker` тикета 01, режим «до создания сделки» тикета 22); все поля 38 px, шаг между полями одинаковый.
3. **«Додати задачу».** Подписи двойные («Початок» / «Дата початку»), поля пяти разных ширин, стили подписей разные, иконки типов переносятся рядом 14 + 8. Сделать: время одной строкой [дата][час] – [час][дата], как §5.3; «Важливість» и «Зайнятість» по 160 px; все подписи одного стиля — 13 px полужирные, без дублей; типы одним рядом и «▾» с остальными (как чипы тикета 35).

## Where in code

- `apps/web/src/routes/deals/new-deal-dialog.tsx`
- `apps/web/src/components/deal-labels/label-picker.tsx`, `deal-labels.css`
- `apps/web/src/components/task-form/task-form.tsx`, `task-form.css`, `link-field.tsx`
- `apps/web/src/components/task-type-chips/**` (если ряд типов формы берёт этот компонент)
- `apps/web/src/locales/uk/deals.json`, `apps/web/src/locales/ru/deals.json`, `apps/web/src/locales/uk/tasks.json`, `apps/web/src/locales/ru/tasks.json`
- тесты рядом (`label-picker.test.tsx`, тесты формы задачи и окна сделки)

## Done when

- [ ] Тест «Нової угоди»: метки выбираются из выпадающего списка и показываются чипами; «Новий контакт» открывает создание контакта как раньше.
  - evidence: test-run pass · `pnpm vitest run src/routes/deals/new-deal-dialog.test.tsx src/components/deal-labels/label-picker.test.tsx` exit 0 · mac - · 0152bb1f69f2664b8861036b17a177b1a8235726
  - evidence: review pass · PR #300 · - - · 3ef6a5607cde65fd864d8a211479823b57d41ade
- [ ] Тест формы задачи: у каждого поля одна подпись (доступные имена без дублей).
  - evidence: test-run pass · `pnpm vitest run src/components/task-form/task-form.test.tsx src/components/task-type-chips/task-type-chips.test.tsx` exit 0 · mac - · 0152bb1f69f2664b8861036b17a177b1a8235726
  - evidence: review pass · PR #300 · - - · 3ef6a5607cde65fd864d8a211479823b57d41ade
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px двух форм: поля одной высоты на одной сетке, подписи одного стиля.
  - evidence: review pass · PR #300 · - - · 3ef6a5607cde65fd864d8a211479823b57d41ade
- [ ] Проверка axe без нарушений.
  - evidence: review pass · PR #300 · - - · 3ef6a5607cde65fd864d8a211479823b57d41ade
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run src/i18n/i18n.test.ts` exit 0 · mac - · 0152bb1f69f2664b8861036b17a177b1a8235726
  - evidence: review pass · PR #300 · - - · 3ef6a5607cde65fd864d8a211479823b57d41ade
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47823907435 · ci - · 3ef6a5607cde65fd864d8a211479823b57d41ade

## Результат

- Сделано PR #300. Поля обеих форм 36 px — высота поля дизайн-системы `--control-h` (`apps/web/src/styles/tokens.css`), не 38 px из п. 2: 38 снято с поля даты, которое в Chrome на 2 px выше.
- Подписи: форма задачи — 13 px / 600 по п. 3; окно «Нова угода» осталось 14 px / 500 (`.ui-field__label` дизайн-системы). Решение владельца 2026-12-07: один стиль 13 px / 600 в обеих формах — окно «Нова угода» переводит тикет 66.
- Долг (Consider проверки): открытый список меток в «Новій угоді» уходит под нижнюю панель окна при 1440×900, пятая метка видна только после прокрутки (`apps/web/src/components/deal-labels/label-picker.tsx`); исправление — прокрутить панель в видимую область. Входит в тикет 66.
- Вне тикета: axe в форме задачи находит `scrollable-region-focusable` на `.day-column__grid` (`apps/web/src/components/task-calendar/day-column.tsx`) — было до PR. Тикета пока нет.
