# Нестабильные тесты: гонка в catch-up вебхуков и необработанный ECONNREFUSED 127.0.0.1:3000

Type: task
Status: done 2026-12-03T19:54Z
PR: #139
Branch: crm-filters/26
Risk: high
Blocked by: —
Source: слова владельца 2026-12-03: «Заодно сделай тикет на нестабильные тесты (гонка в webhook-endpoints/catch-up.test.ts; необработанный ECONNREFUSED 127.0.0.1:3000 в run 47084604591, из-за которого verify краснеет при всех зелёных тестах)»; логи первых попыток CI-запусков 47084604591, 47092208602, 47107948521, 47070878387 (`gh run view <id> --attempt 1 --log-failed`); волна 2 эпика (см. spec.md, «Волны»)

## Что сделать

В CI три случайных падения. Все они проходят при перезапуске, но каждый раз удлиняют CI до 13–14 мин (замер в тикете 25). Ниже причины — гипотезы по логам и коду, локально не воспроизведены.

### 1. Необработанная ошибка: Vitest выходит с кодом 1 при всех зелёных тестах (47084604591, 47092208602)

Что в логах первой попытки. «Test Files 152 passed (152)» (в 47092208602 — 153), затем «Vitest caught 1 unhandled error during the test run» и `Uncaught Exception: terminating connection due to administrator command`. Код PostgreSQL — `57P01`: сервер закрыл соединение, потому что базу останавливают. Vitest пишет: «This error originated in "packages/db/src/project-isolation.test.ts" test file».

ECONNREFUSED `::1:3000` / `127.0.0.1:3000` эти запуски красными **не делает**. Эти строки печатаются сотнями (около 450) в каждом запуске, в том числе в зелёной второй попытке и в зелёных запусках. Это шум в stderr, код выхода от него не меняется. Его тоже убрать, см. пункт 2.

Гипотеза. В `packages/db/src/project-isolation.test.ts:211` создаётся `new pg.Pool({ connectionString: url.href, max: 1 })` для роли приложения. У этого пула нет обработчика `'error'`. У рабочего `createDb` такой обработчик есть (`packages/db/src/index.ts:66-67`, `pool.on('error')` и `client.on('error')`). В `afterAll` (`project-isolation.test.ts:278-281`) идут `app.destroy()`, `owner.destroy()`, затем `testDb.stop()`. Если в этот момент у пула ещё есть простаивающее соединение (например, `destroy` не дождался его закрытия), остановка базы шлёт ему `57P01`. Без обработчика `'error'` ошибка становится необработанной ошибкой процесса. Почему соединение ещё живо, по коду не видно — проверить при исправлении.

Исправить: обработчик ошибок у пула и его соединений (как в `createDb`) или создание пула через общую функцию. И то, чтобы соединения были закрыты до `testDb.stop()`. Поискать такие же пулы без обработчика в других тестах с базой (`grep -rn "new pg.Pool" packages apps --include='*.test.ts'`).

### 2. Шум ECONNREFUSED 127.0.0.1:3000 в тестах экранов

Источник. По умолчанию контекст колокольчика уведомлений создаёт настоящий клиент: `createContext<NotificationsApi>(createNotificationsApi())` в `apps/web/src/layout/notifications-bell.tsx:121`. Клиент делает `fetch` по относительному адресу `/api/v1/notifications…` (`notifications-bell.tsx:77`). В happy-dom (окружение `apps/web`) адрес страницы по умолчанию — `http://localhost:3000`, там никто не слушает. Колокольчик есть в шапке, как только есть сессия и проект (`apps/web/src/layout/app-header.tsx:84-89`). Подменный клиент подставляют только `layout/app-layout.test.tsx` и `layout/notifications-bell.test.tsx`. Остальные тесты, которые рендерят `createAppRouter` (24 файла, среди них `routes/settings/roles-page.test.tsx`, `routes/settings/task-types-page.test.tsx` и другие экраны настроек, карточки, канбан, списки), уходят в сеть.

Исправить: подменный клиент уведомлений по умолчанию в тестовой среде через `apps/web/src/test/setup.ts`, или подмена в общей обвязке рендера тестов. Конфиги Vitest не менять.

### 3. Гонка в «догнать» вебхука (catch-up): 500 вместо 202 (47070878387)

