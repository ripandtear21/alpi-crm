import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from '@alpi/db'
import { fullPermissions } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { runPipedriveSyncCli } from '../cli/pipedrive-sync.ts'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { guardRepeatedPages, LOAD_MAX_PAGES } from './entities.ts'
import { runFiles } from './files.ts'
import { runHistory } from './history.ts'
import { LOAD_TOKEN } from './load-fake.ts'
import { runPoll, type SyncOptions } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import {
  acceptancePipedrive,
  BOOKING_DATE,
  DISABLED_OWNER_DEAL,
  EXTERNAL_IMAGE_HOST,
  FRANCH_DEAL,
  NOTE_IMAGE_BYTES,
  OLD_DEAL,
  PAY_PAGE,
  PINNED_NOTE,
  PLAIN_NOTE,
  SECOND_OPEN_DEAL,
  WFP_DEAL,
} from './testing/acceptance-data.ts'
import { FAKE_API_HOST } from './testing/fake-pipedrive.ts'

// Приёмка эпика crm-pipedrive-sync (тикет 23): пункты 1–6 и 13–18 раздела «Приёмка владельцем»
// spec.md одним сценарием. Настоящий PostgreSQL и API (startApiHarness), команда
// `pipedrive-sync` (load, route, view-settings), фоновые проходы (опрос, сверка, история, файлы)
// против поддельного Pipedrive (testing/fake-pipedrive.ts, данные — testing/acceptance-data.ts).
// Тесты идут по порядку и продолжают состояние базы и поддельного Pipedrive.

const NOW = new Date('2026-12-14T09:00:00Z')
/** Версии сделки после загрузки: T_OLD старше T_NEW. */
const T_OLD = '2025-12-01T10:00:00Z'
const T_NEW = '2026-01-10T10:00:00Z'

const fake = acceptancePipedrive()
const logs: string[] = []

let h: ApiHarness
let owner: Kysely<Database>
/** API с хранилищем файлов (харнесс создаёт приложение без него). */
let app: Target
let admin: SignedInUser
let alpiKey: KeyClient
let ownerUrl: string
let archive: string
let storageRoot: string
let alpi: string
let franch: string

async function newProject(code: string, name: string): Promise<string> {
  const { id } = await owner
    .insertInto('project')
    .values({ code, name })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

beforeAll(async () => {
  h = await startApiHarness('alpi_test_acceptance')
  owner = h.owner
  // Служебная роль встроенного PostgreSQL (packages/db/src/testing): ею load ставит зеркало.
  const url = new URL(h.appUrl)
  url.username = 'postgres'
  url.password = 'postgres'
  ownerUrl = url.href
  archive = mkdtempSync(join(tmpdir(), 'pipedrive-acceptance-'))
  storageRoot = mkdtempSync(join(tmpdir(), 'pipedrive-acceptance-files-'))
  app = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(storageRoot) })
  // Пустые проекты, как перед первой загрузкой: только администратор.
  alpi = await newProject('alpi', 'ALPI')
  franch = await newProject('franch', 'Франч')
  admin = await h.signIn('owner')
  await h.addMember(alpi, admin.id, 'admin')
  await h.addMember(franch, admin.id, 'admin')
  alpiKey = await createApiKey(h, admin, alpi, await createRole(h, alpi, fullPermissions()))
})

afterAll(async () => {
  await h?.stop()
})

async function cli(args: string[]) {
  const lines: string[] = []
  const errors: string[] = []
  const exit = await runPipedriveSyncCli(args, {
    env: {
      PIPEDRIVE_API_TOKEN: LOAD_TOKEN,
      DATABASE_URL: h.appUrl,
      MIGRATION_DATABASE_URL: ownerUrl,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
    },
    cwd: archive,
    out: { log: (m) => lines.push(m), error: (m) => errors.push(m) },
    fetch: fake.fetch,
    now: () => NOW,
    sleep: async () => {},
  })
  return { exit, errors, output: [...lines, ...errors].join('\n') }
}

