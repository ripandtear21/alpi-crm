import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Список валют проекта (тикет crm-build/38, миграция 0096_project_currencies) на существующих данных:
// суммы и валюты сделок те же, начальный список у каждого проекта, использованное отмечено; откат с
// валютой вне трёх отказывает и ничего не теряет. Имена и суммы — выдуманные.

const MIGRATION = '0096_project_currencies'
const APP_USER = 'alpi_test_project_currencies'
const STARTER = ['EUR', 'UAH', 'USD']

describe('список валют проекта (0096_project_currencies)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  const projects = new Map<string, { id: string; pipeline: string; stage: string }>()
  const at = (code: string) => {
    const project = projects.get(code)
    if (!project) throw new Error(`нет проекта ${code}`)
    return project
  }

  /** Проект с воронкой. `code` — и имя в тесте. */
  async function project(code: string) {
    const { id } = await createProject(owner, { code: `cur-${code}`, name: `Проєкт ${code}` })
    const pipeline = await owner
      .insertInto('pipeline')
      .values({ project_id: id, code: 'main', name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await owner
      .insertInto('stage')
      .values({ project_id: id, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    projects.set(code, { id, pipeline: pipeline.id, stage: stage.id })
    return id
  }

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
      .values({ id: 'author', name: 'Олена Приклад', email: 'olena@example.com' })
      .execute()
    for (const code of ['a', 'b', 'c', 'd']) await project(code)
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const deal = (code: string, values: { currency?: string; amount?: number; custom?: string }) =>
    owner
      .insertInto('deal')
      .values({
        project_id: at(code).id,
        title: 'Франшиза',
        pipeline_id: at(code).pipeline,
        stage_id: at(code).stage,
        ...values,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

  /** Денежное поле контакта `budget` с группой. */
  async function moneyField(code: string) {
    const group = await owner
      .insertInto('field_group')
      .values({ project_id: at(code).id, entity: 'contact', name_uk: 'Анкета', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('field_definition')
      .values({
        project_id: at(code).id,
        group_id: group.id,
        entity: 'contact',
        code: 'budget',
        type: 'money',
        name_uk: 'Бюджет',
        position: 1,
      })
      .execute()
  }

  const contact = (code: string, custom: object) =>
    owner
      .insertInto('contact')
      .values({
        project_id: at(code).id,
        first_name: 'Вигадана',
        custom: JSON.stringify(custom),
      })
      .returning('id')
      .executeTakeFirstOrThrow()

  const history = (code: string, entity: string, field: string, was: unknown, now: unknown) =>
    owner
      .insertInto('change_log')
      .values({
        project_id: at(code).id,
        entity_type: entity,
        entity_id: '7a1c3e5b-2d4f-4a6b-8c0d-1e2f3a4b5c6d',
        field,
        before: JSON.stringify(was),
        after: JSON.stringify(now),
        actor_id: 'author',
      })
      .execute()

  const deals = () =>
    owner
      .selectFrom('deal')
      .select(['id', 'amount', 'currency', 'custom', 'updated_at'])
      .orderBy('id')
      .execute()
  const list = (code: string) =>
    owner
      .selectFrom('project_currency')
      .selectAll()
      .where('project_id', '=', at(code).id)
      .orderBy('position')
      .execute()
  const usedCodes = async (code: string) =>
    (await list(code)).filter((row) => row.first_used_at !== null).map((row) => row.code)
  /** Прежние проверки базы, которые ещё на месте. */
  const checks = async () =>
    (
      await sql<{ name: string }>`
        select conname as name from pg_constraint
        where conname in ('deal_currency_check', 'intake_source_field_currency_values')
        order by conname
      `.execute(owner)
    ).rows.map((row) => row.name)

  it('вперёд: сделки те же, список у каждого проекта, использованное отмечено', async () => {
    await deal('a', { amount: 1500.5, currency: 'USD' })
    await deal('a', { amount: 0 })
    // В `b` гривна осталась только в истории: у сделки и в своём поле.
    await deal('b', { currency: 'EUR' })
    await history('b', 'deal', 'currency', 'UAH', 'EUR')
    // В `c` сделок нет: доллар — в деньгах своего поля, евро — в прежнем их значении.
    await moneyField('c')
    await contact('c', { budget: { amount: 10, currency: 'USD' }, note: 'текст', tags: ['x'] })
    await history('c', 'contact', 'custom.budget', { amount: 5, currency: 'EUR' }, null)
    // В `d` — цена товара (ноль — тоже цена) и цена, которую уже стёрли.
    await sql`
      insert into product (project_id, name, price_uah) values (${at('d').id}, 'Пакет', 0)
    `.execute(owner)
    await history('d', 'product', 'priceUsd', 40, null)

    const kept = await deals()
    await migrateToLatest(owner)
    expect(await deals()).toEqual(kept)
    expect(await checks()).toEqual([])
    for (const code of ['a', 'b', 'c', 'd']) {
      const rows = await list(code)
      expect(rows.map((row) => [row.code, row.position, row.is_default, row.archived_at])).toEqual([
        ['EUR', 1, true, null],
        ['UAH', 2, false, null],
        ['USD', 3, false, null],
      ])
    }
    expect(await usedCodes('a')).toEqual(['EUR', 'USD'])
    expect(await usedCodes('b')).toEqual(['EUR', 'UAH'])
    expect(await usedCodes('c')).toEqual(['EUR', 'USD'])
    expect(await usedCodes('d')).toEqual(['UAH', 'USD'])
  })

  it('новый проект получает начальный список; удаление проекта уносит его вместе со сделками', async () => {
    const id = await project('e')
    expect((await list('e')).map((row) => row.code)).toEqual(STARTER)
    await deal('e', { currency: 'USD' })
    await owner.deleteFrom('project').where('id', '=', id).execute()
    expect(await list('e')).toEqual([])
  })

  it('запись отмечает валюту: сделка, источник заявок, деньги своего поля, цена товара', async () => {
    for (const code of ['f', 'g', 'h', 'i']) await project(code)
    expect(await usedCodes('f')).toEqual([])
    const { id } = await deal('f', { currency: 'UAH' })
    expect(await usedCodes('f')).toEqual(['UAH'])
    await owner.updateTable('deal').set({ currency: 'USD' }).where('id', '=', id).execute()
    expect(await usedCodes('f')).toEqual(['UAH', 'USD'])

    const source = await owner
      .insertInto('intake_source')
      .values({
        project_id: at('g').id,
        name: 'Лендінг',
        pipeline_id: at('g').pipeline,
        key_hash: '7'.repeat(64),
        key_prefix: 'alpi_src_abc',
        created_by: 'author',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const mapped = (currency: string) =>
      owner
        .insertInto('intake_source_field')
        .values({
          project_id: at('g').id,
          intake_source_id: source.id,
          position: 1,
          key: 'budget',
          field_id: null,
          field_type: null,
          target: 'amount',
          currency,
        })
        .execute()
    await expect(mapped('PLN')).rejects.toMatchObject({
      constraint: 'intake_source_field_currency_fkey',
    })
    await mapped('USD')
    expect(await usedCodes('g')).toEqual(['USD'])

    await moneyField('h')
    // Роль приложения пишет запись, а отметку ставит триггер с правами владельца.
    const person = await contact('h', { budget: { amount: 1, currency: 'EUR' } })
    await withProject(app, at('h').id, (trx) =>
      trx
        .updateTable('contact')
        .set({ custom: JSON.stringify({ budget: { amount: 1, currency: 'UAH' } }) })
        .where('id', '=', person.id)
        .execute(),
    )
    expect(await usedCodes('h')).toEqual(['EUR', 'UAH'])

    const product = await owner
      .insertInto('product')
      .values({ project_id: at('i').id, name: 'Пакет' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('product_price')
      .values({ project_id: at('i').id, product_id: product.id, currency: 'USD', price: 5 })
      .execute()
    expect(await usedCodes('i')).toEqual(['USD'])
  })

  it('валюты нет в списке своего проекта — отказ базы; список другого проекта не помогает', async () => {
    await owner
      .insertInto('project_currency')
      .values({ project_id: at('b').id, code: 'PLN', position: 4 })
      .execute()
    await expect(deal('a', { currency: 'PLN' })).rejects.toMatchObject({
      constraint: 'deal_currency_fkey',
    })
    await owner.deleteFrom('project_currency').where('code', '=', 'PLN').execute()
  })

  it('вид кода, одна валюта по умолчанию, и она не в архиве — проверки базы', async () => {
    const id = at('a').id
    for (const code of ['pln', 'PL', 'PLNN']) {
      await expect(
        owner.insertInto('project_currency').values({ project_id: id, code }).execute(),
        code,
      ).rejects.toMatchObject({ constraint: 'project_currency_code_valid' })
    }
    const set = (code: string, values: { is_default?: boolean; archived_at?: Date }) =>
      owner
        .updateTable('project_currency')
        .set(values)
        .where('project_id', '=', id)
        .where('code', '=', code)
        .execute()
    await expect(set('USD', { is_default: true })).rejects.toMatchObject({
      constraint: 'project_currency_default_idx',
    })
    await expect(set('EUR', { archived_at: new Date() })).rejects.toMatchObject({
      constraint: 'project_currency_default_active',
    })
  })

  it('роль приложения: только свой проект; код, отметку и проект не меняет', async () => {
    const own = at('a').id
    const seen = await withProject(app, own, (trx) =>
      trx.selectFrom('project_currency').select('project_id').execute(),
    )
    expect(new Set(seen.map((row) => row.project_id))).toEqual(new Set([own]))
    await expect(
      withProject(app, own, (trx) =>
        trx
          .insertInto('project_currency')
          .values({ project_id: at('b').id, code: 'PLN', position: 4 })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/)
    for (const column of ['code', 'first_used_at', 'project_id']) {
      await expect(
        withProject(app, own, (trx) =>
          sql`update project_currency set ${sql.ref(column)} = null`.execute(trx),
        ),
        column,
      ).rejects.toThrow(/permission denied/)
    }
  })

  it('назад с валютой вне трёх — отказ, всё на месте; без неё — прежние проверки, сделки те же', async () => {
    await owner
      .insertInto('project_currency')
      .values({ project_id: at('a').id, code: 'PLN', position: 4 })
      .execute()
    const polish = await deal('a', { amount: 70, currency: 'PLN' })
    const kept = [await deals(), await list('a')]
    const refused = await createMigrator(owner).migrateTo(before)
    expect(String(refused.error)).toContain('в списках проектов есть другие валюты (PLN)')
    expect([await deals(), await list('a')]).toEqual(kept)
    await owner.deleteFrom('deal').where('id', '=', polish.id).execute()
    await owner.deleteFrom('project_currency').where('code', '=', 'PLN').execute()

    const same = await deals()
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect(await deals()).toEqual(same)
    expect(await checks()).toEqual(['deal_currency_check', 'intake_source_field_currency_values'])
    await expect(deal('a', { currency: 'PLN' })).rejects.toMatchObject({
      constraint: 'deal_currency_check',
    })
    // Проект без списка создаётся как прежде; снова вперёд — список есть и у него.
    await project('late')
    await migrateToLatest(owner)
    expect((await list('late')).map((row) => row.code)).toEqual(STARTER)
    expect(await deals()).toEqual(same)
  })
})
