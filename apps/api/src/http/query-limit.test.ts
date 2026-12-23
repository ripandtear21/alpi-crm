import { withProject } from '@alpi/db'
import { EXACT_COUNT_LIMIT, fullPermissions, type ListCount } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { countRows } from '../filters/page.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { isQueryTimeout } from './query-limit.ts'

// Предел времени чтения (тикет crm-build/24) на настоящем PostgreSQL. «Медленный запрос» — чтение
// сделок, пока другая транзакция держит таблицу: оно ждёт дольше предела, как ждало бы долгого
// перебора строк. Предел в тесте — 300 мс, таблицу держат дольше.

const LIMIT_MS = 300

describe('предел времени чтения', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let key: KeyClient
  let projectId: string
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_query_limit')
    admin = await h.signIn('owner')
    projectId = (await h.createProject(admin, 'Предел')).id
    key = await createApiKey(h, admin, projectId, await createRole(h, projectId, fullPermissions()))
    app = createApp({ auth: h.auth, db: h.appDb, readTimeoutMs: LIMIT_MS })
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Выполняет `fn`, пока таблица сделок занята другой транзакцией. */
  async function whileDealsLocked<T>(fn: () => Promise<T>): Promise<T> {
    return h.owner.transaction().execute(async (trx) => {
      await sql`lock table deal in access exclusive mode`.execute(trx)
      return fn()
    })
  }

  /** Соединения роли приложения вне покоя: занятые запросом или брошенной транзакцией. */
  async function busy(): Promise<number> {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from pg_stat_activity
      where usename = 'alpi_test_query_limit' and state <> 'idle'
    `.execute(h.owner)
    return rows[0]?.n ?? -1
  }

  it('дольше предела — 503 QUERY_TIMEOUT без SQL; сессией и ключом; в журнал — без параметров', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const path = '/v1/deals?status=any'
      const answers = await whileDealsLocked(() =>
        Promise.all([
          admin.call(app, 'GET', path, { project: projectId }),
          key.call(app, 'GET', path),
        ]),
      )
      for (const res of answers) {
        expect(res.status).toBe(503)
        expect(res.headers.get('content-type')).toBe('application/problem+json')
        expect(await problemOf(res)).toEqual({
          code: 'QUERY_TIMEOUT',
          detail: 'The query took too long. Narrow the filter and try again.',
        })
      }
      expect(error).not.toHaveBeenCalled()
      expect(warn.mock.calls.flat().join('\n')).toBe(
        Array(2).fill('API: запрос дольше предела времени: GET /v1/deals').join('\n'),
      )
    } finally {
      warn.mockRestore()
      error.mockRestore()
    }
  })

  it('соединение возвращается в пул целым: медленных больше, чем соединений, потом всё работает', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Пул pg по умолчанию — 10 соединений: 25 чтений занимают его больше двух раз.
      const statuses = await whileDealsLocked(async () => {
        const slow = Array.from({ length: 25 }, () =>
          admin.call(app, 'GET', '/v1/deals?status=any', { project: projectId }),
        )
        // Человек, которому сделки не нужны, получает ответ: пул не занят навсегда.
        const other = await admin.call(app, 'GET', '/v1/contacts', { project: projectId })
        expect(other.status).toBe(200)
        return (await Promise.all(slow)).map((res) => res.status)
      })
      expect(new Set(statuses)).toEqual(new Set([503]))
    } finally {
      warn.mockRestore()
    }
    await vi.waitFor(async () => expect(await busy()).toBe(0))
    for (let i = 0; i < 12; i++) {
      const res = await admin.call(app, 'GET', '/v1/deals?status=any', { project: projectId })
      expect(res.status).toBe(200)
    }
    // Предел — только на транзакцию запроса: соединения пула его не хранят.
    const settings = await Promise.all(
      Array.from({ length: 10 }, () =>
        sql<{
          value: string
        }>`select current_setting('statement_timeout') as value, pg_sleep(0.05)`.execute(h.appDb),
      ),
    )
    expect(settings.map((r) => r.rows[0]?.value)).toEqual(Array(10).fill('0'))
  })

  it('откат изменений ключа остановлен базой — 503 про период, а не про фильтр', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const path = `/v1/api-keys/${key.id}/undo/preview`
      const body = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' }
      const res = await h.owner.transaction().execute(async (trx) => {
        await sql`lock table history_operation in access exclusive mode`.execute(trx)
        const waiting = admin.call(app, 'POST', path, { project: projectId, body })
        // Своего предела отката (30 с) не ждём: ту же ошибку даёт отмена команды.
        await vi.waitFor(async () => {
          const { rows } = await sql`
            select pg_cancel_backend(pid) from pg_stat_activity
            where usename = 'alpi_test_query_limit' and wait_event_type = 'Lock'
          `.execute(h.owner)
          expect(rows).toHaveLength(1)
        })
        return { res: await waiting }
      })
      expect(res.res.status).toBe(503)
      expect(await problemOf(res.res)).toEqual({
        code: 'QUERY_TIMEOUT',
        detail:
          'The operation took too long; nothing was changed. Choose a shorter period and try again.',
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('разбор ошибки не падает сам, что бы ни бросили', () => {
    expect([null, undefined, 'текст', {}, { code: '23505' }].map(isQueryTimeout)).toEqual(
      Array(5).fill(false),
    )
    expect(isQueryTimeout({ code: '57014' })).toBe(true)
  })

  describe('счётчик списка: точное число, а если долго — «не меньше 10 000»', () => {
    /** Счётчик `rows` строк; после первых `fast` каждая строка — ещё 20 мс. */
    const counted = (rows: number, fast: number, exactMs: number) =>
      withProject(h.appDb, projectId, async (trx) => {
        await sql`set local statement_timeout = 7000`.execute(trx)
        const numbers = trx
          .selectFrom(sql<{ n: number }>`generate_series(1, ${rows}::int)`.as<'s'>(sql`s(n)`))
          .select('s.n')
          .where(
            sql<boolean>`(case when s.n > ${fast}::int then pg_sleep(0.02) is not null else true end)`,
          )
        const count = await countRows(trx, numbers, exactMs)
        // Транзакция после остановленного подсчёта рабочая, предел запроса — прежний.
        const after = await sql<{ value: string }>`
          select current_setting('statement_timeout') as value`.execute(trx)
        return { ...count, after: after.rows[0]?.value }
      })

    it('успели — точное число и выше 10 000', async () => {
      expect(await counted(25_000, 25_000, 5_000)).toEqual({
        count: 25_000,
        approximate: false,
        after: '7s',
      })
    })

    it('не успели — нижняя граница, а не оценка планировщика', async () => {
      // Весь подсчёт — около секунды: без своего предела он успел бы и был бы точным.
      expect(await counted(EXACT_COUNT_LIMIT + 50, EXACT_COUNT_LIMIT, 200)).toEqual({
        count: EXACT_COUNT_LIMIT,
        approximate: true,
        after: '7s',
      })
    })

    it('не успели, но записей меньше 10 000 — число точное', async () => {
      expect(await counted(320, 300, 200)).toEqual({ count: 320, approximate: false, after: '7s' })
    })

    it('другая ошибка базы не превращается в «не успели»', async () => {
      // Деление на ноль — в строке 10 500: подсчёт до 10 000 её не видит и скрыл бы ошибку.
      await expect(
        withProject(h.appDb, projectId, (trx) =>
          countRows(
            trx,
            trx
              .selectFrom(sql<{ n: number }>`generate_series(1, 11000)`.as<'s'>(sql`s(n)`))
              .select('s.n')
              .where(sql<boolean>`1 / (10500 - s.n) is not null`),
          ),
        ),
      ).rejects.toMatchObject({ code: '22012' })
    })

    it('API: контактов больше 10 000 — точное число', async () => {
      const big = (await h.createProject(admin, 'Много контактов')).id
      await h.owner.transaction().execute(async (trx) => {
        await sql`set local session_replication_role = replica`.execute(trx)
        await sql`
          insert into contact (project_id, first_name)
          select ${big}, 'Клієнт ' || n from generate_series(1, 10250) n`.execute(trx)
      })
      const res = await admin.call(app, 'GET', '/v1/contacts/count', { project: big })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ count: 10_250, approximate: false } satisfies ListCount)
    })
  })

  it('запись и выгрузка CSV не обрываются: ждут дольше предела и доходят до конца', async () => {
    const contact = await admin.call(app, 'POST', '/v1/contacts', {
      project: projectId,
      body: { firstName: 'Тест' },
    })
    expect(contact.status).toBe(201)
    const { id } = (await contact.json()) as { id: string }
    // Держит контакт втрое дольше предела; удаление контакта ждёт его и проходит.
    const removed = await h.owner.transaction().execute(async (trx) => {
      await sql`select 1 from contact where id = ${id} for update`.execute(trx)
      const waiting = admin.call(app, 'DELETE', `/v1/contacts/${id}`, { project: projectId })
      await sql`select pg_sleep(${(LIMIT_MS * 3) / 1000})`.execute(trx)
      return { waiting }
    })
    expect((await removed.waiting).status).toBeLessThan(300)

    const exported = await h.owner.transaction().execute(async (trx) => {
      await sql`lock table deal in access exclusive mode`.execute(trx)
      const res = await admin.call(app, 'GET', '/v1/deals/export.csv?columns=title&lang=uk', {
        project: projectId,
      })
      const text = res.text()
      await sql`select pg_sleep(${(LIMIT_MS * 3) / 1000})`.execute(trx)
      return { status: res.status, text }
    })
    expect(exported.status).toBe(200)
    expect(await exported.text).toContain('Назва')
  })
})