const load = () => cli(['load', '--project', `alpi=${alpi}`, '--project', `franch=${franch}`])

const client = (maxTokens?: number) =>
  guardRepeatedPages(
    createPipedriveClient({
      token: LOAD_TOKEN,
      fetch: fake.fetch,
      sleep: async () => {},
      now: () => NOW.getTime(),
      maxPages: LOAD_MAX_PAGES,
      ...(maxTokens === undefined ? {} : { maxTokens }),
    }),
  )

/** Опрос и сверка: новый клиент на запуск (свой счёт расхода, как у задачи pg-boss). */
const syncOptions = (): SyncOptions => ({
  db: h.appDb,
  client: client(),
  now: () => NOW,
  log: (m) => logs.push(m),
})

/** История и файлы — фоновые задачи с долей бюджета. */
const backgroundOptions = () => ({
  db: h.appDb,
  client: (maxTokens: number) => client(maxTokens),
  share: 100,
  dailyTokens: 1_000_000,
  now: () => NOW,
  log: (m: string) => logs.push(m),
})

async function json<T = Record<string, unknown>>(res: Response, status = 200): Promise<T> {
  const text = await res.text()
  expect(res.status, text).toBe(status)
  return JSON.parse(text) as T
}

type Linked = 'deal' | 'contact' | 'organization' | 'task' | 'note'

/** Копия записи Pipedrive в проекте (по ссылке), служебной ролью; нет — null. */
async function copy(entity: Linked, projectId: string, pipedriveId: number) {
  const { rows } = await sql<Record<string, unknown>>`
    select t.* from external_link l join ${sql.table(entity)} t on t.id::text = l.entity_id
    where l.project_id = ${projectId} and l.entity_type = ${entity} and l.source = 'pipedrive'
      and l.external_id = ${String(pipedriveId)}
  `.execute(owner)
  return rows[0] ?? null
}

async function copyId(entity: Linked, projectId: string, pipedriveId: number): Promise<string> {
  const row = await copy(entity, projectId, pipedriveId)
  expect(row, `${entity} ${pipedriveId}`).not.toBeNull()
  return String(row?.id)
}

async function userId(email: string): Promise<string> {
  const row = await owner
    .selectFrom('user')
    .select('id')
    .where('email', '=', email)
    .executeTakeFirstOrThrow()
  return row.id
}

