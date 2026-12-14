import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { createDb, type Database, migrateToLatest, withProject } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runPipedriveSyncCli } from '../cli/pipedrive-sync.ts'
import { MAX_FILE_BYTES } from '../files/files.ts'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { localDiskStorage } from '../storage/storage.ts'
import { guardRepeatedPages } from './entities.ts'
import {
  FILE_TOO_LARGE,
  FILES_KEY,
  FILES_PAGE,
  FILES_STATE_ENTITY,
  type FilesJobOptions,
  filesState,
  OCTET_STREAM,
  runFiles,
  updateFilesState,
} from './files.ts'
import { HISTORY_FAILURE_STREAK, PipedriveNotResponding } from './history.ts'
import { updateState } from './history-state.ts'
import { LOAD_TOKEN, NOTES } from './load-fake.ts'
import { fakeSyncPipedrive, type SyncFake } from './sync-fake.ts'

// Файлы Pipedrive (тикет crm-pipedrive-sync/20): настоящий PostgreSQL, первичная загрузка командой
// `pipedrive-sync load` против поддельного Pipedrive (sync-fake.ts), поверх него — список файлов,
// их скачивание и `/v1/recents`. Хранилище — временная папка. Запись — ролью приложения;
// проверки — служебным подключением. Данные выдуманные. Тесты идут по порядку и продолжают
// состояние базы.

const NOW = new Date('2026-12-14T09:00:00Z')
const NEXT_DAY = new Date('2026-12-15T09:00:00Z')
const DAY_3 = new Date('2026-12-16T09:00:00Z')
const DAY_4 = new Date('2026-12-17T09:00:00Z')
const DAY_5 = new Date('2026-12-18T09:00:00Z')
const API_HOST = 'api.pipedrive.com'

let testDb: TestDatabase
let owner: Kysely<Database>
let app: Kysely<Database>
let archive: string
/** Папка, внутри которой лежит хранилище: за хранилище ничего не должно выйти. */
let sandbox: string
let storageRoot: string
let alpi: string
let franch: string
let fake: SyncFake
const logs: string[] = []

type Raw = Record<string, unknown>

/** Файлы фейка: id → запись `/v1/files`. */
const pdFiles = new Map<number, Raw>()
/** Содержимое файлов: id → байты или поток. */
const contents = new Map<number, Uint8Array | (() => ReadableStream<Uint8Array>)>()
/** Ответ скачивания с другим Content-Length, чем у содержимого. */
const declaredLength = new Map<number, number>()
/** Заголовок Content-Type ответа скачивания (Pipedrive может прислать любой). */
const declaredType = new Map<number, string>()
/** Скачивание этих файлов отвечает этим кодом. */
const failingDownloads = new Map<number, number>()
/** Что сделать, когда запрошено скачивание файла (до ответа). */
let onDownload: ((id: number) => Promise<void>) | null = null
/** Что сделать при любом запросе (до ответа). */
let onRequest: ((path: string) => Promise<void>) | null = null

interface SeenRequest {
  host: string
  path: string
  token: string | null
}
const seen: SeenRequest[] = []

const headers = { 'content-type': 'application/json' }
const ok = (data: unknown, additional: unknown = null) =>
  new Response(JSON.stringify({ success: true, data, additional_data: additional }), {
    status: 200,
    headers,
  })

const ms = (value: unknown) =>
  new Date(`${String(value).replace(' ', 'T')}Z`).getTime() || Number.NaN

/** Список файлов, как отдаёт Pipedrive: `sort=update_time DESC`, `start`/`limit`. */
function fileList(url: URL): Response {
  const start = Number(url.searchParams.get('start') ?? 0)
  const limit = Number(url.searchParams.get('limit') ?? 100)
  expect(url.searchParams.get('sort')).toBe('update_time DESC')
  const all = [...pdFiles.values()]
    .filter((f) => f.active_flag !== false)
    .sort((a, b) => ms(b.update_time) - ms(a.update_time) || Number(b.id) - Number(a.id))
  const page = all.slice(start, start + limit)
  const more = start + limit < all.length
  return ok(page, {
    pagination: {
      start,
      limit,
      more_items_in_collection: more,
      ...(more ? { next_start: start + limit } : {}),
    },
  })
}

