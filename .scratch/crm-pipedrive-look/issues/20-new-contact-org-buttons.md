# Кнопки «+ Людина» и «+ Організація» в списках и окно новой организации

Type: task
Status: claimed 2026-12-05T13:07Z
Branch: crm-pipedrive-look/20
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 2 — «кнопки создания»); .scratch/crm-pipedrive-look/spec.md («Списки»); docs/research/pipedrive-parity.md (строки 11.2, 12.1); экран Pipedrive — docs/research/pipedrive-screens.md (§4.2 «+ Человек», §4.4 «+ Организация»)

## Что сделать

1. Список контактов: зелёная «+ Людина» слева на панели — окно создания контакта на основе `components/contact-form/contact-form.tsx` (он уже умеет создавать). После создания — переход на страницу контакта или контакт в списке (как удобнее тесту; поведение Pipedrive — запись в списке и сообщение со ссылкой).
2. Окно новой организации `components/organization-form/organization-dialog.tsx` (новое): название (обязательно), адрес, сайт, свои поля организации, отмеченные важными. Используется здесь и в «+» (тикет 21).
3. Список организаций: «+ Організація» — это окно.
4. Без права «создавать» — кнопок нет.
5. Переводы — `lists`.

## Where in code

- `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`
- `apps/web/src/components/organization-form/**` (новое)
- `apps/web/src/locales/{uk,ru}/lists.json`
- тесты рядом

## Done when

- [ ] Тест: «+ Людина» создаёт контакт, он в списке; дубль телефона — предупреждение, как в форме контакта.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx` exit 0 · mac - · 02d2d1a8b0c1c7786a7411f6db4636b9525e29f8
- [ ] Тест: «+ Організація» создаёт организацию; без названия кнопка «Зберегти» недоступна; без права кнопки нет.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/organizations/organizations-list-page.test.tsx` exit 0 · mac - · 02d2d1a8b0c1c7786a7411f6db4636b9525e29f8
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx` exit 0 (axe tests) · mac - · 02d2d1a8b0c1c7786a7411f6db4636b9525e29f8
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 02d2d1a8b0c1c7786a7411f6db4636b9525e29f8
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
