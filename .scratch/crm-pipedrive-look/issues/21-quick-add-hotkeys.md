# Быстрое добавление «+» в шапке с клавишами D, A, P, O, N

Type: task
Status: done 2026-12-07T10:21Z
PR: #271
Branch: crm-pipedrive-look/21
Blocked by: 06, 20, 22, 45
Source: решение владельца 2026-12-04 (пункт 2 — «„+“ с горячими клавишами»); .scratch/crm-pipedrive-look/spec.md («Каркас»; «Вне эпика»: лиды и товары); docs/research/pipedrive-parity.md (строка 1.5); экран Pipedrive — docs/research/pipedrive-screens.md (§1.2, §1.3 «Быстрое добавление»); решение владельца 2026-12-04 (ответ C — заметки с форматированием): текст заметки — редактором тикета 45

## Что сделать

Повторяет меню «+» Pipedrive (`pipedrive-screens.md` §1.3) без пунктов «Лид» (L) и «Товар» (R): разделов нет.

1. Кнопка «+» «Швидке додавання» справа от поиска (`layout/app-header.tsx`), подсказка с клавишей «+». Меню (`layout/quick-add.tsx`, новое): Угода — D, Задача — A, Контакт — P, Організація — O, Нотатка — N; у пункта иконка и клавиша справа.
2. Окна: сделка — `routes/deals/new-deal-dialog.tsx` (тикет 22); задача — `components/task-form/task-dialog.tsx`; контакт — окно тикета 20; организация — `components/organization-form/organization-dialog.tsx` (тикет 20); заметка — новое окно `components/note-form/quick-note-dialog.tsx`: поиск записи (сделка, контакт или организация — через существующий поиск `components/search-bar/search-api.ts`) и текст в редакторе `components/note-editor/` тикета 45 (с форматированием, как в Pipedrive), сохранение в ленту записи.
3. Клавиши: «+» открывает меню; D, A, P, O, N — сразу окно, когда фокус не в поле ввода, не в редакторе и не открыт диалог; с Ctrl, ⌘ и Alt — не срабатывают. Клавиши работают на любом экране проекта.
4. Пункт без права (создавать сделки, контакты, организации, задачи, заметки) не показывается, его клавиша ничего не делает.
5. Переводы — `layout`.

## Where in code

- `apps/web/src/layout/app-header.tsx`, `apps/web/src/layout/quick-add.tsx` (новое)
- `apps/web/src/components/note-form/**` (новое)
- `apps/web/src/locales/{uk,ru}/layout.json`
- тесты рядом, `e2e/**`
- `playwright.config.ts` — проект для `e2e/quick-add.spec.ts` (без него сценарий не запускается ни в CI, ни локально)
- `apps/web/src/layout/quick-add.css` (новое), `apps/web/src/ui/menu.tsx` (необязательные props меню; решение оркестратора)

## Done when

- [ ] Тест меню: пункты с клавишами; каждый пункт открывает своё окно; пункт без права скрыт.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` exit 0 · mac - · d261227d
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` exit 0 · mac - · 7c0430d0
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` exit 0 · mac - · 9c3c7fed4ab18d5b7a40924065e0b2eeaf3a42d9
  - evidence: review pass · PR #271 · - - · 8f03fa2b8b1a8a44f2a5ba41aaba24a1f26c640c
- [ ] Тест клавиш: D открывает окно сделки; в поле ввода «d» печатается и окна нет; с Ctrl — ничего.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` exit 0 · mac - · d261227d
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` exit 0 · mac - · 7c0430d0
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` exit 0 · mac - · 9c3c7fed4ab18d5b7a40924065e0b2eeaf3a42d9
  - evidence: review pass · PR #271 · - - · 8f03fa2b8b1a8a44f2a5ba41aaba24a1f26c640c
- [ ] Тест окна заметки: выбрать сделку поиском, сохранить — заметка в её ленте.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/note-form/quick-note-dialog.test.tsx` exit 0 · mac - · 2919a3e95ae6695c16f59910ed3a1b4d861f00ea
  - evidence: review pass · PR #271 · - - · 8f03fa2b8b1a8a44f2a5ba41aaba24a1f26c640c
- [ ] Прогон Playwright: на списке задач нажать P — создать контакт; нажать N — заметка к нему; вывод с кодом выхода приложен к отчёту.
  - evidence: review pass · PR #271 · - - · 8f03fa2b8b1a8a44f2a5ba41aaba24a1f26c640c
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/note-form/quick-note-dialog.test.tsx` exit 0 · mac - · 2919a3e95ae6695c16f59910ed3a1b4d861f00ea
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` exit 0 · mac - · d261227d
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/quick-add.test.tsx` exit 0 · mac - · 9c3c7fed4ab18d5b7a40924065e0b2eeaf3a42d9
  - evidence: review pass · PR #271 · - - · 8f03fa2b8b1a8a44f2a5ba41aaba24a1f26c640c
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #271 · - - · 8f03fa2b8b1a8a44f2a5ba41aaba24a1f26c640c
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · d261227d
  - evidence: review pass · PR #271 · - - · 8f03fa2b8b1a8a44f2a5ba41aaba24a1f26c640c
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47732239066 · ci - · 8f03fa2b8b1a8a44f2a5ba41aaba24a1f26c640c

## Результат
