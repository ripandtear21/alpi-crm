import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { noteImageRefs } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runSeed, type SeedDeps } from '../cli/seed.ts'
import { detectContentType } from '../files/sniff.ts'
import { objectKey } from '../storage/storage.ts'
import { type ApiHarness, ORIGIN, startApiHarness } from '../testing/api-harness.ts'
import { SEED_NOTE_MARKS } from './notes-plan.ts'
import { SEED_SOURCE } from './store.ts'

// Заметки и владельцы контактов и организаций pnpm seed в базе (тикет crm-pipedrive-look/38):
// запись с картинкой в хранилище файлов (STORAGE_DIR), повторный запуск без дублей и --reset,
// который удаляет заметки и файлы seed вместе с содержимым — ручная заметка на сделке seed и её
// сделка остаются.

const SCALE = ['--scale', '0.05']
const SLOW = 240_000
const MANAGER = 'seed.manager02@example.com'

describe('заметки и владельцы pnpm seed', () => {
  let h: ApiHarness
  let deps: SeedDeps
  let storageDir = ''
  const silent = { log: () => {}, error: () => {} }

  beforeAll(async () => {
    h = await startApiHarness('alpi_seed_notes_test')
    const dir = await mkdtemp(path.join(tmpdir(), 'alpi-seed-notes-'))
    // Хранилище файлов seed — как у API: STORAGE_DIR окружения seed.
    storageDir = path.join(dir, 'files')
    deps = {
      serviceDb: h.owner,
      databaseUrl: h.appUrl,
      appDatabaseUrl: h.appUrl,
      auth: h.auth,
      authUrl: ORIGIN,
      env: { NODE_ENV: 'test', STORAGE_DIR: storageDir },
      credentialsFile: path.join(dir, 'creds.json'),
      out: silent,
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function projectId(code: string): Promise<string> {
    const row = await h.owner
      .selectFrom('project')
      .select('id')
      .where('code', '=', code)
      .executeTakeFirst()
    if (!row) throw new Error(`нет проекта ${code}`)
    return row.id
  }

  /** Заметки и файлы всего; ссылки seed на заметки и файлы. */
  async function counts() {
    const { rows } = await sql<{ notes: number; files: number; links: number }>`
      select
        (select count(*)::int from note) as notes,
        (select count(*)::int from file) as files,
        (select count(*)::int from external_link
          where source = ${SEED_SOURCE} and entity_type in ('note', 'file')) as links
    `.execute(h.owner)
    return rows[0]
  }

  async function seedNotes(pid: string) {
    const { rows } = await sql<{
      id: string
      deal_id: string | null
      text: string
      pinned: boolean
      author: string
      owner: string | null
    }>`
      select n.id, n.deal_id, n.text, n.pinned_at is not null as pinned, u.email as author,
        (select o.email from deal d join "user" o on o.id = d.owner_id where d.id = n.deal_id) as owner
      from note n
      join "user" u on u.id = n.author_id
      where n.project_id = ${pid} and exists (
        select 1 from external_link l where l.source = ${SEED_SOURCE} and l.entity_type = 'note'
          and l.entity_id = n.id::text
      )
      order by n.created_at
    `.execute(h.owner)
    return rows
  }

  /** У каждой из трёх заметок seed «Час оновлення» её сделки — время заметки, не «сейчас». */
  async function expectDealsAtNoteTime(pid: string) {
    const { rows } = await sql<{ text: string; created_at: Date; deal_updated_at: Date }>`
      select n.text, n.created_at, d.updated_at as deal_updated_at
      from note n
      join deal d on d.id = n.deal_id
      where n.project_id = ${pid} and exists (
        select 1 from external_link l where l.source = ${SEED_SOURCE} and l.entity_type = 'note'
          and l.entity_id = n.id::text
      )
    `.execute(h.owner)
    for (const mark of Object.values(SEED_NOTE_MARKS)) {
      const row = rows.find((r) => r.text.includes(mark))
      expect(row?.created_at, mark).toBeInstanceOf(Date)
      expect(row?.deal_updated_at, mark).toEqual(row?.created_at)
    }
  }

  it(
    'seed пишет пять помеченных заметок менеджера сценария; картинка — файл сделки в хранилище; повторный запуск без дублей',
    async () => {
      expect(await runSeed(deps, SCALE)).toBe(0)
      const alpi = await projectId('alpi')
      const notes = await seedNotes(alpi)
      expect(notes).toHaveLength(5)
      for (const note of notes) {
        expect(note.author).toBe(MANAGER)
        expect(note.owner).toBe(MANAGER)
      }
      const of = (mark: string) => notes.find((n) => n.text.includes(mark))
      expect(notes.filter((n) => n.pinned)).toEqual([of(SEED_NOTE_MARKS.pinned)])
      expect(of(SEED_NOTE_MARKS.formatted)?.text).toMatch(/<ul><li>/)

      const image = of(SEED_NOTE_MARKS.image)
      const [ref] = noteImageRefs(image?.text ?? '')
      expect(ref).toMatchObject({ record: 'deals', recordId: image?.deal_id })
      const file = await h.owner
        .selectFrom('file')
        .selectAll()
        .where('id', '=', ref?.fileId ?? '')
        .executeTakeFirstOrThrow()
      expect(file).toMatchObject({ deal_id: image?.deal_id, content_type: 'image/png' })
      expect(file.storage_key).toBe(objectKey(alpi, file.id))
      const content = await readFile(path.join(storageDir, ...(file.storage_key ?? '').split('/')))
      expect(detectContentType(content, file.name)).toBe('image/png')
      expect(Number(file.size)).toBe(content.length)
      // Строка file и заметка сдвигают сделку на «сейчас» (deal_touch); seed возвращает её на
      // время заметки — и у сделки заметки с картинкой.
      await expectDealsAtNoteTime(alpi)

      expect(await seedNotes(await projectId('franch'))).toEqual([])
      const first = await counts()
      // Ещё заметки — у запросов тестового ключа API (history-store.ts), без пометки «note».
      expect(first).toMatchObject({ files: 1, links: 6 })

      expect(await runSeed(deps, SCALE)).toBe(0)
      expect(await counts()).toEqual(first)
    },
    SLOW,
  )

  it(
    'контакты и организации seed — с владельцами; у менеджера сценария свои контакты в ALPI',
    async () => {
      const { rows } = await sql<{ code: string; contacts: number; orgs: number; mine: number }>`
        select p.code,
          (select count(*)::int from contact c where c.project_id = p.id and c.owner_id is not null) as contacts,
          (select count(*)::int from organization o where o.project_id = p.id and o.owner_id is not null) as orgs,
          (select count(*)::int from contact c join "user" u on u.id = c.owner_id
            where c.project_id = p.id and u.email = ${MANAGER}) as mine
        from project p order by p.code
      `.execute(h.owner)
      expect(rows.find((r) => r.code === 'alpi')).toMatchObject({ orgs: 0 })
      expect(rows.find((r) => r.code === 'alpi')?.contacts).toBeGreaterThan(0)
      expect(rows.find((r) => r.code === 'alpi')?.mine).toBeGreaterThan(1)
      expect(rows.find((r) => r.code === 'franch')?.orgs).toBeGreaterThan(0)
    },
    SLOW,
  )

  it(
    '--reset удаляет заметки и файлы seed с содержимым и их сделки; ручная заметка на сделке seed держит её',
    async () => {
      const alpi = await projectId('alpi')
      const notes = await seedNotes(alpi)
      const image = notes.find((n) => n.text.includes(SEED_NOTE_MARKS.image))
      const [ref] = noteImageRefs(image?.text ?? '')
      const stored = path.join(storageDir, ...objectKey(alpi, ref?.fileId ?? '').split('/'))
      await access(stored)
      // Ручная заметка — на сделке заметки с картинкой; сделки других заметок seed ничего,
      // кроме заметок seed, не держит.
      const dealId = image?.deal_id ?? ''
      const others = notes.flatMap((n) => (n.deal_id && n.deal_id !== dealId ? [n.deal_id] : []))
      expect(others).toHaveLength(4)
      const author = await h.owner
        .selectFrom('user')
        .select('id')
        .where('email', '=', MANAGER)
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('note')
        .values({
          project_id: alpi,
          deal_id: dealId,
          text: '<p>Ручна нотатка</p>',
          author_id: author.id,
        })
        .execute()

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      expect(await counts()).toEqual({ notes: 1, files: 0, links: 0 })
      await expect(access(stored)).rejects.toThrow()
      const deals = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('id', 'in', [dealId, ...others])
        .execute()
      expect(deals.map((d) => d.id)).toEqual([dealId])
    },
    SLOW,
  )

  it(
    'хранилище не принимает картинку — seed проходит: остальные заметки созданы, картинка пропущена с причиной; следующий запуск с рабочим хранилищем её досоздаёт',
    async () => {
      // STORAGE_DIR внутри обычного файла: каталог хранилища не создать (как каталог без прав).
      const dir = await mkdtemp(path.join(tmpdir(), 'alpi-seed-broken-'))
      const blocker = path.join(dir, 'blocker')
      await writeFile(blocker, '')
      const lines: string[] = []
      const broken: SeedDeps = {
        ...deps,
        env: { NODE_ENV: 'test', STORAGE_DIR: path.join(blocker, 'files') },
        out: { log: (line) => lines.push(line), error: (line) => lines.push(line) },
      }

      expect(await runSeed(broken, SCALE)).toBe(0)
      const alpi = await projectId('alpi')
      const notes = await seedNotes(alpi)
      const marks = (list: { text: string }[]) =>
        Object.values(SEED_NOTE_MARKS).filter((mark) => list.some((n) => n.text.includes(mark)))
      expect(marks(notes)).toEqual(
        Object.values(SEED_NOTE_MARKS).filter((mark) => mark !== SEED_NOTE_MARKS.image),
      )
      expect(await counts()).toMatchObject({ files: 0, links: 4 })
      expect(lines.join('\n')).toMatch(
        /«ALPI[^»]*»: создано заметок сделок 4, картинок 0; заметок с картинкой пропущено 1 \(хранилище файлов не приняло картинку: /,
      )

      expect(await runSeed(deps, SCALE)).toBe(0)
      expect(marks(await seedNotes(alpi))).toEqual(Object.values(SEED_NOTE_MARKS))
      expect(await counts()).toMatchObject({ files: 1, links: 6 })
    },
    SLOW,
  )
})
