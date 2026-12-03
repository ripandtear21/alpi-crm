# Блок «Фокус» в карточке и выполненные задачи в истории

Type: task
Status: claimed 2026-12-03T03:35Z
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
- [ ] Тест экрана: «Фокус» показывает невыполненные задачи по времени, отметка «виконано» убирает задачу из «Фокуса» и добавляет запись в историю.
- [ ] Тест: «Фокус» на карточках контакта и организации показывает их задачи.
- [ ] Тест красный на мутанте: если ветка `task` ленты не фильтрует по охвату, тест охвата падает (проверено один раз, результат в «Результат»).
- [ ] `pnpm verify` зелёный.

## Результат
