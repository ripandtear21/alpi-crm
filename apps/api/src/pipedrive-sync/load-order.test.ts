import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { type LoadResult, loadFailures, runLoad } from './load.ts'
import { deal, LOAD_TOKEN } from './load-fake.ts'
import { setRoute } from './routes.ts'
import { lead } from './sync-fake.ts'
import { type FakePipedrive, fakePipedrive } from './testing/fake-pipedrive.ts'
import { openIssueLines, recordSets } from './testing/record-sets.ts'

// Порядок записи первичной загрузки (тикет crm-pipedrive-sync/31): причина ошибки ушла между
// обрывом и продолжением — и в CRM те же сделки, задачи и заметки с теми же связями, что у
// загрузки, где этой ошибки не было и которая не прерывалась. Перебор всех точек обрыва —
// load-crash-*.test.ts; здесь каждая пара «кто первый, того и место» — своим тестом.

const NOW = new Date('2026-12-14T09:00:00Z')
const T3 = '2025-05-03T10:45:00Z'
const LEADS = ['5f1d2c3b-0a1b-4c2d-8e3f-000000000001', '5f1d2c3b-0a1b-4c2d-8e3f-000000000002']

type Raw = Record<string, unknown>
type State = FakePipedrive['state']

interface Base {
  owner: Kysely<Database>
  app: Kysely<Database>
  archive: string
  projects: { code: string; id: string }[]
  fake: FakePipedrive
}

let testDb: TestDatabase
let admin: Kysely<Database>
const password = randomBytes(16).toString('hex')
const opened: Base[] = []

const baseUrl = (name: string, app = false) => {
  const url = new URL(testDb.connectionString)
  url.pathname = `/${name}`
  if (app) Object.assign(url, { username: 'order_app', password })
  return url.href
}

