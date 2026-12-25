import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PIPEDRIVE_API_URL } from '../pipedrive-filters/client.ts'
import { F, PD_USERS, pipedriveExport } from '../pipedrive-filters/fixtures.ts'
import { type ImportDatabase, startImportDatabase } from '../pipedrive-filters/fixtures-db.ts'
import { runPipedriveFiltersCli } from './pipedrive-filters.ts'

// `pnpm pipedrive-filters export` (тикет crm-filters/20): токен только из PIPEDRIVE_API_TOKEN и
// нигде не появляется — ни в выводе, ни в файле, ни в тексте ошибки. Сеть не ходит: fetch
// подменён, ответы Pipedrive выдуманы.

const TOKEN = 'vygadanyi-token-fedcba9876543210'
const NOW = new Date('2026-12-03T12:00:00Z')

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const FILTER_IDS: Record<string, number> = { deals: 7, people: 8, org: 9, activity: 10 }

/** Выдуманный Pipedrive: по фильтру на сущность, один выбран; справочники с именами и email. */
function fakePipedrive() {
  const urls: string[] = []
  const methods: Array<string | undefined> = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    urls.push(url.href)
    methods.push(init?.method)
    const path = url.pathname.replace('/v1', '')
    if (path === '/filters') {
      const type = url.searchParams.get('type')
      return json({
        success: true,
        data: [
          {
            id: FILTER_IDS[type ?? ''] ?? 0,
            name: 'Вигаданий фільтр',
            type,
            last_used_time: type === 'deals' ? '2026-12-01 09:00:00' : null,
          },
        ],
      })
    }
    const detail = /^\/filters\/(\d+)$/.exec(path)
    if (detail) {
      const id = Number(detail[1])
      return json({ success: true, data: { id, conditions: { glue: 'and', conditions: [] } } })
    }
    if (path === '/filters/helpers') return json({ success: true, data: { operators: {} } })
    if (path === '/users') {
      return json({
        success: true,
        data: [{ id: 1, name: 'Вигадана Особа', email: 'osoba@example.com' }],
      })
    }
    return json({ success: true, data: [] })
  }) as typeof globalThis.fetch
  return { fetch, urls, methods }
}

function capture() {
  const lines: string[] = []
  return { out: { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) }, lines }
}

const noSleep = async () => {}

