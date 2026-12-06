# Окно «Програно» как в Pipedrive: одно поле с поиском, свободная причина, комментарий

Type: task
Status: done 2026-12-06T19:19Z
PR: #256
Branch: crm-pipedrive-look/24
Blocked by: 23, 13
Source: решение владельца 2026-12-04 (пункт 2 — «окно „Проиграно“»); .scratch/crm-pipedrive-look/spec.md («Окно „Програно“»); docs/research/pipedrive-parity.md (строка 10.1); экран Pipedrive — docs/research/pipedrive-screens.md (§3.5 «Окно „Проиграно“»)

## Что сделать

Повторяет окно Pipedrive (`pipedrive-screens.md` §3.5).

1. Одно окно `routes/deals/lost-dialog.tsx` для канбана и карточки сделки: `LoseDialog` в `routes/deals/$dealId/deal-dialogs.tsx` заменяется им.
2. Заголовок «Позначити як програну». Поле «Причина програшу» — список с поиском (`ui/combobox.tsx`), плоский: «Група | Причина», только действующие, в порядке групп и причин справочника. Если введённого текста нет — пункт «Інша причина: <текст>» (тикет 23; решение владельца 2026-12-04 по вопросу 3 — вариант А). «Коментар (необов'язково)» — многострочное поле. Подпись: «Причини програшу налаштовує адміністратор у „Налаштуваннях“». Кнопки «Скасувати» и красная «Позначити як програну», недоступная без причины.
3. Шапка карточки сделки показывает свободную причину и комментарий у проигранной.
4. Переводы — `deals`, `deal-card`.

## Where in code

- `apps/web/src/routes/deals/lost-dialog.tsx`
- `apps/web/src/routes/deals/$dealId/deal-dialogs.tsx`, `deal-header.tsx` (только показ причины)
- `apps/web/src/routes/deals/kanban-page.tsx` (вызов окна)
- `apps/web/src/locales/{uk,ru}/deals.json`, `deal-card.json`
- тесты рядом

## Done when

- [ ] Тест окна: поиск по части названия причины и группы; выбор и комментарий уходят в запрос; свободная причина уходит как `lostReasonText`; без причины кнопка недоступна; архивных нет.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/lost-dialog.test.tsx` exit 0 · mac - · a4e9309ab7454de2757b4da8880b70bb83f37c9c
  - evidence: review pass · PR #256 · - - · 9e09fc260f5b82183e74db978a25b379d9a1d819
- [ ] Тест: на канбане и в карточке сделки открывается одно и то же окно.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/lost-dialog.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/deal-panel.test.tsx apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 · mac - · a4e9309ab7454de2757b4da8880b70bb83f37c9c
  - evidence: review pass · PR #256 · - - · 9e09fc260f5b82183e74db978a25b379d9a1d819
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/lost-dialog.test.tsx` exit 0 (axe: пустое окно и открытый список) · mac - · a4e9309ab7454de2757b4da8880b70bb83f37c9c
  - evidence: review pass · PR #256 · - - · 9e09fc260f5b82183e74db978a25b379d9a1d819
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: screenshot pass · Playwright page.screenshot 1440x900, Vite-сборка ветки со стендом карточки сделки (API — фейки тестов), светлая и тёмная тема: /tmp/wave-cpl-20261206/impl-24/shots/{lost-dialog-empty,lost-dialog-search,lost-dialog-filled,deal-header-lost}-{light,dark}.png · mac dev · a4e9309ab7454de2757b4da8880b70bb83f37c9c
  - evidence: review pass · PR #256 · - - · 9e09fc260f5b82183e74db978a25b379d9a1d819
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · a4e9309ab7454de2757b4da8880b70bb83f37c9c
  - evidence: review pass · PR #256 · - - · 9e09fc260f5b82183e74db978a25b379d9a1d819
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47689246074 · ci - · 9e09fc260f5b82183e74db978a25b379d9a1d819

## Результат
