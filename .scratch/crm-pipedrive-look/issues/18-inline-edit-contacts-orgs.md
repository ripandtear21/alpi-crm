# Правка в ячейке: списки контактов и организаций

Type: task
Status: done 2026-12-07T07:57Z
PR: #288
Branch: crm-pipedrive-look/18
Blocked by: 17
Source: решение владельца 2026-12-04 (пункт 2 — «правка в ячейке»); .scratch/crm-pipedrive-look/spec.md («Списки»); docs/research/pipedrive-parity.md (строка 5.8); экран Pipedrive — docs/research/pipedrive-screens.md (§4.2, §4.4 — списки как у сделок)

## Что сделать

Тот же механизм тикета 17 (`routes/deals/list/inline-cell.tsx`) в списках контактов и организаций: имя, телефон и email (основные), организация контакта, язык, свои поля; у организации — название, адрес, сайт, свои поля. Права — «изменять» контакты и организации, скрытые поля не правятся. Переводы — `lists`.

## Where in code

- `apps/web/src/routes/contacts/contacts-list-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`
- `apps/web/src/routes/deals/list/inline-cell.tsx`, `list-view.tsx`
- `apps/web/src/locales/{uk,ru}/lists.json`
- тесты рядом

## Done when

- [ ] Тест: правка телефона контакта и сайта организации в ячейке сохраняется; без права — карандаша нет; дубль телефона показывает ошибку API и возвращает значение.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx` exit 0 · mac - · 6adbec047415e58cfcbc97d79bf5b940aefa6747
  - evidence: review pass · PR #288 · - - · ac5a336910b4ffbb55da81ac6e0cde9ed456f851
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx` exit 0 · mac - · 6adbec047415e58cfcbc97d79bf5b940aefa6747
  - evidence: review pass · PR #288 · - - · ac5a336910b4ffbb55da81ac6e0cde9ed456f851
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #288 · - - · ac5a336910b4ffbb55da81ac6e0cde9ed456f851
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 6adbec047415e58cfcbc97d79bf5b940aefa6747
  - evidence: review pass · PR #288 · - - · ac5a336910b4ffbb55da81ac6e0cde9ed456f851
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47774229809 · ci - · ac5a336910b4ffbb55da81ac6e0cde9ed456f851

## Результат

- Правка в ячейке списков контактов и организаций — `useRecordInlineEdit` в `apps/web/src/routes/deals/list/inline-cell.tsx`, тот же `InlineCell`, что у сделок; `ListView` выбирает хук по типу списка.
- Стандартные поля сохраняются запросом изменения записи карточки (`ContactsApi.updateContact` / `updateOrganization`, одно поле). Телефон и email: перед записью контакт читается, заменяется только основной элемент (`replaceFirst`). Свои поля — `ListsApi.updateRelated`, как колонки полей контакта и организации в списке сделок (решение раннего ревью).
- Отказ API контакта — его текстом через `useContactError` (дубль телефона — «Контакт з цим телефоном уже є»), новый ключ `lists:inline.failedWith`.
- Скриншоты 1440 px светлой и тёмной темы сняты Playwright на своём стенде и приложены к отчёту исполнителя; пункт 3 ждёт просмотра человеком.