function run(args: string[], options: { fetch?: typeof fetch; env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pipedrive-filters-'))
  const { out, lines } = capture()
  const exit = runPipedriveFiltersCli(args, {
    env: options.env ?? { PIPEDRIVE_API_TOKEN: TOKEN },
    cwd: dir,
    out,
    now: () => NOW,
    sleep: noSleep,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  })
  return { exit, lines, dir }
}

describe('pipedrive-filters export', () => {
  it('пишет файл: выбранный фильтр, справочники, сводка; токена нет ни в файле, ни в выводе', async () => {
    const pd = fakePipedrive()
    const { exit, lines, dir } = run(['export', '--out', 'our.pipedrive-export.json'], {
      fetch: pd.fetch,
    })

    expect(await exit).toBe(0)
    const file = join(dir, 'our.pipedrive-export.json')
    const text = readFileSync(file, 'utf8')
    const data = JSON.parse(text)
    expect(data.filters).toEqual([{ id: 7, conditions: { glue: 'and', conditions: [] } }])
    expect(data.summary.deals).toMatchObject({ total: 1, selected: 1 })
    expect(data.dictionaries.users).toEqual([
      { id: 1, name: 'Вигадана Особа', email: 'osoba@example.com' },
    ])
    expect(text).not.toContain(TOKEN)
    // Персональные данные — только владельцу файла. На Windows права POSIX не действуют.
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o077).toBe(0)

    const output = lines.join('\n')
    expect(output).not.toContain(TOKEN)
    // Сводка в выводе — числа без имён и email: её можно переписать в тикет.
    expect(output).toMatch(/deals: всего 1, выбрано 1/)
    expect(output).not.toContain('osoba@example.com')
    expect(output).not.toContain('Вигадана Особа')

    expect(pd.methods.every((m) => m === 'GET')).toBe(true)
    expect(pd.urls.every((u) => u.startsWith(`${PIPEDRIVE_API_URL}/`))).toBe(true)
  })

  it('401 — код выхода 1, в выводе причина без токена и без тела ответа; файл не создан', async () => {
    const fetch = (async () =>
      json({ success: false, error: `bad token ${TOKEN}` }, 401)) as typeof globalThis.fetch
    const { exit, lines, dir } = run(['export', '--out', 'x.pipedrive-export.json'], { fetch })

    expect(await exit).toBe(1)
    const output = lines.join('\n')
    expect(output).toMatch(/401/)
    expect(output).not.toContain(TOKEN)
    expect(() => statSync(join(dir, 'x.pipedrive-export.json'))).toThrow()
  })

  it('без PIPEDRIVE_API_TOKEN — код 1 и ни одного запроса', async () => {
    const pd = fakePipedrive()
    const { exit, lines } = run(['export', '--out', 'x.pipedrive-export.json'], {
      fetch: pd.fetch,
      env: {},
    })
    expect(await exit).toBe(1)
    expect(lines.join('\n')).toMatch(/PIPEDRIVE_API_TOKEN/)
    expect(pd.urls).toEqual([])
  })

  it('--only из файла: ровно эти id, без правила дней', async () => {
    const pd = fakePipedrive()
    const dir = mkdtempSync(join(tmpdir(), 'pipedrive-only-'))
    const ids = join(dir, 'ids.txt')
    writeFileSync(ids, '8\n')
    const { exit, dir: outDir } = run(
      ['export', '--out', 'o.pipedrive-export.json', '--only', ids],
      {
        fetch: pd.fetch,
      },
    )
    expect(await exit).toBe(0)
    // Фильтр 8 ни разу не использован, фильтр 7 — два дня назад: берётся только 8.
    expect(pd.urls).toContain(`${PIPEDRIVE_API_URL}/filters/8`)
    expect(pd.urls).not.toContain(`${PIPEDRIVE_API_URL}/filters/7`)
    const data = JSON.parse(readFileSync(join(outDir, 'o.pipedrive-export.json'), 'utf8'))
    expect(data.selection).toEqual({ only: [8], notFound: [] })
    expect(data.filters.map((f: { id: number }) => f.id)).toEqual([8])
  })

  it('неверные аргументы — код 2, ни одного запроса', async () => {
    const pd = fakePipedrive()
    for (const args of [
      [],
      ['import'],
      ['export'],
      ['export', '--out', 'filters.json'],
      ['export', '--out', 'a.pipedrive-export.json', '--used-within-days', '0'],
      ['export', '--out', 'a.pipedrive-export.json', '--used-within-days', 'abc'],
      ['export', '--out', 'a.pipedrive-export.json', '--used-within-days', '7', '--only', 'x'],
      ['export', '--out', 'a.pipedrive-export.json', '--token', TOKEN],
    ]) {
      const { exit, lines } = run(args, { fetch: pd.fetch })
      expect(await exit).toBe(2)
      expect(lines.join('\n')).not.toContain(TOKEN)
    }
    expect(pd.urls).toEqual([])
  })
})

