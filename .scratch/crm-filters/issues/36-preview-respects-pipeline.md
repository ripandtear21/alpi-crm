# «Попередній перегляд» учитывает выбранную воронку списка сделок

Type: task
Status: done 2026-12-05T18:05Z
PR: #198
Branch: crm-filters/36
Risk: —
Blocked by: None — can start immediately
Source: owner-check fail 2026-12-05 of crm-filters 11, item 6 — 30-rework-11-item-6.md (дефект 6 «мешает»); .scratch/crm-filters/spec.md («Решено без владельца — подтвердить», «Попередній перегляд»; «Приёмка владельцем», шаги 3 и 14)

## Что сделать

Приоритет: **мешает** (шаг 14 сценария «Приёмка владельцем»).

Что видел владелец: в списке сделок выбрана воронка ALPI; новый фильтр «Статус = Виграна» → «Попередній перегляд» — «17 угод»; после сохранения в списке — 15. То же на шаге 3: предпросмотр «5 угод», после сохранения — «3 угоди». Предпросмотр считает по всем воронкам.

Причина в коде: `previewFilter` (`apps/web/src/routes/deals/list/list-view.tsx:364-368`) шлёт в `api.page` и `api.count` только условия редактора; выдача списка добавляет воронку через `baseNodes` (`apps/web/src/routes/deals/list/list-selection.ts:178-189`, используется в `listScope`, строка 195).

1. Предпросмотр — те же условия редактора плюс выбранная воронка (`pipeline eq <id>`), без владельца, команды и быстрых условий меню: их фильтр после сохранения заменяет (выбор фильтра в меню заменяет владельца — `spec.md`, «Меню «Фільтр»»). Без выбранной воронки («Усі воронки») — как сейчас.
2. Помощник «условие воронки выбора» — в `list-selection.ts` (экспорт), чтобы предпросмотр и выдача брали воронку одинаково.
3. Контакты и организации — без воронки, не меняются; экран задач свой предпросмотр строит сам (`tasks-page.tsx:381`) — вне тикета.

## Where in code

- `apps/web/src/routes/deals/list/list-view.tsx` (`previewFilter`, строки 364-378)
- `apps/web/src/routes/deals/list/list-selection.ts`, `list-selection.test.ts`
- тест предпросмотра: `apps/web/src/routes/deals/list/filter-columns.test.tsx` или `lists.test.tsx`

## Done when

- [ ] Тест: в списке сделок с выбранной воронкой предпросмотр запрашивает страницу и счётчик с условием воронки, число предпросмотра равно числу списка после сохранения фильтра (фейковый API: сделки в двух воронках); с «Усі воронки» — без условия воронки.
  - evidence: test-run pass · `pnpm vitest run src/routes/deals/list/filter-columns.test.tsx --testTimeout=60000` exit 0 · mac - · f6af20f209ed116b25c2a8c8e3cdf61c13993058
  - evidence: review pass · PR #198 · - - · 6285c4b5d4f8d11f386e3a3deb5e655dc89d8a6f
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47543557587 · ci - · 6285c4b5d4f8d11f386e3a3deb5e655dc89d8a6f
- [ ] Тест: помощник воронки выбора — пусто без воронки, одно условие `pipeline eq` с ней.
  - evidence: test-run pass · `pnpm vitest run src/routes/deals/list/list-selection.test.ts --testTimeout=60000` exit 0 · mac - · f6af20f209ed116b25c2a8c8e3cdf61c13993058
  - evidence: review pass · PR #198 · - - · 6285c4b5d4f8d11f386e3a3deb5e655dc89d8a6f
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47543557587 · ci - · 6285c4b5d4f8d11f386e3a3deb5e655dc89d8a6f
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47543557587 · ci - · 6285c4b5d4f8d11f386e3a3deb5e655dc89d8a6f

## Результат
