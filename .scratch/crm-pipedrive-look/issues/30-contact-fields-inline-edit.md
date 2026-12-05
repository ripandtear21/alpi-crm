# Страница контакта: поля правятся на месте, как в сделке

Type: task
Status: done 2026-12-05T15:23Z
PR: #194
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
- `apps/web/src/components/contact-form/contact-form.tsx` — только `export` у `useContactError` (разрешение оркестратора после ранней проверки)
- тесты рядом

## Done when

- [ ] Тест компонента: правка имени, телефона и своего поля на месте; дубль телефона — предупреждение; Escape отменяет; без права — без карандаша.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/record-fields/record-fields.test.tsx` exit 0 · mac - · 99e90df2b0e854fc09ab0511696d3389426bd561
  - evidence: review pass · PR #194 · - - · 5f95609cf43d3ee5789166ada312874ddffa4e52
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47534418728 · ci - · 5f95609cf43d3ee5789166ada312874ddffa4e52
- [ ] Тест страницы контакта: поля правятся на месте.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 · mac - · 99e90df2b0e854fc09ab0511696d3389426bd561
  - evidence: review pass · PR #194 · - - · 5f95609cf43d3ee5789166ada312874ddffa4e52
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47534418728 · ci - · 5f95609cf43d3ee5789166ada312874ddffa4e52
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/record-fields/record-fields.test.tsx apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 (тесты axe) · mac - · 99e90df2b0e854fc09ab0511696d3389426bd561
  - evidence: review pass · PR #194 · - - · 5f95609cf43d3ee5789166ada312874ddffa4e52
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47534418728 · ci - · 5f95609cf43d3ee5789166ada312874ddffa4e52
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #194 · - - · 5f95609cf43d3ee5789166ada312874ddffa4e52
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 99e90df2b0e854fc09ab0511696d3389426bd561
  - evidence: review pass · PR #194 · - - · 5f95609cf43d3ee5789166ada312874ddffa4e52
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47534418728 · ci - · 5f95609cf43d3ee5789166ada312874ddffa4e52
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47534418728 · ci - · 5f95609cf43d3ee5789166ada312874ddffa4e52

## Результат

- Новый компонент `components/record-fields/record-fields.tsx` (`RecordFields`, режимы `contact` и `deal`): имя, фамилия, телефоны, email, язык общения, организация и свои поля по группам правятся на месте. Карандаш виден при наведении на строку и при фокусе (на сенсорном экране — всегда), Enter сохраняет, Escape отменяет. Запрос изменения контакта несёт только изменённое поле; без изменений запрос не уходит. Режим `deal` (для тикета 31) не показывает строки имени и фамилии.
- Решение исполнителя по пункту 2: окно «Змінити контакт» и кнопка «Змінити» со страницы контакта убраны целиком. Основной телефон и email тоже меняются на месте: правка телефонов или email открывает их список с кнопками «Зробити основним», «Прибрати» и «+ Телефон» / «+ Email». Форма контакта (`ContactFormDialog`) остаётся для создания контакта в карточке организации.
- Отказы API — как в форме контакта: `useContactError` из `contact-form.tsx` теперь экспортируется (разрешение оркестратора после ранней проверки: только `export`, сопоставление не копируется). Дубль телефона — «Контакт з цим телефоном уже є» со ссылкой «Відкрити існуючий»; правка остаётся открытой.
- Escape у своих полей — обработчик на обёртке групп нажимает «Скасувати» открытой формы поля (комментарий `shortcut:` в коде): у `custom-field-groups.tsx` своего Escape нет, а файл в этой волне правит тикет 28. Переделать, когда `custom-field-groups` получит свой Escape.