Что в логе. В тесте «гонка: рассылка события и «догнать» одновременно, два «догнать» одновременно — одна доставка и одна отправка» (`apps/api/src/webhook-endpoints/catch-up.test.ts:490`) проверка `queued()` на `catch-up.test.ts:205` получила `[500, { code: 'INTERNAL' }]` вместо `[202, null]`. В stderr — `error: deadlock detected` (`40P01`) при вставке в индекс `webhook_delivery`.

Гипотеза: это гонка в коде, а не только в тесте. Взаимная блокировка двух транзакций:

- «Догнать» (`apps/api/src/webhook-endpoints/routes.ts:497`) берёт строку вебхука `FOR NO KEY UPDATE` (`lockEndpoint`, `routes.ts:189`). Затем `routes.ts:523` вставляет доставки с `on conflict do nothing`. Эта вставка ждёт незафиксированную доставку того же события от рассылки.
- Доставщик (`apps/api/src/events/deliver.ts:246-254`) в одной транзакции сначала переводит эту доставку в `succeeded`, потом обновляет `webhook_endpoint.last_success_at` (`deliver.ts:252`). Это обновление ждёт блокировку строки вебхука, которую держит «догнать».

PostgreSQL обрывает «догнать», и API отвечает 500. Исправить: один порядок блокировок в обоих путях (например, доставщик сначала блокирует строку вебхука) или повтор транзакции при `40P01`. Тест должен ловить гонку детерминированно, а не по случаю.

### 4. Третье наблюдённое падение: `seed.test.ts` по таймауту 360 с (47107948521)

Упал тест «--reset и seed дважды подряд — та же серия изменений тестового ключа, с правкой и удалением заметки» (`apps/api/src/cli/seed.test.ts:1776`, таймаут `2 * SLOW` = 360 с, `SLOW` на `seed.test.ts:50`). Обычно тест идёт 6–10 с, весь файл — 51–78 с. Здесь тест шёл 360 с, файл — 422 с. Значит, он завис, а не просто медленно работал. После таймаута в логе «Connection terminated unexpectedly».

Гипотеза, не доказана. Запрос ждёт блокировку без ограничения времени: `lock_timeout` и `statement_timeout` не заданы. Это может быть удаление проектов, `--reset` или выбор задач pg-boss. Другой вариант — бесконечный цикл `for (;;)` в `apps/api/src/seed/drain.ts:66` и `:90`, если проваленная задача сразу выбирается снова.

Минимум в этом тикете: при таймауте тест печатает `pg_stat_activity` (кто кого ждёт), а у циклов `drain.ts` есть предел итераций или времени с понятной ошибкой. Если причина не найдена, то, что видно, записать в «Результат» и вынести в отдельный тикет.

## Where in code

- `packages/db/src/project-isolation.test.ts`; другие тесты с `new pg.Pool` без обработчика ошибок, если найдутся
- `apps/web/src/test/setup.ts` (подменный клиент уведомлений для тестов) и/или `apps/web/src/layout/notifications-bell.tsx` (контекст по умолчанию)
- `apps/api/src/webhook-endpoints/routes.ts`, `apps/api/src/events/deliver.ts`, `apps/api/src/webhook-endpoints/catch-up.test.ts`, `apps/api/src/events/delivery.test.ts`
- `apps/api/src/seed/drain.ts`, `apps/api/src/cli/seed.test.ts`
- `.scratch/crm-filters/issues/26-flaky-tests.md`, `.scratch/crm-filters/stories/26-flaky-tests.md`

Путей проверки (`verification.paths` профиля) в списке нет: `apps/web/src/test/setup.ts` — подготовка тестов `apps/web`, но не конфиг Vitest. Конфиги `vitest.config.ts` этот тикет не правит. С тикетом 25 общих файлов нет, поэтому оба в одной волне.

## Done when

