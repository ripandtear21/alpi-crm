# Окно «Нова угода»: организация, ожидаемая дата закрытия, метки

Type: task
Status: open
Blocked by: 01
Source: .scratch/crm-pipedrive-look/spec.md («Канбан и боковая панель», «Модель данных»); docs/research/pipedrive-parity.md (замечание критика 9, строка 4.7); экран Pipedrive — стандартное окно «+ Сделка» (в нашем аккаунте не открывали, опись docs/research/pipedrive-screens.md §8 «Не проверено»); после `crm-integrations-api/07` (`labelIds` в `POST /v1/deals`)

## Что сделать

Сейчас в окне (`routes/deals/new-deal-dialog.tsx`) контакт, воронка, этап, название, сумма — без организации и даты закрытия.

1. Добавить поля: «Організація» (поиск с созданием новой, как в форме контакта; по умолчанию — организация выбранного контакта), «Очікувана дата закриття», «Мітки» — `LabelPicker` тикета 01 в режиме «до создания сделки».
2. `POST /v1/deals` (`apps/api/src/deals/deals.ts`): принимает `organizationId` и `expectedCloseDate` (если ещё нет). OpenAPI. `labelIds` (до 20) уже принимает `crm-integrations-api/07`.
3. Порядок полей — как в стандартном окне Pipedrive: контакт, организация, название, стоимость, воронка и этап, метки, ожидаемая дата закрытия. Сверить с нашим Pipedrive в `crm-build/17`.
4. Переводы — `deals`.

## Where in code

- `apps/web/src/routes/deals/new-deal-dialog.tsx`
- `apps/api/src/deals/deals.ts`, `apps/api/src/deals/openapi.ts`
- `apps/web/src/routes/deals/deals-api.ts`, `fake-deals-api.ts`
- `apps/web/src/locales/{uk,ru}/deals.json`
- тесты рядом

## Done when

- [ ] Тест окна: организация подставляется от контакта; новая организация создаётся из поиска; метки и дата уходят в `POST`; созданная сделка их имеет.
- [ ] Тест API: `POST /v1/deals` с организацией другого проекта — 422 (метки проверяет `crm-integrations-api/07`).
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
