import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { HISTORY_STATE_ENTITY } from './history-state.ts'
import { PENDING_LINK } from './issues.ts'
import { raiseIssue } from './links.ts'
import { runReconcile } from './reconcile.ts'
import { type Base, load, loadBench, openBase, syncOptions } from './testing/load-bench.ts'

// Какую версию записи пишет ночная сверка, когда список Pipedrive и чтение по id расходятся (тикет
// crm-pipedrive-sync/40). Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные. Сделки 1001–1005 —
// с одной строкой товара 7001–7005.

const PD = 1003
/** Время новее загруженного, в прошлом. */
const LATER = '2026-01-11T10:00:00Z'
const LATEST = '2026-01-12T10:00:00Z'

loadBench()

const reconcile = (base: Base) => runReconcile(syncOptions(base))

/** Копии сделки в CRM: название, время, в корзине ли, в архиве ли, строк товаров и участников. */
async function copies(base: Base, pd: number) {
  const { rows } = await sql<{ at: Date }>`
    select d.title, d.updated_at as at, d.deleted_at is not null as trashed,
      d.archived_at is not null as archived,
      (select count(*)::int from deal_product p where p.deal_id = d.id) as lines,
      (select count(*)::int from deal_participant p where p.deal_id = d.id) as people
    from external_link l join deal d on d.id::text = l.entity_id
    where l.entity_type = 'deal' and l.external_id = ${String(pd)}
  `.execute(base.owner)
  return rows.map((row) => ({ ...row, at: new Date(row.at).toISOString() }))
}

/** Очередь сделок, чью историю перечитать; `clear` — опустошить её. */
async function historyQueue(base: Base, clear = false): Promise<unknown> {
  const { rows } = await sql<{ retry: unknown }>`
    select backfill_state->'retry' as retry from pipedrive_cursor where entity = ${HISTORY_STATE_ENTITY}
  `.execute(base.owner)
  if (clear) {
    const state = JSON.stringify({ complete: true, retry: [] })
    await sql`
      insert into pipedrive_cursor (entity, backfill_state) values (${HISTORY_STATE_ENTITY}, ${state}::jsonb)
      on conflict (entity) do update set backfill_state = excluded.backfill_state
    `.execute(base.owner)
  }
  return rows[0]?.retry
}

describe('какую версию записи пишет ночная сверка', () => {
  it('сделку восстановили, список отстал: возвращается такой, как её отдал ответ по id', async () => {
    const base = await openBase('lists_answer', () => {})
    await load(base)
    const { deals, byId } = base.fake.state
    const record = { ...deals.get(PD) }
    deals.set(PD, { ...record, is_deleted: true, status: 'deleted', update_time: LATER })
    await reconcile(base)
    expect(await copies(base, PD)).toMatchObject([{ trashed: true }])

    deals.set(PD, record)
    byId.set(`deals/${PD}`, { ...record, title: 'Відновлена', update_time: LATEST })
    await reconcile(base)
    expect(await copies(base, PD)).toMatchObject([
      { title: 'Відновлена', at: new Date(LATEST).toISOString(), trashed: false, lines: 1 },
    ])
  })

  it.each([
    ['её убрали в корзину', 'lists_whole', 1005],
    ['в CRM её не было, но была проблема', 'lists_whole_issue', 1999],
  ])('сделку перечитали по id (%s): остальные — по полным спискам', async (_, name, pd) => {
    const base = await openBase(name, (state) => {
      state.participants.set(PD, [903, 901, 904])
    })
    await load(base)
    const { deals, byId, dealProducts, participants } = base.fake.state
    const record = { ...deals.get(1005), id: pd }
    if (deals.has(pd)) base.fake.remove('deals', pd)
    else {
      const projectId = base.projects.find((p) => p.code === 'alpi')?.id ?? ''
      const issue = { entity: 'deal', pipedriveId: pd, projectId, code: PENDING_LINK }
      await raiseIssue(base.app, { ...issue, blocking: true })
    }
    byId.set(`deals/${pd}`, {
      ...record,
      is_deleted: true,
      status: 'deleted',
      update_time: LATER,
    })
    // Версии этих сделок прежние.
    dealProducts.delete(7001)
    participants.set(PD, [903, 901, 904, 905])

    const night = await reconcile(base)
    expect(await copies(base, pd)).toMatchObject(pd === 1005 ? [{ trashed: true }] : [])
    expect(await copies(base, 1001)).toMatchObject([{ trashed: false, lines: 0 }])
    expect(await copies(base, 1002)).toMatchObject([{ trashed: false, lines: 1 }])
    expect(await copies(base, PD)).toMatchObject([{ trashed: false, lines: 1, people: 3 }])
    expect(night.pipelines).toEqual((await reconcile(base)).pipelines)
  })

  it('сделка и среди открытых, и в архиве: пишется последняя версия, и второй раз её не трогают', async () => {
    const base = await openBase('lists_twice', () => {})
    await load(base)
    await historyQueue(base, true)
    const { deals } = base.fake.state
    // Второй записью того же id: поддельный Pipedrive отдаёт значения, ключ — только место в списке.
    deals.set(9003, {
      ...deals.get(PD),
      title: 'В архіві',
      is_archived: true,
      archive_time: LATER,
      update_time: LATER,
    })
    const written = [
      { title: 'В архіві', at: new Date(LATER).toISOString(), trashed: false, archived: true },
    ]
    await reconcile(base)
    expect(await copies(base, PD)).toMatchObject(written)
    expect(await historyQueue(base, true)).toEqual([PD])

    await reconcile(base)
    expect(await copies(base, PD)).toMatchObject(written)
    // Прежняя версия из списка открытых не повод заново читать историю сделки.
    expect(await historyQueue(base)).toEqual([])
  })
})