- [ ] Необработанной ошибки `57P01` нет: у пула в `project-isolation.test.ts` есть обработчик ошибок, а соединения закрыты до остановки базы. `pnpm vitest run packages/db/src/project-isolation.test.ts` локально 3 раза — все с кодом 0 и без «unhandled error» в выводе; повторные прогоны (20 раз) — циклом в CI, ссылка на запуск (правило «Локальные прогоны — лёгкие»: машина владельца не тянет долгие локальные прогоны).
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 три раза, «unhandled» в выводе 0 · mac - · a89b4ec04c341ec2ac872cbd34d9b5052c0db328
  - evidence: review pass · PR #139 · - - · dfab3e42f010d2c885954b119f09286b26f7ea6e
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47166501671 · ci - · dfab3e42f010d2c885954b119f09286b26f7ea6e
- [ ] Тесты экранов не ходят на `localhost:3000`: `pnpm vitest run apps/web/src/routes/settings/roles-page.test.tsx apps/web/src/routes/settings/task-types-page.test.tsx` — код 0, `ECONNREFUSED` в выводе нет. В логе CI-запуска PR (весь Vitest) строк `ECONNREFUSED` 0.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/roles-page.test.tsx apps/web/src/routes/settings/task-types-page.test.tsx` exit 0, ECONNREFUSED 0 (до исправления 110); `pnpm vitest run --project web` exit 0, ECONNREFUSED 0 (до исправления 615) · mac - · a89b4ec04c341ec2ac872cbd34d9b5052c0db328
  - evidence: review pass · PR #139 · - - · dfab3e42f010d2c885954b119f09286b26f7ea6e
- [ ] Гонка «догнать» и доставщика исправлена в коде (единый порядок блокировок или повтор при `40P01`). Тест воспроизводит встречные транзакции детерминированно и красный на коде до исправления (проверено один раз, результат в «Результат»). `pnpm vitest run apps/api/src/webhook-endpoints/catch-up.test.ts` локально 3 раза — все с кодом 0; повторные прогоны (20 раз) — циклом в CI, ссылка на запуск.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/webhook-endpoints/catch-up.test.ts` exit 0 три раза; на deliver.ts до исправления оба теста встречных транзакций красные с 40P01 · mac - · a89b4ec04c341ec2ac872cbd34d9b5052c0db328
  - evidence: review pass · PR #139 · - - · dfab3e42f010d2c885954b119f09286b26f7ea6e
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47166501671 · ci - · dfab3e42f010d2c885954b119f09286b26f7ea6e
- [ ] `dangerouslyIgnoreUnhandledErrors` и любое другое глушение необработанных ошибок в конфиге Vitest не используется; конфиги Vitest не изменены.
  - evidence: test-run pass · `git diff --name-only origin/main -- vitest.config.ts apps packages` exit 0, ни одного vitest.config.ts; dangerouslyIgnoreUnhandledErrors в репозитории нет · mac - · a89b4ec04c341ec2ac872cbd34d9b5052c0db328
  - evidence: review pass · PR #139 · - - · dfab3e42f010d2c885954b119f09286b26f7ea6e
