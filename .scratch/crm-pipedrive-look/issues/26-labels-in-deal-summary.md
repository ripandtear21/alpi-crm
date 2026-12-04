# Метки в «Підсумку» карточки сделки

Type: task
Status: open
Blocked by: 01, 31
Source: решение владельца 2026-12-04 (пункт 2 — «метки»); .scratch/crm-pipedrive-look/spec.md («Карточка сделки»); docs/research/pipedrive-parity.md (строки 4.7, 8.3); экран Pipedrive — docs/research/pipedrive-screens.md (§3.3 «Сводка»: «Добавить метки»); после `crm-integrations-api/07` (метки на сделке по одной)

## Что сделать

1. «Підсумок» (`deal-sidebar.tsx`, `Summary`): строка «Мітки» — `LabelChip` тикета 01 с названиями; без меток — «Додати мітки». Нажатие открывает `LabelPicker` тикета 01: каждый флажок — `PUT` или `DELETE /v1/deals/:id/labels/:labelId`; больше 20 — сообщение `DEAL_LABEL_LIMIT_REACHED`.
2. Без права «изменять» сделку — только чтение.
3. Клиент карточки (`deal-card-api.ts`, фейк) — `labelIds` из ответа сделки; после изменения меток карточка и канбан обновляются.
4. Переводы — `deal-card`.

## Where in code

- `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx`
- `apps/web/src/routes/deals/$dealId/deal-card-api.ts`, `fake-deal-card-api.ts`
- `apps/web/src/locales/{uk,ru}/deal-card.json`
- тесты рядом

## Done when

- [ ] Тест: поставить две метки и снять одну — три запроса по одной метке, чипы верны; предел 20 — сообщение; без права — без кнопки.
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
