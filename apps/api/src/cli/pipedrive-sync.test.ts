import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { deal, LOAD_TOKEN } from '../pipedrive-sync/load-fake.ts'
import { FAKE_PERSONAL, FAKE_TOKEN, fakePipedrive } from '../pipedrive-sync/probe-fake.ts'
import { CONFIRM_DELETIONS, SUSPICIOUS_GONE } from '../pipedrive-sync/reconcile.ts'
import { runRouteCommand } from '../pipedrive-sync/routes.ts'
import { dbContent } from '../pipedrive-sync/testing/db-content.ts'
import {
  type Base,
  NOW as LOADED_AT,
  load,
  loadBench,
  openBase,
} from '../pipedrive-sync/testing/load-bench.ts'
import { archiveDir, DEFAULT_ARCHIVE_DIR, runPipedriveSyncCli } from './pipedrive-sync.ts'

// `pnpm pipedrive-sync probe` (тикет crm-pipedrive-sync/05): только GET, отчёт в папку архива,
// итог в выводе; токен только из PIPEDRIVE_API_TOKEN и нигде не появляется. Сеть не ходит:
// fetch подменён, Pipedrive выдуман.

const NOW = new Date('2026-12-13T09:00:00Z')
/** Отчёт прогона, начатого в NOW. */
const REPORT = 'probe-2026-12-13-090000.md'

async function run(args: string[], env?: Record<string, string>) {
  const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
  const fake = fakePipedrive()
  const lines: string[] = []
  const errors: string[] = []
  const exit = await runPipedriveSyncCli(args, {
    env: env ?? { PIPEDRIVE_API_TOKEN: FAKE_TOKEN, PIPEDRIVE_SYNC_ARCHIVE_DIR: archive },
    cwd: archive,
    out: { log: (m) => lines.push(m), error: (m) => errors.push(m) },
    fetch: fake.fetch,
    now: () => NOW,
    sleep: async () => {},
  })
  return { exit, lines, errors, archive, fake, output: [...lines, ...errors].join('\n') }
}

