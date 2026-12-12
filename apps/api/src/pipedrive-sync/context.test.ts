import { type Database, withProject } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applySourceTimes, SOURCE_TIME_COLUMNS, withSyncProject } from './context.ts'
import { type SyncDatabase, type SyncProject, startSyncDatabase } from './test-db.ts'

// Контекст записи синхронизации (тикет crm-pipedrive-sync/02): флаг app.sync_source, обход
// deal_touch (0040) и время из Pipedrive (pipedrive_apply_source_times, 0059). Ролью приложения.

let sync: SyncDatabase

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_context_test')
})

afterAll(async () => {
  await sync?.stop()
})

const PAST = '2024-03-05T10:20:30.000Z'
const LATER = '2024-04-06T11:22:33.000Z'
const STAGE_AT = '2024-05-07T12:13:14.000Z'

/** Время сделки — служебной ролью, мимо RLS. */
async function dealTimes(dealId: string) {
  return sync.owner
    .selectFrom('deal')
    .select(['created_at', 'updated_at', 'stage_changed_at'])
    .where('id', '=', dealId)
    .executeTakeFirstOrThrow()
}

/** Входы сделки в этапы — служебной ролью. */
async function stageEntries(dealId: string) {
  return sync.owner
    .selectFrom('deal_stage_entry')
    .select(['stage_id', 'entered_at'])
    .where('deal_id', '=', dealId)
    .orderBy('entered_at')
    .execute()
}

/** Ссылка Pipedrive на запись в текущем проекте транзакции. */
async function linkPipedrive(
  trx: Transaction<Database>,
  entityType: string,
  entityId: string,
  pipedriveId: string,
) {
  await sql`
    insert into external_link (project_id, entity_type, entity_id, source, external_id)
    values (current_setting('app.project_id')::uuid, ${entityType}, ${entityId}, 'pipedrive',
      ${pipedriveId})
  `.execute(trx)
}