// `pnpm pipedrive-filters import` (тикет crm-filters/09): читает файл выгрузки, без сети и без
// токена; отчёт Markdown и JSON — рядом с файлом, права только владельцу, без email и имён.
describe('pipedrive-filters import', () => {
  let db: ImportDatabase
  let dir: string

  beforeAll(async () => {
    db = await startImportDatabase()
    dir = mkdtempSync(join(tmpdir(), 'pipedrive-import-'))
    writeFileSync(join(dir, 'our.pipedrive-export.json'), JSON.stringify(pipedriveExport()))
  })

  afterAll(async () => {
    await db?.stop()
  })

  function runImport(args: string[], as: Kysely<Database> = db.appDb) {
    const { out, lines } = capture()
    const exit = runPipedriveFiltersCli(['import', ...args], {
      env: {},
      cwd: dir,
      out,
      db: as,
      fetch: (async () => {
        throw new Error('сеть в переносе не нужна')
      }) as typeof globalThis.fetch,
    })
    return { exit, lines }
  }

  const transferred = () =>
    db.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', db.projects.alpi)
      .where('source_pipedrive_id', 'is not', null)
      .execute()

  it('по умолчанию — пробный прогон: отчёт рядом с файлом, в базе ничего', async () => {
    const { exit, lines } = runImport(['our.pipedrive-export.json', '--project', 'alpi'])
    expect(await exit).toBe(0)
    expect(await transferred()).toEqual([])
    const md = join(dir, 'our.import-alpi.md')
    const report = JSON.parse(readFileSync(join(dir, 'our.import-alpi.json'), 'utf8'))
    expect(report).toMatchObject({ apply: false, project: { code: 'alpi' } })
    const text = `${readFileSync(md, 'utf8')}\n${JSON.stringify(report)}\n${lines.join('\n')}`
    for (const user of PD_USERS) {
      expect(text).not.toContain(user.email)
      expect(text).not.toContain(user.name)
    }
    if (process.platform !== 'win32') expect(statSync(md).mode & 0o077).toBe(0)
    expect(lines.join('\n')).toMatch(/пробный прогон/i)
  })

  it('--dry-run (spec.md) принимается и ничего не меняет: пробный прогон и так по умолчанию', async () => {
    const { exit, lines } = runImport([
      'our.pipedrive-export.json',
      '--project',
      'alpi',
      '--dry-run',
    ])
    expect(await exit).toBe(0)
    expect(await transferred()).toEqual([])
    expect(lines.join('\n')).toMatch(/пробный прогон/i)
    // Вместе с --apply — противоречие: код 2, ничего не записано.
    expect(
      await runImport(['our.pipedrive-export.json', '--project', 'alpi', '--dry-run', '--apply'])
        .exit,
    ).toBe(2)
    expect(await transferred()).toEqual([])
  })

  it('--apply записывает; --only — только перечисленные', async () => {
    const ids = join(dir, 'ids.txt')
    writeFileSync(ids, `${F.rotting}\n`)
    const { exit } = runImport([
      'our.pipedrive-export.json',
      '--project',
      'alpi',
      '--only',
      ids,
      '--apply',
    ])
    expect(await exit).toBe(0)
    expect(await transferred()).toHaveLength(1)
  })

  it('в названии из старой выгрузки символ с кодом 0 — фильтр записан без него', async () => {
    await db.owner.deleteFrom('saved_filter').where('source_pipedrive_id', '=', F.rotting).execute()
    const exported = pipedriveExport()
    for (const filter of exported.filters as { id: number; name: string }[]) {
      if (filter.id === F.rotting) filter.name = 'Засто\u0000яні'
    }
    writeFileSync(join(dir, 'nul.pipedrive-export.json'), JSON.stringify(exported))
    const only = join(dir, 'nul-ids.txt')
    writeFileSync(only, `${F.rotting}\n`)
    const args = ['nul.pipedrive-export.json', '--project', 'alpi', '--only', only, '--apply']
    expect(await runImport(args).exit).toBe(0)
    const saved = await db.owner
      .selectFrom('saved_filter')
      .select('name')
      .where('source_pipedrive_id', '=', F.rotting)
      .execute()
    expect(saved).toEqual([{ name: 'Застояні' }])
  })

  it('под ролью, которая обходит row-level security, — код 1, ни записи, ни отчёта', async () => {
    writeFileSync(join(dir, 'role.pipedrive-export.json'), JSON.stringify(pipedriveExport()))
    const everything = () =>
      db.owner
        .selectFrom('saved_filter')
        .select(['id', 'project_id', 'name', 'visibility', 'filter', 'updated_at'])
        .orderBy('id')
        .execute()
    const before = await everything()
    const bypass = await db.connectAs('alpi_import_bypass', 'bypassrls in role alpi_app')
    // Владелец таблиц (суперпользователь тестовой базы) и роль приложения с BYPASSRLS.
    for (const [as, problem] of [
      [db.owner, /суперпользователь/],
      [bypass, /BYPASSRLS/],
    ] as const) {
      for (const project of ['alpi', 'franch']) {
        const { exit, lines } = runImport(
          ['role.pipedrive-export.json', '--project', project, '--apply'],
          as,
        )
        expect(await exit).toBe(1)
        const text = lines.join('\n')
        expect(text).toMatch(/Перенос не запущен/)
        expect(text).toMatch(problem)
        expect(text).not.toMatch(/записано/)
        expect(existsSync(join(dir, `role.import-${project}.md`))).toBe(false)
        expect(existsSync(join(dir, `role.import-${project}.json`))).toBe(false)
      }
    }
    expect(await everything()).toEqual(before)
    // Та же выгрузка ролью приложения переносится: отказ — из-за роли, а не из-за файла.
    expect(await runImport(['role.pipedrive-export.json', '--project', 'alpi']).exit).toBe(0)
  })

  it('нет файла или проекта — код 1; неверные аргументы — код 2', async () => {
    expect(await runImport(['nemaye.pipedrive-export.json', '--project', 'alpi']).exit).toBe(1)
    const unknown = runImport(['our.pipedrive-export.json', '--project', 'nemaye'])
    expect(await unknown.exit).toBe(1)
    expect(unknown.lines.join('\n')).toMatch(/проекта с кодом «nemaye» нет/)
    for (const args of [
      ['our.pipedrive-export.json'],
      ['--project', 'alpi'],
      ['our.pipedrive-export.json', 'other.json', '--project', 'alpi'],
      ['our.pipedrive-export.json', '--project', 'alpi', '--used-within-days', '7'],
      ['our.pipedrive-export.json', '--project', 'alpi', '--out', 'x.pipedrive-export.json'],
    ]) {
      expect(await runImport(args).exit).toBe(2)
    }
  })
})
