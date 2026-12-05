# Кнопки «+ Людина» и «+ Організація» в списках и окно новой организации

Type: task
Status: done 2026-12-05T15:23Z
PR: #190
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
  - evidence: review pass · PR #190 · - - · 830d1825d301cd98a05be7026145752482b62b95
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47527161405 · ci - · 830d1825d301cd98a05be7026145752482b62b95
- [ ] Тест: «+ Організація» создаёт организацию; без названия кнопка «Зберегти» недоступна; без права кнопки нет.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/organizations/organizations-list-page.test.tsx` exit 0 · mac - · 02d2d1a8b0c1c7786a7411f6db4636b9525e29f8
  - evidence: review pass · PR #190 · - - · 830d1825d301cd98a05be7026145752482b62b95
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47527161405 · ci - · 830d1825d301cd98a05be7026145752482b62b95
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx` exit 0 (axe tests) · mac - · 02d2d1a8b0c1c7786a7411f6db4636b9525e29f8
  - evidence: review pass · PR #190 · - - · 830d1825d301cd98a05be7026145752482b62b95
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47527161405 · ci - · 830d1825d301cd98a05be7026145752482b62b95
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #190 · - - · 830d1825d301cd98a05be7026145752482b62b95
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 02d2d1a8b0c1c7786a7411f6db4636b9525e29f8
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47527161405 · ci - · 830d1825d301cd98a05be7026145752482b62b95
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47527161405 · ci - · 830d1825d301cd98a05be7026145752482b62b95

## Результат
