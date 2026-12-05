# Список сделок: по умолчанию открытые и «Показати закриті угоди»

Type: task
Status: done 2026-12-05T22:03Z
PR: #212
Branch: crm-pipedrive-look/37
Blocked by: —
Source: решение владельца 2026-12-04 по вопросу 5 spec.md — вариант А, как в Pipedrive: заменяет решение 2026-12-03 (`.scratch/crm-filters/spec.md:29`, ответ 2: «Список сделок по умолчанию показывает все статусы, статус выбирается фильтром»); .scratch/crm-pipedrive-look/spec.md (вопрос 5); docs/research/pipedrive-parity.md (замечание критика 7); экран Pipedrive — docs/research/pipedrive-screens.md (§2.4: «Показать закрытые сделки» под панелью); после `crm-filters/08` (там сделано «по умолчанию все статусы» по решению 2026-12-03, теперь заменённому)

## Что сделать

1. Список сделок (`deals-list-page.tsx`): без условия по статусу в фильтре — только открытые; ссылка «Показати закриті угоди» под панелью добавляет выигранные и проигранные (`status=any`), повторное нажатие — «Сховати закриті угоди». Условие по статусу в фильтре главнее ссылки, как на канбане (`crm-filters/19`). Архив — как сейчас.
2. Выбор — в параметре адреса `closed` (уже есть у канбана) и в `localStorage`, как остальной выбор списка.
3. Счётчик «N угод», итог и «Масова дія → усі за фільтром» считают то же, что видно.
4. Переводы — `lists`.

## Where in code

- `apps/web/src/routes/deals/list/deals-list-page.tsx`, `lists-api.ts`, `fake-lists-api.ts`
- `apps/web/src/locales/{uk,ru}/lists.json`
- `e2e/**` — сценарии, которые рассчитывали на все статусы в списке по умолчанию
- тесты рядом

## Done when

- [ ] Тест: по умолчанию только открытые; ссылка показывает закрытые и прячет их; условие «Статус = Програно» показывает проигранные без ссылки; счётчик равен числу строк выдачи.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx` exit 0 (describe «закрытые сделки в списке») · mac - · ad604b8f50585d22d696a4196eba94145f6128d5
  - evidence: review pass · PR #212 · - - · a780bc462565b06ef86aa1242341725559d8c125
- [ ] Скриншот списка с закрытыми, светлая и тёмная тема, приложен к отчёту.
  - evidence: review pass · PR #212 · - - · a780bc462565b06ef86aa1242341725559d8c125
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47562037314 · ci - · a780bc462565b06ef86aa1242341725559d8c125

## Результат
