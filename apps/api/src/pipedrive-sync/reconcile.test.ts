import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runPipedriveSyncCli } from '../cli/pipedrive-sync.ts'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { stubContactKey } from './deals.ts'
import { guardRepeatedPages, LOAD_MAX_PAGES } from './entities.ts'
import { raiseIssue } from './links.ts'
import { deal, LOAD_TOKEN, person } from './load-fake.ts'
import type { SyncOptions } from './poll.ts'
import { RECONCILE_STATE_ENTITY, type ReconcileResult, runReconcile } from './reconcile.ts'
import { FAKE_LEAD_ID, FAKE_LEAD_PERSON, fakeSyncPipedrive, type SyncFake } from './sync-fake.ts'

// Ночная полная сверка Pipedrive и CRM (тикет crm-pipedrive-sync/16): настоящий PostgreSQL,
// первичная загрузка командой `pipedrive-sync load`, затем сверки ролью приложения против
// изменяемого поддельного Pipedrive (sync-fake.ts). Данные выдуманные. Тесты идут по порядку и
// продолжают состояние базы и фейка.

const NOW = new Date('2026-12-14T02:00:00Z')
const T4 = '2026-01-10T10:00:00Z'
const T5 = '2026-02-10T10:00:00Z'

let testDb: TestDatabase
let owner: Kysely<Database>
let app: Kysely<Database>
let ownerUrl: string
let appUrl: string
let archive: string
let alpi: string
let franch: string
let fake: SyncFake
const logs: string[] = []