beforeAll(async () => {
  testDb = await startTestDatabase()
  admin = createDb(testDb.connectionString)
  await sql`create database order_template`.execute(admin)
  const owner = createDb(baseUrl('order_template'))
  try {
    await migrateToLatest(owner)
    await sql`create role order_app login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    await owner
      .insertInto('project')
      .values([
        { code: 'alpi', name: 'ALPI' },
        { code: 'franch', name: 'Франч' },
      ])
      .execute()
    await setRoute(owner, { pipedrivePipelineId: 1, projectCode: 'alpi' })
    await setRoute(owner, { pipedrivePipelineId: 2, projectCode: 'franch' })
  } finally {
    await owner.destroy()
  }
})

afterAll(async () => {
  for (const base of opened) {
    await base.app.destroy()
    await base.owner.destroy()
    rmSync(base.archive, { recursive: true, force: true })
  }
  await admin?.destroy()
  await testDb?.stop()
})

/** Своя база и своя выгрузка: 50 сделок, их контакты, задачи и заметки (load-fake.ts) и `change`. */
async function openBase(name: string, change: (state: State) => void): Promise<Base> {
  await sql`create database ${sql.id(name)} template order_template`.execute(admin)
  const owner = createDb(baseUrl(name))
  const fake = fakePipedrive()
  fake.state.leads.clear()
  change(fake.state)
  const base = {
    owner,
    app: createDb(baseUrl(name, true)),
    archive: mkdtempSync(join(tmpdir(), 'pipedrive-order-')),
    projects: await owner.selectFrom('project').select(['id', 'code']).execute(),
    fake,
  }
  opened.push(base)
  return base
}

/** Загрузка; null — оборвалась (stopAt). */
async function load(
  base: Base,
  extra: Partial<Parameters<typeof runLoad>[0]> = {},
): Promise<LoadResult | null> {
  try {
    return await runLoad({
      db: base.app,
      serviceDb: base.owner,
      client: createPipedriveClient({
        token: LOAD_TOKEN,
        fetch: base.fake.fetch,
        sleep: async () => {},
        now: () => NOW.getTime(),
      }),
      archiveRoot: base.archive,
      projects: base.projects,
      dryRun: false,
      secret: LOAD_TOKEN,
      now: () => NOW,
      log: () => {},
      placeStep: 1,
      ...extra,
    })
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('обрыв теста')) throw error
    return null
  }
}

/** Загрузка обрывается перед ссылкой `type` № `id`; возвращает «дальше не обрывать». */
async function stopAt(base: Base, type: string, id: number | string) {
  await sql`
    create function test_stop() returns trigger language plpgsql as $$
    begin
      if new.entity_type = ${sql.lit(type)} and new.external_id = ${sql.lit(String(id))} then
        raise exception 'обрыв теста';
      end if;
      return new;
    end $$
  `.execute(base.owner)
  await sql`
    create trigger test_stop before insert on external_link
      for each row execute function test_stop()
  `.execute(base.owner)
  return async () => {
    await sql`drop trigger test_stop on external_link`.execute(base.owner)
    await sql`drop function test_stop()`.execute(base.owner)
  }
}

/** Запись, которую база не принимает, — ошибка этой записи; возвращает «причина ушла». */
async function reject(base: Base, type: string, id: number) {
  const table = type === 'user' ? 'user' : 'external_link'
  const check =
    type === 'user'
      ? sql`email <> ${sql.lit(`user${id}@example.test`)}`
      : sql`entity_type <> ${sql.lit(type)} or external_id <> ${sql.lit(String(id))}`
  await sql`alter table ${sql.table(table)} add constraint test_reject check (${check})`.execute(
    base.owner,
  )
  return () => sql`alter table ${sql.table(table)} drop constraint test_reject`.execute(base.owner)
}

/** Записи CRM, проблемы и строки команды об ошибках после законченной загрузки. */
async function outcome(base: Base, result: LoadResult | null) {
  if (!result) throw new Error('загрузка не закончилась')
  return {
    records: await recordSets(base.owner),
    issues: (await openIssueLines(base.owner)).filter((line) => !line.includes(' NEW_USER')),
    failures: loadFailures(result),
  }
}

/**
 * Одна выгрузка — две загрузки: без обрыва и ошибок, и с ошибкой записи `failing` и обрывом перед
 * `stop`, причина которых к продолжению ушла.
 */
async function bothWays(
  name: string,
  change: (state: State) => void,
  failing: [string, number],
  stop: [string, number | string],
) {
  const whole = await openBase(`${name}_whole`, change)
  const expected = await outcome(whole, await load(whole))
  const torn = await openBase(`${name}_torn`, change)
  const heal = await reject(torn, ...failing)
  const goOn = await stopAt(torn, ...stop)
  expect(await load(torn), 'обрыва не было').toBeNull()
  await goOn()
  await heal()
  return { expected, actual: await outcome(torn, await load(torn)) }
}

const edit = (map: Map<number, Raw>, id: number, extra: Raw) =>
  map.set(id, { ...map.get(id), id, ...extra })

describe('обрыв не меняет того, кто занял место', () => {
  it('лид не занимает место сделки, которая ждала их общий контакт', async () => {
    const { expected, actual } = await bothWays(
      'lead_deal',
      (state) => {
        for (const [i, id] of LEADS.entries()) {
          state.leads.set(id, lead(id, { person_id: i === 0 ? 932 : 905 }))
        }
      },
      ['contact', 905],
      ['lead', LEADS[0] ?? ''],
    )
    expect(expected.records.join('\n')).toMatch(/deal 1005 \| open/)
    expect(actual).toEqual(expected)
  })

  it('записи ответственного, который записался только после обрыва, дописываются', async () => {
    const { expected, actual } = await bothWays(
      'late_owner',
      (state) => {
        state.users.push({
          id: 605,
          name: 'Пізній',
          email: 'user605@example.test',
          active_flag: true,
        })
        edit(state.organizations as Map<number, Raw>, 804, { owner_id: 605 })
        edit(state.persons, 909, { owner_id: 605 })
        edit(state.deals, 1011, { owner_id: 605 })
        edit(state.activities, 3012, { owner_id: 605 })
        edit(state.notes, 4007, { user_id: 605 })
      },
      ['user', 605],
      ['note', 4013],
    )
    for (const id of ['deal 1009', 'deal 1011', 'task 3012', 'note 4007']) {
      expect(expected.records.join('\n')).toContain(id)
    }
    expect(actual).toEqual(expected)
  })

  // Организация и контакт — в одном проекте; в разных заметку переносит туда же, а копия на
  // организации уходит в корзину (как у любой перенесённой заметки).
  it('заметка контакта не остаётся на организации, когда контакт записался после обрыва', async () => {
    const { expected, actual } = await bothWays(
      'late_contact',
      (state) => {
        edit(state.notes, 4011, { person_id: 911, org_id: 801 })
      },
      ['contact', 911],
      ['note', 4013],
    )
    expect(expected.records).toContain('alpi | note 4011 | контакт: contact 911')
    expect(actual).toEqual(expected)
  })

  it('две открытые сделки контакта: ошибка ранней ушла после обрыва — итог тот же', async () => {
    const { expected, actual } = await bothWays(
      'two_open',
      (state) => {
        state.deals.set(1051, deal(51, { person_id: 911, status: 'open', lost_time: null }))
        edit(state.deals, 1051, { update_time: T3, close_time: null, lost_reason: null })
      },
      ['deal', 1011],
      ['task', 3018],
    )
    expect(actual).toEqual(expected)
  })
})

describe('порядок сделок в списке не решает, какая из двух открытых попадёт в CRM', () => {
  it.each([
    ['ранняя раньше', [1011, 1051]],
    ['поздняя раньше', [1051, 1011]],
  ] as const)(
    '%s: записана последняя изменённая, другой нет, её проблема блокирует',
    async (name, order) => {
      const base = await openBase(name === 'ранняя раньше' ? 'order_a' : 'order_b', (state) => {
        const pair: Record<number, Raw> = {
          1011: { ...state.deals.get(1011) },
          1051: {
            ...deal(51, { person_id: 911, status: 'open', lost_time: null, close_time: null }),
            lost_reason: null,
            update_time: T3,
          },
        }
        for (const id of [1011, 1051]) state.deals.delete(id)
        for (const id of order) state.deals.set(id, pair[id] ?? {})
      })
      const { records, issues, failures } = await outcome(base, await load(base))
      const text = records.join('\n')
      expect(text).toContain('deal 1051 | open | контакт: contact 911')
      expect(text).not.toContain('deal 1011')
      expect(text).not.toContain('task 3011')
      expect(issues).toContain('deal 1011 OPEN_DEAL_CONFLICT блокирует')
      expect(failures.join('\n')).toContain('1011')
    },
  )
})
