import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Просмотры вебинара у клиента (тикет crm-intake/17, миграция 0083_webinar_views_of_contact):
// прежние просмотры переезжают из регистраций; строки видны и меняются только в своём проекте;
// удаление контакта стирает и непривязанные просмотры с его номером; откат. Данные — выдуманные.

const MIGRATION = '0083_webinar_views_of_contact'
const APP_USER = 'alpi_test_webinar_views_of_contact'

interface TestProject {
  id: string
  source: string
  second: string
  contact: string
  deal: string
}

describe('просмотры вебинара у клиента (0083_webinar_views_of_contact)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  const projects: TestProject[] = []
  const project = (i: number) => projects[i] as TestProject
  let counter = 0

  const inside = <T>(i: number, run: (trx: Kysely<Database>) => Promise<T>) =>
    withProject(app, project(i).id, run)

  async function insertRegistration(i: number, values: Record<string, unknown> = {}) {
    const { id } = await owner
      .insertInto('registration')
      .values({
        project_id: project(i).id,
        intake_source_id: project(i).source,
        event_id: `reg-${++counter}`,
        contact_id: project(i).contact,
        deal_id: project(i).deal,
        webinar: 'Продажі',
        ...values,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Контакт с номером `phoneKey` и email. */
  async function insertContact(i: number, phoneKey: string, email: string) {
    const projectId = project(i).id
    const { id } = await owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: 'Вигаданий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await sql`
      insert into contact_phone (project_id, contact_id, phone, phone_key)
      values (${projectId}, ${id}, ${phoneKey}, ${phoneKey})
    `.execute(owner)
    await sql`
      insert into contact_email (project_id, contact_id, email) values (${projectId}, ${id}, ${email})
    `.execute(owner)
    return id
  }

  const insertView = (trx: Kysely<Database>, i: number, values: Record<string, unknown>) =>
    trx
      .insertInto('webinar_view')
      .values({
        project_id: project(i).id,
        intake_source_id: project(i).source,
        webinar: 'Продажі',
        ...values,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
    await owner
      .insertInto('user')
      .values({ id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' })
      .execute()
    for (const [i, code] of ['views-a', 'views-b'].entries()) {
      const { id } = await createProject(owner, { code, name: `Проєкт ${code}` })
      const { id: pipeline } = await owner
        .insertInto('pipeline')
        .values({ project_id: id, code: 'p', name: 'Воронка', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { id: stage } = await owner
        .insertInto('stage')
        .values({ project_id: id, pipeline_id: pipeline, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const sources: string[] = []
      for (const n of [1, 2]) {
        const source = await owner
          .insertInto('intake_source')
          .values({
            project_id: id,
            name: `Джерело ${n}`,
            pipeline_id: pipeline,
            key_hash: String(i * 2 + n).repeat(64),
            key_prefix: 'alpi_src_abc',
            created_by: 'author',
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        sources.push(source.id)
      }
      const { id: contact } = await owner
        .insertInto('contact')
        .values({ project_id: id, first_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { rows } = await sql<{ id: string }>`
        insert into deal (project_id, title, primary_contact_id, pipeline_id, stage_id, owner_id)
        values (${id}, 'Угода', ${contact}, ${pipeline}, ${stage}, null)
        returning id
      `.execute(owner)
      projects.push({
        id,
        source: sources[0] ?? '',
        second: sources[1] ?? '',
        contact,
        deal: rows[0]?.id ?? '',
      })
    }
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const views = async () =>
    (
      await sql<Record<string, unknown>>`
        select project_id, intake_source_id, event_id, contact_id, registration_id, webinar,
          started_at, finished_at, minutes, extra, created_at
        from webinar_view order by minutes nulls last
      `.execute(owner)
    ).rows

  const watched = {
    view_started_at: new Date('2026-11-01T10:00:00Z'),
    view_finished_at: new Date('2026-11-01T11:00:00Z'),
    view_minutes: 55,
    view_extra: JSON.stringify({ percent: 90 }),
    view_updated_at: new Date('2026-11-01T11:05:00Z'),
  }
  let withView: string

  it('вперёд: последний просмотр каждой регистрации — у её контакта, с источником и кодом события; без просмотра — ничего', async () => {
    withView = await insertRegistration(0, watched)
    await insertRegistration(0)
    // Просмотр без события в базе: источник — самой регистрации.
    const old = await insertRegistration(1, {
      view_minutes: 60,
      view_updated_at: new Date('2026-11-02T11:05:00Z'),
    })
    // Два просмотра одной регистрации: перенесён последний, от второго источника.
    for (const [event, at] of [
      ['view-1', '2026-11-01T10:30:00Z'],
      ['view-2', '2026-11-01T11:05:00Z'],
    ] as const) {
      await owner
        .insertInto('intake_event')
        .values({
          project_id: project(0).id,
          intake_source_id: event === 'view-2' ? project(0).second : project(0).source,
          kind: 'webinar_view',
          event_id: event,
          registration_id: withView,
          created_at: new Date(at),
        })
        .execute()
    }
    const was = await sql`select * from registration order by id`.execute(owner)
    expect((await createMigrator(owner).migrateTo(MIGRATION)).error).toBeUndefined()
    expect(await views()).toEqual([
      {
        project_id: project(0).id,
        intake_source_id: project(0).second,
        event_id: 'view-2',
        contact_id: project(0).contact,
        registration_id: withView,
        webinar: 'Продажі',
        started_at: watched.view_started_at,
        finished_at: watched.view_finished_at,
        minutes: 55,
        extra: { percent: 90 },
        created_at: watched.view_updated_at,
      },
      {
        project_id: project(1).id,
        intake_source_id: project(1).source,
        event_id: null,
        contact_id: project(1).contact,
        registration_id: old,
        webinar: 'Продажі',
        started_at: null,
        finished_at: null,
        minutes: 60,
        extra: {},
        created_at: new Date('2026-11-02T11:05:00Z'),
      },
    ])
    // Регистрации с их просмотром остались как были.
    expect((await sql`select * from registration order by id`.execute(owner)).rows).toEqual(
      was.rows,
    )
  })

  it('изоляция: просмотр виден, меняется и удаляется только в своём проекте; чужой контакт, источник и метка — отказ', async () => {
    const { id } = await inside(0, (trx) =>
      insertView(trx, 0, { phone: '0670000001', phone_key: '670000001' }),
    )
    const seen = (i: number) =>
      inside(i, (trx) => trx.selectFrom('webinar_view').select('id').where('id', '=', id).execute())
    expect(await seen(0)).toEqual([{ id }])
    expect(await seen(1)).toEqual([])
    const link = { contact_id: project(1).contact, phone: null, phone_key: null }
    const foreign = await inside(1, (trx) =>
      trx.updateTable('webinar_view').set(link).where('id', '=', id).executeTakeFirst(),
    )
    expect(foreign.numUpdatedRows).toBe(0n)
    const removed = await inside(1, (trx) =>
      trx.deleteFrom('webinar_view').where('id', '=', id).executeTakeFirst(),
    )
    expect(removed.numDeletedRows).toBe(0n)
    await expect(
      inside(0, (trx) => trx.updateTable('webinar_view').set(link).where('id', '=', id).execute()),
    ).rejects.toThrow(/webinar_view_.*fkey/)
    await expect(
      inside(1, (trx) =>
        insertView(trx, 1, { email_key: 'a@example.com', intake_source_id: project(0).source }),
      ),
    ).rejects.toThrow(/webinar_view_.*fkey/)
    await expect(
      inside(1, (trx) => insertView(trx, 0, { email_key: 'a@example.com' })),
    ).rejects.toThrow(/row-level security/)
    // Без метки проекта не видно ничего.
    expect(await app.selectFrom('webinar_view').select('id').execute()).toEqual([])
    await inside(0, (trx) => trx.deleteFrom('webinar_view').where('id', '=', id).execute())
  })

  it('права роли приложения: содержание просмотра не меняется; форма строки: у клиента нет ключей поиска, без клиента — есть чем искать', async () => {
    await expect(
      inside(0, (trx) =>
        trx
          .updateTable('webinar_view')
          .set({ webinar: 'Інший' } as never)
          .execute(),
      ),
    ).rejects.toThrow(/permission denied/)
    for (const values of [
      {},
      { phone: '123' },
      { phone_key: '670000001', registration_id: withView },
      { contact_id: project(0).contact, phone_key: '670000001' },
      { contact_id: project(0).contact, email_key: 'a@example.com' },
    ]) {
      await expect(inside(0, (trx) => insertView(trx, 0, values))).rejects.toThrow(
        /webinar_view_person_check/,
      )
    }
    // Телефон и email, которых у клиента нет, остаются у просмотра.
    const { id } = await inside(0, (trx) =>
      insertView(trx, 0, {
        contact_id: project(0).contact,
        phone: '0670000001',
        dial_code: '+380',
        email: 'A@example.com',
      }),
    )
    await owner.deleteFrom('webinar_view').where('id', '=', id).execute()
  })

  it('уведомление о повторной заявке — только с заявкой своего проекта и без задачи; уходит вместе с заявкой', async () => {
    for (const { id } of projects) {
      await owner
        .insertInto('role')
        .values({ project_id: id, name: 'Роль', permissions: '{}' })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((role) =>
          owner
            .insertInto('project_member')
            .values({ project_id: id, user_id: 'author', role_id: role.id })
            .execute(),
        )
    }
    const registration = await insertRegistration(0)
    const notify = (i: number, values: Record<string, unknown>) =>
      inside(i, (trx) =>
        trx
          .insertInto('notification')
          .values({
            project_id: project(i).id,
            user_id: 'author',
            kind: 'repeat_registration',
            ...values,
          })
          .returning('id')
          .executeTakeFirstOrThrow(),
      )
    const { id } = await notify(0, { registration_id: registration })
    await expect(notify(0, {})).rejects.toThrow(/notification_repeat_shape/)
    await expect(
      notify(0, { registration_id: registration, actor_user_id: 'author' }),
    ).rejects.toThrow(/notification_repeat_shape/)
    await expect(
      notify(0, {
        kind: 'task_assigned',
        count: 2,
        actor_user_id: 'author',
        registration_id: registration,
      }),
    ).rejects.toThrow(/notification_repeat_shape/)
    await expect(notify(0, { kind: 'task_assigned', actor_user_id: 'author' })).rejects.toThrow(
      /notification_task_or_count/,
    )
    await expect(notify(1, { registration_id: registration })).rejects.toThrow(
      /notification_registration_fkey/,
    )
    await owner.deleteFrom('registration').where('id', '=', registration).execute()
    expect(
      await owner.selectFrom('notification').select('id').where('id', '=', id).execute(),
    ).toEqual([])
  })

  it('контакт стёрт: его просмотры и непривязанные с его номером или email — тоже; общий с другим клиентом номер и чужой проект не тронуты', async () => {
    const gone = await insertContact(0, '670000010', 'gone@example.com')
    const other = await insertContact(0, '670000011', 'other@example.com')
    await sql`
      insert into contact_phone (project_id, contact_id, phone, phone_key)
      select ${project(0).id}, c, '0670000012', '670000012'
      from unnest(array[${gone}, ${other}]::uuid[]) c
    `.execute(owner)
    await sql`
      insert into contact_email (project_id, contact_id, email)
      select ${project(0).id}, c, 'both@example.com' from unnest(array[${gone}, ${other}]::uuid[]) c
    `.execute(owner)
    const own = await insertView(owner, 0, { contact_id: gone })
    const byPhone = await insertView(owner, 0, { phone_key: '670000010' })
    const byEmail = await insertView(owner, 0, { email_key: 'gone@example.com' })
    const shared = await insertView(owner, 0, { phone_key: '670000012' })
    const stranger = await insertView(owner, 0, { phone_key: '670000011' })
    const foreign = await insertView(owner, 1, { phone_key: '670000010' })
    const sharedEmail = await insertView(owner, 0, { email_key: 'both@example.com' })
    const foreignEmail = await insertView(owner, 1, { email_key: 'gone@example.com' })
    const all = [own, byPhone, byEmail, shared, stranger, foreign, sharedEmail, foreignEmail].map(
      (row) => row.id,
    )
    const left = async () =>
      (await owner.selectFrom('webinar_view').select('id').where('id', 'in', all).execute()).map(
        (row) => row.id,
      )

    // Правка номера — не удаление контакта: просмотры на месте.
    expect((await left()).length).toBe(8)
    await owner.deleteFrom('contact').where('id', '=', gone).execute()
    expect((await left()).sort()).toEqual(
      [shared, stranger, foreign, sharedEmail, foreignEmail].map((row) => row.id).sort(),
    )
    // Последний клиент с этим номером стёрт — просмотр уходит вместе с ним.
    await owner.deleteFrom('contact').where('id', '=', other).execute()
    expect((await left()).sort()).toEqual([foreign.id, foreignEmail.id].sort())
    // Двое с одним номером, стёртые одной командой.
    const pair = [
      await insertContact(0, '670000013', 'p1@example.com'),
      await insertContact(0, '670000013', 'p2@example.com'),
    ]
    const { id } = await insertView(owner, 0, { phone_key: '670000013' })
    await owner.deleteFrom('contact').where('id', 'in', pair).execute()
    expect(
      await owner.selectFrom('webinar_view').select('id').where('id', '=', id).execute(),
    ).toEqual([])
  })

  it('назад: таблицы и уведомлений о повторной заявке нет, прежние уведомления и просмотр заявки остаются; повторный накат проходит', async () => {
    const registration = await insertRegistration(0)
    await sql`
      insert into notification (project_id, user_id, kind, registration_id)
      values (${project(0).id}, 'author', 'repeat_registration', ${registration})
    `.execute(owner)
    await sql`
      insert into notification (project_id, user_id, kind, count, actor_user_id)
      values (${project(0).id}, 'author', 'task_assigned', 3, 'author')
    `.execute(owner)
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect((await sql`select kind, count from notification`.execute(owner)).rows).toEqual([
      { kind: 'task_assigned', count: 3 },
    ])
    expect((await sql`select to_regclass('webinar_view') as t`.execute(owner)).rows).toEqual([
      { t: null },
    ])
    const kept = await sql`
      select view_minutes, view_extra from registration where id = ${withView}
    `.execute(owner)
    expect(kept.rows).toEqual([{ view_minutes: 55, view_extra: { percent: 90 } }])
    // Удаление контакта работает и без таблицы: триггера больше нет.
    await sql`delete from registration where contact_id = ${project(1).contact}`.execute(owner)
    await sql`delete from deal where id = ${project(1).deal}`.execute(owner)
    await sql`delete from contact where id = ${project(1).contact}`.execute(owner)
    expect((await createMigrator(owner).migrateTo(MIGRATION)).error).toBeUndefined()
    expect(await views()).toMatchObject([{ event_id: 'view-2', minutes: 55 }])
  })
})