describe('pipedrive-sync probe', () => {
  it('пишет отчёт probe-<дата>-<время>.md с правами только владельцу и печатает итог', async () => {
    const { exit, lines, archive, output } = await run(['probe'])
    expect(exit).toBe(0)
    const file = join(archive, REPORT)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const report = readFileSync(file, 'utf8')
    expect(report).toContain('# Пробный прогон Pipedrive — 2026-12-13 09:00:00 UTC')
    expect(lines).toContain(`Отчёт: ${file}`)
    expect(output).toContain(
      'Сделки: 8 (открытые 4, из них в архиве Pipedrive 1; выигранные 1, проигранные 1, удалённые 1, остальные архивные 1)',
    )
    expect(output).toContain('пары «контакт и воронка» с ≥ 2 открытыми: 1 (сделок 2)')
    expect(output).toContain('Без контакта: 1')
    expect(output).toContain('Валюты: UAH 4, EUR 2, USD 1, PLN 1')
    expect(output).toContain('заметки 4 (с картинками 3)')
    expect(output).toContain('changelog (8 сделок): самая ранняя запись 2019-03-02')
  })

  it('в отчёте и выводе нет персональных данных из Pipedrive и нет токена', async () => {
    const { archive, output } = await run(['probe'])
    const report = readFileSync(join(archive, REPORT), 'utf8')
    for (const text of [report, output]) {
      for (const value of [...FAKE_PERSONAL, FAKE_TOKEN]) expect(text).not.toContain(value)
    }
  })

  it('второй прогон за день не затирает первый', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
    for (const time of ['09:00:00', '15:30:05']) {
      const exit = await runPipedriveSyncCli(['probe'], {
        env: { PIPEDRIVE_API_TOKEN: FAKE_TOKEN, PIPEDRIVE_SYNC_ARCHIVE_DIR: archive },
        cwd: archive,
        out: { log: () => {}, error: () => {} },
        fetch: fakePipedrive().fetch,
        now: () => new Date(`2026-12-13T${time}Z`),
        sleep: async () => {},
      })
      expect(exit).toBe(0)
    }
    expect(readdirSync(archive).sort()).toEqual([REPORT, 'probe-2026-12-13-153005.md'])
  })

  it('Pipedrive не прислал поле — первой строкой итога, код 0', async () => {
    const real = fakePipedrive()
    const lines: string[] = []
    const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
    const exit = await runPipedriveSyncCli(['probe'], {
      env: { PIPEDRIVE_API_TOKEN: FAKE_TOKEN, PIPEDRIVE_SYNC_ARCHIVE_DIR: archive },
      cwd: archive,
      out: { log: (m) => lines.push(m), error: () => {} },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const res = await real.fetch(input, init)
        if (new URL(String(input)).pathname !== '/api/v2/activities') return res
        const text = (await res.text()).replaceAll('"outcome"', '"other"')
        return new Response(text, { headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
      now: () => NOW,
      sleep: async () => {},
    })
    expect(exit).toBe(0)
    const summary = lines.slice(lines.findIndex((line) => line.startsWith('Итог')) + 1)
    expect(summary[0]).toMatch(/^ {2}Pipedrive не прислал поля: outcome \(задач: 3\)\./)
  })

  it('делает только GET-запросы', async () => {
    const { fake } = await run(['probe'])
    expect(fake.requests.length).toBeGreaterThan(10)
    expect(fake.requests.every((r) => r.method === 'GET')).toBe(true)
  })

  it('при --max-tokens 50 останавливается с понятным сообщением и кодом 1', async () => {
    const { exit, errors, fake, archive } = await run(['probe', '--max-tokens', '50'])
    expect(exit).toBe(1)
    expect(errors.join('\n')).toMatch(
      /Пробный прогон остановлен: Бюджет токенов Pipedrive исчерпан: .*--max-tokens 50; отчёт неполный/,
    )
    expect(fake.requests.length).toBeLessThanOrEqual(5)
    expect(readFileSync(join(archive, REPORT), 'utf8')).toContain('## Не посчитано')
  })

  it('без PIPEDRIVE_API_TOKEN — код 1, сообщение, где задать токен, и ни одного запроса', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
    const { exit, errors, fake } = await run(['probe'], { PIPEDRIVE_SYNC_ARCHIVE_DIR: archive })
    expect(exit).toBe(1)
    expect(errors.join('\n')).toMatch(/PIPEDRIVE_API_TOKEN/)
    expect(errors.join('\n')).toMatch(/docs\/setup\/pipedrive-sync\.md/)
    expect(fake.requests).toHaveLength(0)
    expect(readdirSync(archive)).toEqual([])
  })

  it('токен из пробелов — как отсутствующий', async () => {
    const { exit, fake } = await run(['probe'], { PIPEDRIVE_API_TOKEN: '   ' })
    expect(exit).toBe(1)
    expect(fake.requests).toHaveLength(0)
  })

  it('отказ Pipedrive (401) — код 1, текст без токена', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
    const errors: string[] = []
    const exit = await runPipedriveSyncCli(['probe'], {
      env: { PIPEDRIVE_API_TOKEN: FAKE_TOKEN, PIPEDRIVE_SYNC_ARCHIVE_DIR: archive },
      cwd: archive,
      out: { log: () => {}, error: (m) => errors.push(m) },
      fetch: (async () => new Response('{}', { status: 401 })) as typeof fetch,
      sleep: async () => {},
    })
    expect(exit).toBe(1)
    expect(errors.join('\n')).toMatch(/401.*PIPEDRIVE_API_TOKEN/)
    expect(errors.join('\n')).not.toContain(FAKE_TOKEN)
  })

  it('дневной лимит Pipedrive (429, ждать часы) — код 1, отчёт неполный, дальше ни одного запроса', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
    const fake = fakePipedrive()
    const errors: string[] = []
    const exit = await runPipedriveSyncCli(['probe'], {
      env: { PIPEDRIVE_API_TOKEN: FAKE_TOKEN, PIPEDRIVE_SYNC_ARCHIVE_DIR: archive },
      cwd: archive,
      out: { log: () => {}, error: (m) => errors.push(m) },
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        new URL(String(input)).pathname === '/api/v2/activities'
          ? new Response('{}', { status: 429, headers: { 'retry-after': '7200' } })
          : fake.fetch(input, init)) as typeof fetch,
      now: () => NOW,
      sleep: async () => {},
    })
    expect(exit).toBe(1)
    expect(errors.join('\n')).toMatch(
      /Пробный прогон остановлен: .*429 на GET \/api\/v2\/activities: исчерпан дневной лимит/,
    )
    expect(fake.requests.some((r) => r.url.pathname.startsWith('/v1/leads'))).toBe(false)
    const report = readFileSync(join(archive, REPORT), 'utf8')
    expect(report).toMatch(/- остановлено: .*дневной лимит/)
  })

  /** Прогон, где Pipedrive отвечает по-своему на один путь; `archive` — папка отчётов. */
  const probeFailing = async (path: string, answer: (archive: string) => Response) => {
    const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
    const fake = fakePipedrive()
    const lines: string[] = []
    const errors: string[] = []
    const exit = await runPipedriveSyncCli(['probe'], {
      env: { PIPEDRIVE_API_TOKEN: FAKE_TOKEN, PIPEDRIVE_SYNC_ARCHIVE_DIR: archive },
      cwd: archive,
      out: { log: (m) => lines.push(m), error: (m) => errors.push(m) },
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        new URL(String(input)).pathname === path
          ? answer(archive)
          : fake.fetch(input, init)) as typeof fetch,
      now: () => NOW,
      sleep: async () => {},
    })
    return { exit, lines, errors, archive }
  }

  it('шаг не удался (500) — код 1, «Не посчитано» первой строкой итога, остальное посчитано', async () => {
    const { exit, lines, errors, archive } = await probeFailing(
      '/v1/notes',
      () => new Response('{}', { status: 500 }),
    )
    expect(exit).toBe(1)
    const summary = lines.slice(lines.findIndex((line) => line.startsWith('Итог')) + 1)
    expect(summary[0]).toMatch(/^ {2}Не посчитано: заметки\. Отчёт неполный/)
    expect(summary[1]).toMatch(/^ {2}Сделки: 8/)
    expect(errors.at(-1)).toBe('Пробный прогон неполный, не посчитано: заметки')
    expect(readFileSync(join(archive, REPORT), 'utf8')).toContain('**Не посчитано')
  })

  it('пока прогон идёт, посчитанное лежит в partial.md с правами 0600; в конце файла нет', async () => {
    let partial = ''
    let mode = 0
    const { archive } = await probeFailing('/v1/notes', (dir) => {
      const file = join(dir, 'probe-2026-12-13-090000.partial.md')
      partial = readFileSync(file, 'utf8')
      mode = statSync(file).mode & 0o777
      return new Response('{}', { status: 404 })
    })
    expect(mode).toBe(0o600)
    expect(partial).toContain('**Не посчитано: «заметки» и все шаги после.')
    expect(partial).toContain('Сделки: 8')
    expect(partial).not.toContain(FAKE_TOKEN)
    expect(readdirSync(archive)).toEqual([REPORT])
  })

  it('в папку отчётов писать нельзя — код 1 до первого запроса', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
    // На месте промежуточного отчёта — папка: файл не записать.
    mkdirSync(join(archive, 'probe-2026-12-13-090000.partial.md'))
    const { exit, fake, errors } = await run(['probe'], {
      PIPEDRIVE_API_TOKEN: FAKE_TOKEN,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
    })
    expect(exit).toBe(1)
    expect(fake.requests).toHaveLength(0)
    expect(errors.at(-1)).toMatch(/внутренняя ошибка прогона/)
  })

  it('неверные аргументы — код 2, аргумент не повторяется в выводе', async () => {
    for (const args of [
      [],
      ['nope'],
      ['probe', '--max-tokens', '0'],
      ['probe', '--max-tokens', 'abc'],
      ['probe', `--token=${FAKE_TOKEN}`],
      ['probe', 'extra'],
    ]) {
      const { exit, output, fake } = await run(args)
      expect(exit, args.join(' ')).toBe(2)
      expect(output).not.toContain(FAKE_TOKEN)
      expect(fake.requests).toHaveLength(0)
    }
  })
})

