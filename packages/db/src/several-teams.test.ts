import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Сотрудник в нескольких командах (тикет crm-build/30, миграция 0082_several_teams): прежний состав
// переходит без потерь, отключённые тоже; правила тимлида держит база; чужого проекта в составе не
// бывает; откат возвращает столбец, а с двумя командами у кого-то отказывает и ничего не меняет.
// Имена — выдуманные.

const BEFORE = '0080_deal_created_at_editable'
const MIGRATION = '0082_several_teams'
const PEOPLE = ['admin', 'lead', 'manager', 'gone', 'loner']

describe('несколько команд у сотрудника (0082_several_teams)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  /** Проект → его команды: «Північ» и «Південь» (без тимлида). */
  const projects: Record<'a' | 'b', { id: string; north: string; south: string }> = {
    a: { id: '', north: '', south: '' },
    b: { id: '', north: '', south: '' },
  }

  const up = () => createMigrator(db).migrateTo(MIGRATION)
  const down = () => createMigrator(db).migrateTo(BEFORE)

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    expect((await down()).error).toBeUndefined()
    await db
      .insertInto('user')
      .values(PEOPLE.map((id) => ({ id, name: `Вигаданий ${id}`, email: `${id}@example.com` })))
      .execute()
    for (const [code, project] of Object.entries(projects)) {
      project.id = (await createProject(db, { code, name: `Проєкт ${code}` })).id
      for (const user of PEOPLE) {
        await sql`
          insert into project_member (project_id, user_id, role_id) values (${project.id}, ${user},
            (select id from role where project_id = ${project.id}
              and is_admin = ${user === 'admin'} order by name limit 1))`.execute(db)
      }
      await db.transaction().execute(async (trx) => {
        const add = async (name: string, lead: string | null) =>
          (
            await trx
              .insertInto('team')
              .values({ project_id: project.id, name, lead_user_id: lead })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id
        project.north = await add('Північ', 'lead')
        project.south = await add('Південь', null)
        await sql`update project_member set team_id = ${project.north}
          where project_id = ${project.id} and user_id in ('lead', 'manager')`.execute(trx)
        await sql`update project_member set team_id = ${project.south}, disabled_at = now()
          where project_id = ${project.id} and user_id = 'gone'`.execute(trx)
      })
    }
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  const oldTeams = async () =>
    (
      await sql<{ project_id: string; user_id: string; team_id: string | null }>`
        select project_id, user_id, team_id from project_member order by project_id, user_id`.execute(
        db,
      )
    ).rows
  const teams = async () =>
    (
      await db
        .selectFrom('team_member')
        .select(['project_id', 'team_id', 'user_id'])
        .orderBy('user_id')
        .orderBy('team_id')
        .execute()
    ).map((row) => [row.project_id, row.team_id, row.user_id])
  /** Запрос ролью приложения в контексте проекта. */
  const asApp = <T>(project: string, fn: (trx: Kysely<Database>) => Promise<T>) =>
    withProject(db, project, async (trx) => {
      await sql`set local role alpi_app`.execute(trx)
      return fn(trx)
    })
  const join = (on: Kysely<Database>, project: string, team: string, user: string) =>
    on
      .insertInto('team_member')
      .values({ project_id: project, team_id: team, user_id: user })
      .execute()

  it('вперёд: каждый остаётся в своей команде, отключённый тоже; откат и снова вперёд — то же', async () => {
    const before = await oldTeams()
    const leads = await db.selectFrom('team').select(['id', 'lead_user_id']).orderBy('id').execute()
    expect((await up()).error).toBeUndefined()
    const moved = await teams()
    const { a, b } = projects
    expect(moved).toHaveLength(6)
    expect(moved).toEqual(
      expect.arrayContaining(
        [a, b].flatMap(({ id, north, south }) => [
          [id, north, 'lead'],
          [id, north, 'manager'],
          [id, south, 'gone'],
        ]),
      ),
    )
    expect(
      await db.selectFrom('team').select(['id', 'lead_user_id']).orderBy('id').execute(),
    ).toEqual(leads)

    // У каждого не больше одной команды — откат возвращает столбец как был, с прежними правилами.
    expect((await down()).error).toBeUndefined()
    expect(await oldTeams()).toEqual(before)
    await expect(
      sql`update project_member set team_id = null where user_id = 'lead'`.execute(db),
    ).rejects.toMatchObject({ code: '23503', constraint: 'team_lead_in_team' })
    await expect(
      sql`update team set lead_user_id = 'lead' where id = ${a.south}`.execute(db),
    ).rejects.toMatchObject({ code: '23505', constraint: 'team_project_id_lead_user_id_key' })
    expect((await up()).error).toBeUndefined()
    expect(await teams()).toEqual(moved)
  })

  it('тимлид: две команды, только из своих участников; из своей команды не выходит; отключили — обе без тимлида', async () => {
    const { a, b } = projects
    // Тимлид — не участник команды: отказ при фиксации.
    const lead = (on: Kysely<Database>) =>
      on.updateTable('team').set({ lead_user_id: 'lead' }).where('id', '=', a.south).execute()
    await expect(asApp(a.id, lead)).rejects.toMatchObject({
      code: '23503',
      constraint: 'team_lead_in_team',
    })
    await asApp(a.id, async (trx) => {
      await join(trx, a.id, a.south, 'lead')
      await lead(trx)
    })
    for (const team of [a.north, a.south]) {
      await expect(
        asApp(a.id, (trx) =>
          trx
            .deleteFrom('team_member')
            .where('team_id', '=', team)
            .where('user_id', '=', 'lead')
            .execute(),
        ),
      ).rejects.toMatchObject({ code: '23503', constraint: 'team_lead_in_team' })
    }
    // Отключённый — не тимлид, хотя и участник.
    await expect(
      asApp(a.id, (trx) =>
        trx.updateTable('team').set({ lead_user_id: 'gone' }).where('id', '=', a.south).execute(),
      ),
    ).rejects.toMatchObject({ code: 'TM001' })

    const setLead = (disabled: boolean) =>
      sql`update project_member set disabled_at = ${disabled ? sql`now()` : null}
        where project_id = ${a.id} and user_id = 'lead'`.execute(db)
    await setLead(true)
    const led = await db
      .selectFrom('team')
      .select(['project_id', 'lead_user_id'])
      .where('lead_user_id', 'is not', null)
      .execute()
    // Во втором проекте он по-прежнему тимлид.
    expect(led).toEqual([{ project_id: b.id, lead_user_id: 'lead' }])
    expect((await teams()).filter(([p, , u]) => p === a.id && u === 'lead')).toHaveLength(2)
    await setLead(false)
    await db
      .updateTable('team')
      .set({ lead_user_id: 'lead' })
      .where('project_id', '=', a.id)
      .execute()
  })

  it('откат: кто-то в двух командах или ведёт две — отказ с их числом, данные прежние', async () => {
    const { a, b } = projects
    await join(db, b.id, b.south, 'manager')
    const before = await teams()
    const error = String((await down()).error)
    expect(error).toContain('в нескольких командах состоят — 2')
    expect(error).toContain('ведут несколько команд — 1')
    expect(await teams()).toEqual(before)

    // Остаётся один человек в двух командах — всё ещё отказ.
    await db.updateTable('team').set({ lead_user_id: null }).where('id', '=', a.south).execute()
    await db
      .deleteFrom('team_member')
      .where('team_id', '=', a.south)
      .where('user_id', '=', 'lead')
      .execute()
    expect(String((await down()).error)).toContain(
      'в нескольких командах состоят — 1, ведут несколько команд — 0',
    )
  })

  it('роль приложения: состав виден и меняется только в своём проекте; дважды в одну команду не войти', async () => {
    const { a, b } = projects
    for (const { id } of [a, b]) {
      const rows = await asApp(id, (trx) => trx.selectFrom('team_member').selectAll().execute())
      expect(rows.length).toBeGreaterThan(0)
      expect(new Set(rows.map((row) => row.project_id))).toEqual(new Set([id]))
    }
    await expect(asApp(a.id, (trx) => join(trx, b.id, b.south, 'loner'))).rejects.toThrow(
      /row-level security/,
    )
    await expect(asApp(a.id, (trx) => join(trx, a.id, b.south, 'loner'))).rejects.toMatchObject({
      constraint: 'team_member_team_fkey',
    })
    await expect(asApp(a.id, (trx) => join(trx, a.id, a.south, 'stranger'))).rejects.toMatchObject({
      constraint: 'team_member_member_fkey',
    })
    const before = await teams()
    await asApp(a.id, (trx) =>
      trx.deleteFrom('team_member').where('team_id', '=', b.south).execute(),
    )
    expect(await teams()).toEqual(before)
    await expect(asApp(a.id, (trx) => join(trx, a.id, a.north, 'manager'))).rejects.toMatchObject({
      code: '23505',
    })
    // Менять строку состава роли приложения незачем: добавить и убрать.
    await expect(
      asApp(a.id, (trx) => trx.updateTable('team_member').set({ team_id: a.south }).execute()),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('удалили команду — люди остаются в другой', async () => {
    const { b } = projects
    await asApp(b.id, (trx) => trx.deleteFrom('team').where('id', '=', b.north).execute())
    expect((await teams()).filter(([p]) => p === b.id)).toEqual([
      [b.id, b.south, 'gone'],
      [b.id, b.south, 'manager'],
    ])
    expect(
      await db
        .selectFrom('project_member')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('project_id', '=', b.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ n: String(PEOPLE.length) })
  })
})
