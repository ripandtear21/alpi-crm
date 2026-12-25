import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Валюта у соответствия со своим денежным полем (тикет crm-build/42, миграция
// 0099_intake_money_field_currency): прежние строки те же, новая форма — только у денежного поля, откат
// стирает валюту и оставляет соответствие. Данные — выдуманные.

const MIGRATION = '0099_intake_money_field_currency'
const APP_USER = 'alpi_test_intake_money_field'
const SHAPE = { constraint: 'intake_source_field_target_shape' }

interface TestProject {
  id: string
  source: string
  /** Поля сделки: деньги и текст. */
  money: string
  text: string
}

describe('валюта своего денежного поля (0099_intake_money_field_currency)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let position = 0
  const projects: TestProject[] = []
  const project = (i: number) => projects[i] as TestProject
  const migrateTo = async (name: string) =>
    expect((await createMigrator(owner).migrateTo(name)).error).toBeUndefined()

  /** Соответствие проекта `i` ролью приложения. */
  const map = (i: number, values: Record<string, unknown>) =>
    withProject(app, project(i).id, (trx) =>
      trx
        .insertInto('intake_source_field')
        .values({
          project_id: project(i).id,
          intake_source_id: project(i).source,
          position: ++position,
          key: `key${position}`,
          field_id: null,
          field_type: null,
          ...values,
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
  const money = (i: number, currency: string | null) =>
    map(i, { field_id: project(i).money, field_type: 'money', currency })

  const mappings = () =>
    owner.selectFrom('intake_source_field').selectAll().orderBy('position').execute()
  const used = async (i: number) =>
    (
      await owner
        .selectFrom('project_currency')
        .select('code')
        .where('project_id', '=', project(i).id)
        .where('first_used_at', 'is not', null)
        .orderBy('code')
        .execute()
    ).map((row) => row.code)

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
      .values({ id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' })
      .execute()
    for (const [i, code] of ['money-a', 'money-b'].entries()) {
      const { id } = await createProject(owner, { code, name: `Проєкт ${code}` })
      const { id: pipeline } = await owner
        .insertInto('pipeline')
        .values({ project_id: id, code: 'p', name: 'Воронка', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { id: group } = await owner
        .insertInto('field_group')
        .values({ project_id: id, entity: 'deal', name_uk: 'Гроші' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const field = async (type: string) =>
        (
          await owner
            .insertInto('field_definition')
            .values({
              project_id: id,
              entity: 'deal',
              group_id: group,
              code: `own_${type}`,
              name_uk: `Поле ${type}`,
              type,
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id
      const { id: source } = await owner
        .insertInto('intake_source')
        .values({
          project_id: id,
          name: 'Лендінг до міграції',
          pipeline_id: pipeline,
          key_hash: String(i).repeat(64),
          key_prefix: 'alpi_src_abc',
          created_by: 'author',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      projects.push({ id, source, money: await field('money'), text: await field('text') })
    }
    // Как было до миграции: своё денежное поле, текст, удалённое денежное, сумма и метки сделки.
    await money(0, null)
    await map(0, { field_id: project(0).text, field_type: 'text' })
    await map(0, { field_type: 'money' })
    await map(0, { target: 'amount', currency: 'UAH' })
    await map(0, { target: 'labelIds' })
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  it('вперёд: до миграции валюты у своего поля нет, прежние строки — без изменений', async () => {
    await expect(money(0, 'EUR')).rejects.toMatchObject(SHAPE)
    const was = await mappings()
    expect(was).toHaveLength(5)
    await migrateTo(MIGRATION)
    expect(await mappings()).toEqual(was)
  })

  it('валюта — у своего поля с типом «деньги» и по желанию; у полей самой сделки правило прежнее', async () => {
    await money(0, 'EUR')
    await money(0, null)
    for (const wrong of [
      { field_id: project(0).text, field_type: 'text', currency: 'EUR' },
      { field_type: 'number', currency: 'EUR' },
      { currency: 'EUR' },
      {},
      { target: 'amount' },
      { target: 'labelIds', currency: 'EUR' },
      { target: 'amount', field_type: 'money', currency: 'EUR' },
      { target: 'organizationId', field_type: 'text' },
    ]) {
      await expect(map(0, wrong), JSON.stringify(wrong)).rejects.toMatchObject(SHAPE)
    }
  })

  it('валюта — из списка своего проекта; выбранная отмечена использованной и не удаляется', async () => {
    await owner
      .insertInto('project_currency')
      .values({ project_id: project(1).id, code: 'PLN', position: 4 })
      .execute()
    await expect(money(0, 'PLN')).rejects.toMatchObject({
      constraint: 'intake_source_field_currency_fkey',
    })
    expect(await used(1)).toEqual([])
    await money(1, 'PLN')
    expect(await used(1)).toEqual(['PLN'])
    await expect(
      withProject(app, project(1).id, (trx) =>
        trx.deleteFrom('project_currency').where('code', '=', 'PLN').execute(),
      ),
    ).rejects.toMatchObject({ constraint: 'intake_source_field_currency_fkey' })
  })

  it('поле удалили — соответствие и валюта остаются', async () => {
    const { id } = await money(1, 'EUR')
    await owner.deleteFrom('field_definition').where('id', '=', project(1).money).execute()
    expect((await mappings()).find((row) => row.id === id)).toMatchObject({
      field_id: null,
      field_type: 'money',
      currency: 'EUR',
    })
  })

  it('назад: соответствия те же, валюта стёрта только у своих полей; повторный накат проходит', async () => {
    const was = await mappings()
    expect(was.filter((row) => row.target === null && row.currency !== null)).toHaveLength(3)
    await migrateTo(before)
    const cleared = was.map((row) => (row.target === null ? { ...row, currency: null } : row))
    expect(await mappings()).toEqual(cleared)
    expect(cleared.filter((row) => row.currency !== null)).toMatchObject([
      { target: 'amount', currency: 'UAH' },
    ])
    await expect(money(0, 'EUR')).rejects.toMatchObject(SHAPE)

    await migrateTo(MIGRATION)
    expect(await mappings()).toEqual(cleared)
    await money(0, 'EUR')
  })
})