describe('pipedrive-sync probe: маршруты из базы', () => {
  loadBench()

  const probe = async (databaseUrl: string | undefined) => {
    const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
    const result = await run(['probe'], {
      PIPEDRIVE_API_TOKEN: FAKE_TOKEN,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
      ...(databaseUrl === undefined ? {} : { DATABASE_URL: databaseUrl }),
    })
    return { ...result, report: readFileSync(join(archive, REPORT), 'utf8') }
  }
  /** Прогон дошёл до конца, но маршруты — «не проверено», а не «нет»; причина — в выводе и отчёте. */
  const expectUnchecked = (result: Awaited<ReturnType<typeof probe>>, why: string) => {
    expect(result.exit, result.output).toBe(0)
    expect(result.report).toContain('| ALPI продажі | 1 | не проверено | 2 |')
    expect(result.report).not.toContain('| нет | 2 |')
    expect(result.report).toContain(why)
    expect(result.lines.join('\n')).toContain(`Маршруты воронок: не проверено. ${why}`)
    expect(result.errors.join('\n')).toContain(`Маршруты воронок не проверены. ${why}`)
  }

  it('маршрут и список «не переносить» — в таблице; база та же, в Pipedrive только GET', async () => {
    const base = await openBase('probe_routes', () => {})
    await runRouteCommand(base.app, ['unset', '2'])
    const startedAt = new Date()
    const before = await dbContent(base.owner, startedAt)
    const some = await probe(base.appUrl)
    expect(some.exit).toBe(0)
    expect(some.report).toContain('| ALPI продажі | 1 | alpi, воронка pd-1 | 2 |')
    expect(some.report).toContain('| Франч воронка | 2 | нет | 2 | 1 |')
    expect(some.output).toContain(
      'Воронки без маршрута, их сделки в CRM не попадут: 1, открытых сделок в них: 2, из них в архиве Pipedrive: 1 («Франч воронка» (id 2) — 2)',
    )
    expect(some.fake.requests.every((r) => r.method === 'GET')).toBe(true)
    expect(await dbContent(base.owner, startedAt)).toEqual(before)

    await runRouteCommand(base.app, ['skip', '2'])
    expect((await probe(base.appUrl)).report).toContain('| Франч воронка | 2 | не переносить | 2 |')
  })

  it.each([
    ['без маршрута', 'unset', 'нет'],
    ['«не переносить»', 'skip', 'не переносить'],
  ])(
    'воронка %s: открытых сделок в прогоне столько же, сколько назовёт загрузка, и архивные — тоже',
    async (_, action, cellText) => {
      const base = await openBase(`probe_as_load_${action}`, (state) => {
        // Из 15 открытых сделок воронки 2 пять — в архиве Pipedrive, ещё одна открытая удалена.
        for (const n of [2, 4, 6, 8, 10]) state.deals.set(1000 + n, deal(n, { is_archived: true }))
        state.deals.set(1012, deal(12, { is_deleted: true }))
        // Выигранная из архива — не открытая.
        state.deals.set(1032, deal(32, { is_archived: true }))
      })
      await runRouteCommand(base.app, ['unset', '2'])
      if (action === 'skip') await runRouteCommand(base.app, ['skip', '2'])
      const archive = mkdtempSync(join(tmpdir(), 'pipedrive-sync-'))
      const lines: string[] = []
      await runPipedriveSyncCli(['probe'], {
        env: {
          PIPEDRIVE_API_TOKEN: LOAD_TOKEN,
          PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
          DATABASE_URL: base.appUrl,
        },
        cwd: archive,
        out: { log: (m) => lines.push(m), error: () => {} },
        fetch: base.fake.fetch,
        now: () => NOW,
        sleep: async () => {},
      })
      const report = readFileSync(join(archive, REPORT), 'utf8')

      const loaded = await load(base)
      expect(loaded?.unrouted).toEqual([{ id: 2, open: 14, skipped: action === 'skip' }])
      expect(report).toContain(`| Франч | 2 | ${cellText} | 14 | 5 |`)
      expect(lines.join('\n')).toContain(
        'открытых сделок в них: 14, из них в архиве Pipedrive: 5 («Франч» (id 2) — 14)',
      )
    },
    60_000,
  )

  it('DATABASE_URL не задан — прогон как раньше, и сказано, что задать', async () => {
    expectUnchecked(await probe(undefined), 'База CRM не задана. Задайте DATABASE_URL')
  })

  it.each([
    ['база не отвечает', 'postgres://tajemna:parol-bazy@127.0.0.1:1/none', 'ошибка ECONNREFUSED'],
    ['адрес не разобрать', 'postgres://tajemna:parol-bazy@[bad', 'ошибка ERR_INVALID_URL'],
  ])('%s — причина кодом, без адреса, роли и пароля', async (_, url, why) => {
    const result = await probe(url)
    expectUnchecked(result, `База CRM не прочитана: ${why}`)
    expect(`${result.report}${result.output}`).not.toMatch(/tajemna|parol-bazy|127\.0\.0\.1/)
  })

  it('роль, которая обходит row-level security, не годится; нет таблицы — тоже «не проверено»', async () => {
    const base = await openBase('probe_refused', () => {})
    await sql`create role probe_bypass login bypassrls password 'vygadanyi' in role alpi_app`.execute(
      base.owner,
    )
    const url = new URL(base.appUrl)
    Object.assign(url, { username: 'probe_bypass', password: 'vygadanyi' })
    const bypass = await probe(url.href)
    expectUnchecked(bypass, 'База CRM не прочитана: не ответила или роль не годится')
    expect(bypass.output).not.toContain('probe_bypass')

    await sql`drop table pipedrive_pipeline_skip`.execute(base.owner)
    expectUnchecked(await probe(base.appUrl), 'База CRM не прочитана: ошибка 42P01')
  })

  it('сервер принял соединение и молчит — прогон ждёт недолго и идёт дальше', async () => {
    const silent = createServer(() => {}).listen(0, '127.0.0.1')
    await new Promise((ready) => silent.once('listening', ready))
    const { port } = silent.address() as AddressInfo
    try {
      const result = await probe(`postgres://nobody@127.0.0.1:${port}/none`)
      expectUnchecked(result, 'База CRM не прочитана: не ответила')
    } finally {
      silent.close()
    }
  }, 30_000)
})

