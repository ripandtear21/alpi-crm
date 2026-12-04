# Правдоподобные фильтры, «Обране», закреплённые и застоявшиеся сделки в pnpm seed

Type: task
Status: done 2026-12-04T18:57Z
PR: #176
Branch: crm-filters/10
Blocked by: 01, 03, 06, 14, 15, 16, 17
Source: .scratch/crm-filters/spec.md («Seed»); .scratch/crm-build/map.md (Notes: в каждом эпике — заполнение локальной базы правдоподобными данными); .scratch/crm-tasks/issues/12-seed-tasks.md (образец); ответы владельца на вопросы спецификации 2026-12-03 (2 — срок неактивности этапа, 5 — закреплённые, 6 — фильтры задач)

## Что сделать

1. `pnpm seed` в каждом проекте seed создаёт (стартовые четыре создаёт сам проект — тикеты 06, 29):
   - 6–8 фильтров проекта с условиями всех видов: относительные даты («Новий лід сьогодні», «Створено цього тижня», «Створено 3 місяці тому або раніше»), регистрации («UTM Source = facebook за 7 днів»), задачи («Без задач у моїй команді», «Остання задача понад 14 днів тому»), контакт («Контакт: мова = ru»), история этапов («Етап — був „…“»), причина проигрыша («Програні цього місяця з причиною …»), пользовательское поле («SQL3 і вище»), «належить команді», группа «АБО»;
   - 1–2 фильтра команды; по 2–3 личных у части менеджеров; 1 личный фильтр ключа API seed; 2–3 фильтра задач («Передзвонити сьогодні», «Задачі угод на етапі …»);
   - «Обране» у части пользователей (фильтр, человек, команда); 2–3 закреплённых фильтра у части пользователей;
   - срок неактивности («Неактивна (днів)») у двух-трёх этапов и несколько открытых сделок на них, не обновлявшихся дольше срока, — чтобы «Застояні» и отметка на канбане были видны.
2. Записывает своим кодом seed (`apps/api/src/seed/**`), не правя `apps/api/src/saved-filters/**`; условия проверяются `parseFilter`. Только выдуманные названия и значения.
3. `--reset` удаляет только созданное seed (договор `apps/api/src/cli/seed.ts:3`).

## Where in code

- `apps/api/src/seed/**`
- `apps/api/src/cli/seed.ts`
- тесты рядом (`apps/api/src/cli/seed.test.ts`)

## Done when

- [ ] Тест seed: в проекте seed есть фильтры сделок всех трёх видимостей, фильтр ключа и фильтры задач; каждый проходит `parseFilter`; каждый фильтр проекта отдаёт хотя бы одну сделку (задачу) на данных seed; «Застояні» не пуст.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/filters-store.test.ts` exit 0 · mac - · 95eb237bae8a6e38fb359579a7e2d70a1e02e226
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/filters-store.test.ts apps/api/src/cli/seed.test.ts apps/api/src/seed/tasks-store.test.ts` exit 0 · mac - · 2862c238eab0d378c437ae682ec8aed9b261db1e
  - evidence: review pass · PR #176 · - - · e13a742e559eee88a670e5079b5bcbff547d0df3
- [ ] Тест `--reset`: фильтры, «Обране», закреплённые и сроки неактивности seed удалены, стартовые и созданные людьми остались.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/filters-store.test.ts` exit 0 · mac - · 95eb237bae8a6e38fb359579a7e2d70a1e02e226
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/filters-store.test.ts apps/api/src/cli/seed.test.ts apps/api/src/seed/tasks-store.test.ts` exit 0 · mac - · 2862c238eab0d378c437ae682ec8aed9b261db1e
  - evidence: review pass · PR #176 · - - · e13a742e559eee88a670e5079b5bcbff547d0df3
- [ ] Тест: повторный `pnpm seed` не дублирует фильтры.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/filters-store.test.ts` exit 0 · mac - · 95eb237bae8a6e38fb359579a7e2d70a1e02e226
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/filters-store.test.ts apps/api/src/cli/seed.test.ts apps/api/src/seed/tasks-store.test.ts` exit 0 · mac - · 2862c238eab0d378c437ae682ec8aed9b261db1e
  - evidence: review pass · PR #176 · - - · e13a742e559eee88a670e5079b5bcbff547d0df3
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47398091060 · ci - · e13a742e559eee88a670e5079b5bcbff547d0df3

## Результат