/** `/v1/recents?items=file`: файлы с `update_time` не раньше `since_timestamp`. */
function recents(url: URL): Response {
  expect(url.searchParams.get('items')).toBe('file')
  const since = ms(url.searchParams.get('since_timestamp'))
  const items = [...pdFiles.values()]
    .filter((f) => ms(f.update_time) >= since)
    .map((f) => ({ item: 'file', id: f.id, data: f }))
  return ok(items, { pagination: { more_items_in_collection: false } })
}

async function download(id: number): Promise<Response> {
  await onDownload?.(id)
  const failing = failingDownloads.get(id)
  if (failing !== undefined) return new Response('{}', { status: failing })
  const content = contents.get(id)
  if (content === undefined) return new Response('{}', { status: 404 })
  const extra: Record<string, string> = {}
  const declared = declaredLength.get(id)
  if (declared !== undefined) extra['content-length'] = String(declared)
  const body = typeof content === 'function' ? content() : content
  return new Response(body, {
    status: 200,
    headers: { 'content-type': declaredType.get(id) ?? 'application/octet-stream', ...extra },
  })
}

const fetchWithFiles = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input))
  const token = new Headers(init?.headers).get('x-api-token')
  seen.push({ host: url.hostname, path: url.pathname, token })
  await onRequest?.(url.pathname)
  if (url.hostname !== API_HOST) throw new Error(`запрос не к API Pipedrive: ${url.hostname}`)
  if (url.pathname === '/v1/files') return fileList(url)
  if (url.pathname === '/v1/recents') return recents(url)
  const dl = /^\/v1\/files\/(\d+)\/download$/.exec(url.pathname)
  if (dl) return download(Number(dl[1]))
  const one = /^\/v1\/files\/(\d+)$/.exec(url.pathname)
  if (one) {
    const file = pdFiles.get(Number(one[1]))
    return file ? ok(file) : new Response('{}', { status: 404 })
  }
  return fake.fetch(input, init)
}) as typeof globalThis.fetch

/** Файл Pipedrive v1 (`/v1/files`): по умолчанию — PDF сделки 1001 (ALPI), автор 601. */
function pdFile(id: number, extra: Raw = {}): Raw {
  return {
    id,
    user_id: 601,
    deal_id: 1001,
    person_id: null,
    org_id: null,
    lead_id: null,
    note_id: null,
    activity_id: null,
    product_id: null,
    file_name: `Договір ${id}.pdf`,
    name: `Договір ${id}.pdf`,
    file_type: 'pdf',
    file_size: 64,
    remote_location: 's3',
    url: `https://${API_HOST}/v1/files/${id}/download`,
    add_time: '2025-02-03 04:05:06',
    update_time: '2025-02-03 04:05:06',
    active_flag: true,
    inline_flag: false,
    ...extra,
  }
}

const ascii = (text: string) => new TextEncoder().encode(text)
const pdfBytes = (id: number) =>
  ascii(`%PDF-1.4\n% Вигаданий файл ${id}\n${'x'.repeat(40)}\n%%EOF\n`)
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8)

/** Добавляет файл в фейк: запись списка и содержимое. */
function addFile(id: number, extra: Raw = {}, content: Uint8Array = pdfBytes(id)): void {
  pdFiles.set(id, pdFile(id, extra))
  contents.set(id, content)
}

async function newProject(code: string): Promise<string> {
  const { id } = await owner
    .insertInto('project')
    .values({ code, name: code })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

/** id записи CRM по ссылке Pipedrive в проекте (служебной ролью); нет — null. */
async function linked(projectId: string, entity: string, externalId: string | number) {
  const row = await owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', entity)
    .where('source', '=', 'pipedrive')
    .where('external_id', '=', String(externalId))
    .executeTakeFirst()
  return row?.entity_id ?? null
}

/** Строка `file` по id файла Pipedrive (через ссылку в любом проекте). */
async function fileOf(pdId: number) {
  const { rows } = await sql<Database['file'] & { created_at: Date }>`
    select f.* from external_link l
    join file f on f.id::text = l.entity_id and f.project_id = l.project_id
    where l.entity_type = 'file' and l.source = 'pipedrive' and l.external_id = ${String(pdId)}
  `.execute(owner)
  return rows
}

/** Раздел FILES_KEY строки `pipedrive_unmapped` записи Pipedrive. */
async function linksOf(projectId: string, type: string, pdId: number | string) {
  const row = await owner
    .selectFrom('pipedrive_unmapped')
    .select(sql<Record<string, unknown> | null>`data -> ${FILES_KEY}::text`.as('files'))
    .where('project_id', '=', projectId)
    .where('entity_type', '=', type)
    .where('entity_id', '=', String(pdId))
    .executeTakeFirst()
  return row?.files ?? null
}

/** Запросы скачивания файла `id`. */
const downloads = (id: number) => seen.filter((r) => r.path === `/v1/files/${id}/download`).length

/** Все объекты хранилища: пути от его корня, через `/` — как ключ объекта (и на Windows). */
function storedObjects(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else out.push(relative(storageRoot, full).split(sep).join('/'))
    }
  }
  walk(storageRoot)
  return out.sort()
}

