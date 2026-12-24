import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Скидка, налог, примечание и дробное количество строки товара (тикет crm-deals/22, миграция
// 0078_line_discount_tax_comment): прежние строки и суммы не меняются; роль приложения меняет новые
// столбцы только в своём проекте; откат с новыми данными отказывает и ничего не меняет.

const MIGRATION = '0078_line_discount_tax_comment'
const APP_USER = 'alpi_test_line_discount'
const CHECK_VIOLATION = '23514'
/** Количество и цена прежних строк, в том числе крайние. */
const OLD_LINES: [number, string][] = [
  [1, '100.00'],
  [3, '19.99'],
  [7, '0.01'],
  [1_000_000, '1234.56'],
  [1, '999999999999.99'],
]

describe('скидка, налог и примечание строки товара (0078_line_discount_tax_comment)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string
  let deal: string
  let product: string

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    // Последняя миграция перед 0078 в этой ветке: номера соседних тикетов сливаются отдельно.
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
    project = (await createProject(owner, { code: 'line-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'line-b', name: 'Проєкт B' })).id
    const pipeline = await owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'main', name: 'Продажі', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    deal = (
      await owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: 'Угода',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          amount: 5,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    product = (
      await owner
        .insertInto('product')
        .values({ project_id: project, name: 'Курс' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  /** Строка товара ролью приложения; возвращает id. */
  async function line(quantity: number, unitPrice: string | number): Promise<string> {
    const row = await withProject(app, project, (trx) =>
      trx
        .insertInto('deal_product')
        .values({
          project_id: project,
          deal_id: deal,
          product_id: product,
          quantity,
          unit_price: unitPrice,
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
    return row.id
  }

  const update = (inside: string, id: string, set: Record<string, unknown>) =>
    withProject(app, inside, (trx) =>
      trx.updateTable('deal_product').set(set).where('id', '=', id).executeTakeFirst(),
    )

  const rows = () => owner.selectFrom('deal_product').selectAll().orderBy('id').execute()

  /** Сумма каждой строки и всех вместе — по прежней формуле, текстом. */
  const sums = async () =>
    (
      await sql<{ id: string; line: string; all: string }>`
        select id, round(quantity * unit_price, 2)::text as line,
          round(sum(quantity * unit_price) over (), 2)::text as all
        from deal_product order by id
      `.execute(owner)
    ).rows

  it('вперёд: у прежних строк то же количество, скидка и налог 0; суммы — до копейки те же', async () => {
    for (const [quantity, price] of OLD_LINES) await line(quantity, price)
    const old = await rows()
    const was = await sums()
    // Дробь прежний столбец (integer) не принимал.
    await expect(line(1.5, 1)).rejects.toMatchObject({ code: '22P02' })

    await migrateToLatest(owner)
    expect(await sums()).toEqual(was)
    expect(await rows()).toEqual(
      old.map((row) => ({
        ...row,
        quantity: `${row.quantity}.000000`,
        discount: '0.0000',
        discount_type: 'percentage',
        tax: '0.0000',
        tax_method: 'none',
        comment: null,
      })),
    )
    // Сумму сделки миграция не трогает.
    const { amount } = await owner
      .selectFrom('deal')
      .select('amount')
      .where('id', '=', deal)
      .executeTakeFirstOrThrow()
    expect(amount).toBe('5.00')
  })

  it('роль приложения меняет новые столбцы своего проекта; чужой проект строку не видит', async () => {
    const id = await line(2.5, 40)
    const set = {
      quantity: 0.000001,
      discount: 12.3456,
      tax: 20,
      tax_method: 'exclusive',
      comment: 'Примітка',
    }
    expect((await update(other, id, set)).numUpdatedRows).toBe(0n)
    expect(
      await withProject(app, other, (trx) => trx.selectFrom('deal_product').select('id').execute()),
    ).toEqual([])
    expect((await update(project, id, set)).numUpdatedRows).toBe(1n)
    expect((await rows()).find((row) => row.id === id)).toMatchObject({
      project_id: project,
      quantity: '0.000001',
      discount: '12.3456',
      tax: '20.0000',
      tax_method: 'exclusive',
      comment: 'Примітка',
    })
    // Товар строки по-прежнему не меняется (0011_products).
    await expect(update(project, id, { product_id: product })).rejects.toMatchObject({
      code: '42501',
    })
    await owner.deleteFrom('deal_product').where('id', '=', id).execute()
  })

  it('границы держит и база', async () => {
    const id = await line(1, 100)
    for (const set of [
      { quantity: 0 },
      { quantity: -0.5 },
      { discount: -1 },
      { discount: 100.0001 },
      { discount: 5, discount_type: 'unknown' },
      { discount: 1.005, discount_type: 'amount' },
      { tax: -1 },
      { tax: 100.0001 },
      { tax_method: 'unknown' },
      { comment: '  ' },
      { comment: 'я'.repeat(5001) },
    ]) {
      await expect(
        update(project, id, set),
        JSON.stringify(set).slice(0, 60),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION })
    }
    await update(project, id, {
      discount: 100.5,
      discount_type: 'amount',
      comment: 'я'.repeat(5000),
    })
    await owner.deleteFrom('deal_product').where('id', '=', id).execute()
  })

  it('назад: каждый вид новых данных — отказ с числом строк, данные те же; без них — откат проходит', async () => {
    const id = await line(1, 100)
    const clean = { quantity: 1, discount: 0, tax: 0, tax_method: 'none', comment: null }
    for (const [set, message] of [
      [
        { quantity: 1.5 },
        'дробным количеством — 1, со скидкой — 0, с налогом — 0, с примечанием — 0',
      ],
      [
        { discount: 5 },
        'дробным количеством — 0, со скидкой — 1, с налогом — 0, с примечанием — 0',
      ],
      [{ tax: 20 }, 'дробным количеством — 0, со скидкой — 0, с налогом — 1, с примечанием — 0'],
      [
        { tax_method: 'inclusive' },
        'дробным количеством — 0, со скидкой — 0, с налогом — 1, с примечанием — 0',
      ],
      [
        { comment: 'Примітка' },
        'дробным количеством — 0, со скидкой — 0, с налогом — 0, с примечанием — 1',
      ],
    ] as const) {
      await update(project, id, { ...clean, ...set })
      const kept = await rows()
      const refused = await createMigrator(owner).migrateTo(before)
      expect(String(refused.error)).toContain(message)
      expect(await rows()).toEqual(kept)
    }

    await update(project, id, clean)
    const was = await sums()
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect(await sums()).toEqual(was)
    expect(Object.keys((await rows())[0] ?? {})).not.toContain('discount')
    await migrateToLatest(owner)
    expect(await sums()).toEqual(was)
    // Право менять количество переживает смену типа столбца туда и обратно.
    expect((await update(project, id, { quantity: 2.25 })).numUpdatedRows).toBe(1n)
  })
})
