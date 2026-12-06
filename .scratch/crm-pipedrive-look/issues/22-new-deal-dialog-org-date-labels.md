# Окно «Нова угода»: организация, ожидаемая дата закрытия, метки

Type: task
Status: done 2026-12-06T18:35Z
PR: #252
Branch: crm-pipedrive-look/22
Blocked by: 01
Source: .scratch/crm-pipedrive-look/spec.md («Канбан и боковая панель», «Модель данных»); docs/research/pipedrive-parity.md (замечание критика 9, строка 4.7); экран Pipedrive — стандартное окно «+ Сделка» (в нашем аккаунте не открывали, опись docs/research/pipedrive-screens.md §8 «Не проверено»); после 42 (`labelIds` в `POST /v1/deals`) — через 01

## Что сделать

Сейчас в окне (`routes/deals/new-deal-dialog.tsx`) контакт, воронка, этап, название, сумма — без организации и даты закрытия.

1. Добавить поля: «Організація» (поиск с созданием новой, как в форме контакта; по умолчанию — организация выбранного контакта), «Очікувана дата закриття», «Мітки» — `LabelPicker` тикета 01 в режиме «до создания сделки».
2. API не меняется: `POST /v1/deals` уже принимает `organizationId` и `expectedCloseDate` (`apps/api/src/deals/openapi.ts:285`, `:292`), `labelIds` (до 20) добавляет тикет 42. Меняется только веб-клиент: `createDeal` в `deals-api.ts` и фейк передают эти поля.
3. Порядок полей — как в стандартном окне Pipedrive: контакт, организация, название, стоимость, воронка и этап, метки, ожидаемая дата закрытия. Сверить с нашим Pipedrive в `crm-build/17`.
4. Переводы — `deals`.

## Where in code

- `apps/web/src/routes/deals/new-deal-dialog.tsx`
- `apps/web/src/routes/deals/deals-api.ts`, `fake-deals-api.ts`
- `apps/web/src/locales/{uk,ru}/deals.json`
- тесты рядом

## Done when

- [ ] Тест окна: организация подставляется от контакта; новая организация создаётся из поиска; метки и дата уходят в `POST`; созданная сделка их имеет.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/new-deal-dialog.test.tsx` exit 0 · mac - · 040d9a2de008a9c475fb2b5b9449596e111140aa
  - evidence: review pass · PR #252 · - - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682445641 · ci - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
- [ ] Тест клиента: `createDeal` отправляет `organizationId`, `expectedCloseDate` и `labelIds`; ошибка API (`422`) показывается у поля.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deals-api.test.ts apps/web/src/routes/deals/new-deal-dialog.test.tsx` exit 0 (клиент и отказ у поля) · mac - · 040d9a2de008a9c475fb2b5b9449596e111140aa
  - evidence: review pass · PR #252 · - - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682445641 · ci - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/new-deal-dialog.test.tsx` exit 0 (тест axe окна) · mac - · 040d9a2de008a9c475fb2b5b9449596e111140aa
  - evidence: review pass · PR #252 · - - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682445641 · ci - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: screenshot pass · Playwright page.screenshot 1440x1100 разметки окна из happy-dom (подставные API) с CSS vite build ветки, светлая и тёмная тема: .scratch/crm-pipedrive-look/evidence/22-new-deal-dialog-1440-light.png и -dark.png · mac dev · 040d9a2de008a9c475fb2b5b9449596e111140aa · scrub: 2026-12-06
  - evidence: review pass · PR #252 · - - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 040d9a2de008a9c475fb2b5b9449596e111140aa
  - evidence: review pass · PR #252 · - - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682445641 · ci - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: review pass · PR #252 · - - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682445641 · ci - · cd0e28c80ce6a5c8ab92064e7b17ec0bf9074f37

## Результат
