import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withSyncProject } from './context.ts'
import { findLinked, link, linkedIds, raiseIssue, relink, resolveIssue } from './links.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Ссылки Pipedrive (external_link, source = 'pipedrive') и проблемы синхронизации
// (pipedrive_issue) — тикет crm-pipedrive-sync/02. Ролью приложения.

let sync: SyncDatabase

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_links_test')
})

afterAll(async () => {
  await sync?.stop()
})

/** Ссылки Pipedrive по внешнему id — служебной ролью, во всех проектах. */
async function linksOf(externalId: string) {
  return sync.owner
    .selectFrom('external_link')
    .select(['project_id', 'entity_type', 'entity_id', 'source'])
    .where('external_id', '=', externalId)
    .orderBy('created_at')
    .execute()
}

/** Проблемы по ключу — служебной ролью (видит и строки без проекта). */
async function issuesOf(pipedriveId: string) {
  return sync.owner
    .selectFrom('pipedrive_issue')
    .selectAll()
    .where('pipedrive_id', '=', pipedriveId)
    .orderBy('first_seen_at')
    .execute()
}

describe('ссылки Pipedrive', () => {
  it('link дважды с тем же id Pipedrive — одна строка; findLinked в другом проекте — null', async () => {
    const { a, b } = sync.projects
    const dealId = await sync.createDeal(a, 'Угода 101')
    await withSyncProject(sync.appDb, a.id, async (trx) => {
      await link(trx, 'deal', dealId, 101)
      await link(trx, 'deal', dealId, '101')
    })
    expect(await linksOf('101')).toEqual([
      { project_id: a.id, entity_type: 'deal', entity_id: dealId, source: 'pipedrive' },
    ])

    expect(await withSyncProject(sync.appDb, a.id, (trx) => findLinked(trx, 'deal', '101'))).toBe(
      dealId,
    )
    expect(await withSyncProject(sync.appDb, a.id, (trx) => findLinked(trx, 'deal', 101))).toBe(
      dealId,
    )
    expect(await withSyncProject(sync.appDb, b.id, (trx) => findLinked(trx, 'deal', 101))).toBe(
      null,
    )
    // Тот же id Pipedrive у другого типа записи — другая ссылка.
    expect(await withSyncProject(sync.appDb, a.id, (trx) => findLinked(trx, 'contact', 101))).toBe(
      null,
    )
  })

  it('link того же id Pipedrive к другой записи — ошибка, ссылка не меняется', async () => {
    const { a } = sync.projects
    const first = await sync.createDeal(a, 'Перша')
    const second = await sync.createDeal(a, 'Друга')
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', first, 102))
    await expect(
      withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', second, 102)),
    ).rejects.toThrow(/relink/)
    expect((await linksOf('102')).map((r) => r.entity_id)).toEqual([first])
  })

  it('relink переводит ссылку на другую запись и возвращает прежнюю; ссылки не было — создаёт', async () => {
    const { a } = sync.projects
    const merged = await sync.createDeal(a, 'Злита')
    const survivor = await sync.createDeal(a, 'Основна')
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', merged, 103))

    const previous = await withSyncProject(sync.appDb, a.id, (trx) =>
      relink(trx, 'deal', survivor, 103),
    )
    expect(previous).toBe(merged)
    expect((await linksOf('103')).map((r) => r.entity_id)).toEqual([survivor])
    expect(await withSyncProject(sync.appDb, a.id, (trx) => findLinked(trx, 'deal', 103))).toBe(
      survivor,
    )

    const created = await withSyncProject(sync.appDb, a.id, (trx) =>
      relink(trx, 'deal', survivor, 104),
    )
    expect(created).toBe(null)
    expect((await linksOf('104')).map((r) => r.entity_id)).toEqual([survivor])

    // Своих ссылок relink не удаляет: у основной записи теперь два id Pipedrive.
    const ofA = await withSyncProject(sync.appDb, a.id, (trx) => linkedIds(trx, 'deal'))
    expect([ofA.get('103'), ofA.get('104')]).toEqual([survivor, survivor])
    // Повтор с той же записью — без изменений, прежняя запись — она же.
    expect(
      await withSyncProject(sync.appDb, a.id, (trx) => relink(trx, 'deal', survivor, 103)),
    ).toBe(survivor)
    expect(await linksOf('103')).toHaveLength(1)
  })

  it('перенесённая relink ссылка идёт после собственной: самая ранняя ссылка записи — её номер', async () => {
    const { a } = sync.projects
    // Порядок показа номера в тикете 03: самая ранняя ссылка по created_at, затем меньший номер.
    const firstLinkOf = async (entityId: string) => {
      const rows = await sync.owner
        .selectFrom('external_link')
        .select('external_id')
        .where('entity_type', '=', 'deal')
        .where('source', '=', 'pipedrive')
        .where('entity_id', '=', entityId)
        .orderBy('created_at')
        .orderBy(sql`external_id::bigint`)
        .execute()
      return rows.map((r) => r.external_id)
    }

    // №100 связан раньше №200, но с записью, которую Pipedrive удалит при объединении.
    const merged = await sync.createDeal(a, 'Видалена в Pipedrive')
    const survivor = await sync.createDeal(a, 'Залишилась')
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', merged, 100))
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', survivor, 200))
    await withSyncProject(sync.appDb, a.id, (trx) => relink(trx, 'deal', survivor, 100))
    expect(await firstLinkOf(survivor)).toEqual(['200', '100'])

    // Собственная ссылка, созданная в той же транзакции, что и перевод, — тоже первая.
    const merged2 = await sync.createDeal(a, 'Видалена 2')
    const survivor2 = await sync.createDeal(a, 'Залишилась 2')
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', merged2, 110))
    await withSyncProject(sync.appDb, a.id, async (trx) => {
      await link(trx, 'deal', survivor2, 210)
      await relink(trx, 'deal', survivor2, 110)
    })
    expect(await firstLinkOf(survivor2)).toEqual(['210', '110'])
  })

  it('linkedIds — ссылки типа только текущего проекта: id Pipedrive → id записи', async () => {
    const { a, b } = sync.projects
    const inA = await sync.createDeal(a, 'A 201')
    const inB = await sync.createDeal(b, 'B 202')
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', inA, 201))
    await withSyncProject(sync.appDb, b.id, (trx) => link(trx, 'deal', inB, 202))
    const contactB = await sync.createContact(b)
    await withSyncProject(sync.appDb, b.id, (trx) => link(trx, 'contact', contactB, 203))
    // Ссылка другого источника — не Pipedrive.
    await withProject(sync.appDb, b.id, (trx) =>
      trx
        .insertInto('external_link')
        .values({
          project_id: b.id,
          entity_type: 'deal',
          entity_id: inB,
          source: 'bitrix',
          external_id: '204',
        })
        .execute(),
    )

    const ofB = await withSyncProject(sync.appDb, b.id, (trx) => linkedIds(trx, 'deal'))
    expect(ofB).toEqual(new Map([['202', inB]]))
    const ofA = await withSyncProject(sync.appDb, a.id, (trx) => linkedIds(trx, 'deal'))
    expect(ofA.get('201')).toBe(inA)
    expect(ofA.has('202')).toBe(false)
  })
})

