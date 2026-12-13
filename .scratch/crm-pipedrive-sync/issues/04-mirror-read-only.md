# Режим зеркала: записи из Pipedrive только для чтения до дня перехода

Type: task
Status: done 2026-12-13T14:07Z
PR: #324
Branch: crm-pipedrive-sync/04
Risk: high
Blocked by: 02
Source: решение владельца 2026-12-04 (до дня перехода CRM только показывает данные; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Режим только чтения»)

## Что сделать

1. Промежуточный слой `apps/api/src/middleware/mirror-mode.ts`: если у проекта запроса `pipedrive_mirror = true`, запросы `POST`, `PUT`, `PATCH`, `DELETE` к разделам из списка `spec.md` («Режим только чтения») отвечают `409 PROJECT_MIRROR_READ_ONLY` (RFC 9457) — и сессией, и ключом API. Список разделов — один массив префиксов путей в этом файле; разделы вне списка (фильтры, «Обране», закреплённые, виды, уведомления, роли, участники, команды, ключи API, вебхуки CRM, источники регистраций) не затронуты.
2. Подключить слой в `apps/api/src/app.ts` после `projectContext` для `/v1/*`, `/members/*/transfer` и других путей записи сделок вне `/v1` (передача сделок `memberTransferRoutes`, массовые операции `/v1/bulk-jobs`, откат `/v1/history`, входящие `/v1/inbound`).
3. Приём регистраций (`apps/api/src/intake/auth.ts`): источник проекта в зеркале — тот же отказ, регистрация не пишется во входящие.
4. `GET /project` (`apps/api/src/projects/projects.ts`, `currentProjectRoutes`) отдаёт `pipedriveMirror`.
5. Клиент: полоса `apps/web/src/layout/mirror-banner.tsx` над страницей, когда `pipedriveMirror` — «Дані з Pipedrive — лише перегляд до дня переходу» (uk) / «Данные из Pipedrive — только просмотр до дня перехода» (ru); подключить в `app-layout.tsx`.
6. Запись синхронизации (модуль `apps/api/src/pipedrive-sync/`) идёт мимо HTTP и слоем не затрагивается.

## Where in code

- `apps/api/src/middleware/mirror-mode.ts` (новое) и тест
- `apps/api/src/app.ts`
- `apps/api/src/intake/auth.ts`
- `apps/api/src/projects/projects.ts`
- `apps/web/src/layout/mirror-banner.tsx` (новое), `apps/web/src/layout/app-layout.tsx`, `apps/web/src/locales/uk/layout.json`, `apps/web/src/locales/ru/layout.json`
- тесты рядом; тест ключом — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест: проект в зеркале — `PATCH /v1/deals/:id`, `POST /v1/contacts`, `DELETE /v1/tasks/:id`, загрузка файла к сделке, массовая операция и восстановление из корзины — `409 PROJECT_MIRROR_READ_ONLY` сессией администратора и ключом API; данные в базе не изменились.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts` exit 0 · mac - · 27087c1e599e9c4b229d350f34398b6b8003943e
- [ ] Тест: в том же проекте `POST /v1/filters`, изменение роли участника и создание ключа API — успешны; `GET` всех разделов — `200`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts` exit 0 · mac - · 27087c1e599e9c4b229d350f34398b6b8003943e
- [ ] Тест: проект не в зеркале — те же запросы проходят как раньше.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts` exit 0 · mac - · 27087c1e599e9c4b229d350f34398b6b8003943e
- [ ] Тест: регистрация в источник проекта в зеркале — отказ, во входящих нет строки.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts` exit 0 · mac - · 27087c1e599e9c4b229d350f34398b6b8003943e
- [ ] Тест: каждый префикс записи из `app.ts` для сделок, контактов, организаций, задач, заметок, файлов, товаров, воронок, полей покрыт списком (тест перебирает маршруты OpenAPI с методами записи и проверяет, что каждый либо в списке, либо в явном списке разрешённых).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts` exit 0 · mac - · 27087c1e599e9c4b229d350f34398b6b8003943e
- [ ] Тест интерфейса: полоса видна при `pipedriveMirror: true`, нет — при `false`.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/layout/mirror-banner.test.tsx` exit 0 · mac - · 27087c1e599e9c4b229d350f34398b6b8003943e
- [ ] Тест красный на мутанте: убрать `PATCH` из проверяемых методов — тест изменения сделки падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · мутант PATCH в READ_METHODS: `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts` exit 1, 4 failed (PATCH /v1/deals/:id: expected 200 to be 409) · mac - · 27087c1e599e9c4b229d350f34398b6b8003943e
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49118210980 · ci - · d41aa3677963bc6d57f48f3b327a7215aa90c626

Проверка: max-review и линза безопасности (`security`) — обход запрета записи другим путём.

## Результат

- Слой `apps/api/src/middleware/mirror-mode.ts` (`mirrorMode`, список `MIRROR_READ_ONLY_PREFIXES`) стоит в `apps/api/src/app.ts` сразу после `projectContext`, до `idempotency()`: отказ 409 не запоминается по Idempotency-Key. Запись — любой метод, кроме `GET`, `HEAD`, `OPTIONS` (набор `READ_METHODS`), а не перечень `POST`/`PUT`/`PATCH`/`DELETE`: незнакомый метод тоже считается записью.
- Сверх списка `spec.md` закрыты: справочник меток сделок `/v1/deal-labels` (в Pipedrive метки — варианты поля сделки), «не дубль» `/v1/duplicates`, откат изменений ключа API `/v1/api-keys/*/undo`.
- Ключ API в зеркале: изменение сделки, контакт, задача — 409; загрузка файла, массовая операция и восстановление из корзины ключу закрыты при любой роли (403 `API_KEY_NOT_ALLOWED` из `middleware/api-key.ts` раньше контекста проекта, так же вне зеркала).
- Тест покрытия перебирает все маршруты приложения `createApp(...).routes` с методами записи (шире описания OpenAPI: в нём только маршруты ключа API) — каждый либо в списке зеркала, либо в явном списке `MIRROR_WRITABLE` теста.
- Приём регистраций (`apps/api/src/intake/auth.ts`): после проверки ключа источника и лимита — 409 `PROJECT_MIRROR_READ_ONLY` для `/intake/registrations` и `/intake/webinar-views`; строки `inbound_request` нет.
- Мутант (пункт 7, один прогон): `PATCH` добавлен в `READ_METHODS` — `pnpm vitest run apps/api/src/middleware/mirror-mode.test.ts` exit 1, 4 теста красные, первый — «PATCH /v1/deals/:id: expected 200 to be 409». Код возвращён.
