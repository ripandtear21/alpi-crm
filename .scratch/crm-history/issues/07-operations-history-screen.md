# Экран «Історія операцій» и «Скасувати» после массовой операции

Type: task
Status: done 2026-12-02T07:32Z
PR: #66
Branch: crm-history/07
Blocked by: 02, 04
Source: .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункты 5, 6, 7, 9); .scratch/crm-history/spec.md («Экраны»)

## Что сделать

- **«Налаштування → Історія операцій»** — новый пункт меню (`apps/web/src/routes/settings/settings-page.tsx`) и экран: массовые операции и откаты за 30 дней из `GET /api/v1/history/operations` (тикет 04) — действие, кто, когда, сколько записей, статус. У операции, которую можно откатить, — «Скасувати»; у нельзя — причина (срок истёк, уже скасовано, це скасування). Откат в списке — с пометкой, что он откатывает, и без кнопки (пункт 7).
- **Окно отката** — общий компонент для этого экрана и тикета 09: предпросмотр («повернеться N, пропущено M» с разбивкой по причинам), подтверждение, прогресс фоновой задачи (как в `apps/web/src/routes/deals/list/bulk-dialog.tsx`), итоговый отчёт: вернули / пропустили и почему, по записям со ссылками на карточки; для «змінено після операції» — кто и когда.
- **«Скасувати» сразу после операции**: окно массовой операции (`bulk-dialog.tsx`, состояние «завершено») и окно передачи сделок (`apps/web/src/routes/settings/transfer-deals-dialog.tsx`) показывают «Скасувати» — то же окно отката.
- **Лента записи**: изменения отката — с автором «кто откатил» и пометкой «скасування операції X» со ссылкой на экран истории (`apps/api/src/timeline/timeline.ts` отдаёт `operation_id` и вид операции; `apps/web/src/components/timeline/timeline.tsx` показывает).
- Тексты — uk и ru; работает на 375 px.

## Where in code

- `apps/web/src/routes/settings/history/**` — новое: экран, окно отката, клиент API
- `apps/web/src/routes/settings/settings-page.tsx` — пункт меню
- `apps/web/src/router.tsx` — маршрут экрана
- `apps/web/src/routes/deals/list/bulk-dialog.tsx` — «Скасувати» после завершения
- `apps/web/src/routes/settings/transfer-deals-dialog.tsx` — «Скасувати» после передачи
- `apps/web/src/components/timeline/**` — пометка отката в ленте
- `apps/api/src/timeline/timeline.ts` — операция строки истории в ленте
- `apps/web/src/locales/{uk,ru}/history.json` — новое: тексты экрана и окна
- `apps/web/src/i18n/resources.ts` — подключение пространства `history`
- `apps/web/src/locales/{uk,ru}/settings.json` — пункт меню
- `apps/web/src/locales/{uk,ru}/timeline.json` — пометка отката

## Done when

- [ ] Тест экрана: список операций, «Скасувати» → предпросмотр → прогресс → отчёт с пропущенной сделкой и причиной; у отката нет кнопки; у операции старше 30 дней — причина вместо кнопки.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/history/history-page.test.tsx` exit 0 · mac - · 6d6f9a29f2f4be8624ce5d3a762fdabf9df6d0e9
  - evidence: review pass · PR #66 · - - · ae18327facc9dbe74cd20785531f158111ef64fd
- [ ] Тест: окно массовой операции после завершения показывает «Скасувати»; окно передачи сделок — тоже.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/settings/members-page.test.tsx` exit 0 · mac - · 6d6f9a29f2f4be8624ce5d3a762fdabf9df6d0e9
  - evidence: review pass · PR #66 · - - · ae18327facc9dbe74cd20785531f158111ef64fd
- [ ] Тест ленты: изменение отката показано с автором и пометкой «скасування операції».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/api/src/timeline/records.test.ts` exit 0 · mac - · 6d6f9a29f2f4be8624ce5d3a762fdabf9df6d0e9
  - evidence: review pass · PR #66 · - - · ae18327facc9dbe74cd20785531f158111ef64fd
- [ ] Менеджер видит только свои операции; администратор — все.
  - evidence: test-run pass · `pnpm verify` exit 0 (apps/api/src/history/routes.test.ts:402) · mac - · 6d6f9a29f2f4be8624ce5d3a762fdabf9df6d0e9
  - evidence: review pass · PR #66 · - - · ae18327facc9dbe74cd20785531f158111ef64fd
- [ ] Тексты uk и ru; экран и окно работают на 375 px.
  - evidence: review pass · PR #66 · - - · ae18327facc9dbe74cd20785531f158111ef64fd
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 6d6f9a29f2f4be8624ce5d3a762fdabf9df6d0e9
  - evidence: review pass · PR #66 · - - · ae18327facc9dbe74cd20785531f158111ef64fd
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46829016737 · ci - · ae18327facc9dbe74cd20785531f158111ef64fd

## Результат

- Экран — `apps/web/src/routes/settings/history/history-page.tsx`, маршрут `/p/<код>/settings/history`, пункт «Історія операцій» в настройках. Кого показывать, решает API тикета 04: менеджеру — свои операции, администратору — все (`apps/api/src/history/routes.test.ts:402`).
- Окно отката — `UndoDialog` в `apps/web/src/routes/settings/history/undo-dialog.tsx`, не зависит от вида операции: предпросмотр и запуск приходят пропсом `actions`, прогресс и отчёт — общий `GET /history/undos/:id`. Массовая операция — `operationUndo`; тикет 09 передаст свои `actions` для ключа API за период.
- Окна массовой операции и передачи сделок находят операцию истории по id фоновой задачи в `GET /history/operations` (первые 5 страниц); задача без операции истории — «нечего откатывать» (NOTHING_TO_UNDO).
- Лента: `apps/api/src/timeline/timeline.ts` отдаёт у изменения `change.operation` (id, вид, у отката — откаченная операция и её действие); лента показывает пометку «скасування операції X» ссылкой на экран истории.
- Ограничение: имена авторов операций и поздних правок берутся из `GET /deals/owners`. Менеджеру с видимостью «свои» и для отключённых участников имя не приходит — показывается «інший користувач». Заменить, когда у API появится справочник имён участников проекта без ограничения охватом.
