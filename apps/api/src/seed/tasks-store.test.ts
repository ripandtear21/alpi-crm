import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runSeed, type SeedDeps } from '../cli/seed.ts'
import { STARTER_TASK_TYPES } from '../task-types/starter.ts'
import { type ApiHarness, ORIGIN, startApiHarness } from '../testing/api-harness.ts'
import { SEED_SOURCE } from './store.ts'

// Задачи pnpm seed в базе (тикет crm-tasks/12): запись, повторный запуск без дублей и --reset,
// который удаляет только задачи seed — задачи, поставленные руками, и их сделка, контакт и
// проект остаются.

const SCALE = ['--scale', '0.05']
const SLOW = 240_000

describe('задачи pnpm seed', () => {
  let h: ApiHarness
  let deps: SeedDeps
  const silent = { log: () => {}, error: () => {} }

  beforeAll(async () => {
    h = await startApiHarness('alpi_seed_tasks_test')
    const dir = await mkdtemp(path.join(tmpdir(), 'alpi-seed-tasks-'))
    deps = {
      serviceDb: h.owner,
      databaseUrl: h.appUrl,
      appDatabaseUrl: h.appUrl,
      auth: h.auth,
      authUrl: ORIGIN,
      env: { NODE_ENV: 'test' },
      credentialsFile: path.join(dir, 'creds.json'),
      out: silent,
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function projectId(code: string): Promise<string> {
    const row = await h.owner
      .selectFrom('project')
      .select('id')
      .where('code', '=', code)
      .executeTakeFirst()
    if (!row) throw new Error(`нет проекта ${code}`)
    return row.id
  }

  /** Задачи и люди задач по проектам; помеченные ссылкой seed — отдельно. */
  async function taskCounts() {
    const { rows } = await sql<{ tasks: number; people: number; marked: number; links: number }>`
      select
        (select count(*)::int from task) as tasks,
        (select count(*)::int from task_contact) as people,
        (select count(*)::int from task t where exists (
          select 1 from external_link l where l.source = ${SEED_SOURCE} and l.entity_type = 'task'
            and l.entity_id = t.id::text and l.project_id = t.project_id
        )) as marked,
        (select count(*)::int from external_link where source = ${SEED_SOURCE} and entity_type = 'task') as links
    `.execute(h.owner)
    return rows[0]
  }

  it(
    'seed пишет помеченные задачи стартовых типов; повторный запуск задачи не дублирует',
    async () => {
      expect(await runSeed(deps, SCALE)).toBe(0)
      const first = await taskCounts()
      expect(first?.tasks).toBeGreaterThan(50)
      expect(first?.people).toBeGreaterThan(0)
      // Все задачи — от seed, каждая помечена ровно одной ссылкой.
      expect(first?.marked).toBe(first?.tasks)
      expect(first?.links).toBe(first?.tasks)

      for (const code of ['alpi', 'franch']) {
        const pid = await projectId(code)
        const types = await h.owner
          .selectFrom('task_type')
          .select('name')
          .where('project_id', '=', pid)
          .orderBy('sort')
          .execute()
        expect(types.map((t) => t.name)).toEqual(STARTER_TASK_TYPES.map((t) => t.name))
        const { rows } = await sql<{ open: number; done: number }>`
          select count(*) filter (where done_at is null)::int as open,
            count(*) filter (where done_at is not null and result is not null)::int as done
          from task where project_id = ${pid}
        `.execute(h.owner)
        expect(rows[0]?.open).toBeGreaterThan(0)
        expect(rows[0]?.done).toBeGreaterThan(0)
      }

      // У seed.manager02 — задача через 20 минут, со временем, к сделке.
      const soon = await sql<{ email: string; start_time: string | null; deal_id: string | null }>`
        select u.email, t.start_time::text, t.deal_id from task t
        join external_link l on l.entity_id = t.id::text and l.entity_type = 'task'
          and l.source = ${SEED_SOURCE}
        join "user" u on u.id = t.owner_id
        where l.external_id = 'task-focus-soon'
      `.execute(h.owner)
      expect(soon.rows).toHaveLength(1)
      expect(soon.rows[0]?.email).toBe('seed.manager02@example.com')
      expect(soon.rows[0]?.start_time).not.toBeNull()

      expect(await runSeed(deps, SCALE)).toBe(0)
      expect(await taskCounts()).toEqual(first)
    },
    SLOW,
  )

  it(
    '--reset удаляет только задачи seed: ручные задачи, их сделка, контакт, организация и проекты остаются',
    async () => {
      const alpi = await projectId('alpi')
      const franch = await projectId('franch')
      const seeded = (project: string, table: 'deal' | 'contact' | 'organization', key: string) =>
        sql<{ id: string }>`
          select entity_id as id from external_link
          where project_id = ${project} and source = ${SEED_SOURCE} and entity_type = ${table}
            and external_id like ${key}
          order by external_id limit 1
        `
          .execute(h.owner)
          .then((r) => r.rows[0]?.id)
      const deal = await seeded(alpi, 'deal', 'deal-%')
      // Контакт, которого не держит ничего, кроме ручной задачи: не контакт сделки выше и не
      // участник слияний — иначе сброс оставил бы его и без задачи.
      const contact = await sql<{ id: string }>`
        select c.id from contact c
        join external_link l on l.entity_id = c.id::text and l.project_id = c.project_id
          and l.source = ${SEED_SOURCE} and l.entity_type = 'contact'
        where c.project_id = ${alpi} and l.external_id like 'contact-%'
          and c.merged_into_id is null
          and not exists (select 1 from contact h where h.merged_into_id = c.id)
          and not exists (select 1 from merge_record m where c.id in (m.survivor_id, m.merged_id))
          and not exists (
            select 1 from deal d where (d.primary_contact_id = c.id or exists (
              select 1 from deal_participant p where p.deal_id = d.id and p.contact_id = c.id
            )) and (d.id = ${deal ?? null} or d.merged_into_id is not null
              or exists (select 1 from deal h where h.merged_into_id = d.id))
          )
        order by l.external_id desc limit 1
      `
        .execute(h.owner)
        .then((r) => r.rows[0]?.id)
      const organization = await seeded(franch, 'organization', 'org-%')
      if (!deal || !contact || !organization)
        throw new Error('нет сделки, контакта или организации seed')
      // seed.manager03 — участник обоих проектов.
      const owner = await h.owner
        .selectFrom('user')
        .select('id')
        .where('email', '=', 'seed.manager03@example.com')
        .executeTakeFirstOrThrow()
      const typeOf = (project: string) =>
        h.owner
          .selectFrom('task_type')
          .select('id')
          .where('project_id', '=', project)
          .executeTakeFirstOrThrow()
          .then((t) => t.id)
      const handTask = async (
        project: string,
        subject: string,
        links: { deal_id?: string; organization_id?: string },
      ) => ({
        project_id: project,
        type_id: await typeOf(project),
        subject,
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: owner.id,
        created_by: owner.id,
        ...links,
      })
      const hand = await h.owner
        .insertInto('task')
        .values([
          await handTask(alpi, 'Ручна задача угоди', { deal_id: deal }),
          await handTask(alpi, 'Ручна задача контакту', {}),
          await handTask(franch, 'Ручна задача організації', { organization_id: organization }),
        ])
        .returning('id')
        .execute()
      const [onDeal, onContact, onOrganization] = hand.map((r) => r.id)
      if (!onDeal || !onContact || !onOrganization) throw new Error('ручные задачи не созданы')
      await h.owner
        .insertInto('task_contact')
        .values({ project_id: alpi, task_id: onContact, contact_id: contact })
        .execute()

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      expect(await taskCounts()).toEqual({ tasks: 3, people: 1, marked: 0, links: 0 })
      const tasks = await h.owner
        .selectFrom('task')
        .select(['id', 'deal_id', 'organization_id'])
        .execute()
      expect(new Set(tasks.map((t) => t.id))).toEqual(new Set([onDeal, onContact, onOrganization]))
      // Сделка, контакт и организация seed, к которым руками поставили задачу, остались — и
      // проекты с ручными задачами тоже.
      expect(tasks.find((t) => t.id === onDeal)?.deal_id).toBe(deal)
      expect(tasks.find((t) => t.id === onOrganization)?.organization_id).toBe(organization)
      const people = await h.owner.selectFrom('task_contact').select('contact_id').execute()
      expect(people.map((p) => p.contact_id)).toEqual([contact])
      expect(await projectId('alpi')).toBe(alpi)
      expect(await projectId('franch')).toBe(franch)
    },
    SLOW,
  )

  it(
    '--reset: проект, где руками поставили задачу без сделки, контакта и организации, остаётся; задача seed с приложенным руками файлом — тоже',
    async () => {
      await h.owner.deleteFrom('project').execute()
      expect(await runSeed(deps, SCALE)).toBe(0)
      const franch = await projectId('franch')
      const owner = await h.owner
        .selectFrom('user')
        .select('id')
        .where('email', '=', 'seed.manager03@example.com')
        .executeTakeFirstOrThrow()
      const type = await h.owner
        .selectFrom('task_type')
        .select('id')
        .where('project_id', '=', franch)
        .executeTakeFirstOrThrow()
      const hand = await h.owner
        .insertInto('task')
        .values({
          project_id: franch,
          type_id: type.id,
          subject: 'Ручна задача без прив’язок',
          start_date: '2026-12-10',
          end_date: '2026-12-10',
          owner_id: owner.id,
          created_by: owner.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const withFile = await h.owner
        .selectFrom('task')
        .select('id')
        .where('project_id', '=', franch)
        .where('id', '!=', hand.id)
        .orderBy('id')
        .executeTakeFirstOrThrow()
      await sql`
        insert into file (id, project_id, task_id, name, external_url, author_id)
        values (gen_random_uuid(), ${franch}::uuid, ${withFile.id}::uuid, 'Програма',
          'https://files.example.com/a', ${owner.id})
      `.execute(h.owner)

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      const tasks = await h.owner.selectFrom('task').select(['id', 'project_id']).execute()
      expect(new Set(tasks.map((t) => t.id))).toEqual(new Set([hand.id, withFile.id]))
      expect(tasks.every((t) => t.project_id === franch)).toBe(true)
      expect(await h.owner.selectFrom('file').select('task_id').execute()).toEqual([
        { task_id: withFile.id },
      ])
      expect(await projectId('franch')).toBe(franch)
      const alpi = await h.owner
        .selectFrom('project')
        .select('id')
        .where('code', '=', 'alpi')
        .executeTakeFirst()
      expect(alpi).toBeUndefined()
    },
    SLOW,
  )

  it(
    '--reset: проект seed со своим типом задачи (не из стартового набора) остаётся',
    async () => {
      await h.owner.deleteFrom('project').execute()
      expect(await runSeed(deps, SCALE)).toBe(0)
      const franch = await projectId('franch')
      await h.owner
        .insertInto('task_type')
        .values({ project_id: franch, name: 'Тест', icon: 'task', sort: 100 })
        .execute()

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      expect(await projectId('franch')).toBe(franch)
      const types = await h.owner
        .selectFrom('task_type')
        .select('name')
        .where('project_id', '=', franch)
        .execute()
      expect(types.map((t) => t.name)).toContain('Тест')
      // Задач seed в оставшемся проекте нет.
      expect(await taskCounts()).toEqual({ tasks: 0, people: 0, marked: 0, links: 0 })
    },
    SLOW,
  )

  it(
    '--reset: тестовый ключ API seed, которым поставили задачу, остаётся вместе с задачей',
    async () => {
      await h.owner.deleteFrom('project').execute()
      expect(await runSeed(deps, SCALE)).toBe(0)
      const alpi = await projectId('alpi')
      const key = await h.owner
        .selectFrom('external_link')
        .select('entity_id as id')
        .where('project_id', '=', alpi)
        .where('source', '=', SEED_SOURCE)
        .where('entity_type', '=', 'api_key')
        .executeTakeFirstOrThrow()
      const owner = await h.owner
        .selectFrom('user')
        .select('id')
        .where('email', '=', 'seed.manager03@example.com')
        .executeTakeFirstOrThrow()
      const type = await h.owner
        .selectFrom('task_type')
        .select('id')
        .where('project_id', '=', alpi)
        .executeTakeFirstOrThrow()
      // Задачу поставила автоматизация тестовым ключом: автор — ключ, не пользователь.
      const byKey = await h.owner
        .insertInto('task')
        .values({
          project_id: alpi,
          type_id: type.id,
          subject: 'Задача від ключа',
          start_date: '2026-12-10',
          end_date: '2026-12-10',
          owner_id: owner.id,
          created_by: null,
          api_key_id: key.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      const tasks = await h.owner.selectFrom('task').select(['id', 'api_key_id']).execute()
      expect(tasks).toEqual([{ id: byKey.id, api_key_id: key.id }])
      const keys = await h.owner
        .selectFrom('api_key')
        .select('id')
        .where('id', '=', key.id)
        .execute()
      expect(keys).toHaveLength(1)
      expect(await projectId('alpi')).toBe(alpi)
    },
    SLOW,
  )
})
