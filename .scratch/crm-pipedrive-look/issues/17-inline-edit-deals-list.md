# Правка в ячейке: список сделок

Type: task
Status: done 2026-12-07T06:58Z
PR: #286
Branch: crm-pipedrive-look/17
Blocked by: 16
Source: решение владельца 2026-12-04 (пункт 2 — «колонки списков и правка в ячейке»); .scratch/crm-pipedrive-look/spec.md («Списки»); docs/research/pipedrive-parity.md (строка 5.8); экран Pipedrive — docs/research/pipedrive-screens.md (§2.4: «Наведение на ячейку: синяя рамка и карандаш»)

## Что сделать

Повторяет правку в таблице Pipedrive (`pipedrive-screens.md` §2.4).

1. `routes/deals/list/inline-cell.tsx` (новое): при наведении и фокусе на ячейку изменяемого поля — рамка акцентного цвета и карандаш. Нажатие (или Enter на ячейке) открывает редактор поля в ячейке; Enter или уход фокуса сохраняет, Escape отменяет. Редакторы — те же, что в карточке сделки (`components/custom-fields/field-editor.tsx` и стандартные поля `deal-sidebar.tsx`), без копирования логики проверки.
2. Поля сделки: название, сумма и валюта, ожидаемая дата закрытия, ответственный, этап (в пределах воронки), организация, метки, свои поля. Обязательные поля этапа (окно «Заповніть поля…») — как при правке в карточке. Колонки контакта и организации правятся как поля контакта и организации (права на контакт и организацию).
3. Права: роль без права «изменять» сделку или поле, скрытое или только для чтения — ячейка не правится и карандаша нет. Ошибка сохранения — значение возвращается, сообщение в live-области.
4. Заголовок сделки остаётся ссылкой на страницу сделки; карандаш у него — отдельная кнопка.
5. Переводы — `lists`.

## Where in code

- `apps/web/src/routes/deals/list/inline-cell.tsx` (новое)
- `apps/web/src/routes/deals/list/list-view.tsx`, `lists-api.ts`, `fake-lists-api.ts`
- `apps/web/src/routes/deals/list/inline-cell.css` (новое): рамка и карандаш ячейки
- `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx`: редакторы стандартных полей сделки — наружу (`dealValueEditors`), сохранение — параметром (решение оркестратора на раннем ревью)
- `apps/web/src/routes/deals/$dealId/deal-rights.ts`: права по строке списка (`Pick<DealCard, 'ownerId' | 'status'>`)
- `apps/web/src/locales/{uk,ru}/lists.json`
- тесты рядом

## Done when

- [ ] Тест: правка суммы, даты, ответственного, своего поля в ячейке сохраняется (`PATCH`) и видна в строке; Escape отменяет; поле без права не правится.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/inline-cell.test.tsx` exit 0 · mac - · 979b8443cf651477851eb8c24828623487e5ac2c
  - evidence: review pass · PR #286 · - - · 3c4810911cb2c94a82d3c21ceb549d63b5e55644
- [ ] Тест: смена этапа с обязательными полями открывает окно «Заповніть поля…».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/inline-cell.test.tsx` exit 0 · mac - · 979b8443cf651477851eb8c24828623487e5ac2c
  - evidence: review pass · PR #286 · - - · 3c4810911cb2c94a82d3c21ceb549d63b5e55644
- [ ] Тест: с клавиатуры — Tab до ячейки, Enter, ввод, Enter.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/inline-cell.test.tsx` exit 0 · mac - · 979b8443cf651477851eb8c24828623487e5ac2c
  - evidence: review pass · PR #286 · - - · 3c4810911cb2c94a82d3c21ceb549d63b5e55644
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/inline-cell.test.tsx` exit 0 · mac - · 979b8443cf651477851eb8c24828623487e5ac2c
  - evidence: review pass · PR #286 · - - · 3c4810911cb2c94a82d3c21ceb549d63b5e55644
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #286 · - - · 3c4810911cb2c94a82d3c21ceb549d63b5e55644
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 979b8443cf651477851eb8c24828623487e5ac2c
  - evidence: review pass · PR #286 · - - · 3c4810911cb2c94a82d3c21ceb549d63b5e55644
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47765447668 · ci - · 3c4810911cb2c94a82d3c21ceb549d63b5e55644

## Результат
