# Точные описания: phoneRaw, маршруты синхронизации в OpenAPI, шапка теста задач, индекс миграции 0062

Type: task
Status: done 2026-12-22T13:20Z
PR: #396
Branch: crm-integrations-api/25
Blocked by: —
Source: четыре предложения из отчётов 2026-12-21; рекомендация управляющей сессии worfy master от 2026-12-22, взята по умолчанию: владелец отдельно не отвечал и может изменить

Поведение не меняется, исправляются только описания.

## Что сделать

1. OpenAPI, регистрации: `phoneRaw` описан как «если не разобран», а поле заполнено всегда. Описание — по коду, в том числе когда поле null. Проверить то же утверждение в `docs/setup/integrations-api.md`.
2. OpenAPI показывает маршруты синхронизации с Pipedrive, хотя ключу они отвечают 403. Сделать как у остальных маршрутов только для сессии: схема `session` или отсутствие в описании, как принято в `apps/api/src/openapi/openapi.ts`. Если так уже и есть, а неточно другое, назвать в «Результате».
3. Шапка и названия тестов `apps/api/src/acceptance/crm-tasks.acceptance.test.ts` описывают старый отбор сделки (до #375): привести к коду. Проверки не менять.
4. Миграция 0062 строит индекс обычным `create index`: запись в таблицу `registration` стоит, пока индекс строится. Применённую миграцию не переписывать. Записать предупреждение туда, где описано обновление базы (`docs/`), с правилом: на рабочей базе с данными миграции с индексом запускать, когда приём заявок остановлен или нагрузка мала; для новых больших таблиц — `create index concurrently` отдельной миграцией, если это позволяет наш запуск миграций (проверить по коду). Если документа об обновлении базы нет, — строка в тикет `crm-build/12` («Запуск»), «Notes».

## Where in code

- `apps/api/src/registrations/openapi.ts`
- `apps/api/src/pipedrive-sync/routes.ts`, `apps/api/src/pipedrive-sync/status-routes.ts`, `apps/api/src/contacts/openapi.ts`
- `apps/api/src/acceptance/crm-tasks.acceptance.test.ts` — только шапка и названия
- `docs/setup/integrations-api.md`, документ об обновлении базы или `.scratch/crm-build/issues/12-launch-epic-scope.md`

## Done when

- [ ] Тест OpenAPI: маршруты синхронизации в описании не обещают доступ ключу.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · d8fa83a8b1d4cf0900256ce4a6239b48db078049
  - evidence: review pass · PR #396 · - - · e5c5f81c0811ae4f237db47989be03c60a8c8cfa
- [ ] Описание `phoneRaw` совпадает с кодом и с руководством.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations/registrations.test.ts` exit 0 · mac - · d8fa83a8b1d4cf0900256ce4a6239b48db078049
  - evidence: review pass · PR #396 · - - · e5c5f81c0811ae4f237db47989be03c60a8c8cfa
- [ ] Приёмочный тест задач проходит, его проверки не изменены.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/acceptance/crm-tasks.acceptance.test.ts` exit 0 · mac - · d8fa83a8b1d4cf0900256ce4a6239b48db078049
  - evidence: review pass · PR #396 · - - · e5c5f81c0811ae4f237db47989be03c60a8c8cfa
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/51061246257 · ci - · e5c5f81c0811ae4f237db47989be03c60a8c8cfa

Проверка: линза правильности (`correctness`).

## Результат

Поведение не менялось: правки только в описаниях, комментариях теста и документах. Из четырёх находок подтвердились три, вторая (маршруты синхронизации) — нет.

1. **`phoneRaw` — исправлено.** Описание в `apps/api/src/registrations/openapi.ts` теперь следует приёму (`parseRegistration` в `packages/shared/src/intake/registration.ts`): присланный номер хранится и тогда, когда он разобран. Null — номер не прислан, пустой, прислан объектом или списком (тогда он в `extra`), контакт в корзине или вне охвата, у роли нет права «контакты: смотреть». Пример регистрации в описании показывал разобранный `phone` и `phoneRaw: null`, такого приём не пишет; теперь там `067 000 00 01`. Новый тест в `registrations.test.ts` пропускает телефон примера через разбор приёма; на прежнем примере он падал. Руководство `docs/setup/integrations-api.md` уже было верным, не менялось.
2. **Маршруты синхронизации — уже верно, код не менялся.** `GET /v1/pipedrive-sync/status` и `GET /v1/pipedrive-sync/issues` описаны со схемой `session`, без `bearer`, и в тексте обоих сказано, что ключу — 403. Это проверяют прежние тесты `pipedrive-sync/status-routes.test.ts` и `http/http.test.ts`. В `pipedrive-sync/routes.ts` HTTP-маршрутов нет: там соответствие воронок Pipedrive проектам и команда CLI. Неточно другое: два комментария в `apps/api/src/openapi/openapi.ts` (шапка файла и `v1Document`) говорят, что в описание попадают только маршруты `keyRoute`. Два маршрута синхронизации туда попадают и без него. Файла нет в списке тикета, комментарии не менялись.
3. **Приёмочный тест задач — исправлено.** Шапка теперь говорит, что у просроченной сделки одна открытая задача с началом не позже послезавтра, а не «не позже сегодня». То же исправлено в комментарии поля `overdueTask`: он повторял старый отбор. Названия тестов старого отбора не упоминают, они прежние. Проверки не изменены.
4. **Индекс миграции 0062 — предупреждение записано** в «Notes» тикета [`crm-build/12`](../../crm-build/issues/12-launch-epic-scope.md): документа об обновлении базы в `docs/` нет. Миграция не тронута. По коду и пробному прогону:
   - мигратор применяет все новые миграции одной общей транзакцией, а не по транзакции на миграцию. Запись в `registration` стоит до конца прогона;
   - `create index concurrently` отдельной миграцией сейчас невозможен. Пробный прогон `migrateToLatest` на временной базе упал с `CREATE INDEX CONCURRENTLY cannot run inside a transaction block` и откатил и предыдущую миграцию. Поэтому совет из тикета записан с условием: сначала мигратору нужен прогон без общей транзакции.
