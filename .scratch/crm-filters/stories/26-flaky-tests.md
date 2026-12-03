# Code story — crm-filters 26: Нестабильные тесты: гонка в catch-up вебхуков и необработанный ECONNREFUSED 127.0.0.1:3000

Kind: pr · Epic: crm-filters · Ticket: 26 · PR: - · Language: ru

## 1. Что было не так

В CI три случайных падения, все проходят при перезапуске. Vitest выходил с кодом 1 при зелёных тестах из-за необработанной `57P01` из `project-isolation.test.ts`. «Догнать» вебхука изредка отвечал 500: PostgreSQL обрывал его по взаимоблокировке (40P01) с доставщиком. `seed.test.ts` один раз завис на 360 с. Вдобавок сотни строк ECONNREFUSED в выводе тестов `apps/web`.
- Требование: [Что сделать](../issues/26-flaky-tests.md#что-сделать)

## 2. Доставщик берёт строку вебхука раньше доставки

Code: `apps/api/src/events/deliver.ts:229-242` · key lines: 235, 239, 242
```ts
  const { projectId, deliveryId } = job.data
  // Строка адреса — первой, до доставки: тот же порядок замков, что у маршрутов адреса
  // (lockEndpoint в webhook-endpoints/routes.ts — сначала адрес, потом его доставки). Иначе
  // «догнать», держа адрес, ждал бы на вставке пары «событие × адрес» эту доставку, а доставщик —
  // адрес: взаимоблокировка (40P01), «догнать» отвечал 500 (тикет crm-filters/26). Так же —
  // отключение и повторы, которые меняют доставки адреса.
  const endpointLocked = await trx
    .selectFrom('webhook_endpoint')
    .select('id')
    .where('id', '=', row.endpoint_id)
    .forNoKeyUpdate()
    .executeTakeFirst()
  // Адрес удалили, пока шёл запрос: его доставки и попытки удалены вместе с ним.
  if (!endpointLocked) return 'done'
```
- Что делает: итог попытки (`recordAttempt`) первым запросом блокирует строку вебхука `FOR NO KEY UPDATE`, и только потом пишет попытку и меняет доставку. Если вебхук удалён, пока шёл запрос, записывать нечего.
- Почему здесь: тикет называет `deliver.ts` и предлагает единый порядок замков. «Догнать», повторы и отключение (`routes.ts`, `lockEndpoint`) берут сначала вебхук, потом его доставки; доставщик брал наоборот — сначала доставку, потом вебхук (`last_success_at` при успехе, `failing_since` при неудаче).
- Без него: «догнать» держит вебхук и на вставке пары «событие × вебхук» ждёт незафиксированную доставку, а доставщик держит доставку и ждёт вебхук — 40P01, один из двух обрывается.
- Требование: [Что сделать](../issues/26-flaky-tests.md#что-сделать), пункт 3; [Done when](../issues/26-flaky-tests.md#done-when), пункт 3
- Риски и пробелы test-ов: доставки одного вебхука и раньше шли друг за другом (все меняют его строку), теперь замок держится чуть дольше — на вставку попытки и изменение доставки, без запросов наружу. Удалённый вебхук теперь даёт итог 'done' без ошибки; раньше вставка попытки падала на внешнем ключе, и pg-boss повторял задачу. Отдельного теста на удаление во время запроса нет.

## 3. Тест: встречные транзакции в заданном порядке

Code: `apps/api/src/webhook-endpoints/catch-up.test.ts:605-630` · key lines: 606, 613, 615, 627
```ts
    const run = await h.owner.transaction().execute(async (trx) => {
      await trx
        .selectFrom('webhook_delivery')
        .select('id')
        .where('event_id', '=', failed)
        .forUpdate()
        .execute()
      const caughtUp = catchUp(target.endpoint.id, since)
      await waitsForLock('update "webhook_delivery"')
      let deliverDone = false
      const delivered = deliverWebhook(h.appDb, webhooks, {
        data: { projectId: projectA, deliveryId },
        retryCount: 0,
        retryLimit: 2,
        retryDelay: 1,
        retryBackoff: false,
      })
      delivered.then(
        () => (deliverDone = true),
        () => (deliverDone = true),
      )
      // Доставщик дошёл до строки вебхука (любым запросом к ней) и ждёт «догнать».
      const deliverWaited = await waitsForLock('%"webhook_endpoint"', () => deliverDone)
      return { caughtUp, delivered, deliverWaited }
    })
    const [delivered, response] = await Promise.allSettled([run.delivered, run.caughtUp])
```
- Что делает: отдельная транзакция держит неудачную доставку, и «догнать», уже взявший вебхук, встаёт на ней. Тест ждёт по `pg_stat_activity`, пока доставщик дойдёт до строки вебхука, и только потом отпускает замок. Случаев два — успех и ответ приёмника 500, обе ветки `recordAttempt`.
- Почему здесь: Done when требует детерминированного воспроизведения. Приём ожидания по `pg_stat_activity` (`waitsForLock`) уже был в этом файле для рассылки.
- Без него: гонка ловилась только случайно, примерно раз на несколько десятков запусков CI.
- Требование: [Done when](../issues/26-flaky-tests.md#done-when), пункт 3
- Риски и пробелы test-ов: на коде до исправления оба случая красные с 40P01 (успех — 3 прогона из 3); жертвой взаимоблокировки PostgreSQL выбирает доставщика, тест красный при любой жертве, потому что ждёт, что оба дойдут до конца.

## 4. drain.ts: предохранитель — повтор во время прохода выполняется один раз, очередь не останавливается

Code: `apps/api/src/seed/drain.ts:144-165` · key lines: 150, 160, 161, 163
```ts
    const jobs = await boss.fetch<T>(name, { batchSize: BATCH })
    if (jobs.length === 0) break
    const completed: string[] = []
    for (const job of jobs) {
      // Повтор задачи, уже выбранной в этом проходе: выборка засчитала попытку, seed её выполняет,
      // а свежие задачи за ним — дальше, очередь не останавливается.
      const repeat = pass.seen.has(job.id)
      pass.seen.add(job.id)
      try {
        await handle(job)
        completed.push(job.id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failed++
        // Упал и повтор — задача остаётся active до конца прохода, чтобы выборка не вернула её
        // в третий раз; первый провал отдаётся сразу, и API повторит задачу по паузе очереди.
        if (repeat) {
          pass.held.push({ name, attempt: { id: job.id, retryCount: job.retryCount }, message })
        } else {
          await boss.fail(name, job.id, { message })
        }
      }
```
- Что делает: проход помнит задачи, которые уже выбирал. Если pg-boss отдаёт такую задачу снова (подошёл её повтор), seed выполняет её как обычный повтор, а свежие задачи той же и следующих выборок — дальше: очередь не останавливается. Если упал и повтор, задача остаётся в состоянии active до конца прохода — выборка её больше не вернёт; после прохода, и упавшего тоже, `releaseHeld` отдаёт её pg-boss проваленной (`drain.ts:96-102`, `:121-126`), привязав отдачу к попытке выборки (id и `retryCount`). Через 30 минут прохода — ошибка с очередью и числом задач.
- Почему здесь: тикет требует у циклов `drain.ts` предел итераций или времени с понятной ошибкой. Выполнять, а не возвращать задачу: выборка pg-boss уже засчитывает попытку (`retry_count` растёт при выборке, комментарий к `fetchNextJob` в `plans.js` pg-boss); возврат fail-ом без запуска тратил бы попытки (замечание ревью PR). Не останавливать очередь: повтор старше свежих задач (pg-boss выбирает по `priority desc, created_on`), поэтому приходит первым в выборке после паузы, и остановка оставляла бы API тысячи задач seed — против контракта crm-intake/10 «API стартует с пустыми очередями» (решение владельца 2026-12-03, узкий раунд).
- Без него: во втором раунде повтор останавливал свою очередь, и свежие задачи за ним уходили фоновому процессу API (в тесте — 52 из 450). Без удержания упавшего повтора задача с нулевой паузой выполнялась до конца попыток (6 раз) и уходила в failed — API её уже не повторял.
- Требование: [Что сделать](../issues/26-flaky-tests.md#что-сделать), пункт 4; [Done when](../issues/26-flaky-tests.md#done-when), пункт 5
- Риски и пробелы test-ов: предел 30 минут тестом не проверен — его не подменить без нового параметра. Удержанный повтор держится в active не дольше срока задачи (`expireInSeconds` очереди, 5 мин): если проход дольше и обслуживание pg-boss API на той же базе вернёт задачу в повтор, seed может выбрать её ещё раз — тестом не проверено. Привязка отдачи к попытке тестом не проверена: для этого нужен второй исполнитель, взявший задачу во время прохода. Причина зависания `seed.test.ts` не найдена — тикет `crm-filters/27`.

## 5. project-isolation.test.ts: база останавливается после закрытия соединений

Code: `packages/db/src/project-isolation.test.ts:286-312` · key lines: 287, 292, 294, 300
```ts
  afterAll(async () => {
    await app?.destroy()
    // pg-pool завершает end() раньше, чем соединения на деле закрыты (index.js, _remove): база,
    // остановленная сразу, оборвала бы живое соединение с 57P01. Ждём, пока соединения роли
    // приложения не уйдут с сервера.
    try {
      if (owner) await appConnectionsClosed(owner)
    } finally {
      await owner?.destroy()
      await testDb?.stop()
    }
  })

  /** Ждёт, пока на сервере не останется соединений роли приложения; не дольше 10 с. */
  async function appConnectionsClosed(db: Kysely<Database>) {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await sql<{ open: number }>`
        select count(*)::int as open from pg_stat_activity where usename = ${APP_USER}
      `.execute(db)
      const open = rows[0]?.open ?? 0
      if (open === 0) return
      if (Date.now() > deadline) {
        throw new Error(`соединения роли ${APP_USER} не закрылись за 10 с (открыто: ${open})`)
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
```
- Что делает: после `app.destroy()` ждёт, пока на сервере не останется соединений роли приложения, и только потом останавливает базу; ждёт не дольше 10 с. Кроме этого, у пула роли приложения теперь есть обработчики `'error'`, как в `createDb`.
- Почему здесь: тикет называет этот файл. `pool.end()` в pg-pool 3.14 завершается раньше, чем соединения закрыты (`_remove` убирает клиента из списка сразу, `client.end()` идёт асинхронно).
- Без него: остановка базы рвала ещё живое соединение с 57P01, ошибка без обработчика становилась необработанной, и Vitest выходил с кодом 1.
- Требование: [Done when](../issues/26-flaky-tests.md#done-when), пункт 1
- Риски и пробелы test-ов: сама гонка с остановкой локально не воспроизводится; проверка — 3 локальных прогона и 20 повторов в CI отдельными процессами Vitest (их запускает оркестратор).

## 6. Тесты apps/web не ходят в сеть

Code: `apps/web/src/test/setup.ts:47-59` · key lines: 49, 50, 58
```ts
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
  if (url.origin !== window.location.origin) return pageFetch(input, init)
  if (!url.pathname.startsWith(NOTIFICATIONS_PATH)) return unanswered(init?.signal)
  // Клиент уведомлений шлёт адрес строкой, тело — строкой JSON.
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null
  const payload = quietNotifications(
    init?.method ?? 'GET',
    url.pathname.slice(NOTIFICATIONS_PATH.length),
    body,
  )
  return Response.json(payload)
}
```
- Что делает: запросы к адресу страницы happy-dom (`http://localhost:3000`) не уходят в сеть. Колокольчик уведомлений получает «тихие» ответы по форме `NotificationsApi`; остальные запросы не завершаются, отмена их отклоняет. Запросы на другие адреса идут как были.
- Почему здесь: тикет предлагает `setup.ts`. Источник шире гипотезы тикета: кроме колокольчика в сеть шли все клиенты, которые тест не подставил (`/api/v1/fields`, `/api/project/access`, `/api/v1/pipelines` и другие) — 615 строк ECONNREFUSED по проекту `web`.
- Без него: сотни строк ECONNREFUSED в каждом запуске; код выхода от них не менялся.
- Требование: [Что сделать](../issues/26-flaky-tests.md#что-сделать), пункт 2; [Done when](../issues/26-flaky-tests.md#done-when), пункт 2
- Риски и пробелы test-ов: сразу отклонять запросы нельзя — ошибка экрана давала своё `role="alert"` раньше проверяемого, и `webhook-alert-banner.test.tsx` падал; раньше этот порядок держала задержка сети. Тест, который забыл подставить клиент, теперь видит вечную загрузку, а не ошибку сети.

## 7. Что сознательно не меняли

- Конфиги Vitest и `ci.yml` — пути проверки и файлы тикета 25; 20 повторов в CI запускает оркестратор отдельными процессами Vitest на временной ветке `crm-filters/26-repeats`, в ветку тикета она не входит.
- `notifications-bell.tsx` — контекст по умолчанию остался настоящим клиентом: подмена нужна только тестам.
- Причина зависания `seed.test.ts` не найдена: при следующем падении или таймауте тест печатает `pg_stat_activity` (`seed.test.ts`, `onTestFailed`). Причина вынесена в тикет `crm-filters/27`.

## 8. Как проверено

- `pnpm vitest run packages/db/src/project-isolation.test.ts` — 3 раза, exit 0, «unhandled» в выводе нет.
- `pnpm vitest run apps/api/src/webhook-endpoints/catch-up.test.ts` — 3 раза, exit 0; на `deliver.ts` до исправления оба теста встречных транзакций красные с 40P01.
- `pnpm vitest run apps/api/src/cli/seed.test.ts` — 3 раза, exit 0; `delivery.test.ts`, `drain.test.ts`, `webhook-endpoints.test.ts`, `tasks/events.test.ts`, `crm-api.acceptance.test.ts` — exit 0.
- `pnpm vitest run --project web` — exit 0, 605 тестов, ECONNREFUSED 0 (до исправления 615).
- `gate fast` — exit 0, `[gate] green`. Мутанты: проверка строки вебхука в `deliver.ts` — красный; возврат задачи fail-ом без запуска (первый раунд) — красный (1 запуск вместо 2), исходный `drain.ts` — красный.
- Узкий раунд (`drain.ts`): `pnpm vitest run apps/api/src/cli/seed.test.ts apps/api/src/seed/drain.test.ts` — exit 0, 23 теста. Новый тест на коде второго раунда красный: 52 свежие задачи из 450 остались API. Мутанты красные: остановка очереди при повторе — 52 задачи остались; упавший повтор отдаётся сразу — 6 запусков вместо 2; удержанные повторы не отдаются после прохода — задача осталась active.

## Проверить себя

1. Почему исправлен доставщик, а не «догнать», хотя 500 отвечал «догнать»?
   - Ответ: «догнать», повторы и отключение уже берут сначала вебхук, потом доставки; порядок нарушал только доставщик — он менял доставку раньше, чем брал строку вебхука.
   - Строки: `apps/api/src/events/deliver.ts:235-240`
2. Почему seed выполняет повторно выбранную задачу, а не возвращает её pg-boss сразу?
   - Ответ: pg-boss засчитывает попытку при выборке; возврат без запуска тратил бы попытки впустую, и задача могла уйти в failed, так и не повторённая. Очередь seed не останавливает — повтор приходит первым в выборке, и остановка оставила бы свежие задачи API; если упал и повтор, задача остаётся active до конца прохода и в третий раз не выбирается.
   - Строки: `apps/api/src/seed/drain.ts:150-163`
3. Почему остальные запросы к адресу страницы в тестах web не отклоняются сразу?
   - Ответ: отказ даёт ошибку экрана со своим `role="alert"`, и она появлялась бы раньше предупреждения о вебхуке, которое ищет тест; запрос, который не завершается, оставляет экран в загрузке.
   - Строки: `apps/web/src/test/setup.ts:50`

## 9. Что нашёл review и что осталось

> VERIFIED (NARROW)
> Noted: [low] debt: apps/api/src/seed/drain.ts:96-102 — если releaseHeld упадёт (обрыв связи с базой), его ошибка заменит исходную ошибку прохода, а удержанные повторы останутся active до истечения срока задачи (5 мин).
> Пункты узкого раунда: 1) drain.ts — повтор не останавливает очередь и возвращается не больше одного раза за проход; тест seed.test.ts:1853 (450 свежих задач выполнены); 2) «Результат» п. 5 — причина зависания seed не найдена, тикет crm-filters/27; 3) 20 отдельных процессов Vitest на файл на d26a6eb: https://github.com/ripandtear21/alpi-crm/actions/runs/47166501671 — 8 заданий repeats зелёные.
> Consider: нет
> Dismissed: нет
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 53837
> could not verify: гонка с обслуживанием pg-boss при удержании повтора дольше срока задачи (5 мин); привязка fail к попытке при чужом исполнителе; отдача удержанных после упавшего прохода — тестов нет, не воспроизводились.

Code: `apps/api/src/seed/drain.ts:96-102` · key lines: 96

```ts
  } finally {
    // И после упавшего прохода (срок, база): удержанные повторы — фоновому процессу API.
    try {
      await releaseHeld(boss, pass)
    } finally {
      await boss.stop({ graceful: false, timeout: 5_000 })
    }
```
