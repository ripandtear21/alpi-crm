import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Заявка в поля самой сделки (тикет crm-intake/18, миграция 0093_intake_deal_targets): прежние
// соответствия, метки и уведомления остаются как были; новые строки — только верной формы и только
// со своим проектом; откат при уже поставленных заявкой метках. Данные — выдуманные.

const MIGRATION = '0093_intake_deal_targets'
const APP_USER = 'alpi_test_intake_deal_targets'

interface TestProject {
  id: string
  source: string
  deals: string[]
  labels: string[]
  registration: string
}

describe('заявка в поля самой сделки (0093_intake_deal_targets)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  const projects: TestProject[] = []
  const project = (i: number) => projects[i] as TestProject
  const migrateTo = async (name: string) =>
    expect((await createMigrator(owner).migrateTo(name)).error).toBeUndefined()

  const inside = <T>(i: number, run: (trx: Kysely<Database>) => Promise<T>) =>
    withProject(app, project(i).id, run)

  const map = (i: number, values: Record<string, unknown>) =>
    inside(i, (trx) =>
      trx
        .insertInto('intake_source_field')
        .values({
          project_id: project(i).id,
          intake_source_id: project(i).source,
          position: 1,
          key: 'budget',
          field_id: null,
          field_type: null,
          ...values,
        })
        .execute(),
    )
  const label = (i: number, values: Record<string, unknown>) =>
    inside(i, (trx) =>
      trx
        .insertInto('deal_label_link')
        .values({
          project_id: project(i).id,
          deal_id: project(i).deals[0] ?? '',
          label_id: project(i).labels[1] ?? '',
          ...values,
        })
        .execute(),
    )
  const notify = (i: number, values: Record<string, unknown>) =>
    inside(i, (trx) =>
      trx
        .insertInto('notification')
        .values({
          project_id: project(i).id,
          user_id: 'author',
          kind: 'repeat_registration',
          registration_id: project(i).registration,
          ...values,
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )

  const mappings = () =>
    owner
      .selectFrom('intake_source_field')
      .selectAll()
      .where('project_id', '=', project(0).id)
      .orderBy('position')
      .execute()
  const links = () =>
    owner
      .selectFrom('deal_label_link')
      .selectAll()
      .where('project_id', '=', project(0).id)
      .orderBy('created_at')
      .execute()

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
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
      .values([
        { id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' },
        { id: 'admin', name: 'Вигаданий Адмін', email: 'admin@example.com' },
      ])
      .execute()
    for (const [i, code] of ['targets-a', 'targets-b'].entries()) {
      const { id } = await createProject(owner, { code, name: `Проєкт ${code}` })
      const { id: role } = await owner
        .insertInto('role')
        .values({ project_id: id, name: 'Роль', permissions: '{}' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await owner
        .insertInto('project_member')
        .values({ project_id: id, user_id: 'author', role_id: role })
        .execute()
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
      const { id: source } = await owner
        .insertInto('intake_source')
        .values({
          project_id: id,
          name: 'Лендінг до міграції',
          pipeline_id: pipeline,
          key_hash: String(i).repeat(64),
          key_prefix: 'alpi_src_abc',
          created_by: 'admin',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { id: contact } = await owner
        .insertInto('contact')
        .values({ project_id: id, first_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deals = await owner
        .insertInto('deal')
        .values(
          ['Перша', 'Друга'].map((title) => ({
            project_id: id,
            title,
            pipeline_id: pipeline,
            stage_id: stage,
            primary_contact_id: contact,
          })),
        )
        .returning('id')
        .execute()
      const labels = await owner
        .insertInto('deal_label')
        .values(
          ['Гарячий', 'Партнер'].map((name, n) => ({
            project_id: id,
            name,
            color: 'red',
            position: n + 1,
          })),
        )
        .returning('id')
        .execute()
      const { id: registration } = await owner
        .insertInto('registration')
        .values({
          project_id: id,
          intake_source_id: source,
          event_id: 'reg-1',
          contact_id: contact,
          deal_id: deals[0]?.id ?? '',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      // Как было до миграции: соответствие с полем (поле уже удалили), метка и уведомление.
      await sql`
        insert into intake_source_field (project_id, intake_source_id, position, key, field_type)
        values (${id}, ${source}, 0, 'city', 'text')
      `.execute(owner)
      await sql`
        insert into deal_label_link (project_id, deal_id, label_id, created_by)
        values (${id}, ${deals[0]?.id}, ${labels[0]?.id}, 'author')
      `.execute(owner)
      await sql`
        insert into notification (project_id, user_id, kind, registration_id)
        values (${id}, 'author', 'repeat_registration', ${registration})
      `.execute(owner)
      projects.push({
        id,
        source,
        deals: deals.map((row) => row.id),
        labels: labels.map((row) => row.id),
        registration,
      })
    }
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  it('вперёд: прежние соответствие, метка и уведомление те же', async () => {
    const was = { mappings: await mappings(), links: await links() }
    await migrateTo(MIGRATION)
    expect(await mappings()).toEqual(
      was.mappings.map((row) => ({ ...row, target: null, currency: null })),
    )
    expect(await links()).toEqual(
      was.links.map((row) => ({ ...row, created_by_intake_source_id: null })),
    )
    const { rows } = await sql`select kind, open_deal_id from notification`.execute(owner)
    expect(rows).toEqual([1, 2].map(() => ({ kind: 'repeat_registration', open_deal_id: null })))
  })

  it('соответствие: поле самой сделки без типа, валюта — у суммы и только у неё', async () => {
    await map(0, { target: 'amount', currency: 'EUR' })
    await map(0, { position: 2, target: 'labelIds' })
    for (const wrong of [
      { target: 'amount' },
      { target: 'labelIds', currency: 'EUR' },
      { target: 'organizationId', field_type: 'text' },
      { field_type: 'money', currency: 'EUR' },
      {},
    ]) {
      await expect(map(0, wrong), JSON.stringify(wrong)).rejects.toMatchObject({
        constraint: 'intake_source_field_target_shape',
      })
    }
    await expect(map(0, { target: 'title' })).rejects.toMatchObject({
      constraint: 'intake_source_field_target_values',
    })
    await expect(map(0, { target: 'amount', currency: 'PLN' })).rejects.toMatchObject({
      constraint: 'intake_source_field_currency_values',
    })
  })

  it('метка от заявки: автор ровно один, источник — своего проекта', async () => {
    const [a, b] = [project(0), project(1)]
    await expect(label(0, {})).rejects.toMatchObject({ constraint: 'deal_label_link_one_author' })
    await expect(
      label(0, { created_by: 'author', created_by_intake_source_id: a.source }),
    ).rejects.toMatchObject({ constraint: 'deal_label_link_one_author' })
    await expect(label(0, { created_by_intake_source_id: b.source })).rejects.toMatchObject({
      constraint: 'deal_label_link_intake_source_fkey',
    })
    await label(0, { created_by_intake_source_id: a.source })
    expect(await inside(1, (trx) => trx.selectFrom('deal_label_link').select('deal_id').execute()))
      // Метки первого проекта из второго не видны.
      .toEqual([{ deal_id: b.deals[0] }])
  })

  it('уведомление: открытая сделка — своего проекта и только у повторной заявки; сделку стёрли — ссылка пуста', async () => {
    const [a, b] = [project(0), project(1)]
    await expect(notify(0, { open_deal_id: b.deals[1] })).rejects.toMatchObject({
      constraint: 'notification_open_deal_fkey',
    })
    await expect(
      notify(0, {
        kind: 'task_assigned',
        count: 2,
        registration_id: null,
        actor_user_id: 'author',
        open_deal_id: a.deals[1],
      }),
    ).rejects.toMatchObject({ constraint: 'notification_open_deal_shape' })
    const { id } = await notify(0, { open_deal_id: a.deals[1] })
    await owner
      .deleteFrom('deal')
      .where('id', '=', a.deals[1] ?? '')
      .execute()
    expect(
      await owner
        .selectFrom('notification')
        .select(['registration_id', 'open_deal_id'])
        .where('id', '=', id)
        .execute(),
    ).toEqual([{ registration_id: a.registration, open_deal_id: null }])
  })

  it('назад: метка от заявки остаётся, автор — кто завёл источник; соответствий с полями самой сделки нет; повторный накат проходит', async () => {
    const count = async () =>
      (await owner.selectFrom('notification').select('id').orderBy('id').execute()).length
    const notifications = await count()
    await migrateTo(before)
    const authors = await sql<{ label_id: string; created_by: string }>`
      select label_id, created_by from deal_label_link
      where project_id = ${project(0).id} order by created_at
    `.execute(owner)
    expect(authors.rows).toEqual([
      { label_id: project(0).labels[0], created_by: 'author' },
      { label_id: project(0).labels[1], created_by: 'admin' },
    ])
    const fields = await sql`select key, field_type from intake_source_field`.execute(owner)
    expect(fields.rows).toEqual([1, 2].map(() => ({ key: 'city', field_type: 'text' })))
    expect(await count()).toBe(notifications)

    await migrateTo(MIGRATION)
    expect((await links()).map((row) => row.created_by_intake_source_id)).toEqual([null, null])
    await map(0, { target: 'organizationId' })
    expect((await mappings()).map((row) => row.target)).toEqual([null, 'organizationId'])
  })
})
