# Закреплённые заметки в «Фокусі» и «Закріпити» в «Історії»

Type: task
Status: done 2026-12-07T02:00Z
PR: #272
Branch: crm-pipedrive-look/32
Blocked by: 02, 45
Source: решение владельца 2026-12-04 (пункт 2 — «закреплённые заметки»); .scratch/crm-pipedrive-look/spec.md («Карточка сделки»); docs/research/pipedrive-parity.md (строка 9.3); экран Pipedrive — docs/research/pipedrive-screens.md (§3.4 «Фокус», «Закреплённая заметка»); решение оркестратора 2026-12-04 по новому порядку эпиков: модель и API закрепления — тикет 02 этого эпика (восстановлен, перенесён из `crm-integrations-api/10`); после 02; после 45 (заметки с форматированием: «Змінити» — редактором тикета 45, текст — форматированный)

## Что сделать

Повторяет «Фокус» Pipedrive (`pipedrive-screens.md` §3.4).

Маршрутов API здесь нет: контракт — тикет 02 (spec.md, «Модель данных»). Текст закреплённой заметки показывается форматированным, правка — редактором `components/note-editor/` тикета 45.

1. `components/timeline/focus.tsx`: закреплённые — `GET /v1/{deals|contacts|organizations}/:id/notes?pinned=true`; сверху «N закріплених нотаток» и «Сховати всі» (сворачивает до заголовков, выбор помнится до конца сессии вкладки), затем карточки закреплённых заметок: дата и время, автор; справа «Згорнути», «Змінити» (правка текста на месте — только у своей заметки автора с правом записи, `own && canWrite`, как в «Історії» `components/timeline/timeline.tsx:304`; API меняет текст только автору, `apps/api/src/notes/notes.ts:214`), «Відкріпити» (любая заметка записи при праве изменять запись); ниже текст. Затем задачи, как сейчас. Пустой «Фокус» — как сейчас.
2. «Історія» (`timeline.tsx`): у заметки в меню — «Закріпити» / «Відкріпити»; у закреплённой — значок булавки. Счётчик «N/100» в поле ввода заметки, как «2/100 notes» в Pipedrive.
3. Сделка, контакт и организация — одинаково.
4. Клиент ленты (`timeline-api.ts`, фейк) — `pinnedAt` из ответа заметки, `PUT` и `DELETE /v1/{deals|contacts|organizations}/:id/notes/:noteId/pin`; `422 PIN_LIMIT_REACHED` — сообщение «Можна закріпити не більше 100 нотаток»; `404 NOTE_NOT_FOUND` — заметку убрали, лента обновляется. Закрепить можно любую заметку записи (право — изменять запись), не только свою.
5. Переводы — `timeline`.

## Where in code

- `apps/web/src/components/timeline/focus.tsx`, `timeline.tsx`, `timeline-api.ts`, `fake-timeline-api.ts`, `timeline.css`
- `apps/web/src/locales/{uk,ru}/timeline.json`
- тесты рядом

## Done when

- [ ] Тест: закрепить заметку в «Історії» — она в «Фокусі» сверху; «Відкріпити» — ушла; «Сховати всі» сворачивает; «Змінити» сохраняет текст; `PIN_LIMIT_REACHED` — сообщение.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/focus-pinned.test.tsx` exit 0 · mac - · db27a8f1a9193b7d81d2bfd73ba5e42e87c5aab1
  - evidence: review pass · PR #272 · - - · e2a6d804499d52f51b13c5c97ae6de5c91850d38
- [ ] Тест: без права «изменять» запись — пунктов «Закріпити» и «Змінити» нет; на чужой закреплённой заметке «Відкріпити» есть, «Змінити» — нет.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/focus-pinned.test.tsx` exit 0 · mac - · db27a8f1a9193b7d81d2bfd73ba5e42e87c5aab1
  - evidence: review pass · PR #272 · - - · e2a6d804499d52f51b13c5c97ae6de5c91850d38
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/focus-pinned.test.tsx` exit 0 (axe test) · mac - · db27a8f1a9193b7d81d2bfd73ba5e42e87c5aab1
  - evidence: review pass · PR #272 · - - · e2a6d804499d52f51b13c5c97ae6de5c91850d38
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · db27a8f1a9193b7d81d2bfd73ba5e42e87c5aab1
  - evidence: review pass · PR #272 · - - · e2a6d804499d52f51b13c5c97ae6de5c91850d38
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47728335734 · ci - · e2a6d804499d52f51b13c5c97ae6de5c91850d38

## Результат
