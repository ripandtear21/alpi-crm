import { withProject } from '@alpi/db'
import { fullPermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { describe, expect, it, onTestFinished } from 'vitest'
import { trashDeal } from '../deals/deals.ts'
import { DEAL_CONTACT_DEPENDENTS } from '../deals/dependents.ts'
import type { DealContext } from '../deals/store.ts'
import { startEventQueue } from '../jobs/jobs.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { lead } from './sync-fake.ts'
import { type Base, load, loadBench, openBase, stopAt, syncOptions } from './testing/load-bench.ts'
import { openIssueLines } from './testing/record-sets.ts'

// Сделка в корзине CRM, живая в Pipedrive (тикет crm-pipedrive-sync/37): ту, что убрала сама
// синхронизация, возвращает и та же версия; удалённую в CRM и слитую — нет. Настоящий PostgreSQL
// против поддельного Pipedrive, данные выдуманные. Сделка 1003 — ALPI, контакт 903.

const PD = 1003
/** Время новее загруженного, в прошлом. */
const LATER = '2026-01-11T10:00:00Z'

loadBench()

const opened = (name: string) =>
  openBase(name, (state) => {
    state.participants.set(PD, [903, 901, 904])
  })

/** Копия сделки в CRM: в корзине ли, сколько у неё строк товаров и участников. */
async function copy(base: Base, pd = PD) {
  const { rows } = await sql<{ id: string; trashed: boolean; lines: number; people: number }>`
    select d.id, d.deleted_at is not null as trashed,
      (select count(*)::int from deal_product p where p.deal_id = d.id) as lines,
      (select count(*)::int from deal_participant p where p.deal_id = d.id) as people
    from external_link l join deal d on d.id::text = l.entity_id
    where l.entity_type = 'deal' and l.external_id = ${String(pd)}
  `.execute(base.owner)
  if (rows.length !== 1 || !rows[0]) throw new Error(`копий сделки ${pd}: ${rows.length}`)
  return rows[0]
}
const dealIssues = async (base: Base) =>
  (await openIssueLines(base.owner)).filter((line) => line.startsWith('deal'))
const asked = (base: Base) =>
  base.fake.paths().filter((path) => path === `/v1/deals/${PD}/participants`).length

const alive = { trashed: false, lines: 1, people: 2 }
const inTrash = { trashed: true, lines: 1, people: 2 }

describe('сделка в корзине CRM, а в Pipedrive жива', () => {
  it.each([
    ['Pipedrive одну ночь не отдавал её ни списком, ни по id', 'gone', runReconcile],
    ['то же, а возвращает опрос', 'gone_poll', runPoll],
    ['удалена и восстановлена с тем же временем', 'deleted', runReconcile],
  ])(
    'убрала синхронизация, вернулась той же версией — снова с товарами и участниками: %s',
    async (_, name, pass) => {
      const base = await opened(name)
      expect(await load(base)).not.toBeNull()
      const { deals } = base.fake.state
      let record = { ...deals.get(PD) }
      if (name === 'deleted') {
        record = { ...record, update_time: LATER }
        deals.set(PD, { ...record, is_deleted: true, status: 'deleted' })
      } else {
        // Опрос спрашивает изменённые с последней версии: 1003 должна быть среди них.
        if (pass === runPoll) base.fake.change('deals', PD, { update_time: LATER })
        record = { ...deals.get(PD) }
        await runPoll(syncOptions(base))
        base.fake.remove('deals', PD)
      }
      await runReconcile(syncOptions(base))
      expect(await copy(base)).toMatchObject(inTrash)

      deals.set(PD, record)
      await pass(syncOptions(base))
      expect(await copy(base)).toMatchObject(alive)
      expect(await dealIssues(base)).toEqual([])
      base.fake.mark()
      await runReconcile(syncOptions(base))
      expect(await copy(base)).toMatchObject(alive)
      expect(asked(base)).toBe(0)
    },
  )

  it('пока её не было, у неё сменился участник без новой версии — возвращается с новым', async () => {
    const base = await opened('people')
    await load(base)
    const record = { ...base.fake.state.deals.get(PD) }
    base.fake.remove('deals', PD)
    await runReconcile(syncOptions(base))
    base.fake.state.deals.set(PD, record)
    base.fake.state.participants.set(PD, [903, 904, 905])
    await runReconcile(syncOptions(base))
    const { rows } = await sql<{ pd: string }>`
      select l.external_id as pd from external_link l
      where l.entity_type = 'deal_participant' and l.external_id like ${`${PD}:%`} order by pd
    `.execute(base.owner)
    expect(rows.map((row) => row.pd)).toEqual([`${PD}:904`, `${PD}:905`])
  })

  it('перенесённая в другой проект: прежняя копия в корзине, участников каждую ночь не спрашивают', async () => {
    const base = await opened('moved')
    await load(base)
    base.fake.change('deals', PD, { pipeline_id: 2, stage_id: 21, update_time: LATER })
    await runPoll(syncOptions(base))
    const { rows } = await sql`
      select p.code, d.deleted_at is not null as trashed
      from external_link l join deal d on d.id::text = l.entity_id join project p on p.id = d.project_id
      where l.entity_type = 'deal' and l.external_id = ${String(PD)} order by 1
    `.execute(base.owner)
    expect(rows).toEqual([
      { code: 'alpi', trashed: true },
      { code: 'franch', trashed: false },
    ])
    await runReconcile(syncOptions(base))
    base.fake.mark()
    await runReconcile(syncOptions(base))
    expect(asked(base)).toBe(0)
  })

  it('перенесённую удалили в новом проекте: участников каждую ночь не спрашивают', async () => {
    const base = await opened('moved_trashed')
    await load(base)
    base.fake.change('deals', PD, { pipeline_id: 2, stage_id: 21, update_time: LATER })
    await runPoll(syncOptions(base))
    await sql`
      update deal set deleted_at = now(), deleted_by = (select id from "user" limit 1)
      where project_id = (select id from project where code = 'franch') and id::text in
        (select entity_id from external_link where entity_type = 'deal' and external_id = ${String(PD)})
    `.execute(base.owner)
    base.fake.mark()
    await runReconcile(syncOptions(base))
    expect(asked(base)).toBe(0)
  })

  /** Запросы самой сделки по id. */
  const askedDeal = (base: Base) =>
    base.fake.paths().filter((path) => path === `/api/v2/deals/${PD}`).length

  it('восстановили с более старым временем — ночью вернулась с товарами и участниками, спросили один раз', async () => {
    const base = await opened('older')
    await load(base)
    const { deals } = base.fake.state
    const record = { ...deals.get(PD) }
    deals.set(PD, { ...record, is_deleted: true, status: 'deleted', update_time: LATER })
    await runReconcile(syncOptions(base))
    expect(await copy(base)).toMatchObject(inTrash)
    // Список показал её прежней, а по id она удалена: список опоздал.
    deals.set(PD, record)
    base.fake.state.byId.set(`deals/${PD}`, { ...record, is_deleted: true, status: 'deleted' })
    await runReconcile(syncOptions(base))
    expect(await copy(base)).toMatchObject(inTrash)

    base.fake.state.byId.delete(`deals/${PD}`)
    base.fake.mark()
    await runReconcile(syncOptions(base))
    expect(await copy(base)).toMatchObject(alive)
    expect(askedDeal(base)).toBe(1)
    expect(await dealIssues(base)).toEqual([])
    base.fake.mark()
    await runReconcile(syncOptions(base))
    expect(await copy(base)).toMatchObject(alive)
    expect([askedDeal(base), asked(base)]).toEqual([0, 0])
  })

  it('восстановили в воронке без маршрута — ни копии, ни запроса по id', async () => {
    const base = await opened('no_route')
    await load(base)
    const { deals } = base.fake.state
    const record = { ...deals.get(PD) }
    deals.set(PD, { ...record, is_deleted: true, status: 'deleted', update_time: LATER })
    await runReconcile(syncOptions(base))
    expect(await copy(base)).toMatchObject(inTrash)
    deals.set(PD, { ...record, pipeline_id: 99 })
    base.fake.mark()
    for (let night = 0; night < 2; night++) await runReconcile(syncOptions(base))
    expect(await copy(base)).toMatchObject(inTrash)
    expect(askedDeal(base)).toBe(0)
  })

  it('перенесли, удалили и восстановили с прежним временем и прежней воронкой — живая копия одна', async () => {
    const base = await opened('moved_older')
    await load(base)
    const { deals } = base.fake.state
    const record = { ...deals.get(PD) }
    base.fake.change('deals', PD, { pipeline_id: 2, stage_id: 21, update_time: LATER })
    await runPoll(syncOptions(base))
    base.fake.remove('deals', PD)
    await runReconcile(syncOptions(base))
    const live = async () =>
      (
        await sql<{ code: string }>`
          select p.code from external_link l join deal d on d.id::text = l.entity_id
          join project p on p.id = d.project_id
          where l.entity_type = 'deal' and l.external_id = ${String(PD)} and d.deleted_at is null
        `.execute(base.owner)
      ).rows.map((row) => row.code)
    expect(await live()).toEqual([])
    deals.set(PD, record)
    await runReconcile(syncOptions(base))
    expect(await live()).toEqual(['alpi'])
  })

  it('загрузка, продолженная из старого архива, не воскрешает удалённые позже сделку и лид', async () => {
    const base = await opened('archive')
    const LEAD = '5f1d2c3b-0a1b-4c2d-8e3f-000000000003'
    base.fake.state.leads.set(LEAD, lead(LEAD, { person_id: 903 }))
    const leadTrashed = async () =>
      (
        await sql<{ trashed: boolean }>`
          select d.deleted_at is not null as trashed from external_link l
            join deal d on d.id::text = l.entity_id where l.external_id = ${LEAD}
        `.execute(base.owner)
      ).rows
    await load(base)
    expect(await leadTrashed()).toEqual([{ trashed: false }])
    // Вторая загрузка скачала списки и оборвалась; пока она стояла, сделку в Pipedrive стёрли.
    // Новая сделка — первой в списке: до 1003 загрузка не дошла и после обрыва ещё запишет её из архива.
    const { deals } = base.fake.state
    const before = [...deals]
    deals.clear()
    for (const [id, raw] of [[1999, { ...before[4]?.[1], id: 1999 }] as const, ...before]) {
      deals.set(id, raw)
    }
    const go = await stopAt(base, 'deal', 1999)
    expect(await load(base)).toBeNull()
    await go()
    base.fake.remove('deals', PD)
    base.fake.state.leads.delete(LEAD)
    await runReconcile(syncOptions(base))
    // Лид уходит в корзину со второй сверки.
    await runReconcile(syncOptions(base))
    expect(await copy(base)).toMatchObject(inTrash)
    expect(await leadTrashed()).toEqual([{ trashed: true }])
    base.fake.mark()
    expect(await load(base)).not.toBeNull()
    // Списки — из архива, не заново.
    expect(base.fake.paths()).not.toContain('/api/v2/deals')
    expect(await copy(base)).toMatchObject(inTrash)
    expect(await leadTrashed()).toEqual([{ trashed: true }])
  })

  it.each([
    ['человек', 'by_user'],
    ['ключ API', 'by_key'],
    ['ключ API вместе с контактом', 'with_contact'],
  ])('удалил %s — та же версия не возвращает', async (_, name) => {
    const base = await opened(name)
    await load(base)
    const projectId = base.projects.find((p) => p.code === 'alpi')?.id ?? ''
    const { id: userId } = await base.owner
      .selectFrom('user')
      .select('id')
      .limit(1)
      .executeTakeFirstOrThrow()
    const { id: keyId } = await base.owner
      .insertInto('api_key')
      .values({
        project_id: projectId,
        name: 'Вигаданий ключ',
        secret_hash: '7'.repeat(64),
        secret_prefix: 'vygadka1',
        created_by: userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const permissions = fullPermissions()
    const { id } = await copy(base)
    // Удаление человеком или ключом шлёт событие: очередь — как у процесса API (index.ts).
    const queue = await startEventQueue(base.appUrl)
    onTestFinished(() => queue.stop())
    await withProject(base.app, projectId, async (trx) => {
      const byUser = name === 'by_user'
      const ctx: DealContext = {
        db: trx,
        projectId,
        actorId: byUser ? userId : null,
        actorApiKeyId: byUser ? null : keyId,
        permissions,
        scope: permissions.scopes.deals,
        viewer: { userId: byUser ? userId : null, teamUserIds: [], pipelines: 'all' },
      }
      if (name === 'with_contact') {
        const { primary_contact_id: contact } = await trx
          .selectFrom('deal')
          .select('primary_contact_id')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
        const at = new Date()
        await trx.updateTable('contact').set({ deleted_at: at }).where('id', '=', contact).execute()
        await DEAL_CONTACT_DEPENDENTS.trash(ctx, contact ?? '', at)
      } else expect((await trashDeal(ctx, id)).ok).toBe(true)
    })
    expect(await copy(base)).toMatchObject(inTrash)
    // Дважды: ни первая сверка, ни следующая.
    for (const pass of [runReconcile, runReconcile, runPoll]) {
      await pass(syncOptions(base))
      expect(await copy(base)).toMatchObject(inTrash)
    }
    // Её удалили и в Pipedrive, а потом восстановили с прежним временем.
    const { deals } = base.fake.state
    const record = { ...deals.get(PD) }
    deals.set(PD, { ...record, is_deleted: true, status: 'deleted', update_time: LATER })
    await runReconcile(syncOptions(base))
    deals.set(PD, record)
    await runReconcile(syncOptions(base))
    expect(await copy(base)).toMatchObject(inTrash)
  })

  it('сделку и лид убрал ключ API, в журнале удаления нет — та же версия не возвращает', async () => {
    const base = await opened('key_mark')
    const LEAD = '5f1d2c3b-0a1b-4c2d-8e3f-000000000007'
    base.fake.state.leads.set(LEAD, lead(LEAD, { person_id: 903 }))
    await load(base)
    const ids = [String(PD), LEAD]
    const trashed = async () =>
      (
        await sql<{ key: string | null }>`
          select k.name as key from external_link l join deal d on d.id::text = l.entity_id
            left join api_key k on k.id = d.deleted_by_api_key_id
          where l.external_id = any(${ids}) and l.entity_type in ('deal', 'lead')
            and d.deleted_at is not null
        `.execute(base.owner)
      ).rows
    expect(await trashed()).toEqual([])
    await sql`
      with k as (
        insert into api_key (project_id, name, secret_hash, secret_prefix, created_by)
        select p.id, 'Вигаданий ключ', ${'8'.repeat(64)}, 'vygadka2', (select id from "user" limit 1)
        from project p where p.code = 'alpi' returning id
      )
      update deal set deleted_at = now(), deleted_by_api_key_id = (select id from k)
      where id::text in (select entity_id from external_link
        where external_id = any(${ids}) and entity_type in ('deal', 'lead'))
    `.execute(base.owner)
    const byKey = [{ key: 'Вигаданий ключ' }, { key: 'Вигаданий ключ' }]
    expect(await trashed()).toEqual(byKey)
    for (const pass of [runReconcile, runReconcile, runPoll]) {
      await pass(syncOptions(base))
      expect(await trashed()).toEqual(byKey)
    }
  })

  it('слитая в другую не возвращается', async () => {
    const base = await opened('merged')
    await load(base)
    const { id } = await copy(base)
    const record = { ...base.fake.state.deals.get(PD) }
    base.fake.merge('deals', PD, 1005)
    await runReconcile(syncOptions(base))
    const loser = () =>
      base.owner.selectFrom('deal').select('deleted_at').where('id', '=', id).executeTakeFirst()
    expect((await loser())?.deleted_at).toBeInstanceOf(Date)
    // И когда список Pipedrive ещё показывает её прежней версией.
    base.fake.state.deals.set(PD, record)
    await runReconcile(syncOptions(base))
    expect((await loser())?.deleted_at).toBeInstanceOf(Date)
    expect((await copy(base)).id).toBe((await copy(base, 1005)).id)
  })
})
