# Настройка меток в «Налаштуваннях»

Type: task
Status: done 2026-12-06T13:52Z
PR: #243
Blocked by: 01
Source: решение владельца 2026-12-04 (пункт 2 — «метки»); .scratch/crm-pipedrive-look/spec.md («Модель данных»); docs/research/pipedrive-parity.md (строки 4.7, 18.5); экран Pipedrive — настройки меток сделки (в описи не открывали; вид — как наши справочники «Причини програшу» и «Типи задач»); после 41 (справочник `/v1/deal-labels`) — через 01

## Что сделать

1. Страница `/p/<код>/settings/labels` (`routes/settings/labels-page.tsx`, новая; клиент и фейк — из `components/deal-labels/` тикета 01, своего не заводить), ссылка в `settings-page.tsx`, маршрут в `router.tsx`. Вид — как справочник «Причини програшу» (`lost-reasons-page.tsx`, `directory-controls.tsx`).
2. Список меток (клиент и `LabelChip` тикета 01): цветная точка и название, порядок перетаскиванием и с клавиатуры (`PUT /v1/deal-labels/order`), «Додати мітку» (название 1–50 символов, цвет из 8), правка. «Видалити» — удаление настоящее, не в архив (контракт тикета 41): подтверждение «Мітку буде знято з усіх угод», после удаления — сообщение с числом сделок из ответа. Предел 100 меток — сообщение `LABEL_LIMIT_REACHED`.
3. Только с правом «воронки» (`pipelines`), как у маршрутов справочника; остальным страница — «нет доступа», как другие настройки.
4. Переводы — `settings`.

## Where in code

- `apps/web/src/routes/settings/labels-page.tsx` (новое)
- `apps/web/src/routes/settings/settings-page.tsx`
- `apps/web/src/router.tsx`
- `apps/web/src/locales/{uk,ru}/settings.json`
- тесты рядом

## Done when

- [ ] Тест страницы: добавить, переименовать, перекрасить, переставить; удалить с подтверждением — сообщение с числом сделок; повтор имени — ошибка у поля (`LABEL_NAME_TAKEN`); без права «воронки» — «нет доступа».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/labels-page.test.tsx` exit 0 · mac - · b76b1665b90f3918000328a648a02ce038a8ab80
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/labels-page.test.tsx` exit 0 (16 тестов, с видом строки метки) · mac - · 641793014b65e6eb98dfbb259e1683fa19e005fc
  - evidence: review pass · PR #243 · - - · d1cb87aadb6730d338043eb8f556e42184c15665
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/labels-page.test.tsx` exit 0 (axe: экран со списком — без нарушений) · mac - · b76b1665b90f3918000328a648a02ce038a8ab80
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/labels-page.test.tsx` exit 0 (axe: экран со списком — без нарушений) · mac - · 641793014b65e6eb98dfbb259e1683fa19e005fc
  - evidence: review pass · PR #243 · - - · d1cb87aadb6730d338043eb8f556e42184c15665
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: screenshot pass · Playwright page.screenshot() на стенде e2e/support/stack-process.ts: экран меток, светлая и тёмная тема, 1440 px, строка в один ряд (57 px, как у причин проигрыша); пути — в отчёте исполнителя доработки 1 · mac dev · 641793014b65e6eb98dfbb259e1683fa19e005fc
  - evidence: review pass · PR #243 · - - · d1cb87aadb6730d338043eb8f556e42184c15665
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · b76b1665b90f3918000328a648a02ce038a8ab80
  - evidence: review pass · PR #243 · - - · d1cb87aadb6730d338043eb8f556e42184c15665
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47652874389 · ci - · d1cb87aadb6730d338043eb8f556e42184c15665

## Результат
