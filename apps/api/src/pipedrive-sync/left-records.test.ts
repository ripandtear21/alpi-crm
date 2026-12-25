import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withProject } from '@alpi/db'
import { type AuditPage, fullPermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import type { NoteView } from '../notes/notes.ts'
import {
  type ApiHarness,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { purgeProjectTrash } from '../trash/purge.ts'
import { trashPurgers } from '../trash/purgers.ts'
import { CRM_RECORDS_LEFT, type LeftRecords } from './left-records.ts'
import { raiseIssue } from './links.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { setRoute } from './routes.ts'
import type { IssueItem, IssuePage } from './status.ts'
import { fakePipedrive } from './testing/fake-pipedrive.ts'
import { syncOptions } from './testing/load-bench.ts'
import {
  addFile,
  type Bench,
  DEAL,
  editedDeal,
  FILE,
  files,
  idOf,
  linkOf,
  loaded,
  move,
  projectOf,
} from './testing/moved-deal.ts'

// Созданное в CRM остаётся у прежней копии сделки, которую Pipedrive перенёс в другой проект (тикет
// crm-pipedrive-sync/42): строка в проблемах синхронизации, очистка корзины и её закрытие — глазами API.
// Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные. У каждого теста — своя сделка
// ALPI (нечётный номер); время переездов только растёт: курсор опроса общий.

vi.setConfig({ testTimeout: 120_000 })

const NOTHING: LeftRecords = {
  notes: 0,
  tasks: 0,
  files: 0,
  products: 0,
  participants: 0,
  fields: 0,
}
/** Текст и имена записей, созданных в CRM: в проблемы они попасть не должны. */
const SECRET = 'Таємниця'

let h: ApiHarness
let base: Bench
let app: Target
let admin: SignedInUser
let franchAdmin: SignedInUser
let manager: SignedInUser

beforeAll(async () => {
  h = await startApiHarness('alpi_test_left_records')
  const projects = await h.owner
    .insertInto('project')
    .values([
      { code: 'alpi', name: 'ALPI' },
      { code: 'franch', name: 'Франч' },
    ])
    .returning(['id', 'code'])
    .execute()
  await setRoute(h.owner, { pipedrivePipelineId: 1, projectCode: 'alpi' })
  await setRoute(h.owner, { pipedrivePipelineId: 2, projectCode: 'franch' })
  admin = await h.signIn('owner')
  for (const { id } of projects) await h.addMember(id, admin.id, 'admin')
  const fake = fakePipedrive()
  fake.state.leads.clear()
  fake.state.participants.set(DEAL, [901, 903, 905])
  const { notes } = fake.state
  notes.set(4001, { ...notes.get(4001), content: '<p>Нотатка 1</p>' })
  const archive = mkdtempSync(join(tmpdir(), 'pipedrive-left-'))
  const own = { owner: h.owner, app: h.appDb, appUrl: h.appUrl, archive, projects, fake }
  addFile(own, FILE)
  base = await loaded(own)
  franchAdmin = await h.signIn()
  await h.addMember(projectOf(base, 'franch'), franchAdmin.id, 'admin')
  manager = await h.signIn()
  await h.addMember(projectOf(base, 'alpi'), manager.id, 'manager')
  app = createApp({ auth: h.auth, db: h.appDb, storage: base.storage })
}, 180_000)

afterAll(async () => {
  await h?.stop()
})

const mirror = (on: boolean) =>
  h.owner.updateTable('project').set({ pipedrive_mirror: on }).execute()

let hours = 0
/** Pipedrive переносит сделку, опрос это видит, файлы едут следом. */
async function go(to: 'franch' | 'alpi', deal: number) {
  move(base, to, new Date(Date.UTC(2026, 0, 11, hours++)).toISOString(), deal)
  await runPoll(syncOptions(base))
  await files(base)
}

/** Опрос, сверка и файлы ещё раз. */
async function again() {
  await runPoll(syncOptions(base))
  await runReconcile(syncOptions(base))
  await files(base)
}

const TWO = sql`generate_series(1, 2) n`

/** Человек завёл в CRM у сделки ALPI `deal` по две записи каждого вида `kinds`. */
async function make(deal: number, ...kinds: (keyof LeftRecords)[]) {
  const { owner } = base
  const alpi = sql`${projectOf(base, 'alpi')}::uuid`
  const id = sql`${await idOf(base, 'alpi', 'deal', deal)}::uuid`
  const user = sql`${admin.id}::text`
  const name = sql`${SECRET}::text || ' ' || n`
  const insert = {
    notes: () =>
      sql`insert into note (project_id, deal_id, text, author_id)
        select ${alpi}, ${id}, ${name}, ${user} from ${TWO}`.execute(owner),
    tasks: () =>
      sql`insert into task (project_id, deal_id, type_id, subject, start_date, end_date, owner_id,
          created_by)
        select ${alpi}, ${id}, (select t.id from task_type t where t.project_id = ${alpi} limit 1),
          ${name}, date '2026-12-01', date '2026-12-01', ${user}, ${user}
        from ${TWO}`.execute(owner),
    files: () =>
      sql`with f as materialized (select gen_random_uuid() as id, ${name} as name from ${TWO})
        insert into file (id, project_id, deal_id, name, content_type, size, storage_key, author_id)
        select f.id, ${alpi}, ${id}, f.name, 'text/plain', 3, ${alpi} || '/' || f.id, ${user}
        from f`.execute(owner),
    products: async () => {
      const own = `${SECRET} ${deal}`
      await sql`insert into product (project_id, name) values (${alpi}, ${own})`.execute(owner)
      await sql`insert into deal_product (project_id, deal_id, product_id, quantity, unit_price)
        select ${alpi}, ${id}, p.id, n, 100 from product p, ${TWO}
        where p.project_id = ${alpi} and p.name = ${own}`.execute(owner)
    },
    participants: async () => {
      const own = `${SECRET} ${deal}`
      await sql`insert into contact (project_id, first_name)
        select ${alpi}, ${own} from ${TWO}`.execute(owner)
      await sql`insert into deal_participant (project_id, deal_id, contact_id)
        select ${alpi}, ${id}, c.id from contact c
        where c.project_id = ${alpi} and c.first_name = ${own}`.execute(owner)
    },
    fields: async () => {
      await sql`insert into field_definition (project_id, entity, group_id, code, name_uk, type)
        select ${alpi}, 'deal', g.id, 'svoie_' || n, 'Своє ' || n, 'text'
        from (select id from field_group where project_id = ${alpi} and entity = 'deal' limit 1) g,
          ${TWO}`.execute(owner)
      const values = JSON.stringify({ svoie_1: SECRET, svoie_2: SECRET })
      await sql`update deal set custom = custom || ${values}::jsonb where id = ${id}`.execute(owner)
    },
  }
  for (const kind of kinds) await insert[kind]()
  await editedDeal(base, 'alpi', deal)
}

const issues = (user: SignedInUser, code: string) =>
  user.call(app, 'GET', `/v1/pipedrive-sync/issues?code=${CRM_RECORDS_LEFT}&limit=200`, {
    project: projectOf(base, code),
  })

/** Открытая строка о сделке `deal` в проекте. */
async function lineOf(deal: number, code = 'alpi'): Promise<IssueItem | undefined> {
  const res = await issues(admin, code)
  expect(res.status).toBe(200)
  const text = await res.text()
  expect(text).not.toContain(SECRET)
  return (JSON.parse(text) as IssuePage).data.find((item) => item.pipedriveId === String(deal))
}

/** Та же строка; нет её — ошибка. */
async function lineIdOf(deal: number): Promise<string> {
  const line = await lineOf(deal)
  if (!line) throw new Error(`нет строки о сделке ${deal}`)
  return line.id
}

const close = (user: SignedInUser, code: string, id: string) =>
  user.call(app, 'POST', `/v1/pipedrive-sync/issues/${id}/close`, {
    project: projectOf(base, code),
  })

/** Запрос администратора к ALPI, пока зеркало снято: в зеркале сделки только читаются. */
async function unmirrored(method: 'POST' | 'DELETE', path: string) {
  await mirror(false)
  const res = await admin.call(app, method, path, { project: projectOf(base, 'alpi') })
  await mirror(true)
  expect(res.status, await res.clone().text()).toBeLessThan(300)
}

/** Копия ALPI пролежала в корзине 31 день, и прошла очистка. */
async function purge(...copies: string[]) {
  for (const id of copies) {
    await sql`
      update deal set deleted_at = now() - interval '31 days' where id = ${id}::uuid
    `.execute(h.owner)
  }
  await purgeProjectTrash(h.appDb, projectOf(base, 'alpi'), trashPurgers(base.storage))
}

const exists = async (table: 'deal' | 'note', column: 'id' | 'deal_id', id: string) =>
  (
    await sql`
      select 1 from ${sql.table(table)} where ${sql.ref(column)} = ${id}::uuid
    `.execute(h.owner)
  ).rows.length > 0

/** Проекты, где у сделки Pipedrive живая копия. */
async function living(deal: number): Promise<string[]> {
  const { rows } = await sql<{ code: string }>`
    select p.code from external_link l join deal d on d.id::text = l.entity_id
      join project p on p.id = d.project_id
    where l.entity_type = 'deal' and l.external_id = ${String(deal)} and d.deleted_at is null
    order by 1
  `.execute(h.owner)
  return rows.map((row) => row.code)
}

describe('что осталось у прежней копии', () => {
  it.each([
    ['notes', 1003],
    ['tasks', 1005],
    ['files', 1007],
    ['products', 1009],
    ['participants', 1011],
    ['fields', 1013],
  ] as const)('%s: строка в прежнем проекте с числом, без текста и имён', async (kind, deal) => {
    await make(deal, kind)
    await go('franch', deal)
    expect(await living(deal)).toEqual(['franch'])
    const line = await lineOf(deal)
    expect(line).toMatchObject({
      entity: 'deal',
      code: CRM_RECORDS_LEFT,
      blocking: false,
      account: false,
      left: { ...NOTHING, [kind]: 2 },
    })
    expect(await lineOf(deal, 'franch')).toBeUndefined()
    await again()
    expect(await lineOf(deal)).toEqual(line)
  })

  it('только записи из Pipedrive — строки нет, ни туда, ни обратно', async () => {
    const own = [
      ['note', 4001],
      ['task', 3001],
      ['deal_product', 7001],
      ['file', FILE],
      ['deal_participant', `${DEAL}:903`],
    ] as const
    for (const [type, id] of own) expect(await linkOf(base, 'alpi', type, id), type).not.toBeNull()
    for (const to of ['franch', 'alpi', 'franch'] as const) {
      await go(to, DEAL)
      expect(await living(DEAL)).toEqual([to])
      for (const code of ['alpi', 'franch']) expect(await lineOf(DEAL, code)).toBeUndefined()
    }
  })

  it('файл, приложенный в CRM к задаче из Pipedrive, считается и держит копию (тикет 46)', async () => {
    const { activities } = base.fake.state
    const time = new Date(Date.UTC(2026, 0, 11, hours++)).toISOString()
    activities.set(3041, { ...activities.get(3001), id: 3041, deal_id: 1041, update_time: time })
    await runPoll(syncOptions(base))
    const alpi = projectOf(base, 'alpi')
    const task = await idOf(base, 'alpi', 'task', 3041)
    await sql`
      insert into file (id, project_id, task_id, name, external_url, author_id)
      values (gen_random_uuid(), ${alpi}::uuid, ${task}::uuid, ${SECRET}, 'https://example.com/a',
        ${admin.id})
    `.execute(h.owner)
    await go('franch', 1041)
    expect(await linkOf(base, 'franch', 'task', 3041)).not.toBeNull()
    expect((await lineOf(1041))?.left).toEqual({ ...NOTHING, files: 1 })

    const copy = await idOf(base, 'alpi', 'deal', 1041)
    await sql`
      update task set deleted_at = now() - interval '31 days' where id = ${task}::uuid
    `.execute(h.owner)
    const kept = async () =>
      (await sql`select 1 from file where task_id = ${task}::uuid`.execute(h.owner)).rows.length
    await purge(copy)
    expect(await kept()).toBe(1)
    expect((await close(admin, 'alpi', await lineIdOf(1041))).status).toBe(204)
    await purge(copy)
    expect(await exists('deal', 'id', copy)).toBe(false)
    expect(await kept()).toBe(0)
  })

  it('созданное в CRM и там же удалённое не считается', async () => {
    await make(1015, 'notes', 'tasks', 'files')
    const deal = await idOf(base, 'alpi', 'deal', 1015)
    for (const table of ['note', 'task', 'file']) {
      await sql`
        update ${sql.table(table)} set deleted_at = now()
        where deal_id = ${deal}::uuid and not exists (
          select 1 from external_link l where l.entity_id = ${sql.ref(`${table}.id`)}::text
        )
      `.execute(h.owner)
    }
    await editedDeal(base, 'alpi', 1015)
    await go('franch', 1015)
    expect(await living(1015)).toEqual(['franch'])
    expect(await lineOf(1015)).toBeUndefined()
  })

  it('сделка вернулась — строка закрыта, записи снова у живой сделки; ушла опять — открыта', async () => {
    await make(1017, 'notes')
    await go('franch', 1017)
    expect(await lineOf(1017)).toBeDefined()
    await go('alpi', 1017)
    expect(await living(1017)).toEqual(['alpi'])
    expect(await lineOf(1017)).toBeUndefined()
    await go('franch', 1017)
    expect((await lineOf(1017))?.left).toEqual({ ...NOTHING, notes: 2 })
  })
})

describe('очистка корзины и закрытие строки', () => {
  it('пока строка открыта, копия не стирается; закрыли — стирается, повтор строку не открывает', async () => {
    await make(1019, 'notes')
    await go('franch', 1019)
    await go('franch', 1021)
    const held = await idOf(base, 'alpi', 'deal', 1019)
    const ordinary = await idOf(base, 'alpi', 'deal', 1021)
    await purge(held, ordinary)
    expect(await exists('deal', 'id', ordinary)).toBe(false)
    expect(await exists('note', 'deal_id', held)).toBe(true)

    // Закрывается и в зеркале; второй раз — без изменений.
    const id = await lineIdOf(1019)
    for (const _ of [1, 2]) expect((await close(admin, 'alpi', id)).status).toBe(204)
    const { rows } = await sql<{ entity_id: string; details: unknown }>`
      select entity_id, details from audit_log where action = 'pipedrive_issue.closed'
        and entity_id = ${held}
    `.execute(h.owner)
    expect(rows).toEqual([
      { entity_id: held, details: { pipedriveId: '1019', left: { ...NOTHING, notes: 2 } } },
    ])
    await again()
    expect(await lineOf(1019)).toBeUndefined()

    await purge(held)
    expect(await exists('deal', 'id', held)).toBe(false)
    expect(await exists('note', 'deal_id', held)).toBe(false)
    expect(await living(1019)).toEqual(['franch'])
  })

  it('копию стёрли рукой — строка закрыта', async () => {
    await make(1023, 'notes')
    await go('franch', 1023)
    expect(await lineOf(1023)).toBeDefined()
    const copy = await idOf(base, 'alpi', 'deal', 1023)
    await unmirrored('DELETE', `/v1/deals/${copy}/permanent`)
    expect(await exists('deal', 'id', copy)).toBe(false)
    const open = await h.owner
      .selectFrom('pipedrive_issue')
      .select('id')
      .where('pipedrive_id', '=', copy)
      .where('resolved_at', 'is', null)
      .execute()
    expect(open).toEqual([])
  })

  it('копия вышла из корзины вместе с контактом — строка закрыта', async () => {
    await make(1025, 'notes')
    await go('franch', 1025)
    const copy = await idOf(base, 'alpi', 'deal', 1025)
    const contact = await idOf(base, 'alpi', 'contact', 925)
    await sql`
      update contact set deleted_at = (select deleted_at from deal where id = ${copy}::uuid)
      where id = ${contact}::uuid
    `.execute(h.owner)
    await unmirrored('POST', `/v1/contacts/${contact}/restore`)
    expect(await living(1025)).toEqual(['alpi', 'franch'])
    expect(await lineOf(1025)).toBeUndefined()
  })
})

describe('прежняя копия, которой коснулось другое', () => {
  it('копию слили с другой сделкой — открытая строка держит и ту', async () => {
    await make(1031, 'notes')
    await go('franch', 1031)
    await go('franch', 1033)
    const hidden = await idOf(base, 'alpi', 'deal', 1031)
    const survivor = await idOf(base, 'alpi', 'deal', 1033)
    await sql`
      update deal set merged_into_id = ${survivor}::uuid, merged_at = now()
      where id = ${hidden}::uuid
    `.execute(h.owner)
    await purge(survivor)
    expect(await exists('deal', 'id', survivor)).toBe(true)
    expect(await exists('note', 'deal_id', hidden)).toBe(true)
    expect((await close(admin, 'alpi', await lineIdOf(1031))).status).toBe(204)
    await purge(survivor)
    expect(await exists('deal', 'id', survivor)).toBe(false)
    expect(await exists('deal', 'id', hidden)).toBe(false)
  })

  it('номера Pipedrive или самой копии уже нет — строка это говорит и закрывается', async () => {
    await make(1035, 'notes')
    await go('franch', 1035)
    const copy = await idOf(base, 'alpi', 'deal', 1035)
    const id = await lineIdOf(1035)
    const now = async () => {
      const page = (await (await issues(admin, 'alpi')).json()) as IssuePage
      return page.data.find((item) => item.id === id)
    }
    // Номер перешёл к победителю объединения.
    await h.owner.deleteFrom('external_link').where('entity_id', '=', copy).execute()
    expect(await now()).toMatchObject({ pipedriveId: null, left: { ...NOTHING, notes: 2 } })
    await withProject(h.appDb, projectOf(base, 'alpi'), (trx) =>
      sql`select purge_from_trash('deal', ${copy}::uuid)`.execute(trx),
    )
    expect(await now()).toMatchObject({ pipedriveId: null, left: null })
    expect((await close(admin, 'alpi', id)).status).toBe(204)
    expect(await now()).toBeUndefined()
    const { rows } = await sql<{ details: unknown }>`
      select details from audit_log where action = 'pipedrive_issue.closed'
        and entity_id = ${copy}
    `.execute(h.owner)
    expect(rows).toEqual([{ details: { pipedriveId: null, left: null } }])
  })

  it('очистка стёрла контакт копии — её время прежнее, и сделка в неё возвращается', async () => {
    await make(1037, 'notes')
    await go('franch', 1037)
    const copy = await idOf(base, 'alpi', 'deal', 1037)
    const { id: contact } = await h.owner
      .insertInto('contact')
      .values({ project_id: projectOf(base, 'alpi'), first_name: 'Стертий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const state = () =>
      h.owner
        .selectFrom('deal')
        .select(['primary_contact_id', 'updated_at'])
        .where('id', '=', copy)
        .executeTakeFirstOrThrow()
    await sql`
      update deal set primary_contact_id = ${contact}::uuid where id = ${copy}::uuid
    `.execute(h.owner)
    const { updated_at } = await state()
    await sql`
      update contact set deleted_at = now() - interval '31 days' where id = ${contact}::uuid
    `.execute(h.owner)
    await purge()
    expect(await state()).toEqual({ primary_contact_id: null, updated_at })
    await go('alpi', 1037)
    expect(await living(1037)).toEqual(['alpi'])
  })
})

describe('изоляция', () => {
  it('строку видит и закрывает только администратор прежнего проекта, другие проблемы — никто', async () => {
    await make(1027, 'notes')
    await go('franch', 1027)
    const id = await lineIdOf(1027)
    const inFranch = (await (await issues(franchAdmin, 'franch')).json()) as IssuePage
    expect(inFranch.data).toEqual([])
    const refused = await close(franchAdmin, 'franch', id)
    expect([refused.status, await problemOf(refused)]).toEqual([404, { code: 'ISSUE_NOT_FOUND' }])
    for (const user of [franchAdmin, manager]) {
      expect((await issues(user, 'alpi')).status).toBeGreaterThanOrEqual(403)
      expect((await close(user, 'alpi', id)).status).toBeGreaterThanOrEqual(403)
    }
    const alpi = projectOf(base, 'alpi')
    const role = await createRole(h, alpi, fullPermissions())
    const key = await createApiKey(h, admin, alpi, role)
    const byKey = await key.call(app, 'POST', `/v1/pipedrive-sync/issues/${id}/close`)
    expect([byKey.status, await problemOf(byKey)]).toEqual([403, { code: 'API_KEY_NOT_ALLOWED' }])

    // Проблему, которую закрывает сама синхронизация, рукой не закрыть.
    const other = { entity: 'deal', pipedriveId: 1029, projectId: alpi, code: 'UNKNOWN_CURRENCY' }
    await raiseIssue(h.appDb, { ...other, blocking: true })
    const { id: foreign } = await h.owner
      .selectFrom('pipedrive_issue')
      .select('id')
      .where('pipedrive_id', '=', '1029')
      .where('code', '=', 'UNKNOWN_CURRENCY')
      .executeTakeFirstOrThrow()
    for (const wrong of [foreign, 'not-a-uuid']) {
      expect((await close(admin, 'alpi', wrong)).status).toBe(404)
    }
    expect((await lineOf(1027))?.id).toBe(id)
  })

  // Воронки роли (тикет crm-build/33): все права ещё не администратор, а журнал воронку не открывает.
  it('роль с закрытой воронкой сделки не видит ни строки, ни записи о закрытии; администратору открыты все', async () => {
    const alpi = projectOf(base, 'alpi')
    await make(1039, 'notes')
    await go('franch', 1039)
    const id = await lineIdOf(1039)
    const copy = await h.owner
      .selectFrom('deal')
      .select(['id', 'pipeline_id'])
      .where('id', '=', await idOf(base, 'alpi', 'deal', 1039))
      .executeTakeFirstOrThrow()
    const other = await h.owner
      .insertInto('pipeline')
      .values({ project_id: alpi, code: 'inshi', name: 'Інша', position: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const member = async (pipelines: string[]) => {
      const user = await h.signIn()
      const role = await createRole(h, alpi, { ...fullPermissions(), pipelines })
      await h.owner
        .insertInto('project_member')
        .values({ project_id: alpi, user_id: user.id, role_id: role })
        .execute()
      return user
    }
    const closed = await member([other.id])
    const open = await member([copy.pipeline_id])
    for (const user of [closed, open]) {
      expect((await issues(user, 'alpi')).status).toBe(403)
      expect((await close(user, 'alpi', id)).status).toBe(403)
    }
    expect((await close(admin, 'alpi', id)).status).toBe(204)
    const journal = async (user: SignedInUser) => {
      const path = '/audit?action=pipedrive_issue.closed&limit=100'
      const res = await user.call(app, 'GET', path, { project: alpi })
      expect(res.status).toBe(200)
      return ((await res.json()) as AuditPage).items.filter((item) => item.entityId === copy.id)
    }
    expect(await journal(closed)).toEqual([])
    expect(await journal(open)).toHaveLength(1)
    expect(await journal(admin)).toHaveLength(1)
  })
})

describe('прежнюю копию восстановили из корзины', () => {
  // Последний: сделка меняется в Pipedrive позже часов базы, и курсор опроса уходит вперёд.
  it('записи снова видны; Pipedrive новой сделки не заводит, а следующая правка убирает копию опять', async () => {
    await make(1029, 'notes')
    await go('franch', 1029)
    const copy = await idOf(base, 'alpi', 'deal', 1029)
    const there = await idOf(base, 'franch', 'deal', 1029)
    await unmirrored('POST', `/v1/deals/${copy}/restore`)
    expect(await lineOf(1029)).toBeUndefined()
    const res = await admin.call(app, 'GET', `/v1/deals/${copy}/notes`, {
      project: projectOf(base, 'alpi'),
    })
    const { data } = (await res.json()) as { data: NoteView[] }
    expect(data.filter((note) => note.text.includes(SECRET))).toHaveLength(2)

    // Зеркало включили снова: живых копий две, третьей нет.
    await again()
    expect(await living(1029)).toEqual(['alpi', 'franch'])
    expect(await idOf(base, 'alpi', 'deal', 1029)).toBe(copy)
    expect(await idOf(base, 'franch', 'deal', 1029)).toBe(there)

    const later = new Date(Date.now() + 60 * 60_000).toISOString()
    base.fake.change('deals', 1029, { title: 'Нова назва', update_time: later })
    await again()
    expect(await living(1029)).toEqual(['franch'])
    expect((await lineOf(1029))?.left).toEqual({ ...NOTHING, notes: 2 })
  })
})
