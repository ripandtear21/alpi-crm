# Блок «Фокус» в карточке и выполненные задачи в истории

Type: task
Status: done 2026-12-03T04:58Z
PR: #113
Branch: crm-tasks/06
Blocked by: 04, 05
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункт 5); .scratch/crm-tasks/spec.md («Экраны», «Решено без владельца — подтвердить»)

## Что сделать

1. Блок «Фокус» над историей ленты на карточке сделки (`apps/web/src/routes/deals/$dealId/deal-card-page.tsx`, лента — строка 253), контакта (`apps/web/src/routes/contacts/$contactId/contact-card-page.tsx`) и организации (`apps/web/src/routes/organizations/$organizationId/organization-card-page.tsx`): невыполненные задачи записи по времени начала — значок типа, тема, дата и время (просроченные красным, сегодняшние зелёным), ответственный; галочка «виконано» (через `useCompleteTask`), клик — окно изменения (`TaskDialog`), меню — удалить. Пусто — «Немає запланованих задач» и «+ Заплануй задачу».
2. История: новый вид записи ленты `task` — выполненные задачи (кто и когда выполнил, результат) и удалённые. API — новая ветка в `timelineRows` и `'task'` в `TIMELINE_KINDS` (`apps/api/src/timeline/timeline.ts:41`); экран — фильтр «Задачі» в `FILTERS` (`apps/web/src/components/timeline/timeline.tsx:39`) и вид записи.
3. Задачи вне охвата чтения в «Фокусе» и истории не показываются.
4. Переводы — `apps/web/src/locales/{uk,ru}/timeline.json`.

## Where in code

- `apps/api/src/timeline/**`
- `apps/web/src/components/timeline/**` — блок «Фокус» (`focus.tsx`) и вид записи `task`
- `apps/web/src/routes/deals/$dealId/deal-card-page.tsx`, `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx`, `apps/web/src/routes/organizations/$organizationId/organization-card-page.tsx`
- `apps/web/src/locales/{uk,ru}/timeline.json`
- тесты рядом

## Done when

- [ ] Тест API ленты: выполненная задача сделки — запись `task` с автором выполнения и результатом; фильтр `task` отдаёт только их; задача вне охвата не попадает.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/timeline` exit 0 · mac - · 3978eaebbc180d428dbe96dd41185ecf07037763
  - evidence: review pass · PR #113 · - - · c9d402b981f47eae0e23c0c7f0d324b4f7d27481
- [ ] Тест экрана: «Фокус» показывает невыполненные задачи по времени, отметка «виконано» убирает задачу из «Фокуса» и добавляет запись в историю.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline` exit 0 · mac - · 3978eaebbc180d428dbe96dd41185ecf07037763
  - evidence: review pass · PR #113 · - - · c9d402b981f47eae0e23c0c7f0d324b4f7d27481
- [ ] Тест: «Фокус» на карточках контакта и организации показывает их задачи.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx apps/web/src/routes/organizations/$organizationId/organization-card-page.test.tsx` exit 0 · mac - · 3978eaebbc180d428dbe96dd41185ecf07037763
  - evidence: review pass · PR #113 · - - · c9d402b981f47eae0e23c0c7f0d324b4f7d27481
- [ ] Тест красный на мутанте: если ветка `task` ленты не фильтрует по охвату, тест охвата падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/timeline/records.test.ts -t "охвата чтения задач"` на мутантах ветки task (sql true; ownerInScope без права смотреть) exit 1, без мутанта exit 0 · mac - · 3978eaebbc180d428dbe96dd41185ecf07037763
  - evidence: review pass · PR #113 · - - · c9d402b981f47eae0e23c0c7f0d324b4f7d27481
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47034350438 · ci - · c9d402b981f47eae0e23c0c7f0d324b4f7d27481

## Результат

Проверка на мутантах (2026-12-03, ветка `crm-tasks/06`), тест «задача вне охвата чтения задач в ленту не попадает…» в `apps/api/src/timeline/records.test.ts`:

- в ветке `task` ленты условие охвата заменено на `true` — тест красный: `expected [ …(3) ] to deeply equal [ Array(1) ]` (менеджеру «свои» видны задачи коллеги);
- условие охвата заменено на `ownerInScope(…, scopes.tasks.read, …)` без проверки права «задачи: смотреть» — тест красный: `expected [ { kind: 'task', …(6) }, …(2) ] to deeply equal []` (роль без права на задачи видит их);
- без мутанта — зелёный.
