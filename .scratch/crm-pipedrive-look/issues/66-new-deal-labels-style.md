# Окно «Нова угода»: подписи полей 13 px / 600, как в форме задачи

Type: task
Status: done 2026-12-12T15:18Z
PR: #304
Branch: crm-pipedrive-look/66
Blocked by: 58
Source: решение владельца 2026-12-07 по вопросу волны 58, 59 — «один стиль 13px/600 и в форме задачи, и в „Новой сделке“» (спецификация, «Подтверждено владельцем 2026-12-07»). После тикета 58 (PR #300) подписи формы задачи — 13 px / 600 (`task-form.css`, `.task-form .ui-field__label`), а подписи окна «Нова угода» — 14 px / 500 общей подписи поля дизайн-системы (`.ui-field__label`, `apps/web/src/ui/ui.css`). Пункт 2 — долг проверки PR #300 (Consider, комментарий VERIFIED в PR #300).

## Что сделать

1. **Подписи окна «Нова угода»** — 13 px, жирность 600, цвет `--ink`, как в форме задачи: подписи полей, подпись группы «Організація» (`legend`) и подписи в строках с действием справа («Контакт» с «Новий контакт», «Ім'я» с «Вибрати наявний контакт»). Только внутри окна «Нова угода»: общую `.ui-field__label` в `ui.css` не менять — она стоит во всех формах приложения. Шаг полей и высота строки подписи не меняются (сетка тикета 58).
2. **Список меток не уходит под подвал окна.** Открытый список «Мітки» при 1440×900 уходит под нижнюю панель окна, пятая метка видна только после прокрутки тела окна (`apps/web/src/components/deal-labels/label-picker.tsx`, `LabelSelect`). При открытии — прокрутить панель списка в видимую область тела окна (`scrollIntoView({ block: 'nearest' })` или равное).

## Where in code

- `apps/web/src/routes/deals/new-deal-dialog.css`
- `apps/web/src/routes/deals/new-deal-dialog.tsx` (если подписям нужен класс окна)
- `apps/web/src/components/deal-labels/label-picker.tsx` (п. 2)
- тесты рядом: `apps/web/src/routes/deals/new-deal-dialog.test.tsx`, `apps/web/src/components/deal-labels/label-picker.test.tsx`

## Done when

- [ ] Тест окна «Нова угода»: правило стилей подписей окна — 13 px и жирность 600 (по CSS окна, как тесты CSS тикета 59), общая `.ui-field__label` не изменена.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/new-deal-dialog.test.tsx` exit 0 · mac - · db998a06af31748008edade34f1eb96983dfefc7
  - evidence: review pass · PR #304 · - - · 339d6013e4ff8e50ce3b04f478f542b227211750
- [ ] Тест выбора меток: при открытии список прокручивается в видимую область.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/deal-labels/label-picker.test.tsx` exit 0 · mac - · db998a06af31748008edade34f1eb96983dfefc7
  - evidence: review pass · PR #304 · - - · 339d6013e4ff8e50ce3b04f478f542b227211750
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px окна «Нова угода» рядом с формой задачи: подписи одного стиля; открытый список меток виден целиком или прокручен к себе.
  - evidence: screenshot pass · Playwright-скрипт на стенде e2e/support/stack.ts: окно «Нова угода» и форма задачи, светлая и тёмная тема, 1440 и 390 px; подписи обеих форм 13px/600 --ink; открытый список меток прокручен к себе, все 5 меток видны над подвалом · mac dev · db998a06af31748008edade34f1eb96983dfefc7
  - evidence: review pass · PR #304 · - - · 339d6013e4ff8e50ce3b04f478f542b227211750
- [ ] Проверка axe без нарушений в окне «Нова угода».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/new-deal-dialog.test.tsx` exit 0 (axe окна) и axe-core на стенде: окно закрытое и с открытым списком меток, 1440 и 390 px, обе темы, 0 нарушений · mac - · db998a06af31748008edade34f1eb96983dfefc7
  - evidence: review pass · PR #304 · - - · 339d6013e4ff8e50ce3b04f478f542b227211750
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/48989170283 · ci - · 339d6013e4ff8e50ce3b04f478f542b227211750

## Результат
