# Метки сделок: модель, API, журнал изменений, seed

Type: task
Status: open
Risk: high
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 2 — «карточка канбана и метки»); решение при нарезке 2026-12-04 «модель и API меток — в этом эпике»; .scratch/crm-pipedrive-look/spec.md («Модель данных», «Термины»); docs/research/pipedrive-parity.md (строки 4.7, 18.5); docs/research/pipedrive-screens.md (§2.3, §3.3)

## Что сделать

Меток в CRM нет. Этот тикет даёт модель и API; интерфейс — тикеты 10, 22, 25, 26, 27. Эпик `crm-integrations-api` добавит поверх только события вебхуков, своей миграции на эти таблицы не делает.

1. Миграция (номер — следующий в `main`): `deal_label` (`id`, `project_id`, `name` до 60 символов, `color` — один из `green`, `blue`, `purple`, `yellow`, `orange`, `red`, `gray`, `teal`, `position`, `archived_at`, `created_at`; имя уникально в проекте среди неархивных — частичный уникальный индекс) и `deal_label_link` (`project_id`, `deal_id`, `label_id`; первичный ключ `deal_id, label_id`; уходит вместе со сделкой). RLS по `project_id` у обеих, как в `0001_project_isolation.ts`. Типы — `packages/db/src/schema.ts`.
2. `packages/shared/src/labels/` — тип метки, список цветов, проверка входа (имя, цвет).
3. API `apps/api/src/labels/` (новое), маршрут в `apps/api/src/app.ts`: `GET /v1/labels` (право «смотреть» сделки; архивные — с `?archived=true`), `POST`, `PATCH /v1/labels/:id` (имя, цвет, позиция), `DELETE /v1/labels/:id` — в архив (право «настройки»). Ключ API — с теми же правами роли ключа. Повтор имени — `409 LABEL_NAME_TAKEN`.
4. Метки сделки: поле `labelIds` в `GET /v1/deals/:id`, `PATCH /v1/deals/:id`, `POST /v1/deals` (`apps/api/src/deals/deals.ts`). Чужая или архивная метка при установке — `422 LABEL_UNKNOWN`. Изменение — одна запись в журнале изменений сделки («Мітки: A → A, B»). Выдачу канбана и списка делает тикет 10.
5. OpenAPI (`apps/api/src/deals/openapi.ts` и описание `/v1/labels`).
6. `pnpm seed`: по 4–5 выдуманных меток в каждом проекте, часть сделок с метками.
7. `GLOSSARY.md` — термин «Метка сделки» (текст — в разделе «Термины» спецификации).

## Where in code

- новая миграция `packages/db/migrations/NNNN_deal_labels.ts`
- `packages/db/src/schema.ts`, `packages/db/src/project-isolation.test.ts`
- `apps/api/src/labels/**` (новое), `apps/api/src/app.ts`
- `apps/api/src/deals/deals.ts`, `apps/api/src/deals/openapi.ts`
- `packages/shared/src/labels/**` (новое), `packages/shared/src/index.ts`
- `apps/api/src/seed/**`
- `GLOSSARY.md`
- тесты рядом

## Done when

- [ ] Тест изоляции: метки и связи проекта A не видны в контексте проекта B без фильтра в коде (`project-isolation.test.ts`).
- [ ] Тесты API: создать, переименовать, перекрасить, в архив; повтор имени — 409; роль без права «настройки» — 403; ключ API без права — 403.
- [ ] Тест: `PATCH /v1/deals/:id` с `labelIds` ставит и снимает метки, журнал изменений получает одну запись; чужая и архивная метка — 422; архивная метка остаётся на сделке и видна в `GET`.
- [ ] Тест: сделка в корзине и стёртая сделка — связи не мешают и уходят вместе со сделкой.
- [ ] OpenAPI описывает `/v1/labels` и `labelIds` (тест описания, как у других маршрутов).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
