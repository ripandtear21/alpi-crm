# Звёздочка у «Усі» во «Власники»

Type: task
Status: done 2026-12-05T23:15Z
PR: #219
Branch: crm-filters/40
Risk: —
Blocked by: None — can start immediately
Source: решение владельца 2026-12-05 (вопрос 4: «звёздочка у „Усі“ во „Власники“ — добавить, как в Pipedrive»); вопрос владельцу в `38-filter-cosmetics.md`; .scratch/crm-filters/spec.md («Меню «Фільтр»»)

Порядок: тикет добавляет миграцию и правит `packages/db/src/schema.ts` — тот же файл, что `crm-pipedrive-look/23` (миграция 0048). Начинать после слияния его PR; номер миграции — следующий после последнего в `main`.

## Что сделать

1. **Модель.** «Обране» (`filter_favorite`) получает вид записи `all` — «Усі» (без `saved_filter_id`, `target_user_id`, `team_id`); у пользователя в проекте не больше одной такой записи. Миграция: проверка `kind` и уникальность; типы — `schema.ts`.
2. **API.** `PUT` и `DELETE` для «Усі» по образцу `PUT /v1/filter-favorites/users/:userId` (`apps/api/src/saved-filters/routes.ts`, `service.ts`, `store.ts`, `openapi.ts`); список «Обране» отдаёт запись `all`. Ключ API — как у прочих записей «Обране».
3. **Меню.** У строки «Усі» во «Власники» — звёздочка (`apps/web/src/components/filter-menu/filter-menu.tsx`, по образцу «Я» из тикета 38); во «Обране» строка «Усі», выбор — как выбор «Усі» во «Власники». Переводы `filters` (uk, ru), если нужна подпись.

## Where in code

- новая миграция `packages/db/migrations/NNNN_<name>.ts`, `packages/db/src/schema.ts`
- `apps/api/src/saved-filters/routes.ts`, `service.ts`, `store.ts`, `openapi.ts`, `favorites.test.ts`
- `packages/shared/src` — тип записи «Обране», если он там
- `apps/web/src/components/filter-menu/filter-menu.tsx`, его API-клиент и фейк, `filter-menu.test.tsx`
- `apps/web/src/locales/uk/filters.json`, `apps/web/src/locales/ru/filters.json`
- `.scratch/crm-filters/stories/40-favorite-all-owners.md` — Code story PR

## Done when

- [ ] Тест базы: запись `all` без ссылок; вторая такая же у того же пользователя — отказ; изоляция проектов (запись проекта A не видна в B).
  - evidence: test-run pass · `pnpm vitest run packages/db/src/filter-favorite-all.test.ts packages/db/src/project-isolation.test.ts --testTimeout=180000` exit 0 · mac - · 9a1d788f6cb80f68067a4066e1ed1f96ca32f986
  - evidence: review pass · PR #219 · - - · 5bf6bbf2851fbb32b04aadb5121a6d296604bd51
- [ ] Тест API: `PUT`/`DELETE` «Усі» и список «Обране» с ней.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/saved-filters/favorites.test.ts apps/api/src/saved-filters/api-key.test.ts --testTimeout=60000` exit 0 · mac - · 9a1d788f6cb80f68067a4066e1ed1f96ca32f986
  - evidence: review pass · PR #219 · - - · 5bf6bbf2851fbb32b04aadb5121a6d296604bd51
- [ ] Тест меню: у «Усі» есть звёздочка; нажатие — «Усі» во «Обране»; выбор из «Обране» — как «Усі».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/filter-menu.test.tsx --testTimeout=60000` exit 0 · mac - · 9a1d788f6cb80f68067a4066e1ed1f96ca32f986
  - evidence: review pass · PR #219 · - - · 5bf6bbf2851fbb32b04aadb5121a6d296604bd51
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47580753526 · ci - · 5bf6bbf2851fbb32b04aadb5121a6d296604bd51

## Результат
