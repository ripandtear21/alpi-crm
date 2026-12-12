# Выбор чипов типов задач — общий для списка и календаря задач

Type: bug
Status: done 2026-12-12T20:30Z
PR: #314
Branch: crm-pipedrive-look/67
Blocked by: 38
Source: решение владельца 2026-12-12 — завести тикет на дефект, найденный приёмочным сценарием тикета 38 (тест 12а в `test.fixme`, PR #310); спецификация, пункт 12 приёмки владельцем: «в календаре — те же чипы».

## Что сделать

Сейчас каждый экран хранит выбранные чипы типов задач в своём состоянии страницы: `apps/web/src/routes/tasks/tasks-page.tsx:263` и `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:152` (`useState<string[]>([])`). Менеджер выбирает «Дзвінок» и «Зустріч» в списке задач, переходит в календарь — там выбор сброшен.

1. Выбор чипов типов задач — один на оба экрана задач: выбранные в списке типы выбраны и в календаре, и обратно. Где хранить (параметр адреса, общее состояние клиента, настройка вида пользователя на сервере, как колонки тикета 14) — решает исполнитель по соседнему коду; выбор держится при переходе между экранами и при перезагрузке страницы.
2. Снять `test.fixme` с теста 12а в `e2e/crm-pipedrive-look-acceptance.spec.ts`.

## Where in code

- `apps/web/src/routes/tasks/tasks-page.tsx`
- `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx`
- `apps/web/src/components/task-type-chips/**` (если общий выбор живёт рядом с компонентом)
- `e2e/crm-pipedrive-look-acceptance.spec.ts` (снять `test.fixme` с 12а; тест 12а — начать со сброса чипов «Усі»: тест 12 в той же вкладке оставляет выбор, теперь он запоминается — разрешено ранней проверкой 2026-12-12)
- тесты рядом

## Done when

- [ ] Тест компонента или экрана: выбор чипов в списке задач виден в календаре и обратно.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-type-chips apps/web/src/routes/tasks` exit 0 · mac - · dde14187415c0d12508b974f4b46ef0996d0fe26
  - evidence: review pass · PR #314 · - - · 68424e9fac7caa5ac4f5ceb48243d1fadc174a85
- [ ] Тест 12а приёмочного сценария без `test.fixme` проходит (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49021843302 · ci - · 68424e9fac7caa5ac4f5ceb48243d1fadc174a85
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49021843302 · ci - · 68424e9fac7caa5ac4f5ceb48243d1fadc174a85

## Результат