/** Сделка, вставленная синхронизацией (ролью приложения), со ссылкой Pipedrive. */
async function insertSyncedDeal(project: SyncProject, pipedriveId: string): Promise<string> {
  const contactId = await sync.createContact(project)
  return withSyncProject(sync.appDb, project.id, async (trx) => {
    const deal = await trx
      .insertInto('deal')
      .values({
        project_id: project.id,
        title: `Pipedrive ${pipedriveId}`,
        pipeline_id: project.pipelineId,
        stage_id: project.stages[1],
        primary_contact_id: contactId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await linkPipedrive(trx, 'deal', deal.id, pipedriveId)
    return deal.id
  })
}

describe('withSyncProject', () => {
  it('выставляет проект и app.sync_source = pipedrive только на свою транзакцию', async () => {
    const { a } = sync.projects
    const inside = await withSyncProject(sync.appDb, a.id, (trx) =>
      sql<{ project: string; source: string }>`
        select current_setting('app.project_id', true) as project,
          current_setting('app.sync_source', true) as source
      `.execute(trx),
    )
    expect(inside.rows).toEqual([{ project: a.id, source: 'pipedrive' }])

    const plain = await withProject(sync.appDb, a.id, (trx) =>
      sql<{ source: string | null }>`
        select current_setting('app.sync_source', true) as source
      `.execute(trx),
    )
    expect(plain.rows[0]?.source ?? '').not.toBe('pipedrive')
  })

  it('RLS действует: внутри withSyncProject(A) сделки B не видны', async () => {
    const { a, b } = sync.projects
    const dealB = await sync.createDeal(b, 'Угода B')
    const seen = await withSyncProject(sync.appDb, a.id, (trx) =>
      trx.selectFrom('deal').select('id').where('id', '=', dealB).execute(),
    )
    expect(seen).toEqual([])
  })

  it('новая заметка к сделке в withSyncProject не меняет deal.updated_at, через withProject — меняет', async () => {
    const { a } = sync.projects
    const dealId = await sync.createDeal(a, 'Угода з нотатками')
    await sync.owner
      .updateTable('deal')
      .set({ updated_at: PAST })
      .where('id', '=', dealId)
      .execute()

    const note = (trx: Transaction<Database>) =>
      trx
        .insertInto('note')
        .values({ project_id: a.id, deal_id: dealId, text: 'Нотатка', author_id: sync.userId })
        .execute()

    await withSyncProject(sync.appDb, a.id, note)
    expect((await dealTimes(dealId)).updated_at.toISOString()).toBe(PAST)

    await withProject(sync.appDb, a.id, note)
    expect((await dealTimes(dealId)).updated_at.getTime()).toBeGreaterThan(Date.parse(PAST))
  })
})

describe('applySourceTimes (pipedrive_apply_source_times)', () => {
  it('SOURCE_TIME_COLUMNS — ровно столбцы времени, которые роль приложения не вставляет (как SOURCE_TIMES 0059)', async () => {
    const { rows } = await sql<{ table: string; column: string }>`
      select c.table_name as "table", c.column_name as "column"
      from information_schema.columns c
      where c.table_schema = 'public'
        and c.table_name in ('deal', 'contact', 'organization', 'note', 'file', 'task')
        and c.column_name in ('created_at', 'updated_at', 'stage_changed_at')
        and not has_column_privilege('alpi_app', c.table_name, c.column_name, 'INSERT')
    `.execute(sync.owner)
    const fromDb = rows.map((r) => `${r.table}.${r.column}`).sort()
    const listed = Object.entries(SOURCE_TIME_COLUMNS)
      .flatMap(([table, columns]) => columns.map((column) => `${table}.${column}`))
      .sort()
    expect(listed).toEqual(fromDb)
  })

  it('сделка: created_at, updated_at, stage_changed_at из Pipedrive, вход в текущий этап — тоже', async () => {
    const { a } = sync.projects
    const dealId = await insertSyncedDeal(a, '501')
    // Триггер deal_stage_entry записал вход на этап «сейчас».
    expect((await stageEntries(dealId)).map((e) => e.stage_id)).toEqual([a.stages[1]])

    await withSyncProject(sync.appDb, a.id, (trx) =>
      applySourceTimes(trx, 'deal', dealId, {
        created_at: PAST,
        updated_at: new Date(LATER),
        stage_changed_at: STAGE_AT,
      }),
    )

    const times = await dealTimes(dealId)
    expect(times.created_at.toISOString()).toBe(PAST)
    expect(times.updated_at.toISOString()).toBe(LATER)
    expect(times.stage_changed_at.toISOString()).toBe(STAGE_AT)
    const entries = await stageEntries(dealId)
    expect(entries.map((e) => [e.stage_id, e.entered_at.toISOString()])).toEqual([
      [a.stages[1], STAGE_AT],
    ])

    // Повтор с тем же временем — без ошибки и без второй строки входа.
    await withSyncProject(sync.appDb, a.id, (trx) =>
      applySourceTimes(trx, 'deal', dealId, { stage_changed_at: STAGE_AT }),
    )
    expect(await stageEntries(dealId)).toHaveLength(1)
  })

  it('заметка: created_at из Pipedrive', async () => {
    const { a } = sync.projects
    const dealId = await insertSyncedDeal(a, '502')
    const noteId = await withSyncProject(sync.appDb, a.id, async (trx) => {
      const note = await trx
        .insertInto('note')
        .values({ project_id: a.id, deal_id: dealId, text: 'З Pipedrive', author_id: sync.userId })
        .returning('id')
        .executeTakeFirstOrThrow()
      await linkPipedrive(trx, 'note', note.id, '9001')
      await applySourceTimes(trx, 'note', note.id, { created_at: PAST })
      return note.id
    })
    const note = await sync.owner
      .selectFrom('note')
      .select('created_at')
      .where('id', '=', noteId)
      .executeTakeFirstOrThrow()
    expect(note.created_at.toISOString()).toBe(PAST)
  })

  describe('ошибка без изменений', () => {
    it('без флага app.sync_source (withProject)', async () => {
      const { a } = sync.projects
      const dealId = await insertSyncedDeal(a, '503')
      const before = await dealTimes(dealId)
      await expect(
        withProject(sync.appDb, a.id, (trx) =>
          applySourceTimes(trx, 'deal', dealId, { created_at: PAST }),
        ),
      ).rejects.toThrow(/app\.sync_source/)
      expect(await dealTimes(dealId)).toEqual(before)
    })

    it('без проекта в транзакции', async () => {
      const { a } = sync.projects
      const dealId = await insertSyncedDeal(a, '504')
      const before = await dealTimes(dealId)
      await expect(
        sync.appDb.transaction().execute(async (trx) => {
          await sql`select set_config('app.sync_source', 'pipedrive', true)`.execute(trx)
          await applySourceTimes(trx, 'deal', dealId, { created_at: PAST })
        }),
      ).rejects.toThrow(/проект не выставлен/)
      expect(await dealTimes(dealId)).toEqual(before)
    })

    it('сделка без ссылки pipedrive (создана в CRM)', async () => {
      const { a } = sync.projects
      const dealId = await sync.createDeal(a, 'Угода CRM')
      const before = await dealTimes(dealId)
      await expect(
        withSyncProject(sync.appDb, a.id, (trx) =>
          applySourceTimes(trx, 'deal', dealId, { created_at: PAST }),
        ),
      ).rejects.toThrow(/не связана с Pipedrive/)
      expect(await dealTimes(dealId)).toEqual(before)
    })

    it('сделка другого проекта — и со ссылкой в своём проекте, и с подложной ссылкой в текущем', async () => {
      const { a, b } = sync.projects
      const dealB = await insertSyncedDeal(b, '505')
      const before = await dealTimes(dealB)
      await expect(
        withSyncProject(sync.appDb, a.id, (trx) =>
          applySourceTimes(trx, 'deal', dealB, { created_at: PAST }),
        ),
      ).rejects.toThrow(/не связана с Pipedrive/)
      await expect(
        withSyncProject(sync.appDb, a.id, async (trx) => {
          await linkPipedrive(trx, 'deal', dealB, '506')
          await applySourceTimes(trx, 'deal', dealB, { created_at: PAST })
        }),
      ).rejects.toThrow(/не связана с Pipedrive/)
      expect(await dealTimes(dealB)).toEqual(before)
    })

    it('столбец вне белого списка или неизвестная сущность', async () => {
      const { a } = sync.projects
      const dealId = await insertSyncedDeal(a, '507')
      const before = await dealTimes(dealId)
      for (const times of [
        { won_at: PAST },
        { deleted_at: PAST },
        { created_at: PAST, project_id: a.id },
        {},
      ]) {
        await expect(
          withSyncProject(sync.appDb, a.id, (trx) =>
            applySourceTimes(trx, 'deal', dealId, times as never),
          ),
        ).rejects.toThrow(/не принимает время Pipedrive/)
      }
      await expect(
        withSyncProject(sync.appDb, a.id, (trx) =>
          applySourceTimes(trx, 'project' as never, a.id, { created_at: PAST }),
        ),
      ).rejects.toThrow(/не принимает время Pipedrive/)
      await expect(
        withSyncProject(sync.appDb, a.id, (trx) =>
          applySourceTimes(trx, 'file', dealId, { updated_at: PAST } as never),
        ),
      ).rejects.toThrow(/не принимает время Pipedrive/)
      expect(await dealTimes(dealId)).toEqual(before)
    })
  })
})