- [ ] Таймаут `seed.test.ts` на 360 с: причина найдена и исправлена (`pnpm vitest run apps/api/src/cli/seed.test.ts` локально 3 раза с кодом 0; повторные прогоны — циклом в CI, ссылка на запуск), либо в «Результат» записано, что видно (диагностика `pg_stat_activity` или предел циклов в `drain.ts`), и вынесен отдельный тикет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/seed.test.ts` exit 0 три раза (21 тест, около 33 с) · mac - · a89b4ec04c341ec2ac872cbd34d9b5052c0db328
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/seed.test.ts` exit 0 три раза после доработки; в «Результат» записано, что видно, причина вынесена в crm-filters/27 · mac - · f60aded
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/seed.test.ts apps/api/src/seed/drain.test.ts` exit 0 (23 теста) после узкого раунда: повтор не останавливает очередь, свежие 450 задач выполнены, повтор один раз за проход; мутанты красные · mac - · 30e71ed
  - evidence: review pass · PR #139 · - - · dfab3e42f010d2c885954b119f09286b26f7ea6e
- [ ] CI PR зелёный с первой попытки на последнем коммите (ссылка на запуск).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47185079811 · ci - · dfab3e42f010d2c885954b119f09286b26f7ea6e

## Результат

1. **57P01 в `project-isolation.test.ts`.** Почему соединение было ещё живо, видно по коду pg-pool 3.14 (`index.js`, `_remove`): `pool.end()` завершается, как только клиенты убраны из списка, раньше, чем их соединения на деле закрыты. `testDb.stop()` сразу после `app.destroy()` обрывал такое соединение, а у пула роли приложения не было обработчика `'error'`. Исправлено: обработчики у пула и его соединений (как в `createDb`), а `afterAll` ждёт, пока в `pg_stat_activity` не останется соединений `alpi_test_app` (не дольше 10 с, иначе понятная ошибка). Других тестов с `new pg.Pool` или `new pg.Client` нет. Локально 3 прогона из 3 — код 0, «unhandled» в выводе нет. 20 повторов в CI (отдельными процессами Vitest, временная ветка `crm-filters/26-repeats`) — ссылка на запуск будет добавлена.
2. **ECONNREFUSED в тестах `apps/web`.** Источник шире гипотезы: кроме колокольчика уведомлений в сеть шли все клиенты, которые тест не подставил, — по умолчанию настоящие в `createAppRouter` и в шапке (`/api/v1/fields`, `/api/project/access`, `/api/v1/pipelines`, `/api/v1/deals/owners`, `/api/v1/field-groups` и другие). До исправления по всему проекту `web` — 615 строк ECONNREFUSED, в двух файлах из пункта — 110. Исправлено в `apps/web/src/test/setup.ts`: запросы к `/api/v1/notifications` адреса страницы получают «тихие» ответы по форме `NotificationsApi`; остальные запросы к адресу страницы не уходят в сеть и не завершаются (отмена запроса их отклоняет). Сразу отклонять их нельзя: ошибка экрана давала своё `role="alert"` раньше проверяемого, и `webhook-alert-banner.test.tsx` падал. После исправления: проект `web` — 53 файла, 605 тестов, код 0, ECONNREFUSED 0.
3. **Гонка «догнать» и доставщика.** Причина подтверждена тестом: два случая встречных транзакций (успех и ответ приёмника 500), порядок задан замком тестовой транзакции и ожиданием по `pg_stat_activity`. На `deliver.ts` до исправления оба красные с `deadlock detected` (40P01); случай успеха — 3 прогона из 3. Исправлено единым порядком замков: итог попытки (`recordAttempt`) первым запросом блокирует строку вебхука (`FOR NO KEY UPDATE`), потом трогает доставку — как маршруты вебхука. ADR 0004 не затронут: доставка «хотя бы один раз», порядок не обещан. Локально `catch-up.test.ts` 3 из 3 — код 0. 20 повторов в CI (отдельными процессами Vitest, временная ветка `crm-filters/26-repeats`) — ссылка на запуск будет добавлена.
4. **Конфиги Vitest** не изменены; `dangerouslyIgnoreUnhandledErrors` и другого глушения нет.
5. **Таймаут `seed.test.ts` (360 с, CI-запуск 47107948521).** Причина не найдена.
   - Что видно. В логе — только сам таймаут и «Connection terminated unexpectedly» после него. Гипотеза о бесконечном цикле `drain.ts` не подтверждена: при настройках очередей (рассылка — 5 повторов, `apps/api/src/events/queue.ts`; поиск дублей — 3, `apps/api/src/duplicates/queue.ts`) старый цикл конечен: задача выполняется не больше 6 и 4 раз и уходит в failed. Гипотеза об ожидании замка без `lock_timeout` не подтверждена и не опровергнута.
   - Диагностика для следующего раза: при падении или таймауте любого теста `seed.test.ts` печатает `pg_stat_activity` — кто кого ждёт (`blocked_by`, `wait_event`, возраст транзакции, запрос). Проверено на временно сломанной проверке и на таймауте 20 мс.
   - Предохранитель, не исправление: в `drain.ts` повтор задачи, подошедший во время прохода, seed выполняет как обычный повтор (выборка pg-boss уже засчитала попытку) и очередь не останавливает — свежие задачи за ним seed выполняет дальше (контракт crm-intake/10: API стартует с пустыми очередями). Повтор возвращается не больше одного раза за проход: если упал и он, задача остаётся в состоянии active до конца прохода (выборка её не возвращает), а после прохода, и упавшего тоже, seed отдаёт её pg-boss проваленной — следующие повторы за API. Проход ограничен 30 минутами с понятной ошибкой. Тест: упавшая задача с нулевой паузой при настоящем пределе попыток рассылки и 450 свежих задач за ней (больше двух выборок по 200) — все 450 выполнены, у упавшей два запуска обработчика на две выборки, она в `retry` с `retry_count` 1 из 5. Мутанты красные: остановка очереди при повторе (как во втором раунде) — 52 свежие задачи остаются API; отдача повтора сразу — 6 запусков до failed; повторы не отдаются после прохода — задача остаётся active.
   - Причина вынесена в отдельный тикет `crm-filters/27`.
   - Локально `seed.test.ts` 3 из 3 — код 0 (около 33 с).
6. **CI PR** — ждёт оркестратор.
