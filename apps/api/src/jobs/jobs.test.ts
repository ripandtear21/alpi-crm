import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Generated, type Kysely, sql } from 'kysely'
import { getConstructionPlans } from 'pg-boss'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { NO_BULK_ACTIONS } from '../bulk/registry.ts'
import { PIPEDRIVE_MAX_ATTEMPTS, PipedriveBlocked } from '../pipedrive-filters/client.ts'
import { FILES_STATE_ENTITY } from '../pipedrive-sync/files.ts'
import { HISTORY_CRON } from '../pipedrive-sync/history.ts'
import { LOAD_TOKEN } from '../pipedrive-sync/load-fake.ts'
import { PIPEDRIVE_QUEUES } from '../pipedrive-sync/poll.ts'
import { runReconcile } from '../pipedrive-sync/reconcile.ts'
import { fakeSyncPipedrive } from '../pipedrive-sync/sync-fake.ts'
import { addDays, todayIn } from '../rates/dates.ts'
import { localDiskStorage } from '../storage/storage.ts'
import { type ApiHarness, startApiHarness } from '../testing/api-harness.ts'
import { purgeProjectTrash, TRASH_RETENTION_DAYS, type TrashRegistry } from '../trash/purge.ts'
import { type Jobs, pipedriveClients, QUEUES, startJobs } from './jobs.ts'

// Сверка настоящая, запоминаются только её параметры.
vi.mock('../pipedrive-sync/reconcile.ts', async (original) => {
  const actual = await original<typeof import('../pipedrive-sync/reconcile.ts')>()
  return { ...actual, runReconcile: vi.fn(actual.runReconcile) }
})

// Фоновые задачи по расписанию (тикет crm-deals/04) на настоящем PostgreSQL: pg-boss ходит
// ролью приложения в схему pgboss из миграции 0007. Корзина — на тестовой таблице trash_probe.

interface ProbeDb {
  trash_probe: { id: Generated<string>; project_id: string; deleted_at: Date | null; label: string }
}
const probe = (db: unknown) => db as Kysely<ProbeDb>

/**
 * Подставной НБУ задачи rates-nbu: сеть в тестах не ходит. `answer` меняет тест; по умолчанию —
 * сбой, чтобы случайный запуск по расписанию ничего не записал.
 */
let nbuAnswer: (valcode: string, raw: string) => Response = () => new Response('', { status: 503 })
const nbuFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input))
  return nbuAnswer(url.searchParams.get('valcode') ?? '', url.searchParams.get('date') ?? '')
}) as typeof fetch

/** Тестовая запись корзины: окончательно удаляет пролежавшее дольше срока, без фильтра проекта. */
const TRASH: TrashRegistry = new Map([
  [
    'probe',
    {
      async purgeExpired(trx, cutoff) {
        const result = await probe(trx)
          .deleteFrom('trash_probe')
          .where('deleted_at', '<', cutoff)
          .executeTakeFirst()
        return Number(result.numDeletedRows)
      },
    },
  ],
])