async function newProject(code: string): Promise<string> {
  const { id } = await owner
    .insertInto('project')
    .values({ code, name: code })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

beforeAll(async () => {
  testDb = await startTestDatabase()
  ownerUrl = testDb.connectionString
  owner = createDb(ownerUrl)
  await migrateToLatest(owner)
  const password = randomBytes(16).toString('hex')
  await sql`create role reconcile_app login password ${sql.lit(password)} in role alpi_app`.execute(
    owner,
  )
  const url = new URL(ownerUrl)
  url.username = 'reconcile_app'
  url.password = password
  appUrl = url.href
  app = createDb(appUrl)
  archive = mkdtempSync(join(tmpdir(), 'pipedrive-reconcile-'))
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  fake = fakeSyncPipedrive()
})

afterAll(async () => {
  await app?.destroy()
  await owner?.destroy()
  await testDb?.stop()
})

async function cli(args: string[]) {
  const lines: string[] = []
  const exit = await runPipedriveSyncCli(args, {
    env: {
      PIPEDRIVE_API_TOKEN: LOAD_TOKEN,
      DATABASE_URL: appUrl,
      MIGRATION_DATABASE_URL: ownerUrl,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
    },
    cwd: archive,
    out: { log: (m) => lines.push(m), error: (m) => lines.push(m) },
    fetch: fake.fetch,
    now: () => NOW,
    sleep: async () => {},
  })
  return { exit, output: lines.join('\n') }
}

function options(): SyncOptions {
  return {
    db: app,
    client: guardRepeatedPages(
      createPipedriveClient({
        token: LOAD_TOKEN,
        fetch: fake.fetch,
        sleep: async () => {},
        now: () => NOW.getTime(),
        maxPages: LOAD_MAX_PAGES,
      }),
    ),
    now: () => NOW,
    log: (m) => logs.push(m),
  }
}

const reconcile = () => runReconcile(options())

function setDeal(n: number, extra: Record<string, unknown>) {
  fake.state.deals.set(1000 + n, deal(n, extra))
}

type Linked = 'deal' | 'task' | 'note' | 'contact' | 'organization' | 'deal_product'

/** Копия записи Pipedrive в проекте (по ссылке), служебной ролью; нет — null. */
async function copy(entity: Linked, projectId: string, pipedriveId: number | string) {
  const { rows } = await sql<Record<string, unknown>>`
    select t.* from external_link l join ${sql.table(entity)} t on t.id::text = l.entity_id
    where l.project_id = ${projectId} and l.entity_type = ${entity} and l.source = 'pipedrive'
      and l.external_id = ${String(pipedriveId)}
  `.execute(owner)
  return rows[0] ?? null
}

/** Сделка-лид (ссылка `lead`) в проекте ALPI; нет — null. */
async function leadDeal(leadId: string) {
  const { rows } = await sql<{ id: string; deleted_at: Date | null }>`
    select d.id, d.deleted_at from external_link l join deal d on d.id::text = l.entity_id
    where l.project_id = ${alpi} and l.entity_type = 'lead' and l.external_id = ${leadId}
  `.execute(owner)
  return rows[0] ?? null
}

async function rowById(table: 'contact' | 'organization', id: unknown) {
  return owner
    .selectFrom(table)
    .select(['id', 'deleted_at', 'owner_id'])
    .where('id', '=', String(id))
    .executeTakeFirst()
}

/** Контакты задачи CRM (task_contact). */
async function taskContacts(taskId: unknown) {
  const rows = await owner
    .selectFrom('task_contact')
    .select('contact_id')
    .where('task_id', '=', String(taskId))
    .orderBy('contact_id')
    .execute()
  return rows.map((r) => r.contact_id)
}

async function snapshot() {
  const out: Record<string, unknown> = {}
  for (const table of ['deal', 'contact', 'organization', 'task', 'note', 'deal_product']) {
    const { rows } = await sql<{ n: number; at: Date | null }>`
      select count(*)::int as n, max(updated_at) as at from ${sql.table(table)}
    `.execute(owner)
    out[table] = rows[0]
  }
  const { rows } = await sql<{ n: number }>`select count(*)::int as n from external_link`.execute(
    owner,
  )
  out.external_link = rows[0]?.n
  return out
}

function entity(result: ReconcileResult, name: string) {
  const found = result.entities.find((e) => e.name === name)
  if (!found) throw new Error(`нет сущности ${name} в итоге сверки`)
  return found
}

async function issue(entityName: string, pipedriveId: number, code: string) {
  return owner
    .selectFrom('pipedrive_issue')
    .select(['resolved_at', 'source_time'])
    .where('entity', '=', entityName)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', '=', code)
    .executeTakeFirst()
}

describe('ночная сверка Pipedrive', () => {
  it('без проекта в зеркале сверка ничего не читает', async () => {
    expect((await cli(['route', 'set', '1', 'alpi'])).exit).toBe(0)
    expect((await cli(['route', 'set', '2', 'franch'])).exit).toBe(0)
    fake.mark()
    expect((await reconcile()).status).toBe('no-mirror')
    expect(fake.paths()).toEqual([])
  })

  it('после загрузки повторная сверка ничего не пишет; итог сохранён для отчёта', async () => {
    const load = await cli(['load', '--project', `alpi=${alpi}`, '--project', `franch=${franch}`])
    expect(load.exit, load.output).toBe(0)
    expect((await reconcile()).status).toBe('done')
    const before = await snapshot()
    const second = await reconcile()
    expect(second.status).toBe('done')
    expect(await snapshot()).toEqual(before)
    expect(second.entities.map((e) => [e.name, e.rewritten])).toEqual([
      ['user', 0],
      ['dictionary', 0],
      ['field', 0],
      ['organization', 0],
      ['contact', 0],
      ['deal', 0],
      ['lead', 0],
      ['deal_product', 0],
      ['task', 0],
      ['note', 0],
    ])

    const state = await owner
      .selectFrom('pipedrive_cursor')
      .select(['backfill_state', 'last_full_at'])
      .where('entity', '=', RECONCILE_STATE_ENTITY)
      .executeTakeFirstOrThrow()
    expect(new Date(state.last_full_at ?? 0).toISOString()).toBe(NOW.toISOString())
    const saved = state.backfill_state as { at: string; pipelines: unknown[]; entities: unknown[] }
    expect(saved.at).toBe(NOW.toISOString())
    expect(saved.pipelines.length).toBeGreaterThan(0)
    expect(saved.entities).toHaveLength(second.entities.length)
    // Без персональных данных: только числа, коды и id.
    expect(JSON.stringify(saved)).not.toMatch(/Особа-Тест|Угода|example\.test/)
    const dealCursor = await owner
      .selectFrom('pipedrive_cursor')
      .select('last_full_at')
      .where('entity', '=', 'deal')
      .executeTakeFirstOrThrow()
    expect(new Date(dealCursor.last_full_at ?? 0).toISOString()).toBe(NOW.toISOString())
  })

  it('сделка, удалённая в Pipedrive, — в корзине CRM, не стёрта', async () => {
    fake.state.deals.delete(1011)
    fake.state.activities.delete(3011)
    fake.mark()
    const result = await reconcile()
    expect(fake.paths()).toContain('/api/v2/deals/1011')
    expect(entity(result, 'deal').gone.trashed).toBe(1)
    const trashed = await copy('deal', alpi, 1011)
    expect(trashed).not.toBeNull()
    expect(trashed?.deleted_at).not.toBeNull()
  })

  it('лид, на одну сверку пропавший из списков Pipedrive (сдвиг страниц), в корзину не уходит (тикет 16, ревью круга 1)', async () => {
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
    const saved = fake.state.leads.get(FAKE_LEAD_ID)
    fake.state.leads.delete(FAKE_LEAD_ID)
    const missing = await reconcile()
    expect(entity(missing, 'lead').gone.trashed).toBe(0)
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
    // Вернулся в список — следующая сверка его не удаляет: отсутствие не подряд.
    fake.state.leads.set(FAKE_LEAD_ID, saved ?? {})
    await reconcile()
    fake.state.leads.delete(FAKE_LEAD_ID)
    expect(entity(await reconcile(), 'lead').gone.trashed).toBe(0)
    fake.state.leads.set(FAKE_LEAD_ID, saved ?? {})
    await reconcile()
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
  })

  it('сверка, оборвавшаяся до проверки лидов, не оставляет следующей старый список пропавших (тикет 16, ревью круга 2)', async () => {
    const saved = fake.state.leads.get(FAKE_LEAD_ID)
    fake.state.leads.delete(FAKE_LEAD_ID)
    expect(entity(await reconcile(), 'lead').gone.trashed).toBe(0)
    // Лид вернулся, но следующая сверка оборвалась на чтении задач — до проверки лидов.
    fake.state.leads.set(FAKE_LEAD_ID, saved ?? {})
    fake.blockPath = '/api/v2/activities'
    try {
      await expect(reconcile()).rejects.toThrow()
    } finally {
      fake.blockPath = null
    }
    // Лид снова пропал: это первая сверка подряд без него — только запоминается.
    fake.state.leads.delete(FAKE_LEAD_ID)
    expect(entity(await reconcile(), 'lead').gone.trashed).toBe(0)
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
    fake.state.leads.set(FAKE_LEAD_ID, saved ?? {})
    await reconcile()
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
  })

  it('сверка, оборвавшаяся после проверки лидов, свой список пропавших сохраняет: следующая сверка без лида кладёт его в корзину (тикет 16, ревью круга 2)', async () => {
    const saved = fake.state.leads.get(FAKE_LEAD_ID)
    fake.state.leads.delete(FAKE_LEAD_ID)
    // Сделку 1021 удалили в Pipedrive; её перечитывание по id (после лидов) упирается в блокировку.
    fake.state.deals.delete(1021)
    fake.blockPath = '/api/v2/deals/1021'
    try {
      await expect(reconcile()).rejects.toThrow()
    } finally {
      fake.blockPath = null
    }
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
    expect(entity(await reconcile(), 'lead').gone.trashed).toBe(1)
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).not.toBeNull()
    expect((await copy('deal', alpi, 1021))?.deleted_at).not.toBeNull()
    fake.state.leads.set(FAKE_LEAD_ID, saved ?? {})
    await reconcile()
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
  })

  it('лид, которого нет две сверки подряд, — в корзине; вернулся той же версией — копия из корзины возвращается', async () => {
    const saved = fake.state.leads.get(FAKE_LEAD_ID)
    fake.state.leads.delete(FAKE_LEAD_ID)
    await reconcile()
    const second = await reconcile()
    expect(entity(second, 'lead').gone.trashed).toBe(1)
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).not.toBeNull()
    fake.state.leads.set(FAKE_LEAD_ID, saved ?? {})
    await reconcile()
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
  })

  it('лид, превращённый в сделку: после второй сверки подряд без лида он в корзине, сделка из него открыта (тикет 17)', async () => {
    const before = await leadDeal(FAKE_LEAD_ID)
    expect(before?.deleted_at).toBeNull()
    // Pipedrive удалил лид и создал открытую сделку той же персоны в основной воронке ALPI.
    fake.state.leads.delete(FAKE_LEAD_ID)
    setDeal(61, {
      person_id: FAKE_LEAD_PERSON,
      status: 'open',
      stage_id: 11,
      lost_time: null,
      close_time: null,
      lost_reason: null,
      products_count: 0,
      update_time: T4,
    })
    // Первая сверка без лида его только запоминает (удаление лида — две сверки подряд).
    expect(entity(await reconcile(), 'lead').gone.trashed).toBe(0)
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).toBeNull()
    const result = await reconcile()
    expect(entity(result, 'lead').gone.trashed).toBe(1)
    expect((await leadDeal(FAKE_LEAD_ID))?.deleted_at).not.toBeNull()
    const converted = await copy('deal', alpi, 1061)
    expect(converted?.deleted_at).toBeNull()
    expect(converted?.archived_at).toBeNull()
    const conflicts = await owner
      .selectFrom('pipedrive_issue')
      .select('pipedrive_id')
      .where('code', '=', 'OPEN_DEAL_CONFLICT')
      .where('resolved_at', 'is', null)
      .execute()
    expect(conflicts).toEqual([])
  })

  it('контакт, объединённый в Pipedrive, — ссылка у победителя, проигравший в корзине; сделки, задачи и заметки — у победителя без смены их версии', async () => {
    // Задача 3019 (сделка 1019, ALPI) — с персоной 913 (строка task_contact).
    fake.state.activities.set(3019, {
      ...fake.state.activities.get(3019),
      person_id: 913,
      update_time: T4,
    })
    await reconcile()
    const loser = await copy('contact', alpi, 913)
    const winner = await copy('contact', alpi, 923)
    expect(loser && winner).toBeTruthy()
    const task = await copy('task', alpi, 3019)
    expect(await taskContacts(task?.id)).toEqual([loser?.id])
    expect((await copy('note', alpi, 4013))?.contact_id).toBe(loser?.id)

    // Персона 913 (открытая сделка 1013, проигранная 1043, заметка 4013, задача 3019)
    // объединена в 923 (открытая сделка 1023 в той же воронке ALPI). Pipedrive переносит их на
    // победителя без смены update_time (тикет 16, ревью круга 1).
    const merged = fake.state.persons.get(913)
    fake.state.persons.delete(913)
    fake.state.byId.set('persons/913', { ...merged, merged_to_id: 923 })
    for (const id of [1013, 1043]) {
      fake.state.deals.set(id, { ...fake.state.deals.get(id), person_id: 923 })
    }
    fake.state.notes.set(4013, { ...fake.state.notes.get(4013), person_id: 923 })
    fake.state.activities.set(3019, { ...fake.state.activities.get(3019), person_id: 923 })

    const result = await reconcile()
    expect(entity(result, 'contact').gone.merged).toBe(1)
    expect(result.failed).toEqual([])
    expect((await copy('contact', alpi, 913))?.id).toBe(winner?.id)
    expect((await copy('contact', alpi, 923))?.deleted_at).toBeNull()
    expect((await rowById('contact', loser?.id))?.deleted_at).not.toBeNull()
    // Закрытая сделка, задача и заметка переносятся объединением; открытая 1013 упиралась в
    // открытую 1023 победителя (deal_one_open_per_contact) — её переписала сверка: контакт —
    // победитель, одна из двух открытых вытеснена по правилу OPEN_DEAL_CONFLICT, не потеряна.
    expect((await copy('deal', alpi, 1043))?.primary_contact_id).toBe(winner?.id)
    expect((await copy('deal', alpi, 1013))?.primary_contact_id).toBe(winner?.id)
    expect((await copy('note', alpi, 4013))?.contact_id).toBe(winner?.id)
    expect(await taskContacts(task?.id)).toEqual([winner?.id])
    // Заметку и задачу перенесло само объединение (его ждёт и опрос), не перезапись сверки.
    expect([entity(result, 'note').rewritten, entity(result, 'task').rewritten]).toEqual([0, 0])
    const open = await Promise.all([1013, 1023].map((id) => copy('deal', alpi, id)))
    expect(open.map((d) => d?.deleted_at)).toEqual([null, null])
    expect(open.filter((d) => d?.archived_at === null)).toHaveLength(1)
    expect((await issue('deal', 1013, 'OPEN_DEAL_CONFLICT'))?.resolved_at).toBeNull()
    // Следующая сверка той же версии сделку не трогает и не падает.
    expect(entity(await reconcile(), 'deal').result.failed).toEqual([])
    // Вытесненная сделка выиграна в Pipedrive — запись снимает её из архива и закрывает проблему.
    setDeal(13, { person_id: 923, status: 'won', won_time: T4, close_time: T4, update_time: T4 })
    await reconcile()
    expect((await copy('deal', alpi, 1013))?.archived_at).toBeNull()
    expect((await copy('deal', alpi, 1013))?.status).toBe('won')
    expect((await issue('deal', 1013, 'OPEN_DEAL_CONFLICT'))?.resolved_at).not.toBeNull()
  })

  it('запись, пропущенная опросом (update_time раньше курсора), дописана (долг 11)', async () => {
    setDeal(15, { title: 'Пропущена опитуванням', update_time: '2025-04-03T00:00:00Z' })
    const result = await reconcile()
    expect(entity(result, 'deal').rewritten).toBe(1)
    expect((await copy('deal', alpi, 1015))?.title).toBe('Пропущена опитуванням')
  })

  it('ссылки-заглушки no-person: сверка не трогает (долг 5)', async () => {
    setDeal(51, { person_id: null, update_time: T4 })
    await reconcile()
    const stub = await copy('contact', alpi, stubContactKey(1051))
    expect(stub?.deleted_at).toBeNull()
    fake.mark()
    const result = await reconcile()
    expect(fake.paths().filter((p) => /\/persons\/[^0-9]/.test(p) || /NaN/.test(p))).toEqual([])
    expect(entity(result, 'contact').gone).toEqual({
      trashed: 0,
      merged: 0,
      written: 0,
      skipped: 0,
    })
    expect((await copy('contact', alpi, stubContactKey(1051)))?.deleted_at).toBeNull()
  })

  it('строка товара, удалённая в Pipedrive без смены версии сделки, удалена и в CRM (долг 8)', async () => {
    expect(await copy('deal_product', franch, 7002)).not.toBeNull()
    fake.state.dealProducts.delete(7002)
    await reconcile()
    expect(await copy('deal_product', franch, 7002)).toBeNull()
    expect(await copy('deal_product', alpi, 7001)).not.toBeNull()
  })

  it('проблема заметки в другом проекте, оставшаяся после сбоя, закрывается версией не новее (долг 12)', async () => {
    // Заметка 4005 — в ALPI (сделка 1005). Во «Франче» осталась проблема её же версии (сбой
    // закрытия после коммита, тикет 14) и проблема более новой версии.
    const version = new Date('2025-05-03T10:45:00Z')
    await raiseIssue(app, {
      entity: 'note',
      pipedriveId: 4005,
      projectId: franch,
      code: 'NOTE_TEXT_INVALID',
      blocking: true,
      version,
    })
    await raiseIssue(app, {
      entity: 'note',
      pipedriveId: 4005,
      projectId: franch,
      code: 'NOTE_SOURCE_TOO_LONG',
      blocking: false,
      version: new Date(T5),
    })
    await reconcile()
    expect((await issue('note', 4005, 'NOTE_TEXT_INVALID'))?.resolved_at).not.toBeNull()
    expect((await issue('note', 4005, 'NOTE_SOURCE_TOO_LONG'))?.resolved_at).toBeNull()
  })

  it('организация, объединённая в Pipedrive: сделки, задачи и заметки — у победителя (долг 6)', async () => {
    // Сделка 1017, задача 3017 и новая заметка 4016 — у организации 801.
    setDeal(17, { org_id: 801, update_time: T4 })
    fake.state.activities.set(3017, {
      ...fake.state.activities.get(3017),
      org_id: 801,
      update_time: T4,
    })
    fake.state.notes.set(4016, {
      ...fake.state.notes.get(4002),
      id: 4016,
      deal_id: null,
      person_id: null,
      org_id: 801,
      content: '<p>Нотатка організації</p>',
      update_time: '2026-01-10 10:00:00',
    })
    await reconcile()
    const loser = await copy('organization', alpi, 801)
    const winner = await copy('organization', alpi, 803)
    expect((await copy('deal', alpi, 1017))?.organization_id).toBe(loser?.id)
    expect((await copy('task', alpi, 3017))?.organization_id).toBe(loser?.id)
    expect((await copy('note', alpi, 4016))?.organization_id).toBe(loser?.id)

    // 801 объединена в 803; версии сделки, задачи и заметки в Pipedrive не меняются.
    const merged = fake.state.organizations.get(801)
    fake.state.organizations.delete(801)
    fake.state.byId.set('organizations/801', { ...merged, merged_to_id: 803 })
    const result = await reconcile()
    expect(entity(result, 'organization').gone.merged).toBe(1)
    expect((await rowById('organization', loser?.id))?.deleted_at).not.toBeNull()
    expect((await copy('deal', alpi, 1017))?.organization_id).toBe(winner?.id)
    expect((await copy('task', alpi, 3017))?.organization_id).toBe(winner?.id)
    expect((await copy('note', alpi, 4016))?.organization_id).toBe(winner?.id)
    expect((await copy('contact', alpi, 901))?.organization_id).toBe(winner?.id)
  })

  it('контакт без сделок, чья единственная копия в проекте по умолчанию, получает ответственного (долг 7)', async () => {
    fake.state.persons.set(931, person(931, { update_time: T4 }))
    await reconcile()
    const created = await copy('contact', alpi, 931)
    expect(created?.owner_id).not.toBeNull()
    // Копия без ответственного (записана раньше без права на участие) — сверка его ставит.
    await owner
      .updateTable('contact')
      .set({ owner_id: null })
      .where('id', '=', String(created?.id))
      .execute()
    await reconcile()
    expect((await copy('contact', alpi, 931))?.owner_id).toBe(created?.owner_id)
  })

  it('сделка, объединённая в Pipedrive: задачи и заметки проигравшей — у победителя без смены их версии', async () => {
    // Сделка 1003 (ALPI; задача 3003, заметка 4003) объединена в 1033 (ALPI).
    const loser = await copy('deal', alpi, 1003)
    const winner = await copy('deal', alpi, 1033)
    expect(loser && winner).toBeTruthy()
    expect((await copy('task', alpi, 3003))?.deal_id).toBe(loser?.id)
    expect((await copy('note', alpi, 4003))?.deal_id).toBe(loser?.id)
    const merged = fake.state.deals.get(1003)
    fake.state.deals.delete(1003)
    fake.state.byId.set('deals/1003', { ...merged, merged_to_id: 1033 })
    fake.state.activities.set(3003, { ...fake.state.activities.get(3003), deal_id: 1033 })
    fake.state.notes.set(4003, { ...fake.state.notes.get(4003), deal_id: 1033 })

    const result = await reconcile()
    expect(entity(result, 'deal').gone.merged).toBe(1)
    expect(
      (
        await owner
          .selectFrom('deal')
          .select('deleted_at')
          .where('id', '=', String(loser?.id))
          .executeTakeFirst()
      )?.deleted_at,
    ).not.toBeNull()
    expect((await copy('task', alpi, 3003))?.deal_id).toBe(winner?.id)
    expect((await copy('note', alpi, 4003))?.deal_id).toBe(winner?.id)
  })

  it('удаление в Pipedrive — корзина только в проектах зеркала: копия в проекте вне зеркала остаётся', async () => {
    const other = await newProject('other')
    const { id: orgId } = await owner
      .insertInto('organization')
      .values({ project_id: other, name: 'Організація поза дзеркалом' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('external_link')
      .values({
        project_id: other,
        entity_type: 'organization',
        entity_id: orgId,
        source: 'pipedrive',
        external_id: '805',
      })
      .execute()
    fake.state.organizations.delete(805)
    const result = await reconcile()
    expect(entity(result, 'organization').gone.trashed).toBe(1)
    expect((await copy('organization', alpi, 805))?.deleted_at).not.toBeNull()
    expect((await rowById('organization', orgId))?.deleted_at).toBeNull()
  })

  it('запись и удаление (active_flag = false) заметки — только в проектах зеркала: копия вне зеркала остаётся живой (тикет 16, ревью круга 2)', async () => {
    const other = await newProject('other-notes')
    const { id: orgId } = await owner
      .insertInto('organization')
      .values({ project_id: other, name: 'Організація поза дзеркалом' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const author = (await copy('note', alpi, 4005))?.author_id
    const { id: noteId } = await owner
      .insertInto('note')
      .values({
        project_id: other,
        organization_id: orgId,
        text: '<p>Копія поза дзеркалом</p>',
        author_id: String(author),
        updated_at: new Date('2020-01-01T00:00:00Z'),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('external_link')
      .values({
        project_id: other,
        entity_type: 'note',
        entity_id: noteId,
        source: 'pipedrive',
        external_id: '4005',
      })
      .execute()
    const outside = () =>
      owner
        .selectFrom('note')
        .select(['text', 'deleted_at'])
        .where('id', '=', noteId)
        .executeTakeFirst()
    fake.state.notes.set(4005, {
      ...fake.state.notes.get(4005),
      content: '<p>Змінена в Pipedrive</p>',
      update_time: '2026-01-12 10:00:00',
    })
    await reconcile()
    expect(String((await copy('note', alpi, 4005))?.text)).toContain('Змінена в Pipedrive')
    expect(await outside()).toEqual({ text: '<p>Копія поза дзеркалом</p>', deleted_at: null })

    fake.state.notes.set(4005, {
      ...fake.state.notes.get(4005),
      active_flag: false,
      update_time: '2026-01-12 11:00:00',
    })
    await reconcile()
    expect((await copy('note', alpi, 4005))?.deleted_at).not.toBeNull()
    expect((await outside())?.deleted_at).toBeNull()
  })

  it('запись и удаление (is_deleted) задачи и сделки — только в проектах зеркала: копии вне зеркала остаются живыми (тикет 16, ревью круга 2)', async () => {
    const other = await newProject('other-deals')
    const owned = (await copy('deal', alpi, 1009))?.owner_id
    const { id: roleId } = await owner
      .selectFrom('role')
      .select('id')
      .where('project_id', '=', other)
      .where('template_key', '=', 'manager')
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('project_member')
      .values({ project_id: other, user_id: String(owned), role_id: roleId, team_id: null })
      .execute()
    const { id: pipelineId } = await owner
      .insertInto('pipeline')
      .values({ project_id: other, code: 'outside', name: 'Воронка поза дзеркалом', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id: stageId } = await owner
      .insertInto('stage')
      .values({ project_id: other, pipeline_id: pipelineId, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id: contactId } = await owner
      .insertInto('contact')
      .values({ project_id: other, first_name: 'Клієнт поза дзеркалом' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id: dealId } = await owner
      .insertInto('deal')
      .values({
        project_id: other,
        title: 'Угода поза дзеркалом',
        pipeline_id: pipelineId,
        stage_id: stageId,
        primary_contact_id: contactId,
        owner_id: String(owned),
        updated_at: new Date('2020-01-01T00:00:00Z'),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id: typeId } = await sql<{ id: string }>`
      insert into task_type (project_id, name, icon)
      select ${other}, name, icon from task_type where project_id = ${alpi} limit 1
      returning id
    `
      .execute(owner)
      .then(({ rows }) => rows[0] ?? { id: '' })
    const { id: taskId } = await owner
      .insertInto('task')
      .values({
        project_id: other,
        type_id: typeId,
        subject: 'Задача поза дзеркалом',
        start_date: '2025-03-10',
        end_date: '2025-03-10',
        owner_id: String(owned),
        deal_id: dealId,
        created_by: String(owned),
        updated_at: new Date('2020-01-01T00:00:00Z'),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const outside = async (table: 'deal' | 'task', id: string) =>
      owner.selectFrom(table).select('deleted_at').where('id', '=', id).executeTakeFirst()
    const linkOutside = async (entityType: 'deal' | 'task', entityId: string, externalId: string) =>
      owner
        .insertInto('external_link')
        .values({
          project_id: other,
          entity_type: entityType,
          entity_id: entityId,
          source: 'pipedrive',
          external_id: externalId,
        })
        .execute()

    // Задача вне зеркала — на сделке без ссылки (со ссылкой на ту же сделку проект задачи
    // неоднозначен, задача ждала бы досвязывания).
    await linkOutside('task', taskId, '3009')

    fake.state.activities.set(3009, {
      ...fake.state.activities.get(3009),
      subject: 'Змінена в Pipedrive',
      update_time: '2026-01-12T10:00:00Z',
    })
    await reconcile()
    expect((await copy('task', alpi, 3009))?.subject).toBe('Змінена в Pipedrive')
    expect((await outside('task', taskId))?.deleted_at).toBeNull()
    fake.state.activities.set(3009, {
      ...fake.state.activities.get(3009),
      is_deleted: true,
      update_time: '2026-01-12T11:00:00Z',
    })
    await reconcile()
    expect((await copy('task', alpi, 3009))?.deleted_at).not.toBeNull()
    expect((await outside('task', taskId))?.deleted_at).toBeNull()

    await linkOutside('deal', dealId, '1009')
    setDeal(9, { title: 'Змінена в Pipedrive', update_time: '2026-01-12T10:00:00Z' })
    await reconcile()
    expect((await copy('deal', alpi, 1009))?.title).toBe('Змінена в Pipedrive')
    expect((await outside('deal', dealId))?.deleted_at).toBeNull()
    setDeal(9, { is_deleted: true, update_time: '2026-01-12T11:00:00Z' })
    await reconcile()
    expect((await copy('deal', alpi, 1009))?.deleted_at).not.toBeNull()
    expect((await outside('deal', dealId))?.deleted_at).toBeNull()
  })

  it('отказ Pipedrive по одной записи (500) — в итоге и журнале, сверка идёт дальше', async () => {
    const saved = fake.state.deals.get(1019)
    fake.state.deals.delete(1019)
    fake.failPath = '/api/v2/deals/1019'
    fake.state.notes.set(4007, {
      ...fake.state.notes.get(4007),
      content: '<p>Після відмови</p>',
      update_time: '2026-01-11 10:00:00',
    })
    try {
      const result = await reconcile()
      expect(result.status).toBe('done')
      expect(result.failed).toEqual([{ entity: 'deal', id: 1019, code: 'HTTP_500' }])
      expect((await copy('deal', alpi, 1019))?.deleted_at).toBeNull()
      // Шаги после сделок прошли: заметка записана.
      expect(String((await copy('note', alpi, 4007))?.text)).toContain('Після відмови')
      expect(logs.join('\n')).toContain(
        'Сверка Pipedrive: deal по id — не записано 1 (1019 HTTP_500)',
      )
      // Неудачные записи — и в итоге сверки для экрана администратора (тикет 21, долг 4).
      const state = await owner
        .selectFrom('pipedrive_cursor')
        .select('backfill_state')
        .where('entity', '=', RECONCILE_STATE_ENTITY)
        .executeTakeFirstOrThrow()
      expect(state.backfill_state).toMatchObject({
        failed: [{ entity: 'deal', id: 1019, code: 'HTTP_500' }],
        failedTotal: 1,
      })
    } finally {
      fake.failPath = null
      fake.state.deals.set(1019, saved ?? {})
    }
  })

  it('строка товара, ждавшая товар каталога (PENDING_LINK), записывается сверкой, когда товар появился (долг 8)', async () => {
    fake.state.dealProducts.set(7010, {
      ...fake.state.dealProducts.get(7001),
      id: 7010,
      deal_id: 1005,
      product_id: 502,
      update_time: T4,
    })
    await reconcile()
    expect(await copy('deal_product', alpi, 7010)).toBeNull()
    expect((await issue('deal_product', 1005, 'PENDING_LINK'))?.resolved_at).toBeNull()
    // Товар появился в каталоге Pipedrive; версии сделки и строки те же.
    fake.state.products.push({
      id: 502,
      name: 'Курс-2',
      is_deleted: false,
      prices: [{ currency: 'UAH', price: 500 }],
    })
    await reconcile()
    expect(await copy('deal_product', alpi, 7010)).not.toBeNull()
    expect((await issue('deal_product', 1005, 'PENDING_LINK'))?.resolved_at).not.toBeNull()
  })

  it('токен не попадает в журнал сверки', () => {
    expect(logs.join('\n')).not.toContain(LOAD_TOKEN)
  })
})