/** Число строк каждой таблицы схемы public. */
async function rowCounts(): Promise<Record<string, number>> {
  const { rows: tables } = await sql<{ name: string }>`
    select table_name as name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name
  `.execute(owner)
  const counts: Record<string, number> = {}
  for (const { name } of tables) {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from ${sql.table(name)}
    `.execute(owner)
    counts[name] = rows[0]?.n ?? 0
  }
  return counts
}

async function names(table: 'pipeline' | 'lost_reason' | 'task_type' | 'product', project: string) {
  const rows = await owner
    .selectFrom(table)
    .select('name')
    .where('project_id', '=', project)
    .orderBy('name')
    .execute()
  return rows.map((r) => r.name)
}

async function dealFieldNames(project: string): Promise<string[]> {
  const rows = await owner
    .selectFrom('field_definition')
    .select('name_uk')
    .where('project_id', '=', project)
    .where('entity', '=', 'deal')
    .orderBy('name_uk')
    .execute()
  return rows.map((r) => r.name_uk)
}

async function openIssues(code: string) {
  return owner
    .selectFrom('pipedrive_issue')
    .select(['pipedrive_id', 'project_id', 'blocking'])
    .where('code', '=', code)
    .where('resolved_at', 'is', null)
    .orderBy('pipedrive_id')
    .execute()
}

const iso = (value: unknown) => new Date(value as string).toISOString()

/** Что первичная загрузка не пишет: сделка 1003 уступила место контакта сделке 1051. */
const NOT_WRITTEN = [
  'Не записано, deals: OPEN_DEAL_CONFLICT — 1 (id 1003)',
  'Не записано, activities: PENDING_LINK — 1 (id 3003)',
  'Не записано, notes: PENDING_LINK — 1 (id 4003)',
  'Для человека, deal_products: PENDING_LINK — 1 (id 7003)',
]

describe('приёмка: весь путь на поддельном Pipedrive', () => {
  it('пункт 1: load в пустые ALPI и «Франч» — справочники, поля, записи с исходными датами и авторами, отключённый пользователь', async () => {
    expect((await cli(['route', 'set', '1', 'alpi'])).exit).toBe(0)
    expect((await cli(['route', 'set', '2', 'franch'])).exit).toBe(0)
    const run = await load()
    // Вторая открытая сделка персоны 903 не пишется (В12, пункт 4) — и её задача, заметка и товар:
    // данные неполные, код 1. Больше ни одной ошибки.
    expect(run.errors.map((line) => line.replace(/\)\..*$/, ')'))).toEqual(NOT_WRITTEN)
    expect(run.exit, run.output).toBe(1)
    const mirrors = await owner
      .selectFrom('project')
      .select(['code', 'pipedrive_mirror'])
      .orderBy('code')
      .execute()
    expect(mirrors).toEqual([
      { code: 'alpi', pipedrive_mirror: true },
      { code: 'franch', pipedrive_mirror: true },
    ])

    // Воронки и этапы — как в Pipedrive, каждая в проекте своего маршрута.
    expect(await names('pipeline', alpi)).toEqual(['Школа'])
    expect(await names('pipeline', franch)).toEqual(['Франч'])
    const stages = async (project: string) =>
      (
        await owner
          .selectFrom('stage')
          .select('name')
          .where('project_id', '=', project)
          .orderBy('position')
          .execute()
      ).map((r) => r.name)
    expect(await stages(alpi)).toEqual(['Новий', 'Зустріч'])
    expect(await stages(franch)).toEqual(['Новий', 'Договір'])
    // Причины проигрыша, типы задач, товары.
    for (const project of [alpi, franch]) {
      expect(await names('lost_reason', project)).toContain('Дорого')
      expect(await names('task_type', project)).toEqual(
        expect.arrayContaining(['Дзвінок', 'Зустріч']),
      )
    }
    expect(await names('product', alpi)).toEqual(expect.arrayContaining(['PRO', 'Курс']))

    // Поля — только с значениями в записях проекта; у «Франча» своё поле с вариантами.
    expect(await dealFieldNames(alpi)).toEqual(['Місто', 'Сделка WFP', 'Страница оплаты'])
    expect(await dealFieldNames(franch)).toEqual(['Філія'])
    const branch = await owner
      .selectFrom('field_definition as d')
      .innerJoin('field_group as g', 'g.id', 'd.group_id')
      .select(['d.id', 'd.type', 'g.name_uk as group'])
      .where('d.project_id', '=', franch)
      .where('d.name_uk', '=', 'Філія')
      .executeTakeFirstOrThrow()
    expect(branch).toMatchObject({ type: 'single_option', group: 'Pipedrive' })
    const options = await owner
      .selectFrom('field_option')
      .select('name_uk')
      .where('field_id', '=', branch.id)
      .orderBy('position')
      .execute()
    expect(options.map((o) => o.name_uk)).toEqual(['Львів', 'Одеса'])

    // Записи — с исходными датами, авторами и владельцами.
    const vlasnyk = await userId('vlasnyk@example.test')
    const tvorets = await userId('tvorets@example.test')
    const oldDeal = await copy('deal', alpi, OLD_DEAL)
    expect(oldDeal).toMatchObject({ status: 'won', owner_id: vlasnyk, created_by: tvorets })
    expect(iso(oldDeal?.created_at)).toBe('2025-03-01T08:00:00.000Z')
    expect(iso(oldDeal?.won_at)).toBe('2025-04-02T09:30:00.000Z')
    // Контакт и организация — с владельцем и исходными датами Pipedrive (add_time, update_time).
    for (const party of [await copy('contact', alpi, 901), await copy('organization', alpi, 801)]) {
      expect(party).toMatchObject({ owner_id: vlasnyk })
      expect([iso(party?.created_at), iso(party?.updated_at)]).toEqual([
        '2025-03-01T08:00:00.000Z',
        '2025-04-02T09:30:00.000Z',
      ])
    }
    const task = await copy('task', alpi, 3001)
    expect(iso(task?.created_at)).toBe('2025-03-01T08:00:00.000Z')
    expect(task).toMatchObject({ created_by: tvorets, owner_id: vlasnyk })
    const note = await copy('note', alpi, PINNED_NOTE)
    expect(note).toMatchObject({ author_id: tvorets })
    expect(iso(note?.created_at)).toBe('2025-04-01T09:00:00.000Z')
    expect(await copy('deal', franch, FRANCH_DEAL)).not.toBeNull()
    // Лид Pipedrive — открытая сделка в ALPI (тикет 17).
    const lead = await owner
      .selectFrom('external_link')
      .select('entity_id')
      .where('project_id', '=', alpi)
      .where('entity_type', '=', 'lead')
      .execute()
    expect(lead).toHaveLength(1)

    // Отключённый в Pipedrive пользователь — отключённый участник, учётная запись заблокирована.
    expect(await copy('deal', franch, DISABLED_OWNER_DEAL)).not.toBeNull()
    const disabled = await userId('vymknenyi@example.test')
    const member = await owner
      .selectFrom('project_member')
      .select('disabled_at')
      .where('project_id', '=', franch)
      .where('user_id', '=', disabled)
      .executeTakeFirstOrThrow()
    expect(member.disabled_at).not.toBeNull()
    const account = await owner
      .selectFrom('user')
      .select('banned')
      .where('id', '=', disabled)
      .executeTakeFirstOrThrow()
    expect(account.banned).toBe(true)
  })

  it('пункт 4: вторая открытая сделка персоны в воронке — блокирующая проблема, в CRM открыта одна', async () => {
    expect(await openIssues('OPEN_DEAL_CONFLICT')).toEqual([
      { pipedrive_id: '1003', project_id: alpi, blocking: true },
    ])
    const contact = await copyId('contact', alpi, 903)
    const open = await owner
      .selectFrom('deal')
      .select('id')
      .where('primary_contact_id', '=', contact)
      .where('status', '=', 'open')
      .where('archived_at', 'is', null)
      .where('deleted_at', 'is', null)
      .execute()
    expect(open.map((d) => d.id)).toEqual([await copyId('deal', alpi, SECOND_OPEN_DEAL)])
  })

  it('пункт 2: повторный load — числа строк во всех таблицах не меняются', async () => {
    const before = await rowCounts()
    const run = await load()
    expect(run.errors.map((line) => line.replace(/\)\..*$/, ')'))).toEqual(NOT_WRITTEN)
    expect(run.exit, run.output).toBe(1)
    expect(await rowCounts()).toEqual(before)
  })

  it('пункт 14: метки старой сделки — те же, что в Pipedrive', async () => {
    const deal = await json<{ labelIds: string[] }>(
      await admin.api('GET', `/v1/deals/${await copyId('deal', alpi, OLD_DEAL)}`, {
        project: alpi,
      }),
    )
    const labels = await json<{ id: string; name: string }[]>(
      await admin.api('GET', '/v1/deal-labels', { project: alpi }),
    )
    const byId = new Map(labels.map((l) => [l.id, l.name]))
    expect(deal.labelIds.map((id) => byId.get(id))).toEqual(['Гаряча', 'Повторна'])
  })

  it('пункт 17: «Пакет = PRO» и «Дата брони» — строки товаров, полей нет, сумма как в Pipedrive; поля оплаты — в карточке', async () => {
    const id = await copyId('deal', alpi, OLD_DEAL)
    const deal = await json<{
      amount: number
      products: { name: string }[]
      custom: Record<string, unknown>
    }>(await admin.api('GET', `/v1/deals/${id}`, { project: alpi }))
    expect(deal.products.map((p) => p.name).sort()).toEqual(['PRO', 'Бронь'])
    expect(deal.amount).toBe(310)
    const booking = await owner
      .selectFrom('deal_product as dp')
      .innerJoin('product as p', 'p.id', 'dp.product_id')
      .select('dp.created_at')
      .where('dp.deal_id', '=', id)
      .where('p.name', '=', 'Бронь')
      .executeTakeFirstOrThrow()
    // Полночь даты брони по Киеву.
    expect(iso(booking.created_at)).toBe(new Date(`${BOOKING_DATE}T00:00:00+02:00`).toISOString())
    for (const project of [alpi, franch]) {
      for (const name of ['Пакет', 'Дата брони']) {
        expect(await dealFieldNames(project)).not.toContain(name)
      }
    }
    const fields = await json<{ code: string; nameUk: string }[]>(
      await admin.api('GET', '/v1/fields?entity=deal', { project: alpi }),
    )
    const code = (name: string) => fields.find((f) => f.nameUk === name)?.code ?? ''
    expect(deal.custom[code('Страница оплаты')]).toBe(PAY_PAGE)
    expect(deal.custom[code('Сделка WFP')]).toBe(WFP_DEAL)
  })

  it('пункт 18: «Владелец» организации — тот же, что в Pipedrive, в карточке и в колонке «Власник»', async () => {
    const vlasnyk = await userId('vlasnyk@example.test')
    const id = await copyId('organization', alpi, 801)
    const card = await json<{ ownerId: string }>(
      await admin.api('GET', `/v1/organizations/${id}`, { project: alpi }),
    )
    expect(card.ownerId).toBe(vlasnyk)
    const list = await json<{ data: { id: string; ownerId: string; ownerName: string }[] }>(
      await admin.api('GET', '/v1/organizations/list?sort=owner:asc', { project: alpi }),
    )
    expect(list.data.find((o) => o.id === id)).toMatchObject({
      ownerId: vlasnyk,
      ownerName: 'Власник Вигадана',
    })
  })

  it('пункт 16: язык перенесённого менеджера — как в Pipedrive; у владельца токена — его колонки списка', async () => {
    const run = await cli(['view-settings'])
    expect(run.exit, run.output).toBe(0)
    const preference = await owner
      .selectFrom('user_preference')
      .select('language')
      .where('user_id', '=', await userId('tvorets@example.test'))
      .executeTakeFirstOrThrow()
    expect(preference.language).toBe('ru')
    const view = await owner
      .selectFrom('view_setting')
      .select('list_columns')
      .where('project_id', '=', alpi)
      .where('user_id', '=', await userId('vlasnyk@example.test'))
      .executeTakeFirstOrThrow()
    expect(view.list_columns).toEqual({ deals: ['title', 'amount', 'labels'] })
  })

  it('пункт 15: закреплённые заметки и форматирование — как в Pipedrive, <script> нет, картинка — превью из файла CRM, внешний адрес не запрашивается', async () => {
    const dealId = await copyId('deal', alpi, OLD_DEAL)
    type Notes = { data: { id: string; text: string; pinnedAt: string | null }[] }
    const notes = async (pinned: boolean) =>
      (
        await json<Notes>(
          await admin.api('GET', `/v1/deals/${dealId}/notes?pinned=${pinned}`, { project: alpi }),
        )
      ).data
    const pinnedId = await copyId('note', alpi, PINNED_NOTE)
    expect((await notes(true)).map((n) => n.id)).toEqual([pinnedId])
    expect((await notes(false)).map((n) => n.id)).toEqual([await copyId('note', alpi, PLAIN_NOTE)])

    const files = await runFiles({ ...backgroundOptions(), storage: localDiskStorage(storageRoot) })
    expect(files.failed).toEqual([])

    const [pinned] = await notes(true)
    const text = pinned?.text ?? ''
    expect(pinned?.pinnedAt).not.toBeNull()
    expect(text).toContain('<b>Важливо:</b>')
    expect(text).toContain('<ul><li>перший пункт</li><li>другий пункт</li></ul>')
    expect(text).toContain('<a href="https://example.test/dogovir"')
    expect(text).not.toContain('<script')
    expect(text).not.toContain('vygadka")')
    expect(text).not.toContain(EXTERNAL_IMAGE_HOST)
    expect(text).not.toContain('pipedrive.com')
    // Картинка — путь файла CRM этой сделки; по нему отдаются байты файла из Pipedrive.
    const src = /<img src="([^"]+)"/.exec(text)?.[1] ?? ''
    expect(src).toMatch(new RegExp(`^/v1/deals/${dealId}/files/[0-9a-f-]+$`))
    const preview = await admin.call(app, 'GET', src, { project: alpi })
    expect(preview.status).toBe(200)
    expect(new Uint8Array(await preview.arrayBuffer())).toEqual(NOTE_IMAGE_BYTES)
    // Ни один запрос синхронизации не ушёл мимо API Pipedrive.
    expect(fake.urls.filter((u) => u.hostname !== FAKE_API_HOST)).toEqual([])
  })

  it('история старой сделки: этапы и поля с датами и авторами Pipedrive; фильтр «Етап — був» её находит', async () => {
    const history = await runHistory(backgroundOptions())
    expect(history.failed).toEqual([])
    const dealId = await copyId('deal', alpi, OLD_DEAL)
    const rows = await json<{ field: string; occurredAt: string; actorName: string | null }[]>(
      await admin.api('GET', `/v1/deals/${dealId}/history?limit=50`, { project: alpi }),
    )
    expect(rows.map((r) => [r.field, iso(r.occurredAt), r.actorName])).toEqual(
      expect.arrayContaining([
        ['stageId', '2025-03-10T10:00:00.000Z', 'Творець'],
        ['amount', '2025-03-12T11:00:00.000Z', 'Власник Вигадана'],
      ]),
    )
    const first = await owner
      .selectFrom('stage')
      .select('id')
      .where('project_id', '=', alpi)
      .where('name', '=', 'Новий')
      .executeTakeFirstOrThrow()
    const filter = encodeURIComponent(
      JSON.stringify({ and: [{ field: 'stage', op: 'was', value: [first.id] }] }),
    )
    const page = await json<{ data: { id: string }[] }>(
      await admin.api('GET', `/v1/deals?status=any&limit=200&filter=${filter}`, { project: alpi }),
    )
    expect(page.data.map((d) => d.id)).toContain(dealId)
  })

  it('пункт 13: ключ API находит сделку, контакт и организацию по номеру Pipedrive; номер другого проекта — нет', async () => {
    const found = async (list: string, pipedriveId: number) =>
      (
        await json<{ data: { id: string; pipedriveId: number | null }[] }>(
          await alpiKey.api('GET', `/v1/${list}?pipedrive_id=${pipedriveId}`),
        )
      ).data.map((item) => [item.id, item.pipedriveId])
    expect(await found('deals', OLD_DEAL)).toEqual([
      [await copyId('deal', alpi, OLD_DEAL), OLD_DEAL],
    ])
    expect(await found('contacts', 901)).toEqual([[await copyId('contact', alpi, 901), 901]])
    expect(await found('organizations', 801)).toEqual([
      [await copyId('organization', alpi, 801), 801],
    ])
    // Записи «Франча»: копии есть, но ключу ALPI они не видны.
    expect(await copy('deal', franch, FRANCH_DEAL)).not.toBeNull()
    expect(await found('deals', FRANCH_DEAL)).toEqual([])
    expect(await found('contacts', 902)).toEqual([])
    expect(await found('organizations', 802)).toEqual([])
  })

  it('пункт 6: в зеркале изменение сделки сессией и ключом — 409 PROJECT_MIRROR_READ_ONLY; сохранённый фильтр создаётся', async () => {
    const path = `/v1/deals/${await copyId('deal', alpi, 1001)}`
    const bySession = await admin.api('PATCH', path, { project: alpi, body: { title: 'Змінена' } })
    expect(bySession.status).toBe(409)
    expect(await problemOf(bySession)).toEqual({ code: 'PROJECT_MIRROR_READ_ONLY' })
    const byKey = await alpiKey.api('PATCH', path, { body: { title: 'Змінена' } })
    expect(byKey.status).toBe(409)
    expect(await problemOf(byKey)).toEqual({ code: 'PROJECT_MIRROR_READ_ONLY' })
    expect((await copy('deal', alpi, 1001))?.title).not.toBe('Змінена')

    const filter = await admin.api('POST', '/v1/filters', {
      project: alpi,
      body: {
        type: 'deals',
        name: 'Відкриті',
        visibility: 'personal',
        conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
      },
    })
    expect(filter.status, await filter.clone().text()).toBe(201)
  })

  it('пункт 3: изменение сделки в Pipedrive видно после опроса; старое событие не перезаписывает новое', async () => {
    fake.change('deals', 1005, { title: 'Угода змінена', update_time: T_NEW })
    expect((await runPoll(syncOptions())).status).toBe('done')
    const id = await copyId('deal', alpi, 1005)
    const title = async () =>
      (await json<{ title: string }>(await admin.api('GET', `/v1/deals/${id}`, { project: alpi })))
        .title
    expect(await title()).toBe('Угода змінена')

    // Опоздавшее событие: Pipedrive отдаёт по id прежнюю версию.
    fake.change('deals', 1005, { title: 'Стара версія', update_time: T_OLD })
    await owner
      .insertInto('pipedrive_inbox')
      .values({
        meta_id: 'acceptance-old-1005',
        entity: 'deal',
        action: 'change',
        pipedrive_id: '1005',
        received_at: NOW,
      })
      .execute()
    const result = await runPoll(syncOptions())
    expect(result.inbox).toBe(1)
    expect(await title()).toBe('Угода змінена')
    fake.change('deals', 1005, { title: 'Угода змінена', update_time: T_NEW })
  })

  it('пункт 5: удаление и объединение в Pipedrive — копии в корзине CRM, ссылка проигравшей — у победителя', async () => {
    const deleted = await copyId('deal', alpi, 1007)
    const loser = await copyId('deal', alpi, 1009)
    const winner = await copyId('deal', alpi, 1011)
    fake.remove('deals', 1007)
    fake.merge('deals', 1009, 1011)
    const result = await runReconcile(syncOptions())
    expect(result.failed).toEqual([])

    const trashed = async (id: string) =>
      (
        await owner
          .selectFrom('deal')
          .select('deleted_at')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).deleted_at
    expect(await trashed(deleted)).not.toBeNull()
    expect(await trashed(loser)).not.toBeNull()
    expect(await trashed(winner)).toBeNull()
    expect(await copyId('deal', alpi, 1009)).toBe(winner)
    // Корзина CRM показывает удалённую сделку.
    const trash = await admin.api('GET', '/v1/trash?type=deal', { project: alpi })
    expect(await trash.text()).toContain(deleted)
  })

  it('экран состояния: числа и суммы по воронкам и этапам совпадают с Pipedrive (пункт 9 на поддельных данных)', async () => {
    const status = await json<{
      mirror: boolean
      report: {
        rows: { stageId: number; currency: string; diff: unknown }[]
        differences: number
      } | null
    }>(await admin.api('GET', '/v1/pipedrive-sync/status', { project: alpi }))
    expect(status.mirror).toBe(true)
    expect(status.report?.rows.length).toBeGreaterThan(0)
    // Не сходится одна строка — на незаписанную сделку 1003 (30 EUR).
    expect(
      status.report?.rows.flatMap((r) => (r.diff ? [[r.stageId, r.currency, r.diff]] : [])),
    ).toEqual([[12, 'EUR', { count: -1, cents: -3000 }]])
  })

  it('пункт 6: исходящих событий CRM за весь путь нет', async () => {
    expect(await owner.selectFrom('webhook_event').select('id').execute()).toEqual([])
  })
})