describe('pipedrive-sync load и route без базы', () => {
  const ID = '0b6f2f3e-8a51-4a39-9d3c-1b2c3d4e5f60'
  const env = {
    PIPEDRIVE_API_TOKEN: FAKE_TOKEN,
    DATABASE_URL: 'postgres://app@127.0.0.1:1/none',
    MIGRATION_DATABASE_URL: 'postgres://owner@127.0.0.1:1/none',
  }

  it('без MIGRATION_DATABASE_URL load не стартует: код 1, понятное сообщение, ни одного запроса', async () => {
    const { MIGRATION_DATABASE_URL: _, ...rest } = env
    const { exit, errors, fake } = await run(['load', '--project', `alpi=${ID}`], rest)
    expect(exit).toBe(1)
    expect(errors.join('\n')).toContain('Не задана переменная окружения MIGRATION_DATABASE_URL')
    expect(fake.requests).toHaveLength(0)
  })

  it('без DATABASE_URL или токена — код 1; токена в выводе нет', async () => {
    const { DATABASE_URL: _, ...noDb } = env
    const noDbRun = await run(['load', '--project', `alpi=${ID}`], noDb)
    expect(noDbRun.exit).toBe(1)
    expect(noDbRun.output).toContain('DATABASE_URL')
    const { PIPEDRIVE_API_TOKEN: __, ...noToken } = env
    const noTokenRun = await run(['load', '--project', `alpi=${ID}`], noToken)
    expect(noTokenRun.exit).toBe(1)
    expect(noTokenRun.output).toContain('PIPEDRIVE_API_TOKEN')
    const routeRun = await run(['route', 'list'], {})
    expect(routeRun.exit).toBe(1)
    expect(routeRun.output).toContain('DATABASE_URL')
  })

  it('неверные аргументы load — код 2 до обращения к базе и Pipedrive', async () => {
    for (const args of [
      ['load'],
      ['load', '--project', 'alpi'],
      ['load', '--project', 'alpi=не-uuid'],
      ['load', '--project', `alpi=${ID}`, '--entities', 'deal,nope'],
      ['load', '--project', `alpi=${ID}`, '--from-archive', '../../etc'],
      ['load', '--project', `alpi=${ID}`, '--from-archive', '/tmp/2026-12-14'],
      ['load', '--project', `alpi=${ID}`, `--token=${FAKE_TOKEN}`],
      ['load', '--project', `alpi=${ID}`, '--project', `alpi=${ID}`],
      ['load', '--project', `alpi=${ID}`, '--project', `franch=${ID.toUpperCase()}`],
    ]) {
      const { exit, output, fake } = await run(args, env)
      expect(exit, args.join(' ')).toBe(2)
      expect(output).not.toContain(FAKE_TOKEN)
      expect(fake.requests).toHaveLength(0)
    }
  })
})

