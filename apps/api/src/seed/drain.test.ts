import { randomUUID } from 'node:crypto'
import { EVENT_ID_PREFIX } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DUPLICATE_SCAN_QUEUE, enqueueDuplicateScan } from '../duplicates/queue.ts'
import {
  enqueueFanouts,
  type FanoutMessage,
  WEBHOOK_DELIVER_QUEUE,
  WEBHOOK_FANOUT_QUEUE,
} from '../events/queue.ts'
import { type ApiHarness, startApiHarness } from '../testing/api-harness.ts'
import { drainSeedJobs } from './drain.ts'

// Задачи, которые поставил pnpm seed, seed выполняет сам (seed/drain.ts, тикет crm-intake/10,
// доработка после красного e2e): рассылка события создаёт доставку адресу проекта, поиск дублей
// выполняется, упавшая задача уходит в повтор API, а проход заканчивается, когда брать нечего.
// Данные выдуманные.

describe('pnpm seed: свои фоновые задачи', () => {
  let h: ApiHarness
  let projectId: string
  let adminId: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_seed_drain_test')
    const admin = await h.signIn('owner')
    adminId = admin.id
    projectId = (await h.createProject(admin, 'Seed задачи')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function jobStates(name: string) {
    const { rows } = await sql<{ state: string; n: number }>`
      select state::text as state, count(*)::int as n from pgboss.job
      where name = ${name} group by state order by state
    `.execute(h.owner)
    return Object.fromEntries(rows.map((r) => [r.state, r.n]))
  }

  it('рассылка создаёт доставку адресу проекта, поиск дублей выполнен, упавшая задача — в повтор API', async () => {
    const endpoint = await h.owner
      .insertInto('webhook_endpoint')
      .values({
        project_id: projectId,
        url: 'https://hooks.example.com/seed',
        description: null,
        event_types: ['deal.created'],
        secret_encrypted: 'v1.test',
        previous_secret_encrypted: null,
        previous_secret_expires_at: null,
        disabled_reason: null,
        disabled_at: null,
        failing_since: null,
        last_failure_at: null,
        last_success_at: null,
        created_by: adminId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const eventId = `${EVENT_ID_PREFIX}${randomUUID()}`
    await h.owner
      .insertInto('webhook_event')
      .values({
        id: eventId,
        project_id: projectId,
        type: 'deal.created',
        occurred_at: new Date(),
        entity_type: 'deal',
        entity_id: randomUUID(),
        body: JSON.stringify({ type: 'deal.created' }),
        actor_type: 'user',
        actor_id: adminId,
      })
      .execute()
    await enqueueFanouts(h.owner, [{ projectId, eventId }])
    // Задача без eventId: обработчик рассылки падает на ней.
    await enqueueFanouts(h.owner, [{ projectId } as FanoutMessage])
    await enqueueDuplicateScan(h.owner, projectId, [{ entity: 'contact', id: randomUUID() }])

    const result = await drainSeedJobs(h.appUrl, h.appDb)

    expect(result).toEqual({
      done: { [WEBHOOK_FANOUT_QUEUE]: 1, [DUPLICATE_SCAN_QUEUE]: 1 },
      failed: 1,
    })
    const deliveries = await h.owner
      .selectFrom('webhook_delivery')
      .select(['event_id', 'endpoint_id'])
      .execute()
    expect(deliveries).toEqual([{ event_id: eventId, endpoint_id: endpoint.id }])
    // Доставку — запрос наружу с повторами — выполняет API.
    expect(await jobStates(WEBHOOK_DELIVER_QUEUE)).toEqual({ created: 1 })
    expect(await jobStates(WEBHOOK_FANOUT_QUEUE)).toEqual({ completed: 1, retry: 1 })
    expect(await jobStates(DUPLICATE_SCAN_QUEUE)).toEqual({ completed: 1 })
  })

  it('задачу в повторе (пауза pg-boss) seed не берёт: проход заканчивается', async () => {
    expect(await drainSeedJobs(h.appUrl, h.appDb)).toEqual({
      done: { [WEBHOOK_FANOUT_QUEUE]: 0, [DUPLICATE_SCAN_QUEUE]: 0 },
      failed: 0,
    })
    expect(await jobStates(WEBHOOK_FANOUT_QUEUE)).toEqual({ completed: 1, retry: 1 })
  })
})
