# Метки в интерфейсе: «Налаштування → Мітки угод», карточка сделки, канбан, колонка списка, seed

Type: task
Status: open
Blocked by: 07, 09
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 1 — менеджеры переходят без переобучения; пункт 2 — метки); .scratch/crm-integrations-api/spec.md («API по пробелам», 06–09 — «Интерфейс»); docs/design/actum-design-system.md; после 09 — он добавляет ключ столбца `labels` в `LIST_COLUMNS`

## Что сделать

1. Экран «Налаштування → Мітки угод» (новые `apps/web/src/routes/settings/deal-labels-page.tsx`, `deal-labels-api.ts`, `fake-deal-labels-api.ts`; пункт меню — `settings-page.tsx`; маршрут — `apps/web/src/router.tsx`): список меток с цветом, создать, переименовать, выбрать цвет из 8, перетащить порядок, удалить с подтверждением «Мітку буде знято з N угод». Экран открывается с правом «воронки» (`pipelines`), без права — только чтение.
2. Карточка сделки (`apps/web/src/routes/deals/$dealId/deal-header.tsx`, `deal-card-api.ts`, `fake-deal-card-api.ts`): метки цветными плашками под названием; кнопка «Мітки» — выбор с поиском, отметка ставит или снимает одну метку (`PUT`/`DELETE /v1/deals/{id}/labels/{labelId}`). Без права изменять сделку — только просмотр. История сделки (`deal-changes.tsx`) показывает изменение меток названиями.
3. Канбан (`apps/web/src/components/deal-card/deal-card.tsx`): до трёх плашек меток на карточке, остальные — «+N».
4. Список сделок (`apps/web/src/routes/deals/list/**`, кроме `filter-editor.tsx` и `filter-options.ts`): колонка «Мітки» (ключ `labels` из тикета 09).
5. `pnpm seed` (`apps/api/src/seed/**`): 4–5 выдуманных меток в каждом проекте («Призначена зустріч», «VIP», «Повторний клієнт»…) и метки у части сделок.
6. Тексты — uk и ru; экран работает на 375 px.

## Where in code

- `apps/web/src/routes/settings/deal-labels-*` (новое), `apps/web/src/routes/settings/settings-page.tsx`, `apps/web/src/router.tsx`
- `apps/web/src/routes/deals/$dealId/**`
- `apps/web/src/components/deal-card/**`
- `apps/web/src/routes/deals/list/**` кроме `filter-editor.tsx` и `filter-options.ts`
- `apps/web/src/routes/deals/deals-api.ts`, `fake-deals-api.ts`
- переводы `deal-card`, `settings`, `lists`, `deals` (`apps/web/src/locales/{uk,ru}/`)
- `apps/api/src/seed/**`

## Done when

- [ ] Тест экрана настроек (Vitest, `apps/web`): создать, переименовать, сменить цвет, удалить с подтверждением; без права «воронки» кнопок изменения нет.
- [ ] Тест карточки сделки: поставить и снять метку — запросы `PUT` и `DELETE` с id одной метки, остальные метки не меняются; без права изменять — выбора нет.
- [ ] Тест канбана: карточка с пятью метками показывает три и «+2».
- [ ] Тест списка: колонка «Мітки» выводит названия.
- [ ] Тест seed (`apps/api/src/cli/seed.test.ts` или рядом): в каждом проекте есть метки и сделки с ними.
- [ ] Тексты uk и ru есть для всех новых строк (проверка ключей переводов проходит).
- [ ] `pnpm verify` зелёный (CI).

## Результат
