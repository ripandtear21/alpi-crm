# Закреплённые заметки в ленте карточки: блок «Закріплені», «Закріпити» и «Відкріпити»

Type: task
Status: open
Blocked by: 10
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 1 — без переобучения; пункт 2 — закреплённые заметки); .scratch/crm-integrations-api/spec.md («API по пробелам», 10–11 — «Интерфейс»); docs/design/actum-design-system.md

## Что сделать

1. Лента карточки сделки, контакта и организации (`apps/web/src/components/timeline/timeline.tsx`, `timeline-api.ts`, `fake-timeline-api.ts`): над лентой — блок «Закріплені» с закреплёнными заметками записи (`GET .../notes?pinned=true`), новые закреплённые сверху. Закреплённая заметка остаётся и в ленте на своём месте, с отметкой булавки.
2. В меню заметки — «Закріпити» / «Відкріпити» (`PUT` / `DELETE .../notes/{noteId}/pin`). Пункт виден с правом изменять запись; заметки ключа API тоже можно закрепить и открепить.
3. Тексты — uk и ru (`apps/web/src/locales/{uk,ru}/timeline.json`); блок работает на 375 px.

## Where in code

- `apps/web/src/components/timeline/**`
- `apps/web/src/locales/uk/timeline.json`, `apps/web/src/locales/ru/timeline.json`

## Done when

- [ ] Тест ленты (Vitest, `apps/web`): закреплённая заметка в блоке «Закріплені» и в ленте; «Відкріпити» убирает её из блока; «Закріпити» добавляет наверх блока.
- [ ] Тест прав: без права изменять запись пунктов «Закріпити» и «Відкріпити» нет.
- [ ] Тест: без закреплённых заметок блока нет.
- [ ] Тексты uk и ru есть для всех новых строк.
- [ ] `pnpm verify` зелёный (CI).

## Результат
