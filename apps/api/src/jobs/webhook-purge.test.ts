import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { WebhookEndpointWithSecret } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { deliverWebhook, type WebhookDeliveryOptions } from '../events/deliver.ts'
import { fanoutEvent } from '../events/fanout.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { purgeWebhookLog } from './webhook-purge.ts'

// Ночная очистка событий одновременно с доставкой (тикет crm-build/43) на настоящем PostgreSQL
// ролью приложения. Фоновых задач нет: доставку и очистку зовёт сам тест, поэтому порядок двух
// транзакций задан, а не случаен. Ждёт тест только одного: «запрос встал на блокировку». Данные
// выдуманные.

const DAY_MS = 24 * 60 * 60 * 1000
const OLD = 31 * DAY_MS
const NEW = 29 * DAY_MS
/** Блокировка, на которой тест останавливает доставщика. */
const HOLD = 4343
/** Ответы приёмника по пути; прочие — 500. */
const ANSWERS: Record<string, number> = { '/ok': 200, '/gone': 410 }

describe('очистка событий одновременно с доставкой', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let admin: SignedInUser
  let project: string
  let server: Server
  let base: string
  let webhooks: WebhookDeliveryOptions
  /** `webhook-id` каждого запроса приёмнику. */
  const received: string[] = []

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        received.push(String(req.headers['webhook-id']))
        res.writeHead(ANSWERS[req.url ?? ''] ?? 500)
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    h = await startApiHarness('alpi_test_webhook_purge')
    webhooks = { secretKey: randomBytes(32), allowInsecureUrls: true }
    app = createApp({ auth: h.auth, db: h.appDb, webhooks })
    admin = await h.signIn('owner')
  })

  beforeEach(async () => {
    project = (await h.createProject(admin, 'Очищення')).id
  })

  afterAll(async () => {
    await h?.stop()
    server?.closeAllConnections()
    await new Promise((resolve) => server?.close(resolve))
  })

  /** Адрес, который был раньше всех событий теста. */
  async function endpoint(path: string): Promise<string> {
    const res = await admin.call(app, 'POST', '/v1/webhook-endpoints', {
      project,
      body: { url: `${base}${path}`, eventTypes: ['contact.created'] },
    })
    expect(res.status).toBe(201)
    const { id } = ((await res.json()) as WebhookEndpointWithSecret).endpoint
    await sql`
      update webhook_endpoint set created_at = now() - interval '60 days' where id = ${id}
    `.execute(h.owner)
    return id
  }

  /** Событие `ago` мс назад, рассылки по нему не было. */
  async function event(ago: number): Promise<string> {
    const id = `evt_${randomUUID()}`
    const at = new Date(Date.now() - ago)
    await h.owner
      .insertInto('webhook_event')
      .values({
        id,
        project_id: project,
        type: 'contact.created',
        occurred_at: at,
        entity_type: 'contact',
        entity_id: randomUUID(),
        body: JSON.stringify({ type: 'contact.created', timestamp: at.toISOString(), data: {} }),
        actor_type: 'user',
        actor_id: admin.id,
        created_at: at,
      })
      .execute()
    return id
  }

  /** Доставка события на адрес, ещё не отправленная. */
  async function delivery(endpointId: string, eventId: string): Promise<string> {
    const { id } = await h.owner
      .insertInto('webhook_delivery')
      .values({ project_id: project, event_id: eventId, endpoint_id: endpointId })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const deliver = (deliveryId: string, retryCount = 0) =>
    deliverWebhook(h.appDb, webhooks, {
      data: { projectId: project, deliveryId },
      retryCount,
      retryLimit: 2,
      retryDelay: 1,
      retryBackoff: false,
    })

  async function events(): Promise<string[]> {
    const rows = await h.owner
      .selectFrom('webhook_event')
      .select('id')
      .where('project_id', '=', project)
      .execute()
    return rows.map((row) => row.id)
  }

  const deliveries = () =>
    h.owner
      .selectFrom('webhook_delivery')
      .select(['event_id', 'state', 'attempts'])
      .where('project_id', '=', project)
      .execute()

  /** Ждёт, пока `count` запросов встанут на блокировку: true; раньше `stop()` — false. */
  async function waiting(count: number, stop: () => boolean = () => false): Promise<boolean> {
    const deadline = Date.now() + 10_000
    for (;;) {
      if (stop()) return false
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and datname = current_database()
      `.execute(h.owner)
      if ((rows[0]?.n ?? 0) >= count) return true
      if (Date.now() > deadline) throw new Error(`на блокировку встали не ${count}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  /**
   * Пара из запуска 51818678910:
   * 1. Доставщик записал попытку и первый раз изменил доставку; здесь его останавливает триггер
   *    теста на правке адреса.
   * 2. Очистка удаляет событие этой доставки и ждёт: без адресов впереди — саму доставку, уже держа
   *    событие.
   * 3. Доставщик идёт дальше и меняет доставку второй раз. Её нынешнюю версию записала его же
   *    транзакция, поэтому внешний ключ проверяется снова и берёт событие, а его держит очистка:
   *    40P01.
   */
  async function purgeMeetsDeliverer(deliveryId: string, retryCount: number) {
    await sql`
      create function test_hold() returns trigger language plpgsql as $$
      begin
        perform pg_advisory_xact_lock(${sql.lit(HOLD)});
        return new;
      end $$
    `.execute(h.owner)
    try {
      await sql`
        create trigger test_hold before update on webhook_endpoint
          for each row execute function test_hold()
      `.execute(h.owner)
      const run = await h.owner.transaction().execute(async (trx) => {
        await sql`select pg_advisory_xact_lock(${sql.lit(HOLD)})`.execute(trx)
        const delivered = Promise.allSettled([deliver(deliveryId, retryCount)])
        await waiting(1)
        const purged = Promise.allSettled([purgeWebhookLog(h.appDb)])
        await waiting(2)
        return { delivered, purged }
      })
      const [[delivered], [purged]] = await Promise.all([run.delivered, run.purged])
      return { delivered, purged }
    } finally {
      await sql`drop function test_hold cascade`.execute(h.owner)
    }
  }

  it.each([
    ['неудача, будет повтор', '/fail', 0, 'DeliveryFailedError'],
    ['неудача последняя', '/fail', 2, null],
    ['адрес ответил 410 и отключён', '/gone', 0, null],
  ])('%s во время очистки: оба доходят до конца', async (_name, path, retryCount, failure) => {
    const target = await endpoint(path)
    const oldEvent = await event(OLD)
    const freshEvent = await event(NEW)
    const oldDelivery = await delivery(target, oldEvent)
    await delivery(target, freshEvent)

    const { delivered, purged } = await purgeMeetsDeliverer(oldDelivery, retryCount)

    expect(purged).toEqual({ status: 'fulfilled', value: 1 })
    if (failure === null) expect(delivered).toEqual({ status: 'fulfilled', value: undefined })
    else expect(delivered).toMatchObject({ status: 'rejected', reason: { name: failure } })
    // Старое событие ушло с доставкой, новое и его доставка целы.
    expect(await events()).toEqual([freshEvent])
    expect(await deliveries()).toEqual([
      { event_id: freshEvent, state: path === '/gone' ? 'cancelled' : 'pending', attempts: 0 },
    ])
    // Повтор задачи удалённой доставки ничего не отправляет.
    await deliver(oldDelivery, 1)
    expect(received.filter((id) => id === oldEvent)).toHaveLength(1)
  })

  /** Очистка взяла адреса и ждёт доставку `deliveryId`: её держит тест, пока идёт `act`. */
  function duringPurge<T extends object>(deliveryId: string, act: () => Promise<T>) {
    return h.owner.transaction().execute(async (trx) => {
      await sql`select id from webhook_delivery where id = ${deliveryId} for update`.execute(trx)
      const purged = purgeWebhookLog(h.appDb)
      await waiting(1)
      return { purged, ...(await act()) }
    })
  }

  it.each([
    ['успех', '/ok', { state: 'active', reason: null, failing: false, succeeded: true }],
    ['неудача', '/fail', { state: 'active', reason: null, failing: true, succeeded: false }],
    ['410', '/gone', { state: 'disabled', reason: 'gone_410', failing: false, succeeded: false }],
  ])('%s, а доставку удалила очистка: адрес обновлён, без повтора', async (_, path, expected) => {
    const target = await endpoint(path)
    const oldDelivery = await delivery(target, await event(OLD))

    const run = await duringPurge(oldDelivery, async () => {
      // Запрос ушёл и вернулся; доставщик ждёт адрес, который держит очистка.
      const delivered = Promise.allSettled([deliver(oldDelivery)])
      await waiting(2)
      return { delivered }
    })

    expect(await run.purged).toBe(1)
    expect(await run.delivered).toEqual([{ status: 'fulfilled', value: undefined }])
    expect(await deliveries()).toEqual([])
    const { rows } = await sql`
      select state, disabled_reason as reason, failing_since is not null as failing,
        last_success_at is not null as succeeded
      from webhook_endpoint where id = ${target}
    `.execute(h.owner)
    expect(rows).toEqual([expected])
  })

  it('рассылка нового события не ждёт очистку', async () => {
    const target = await endpoint('/fail')
    const oldEvent = await event(OLD)
    const oldDelivery = await delivery(target, oldEvent)
    const freshEvent = await event(NEW)

    const run = await duringPurge(oldDelivery, async () => {
      let done = false
      const message = { projectId: project, eventId: freshEvent }
      const fanned = fanoutEvent(h.appDb, message).finally(() => {
        done = true
      })
      const waited = await waiting(2, () => done)
      return { fanned, waited }
    })

    expect(run.waited).toBe(false)
    expect(await run.fanned).toBe(1)
    expect(await run.purged).toBe(1)
    expect(await deliveries()).toEqual([{ event_id: freshEvent, state: 'pending', attempts: 0 }])
  })

  it('событий больше одной порции — удаляются все, новые остаются', async () => {
    const target = await endpoint('/fail')
    for (let n = 0; n < 5; n++) await delivery(target, await event(OLD + n))
    const freshEvent = await event(NEW)
    expect(await purgeWebhookLog(h.appDb, new Date(), 2)).toBe(5)
    expect(await events()).toEqual([freshEvent])
    expect(await deliveries()).toEqual([])
  })
})
