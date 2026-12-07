# Правка в ячейке: списки контактов и организаций

Type: task
Status: claimed 2026-12-07T07:16Z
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
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