describe('фоновые задачи по расписанию', () => {
  let h: ApiHarness
  let jobs: Jobs
  let projectA: string
  let projectB: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_jobs')
    await sql`
      create table trash_probe (
        id uuid primary key default gen_random_uuid(),
        project_id uuid not null references project (id) on delete cascade,
        label text not null,
        deleted_at timestamptz
      )
    `.execute(h.owner)
    await sql`alter table trash_probe enable row level security`.execute(h.owner)
    await sql`
      create policy project_isolation on trash_probe
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(h.owner)
    await sql`grant select, insert, update, delete on trash_probe to alpi_app`.execute(h.owner)

    jobs = await startJobs({
      connectionString: h.appUrl,
      db: h.appDb,
      bulkActions: NO_BULK_ACTIONS,
      trashPurgers: TRASH,
      pollingIntervalSeconds: 0.5,
      ratesFetch: nbuFetch,
    })
    const owner = await h.signIn('owner')
    projectA = (await h.createProject(owner, 'Кошик А')).id
    projectB = (await h.createProject(owner, 'Кошик Б')).id
  })

  afterAll(async () => {
    await jobs?.stop()
    await h?.stop()
  })

  const daysAgo = (days: number) => sql<Date>`now() - make_interval(days => ${days})`

  async function labels(projectId: string) {
    const rows = await probe(h.owner)
      .selectFrom('trash_probe')
      .select('label')
      .where('project_id', '=', projectId)
      .orderBy('label')
      .execute()
    return rows.map((r) => r.label)
  }

  it('установленный pg-boss ждёт ту же версию схемы, что заморожена в миграции 0007', async () => {
    const version = (plan: string) =>
      /pgboss\.version\(version\) VALUES \('(\d+)'\)/.exec(plan)?.[1]
    const frozen = readFileSync(
      new URL('../../../../packages/db/migrations/0007_jobs_bulk.pgboss-v46.sql', import.meta.url),
      'utf8',
    )
    // Упал — pg-boss обновили со сменой схемы: нужна новая миграция с getMigrationPlans.
    expect(version(getConstructionPlans('pgboss'))).toBe(version(frozen))
    expect(String(await jobs.boss.schemaVersion())).toBe(version(frozen))
  })

  it('pg-boss стартует ролью приложения на схеме из миграции; расписание — ежедневно', async () => {
    expect(await jobs.boss.schemaVersion()).toBeGreaterThan(0)
    const schedules = await jobs.boss.getSchedules()
    expect(
      schedules
        .map((s) => ({ name: s.name, cron: s.cron, tz: s.options?.tz }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.cron.localeCompare(b.cron)),
    ).toEqual([
      // Пары дублей заново, все проекты (тикет crm-intake/05).
      { name: QUEUES.duplicateNightly, cron: '30 4 * * *', tz: 'Europe/Kyiv' },
      { name: QUEUES.signInPurge, cron: '30 3 * * *', tz: 'Europe/Kyiv' },
      { name: QUEUES.idempotencyPurge, cron: '45 3 * * *', tz: 'Europe/Kyiv' },
      // Журнал входящих старше 30 дней (тикет crm-intake/06).
      { name: QUEUES.inboundPurge, cron: '15 4 * * *', tz: 'Europe/Kyiv' },
      // Колокольчик (тикет crm-tasks/11): уведомления старше 30 дней.
      { name: QUEUES.notificationPurge, cron: '50 4 * * *', tz: 'Europe/Kyiv' },
      // Курсы НБУ (тикет crm-rates/01): после установки курса на завтра и повтор утром.
      { name: QUEUES.ratesNbu, cron: '0 9 * * *', tz: 'Europe/Kyiv' },
      { name: QUEUES.ratesNbu, cron: '30 16 * * *', tz: 'Europe/Kyiv' },
      // Напоминания о задачах (тикет crm-tasks/11): каждую минуту.
      { name: QUEUES.taskReminders, cron: '* * * * *', tz: 'Europe/Kyiv' },
      { name: QUEUES.trashPurge, cron: '0 3 * * *', tz: 'Europe/Kyiv' },
      // Журнал доставки событий старше 30 дней (тикет crm-api/06).
      { name: QUEUES.webhookPurge, cron: '0 4 * * *', tz: 'Europe/Kyiv' },
    ])
  })

  describe('очистка ответов Idempotency-Key (тикет crm-api/02)', () => {
    it('запись старше 24 часов удаляется задачей в каждом проекте, младше — остаётся', async () => {
      const hoursAgo = (hours: number) => sql<Date>`now() - make_interval(hours => ${hours})`
      const record = (projectId: string, key: string, hours: number) => ({
        project_id: projectId,
        author_type: 'user' as const,
        author_id: 'author-probe',
        key,
        fingerprint: '0'.repeat(64),
        response_status: 201,
        response_body: '{}',
        created_at: hoursAgo(hours),
      })
      await h.owner
        .insertInto('idempotency_record')
        .values([
          record(projectA, 'a-25h', 25),
          record(projectA, 'a-23h', 23),
          record(projectB, 'b-25h', 25),
        ])
        .execute()
      const keys = async () =>
        (
          await h.owner
            .selectFrom('idempotency_record')
            .select('key')
            .where('author_id', '=', 'author-probe')
            .orderBy('key')
            .execute()
        ).map((r) => r.key)

      await jobs.boss.send(QUEUES.idempotencyPurge)
      await vi.waitFor(async () => expect(await keys()).toEqual(['a-23h']), {
        timeout: 20_000,
        interval: 200,
      })
    })
  })

  describe('очистка колокольчика (тикет crm-tasks/11)', () => {
    it('уведомление старше 30 дней удаляется задачей в каждом проекте, младше — остаётся', async () => {
      const owner = await h.signIn()
      await h.addMember(projectA, owner.id)
      await h.addMember(projectB, owner.id)
      const task = async (projectId: string) => {
        const type = await h.owner
          .insertInto('task_type')
          .values({ project_id: projectId, name: 'Очистка', icon: 'bell', sort: 100 })
          .returning('id')
          .executeTakeFirstOrThrow()
        const { id } = await h.owner
          .insertInto('task')
          .values({
            project_id: projectId,
            type_id: type.id,
            subject: 'Стара задача',
            start_date: '2026-10-01',
            start_time: '10:00',
            end_date: '2026-10-01',
            owner_id: owner.id,
            created_by: owner.id,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        return id
      }
      const notification = (projectId: string, taskId: string, days: number, n: number) => ({
        project_id: projectId,
        user_id: owner.id,
        kind: 'task_reminder',
        task_id: taskId,
        task_start_at: new Date(Date.UTC(2026, 9, n)),
        created_at: daysAgo(days),
      })
      const taskA = await task(projectA)
      const taskB = await task(projectB)
      await h.owner
        .insertInto('notification')
        .values([
          notification(projectA, taskA, 31, 1),
          notification(projectA, taskA, 29, 2),
          notification(projectB, taskB, 31, 3),
        ])
        .execute()
      const left = async () =>
        (
          await h.owner
            .selectFrom('notification')
            .select([
              'project_id',
              sql<number>`extract(day from now() - created_at)::int`.as('age'),
            ])
            .where('user_id', '=', owner.id)
            .execute()
        ).map((r) => [r.project_id === projectA ? 'A' : 'B', r.age])

      await jobs.boss.send(QUEUES.notificationPurge)
      await vi.waitFor(async () => expect(await left()).toEqual([['A', 29]]), {
        timeout: 20_000,
        interval: 200,
      })
    })
  })

  describe('напоминания о задачах (тикет crm-tasks/11)', () => {
    it('задача task-reminders пишет напоминание ответственному о задаче, которая начнётся через 10 минут', async () => {
      const owner = await h.signIn()
      await h.addMember(projectB, owner.id)
      const type = await h.owner
        .insertInto('task_type')
        .values({ project_id: projectB, name: 'Нагадування', icon: 'bell', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
      // Начало — через 10 минут по времени проекта (Europe/Kyiv), с точностью до минуты.
      const { rows } = await sql<{ id: string }>`
        insert into task (project_id, type_id, subject, start_date, start_time, end_date, owner_id, created_by)
        select ${projectB}, ${type.id}, 'Скоро', s.at::date, date_trunc('minute', s.at)::time,
          s.at::date, ${owner.id}, ${owner.id}
        from (select (now() + interval '10 minutes') at time zone 'Europe/Kyiv' as at) s
        returning id
      `.execute(h.owner)
      const taskId = rows[0]?.id ?? ''
      // Та же фоновая задача разбирает утро (тикет crm-tasks/18): час 0 уже наступил в любое время суток.
      await h.owner
        .insertInto('notification_setting')
        .values({ project_id: projectB, user_id: owner.id, morning_hour: 0 })
        .execute()
      await sql`
        insert into task (project_id, type_id, subject, start_date, end_date, owner_id, created_by)
        select ${projectB}, ${type.id}, 'Сьогодні', d.day, d.day, ${owner.id}, ${owner.id}
        from (select (now() at time zone 'Europe/Kyiv')::date as day) d
      `.execute(h.owner)
      const mornings = () =>
        h.owner
          .selectFrom('notification')
          .select(['project_id', 'count'])
          .where('user_id', '=', owner.id)
          .where('kind', '=', 'task_morning')
          .execute()
      const reminders = async () =>
        (
          await h.owner
            .selectFrom('notification')
            .select(['project_id', 'user_id', 'kind'])
            .where('task_id', '=', taskId)
            .execute()
        ).map((r) => [r.project_id === projectB, r.user_id === owner.id, r.kind])

      await jobs.boss.send(QUEUES.taskReminders)
      await vi.waitFor(
        async () => {
          expect(await reminders()).toEqual([[true, true, 'task_reminder']])
          expect(await mornings()).toEqual([{ project_id: projectB, count: 1 }])
        },
        {
          timeout: 20_000,
          interval: 200,
        },
      )
    })
  })

  describe('курсы НБУ (тикет crm-rates/01)', () => {
    const rateRows = () =>
      h.owner
        .selectFrom('exchange_rate')
        .select([sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('date'), 'currency', 'source'])
        .orderBy('rate_date')
        .orderBy('currency')
        .execute()

    it('сбой НБУ — ошибка задачи: pg-boss её повторит, курсов нет', async () => {
      nbuAnswer = () => new Response('', { status: 503 })
      const id = await jobs.boss.send(QUEUES.ratesNbu)
      if (id === null) throw new Error('задача rates-nbu не поставлена')
      await vi.waitFor(
        async () => expect((await jobs.boss.getJobById(QUEUES.ratesNbu, id))?.state).toBe('retry'),
        { timeout: 20_000, interval: 200 },
      )
      const job = await jobs.boss.getJobById(QUEUES.ratesNbu, id)
      expect(JSON.stringify(job?.output)).toMatch(/503/)
      expect(await rateRows()).toEqual([])
    })

    it('задача догружает курсы EUR и USD от 30 дней назад до завтра по Киеву', async () => {
      nbuAnswer = (valcode, raw) =>
        new Response(
          JSON.stringify([
            {
              r030: valcode === 'EUR' ? 978 : 840,
              txt: valcode,
              rate: valcode === 'EUR' ? 47.5 : 41.5,
              cc: valcode,
              exchangedate: `${raw.slice(6, 8)}.${raw.slice(4, 6)}.${raw.slice(0, 4)}`,
            },
          ]),
        )
      await jobs.boss.send(QUEUES.ratesNbu)
      const today = todayIn('Europe/Kyiv')
      await vi.waitFor(async () => expect(await rateRows()).toHaveLength(32 * 2), {
        timeout: 20_000,
        interval: 200,
      })
      const saved = await rateRows()
      expect(saved[0]).toEqual({ date: addDays(today, -30), currency: 'EUR', source: 'nbu' })
      expect(saved.at(-1)).toEqual({ date: addDays(today, 1), currency: 'USD', source: 'nbu' })
    })
  })

  describe('корзина', () => {
    it(`удалённое ${TRASH_RETENTION_DAYS + 1} дней назад удаляется, 29 дней назад — остаётся, другой проект не тронут`, async () => {
      await probe(h.owner)
        .insertInto('trash_probe')
        .values([
          { project_id: projectA, label: 'a-31', deleted_at: daysAgo(31) as never },
          { project_id: projectA, label: 'a-29', deleted_at: daysAgo(29) as never },
          { project_id: projectA, label: 'a-live', deleted_at: null },
          { project_id: projectB, label: 'b-31', deleted_at: daysAgo(31) as never },
        ])
        .execute()

      // Запись реестра удаляет без фильтра по проекту: границу держит withProject и RLS.
      expect(await purgeProjectTrash(h.appDb, projectA, TRASH)).toEqual({ probe: 1 })
      expect(await labels(projectA)).toEqual(['a-29', 'a-live'])
      expect(await labels(projectB)).toEqual(['b-31'])

      // Задача по расписанию обходит все проекты, каждый — в своём withProject.
      await jobs.boss.send(QUEUES.trashPurge)
      await vi.waitFor(async () => expect(await labels(projectB)).toEqual([]), {
        timeout: 20_000,
        interval: 200,
      })
      expect(await labels(projectA)).toEqual(['a-29', 'a-live'])
    })
  })

  describe('очистка журнала входов', () => {
    it('неудачный вход старше 90 дней удалён, младше — на месте, другие записи не тронуты', async () => {
      const [a = 0, b = 0, c = 0] = randomBytes(3)
      const marker = `10.${a}.${b}.${c}`
      await h.owner
        .insertInto('system_audit_log')
        .values([
          { action: 'auth.sign_in_failed', ip: marker, occurred_at: daysAgo(91) },
          { action: 'auth.sign_in_failed', ip: marker, occurred_at: daysAgo(89) },
          { action: 'auth.sign_in', ip: marker, occurred_at: daysAgo(400) },
        ])
        .execute()
      const left = () =>
        h.owner
          .selectFrom('system_audit_log')
          .select(['action', sql<number>`extract(day from now() - occurred_at)::int`.as('age')])
          .where(sql`host(ip)`, '=', marker)
          .orderBy('occurred_at')
          .execute()

      await jobs.boss.send(QUEUES.signInPurge)
      await vi.waitFor(async () => expect(await left()).toHaveLength(2), {
        timeout: 20_000,
        interval: 200,
      })
      expect(await left()).toEqual([
        { action: 'auth.sign_in', age: 400 },
        { action: 'auth.sign_in_failed', age: 89 },
      ])
    })

    it('роль приложения сама удалить запись журнала не может', async () => {
      await expect(
        sql`delete from system_audit_log where action = 'auth.sign_in_failed'`.execute(h.appDb),
      ).rejects.toThrow(/permission denied/)
      await expect(sql`delete from audit_log`.execute(h.appDb)).rejects.toThrow(/permission denied/)
    })
  })

  it('без токена Pipedrive очередей и расписания синхронизации нет (тикет crm-pipedrive-sync/16)', async () => {
    for (const name of Object.values(PIPEDRIVE_QUEUES)) {
      expect(await jobs.boss.getQueue(name)).toBeNull()
    }
  })
})

describe('задачи синхронизации Pipedrive (тикет crm-pipedrive-sync/16)', () => {
  let h: ApiHarness
  let jobs: Jobs
  let project: string
  const fake = fakeSyncPipedrive()
  const logs: string[] = []
  /** Pipedrive, у которого первый же запрос падает с ошибкой, несущей токен. */
  let failing = false
  /** Поля сделок отвечают 500 — история падает в самом начале. */
  let historyFails = false
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (failing) throw new Error(`мережа впала: ${LOAD_TOKEN}`)
    if (historyFails && new URL(String(input)).pathname === '/api/v2/dealFields') {
      fake.requests.push({ path: '/api/v2/dealFields', query: new URL(String(input)).searchParams })
      return new Response('{}', { status: 500 })
    }
    // Список файлов Pipedrive (тикет crm-pipedrive-sync/20) — пустой.
    if (new URL(String(input)).pathname === '/v1/files') {
      fake.requests.push({ path: '/v1/files', query: new URL(String(input)).searchParams })
      return new Response(
        JSON.stringify({
          success: true,
          data: [],
          additional_data: { pagination: { more_items_in_collection: false } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return fake.fetch(input, init)
  }) as typeof globalThis.fetch

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_jobs_pipedrive')
    jobs = await startJobs({
      connectionString: h.appUrl,
      db: h.appDb,
      bulkActions: NO_BULK_ACTIONS,
      trashPurgers: new Map(),
      pollingIntervalSeconds: 0.5,
      ratesFetch: nbuFetch,
      pipedrive: {
        token: LOAD_TOKEN,
        pollMinutes: 5,
        reconcileCron: '0 2 * * *',
        storage: localDiskStorage(mkdtempSync(join(tmpdir(), 'jobs-pipedrive-files-'))),
        fetch,
        sleep: async () => {},
        log: (m) => logs.push(m),
      },
    })
    const owner = await h.signIn('owner')
    project = (await h.createProject(owner, 'Дзеркало')).id
  })

  afterAll(async () => {
    await jobs?.stop()
    await h?.stop()
  })

  /** Ждёт, пока задача pg-boss выйдет из created/active; её состояние и output. */
  async function settled(id: string | null) {
    for (let i = 0; i < 100; i += 1) {
      const { rows } = await sql<{ state: string; output: unknown; data: unknown }>`
        select state, output, data from pgboss.job where id = ${id}
      `.execute(h.owner)
      const job = rows[0]
      if (job && !['created', 'active'].includes(job.state)) return job
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('задача pg-boss не завершилась')
  }

  it('с токеном — опрос каждые N минут и ночная сверка по Киеву', async () => {
    const schedules = await jobs.boss.getSchedules()
    expect(
      schedules
        .filter((s) => s.name.startsWith('pipedrive-'))
        .map((s) => ({ name: s.name, cron: s.cron, tz: s.options?.tz }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      // История сделок из changelog (тикет crm-pipedrive-sync/19) — после ночной сверки.
      { name: PIPEDRIVE_QUEUES.history, cron: HISTORY_CRON, tz: 'Europe/Kyiv' },
      { name: PIPEDRIVE_QUEUES.poll, cron: '*/5 * * * *', tz: 'Europe/Kyiv' },
      { name: PIPEDRIVE_QUEUES.reconcile, cron: '0 2 * * *', tz: 'Europe/Kyiv' },
    ])
    // Один запуск за раз: повтор, пока ждёт прошлый, не ставится.
    expect((await jobs.boss.getQueue(PIPEDRIVE_QUEUES.poll))?.policy).toBe('exclusive')
    expect((await jobs.boss.getQueue(PIPEDRIVE_QUEUES.reconcile))?.policy).toBe('exclusive')
    expect((await jobs.boss.getQueue(PIPEDRIVE_QUEUES.history))?.policy).toBe('exclusive')
  })

  it('без проекта в зеркале опрос, сверка и история завершаются, ничего не прочитав', async () => {
    for (const queue of [
      PIPEDRIVE_QUEUES.poll,
      PIPEDRIVE_QUEUES.reconcile,
      PIPEDRIVE_QUEUES.history,
    ]) {
      const job = await settled(await jobs.boss.send(queue, null))
      expect(job.state).toBe('completed')
    }
    expect(fake.requests).toEqual([])
  })

  it('сверка по расписанию идёт без --confirm-deletions: массовое удаление подтверждает только человек', async () => {
    vi.mocked(runReconcile).mockClear()
    const job = await settled(await jobs.boss.send(PIPEDRIVE_QUEUES.reconcile, null))
    expect(job.state).toBe('completed')
    expect(runReconcile).toHaveBeenCalledOnce()
    expect(vi.mocked(runReconcile).mock.calls[0]?.[0]).not.toHaveProperty('confirmDeletions')
  })

  it('задача, которая меняет данные проекта, в проекте зеркала не выполняется (долг 10)', async () => {
    await h.owner
      .updateTable('project')
      .set({ pipedrive_mirror: true })
      .where('id', '=', project)
      .execute()
    // Каждая такая задача (тикет 16, ревью круга 1: проверка была только у field-purge): данные
    // задачи выдуманные — отказ раньше, чем задача их читает.
    const none = '00000000-0000-0000-0000-000000000000'
    for (const queue of [
      QUEUES.bulk,
      QUEUES.fieldPurge,
      QUEUES.fieldRetype,
      QUEUES.inboundReplay,
    ]) {
      const id = await jobs.boss.send(queue, {
        projectId: project,
        operationId: none,
        fieldId: none,
        runId: none,
      })
      const job = await settled(id)
      expect(['retry', 'failed'], queue).toContain(job.state)
      expect(JSON.stringify(job.output), queue).toContain('PROJECT_MIRROR_READ_ONLY')
    }
  })

  it('сбой опроса: ошибка задачи и журнал — без токена', async () => {
    // Проект в зеркале и курсор загрузки есть: опрос идёт в Pipedrive и падает.
    await h.owner.insertInto('pipedrive_cursor').values({ entity: 'deal' }).execute()
    failing = true
    const job = await settled(await jobs.boss.send(PIPEDRIVE_QUEUES.poll, null))
    failing = false
    expect(job.state).toBe('failed')
    const stored = JSON.stringify(job)
    expect(stored).toContain('pipedrive-poll')
    expect(stored).not.toContain(LOAD_TOKEN)
    const { rows } = await sql<{ text: string }>`
      select coalesce(data::text, '') || coalesce(output::text, '') as text
      from pgboss.job where name like 'pipedrive-%'
    `.execute(h.owner)
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row.text).not.toContain(LOAD_TOKEN)
    expect(logs.join('\n')).not.toContain(LOAD_TOKEN)
  })

  it('задача истории после истории переносит файлы (тикет crm-pipedrive-sync/20): список прочитан, ход записан', async () => {
    fake.mark()
    const job = await settled(await jobs.boss.send(PIPEDRIVE_QUEUES.history, null))
    expect(job.state).toBe('completed')
    const paths = fake.paths()
    // Сначала история (changelog сделок проекта нет — только пользователи и поля), потом файлы.
    expect(paths).toContain('/v1/files')
    expect(paths.lastIndexOf('/v1/files')).toBeGreaterThan(paths.indexOf('/api/v2/dealFields'))
    const row = await h.owner
      .selectFrom('pipedrive_cursor')
      .select('backfill_state')
      .where('entity', '=', FILES_STATE_ENTITY)
      .executeTakeFirstOrThrow()
    expect(row.backfill_state).toMatchObject({ complete: true, done: 0, total: 0 })
  })

  it('сбой истории не отменяет файлы (тикет crm-pipedrive-sync/20): файлы прочитаны, задача — с ошибкой истории', async () => {
    await h.owner
      .updateTable('pipedrive_cursor')
      .set({ backfill_state: JSON.stringify({ complete: false, start: 0 }) })
      .where('entity', '=', FILES_STATE_ENTITY)
      .execute()
    historyFails = true
    fake.mark()
    try {
      const job = await settled(await jobs.boss.send(PIPEDRIVE_QUEUES.history, null))
      expect(job.state).toBe('failed')
      expect(JSON.stringify(job.output)).toContain('500')
    } finally {
      historyFails = false
    }
    const paths = fake.paths()
    expect(paths).toContain('/api/v2/dealFields')
    expect(paths.lastIndexOf('/v1/files')).toBeGreaterThan(paths.indexOf('/api/v2/dealFields'))
  })
})

describe('клиенты Pipedrive задач синхронизации (тикет crm-pipedrive-sync/19)', () => {
  it('общий признак 429: 403 клиенту истории после 429 клиента опроса — блокировка Cloudflare', async () => {
    let n = 0
    const fetch = (async () => {
      n += 1
      return n <= PIPEDRIVE_MAX_ATTEMPTS
        ? new Response('{}', { status: 429, headers: { 'x-ratelimit-reset': '1' } })
        : new Response('{}', { status: 403 })
    }) as typeof globalThis.fetch
    const client = pipedriveClients({ token: LOAD_TOKEN, fetch, sleep: async () => {} })
    await expect(client().get('/users')).rejects.toThrow(/429/)
    await expect(
      client({ requestsPerSecond: 5, maxTokens: 100 }).get('/users'),
    ).rejects.toBeInstanceOf(PipedriveBlocked)
  })
})
