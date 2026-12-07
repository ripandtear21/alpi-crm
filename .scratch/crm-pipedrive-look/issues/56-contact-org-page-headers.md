# Шапки страниц контакта и организации: одна ось, одна главная кнопка, «Власник» в шапке

Type: task
Status: done 2026-12-07T05:35Z
PR: #279
Branch: crm-pipedrive-look/56
Blocked by: 54
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 7; скриншоты `10-contact-page`, `12-organization-page` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экраны Pipedrive — `docs/research/pipedrive-screens.md` §4.3, §4.5. Блокирован тикетом 54: оба правят `contact-card-page.tsx` и `record-card.css`.

## Что сделать

Сейчас кнопки стоят на 8–10 px ниже центра заголовка, под строкой пустая полоса около 35 px; метка «Об'єднати з…» обрезана; в одном ряду кнопки трёх стилей (обводка, лиловая с тенью, красная обводка); «Власник —» на странице организации стоит сиротой под кнопкой «Зберегти».

1. Строке шапки — `align-items: center`, нижний отступ равен верхнему.
2. Одна главная кнопка, остальные — вторичные. «Об'єднати» и «Видалити» — в меню «⋯», как в Pipedrive (§4.3: «…» — Объединить, Удалить).
3. «Власник» (поле тикета 46, `OwnerField`) — в шапке справа: «Власник: имя ▾», на обеих страницах; правка на месте как сейчас.

## Where in code

- `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx`
- `apps/web/src/routes/organizations/$organizationId/organization-card-page.tsx`
- `apps/web/src/components/contact-form/record-card.css`
- `apps/web/src/components/record-fields/record-fields.tsx` (`OwnerField`, если нужен вид для шапки)
- `apps/web/src/locales/{uk,ru}/contact-card.json`, `organization-card.json`
- тесты рядом
- `e2e/crm-intake-acceptance.spec.ts` — шаг 8–9 нажимает «Об'єднати з…» в шапке контакта; теперь это пункт меню «⋯» (добавлено по решению оркестратора 2026-12-07)

## Done when

- [ ] Тест страниц: «Об'єднати» и «Видалити» в меню «⋯» и работают как раньше; «Власник» в шапке меняется на месте; без права изменять запись — пунктов нет, владелец только читается.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx apps/web/src/routes/organizations/$organizationId/organization-card-page.test.tsx` exit 0 (меню «⋯», владелец в шапке, права) · mac - · 8d4bebdc14629e1f7f9db65a0590852d8db8b936
  - evidence: review pass · PR #279 · - - · f6a27021765e6601bc6b87d0be659b07ff3c4332
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: контакт и организация — кнопки на оси заголовка, одна главная кнопка, «Власник» в шапке.
  - evidence: review pass · PR #279 · - - · f6a27021765e6601bc6b87d0be659b07ff3c4332
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx apps/web/src/routes/organizations/$organizationId/organization-card-page.test.tsx` exit 0 (axe шапки с открытыми меню «⋯» и «Власник») · mac - · 8d4bebdc14629e1f7f9db65a0590852d8db8b936
  - evidence: review pass · PR #279 · - - · f6a27021765e6601bc6b87d0be659b07ff3c4332
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 8d4bebdc14629e1f7f9db65a0590852d8db8b936
  - evidence: review pass · PR #279 · - - · f6a27021765e6601bc6b87d0be659b07ff3c4332
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47748737889 · ci - · f6a27021765e6601bc6b87d0be659b07ff3c4332

## Результат
