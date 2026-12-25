import { randomUUID } from 'node:crypto'
import {
  createDb,
  createProject,
  type Database,
  ensureAppLoginRole,
  migrateToLatest,
  withProject,
} from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import type { Scope } from '@alpi/shared'
import { type Kysely, type SqlBool, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import { apiKeyViewer, type Viewer } from '../roles/scope.ts'
import {
  CONTACT_SCOPE_RULES,
  contactScopePredicate,
  contactSetPredicate,
  liveContactInScope,
} from './scope.ts'

// Охват контактов (тикет crm-build/24): правило переписано ради индексов и обязано давать ровно те
// же контакты, что прежнее. Прежнее правило записано здесь дословно, данные — полный перебор
// случаев: кто создал × корзина × слияние × связь со сделкой × чья сделка × что со сделкой.

/** Прежнее правило (до тикета crm-build/24): перебирает сделки для каждого контакта. */
function legacy(scope: Scope, viewer: Viewer, includeMerged: boolean) {
  const created =
    viewer.apiKeyId === undefined
      ? scope === 'all'
        ? sql<SqlBool>`true`
        : scope === 'own'
          ? sql<SqlBool>`contact.created_by = ${viewer.userId}`
          : sql<SqlBool>`contact.created_by in (${sql.join([viewer.userId, ...viewer.teamUserIds])})`
      : sql<SqlBool>`contact.created_by_api_key_id = ${viewer.apiKeyId}`
  const inScope =
    scope === 'all'
      ? sql<SqlBool>`true`
      : sql<SqlBool>`(${created} or exists (
          select 1 from deal d
          where (d.deleted_at is null or d.deleted_at = contact.deleted_at)
            and d.merged_into_id is null
            and ${dealInScope(dealColumns('d'), scope, viewer)}
            and (d.primary_contact_id = contact.id or exists (
              select 1 from deal_participant p where p.deal_id = d.id and p.contact_id = contact.id
            ))
        ))`
  return includeMerged ? inScope : sql<SqlBool>`(contact.merged_into_id is null and ${inScope})`
}

const USERS = { me: 'user-me', mate: 'user-mate', other: 'user-other', lonely: 'user-lonely' }

describe('охват контактов: новое правило равно прежнему', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let projectA: string
  let projectB: string
  const keyA = randomUUID()
  const keyOther = randomUUID()

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    await migrateToLatest(owner)
    await ensureAppLoginRole(owner, { user: 'alpi_test_scope', password: 'scope-test' })
    const url = new URL(testDb.connectionString)
    url.username = 'alpi_test_scope'
    url.password = 'scope-test'
    app = createDb(url.href)
    projectA = (await createProject(owner, { code: 'scope-a', name: 'Охват А' })).id
    projectB = (await createProject(owner, { code: 'scope-b', name: 'Охват Б' })).id
    for (const projectId of [projectA, projectB]) await fill(projectId)
    await sql`analyze`.execute(owner)
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  /**
   * Все сочетания случаев проекта: 6 авторов × корзина × слияние × (без сделки | основной или
   * участник × 4 ответственных × 4 состояния сделки) — 792 контакта; ещё у каждого седьмого —
   * вторая сделка другого случая. Триггеры и внешние ключи на вставке выключены: проверяется
   * чтение, а пользователей и ключи заводить незачем.
   */
  async function fill(projectId: string) {
    await owner.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx)
      const pipeline = randomUUID()
      const stage = randomUUID()
      await sql`insert into pipeline (id, project_id, code, name) values (${pipeline}, ${projectId}, 'p', 'Воронка')`.execute(
        trx,
      )
      await sql`insert into stage (id, project_id, pipeline_id, name) values (${stage}, ${projectId}, ${pipeline}, 'Етап')`.execute(
        trx,
      )
      // Контакт без сделок в охвате — основной у сделок, где проверяемый контакт — участник.
      const filler = randomUUID()
      await sql`insert into contact (id, project_id, first_name) values (${filler}, ${projectId}, 'Інший')`.execute(
        trx,
      )
      await sql`
        create temp table cases on commit drop as
        select row_number() over () as n, gen_random_uuid() as contact_id, *
        from (values (null, null), (${USERS.me}, null), (${USERS.mate}, null), (${USERS.other}, null),
            (null, ${keyA}), (null, ${keyOther})) as author (created_by, created_by_key)
          cross join (values (false), (true)) as trash (trashed)
          cross join (values (false), (true)) as merge (merged)
          cross join (
            select null as link, null as deal_owner, null as deal_state
            union all
            select * from (values ('primary'), ('participant')) l (link)
              cross join (values (null), (${USERS.me}), (${USERS.mate}), (${USERS.other})) o (deal_owner)
              cross join (values ('live'), ('trashed_together'), ('trashed_apart'), ('merged')) s (deal_state)
          ) as deals
      `.execute(trx)
      await sql`
        insert into contact (id, project_id, first_name, created_by, created_by_api_key_id, deleted_at,
          merged_into_id, merged_at)
        select contact_id, ${projectId}, 'Клієнт ' || n, created_by, created_by_key::uuid,
          case when trashed then timestamptz '2026-12-01 10:00Z' end,
          case when merged then ${filler}::uuid end, case when merged then now() end
        from cases
      `.execute(trx)
      const deals = (source: ReturnType<typeof sql>) => sql`
        with source as (select gen_random_uuid() as deal_id, * from (${source}) s),
        added as (
          insert into deal (id, project_id, title, pipeline_id, stage_id, status, won_at, amount,
            owner_id, primary_contact_id, deleted_at, merged_into_id, merged_at)
          select deal_id, ${projectId}, 'Угода ' || n, ${pipeline}, ${stage}, 'won', now(), 0, deal_owner,
            case when link = 'primary' then contact_id else ${filler}::uuid end,
            case deal_state when 'trashed_together' then timestamptz '2026-12-01 10:00Z'
              when 'trashed_apart' then timestamptz '2026-12-02 11:00Z' end,
            case when deal_state = 'merged' then ${randomUUID()}::uuid end,
            case when deal_state = 'merged' then now() end
          from source
        )
        insert into deal_participant (project_id, deal_id, contact_id)
        select ${projectId}, deal_id, contact_id from source where link = 'participant'
      `
      await deals(sql`select * from cases where link is not null`).execute(trx)
      await deals(sql`
        select c.n, c.contact_id, other.link, other.deal_owner, other.deal_state
        from cases c join cases other on other.n = 1 + (c.n * 37) % (select count(*) from cases)
        where c.n % 7 = 0 and other.link is not null
      `).execute(trx)
    })
  }

  const VIEWERS: Record<string, Viewer> = {
    'менеджер с командой': { userId: USERS.me, teamUserIds: [USERS.mate], pipelines: 'all' },
    'участник без команды': { userId: USERS.me, teamUserIds: [], pipelines: 'all' },
    'участник без сделок и контактов': { userId: USERS.lonely, teamUserIds: [], pipelines: 'all' },
    'ключ API': apiKeyViewer(keyA, 'all'),
  }

  const idsOf = async (
    projectId: string,
    where: ReturnType<typeof legacy>,
    trashed?: boolean,
  ): Promise<string[]> =>
    withProject(app, projectId, async (trx) => {
      const rows = await trx
        .selectFrom('contact')
        .select('contact.id')
        .where(where)
        .$if(trashed !== undefined, (qb) =>
          qb.where('contact.deleted_at', trashed ? 'is not' : 'is', null),
        )
        .orderBy('contact.id')
        .execute()
      return rows.map((row) => row.id)
    })

  for (const [name, viewer] of Object.entries(VIEWERS)) {
    for (const scope of ['own', 'team', 'all'] as const) {
      it(`${name}, охват ${scope}`, async () => {
        for (const projectId of [projectA, projectB]) {
          for (const includeMerged of [false, true]) {
            const before = await idsOf(projectId, legacy(scope, viewer, includeMerged))
            const rule = await withProject(app, projectId, async (trx) => {
              const rows = await trx
                .selectFrom('contact')
                .select('contact.id')
                .where((eb) =>
                  contactScopePredicate(eb, scope, viewer, CONTACT_SCOPE_RULES, { includeMerged }),
                )
                .orderBy('contact.id')
                .execute()
              return rows.map((row) => row.id)
            })
            expect(rule).toEqual(before)
            // Контакты не в корзине — тем же набором id (crm-build/26): отбор сделок по контакту.
            const live = sql<SqlBool>`contact.merged_into_id is null
              and ${liveContactInScope(sql.ref('contact.id'), scope, viewer)}`
            if (!includeMerged) {
              expect(await idsOf(projectId, live, false)).toEqual(
                await idsOf(projectId, legacy(scope, viewer, false), false),
              )
              // Сортировка сделок по контакту: и контакты в корзине.
              expect(await idsOf(projectId, contactSetPredicate(scope, viewer))).toEqual(before)
            }
            // Проверка не пустая: видна часть контактов, а с охватом «все» — все.
            expect(before.length).toBeGreaterThan(30)
            if (scope === 'all' && includeMerged) expect(before).toHaveLength(793)
            else expect(before.length).toBeLessThan(793)
          }
        }
      })
    }
  }

  it('случаи различаются: у каждого охвата свой набор, корзина входит', async () => {
    const own = legacy('own', VIEWERS['менеджер с командой'] as Viewer, false)
    const team = legacy('team', VIEWERS['менеджер с командой'] as Viewer, false)
    const key = legacy('own', VIEWERS['ключ API'] as Viewer, false)
    const sets = [
      await idsOf(projectA, own),
      await idsOf(projectA, team),
      await idsOf(projectA, key),
    ]
    expect(new Set(sets.map((ids) => ids.join())).size).toBe(3)
    expect((await idsOf(projectA, own, true)).length).toBeGreaterThan(20)
  })

  it('контакты другого проекта не видны, хотя люди те же', async () => {
    const ids = new Set(await idsOf(projectB, sql<SqlBool>`true`))
    const viewer = VIEWERS['менеджер с командой'] as Viewer
    const seen = await withProject(app, projectA, (trx) =>
      trx
        .selectFrom('contact')
        .select('contact.id')
        .where((eb) => contactScopePredicate(eb, 'team', viewer))
        .execute(),
    )
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.filter((row) => ids.has(row.id))).toEqual([])
  })
})