function options(extra: Partial<FilesJobOptions> = {}): FilesJobOptions {
  const now = extra.now ?? (() => NOW)
  return {
    db: app,
    storage: localDiskStorage(storageRoot),
    client: (maxTokens) =>
      guardRepeatedPages(
        createPipedriveClient({
          token: LOAD_TOKEN,
          fetch: fetchWithFiles,
          sleep: async () => {},
          now: () => now().getTime(),
          timeoutMs: 1000,
          maxTokens,
        }),
      ),
    share: 100,
    dailyTokens: 1_000_000,
    now,
    log: (m) => logs.push(m),
    ...extra,
  }
}

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())

/** Заметка 4003 (сделка 1003, ALPI): картинка-файл Pipedrive и картинка с чужого сайта. */
const NOTE_IMAGE_FILE = 5010
const NOTE_HTML = `<p>Фото з зустрічі</p><img src="https://alpi.pipedrive.com/api/v1/files/${NOTE_IMAGE_FILE}/download"><img src="https://example.com/a.png">`

let dealBefore: { updated_at: Date | string }
let eventsBefore: number
let journalBefore: number
const count = async (table: 'webhook_event' | 'change_log') =>
  Number(
    (await owner.selectFrom(table).select(sql<string>`count(*)`.as('n')).executeTakeFirstOrThrow())
      .n,
  )

beforeAll(async () => {
  testDb = await startTestDatabase()
  owner = createDb(testDb.connectionString)
  await migrateToLatest(owner)
  const password = randomBytes(16).toString('hex')
  await sql`create role files_app login password ${sql.lit(password)} in role alpi_app`.execute(
    owner,
  )
  const url = new URL(testDb.connectionString)
  url.username = 'files_app'
  url.password = password
  app = createDb(url.href)
  archive = mkdtempSync(join(tmpdir(), 'pipedrive-files-archive-'))
  sandbox = mkdtempSync(join(tmpdir(), 'pipedrive-files-'))
  storageRoot = join(sandbox, 'storage')
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  fake = fakeSyncPipedrive()
  const note = NOTES.find((n) => n.id === 4003)
  fake.state.notes.set(4003, { ...note, content: NOTE_HTML })

  const cli = (args: string[]) =>
    runPipedriveSyncCli(args, {
      env: {
        PIPEDRIVE_API_TOKEN: LOAD_TOKEN,
        DATABASE_URL: url.href,
        MIGRATION_DATABASE_URL: testDb.connectionString,
        PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
      },
      cwd: archive,
      out: { log: () => {}, error: (m) => logs.push(m) },
      fetch: fake.fetch,
      now: () => NOW,
      sleep: async () => {},
    })
  expect(await cli(['route', 'set', '1', 'alpi'])).toBe(0)
  expect(await cli(['route', 'set', '2', 'franch'])).toBe(0)
  expect(
    await cli(['load', '--project', `alpi=${alpi}`, '--project', `franch=${franch}`]),
    logs.join('\n'),
  ).toBe(0)

  // Файлы первого запуска.
  addFile(5001)
  // Google Drive: внешнее место хранения, только ссылка.
  pdFiles.set(
    5002,
    pdFile(5002, {
      file_name: 'Презентація',
      remote_location: 'googledocs',
      remote_id: 'gdoc-1',
      url: 'https://docs.google.com/document/d/vygadanyi/edit',
      file_size: 0,
    }),
  )
  // Имена, которые пытаются выйти из папки хранилища.
  addFile(5003, { deal_id: 1003, file_name: '../../etc/passwd' }, ascii('root:x:0:0\n'))
  addFile(5004, { deal_id: 1003, file_name: '/etc/passwd' }, ascii('root:x:0:0\n'))
  addFile(5005, { deal_id: 1003, file_name: 'zvit\u0000.txt' }, ascii('звіт\n'))
  addFile(5006, { deal_id: 1003, file_name: '..∕..∕etc∕passwd' }, ascii('x\n'))
  // Больше предела: по списку, по Content-Length, по прочитанным байтам.
  addFile(5007, { deal_id: 1003, file_size: MAX_FILE_BYTES + 1 })
  addFile(5008, { deal_id: 1003, file_size: 100 })
  declaredLength.set(5008, MAX_FILE_BYTES + 1)
  pulled.set(5009, 0)
  pdFiles.set(5009, pdFile(5009, { deal_id: 1003, file_size: 100 }))
  contents.set(5009, () => bigStream(5009, 40))
  // Картинка заметки 4003: в список тоже входит (прикреплена к той же сделке).
  addFile(
    NOTE_IMAGE_FILE,
    { deal_id: 1003, note_id: 4003, file_name: 'photo.png', update_time: '2025-01-01 00:00:00' },
    PNG,
  )
  // Файл сделки «Франча».
  addFile(5011, { deal_id: 1002 })
  // Тип из Pipedrive не важен: HTML под именем картинки — не картинка и не страница.
  addFile(
    5012,
    { deal_id: 1003, file_name: 'evil.png' },
    ascii('<html><script>alert(1)</script></html>'),
  )
  declaredType.set(5012, 'image/png')
  declaredType.set(5001, 'text/html')

  dealBefore = await owner
    .selectFrom('deal')
    .select('updated_at')
    .where('id', '=', (await linked(alpi, 'deal', 1001)) ?? '')
    .executeTakeFirstOrThrow()
  eventsBefore = await count('webhook_event')
  journalBefore = await count('change_log')
})

