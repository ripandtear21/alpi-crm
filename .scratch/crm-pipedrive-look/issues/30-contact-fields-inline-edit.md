# Страница контакта: поля правятся на месте, как в сделке

Type: task
Status: claimed 2026-12-05T13:07Z
Branch: crm-pipedrive-look/30
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 1 — «работает как в Pipedrive»); .scratch/crm-pipedrive-look/spec.md («Карточка сделки», «Списки»); docs/research/pipedrive-parity.md (строка 11.9); экран Pipedrive — docs/research/pipedrive-screens.md (§4.3 «Страница контакта»: карандаш при наведении)

## Что сделать

1. Новый компонент `components/record-fields/record-fields.tsx`: стандартные поля контакта (имя, фамилия, телефоны, email, язык, организация) и свои поля по группам (через `custom-field-groups.tsx`), каждое правится на месте: карандаш при наведении и фокусе, Enter сохраняет, Escape отменяет. Редакторы — `components/custom-fields/field-editor.tsx` и существующие проверки формы контакта (`components/contact-form/contact-form.tsx`: телефон, дубль). Свойство «режим сделки» — для блока «Контакт» в сделке (тикет 31).
2. Страница контакта (`routes/contacts/$contactId/contact-card-page.tsx`): левая колонка — этот компонент вместо показа полей и кнопки «Змінити» с окном. Окно остаётся только для «Змінити основний телефон / email», если на месте это неудобно, — решает исполнитель, записать в «Результат».
3. Права и скрытые поля — как в окне.
4. Переводы — `contact-card`.

## Where in code

- `apps/web/src/components/record-fields/**` (новое)
- `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx`
- `apps/web/src/locales/{uk,ru}/contact-card.json`
- тесты рядом

## Done when

- [ ] Тест компонента: правка имени, телефона и своего поля на месте; дубль телефона — предупреждение; Escape отменяет; без права — без карандаша.
- [ ] Тест страницы контакта: поля правятся на месте.
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
