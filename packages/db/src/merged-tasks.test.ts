import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { up } from '../migrations/0066_merged_tasks.ts'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Задачи прежних слияний (тикет crm-pipedrive-look/88, миграция 0066_merged_tasks): задачи и связи
// задач, оставшиеся на скрытых записях, переходят к оставшимся, а перешедшее записано в
// merge_moved_item. Откат такого слияния через API — apps/api/src/merge/tasks.test.ts. Имена и
// темы — выдуманные.

const BEFORE = '0064_sign_in_attempt'
const MIGRATION = '0066_merged_tasks'

const MERGED_AT = ['2026-10-01T08:00:00.000Z', '2026-10-02T08:00:00.000Z'] as const
const UPDATED_AT = '2026-10-03T08:00:00.000Z'

describe('задачи прежних слияний (0066_merged_tasks)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let counter = 0

  interface Place {
    project: string
    pipeline: string
    stage: string
    type: string
  }
  let main: Place
  let other: Place

  // Данные до миграции: названия — роль записи в слиянии.
  const deal = {
    a: '',
    b: '',
    c: '',
    undone: '',
    kept: '',
    again: '',
    orphan: '',
    otherMerged: '',
    otherSurvivor: '',
  }
  const contact = { a: '', b: '', c: '', third: '' }
  const merge = {
    undoneFirst: '',
    again: '',
    dealAB: '',
    dealBC: '',
    contactAB: '',
    contactBC: '',
    other: '',
  }
  const task = {
    open: '',
    done: '',
    trashed: '',
    ofB: '',
    ofC: '',
    ofOrphan: '',
    ofUndone: '',
    ofAgain: '',
    ofOther: '',
    person: '',
    sharedAB: '',
    sharedAC: '',
  }

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const before = await createMigrator(db).migrateTo(BEFORE)
    expect(before.error).toBeUndefined()
    await db
      .insertInto('user')
      .values({ id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' })
      .execute()
    main = await placeOf('main')
    other = await placeOf('other')

    // Цепочка сделок: A слита в B, потом B — в C.
    deal.c = await dealOf(main)
    deal.b = await dealOf(main)
    deal.a = await dealOf(main)
    task.open = await taskOf(main, { deal_id: deal.a })
    task.done = await taskOf(main, { deal_id: deal.a, done_at: UPDATED_AT })
    task.trashed = await taskOf(main, { deal_id: deal.a, deleted_at: UPDATED_AT })
    task.ofB = await taskOf(main, { deal_id: deal.b })
    task.ofC = await taskOf(main, { deal_id: deal.c })
    merge.dealAB = await mergeOf(main, 'deal', deal.b, deal.a, MERGED_AT[0])
    merge.dealBC = await mergeOf(main, 'deal', deal.c, deal.b, MERGED_AT[1])
    // Слияние отменили: сделка снова в работе и держит свою задачу.
    deal.undone = await dealOf(main)
    deal.kept = await dealOf(main)
    task.ofUndone = await taskOf(main, { deal_id: deal.undone })
    await mergeOf(main, 'deal', deal.kept, deal.undone, MERGED_AT[0], true)
    // Отменили и слили снова в ту же сделку: перешедшее — у второго слияния.
    deal.again = await dealOf(main)
    task.ofAgain = await taskOf(main, { deal_id: deal.again })
    merge.undoneFirst = await mergeOf(main, 'deal', deal.kept, deal.again, MERGED_AT[0], true)
    merge.again = await mergeOf(main, 'deal', deal.kept, deal.again, MERGED_AT[1])
    // Скрыта без записи слияния: куда перенести с возможностью отката, не известно.
    deal.orphan = await dealOf(main)
    task.ofOrphan = await taskOf(main, { deal_id: deal.orphan })
    await hide('deal', deal.orphan, deal.kept, MERGED_AT[0])
    // Другой проект.
    deal.otherSurvivor = await dealOf(other)
    deal.otherMerged = await dealOf(other)
    task.ofOther = await taskOf(other, { deal_id: deal.otherMerged })
    merge.other = await mergeOf(other, 'deal', deal.otherSurvivor, deal.otherMerged, MERGED_AT[0])

    // Цепочка контактов: A слит в B, потом B — в C.
    contact.a = await contactOf(main)
    contact.b = await contactOf(main)
    contact.c = await contactOf(main)
    contact.third = await contactOf(main)
    task.person = await taskOf(main, {}, [contact.a, contact.third])
    task.sharedAB = await taskOf(main, {}, [contact.a, contact.b])
    task.sharedAC = await taskOf(main, {}, [contact.a, contact.c])
    merge.contactAB = await mergeOf(main, 'contact', contact.b, contact.a, MERGED_AT[0])
    merge.contactBC = await mergeOf(main, 'contact', contact.c, contact.b, MERGED_AT[1])

    const migrated = await migrateToLatest(db)
    expect(migrated.map((r) => r.migrationName)).toContain(MIGRATION)
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  // ---- Данные --------------------------------------------------------------------------------

  async function placeOf(code: string): Promise<Place> {
    const project = (await createProject(db, { code, name: `Проєкт ${code}` })).id
    const role = await db
      .insertInto('role')
      .values({ project_id: project, name: 'Менеджер (тест)', permissions: '{}' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('project_member')
      .values({ project_id: project, user_id: 'author', role_id: role.id })
      .execute()
    const pipeline = await db
      .insertInto('pipeline')
      .values({ project_id: project, code: 'main', name: 'Продажі', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await db
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const type = await db
      .insertInto('task_type')
      .values({ project_id: project, name: 'Дзвінок (тест)', icon: 'call', sort: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { project, pipeline: pipeline.id, stage: stage.id, type: type.id }
  }

  async function contactOf(place: Place): Promise<string> {
    const row = await db
      .insertInto('contact')
      .values({ project_id: place.project, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function dealOf(place: Place): Promise<string> {
    const row = await db
      .insertInto('deal')
      .values({
        project_id: place.project,
        title: `Угода ${++counter}`,
        pipeline_id: place.pipeline,
        stage_id: place.stage,
        primary_contact_id: await contactOf(place),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function taskOf(
    place: Place,
    values: { deal_id?: string; done_at?: string; deleted_at?: string },
    people: string[] = [],
  ): Promise<string> {
    const { id } = await db
      .insertInto('task')
      .values({
        project_id: place.project,
        type_id: place.type,
        subject: `Задача ${++counter}`,
        start_date: '2026-10-05',
        end_date: '2026-10-05',
        owner_id: 'author',
        created_by: 'author',
        deal_id: values.deal_id ?? null,
        done_at: values.done_at ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await sql`
      update task set updated_at = ${UPDATED_AT}, deleted_at = ${values.deleted_at ?? null}
        where id = ${id}
    `.execute(db)
    for (const person of people) {
      await db
        .insertInto('task_contact')
        .values({ project_id: place.project, task_id: id, contact_id: person })
        .execute()
    }
    return id
  }

  const hide = (entity: 'deal' | 'contact', id: string, survivor: string, at: string) =>
    sql`
      update ${sql.table(entity)} set merged_into_id = ${survivor}, merged_at = ${at}
        where id = ${id}
    `.execute(db)

  /** Слияние, как его писал прежний код: без строк о задачах; `undone` — уже отменённое. */
  async function mergeOf(
    place: Place,
    entity: 'deal' | 'contact',
    survivor: string,
    merged: string,
    at: string,
    undone = false,
  ): Promise<string> {
    const { rows } = await sql<{ id: string }>`
      insert into merge_record (project_id, entity_type, survivor_id, merged_id, merged_by,
          merged_at, undo_until, undone_by, undone_at)
        values (${place.project}, ${entity}, ${survivor}, ${merged}, 'author', ${at},
          ${at}::timestamptz + interval '30 days', ${undone ? 'author' : null},
          ${undone ? UPDATED_AT : null})
        returning id
    `.execute(db)
    if (!undone) await hide(entity, merged, survivor, at)
    return rows[0]?.id ?? ''
  }

  // ---- Чтение --------------------------------------------------------------------------------

  const stateOf = async (id: string) => {
    const row = await db
      .selectFrom('task')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    return {
      deal: row.deal_id,
      owner: row.owner_id,
      done: row.done_at !== null,
      trashed: row.deleted_at !== null,
      updated: new Date(row.updated_at).toISOString(),
    }
  }

  const peopleOf = async (id: string) =>
    (
      await db
        .selectFrom('task_contact')
        .select('contact_id')
        .where('task_id', '=', id)
        .orderBy('contact_id')
        .execute()
    ).map((row) => row.contact_id)

  const itemsOf = async (mergeId: string) =>
    (
      await db
        .selectFrom('merge_moved_item')
        .select(['kind', 'item_id', 'value', 'project_id'])
        .where('merge_id', '=', mergeId)
        .execute()
    ).map((row) => [row.kind, row.item_id, row.value])

  const historyOf = async (id: string) =>
    (
      await sql<{ field: string; before: unknown; after: unknown; actor_id: string | null }>`
        select field, before, after, actor_id from change_log
          where entity_type = 'task' and entity_id = ${id}
      `.execute(db)
    ).rows

  const total = async () =>
    (
      await sql<{ items: number; history: number }>`
        select (select count(*)::int from merge_moved_item) as items,
          (select count(*)::int from change_log) as history
      `.execute(db)
    ).rows[0]

  const sorted = (rows: unknown[][]) =>
    [...rows].sort((a, b) => String(a[1]).localeCompare(String(b[1])))

  // ---- Проверки ------------------------------------------------------------------------------

  it('задачи цепочки сделок — у последней оставшейся; состояние и «оновлено» прежние', async () => {
    const same = { deal: deal.c, owner: 'author', updated: UPDATED_AT }
    expect(await stateOf(task.open)).toEqual({ ...same, done: false, trashed: false })
    expect(await stateOf(task.done)).toEqual({ ...same, done: true, trashed: false })
    expect(await stateOf(task.trashed)).toEqual({ ...same, done: false, trashed: true })
    expect(await stateOf(task.ofB)).toEqual({ ...same, done: false, trashed: false })
  })

  it('перешедшее записано по шагам цепочки, своя задача оставшейся — нигде', async () => {
    const ofA = [task.open, task.done, task.trashed].map((id) => ['task', id, null])
    expect(sorted(await itemsOf(merge.dealAB))).toEqual(sorted(ofA))
    expect(sorted(await itemsOf(merge.dealBC))).toEqual(sorted([...ofA, ['task', task.ofB, null]]))
    expect(await historyOf(task.ofC)).toEqual([])
    expect(await historyOf(task.ofB)).toEqual([
      { field: 'dealId', before: deal.b, after: deal.c, actor_id: null },
    ])
  })

  it('связи задач со слитыми контактами — у последнего оставшегося, один раз', async () => {
    expect(await peopleOf(task.person)).toEqual([contact.c, contact.third].sort())
    expect(await peopleOf(task.sharedAB)).toEqual([contact.c])
    expect(await peopleOf(task.sharedAC)).toEqual([contact.c])
    expect(sorted(await itemsOf(merge.contactAB))).toEqual(
      sorted([
        ['task_contact', task.person, { shared: false }],
        ['task_contact', task.sharedAB, { shared: true }],
        ['task_contact', task.sharedAC, { shared: false }],
      ]),
    )
    expect(sorted(await itemsOf(merge.contactBC))).toEqual(
      sorted([
        ['task_contact', task.person, { shared: false }],
        ['task_contact', task.sharedAB, { shared: false }],
        ['task_contact', task.sharedAC, { shared: true }],
      ]),
    )
    const history = await historyOf(task.sharedAC)
    expect(history).toHaveLength(2)
    expect(history).toContainEqual({
      field: 'contactIds',
      before: [contact.a, contact.c].sort(),
      after: [contact.b, contact.c].sort(),
      actor_id: null,
    })
    expect(history).toContainEqual({
      field: 'contactIds',
      before: [contact.b, contact.c].sort(),
      after: [contact.c],
      actor_id: null,
    })
  })

  it('отменённое слияние и скрытая запись без слияния — без изменений', async () => {
    expect((await stateOf(task.ofUndone)).deal).toBe(deal.undone)
    expect((await stateOf(task.ofOrphan)).deal).toBe(deal.orphan)
    expect(await historyOf(task.ofUndone)).toEqual([])
    expect(await historyOf(task.ofOrphan)).toEqual([])
  })

  it('слияние отменили и сделали снова: перешедшее записано у действующего', async () => {
    expect((await stateOf(task.ofAgain)).deal).toBe(deal.kept)
    expect(await itemsOf(merge.again)).toEqual([['task', task.ofAgain, null]])
    expect(await itemsOf(merge.undoneFirst)).toEqual([])
  })

  it('каждый проект — со своими записями', async () => {
    expect((await stateOf(task.ofOther)).deal).toBe(deal.otherSurvivor)
    expect(await itemsOf(merge.other)).toEqual([['task', task.ofOther, null]])
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from merge_moved_item i
        join merge_record m on m.id = i.merge_id
        join task t on t.id = i.item_id
        where i.project_id <> m.project_id or i.project_id <> t.project_id
    `.execute(db)
    expect(rows[0]?.n).toBe(0)
  })

  it('задачи слитых записей находит по индексам: таблицу задач целиком не читает', async () => {
    const rollback = new Error('откат')
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`
          insert into task (project_id, type_id, subject, start_date, end_date, owner_id, created_by)
            select ${main.project}, ${main.type}, 'Задача ' || n, '2026-10-05', '2026-10-05',
                'author', 'author'
              from generate_series(1, 20000) n
        `.execute(trx)
        // Снова как до миграции: живая задача и задача в корзине — на скрытой сделке.
        await sql`
          update task set deal_id = ${deal.again} where id in (${task.ofAgain}, ${task.trashed})
        `.execute(trx)
        await sql`analyze task, task_contact, deal, contact`.execute(trx)
        const scans = async () =>
          (
            await sql<{ n: number }>`
              select seq_scan::int as n from pg_stat_xact_user_tables where relname = 'task'
            `.execute(trx)
          ).rows[0]?.n
        const before = await scans()
        await up(trx as unknown as Kysely<unknown>)
        expect(await scans()).toBe(before)
        const { rows } = await sql<{ deal_id: string }>`
          select deal_id from task where id in (${task.ofAgain}, ${task.trashed})
        `.execute(trx)
        expect(rows.map((row) => row.deal_id)).toEqual([deal.kept, deal.kept])
        throw rollback
      }),
    ).rejects.toBe(rollback)
  })

  it('повтор ничего не меняет', async () => {
    const before = await total()
    await up(db as Kysely<unknown>)
    expect(await total()).toEqual(before)
  })
})
