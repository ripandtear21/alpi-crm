# Настройка меток в «Налаштуваннях»

Type: task
Status: open
Blocked by: 01
Source: решение владельца 2026-12-04 (пункт 2 — «метки»); .scratch/crm-pipedrive-look/spec.md («Модель данных»); docs/research/pipedrive-parity.md (строки 4.7, 18.5); экран Pipedrive — настройки меток сделки (в описи не открывали; вид — как наши справочники «Причини програшу» и «Типи задач»); после `crm-integrations-api/06` (справочник `/v1/deal-labels`)

## Что сделать

1. Страница `/p/<код>/settings/labels` (`routes/settings/labels-page.tsx`, клиент `labels-api.ts` и фейк — новые), ссылка в `settings-page.tsx`, маршрут в `router.tsx`. Вид — как справочник «Причини програшу» (`lost-reasons-page.tsx`, `directory-controls.tsx`).
2. Список меток (клиент и `LabelChip` тикета 01): цветная точка и название, порядок перетаскиванием и с клавиатуры (`PUT /v1/deal-labels/order`), «Додати мітку» (название 1–50 символов, цвет из 8), правка. «Видалити» — удаление настоящее, не в архив (контракт `crm-integrations-api/06`): подтверждение «Мітку буде знято з усіх угод», после удаления — сообщение с числом сделок из ответа. Предел 100 меток — сообщение `LABEL_LIMIT_REACHED`.
3. Только с правом «воронки» (`pipelines`), как у маршрутов справочника; остальным страница — «нет доступа», как другие настройки.
4. Переводы — `settings`.

## Where in code

- `apps/web/src/routes/settings/labels-page.tsx`, `labels-api.ts`, `fake-labels-api.ts` (новые)
- `apps/web/src/routes/settings/settings-page.tsx`
- `apps/web/src/router.tsx`
- `apps/web/src/locales/{uk,ru}/settings.json`
- тесты рядом

## Done when

- [ ] Тест страницы: добавить, переименовать, перекрасить, переставить; удалить с подтверждением — сообщение с числом сделок; повтор имени — ошибка у поля (`LABEL_NAME_TAKEN`); без права «воронки» — «нет доступа».
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
