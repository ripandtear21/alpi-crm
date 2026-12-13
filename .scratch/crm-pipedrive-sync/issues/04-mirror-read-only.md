# Режим зеркала: записи из Pipedrive только для чтения до дня перехода

Type: task
Status: claimed 2026-12-13T00:00Z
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
- [ ] Тест: в том же проекте `POST /v1/filters`, изменение роли участника и создание ключа API — успешны; `GET` всех разделов — `200`.
- [ ] Тест: проект не в зеркале — те же запросы проходят как раньше.
- [ ] Тест: регистрация в источник проекта в зеркале — отказ, во входящих нет строки.
- [ ] Тест: каждый префикс записи из `app.ts` для сделок, контактов, организаций, задач, заметок, файлов, товаров, воронок, полей покрыт списком (тест перебирает маршруты OpenAPI с методами записи и проверяет, что каждый либо в списке, либо в явном списке разрешённых).
- [ ] Тест интерфейса: полоса видна при `pipedriveMirror: true`, нет — при `false`.
- [ ] Тест красный на мутанте: убрать `PATCH` из проверяемых методов — тест изменения сделки падает (проверено один раз, результат в «Результат»).
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — обход запрета записи другим путём.

## Результат
