# Карточка сделки, левая колонка: одна сетка «подпись — значение», строка товара, выравнивание действий

Type: task
Status: done 2026-12-07T03:44Z
PR: #276
Branch: crm-pipedrive-look/54
Blocked by: 53
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 9, 10, часть п. 22 про левую колонку; скриншоты `02-kanban-deal-panel`, `06-deal-card`, `06-deal-card-full`, `06b-deal-card-with-note-full`, `10-contact-page` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §3.3, §4.3. Блокирован тикетом 53: оба правят `deal-card.css`.

## Что сделать

Пары «подпись — значение» (п. 9): строки «Заповніть» разной высоты (44, 38, 38, 44 px); «—» посреди колонки; длинные подписи («Сума за товарами», «Адреса електронної пошти») переносятся, значение уезжает ниже; значения начинаются на x≈188, 201 и 208.

1. Одна сетка на все блоки левой колонки сделки и карточки контакта («Заповніть», «Підсумок», «Деталі», «Контакт»): общие ширина колонки подписи, высота строки 36–40 px, `align-items: baseline`. Значения всех блоков на одной вертикали. Подпись — как в Pipedrive: колонка около 110 px, серый текст выровнен по правому краю, длинная подпись переносится; значение — слева, по `baseline` первой строки подписи.

Строка товара (п. 10): «Ціна» на 40 px выше «Товар» и «Кількість» — подсказка под ней выталкивает поле.

2. Строке формы — `align-items: start`, полям 36 px; подсказку — под всей строкой; «Додати товар» — в конец строки.

Мелкие сдвиги (п. 22, левая колонка):

3. «+ Учасник» и прочие действия блоков — по левому краю текста, без горизонтального padding.
4. Переключатель «Тільки заповнені» — всегда в заголовке раздела рядом с «⋯» (сейчас в одном разделе в заголовке, в другом внизу).
5. Один стиль пустых значений: 14 px, серый (сейчас 11 px у пустых состояний и 14 px у «Не вказано»).
6. Один заголовок раздела: 16 px semibold — и в сделке, и на странице контакта (там сейчас 20 px обычный).

## Решение владельца

2026-12-06 («делай все что надо»): подписи полей — как в Pipedrive (`docs/research/pipedrive-screens.md:386`): ширина около 110 px, выравнивание по правому краю, с переносом. Сетку отчёта (п. 9) `140px 1fr` без переноса не делать.

## Where in code

- `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx`, `apps/web/src/routes/deals/$dealId/deal-card.css`
- `apps/web/src/components/custom-fields/custom-field-groups.tsx`, `custom-fields.css`
- `apps/web/src/components/record-fields/record-fields.tsx`, `record-fields.css`
- `apps/web/src/components/deal-products/deal-products.tsx`, `deal-products.css`
- `apps/web/src/components/participants/participants.tsx`, `participants.css`
- `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx`, `apps/web/src/components/contact-form/record-card.css` (заголовки разделов)
- тесты рядом

## Done when

- [ ] Тест: переключатель «Тільки заповнені» — в заголовке раздела во всех блоках; подсказка поля «Ціна» вне строки полей.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 (describe «левая колонка сделки: одна сетка» и «карточка контакта: левая колонка») · mac - · 4d54441484de38c9afb0caa70418a946b7226903
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 (раунд 1: после rebase на main и правки для сенсорного экрана) · mac - · c9ce44a0f3d452407d815e251c1531b4af6d4c68
  - evidence: review pass · PR #276 · - - · 446e4c28b7414a62dac216598c7a0ea9896d8a9e
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: сделка (страница и боковая панель) и карточка контакта — значения всех блоков на одной вертикали, строки одной высоты, «Ціна» на одной линии с «Товар» и «Кількість».
  - evidence: review pass · PR #276 · - - · 446e4c28b7414a62dac216598c7a0ea9896d8a9e
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 (axe левой колонки сделки и раздела «Контакт» страницы контакта) · mac - · 4d54441484de38c9afb0caa70418a946b7226903
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 (раунд 1: axe колонки сделки и раздела контакта) · mac - · c9ce44a0f3d452407d815e251c1531b4af6d4c68
  - evidence: review pass · PR #276 · - - · 446e4c28b7414a62dac216598c7a0ea9896d8a9e
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47742785822 · ci - · 446e4c28b7414a62dac216598c7a0ea9896d8a9e

## Результат