// `view-settings` (тикет 26): запись и --dry-run на базе — pipedrive-sync/view-settings.test.ts.
describe('pipedrive-sync view-settings без базы', () => {
  const env = { PIPEDRIVE_API_TOKEN: FAKE_TOKEN, DATABASE_URL: 'postgres://app@127.0.0.1:1/none' }

  it('команда есть в списке команд', async () => {
    const { exit, errors } = await run([], env)
    expect(exit).toBe(2)
    expect(errors.join('\n')).toContain('view-settings')
  })

  it('неверные аргументы — код 2, аргумент не повторяется, ни одного запроса', async () => {
    for (const args of [
      ['view-settings', '--project', 'alpi'],
      ['view-settings', 'extra'],
      ['view-settings', `--token=${FAKE_TOKEN}`],
    ]) {
      const { exit, output, fake } = await run(args, env)
      expect(exit, args.join(' ')).toBe(2)
      expect(output).not.toContain(FAKE_TOKEN)
      expect(fake.requests).toHaveLength(0)
    }
  })

  it('без токена или DATABASE_URL — код 1 и понятное сообщение; база недоступна — код 1 до Pipedrive', async () => {
    const { PIPEDRIVE_API_TOKEN: _, ...noToken } = env
    const noTokenRun = await run(['view-settings'], noToken)
    expect(noTokenRun.exit).toBe(1)
    expect(noTokenRun.output).toContain('PIPEDRIVE_API_TOKEN')
    const { DATABASE_URL: __, ...noDb } = env
    const noDbRun = await run(['view-settings', '--dry-run'], noDb)
    expect(noDbRun.exit).toBe(1)
    expect(noDbRun.output).toContain('DATABASE_URL')
    const downRun = await run(['view-settings'], env)
    expect(downRun.exit).toBe(1)
    expect(downRun.errors.join('\n')).toContain('Настройки не перенесены')
    expect(downRun.output).not.toContain(FAKE_TOKEN)
    for (const r of [noTokenRun, noDbRun, downRun]) expect(r.fake.requests).toHaveLength(0)
  })
})

