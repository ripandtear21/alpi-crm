import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { migrationsAfter, startTestDatabase, type TestDatabase } from './testing/index.ts'

// Проигрыш с комментарием и причиной свободным вводом (тикет crm-pipedrive-look/23, миграция
// 0048_deal_lost_comment): проверки базы — у проигранной сделки ровно одно из lost_reason_id и
// lost_reason_text, у открытой и выигранной причины и комментария нет, длины; роль приложения
// меняет новые столбцы только у сделок своего проекта (RLS); откат и повторное применение. Пути
// API — apps/api/src/deals/deals.test.ts и api-key.test.ts. Названия — выдуманные.

const MIGRATION = '0048_deal_lost_comment'
const BEFORE = '0047_user_preferences'
const APP_USER = 'alpi_test_deal_lost'
const CHECK_VIOLATION = '23514'

interface ProjectFixture {
  id: string
  pipelineId: string
  stageId: string
  reasonId: string
}

describe('поля проигрыша сделки (0048_deal_lost_comment)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let projectA: ProjectFixture
  let projectB: ProjectFixture
  let counter = 0

  async function fixture(code: string): Promise<ProjectFixture> {
    const { id } = await createProject(owner, { code, name: `Проєкт ${code}` })
    const pipeline = await owner
      .insertInto('pipeline')
      .values({ project_id: id, code: 'main', name: 'Продажі', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await owner
      .insertInto('stage')
      .values({ project_id: id, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const group = await owner
      .insertInto('lost_reason_group')
      .values({ project_id: id, name: 'Клієнт' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const reason = await owner
      .insertInto('lost_reason')
      .values({ project_id: id, group_id: group.id, name: 'Дорого' })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, pipelineId: pipeline.id, stageId: stage.id, reasonId: reason.id }
  }

  /** Открытая сделка проекта `project`. */
  async function openDeal(project: ProjectFixture): Promise<string> {
    counter += 1
    const contact = await owner
      .insertInto('contact')
      .values({ project_id: project.id, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await owner
      .insertInto('deal')
      .values({
        project_id: project.id,
        title: `Угода ${counter}`,
        pipeline_id: project.pipelineId,
        stage_id: project.stageId,
        primary_contact_id: contact.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return deal.id
  }

  /** Обновление сделки ролью приложения в контексте проекта `projectId`, как это делает API. */
  function update(projectId: string, dealId: string, set: Record<string, unknown>) {
    return withProject(app, projectId, (trx) =>
      trx.updateTable('deal').set(set).where('id', '=', dealId).executeTakeFirst(),
    )
  }

  const lost = { status: 'lost', lost_at: sql`now()` }

  async function row(dealId: string) {
    return owner
      .selectFrom('deal')
      .select(['status', 'lost_reason_id', 'lost_reason_text', 'lost_comment'])
      .where('id', '=', dealId)
      .executeTakeFirstOrThrow()
  }

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    await migrateToLatest(owner)
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
    projectA = await fixture('lost-a')
    projectB = await fixture('lost-b')
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  it('проигранная сделка — с причиной из справочника или свободной, с комментарием или без', async () => {
    const byReason = await openDeal(projectA)
    await update(projectA.id, byReason, {
      ...lost,
      lost_reason_id: projectA.reasonId,
      lost_comment: 'Обрали іншу школу',
    })
    expect(await row(byReason)).toEqual({
      status: 'lost',
      lost_reason_id: projectA.reasonId,
      lost_reason_text: null,
      lost_comment: 'Обрали іншу школу',
    })

    const byText = await openDeal(projectA)
    await update(projectA.id, byText, { ...lost, lost_reason_text: 'Переїхав за кордон' })
    expect(await row(byText)).toEqual({
      status: 'lost',
      lost_reason_id: null,
      lost_reason_text: 'Переїхав за кордон',
      lost_comment: null,
    })

    // Смена причины: из справочника на свободную одной записью.
    await update(projectA.id, byReason, {
      lost_reason_id: null,
      lost_reason_text: 'Інше',
      lost_comment: null,
    })
    expect(await row(byReason)).toMatchObject({ lost_reason_id: null, lost_reason_text: 'Інше' })

    // Открыть заново — все три пусты.
    await update(projectA.id, byText, {
      status: 'open',
      lost_at: null,
      lost_reason_text: null,
      lost_comment: null,
    })
    expect(await row(byText)).toEqual({
      status: 'open',
      lost_reason_id: null,
      lost_reason_text: null,
      lost_comment: null,
    })
  })

  it('у проигранной — ровно одно из причины справочника и свободной причины', async () => {
    const deal = await openDeal(projectA)
    for (const set of [
      { ...lost },
      { ...lost, lost_comment: 'Без причини' },
      { ...lost, lost_reason_id: projectA.reasonId, lost_reason_text: 'Обидві' },
    ]) {
      await expect(
        update(projectA.id, deal, set),
        JSON.stringify(Object.keys(set)),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: 'deal_lost_reason',
      })
    }
    expect(await row(deal)).toMatchObject({ status: 'open' })
  })

  it('у открытой и выигранной нет ни причины, ни свободной причины, ни комментария', async () => {
    const open = await openDeal(projectA)
    const won = await openDeal(projectA)
    await update(projectA.id, won, { status: 'won', won_at: sql`now()` })
    for (const dealId of [open, won]) {
      for (const set of [
        { lost_reason_text: 'Зайва' },
        { lost_comment: 'Зайвий' },
        { lost_reason_id: projectA.reasonId },
      ]) {
        await expect(update(projectA.id, dealId, set), JSON.stringify(set)).rejects.toMatchObject({
          code: CHECK_VIOLATION,
          constraint: 'deal_lost_reason',
        })
      }
    }
    // Выиграть проигранную, не сняв свободную причину и комментарий, — нельзя.
    const deal = await openDeal(projectA)
    await update(projectA.id, deal, { ...lost, lost_reason_text: 'Дорого', lost_comment: 'Так' })
    await expect(
      update(projectA.id, deal, { status: 'won', won_at: sql`now()`, lost_at: null }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: 'deal_lost_reason' })
  })

  it('длины: свободная причина — непустая, до 200 символов; комментарий — непустой, до 2000', async () => {
    const deal = await openDeal(projectA)
    const bad: [Record<string, unknown>, string][] = [
      [{ lost_reason_text: '' }, 'deal_lost_reason_text_length'],
      [{ lost_reason_text: '   ' }, 'deal_lost_reason_text_length'],
      [{ lost_reason_text: 'я'.repeat(201) }, 'deal_lost_reason_text_length'],
      [{ lost_reason_text: 'Дорого', lost_comment: '' }, 'deal_lost_comment_length'],
      [{ lost_reason_text: 'Дорого', lost_comment: 'я'.repeat(2001) }, 'deal_lost_comment_length'],
    ]
    for (const [set, constraint] of bad) {
      await expect(update(projectA.id, deal, { ...lost, ...set })).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint,
      })
    }
    await update(projectA.id, deal, {
      ...lost,
      lost_reason_text: 'я'.repeat(200),
      lost_comment: 'я'.repeat(2000),
    })
    expect(await row(deal)).toMatchObject({
      lost_reason_text: 'я'.repeat(200),
      lost_comment: 'я'.repeat(2000),
    })
  })

  it('изоляция проектов: в контексте проекта B роль приложения не видит и не меняет сделку A', async () => {
    const dealA = await openDeal(projectA)
    await update(projectA.id, dealA, { ...lost, lost_reason_text: 'Своя', lost_comment: 'Свій' })
    const changed = await update(projectB.id, dealA, {
      lost_reason_text: 'Чужа',
      lost_comment: 'Чужий',
    })
    expect(changed.numUpdatedRows).toBe(0n)
    const seen = await withProject(app, projectB.id, (trx) =>
      trx
        .selectFrom('deal')
        .select(['lost_reason_text', 'lost_comment'])
        .where('id', '=', dealA)
        .execute(),
    )
    expect(seen).toEqual([])
    expect(await row(dealA)).toMatchObject({ lost_reason_text: 'Своя', lost_comment: 'Свій' })
    // Причина из справочника другого проекта не ставится (внешний ключ с project_id).
    const other = await openDeal(projectA)
    await expect(
      update(projectA.id, other, { ...lost, lost_reason_id: projectB.reasonId }),
    ).rejects.toThrow()
    expect(await row(other)).toMatchObject({ status: 'open', lost_reason_id: null })
  })

  it('откат отказывает, пока у сделок есть комментарий к проигрышу: ничего не снято (тикет crm-pipedrive-look/47)', async () => {
    // Сделка с причиной из справочника проходит прежнюю проверку — откат упал бы только на
    // комментарии, который он удаляет вместе со столбцом.
    const deal = await openDeal(projectA)
    await update(projectA.id, deal, {
      ...lost,
      lost_reason_id: projectA.reasonId,
      lost_comment: 'Повернеться навесні',
    })
    await owner
      .updateTable('deal')
      .set({
        status: 'open',
        lost_at: null,
        lost_reason_id: null,
        lost_reason_text: null,
        lost_comment: null,
      })
      .where('status', '=', 'lost')
      .where('lost_reason_text', 'is not', null)
      .execute()
    const down = await createMigrator(owner).migrateTo(BEFORE)
    expect(String(down.error)).toMatch(/комментари/)
    expect(await row(deal)).toMatchObject({
      status: 'lost',
      lost_reason_id: projectA.reasonId,
      lost_comment: 'Повернеться навесні',
    })
    const { rows } = await sql<{ name: string }>`
      select name from kysely_migration where name = ${MIGRATION}
    `.execute(owner)
    expect(rows).toHaveLength(1)
  })

  it('откат возвращает прежнюю проверку, повторное применение — новые столбцы', async () => {
    // Сделки со свободной причиной откат не пропустит: проверяем на базе без них.
    await owner
      .updateTable('deal')
      .set({
        status: 'open',
        lost_at: null,
        lost_reason_id: null,
        lost_reason_text: null,
        lost_comment: null,
      })
      .where('status', '=', 'lost')
      .execute()
    // Откат до BEFORE снимает и все более поздние миграции: список — по папке миграций, чтобы
    // следующая миграция не ломала этот тест.
    const after = await migrationsAfter(owner, BEFORE)
    expect(after[0]).toBe(MIGRATION)
    const down = await createMigrator(owner).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual(
      [...after].reverse().map((name) => [name, 'Down', 'Success']),
    )
    const { rows } = await sql<{ name: string }>`
      select conname as name from pg_constraint
      where conrelid = 'public.deal'::regclass and conname like 'deal_lost%'
      order by conname
    `.execute(owner)
    expect(rows.map((r) => r.name)).toEqual([
      'deal_lost_at',
      'deal_lost_has_reason',
      'deal_lost_reason_fkey',
    ])
    const up = await migrateToLatest(owner)
    expect(up.map((r) => [r.migrationName, r.status])).toEqual(
      after.map((name) => [name, 'Success']),
    )
  })
})