describe('проблемы синхронизации', () => {
  it('raiseIssue дважды — одна открытая проблема с обновлённым last_seen_at; resolveIssue закрывает', async () => {
    const { a, b } = sync.projects
    const key = { entity: 'deal', pipedriveId: 301, projectId: a.id, code: 'NO_CONTACT' }
    await raiseIssue(sync.appDb, { ...key, blocking: true })
    const [first] = await issuesOf('301')
    await raiseIssue(sync.appDb, { ...key, blocking: false })

    const rows = await issuesOf('301')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: first?.id,
      project_id: a.id,
      entity: 'deal',
      code: 'NO_CONTACT',
      blocking: false,
      resolved_at: null,
      first_seen_at: first?.first_seen_at,
    })
    expect(rows[0]?.last_seen_at.getTime()).toBeGreaterThan(first?.last_seen_at.getTime() ?? 0)

    // Проблема проекта A в проекте B не видна.
    const inB = await withProject(sync.appDb, b.id, (trx) =>
      trx.selectFrom('pipedrive_issue').select('id').where('pipedrive_id', '=', '301').execute(),
    )
    expect(inB).toEqual([])
    expect(await resolveIssue(sync.appDb, { ...key, projectId: b.id })).toBe(0)

    expect(await resolveIssue(sync.appDb, key)).toBe(1)
    const resolved = await issuesOf('301')
    expect(resolved).toHaveLength(1)
    expect(resolved[0]?.resolved_at).toBeInstanceOf(Date)
    expect(await resolveIssue(sync.appDb, key)).toBe(0)

    // Снова появилась — новая открытая строка, закрытая остаётся.
    await raiseIssue(sync.appDb, { ...key, blocking: true })
    const again = await issuesOf('301')
    expect(again.map((r) => r.resolved_at === null)).toEqual([false, true])
  })

  it('то же для проблемы без проекта: функции аккаунта, роль приложения напрямую её не видит', async () => {
    const key = { entity: 'deal', pipedriveId: '302', projectId: null, code: 'NO_ROUTE' }
    await raiseIssue(sync.appDb, { ...key, blocking: true })
    const [first] = await issuesOf('302')
    await raiseIssue(sync.appDb, { ...key, blocking: true })

    const rows = await issuesOf('302')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: first?.id,
      project_id: null,
      code: 'NO_ROUTE',
      blocking: true,
      resolved_at: null,
      first_seen_at: first?.first_seen_at,
    })
    expect(rows[0]?.last_seen_at.getTime()).toBeGreaterThan(first?.last_seen_at.getTime() ?? 0)

    expect(
      await sync.appDb
        .selectFrom('pipedrive_issue')
        .select('id')
        .where('pipedrive_id', '=', '302')
        .execute(),
    ).toEqual([])
    const listed = await sql<{ id: string; resolved_at: Date | null }>`
      select id, resolved_at from pipedrive_account_issues() where pipedrive_id = '302'
    `.execute(sync.appDb)
    expect(listed.rows).toEqual([{ id: first?.id, resolved_at: null }])

    expect(await resolveIssue(sync.appDb, key)).toBe(1)
    expect((await issuesOf('302'))[0]?.resolved_at).toBeInstanceOf(Date)
    expect(await resolveIssue(sync.appDb, key)).toBe(0)
  })

  it('функции аккаунта трогают только строки без проекта: тот же ключ в проекте A не меняется', async () => {
    const { a } = sync.projects
    const key = { entity: 'deal', pipedriveId: 303, code: 'NO_ROUTE' }
    await raiseIssue(sync.appDb, { ...key, projectId: a.id, blocking: false })
    const [ofA] = await issuesOf('303')

    // Функция аккаунта внутри withProject(A) пишет строку без проекта, а не строку A.
    await withProject(sync.appDb, a.id, (trx) =>
      sql`select pipedrive_account_issue_raise('deal', '303', 'NO_ROUTE', true, null)`.execute(trx),
    )
    await raiseIssue(sync.appDb, { ...key, projectId: null, blocking: true })
    const both = await issuesOf('303')
    expect(both.map((r) => [r.project_id, r.blocking, r.resolved_at])).toEqual([
      [a.id, false, null],
      [null, true, null],
    ])
    expect(both[0]?.last_seen_at).toEqual(ofA?.last_seen_at)

    // Закрытие «без проекта» строку A не закрывает; закрытие в A — строку без проекта.
    expect(await resolveIssue(sync.appDb, { ...key, projectId: null })).toBe(1)
    const afterAccount = await issuesOf('303')
    expect(afterAccount.map((r) => [r.project_id, r.resolved_at === null])).toEqual([
      [a.id, true],
      [null, false],
    ])
    await raiseIssue(sync.appDb, { ...key, projectId: null, blocking: true })
    expect(await resolveIssue(sync.appDb, { ...key, projectId: a.id })).toBe(1)
    const afterProject = await issuesOf('303')
    expect(afterProject.map((r) => [r.project_id, r.resolved_at === null])).toEqual([
      [a.id, false],
      [null, false],
      [null, true],
    ])
  })

  it('проблема с именем вместо кода или id не пишется', async () => {
    const { a } = sync.projects
    await expect(
      raiseIssue(sync.appDb, {
        entity: 'person',
        pipedriveId: 'Іван Петренко',
        projectId: a.id,
        code: 'UNKNOWN_USER',
        blocking: false,
      }),
    ).rejects.toThrow(/check/)
    await expect(
      raiseIssue(sync.appDb, {
        entity: 'person',
        pipedriveId: 'Іван Петренко',
        projectId: null,
        code: 'UNKNOWN_USER',
        blocking: false,
      }),
    ).rejects.toThrow(/check/)
  })
})