afterAll(async () => {
  await app?.destroy()
  await owner?.destroy()
  await testDb?.stop()
})

/** Прочитано кусков потока файла (большой файл: чтение должно оборваться на пределе). */
const pulled = new Map<number, number>()

/** Поток `chunks` кусков по 1 МБ без Content-Length. */
function bigStream(id: number, chunks: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(1024 * 1024).fill(0x41)
  let n = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (n >= chunks) {
        controller.close()
        return
      }
      n++
      pulled.set(id, n)
      controller.enqueue(chunk)
    },
  })
}

describe('файлы Pipedrive: перенос фоном', () => {
  let first: Awaited<ReturnType<typeof runFiles>>

  it('файл сделки скачан: байты совпадают, строка file с автором и датой из Pipedrive; Google Drive — запись-ссылка без скачивания', async () => {
    first = await runFiles(options())
    expect(first.status, logs.join('\n')).toBe('done')
    expect(first.failed).toEqual([])

    const [file] = await fileOf(5001)
    const deal = await linked(alpi, 'deal', 1001)
    const author = await owner
      .selectFrom('user')
      .select('id')
      .where('email', '=', 'vlasnyk@example.test')
      .executeTakeFirstOrThrow()
    expect(file).toMatchObject({
      project_id: alpi,
      deal_id: deal,
      contact_id: null,
      organization_id: null,
      name: 'Договір 5001.pdf',
      // Тип — по содержимому, не text/html из заголовка Pipedrive.
      content_type: 'application/pdf',
      size: String(pdfBytes(5001).byteLength),
      author_id: author.id,
      storage_key: `${alpi}/${file?.id}`,
    })
    expect(iso(file?.created_at ?? null)).toBe('2025-02-03T04:05:06.000Z')
    expect(readFileSync(join(storageRoot, alpi, file?.id ?? ''))).toEqual(
      Buffer.from(pdfBytes(5001)),
    )

    // Google Drive — запись-ссылка у сделки, без скачивания и без строки file.
    expect(await fileOf(5002)).toEqual([])
    expect(downloads(5002)).toBe(0)
    expect(await linksOf(alpi, 'deal', 1001)).toEqual({
      '5002': {
        name: 'Презентація',
        reason: 'remote',
        remote: 'googledocs',
        url: 'https://docs.google.com/document/d/vygadanyi/edit',
        size: 0,
      },
    })
    // Токен — только в заголовке и только хосту API; адрес Google Drive не запрашивался.
    expect(seen.every((r) => r.host === API_HOST && r.token === LOAD_TOKEN)).toBe(true)
  })

  it('имя ../../etc/passwd (и абсолютный путь, нулевой байт, юникодные слеши) не выходит за папку хранилища', async () => {
    const names = await Promise.all(
      [5003, 5004, 5005, 5006].map(async (id) => (await fileOf(id))[0]?.name),
    )
    expect(names).toEqual(['passwd', 'passwd', 'zvit.txt', '..∕..∕etc∕passwd'])
    // В папке вокруг хранилища — только оно; в хранилище — только «<проект>/<id файла CRM>».
    expect(readdirSync(sandbox)).toEqual(['storage'])
    expect(existsSync(join(sandbox, 'etc'))).toBe(false)
    const objects = storedObjects()
    const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
    for (const key of objects) expect(key).toMatch(new RegExp(`^${uuid}/${uuid}$`))
    // Объект — ровно у каждой строки file, лишних нет (и от файлов больше предела).
    const rows = await owner.selectFrom('file').select('storage_key').execute()
    expect(objects).toEqual(rows.map((r) => r.storage_key).sort())
  })

  it('файл больше предела — FILE_TOO_LARGE, ссылка вместо файла (по списку, по Content-Length, по прочитанным байтам)', async () => {
    for (const id of [5007, 5008, 5009]) expect(await fileOf(id), String(id)).toEqual([])
    const links = await linksOf(alpi, 'deal', 1003)
    expect(links).toMatchObject({
      '5007': { reason: 'too_large', size: MAX_FILE_BYTES + 1 },
      '5008': { reason: 'too_large' },
      '5009': { reason: 'too_large' },
    })
    // По списку — даже не скачивался; поток оборван на пределе, а не дочитан до конца.
    expect(downloads(5007)).toBe(0)
    expect(pulled.get(5009)).toBeLessThan(30)
    const issues = await owner
      .selectFrom('pipedrive_issue')
      .select(['pipedrive_id', 'blocking', 'project_id'])
      .where('code', '=', FILE_TOO_LARGE)
      .where('resolved_at', 'is', null)
      .orderBy('pipedrive_id')
      .execute()
    expect(issues).toEqual(
      ['5007', '5008', '5009'].map((id) => ({
        pipedrive_id: id,
        blocking: false,
        project_id: alpi,
      })),
    )
  })

  it('тип файла — по содержимому: HTML под именем картинки — application/octet-stream', async () => {
    const [evil] = await fileOf(5012)
    expect(evil?.content_type).toBe(OCTET_STREAM)
  })

  it('картинка заметки скачана раньше остальных — заметка пересобрана: img с путём файла CRM того же проекта, pipedrive_unmapped снят; внешних адресов нет', async () => {
    const [image] = await fileOf(NOTE_IMAGE_FILE)
    const deal = await linked(alpi, 'deal', 1003)
    expect(image).toMatchObject({ project_id: alpi, deal_id: deal, content_type: 'image/png' })
    const noteId = await linked(alpi, 'note', 4003)
    const note = await owner
      .selectFrom('note')
      .select('text')
      .where('id', '=', noteId ?? '')
      .executeTakeFirstOrThrow()
    expect(note.text).toContain(`/v1/deals/${deal}/files/${image?.id}`)
    expect(note.text).not.toContain('example.com')
    expect(note.text).not.toContain('pipedrive.com')
    const unmapped = await owner
      .selectFrom('pipedrive_unmapped')
      .select('id')
      .where('entity_type', '=', 'note')
      .where('entity_id', '=', '4003')
      .execute()
    expect(unmapped).toEqual([])
    // Скачивания: картинка заметки — первой.
    const order = seen.filter((r) => r.path.endsWith('/download')).map((r) => r.path)
    expect(order[0]).toBe(`/v1/files/${NOTE_IMAGE_FILE}/download`)
    expect(downloads(NOTE_IMAGE_FILE)).toBe(1)
    // Поддельный fetch видел только адреса API Pipedrive (чужой адрес он бы отклонил).
    expect([...new Set(seen.map((r) => r.host))]).toEqual([API_HOST])
  })

  it('deal.updated_at не сдвинулся на «сейчас»; событий и журнала нет', async () => {
    const after = await owner
      .selectFrom('deal')
      .select('updated_at')
      .where('id', '=', (await linked(alpi, 'deal', 1001)) ?? '')
      .executeTakeFirstOrThrow()
    expect(iso(after.updated_at)).toBe(iso(dealBefore.updated_at))
    expect(await count('webhook_event')).toBe(eventsBefore)
    expect(await count('change_log')).toBe(journalBefore)
  })

  it('файл сделки «Франча» — в её проекте; в контексте ALPI его нет (RLS)', async () => {
    const [file] = await fileOf(5011)
    expect(file?.project_id).toBe(franch)
    expect(file?.deal_id).toBe(await linked(franch, 'deal', 1002))
    const seenFromAlpi = await withProject(app, alpi, async (trx) => ({
      file: await trx
        .selectFrom('file')
        .select('id')
        .where('id', '=', file?.id ?? '')
        .execute(),
      link: await trx
        .selectFrom('external_link')
        .select('id')
        .where('entity_type', '=', 'file')
        .where('external_id', '=', '5011')
        .execute(),
    }))
    expect(seenFromAlpi).toEqual({ file: [], link: [] })
  })

  it('ход для страницы состояния: done — перенесённые (скачанные и ссылки), total — не меньше', async () => {
    const state = await filesState(app)
    const files = await owner.selectFrom('file').select('id').execute()
    // Ссылки: 5002 (Google Drive), 5007–5009 (больше предела).
    expect(state.done).toBe(files.length + 4)
    expect(state.total).toBe(pdFiles.size)
    expect(state.complete).toBe(true)
    const row = await owner
      .selectFrom('pipedrive_cursor')
      .select('backfill_state')
      .where('entity', '=', FILES_STATE_ENTITY)
      .executeTakeFirstOrThrow()
    expect(row.backfill_state).toMatchObject({ done: state.done, total: state.total })
  })

  it('повтор — без дублей и без повторного скачивания', async () => {
    const before = seen.length
    const filesBefore = await owner.selectFrom('file').select('id').execute()
    // Проход заново с начала списка: все файлы уже перенесены.
    await updateFilesState(app, (s) => ({ ...s, complete: false, start: 0 }))
    const again = await runFiles(options({ now: () => NEXT_DAY }))
    expect(again.status).toBe('done')
    expect(again.files.downloaded ?? 0).toBe(0)
    expect(again.files.link ?? 0).toBe(0)
    expect(seen.slice(before).filter((r) => r.path.endsWith('/download'))).toEqual([])
    expect((await owner.selectFrom('file').select('id').execute()).length).toBe(filesBefore.length)
    const links = await owner
      .selectFrom('external_link')
      .select(['project_id', 'external_id'])
      .where('entity_type', '=', 'file')
      .execute()
    expect(new Set(links.map((l) => `${l.project_id}:${l.external_id}`)).size).toBe(links.length)
  })

  it('предел бюджета — остановка и продолжение со следующего файла при следующем запуске', async () => {
    // Новые файлы сделки 1005 — самые новые в списке.
    for (const [i, id] of [5101, 5102, 5103, 5104].entries()) {
      addFile(id, { deal_id: 1005, update_time: `2026-12-0${4 - i} 10:00:00` })
    }
    await owner.deleteFrom('pipedrive_cursor').where('entity', '=', FILES_STATE_ENTITY).execute()
    // GET /users (10) + страница списка (20) + два скачивания (по 20): третье не уходит.
    const stopped = await runFiles(options({ now: () => DAY_3, dailyTokens: 70 }))
    expect(stopped.status).toBe('budget')
    expect([5101, 5102, 5103, 5104].map(downloads)).toEqual([1, 1, 0, 0])
    expect((await filesState(app)).retry[0]).toBe(5103)

    const resumed = await runFiles(options({ now: () => DAY_4 }))
    expect(resumed.status).toBe('done')
    expect([5101, 5102, 5103, 5104].map(downloads)).toEqual([1, 1, 1, 1])
    for (const id of [5101, 5102, 5103, 5104]) expect(await fileOf(id), String(id)).toHaveLength(1)
  })

  it('отказ по одному файлу не обрывает запуск: код и попытки в failures', async () => {
    addFile(5201, { deal_id: 1007, update_time: '2026-12-10 10:00:00' })
    addFile(5202, { deal_id: 1007, update_time: '2026-12-09 10:00:00' })
    failingDownloads.set(5201, 403)
    await updateFilesState(app, (s) => ({ ...s, complete: false, start: 0 }))
    const run = await runFiles(options({ now: () => DAY_5 }))
    expect(run.status).toBe('done')
    expect(run.failed).toEqual([{ id: 5201, code: 'HTTP_403' }])
    expect((await filesState(app)).failures['5201']).toEqual({ code: 'HTTP_403', attempts: 1 })
    expect(await fileOf(5202)).toHaveLength(1)
    failingDownloads.delete(5201)
  })

  it('Pipedrive лежит (серия 5xx и проверка последнего файла не прошла) — запуск оборван, попытки серии не засчитаны', async () => {
    const ids = Array.from({ length: HISTORY_FAILURE_STREAK }, (_, i) => 5301 + i)
    for (const [i, id] of ids.entries()) {
      addFile(id, { deal_id: 1009, update_time: `2026-12-11 1${i}:00:00` })
    }
    const { lastGoodFile } = await filesState(app)
    expect(lastGoodFile).not.toBeNull()
    for (const id of [...ids, lastGoodFile ?? 0]) failingDownloads.set(id, 502)
    await updateFilesState(app, (s) => ({ ...s, complete: false, start: 0, failures: {} }))
    const error = await runFiles(options({ now: () => DAY_5 })).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PipedriveNotResponding)
    const state = await filesState(app)
    for (const id of ids) expect(state.failures[String(id)], String(id)).toBeUndefined()
    expect(state.start).toBe(0)

    // Проверка отвечает — виноваты сами файлы: попытки засчитаны, запуск идёт дальше.
    failingDownloads.delete(lastGoodFile ?? 0)
    const run = await runFiles(options({ now: () => DAY_5 }))
    expect(run.status).toBe('done')
    const after = await filesState(app)
    for (const id of ids)
      expect(after.failures[String(id)], String(id)).toEqual({ code: 'HTTP_502', attempts: 1 })
    for (const id of ids) failingDownloads.delete(id)
  })

  it('проект вышел из зеркала во время запуска — записей в нём нет, объекта в хранилище нет', async () => {
    addFile(5401, { deal_id: 1011, update_time: '2026-12-12 12:00:00' })
    addFile(5402, { deal_id: 1013, update_time: '2026-12-12 11:00:00' })
    addFile(5403, { deal_id: 1004, update_time: '2026-12-12 10:00:00' })
    onDownload = async (id) => {
      if (id === 5401) {
        await owner
          .updateTable('project')
          .set({ pipedrive_mirror: false })
          .where('id', '=', alpi)
          .execute()
      }
    }
    await updateFilesState(app, (s) => ({ ...s, complete: false, start: 0 }))
    try {
      const run = await runFiles(options({ now: () => DAY_5 }))
      expect(run.status).toBe('done')
      expect(await fileOf(5401)).toEqual([])
      expect(await fileOf(5402)).toEqual([])
      expect(downloads(5402)).toBe(0)
      expect((await fileOf(5403))[0]?.project_id).toBe(franch)
      const rows = await owner.selectFrom('file').select('storage_key').execute()
      expect(storedObjects()).toEqual(rows.map((r) => r.storage_key).sort())
    } finally {
      onDownload = null
      await owner
        .updateTable('project')
        .set({ pipedrive_mirror: true })
        .where('id', '=', alpi)
        .execute()
    }
  })

  it('сделку CRM убрали в корзину во время скачивания — строки file нет, объекта в хранилище нет', async () => {
    addFile(5601, { deal_id: 1017, update_time: '2026-12-12 13:00:00' })
    const dealId = await linked(alpi, 'deal', 1017)
    expect(dealId).not.toBeNull()
    onDownload = async (id) => {
      if (id === 5601) {
        await owner
          .updateTable('deal')
          .set({ deleted_at: new Date() })
          .where('id', '=', String(dealId))
          .execute()
      }
    }
    await updateFilesState(app, (s) => ({ ...s, complete: false, start: 0 }))
    try {
      const run = await runFiles(options({ now: () => DAY_5 }))
      expect(run.status).toBe('done')
      expect(downloads(5601)).toBe(1)
      expect(await fileOf(5601)).toEqual([])
      const rows = await owner.selectFrom('file').select('storage_key').execute()
      expect(storedObjects()).toEqual(rows.map((r) => r.storage_key).sort())
    } finally {
      onDownload = null
      await owner
        .updateTable('deal')
        .set({ deleted_at: null })
        .where('id', '=', String(dealId))
        .execute()
    }
  })

  it('новые файлы во время зеркала — через /v1/recents того же задания', async () => {
    await updateFilesState(app, (s) => ({ ...s, complete: true }))
    const late = new Date(DAY_5.getTime() + 60 * 60 * 1000)
    addFile(5501, { deal_id: 1015, update_time: '2026-12-18 09:30:00' })
    const before = seen.length
    const run = await runFiles(options({ now: () => late }))
    expect(run.status).toBe('done')
    expect(seen.slice(before).map((r) => r.path)).toContain('/v1/recents')
    expect(seen.slice(before).map((r) => r.path)).not.toContain('/v1/files')
    expect(await fileOf(5501)).toHaveLength(1)
    expect(FILES_PAGE).toBe(100)
  })

  it('проект вышел из зеркала до пересборки заметки — заметка в нём не меняется, исходный HTML остаётся', async () => {
    // Заметка 4005 (сделка 1005, ALPI) ждёт картинку уже перенесённого в ALPI файла.
    const html = `<p>Ще фото</p><img src="https://alpi.pipedrive.com/api/v1/files/${NOTE_IMAGE_FILE}/download">`
    await owner
      .insertInto('pipedrive_unmapped')
      .values({
        project_id: alpi,
        entity_type: 'note',
        entity_id: '4005',
        data: JSON.stringify({ standard_fields: { content: html } }),
      })
      .execute()
    const noteId = (await linked(alpi, 'note', 4005)) ?? ''
    const textOf = async () =>
      (
        await owner
          .selectFrom('note')
          .select('text')
          .where('id', '=', noteId)
          .executeTakeFirstOrThrow()
      ).text
    const before = await textOf()
    // Проект выходит из зеркала, когда запуск уже начался (первый запрос — пользователи).
    onRequest = async (path) => {
      if (path === '/v1/users') {
        await owner
          .updateTable('project')
          .set({ pipedrive_mirror: false })
          .where('id', '=', alpi)
          .execute()
      }
    }
    try {
      await runFiles(options({ now: () => DAY_5 }))
      expect(await textOf()).toBe(before)
      expect(await linksOf(alpi, 'note', 4005)).toBeNull()
      const pending = await owner
        .selectFrom('pipedrive_unmapped')
        .select('id')
        .where('entity_type', '=', 'note')
        .where('entity_id', '=', '4005')
        .execute()
      expect(pending).toHaveLength(1)
    } finally {
      onRequest = null
      await owner
        .updateTable('project')
        .set({ pipedrive_mirror: true })
        .where('id', '=', alpi)
        .execute()
    }
    // В зеркале — пересобирается: картинка из файла CRM, строка снята.
    await runFiles(options({ now: () => DAY_5 }))
    expect(await textOf()).toContain('/files/')
    const left = await owner
      .selectFrom('pipedrive_unmapped')
      .select('id')
      .where('entity_type', '=', 'note')
      .where('entity_id', '=', '4005')
      .execute()
    expect(left).toEqual([])
  })

  it('доля суток — общая с историей: израсходовала история — файлы не читают ничего', async () => {
    await updateState(app, (s) => ({ ...s, day: utcDay(DAY_5), spent: 600 }))
    const before = seen.length
    const run = await runFiles(options({ now: () => DAY_5, dailyTokens: 1000, share: 60 }))
    expect(run.status).toBe('budget')
    expect(seen.slice(before)).toEqual([])
    // Остаток доли после истории — предел клиента файлов (свой расход файлов за сутки — 0).
    await updateFilesState(app, (s) => ({ ...s, spent: 0 }))
    let limit: number | null = null
    await runFiles(
      options({
        now: () => DAY_5,
        dailyTokens: 1000,
        share: 70,
        client: (maxTokens) => {
          limit = maxTokens
          return options().client(maxTokens)
        },
      }),
    )
    expect(limit).toBe(700 - 600)
  })
})

const utcDay = (at: Date) => at.toISOString().slice(0, 10)