// Сама сверка — pipedrive-sync/reconcile.test.ts, массовое удаление — record-home.test.ts.
describe('pipedrive-sync reconcile', () => {
  loadBench()

  const reconcile = async (base: Base, ...args: string[]) => {
    const lines: string[] = []
    const errors: string[] = []
    const exit = await runPipedriveSyncCli(['reconcile', ...args], {
      env: { PIPEDRIVE_API_TOKEN: LOAD_TOKEN, DATABASE_URL: base.appUrl },
      cwd: base.archive,
      out: { log: (m) => lines.push(m), error: (m) => errors.push(m) },
      fetch: base.fake.fetch,
      now: () => LOADED_AT,
      sleep: async () => {},
    })
    return { exit, lines, errors, output: [...lines, ...errors].join('\n') }
  }

  it('без флага массовое удаление пропущено и названа команда; команда с флагом его проводит', async () => {
    const count = SUSPICIOUS_GONE + 1
    const base = await openBase('cli_reconcile', ({ deals }) => {
      for (let id = 2000; id < 2000 + count; id++) {
        deals.set(id, { ...deals.get(1003), id, products_count: 0 })
      }
    })
    expect(await load(base)).not.toBeNull()
    for (let id = 2000; id < 2000 + count; id++) base.fake.remove('deals', id)

    const skipped = await reconcile(base)
    expect(skipped.exit, skipped.output).toBe(0)
    expect(skipped.output).toMatch(/^deal: в Pipedrive 50, .* в корзину 0$/m)
    expect(skipped.output).toContain(CONFIRM_DELETIONS)

    const flag = CONFIRM_DELETIONS.split(' ').at(-1) ?? ''
    const confirmed = await reconcile(base, flag)
    expect(confirmed.exit, confirmed.output).toBe(0)
    expect(confirmed.output).toMatch(new RegExp(`^deal: .* в корзину ${count}$`, 'm'))
    expect(confirmed.output).not.toContain(LOAD_TOKEN)
  }, 240_000)

  it('ни один проект не в зеркале — код 1 и причина, ни одного запроса', async () => {
    const base = await openBase('cli_reconcile_off', () => {})
    const { exit, errors } = await reconcile(base)
    expect(exit).toBe(1)
    expect(errors).toEqual(['Сверка не прошла: ни один проект не в зеркале Pipedrive'])
    expect(base.fake.paths()).toEqual([])
  })

  it('неверные аргументы — код 2; без токена или DATABASE_URL — код 1; ни одного запроса', async () => {
    const env = { PIPEDRIVE_API_TOKEN: FAKE_TOKEN, DATABASE_URL: 'postgres://app@127.0.0.1:1/none' }
    const { PIPEDRIVE_API_TOKEN: _, ...noToken } = env
    const { DATABASE_URL: __, ...noDb } = env
    const cases = [
      { args: ['--confirm'], env, exit: 2, text: 'Неизвестный или неполный аргумент' },
      { args: ['extra'], env, exit: 2, text: 'Неизвестный или неполный аргумент' },
      { args: [`--token=${FAKE_TOKEN}`], env, exit: 2, text: 'Неизвестный или неполный аргумент' },
      { args: [], env: noToken, exit: 1, text: 'PIPEDRIVE_API_TOKEN' },
      { args: [], env: noDb, exit: 1, text: 'DATABASE_URL' },
    ]
    for (const { args, env: own, exit, text } of cases) {
      const result = await run(['reconcile', ...args], own)
      expect(result.exit, args.join(' ')).toBe(exit)
      expect(result.output).toContain(text)
      expect(result.output).not.toContain(FAKE_TOKEN)
      expect(result.fake.requests).toHaveLength(0)
    }
  })
})

describe('папка архива', () => {
  it('по умолчанию — .pipedrive-sync/ в корне репозитория', () => {
    expect(archiveDir({}, '/anywhere')).toBe(DEFAULT_ARCHIVE_DIR)
    expect(basename(DEFAULT_ARCHIVE_DIR)).toBe('.pipedrive-sync')
    expect(existsSync(join(dirname(DEFAULT_ARCHIVE_DIR), 'pnpm-workspace.yaml'))).toBe(true)
    const gitignore = readFileSync(join(dirname(DEFAULT_ARCHIVE_DIR), '.gitignore'), 'utf8')
    expect(gitignore.split('\n')).toContain('.pipedrive-sync/')
  })

  it('PIPEDRIVE_SYNC_ARCHIVE_DIR — относительный путь считается от папки запуска', () => {
    expect(archiveDir({ PIPEDRIVE_SYNC_ARCHIVE_DIR: 'arch' }, '/home/u')).toBe(
      resolve('/home/u', 'arch'),
    )
    expect(archiveDir({ PIPEDRIVE_SYNC_ARCHIVE_DIR: '/abs/a' }, '/home/u')).toBe(resolve('/abs/a'))
  })
})
