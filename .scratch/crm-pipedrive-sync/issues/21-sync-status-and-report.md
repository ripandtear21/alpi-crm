# Состояние синхронизации, проблемы и отчёт сверки для администратора

Type: task
Status: open
Risk: high
Blocked by: 16, 18
Source: .scratch/crm-pipedrive-sync/spec.md («API», «День перехода» — 0 расхождений и 0 блокирующих проблем); docs/research/pipedrive-sync.md (раздел 5, этапы 3 и 5 — отчёт расхождений); после 18 — общий `apps/api/src/app.ts`

## Что сделать

1. `apps/api/src/pipedrive-sync/status.ts` — по проекту: в зеркале ли, время последнего опроса, последней полной сверки, последнего события вебхука; проблемы по кодам (блокирующие отдельно); отчёт последней сверки — число и сумма сделок по воронкам и этапам в CRM и в Pipedrive, строки с разницей; ход фоновой загрузки истории и файлов (сделано / всего).
2. `apps/api/src/pipedrive-sync/status-routes.ts` — `GET /v1/pipedrive-sync/status` и `GET /v1/pipedrive-sync/issues?code=&cursor=` (`spec.md`, «API»): только администратор проекта сессией; ключу API — `403 API_KEY_NOT_ALLOWED`; проблемы — только своего проекта и аккаунтные без проекта (`project_id is null`) — только администратору системы. Подключить в `apps/api/src/app.ts`, описать в OpenAPI.
3. Экран `apps/web/src/routes/settings/pipedrive-sync-page.tsx` (ссылка из настроек проекта, видна администратору): плашки «Зеркало: так/ні», времена, таблица сверки по воронкам и этапам с подсветкой разницы, список проблем с кодом и номером Pipedrive (ссылка на запись Pipedrive по номеру, без данных клиента), ход истории и файлов. uk/ru.
4. Предупреждение на экране: опроса не было больше часа; вебхук молчит больше суток при включённом вебхуке.

## Where in code

- `apps/api/src/pipedrive-sync/status.ts`, `status-routes.ts` (новое) и тесты
- `apps/api/src/app.ts`
- `apps/web/src/routes/settings/pipedrive-sync-page.tsx`, `pipedrive-sync-api.ts`, `fake-pipedrive-sync-api.ts` (новое) и тест
- `apps/web/src/router.tsx`, `apps/web/src/routes/settings/settings-page.tsx` (ссылка)
- `apps/web/src/locales/uk/settings.json`, `apps/web/src/locales/ru/settings.json`

## Done when

- [ ] Тест API: администратор проекта видит состояние и проблемы своего проекта; менеджер — `403`; ключ API — `403`; проблемы проекта B из контекста A не видны.
- [ ] Тест: отчёт сверки показывает разницу по этапу, где в CRM на одну сделку меньше, и пустую разницу, когда числа и суммы совпадают.
- [ ] Тест: в ответах нет имён, телефонов, email и названий записей — только id, коды и числа.
- [ ] Тест интерфейса: экран показывает разницу и блокирующие проблемы; предупреждение «опроса не было больше часа».
- [ ] `GET /v1/openapi.json` описывает оба маршрута.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — видимость проблем между проектами и ролями.

## Результат
