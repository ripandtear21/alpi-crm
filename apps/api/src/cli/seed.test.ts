import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createProject, type Database, PROJECT_PRESETS, withProject } from '@alpi/db'
import {
  API_KEY_SECRET_PREFIX,
  type FieldType,
  INTAKE_KEY_PREFIX,
  normalizeFieldValue,
  normalizePhone,
  REGISTRATION_MARKS,
  type UndoCounts,
} from '@alpi/shared'
import { type SqlBool, sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hashApiKeySecret } from '../api-keys/secret.ts'
import { createApp } from '../app.ts'
import type { BulkActionRegistry } from '../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { TRANSFER_DEALS_ACTION, transferDeals } from '../deals/transfer.ts'
import { DUPLICATE_REASONS } from '../duplicates/finder.ts'
import { DUPLICATE_SCAN_QUEUE } from '../duplicates/queue.ts'
import { enqueueFanouts, type FanoutMessage, WEBHOOK_FANOUT_QUEUE } from '../events/queue.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import type { HistoryOperationItem, UndoProgress } from '../history/routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import type { UndoStarted } from '../history/undo/engine.ts'
import { hashIntakeKey } from '../intake/key.ts'
import { drainSeedJobs } from '../seed/drain.ts'
import { SEED_API_KEY_NAME } from '../seed/history-plan.ts'
import { buildSeedPlan, FRANCH_PRICED_FROM_STAGE } from '../seed/plan.ts'
import { SEED_SOURCE } from '../seed/store.ts'
import { readApiKeySecrets, readCredentials, readSourceKeys } from '../seed/users.ts'
import { type ApiHarness, ORIGIN, startApiHarness } from '../testing/api-harness.ts'
import { insertProduct, storedPrices } from '../testing/products.ts'
import { totp } from '../testing/totp.ts'
import { refusal, runSeed, type SeedDeps } from './seed.ts'

// `pnpm seed` (тикет crm-deals/10): тестовые данные на уменьшенном объёме (1/10) — числа,
// правила базы, повторный запуск, --reset, отказ на проде и чтение созданного через API под
// менеджером. Данные эпика crm-intake (тикет crm-intake/10): источники, регистрации, журнал
// входящих, дубли каждого правила и слияния; экран «Дублі» и откат — через API под
// администратором seed. Данные эпика crm-history (тикет crm-history/08): массовые операции,
// выполненный откат, тестовый ключ API и серия его запросов; откат на них — через API.
//
// Тесты --reset независимы друг от друга и от тестов выше: каждый начинает с чистой базы и
// нового seed (freshSeed), записи для проверки выбирает по ключу плана (`deal-…`, `contact-…`),
// а не по случайному id: сделка приёма, слитая или удалённая в корзину туда не попадает.

const SCALE = ['--scale', '0.1']
const SLOW = 180_000

describe('pnpm seed', () => {
  let h: ApiHarness
  let deps: SeedDeps
  let credentialsFile: string
  const silent = { log: () => {}, error: () => {} }

  beforeAll(async () => {
    h = await startApiHarness('alpi_seed_test')
    credentialsFile = path.join(await mkdtemp(path.join(tmpdir(), 'alpi-seed-')), 'creds.json')
    deps = {
      serviceDb: h.owner,
      // Тот же сервер, что у служебного подключения: локальный адрес.
      databaseUrl: h.appUrl,
      appDatabaseUrl: h.appUrl,
      auth: h.auth,
      authUrl: ORIGIN,
      env: { NODE_ENV: 'test' },
      credentialsFile,
      out: silent,
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  // Тест упал или вышел по таймауту (CI-запуск 47107948521: 360 с вместо 6–10): кто кого ждёт в
  // базе — в вывод теста. Ожидание замка без lock_timeout видно здесь: blocked_by — pid
  // держателя замка, query — его запрос.
  beforeEach(({ onTestFailed }) => {
    onTestFailed(async () => {
      const activity = sql<Record<string, unknown>>`
        select pid, pg_blocking_pids(pid) as blocked_by, application_name, state,
          wait_event_type, wait_event, now() - xact_start as xact_age, left(query, 300) as query
        from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid()
        order by xact_start nulls last
      `.execute(h.owner)
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('pg_stat_activity не ответил за 10 с')), 10_000).unref(),
      )
      try {
        const { rows } = await Promise.race([activity, timeout])
        console.error(`pg_stat_activity при падении теста:\n${JSON.stringify(rows, null, 2)}`)
      } catch (error) {
        console.error(`pg_stat_activity при падении теста не прочитан: ${String(error)}`)
      }
    })
  })

  const TABLES = [
    'user',
    'project',
    'project_member',
    'team',
    'product',
    'product_price',
    'organization',
    'contact',
    'contact_phone',
    'contact_email',
    'deal',
    'deal_participant',
    'deal_product',
    'external_link',
    'field_group',
    'field_definition',
    'field_option',
    'intake_source',
    'registration',
    'intake_event',
    'inbound_request',
    'merge_record',
    'merge_moved_item',
    'duplicate_pair',
    'not_duplicate',
    'bulk_job',
    'bulk_job_error',
    'api_key',
    'note',
    'change_log',
    'history_operation',
    'history_operation_created',
    'history_operation_record',
    'history_undo_item',
    'deal_label',
    'deal_label_link',
  ] as const

  /** Вывод первого запуска seed: команды и консоли процесса (журнал сервера). */
  const firstRunOutput: string[] = []

  async function counts() {
    const result: Record<string, number> = {}
    for (const table of TABLES) {
      const { rows } = await sql<{
        n: number
      }>`select count(*)::int as n from ${sql.table(table)}`.execute(h.owner)
      result[table] = rows[0]?.n ?? -1
    }
    return result
  }

  async function projectId(code: string) {
    const row = await h.owner
      .selectFrom('project')
      .select('id')
      .where('code', '=', code)
      .executeTakeFirst()
    return row?.id
  }

  /** id записей `table` проекта, созданных по плану людей и сделок (ключи `contact-…`, `deal-…`). */
  async function plannedIds(table: 'contact' | 'deal', project: string) {
    const rows = await h.owner
      .selectFrom('external_link')
      .select('entity_id')
      .where('project_id', '=', project)
      .where('source', '=', SEED_SOURCE)
      .where('entity_type', '=', table)
      .where('external_id', 'like', `${table}-%`)
      .execute()
    return new Set(rows.map((r) => r.entity_id))
  }

  /**
   * Чистая база и новый seed: тест не зависит от того, что оставили тесты до него (ручные
   * записи, удалённые проекты, упавший на середине тест). Проекты удаляются целиком (каскадом),
   * пользователи seed остаются — их пароли в файле учётных данных.
   */
  async function freshSeed() {
    await h.owner.deleteFrom('project').execute()
    expect(await runSeed(deps, SCALE)).toBe(0)
  }

  /** Операции seed проекта: задача массовой операции и её операция истории. */
  async function seedJobs(project: string) {
    const { rows } = await sql<{
      key: string
      job_id: string
      action: string
      status: string
      initiator_id: string
      op_id: string | null
      finished_at: Date | null
      undo_until: Date | null
      undone_by: string | null
    }>`
      select l.external_id as key, j.id as job_id, j.action, j.status, j.initiator_id,
        o.id as op_id, o.finished_at, o.undo_until, o.undone_by
      from bulk_job j
      join external_link l on l.entity_id = j.id::text and l.entity_type = 'bulk_job'
        and l.source = ${SEED_SOURCE} and l.project_id = j.project_id
      left join history_operation o on o.bulk_job_id = j.id
      where j.project_id = ${project}
      order by l.external_id
    `.execute(h.owner)
    return rows
  }

  /** Приложение с массовыми действиями, как в index.ts; задачи выполняет сам тест. */
  function appWithBulk() {
    const actions: BulkActionRegistry = new Map([
      [TRANSFER_DEALS_ACTION, transferDeals],
      ...DEAL_BULK_REGISTRY,
      [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)],
    ])
    const queued: BulkJobMessage[] = []
    const app = createApp({
      auth: h.auth,
      db: h.appDb,
      bulk: {
        actions,
        enqueue: async (_trx: Transaction<Database>, message: BulkJobMessage) => {
          queued.push(message)
        },
      },
    })
    const runQueued = async () => {
      for (const message of queued.splice(0)) await runBulkJob(h.appDb, actions, message)
    }
    return { app, runQueued }
  }

  /** Вход пользователем seed роли `role` паролем и кодом 2FA из файла учётных данных. */
  async function signInSeed(role: 'admin' | 'manager') {
    const credential = (await readCredentials(credentialsFile)).find((c) => c.role === role)
    if (!credential) throw new Error(`нет пользователя ${role}`)
    const browser = h.browser()
    const signIn = await browser.api('POST', '/auth/sign-in/email', {
      body: { email: credential.email, password: credential.password },
    })
    expect(signIn.status).toBe(200)
    expect(await signIn.json()).toMatchObject({ twoFactorRedirect: true })
    const verified = await browser.api('POST', '/auth/two-factor/verify-totp', {
      body: { code: totp(credential.totpSecret) },
    })
    expect(verified.status).toBe(200)
    return { browser, email: credential.email }
  }

  it('план детерминирован: то же зерно — те же люди и сделки', () => {
    const now = new Date('2026-11-23T12:00:00Z')
    const a = buildSeedPlan({ scale: 0.05, now })
    const b = buildSeedPlan({ scale: 0.05, now })
    expect(b).toEqual(a)
    expect(buildSeedPlan({ scale: 0.05, now, seed: 1 }).projects[0]?.contacts).not.toEqual(
      a.projects[0]?.contacts,
    )
    // Данные приёма — тоже от зерна: другое зерно — другие регистрации.
    expect(a.projects[0]?.intake.registrations.length).toBeGreaterThan(0)
    expect(buildSeedPlan({ scale: 0.05, now, seed: 1 }).projects[0]?.intake).not.toEqual(
      a.projects[0]?.intake,
    )
    // Данные истории и отката (тикет crm-history/08) — тоже: операции всех действий и запросы
    // ключа в каждом проекте, другое зерно — другие сделки операций.
    for (const project of a.projects) {
      expect(project.history.operations.map((o) => o.action).sort()).toEqual([
        'deals.archive',
        'deals.assign',
        'deals.stage',
        'deals.transfer',
        'deals.trash',
      ])
      expect(project.history.apiKey.requests.length).toBeGreaterThan(0)
      // Правка и удаление заметки ключом (тикет crm-history/14) — последними в серии, у двух
      // разных заметок, которые ключ раньше в той же серии написал к первой своей сделке
      // (сделки плана для заметок в маленьком проекте может не хватить).
      const requests = project.history.apiKey.requests
      const noteChanges = requests.flatMap((r) =>
        r.kind === 'note-edit' || r.kind === 'note-delete' ? [r] : [],
      )
      expect(noteChanges.map((r) => r.kind)).toEqual(['note-edit', 'note-delete'])
      expect(requests.slice(-2)).toEqual(noteChanges)
      expect(new Set(noteChanges.map((r) => r.noteKey)).size).toBe(2)
      for (const change of noteChanges) {
        const note = requests.find((r) => r.key === change.noteKey)
        expect(note, change.key).toMatchObject({
          kind: 'note',
          deal: { requestKey: 'key-deal-1' },
        })
        expect(note?.hoursAgo ?? 0).toBeGreaterThan(change.hoursAgo)
      }
    }
    expect(buildSeedPlan({ scale: 0.05, now, seed: 1 }).projects[0]?.history).not.toEqual(
      a.projects[0]?.history,
    )
  })

  it('NODE_ENV=production или нелокальная база — отказ, ничего не записано', async () => {
    const before = await counts()
    expect(await runSeed({ ...deps, env: { NODE_ENV: 'production' } }, SCALE)).toBe(1)
    expect(
      await runSeed({ ...deps, env: { NODE_ENV: 'production' } }, [...SCALE, '--allow-remote']),
    ).toBe(1)
    expect(await runSeed({ ...deps, env: { NODE_ENV: 'production' } }, ['--reset'])).toBe(1)
    for (const NODE_ENV of ['Production', ' production ', 'PRODUCTION']) {
      expect(await runSeed({ ...deps, env: { NODE_ENV } }, SCALE)).toBe(1)
    }
    // Хост — так, как его выберет pg: `?host=` важнее адреса, без хоста — PGHOST.
    for (const [databaseUrl, env] of [
      ['postgres://alpi:x@db.internal:5432/alpi_crm', {}],
      ['postgres://u:p@localhost/db?host=prod.example.com', {}],
      ['postgres:///db', { PGHOST: 'prod.example.com' }],
      ['postgres://u:p@localhost/db', { PGHOST: 'prod.example.com' }],
      ['postgres://u:p@localhost/db?hostaddr=10.0.0.5', {}],
    ] as const) {
      expect(
        await runSeed({ ...deps, databaseUrl, env: { NODE_ENV: 'test', ...env } }, SCALE),
      ).toBe(1)
    }
    expect(refusal({}, 'postgres:///db', false)).toBeNull()
    expect(refusal({}, 'postgres://u@[::1]:5432/db', false)).toBeNull()
    expect(refusal({}, 'postgres://u@/db?host=/var/run/postgresql', false)).toBeNull()
    expect(refusal({ PGHOST: '/tmp' }, 'postgres:///db', false)).toBeNull()
    expect(refusal({}, 'postgres://u@db.internal/db', true)).toBeNull()
    expect(await runSeed(deps, ['--scale', '5'])).toBe(2)
    expect(await counts()).toEqual(before)
    expect(existsSync(credentialsFile)).toBe(false)
  })

  it(
    'ALPI: 3 воронки, 10 менеджеров в 2 командах, 400 контактов и 500 сделок; «Франч»: сделки с организациями',
    async () => {
      // Вывод команды и консоль процесса — для проверки, что ключи источников туда не попали.
      const out = {
        log: (m: string) => firstRunOutput.push(m),
        error: (m: string) => firstRunOutput.push(m),
      }
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          firstRunOutput.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' '))
        }),
      )
      try {
        expect(await runSeed({ ...deps, out }, SCALE)).toBe(0)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
      const alpi = await projectId('alpi')
      const franch = await projectId('franch')
      if (!alpi || !franch) throw new Error('проекты не созданы')
      // Люди и сделки плана; готовые дубли и журнал входящих добавляют своих — они ниже.
      const planned = new Set([
        ...(await plannedIds('deal', alpi)),
        ...(await plannedIds('deal', franch)),
      ])

      const pipelines = await h.owner
        .selectFrom('pipeline')
        .select('code')
        .where('project_id', '=', alpi)
        .orderBy('position')
        .execute()
      expect(pipelines.map((p) => p.code)).toEqual(['alpi', 'platform', 'autowebinars'])

      const members = await h.owner
        .selectFrom('project_member as m')
        .innerJoin('role as r', 'r.id', 'm.role_id')
        .innerJoin('user as u', 'u.id', 'm.user_id')
        .leftJoin('team_member as tm', (join) =>
          join.onRef('tm.project_id', '=', 'm.project_id').onRef('tm.user_id', '=', 'm.user_id'),
        )
        .leftJoin('team as t', 't.id', 'tm.team_id')
        .select(['u.id', 'u.email', 'r.template_key', 't.name as team', 't.lead_user_id'])
        .where('m.project_id', '=', alpi)
        .execute()
      expect(members).toHaveLength(11)
      expect(members.filter((m) => m.template_key === 'admin').map((m) => m.email)).toEqual([
        'seed.admin@example.com',
      ])
      const managers = members.filter((m) => m.template_key !== 'admin')
      expect(managers).toHaveLength(10)
      for (const team of ['Команда 1', 'Команда 2']) {
        const five = managers.filter((m) => m.team === team)
        expect(five).toHaveLength(5)
        const leads = five.filter((m) => m.template_key === 'teamlead')
        expect(leads).toHaveLength(1)
        expect(five.every((m) => m.lead_user_id === leads[0]?.id)).toBe(true)
        expect(five.filter((m) => m.template_key === 'manager')).toHaveLength(4)
      }

      const deals = await h.owner
        .selectFrom('deal as d')
        .innerJoin('pipeline as p', 'p.id', 'd.pipeline_id')
        .innerJoin('stage as s', 's.id', 'd.stage_id')
        .select([
          'd.id',
          'd.status',
          'd.amount',
          'd.currency',
          'd.owner_id',
          'd.archived_at',
          'd.lost_reason_id',
          'd.organization_id',
          'd.primary_contact_id',
          'p.code as pipeline',
          's.name as stage',
          's.position',
        ])
        .where('d.project_id', 'in', [alpi, franch])
        .execute()
        .then((rows) => rows.filter((d) => planned.has(d.id)))
      const alpiDeals = deals.filter((d) => d.pipeline !== 'franch')
      expect((await plannedIds('contact', alpi)).size).toBe(400)
      expect(alpiDeals).toHaveLength(500)

      // Похоже на настоящее: большинство сделок воронки ALPI — на «Новий лід» с нулевой суммой,
      // суммы — на брони и счёте; есть выигранные, проигранные с причиной, архив, общая очередь.
      const main = alpiDeals.filter((d) => d.pipeline === 'alpi')
      const newLeads = main.filter((d) => d.stage === 'Новий лід' && d.status === 'open')
      expect(newLeads.length).toBeGreaterThan(main.length / 2)
      expect(newLeads.every((d) => Number(d.amount) === 0)).toBe(true)
      const pricedOpen = main.filter((d) => d.status === 'open' && Number(d.amount) > 0)
      expect(pricedOpen.length).toBeGreaterThan(0)
      expect(
        pricedOpen.every((d) => ['Сплатив бронювання', 'Виставили рахунок'].includes(d.stage)),
      ).toBe(true)
      expect(main.some((d) => d.status === 'won')).toBe(true)
      const lost = alpiDeals.filter((d) => d.status === 'lost')
      expect(lost.length).toBeGreaterThan(0)
      // Одна — без причины (тикет crm-deals/25).
      expect(lost.filter((d) => d.lost_reason_id === null)).toHaveLength(1)
      expect(alpiDeals.some((d) => d.archived_at !== null)).toBe(true)
      expect(alpiDeals.some((d) => d.owner_id === null && d.status === 'open')).toBe(true)
      expect(new Set(alpiDeals.map((d) => d.currency))).toEqual(new Set(['EUR', 'UAH', 'USD']))

      // Допродажи — только у контактов с выигранной сделкой ALPI.
      const upsell = alpiDeals.filter((d) => d.pipeline === 'platform')
      expect(upsell.length).toBeGreaterThan(0)
      const wonContacts = new Set(
        main.filter((d) => d.status === 'won').map((d) => d.primary_contact_id),
      )
      expect(upsell.every((d) => wonContacts.has(d.primary_contact_id))).toBe(true)

      const products = await h.owner
        .selectFrom('product')
        .select('id')
        .where('project_id', '=', alpi)
        .execute()
      expect(products.length).toBeGreaterThanOrEqual(3)
      for (const { id } of products) {
        expect(Object.keys(await storedPrices(h.owner, id))).toEqual(['EUR', 'UAH', 'USD'])
      }
      const lines = await h.owner
        .selectFrom('deal_product')
        .select(['deal_id', 'quantity', 'discount_type', 'tax_method', 'comment'])
        .select(sql<number>`discount::float8`.as('discount'))
        .where('project_id', '=', alpi)
        .execute()
      // Скидка процентом, скидка суммой с налогом и дробь (тикет crm-deals/22) — по одной строке.
      expect(lines.filter((l) => l.discount > 0).map((l) => l.discount_type)).toHaveLength(2)
      expect(lines.filter((l) => l.tax_method === 'exclusive')).toEqual([
        expect.objectContaining({ discount: 49.5, discount_type: 'amount' }),
      ])
      expect(lines.filter((l) => Number(l.quantity) === 2.5)).toHaveLength(1)
      expect(lines.filter((l) => l.comment !== null)).toHaveLength(2)
      expect(lines.length).toBeGreaterThan(0)
      expect(lines.length).toBeLessThan(alpiDeals.length / 2)

      // «Франч»: 30 сделок, у всех организация; участники с ролями; суммы в EUR — с этапа
      // «Встреча проведена».
      const franchDeals = deals.filter((d) => d.pipeline === 'franch')
      expect(franchDeals).toHaveLength(30)
      expect(franchDeals.every((d) => d.organization_id !== null)).toBe(true)
      expect(franchDeals.every((d) => d.currency === 'EUR')).toBe(true)
      expect(franchDeals.some((d) => Number(d.amount) > 0)).toBe(true)
      expect(
        franchDeals
          .filter((d) => Number(d.amount) > 0)
          .every((d) => d.position >= FRANCH_PRICED_FROM_STAGE),
      ).toBe(true)
      const participants = await h.owner
        .selectFrom('deal_participant')
        .select('role')
        .where('project_id', '=', franch)
        .execute()
      expect(participants.length).toBeGreaterThan(0)
      expect(participants.every((p) => p.role !== null)).toBe(true)

      // Стартовые поля ALPI (тикет crm-fields/08) и выдуманные значения у части сделок ALPI;
      // у «Франча» полей нет.
      const fields = await h.owner
        .selectFrom('field_definition')
        .select(['id', 'project_id', 'code', 'type', 'first_value_at'])
        .where('project_id', 'in', [alpi, franch])
        .execute()
      expect(fields.filter((f) => f.project_id === franch)).toEqual([])
      const alpiFields = fields.filter((f) => f.project_id === alpi)
      expect(alpiFields.map((f) => f.code).sort()).toEqual(
        PROJECT_PRESETS.alpi.fields.map((f) => f.code).sort(),
      )
      const options = await h.owner
        .selectFrom('field_option')
        .select(['id', 'field_id'])
        .where('project_id', '=', alpi)
        .execute()
      const projectUsers = new Map(members.map((m) => [m.id, { disabled: false }]))
      const customs = await h.owner
        .selectFrom('deal')
        .select(['id', 'custom'])
        .where('project_id', '=', alpi)
        .execute()
      const filled = customs.filter((d) => Object.keys(d.custom).length > 0)
      expect(filled.length).toBeGreaterThan(customs.length / 10)
      expect(filled.length).toBeLessThan(customs.length)
      // Каждое значение проходит проверку значений тикета crm-fields/02, как при записи через API.
      const used = new Set<string>()
      for (const deal of filled) {
        for (const [code, value] of Object.entries(deal.custom)) {
          const field = alpiFields.find((f) => f.code === code)
          if (!field) throw new Error(`значение незаведённого поля ${code}`)
          used.add(code)
          const rules = {
            type: field.type as FieldType,
            options: options
              .filter((o) => o.field_id === field.id)
              .map((o) => ({ id: o.id, archivedAt: null })),
          }
          expect(normalizeFieldValue(rules, value, { users: projectUsers }), code).toEqual({
            ok: true,
            value,
          })
        }
      }
      // Значения есть у каждого поля сделки; first_value_at — ровно у полей со значениями.
      const dealCodes = PROJECT_PRESETS.alpi.fields
        .filter((f) => f.entity === 'deal')
        .map((f) => f.code)
      expect([...used].sort()).toEqual(dealCodes.sort())
      expect(
        alpiFields
          .filter((f) => f.first_value_at !== null)
          .map((f) => f.code)
          .sort(),
      ).toEqual([...used].sort())
      // Похоже на работу менеджера: у выигранных сделок ALPI заполнены поля, обязательные при
      // выигрыше в этой воронке.
      const requiredOnWin = PROJECT_PRESETS.alpi.fields
        .filter((f) => f.required?.some((r) => r.pipeline === 'alpi'))
        .map((f) => f.code)
      const wonIds = new Set(main.filter((d) => d.status === 'won').map((d) => d.id))
      const wonCustoms = customs.filter((d) => wonIds.has(d.id))
      expect(wonCustoms.length).toBeGreaterThan(0)
      for (const deal of wonCustoms) {
        expect(Object.keys(deal.custom)).toEqual(expect.arrayContaining(requiredOnWin))
      }

      const credentials = await readCredentials(credentialsFile)
      expect(credentials.map((c) => c.email).sort()).toEqual(members.map((m) => m.email).sort())
      expect(credentials.every((c) => c.password.length >= 12 && c.totpSecret.length > 0)).toBe(
        true,
      )
      const users = await h.owner
        .selectFrom('user')
        .select(['email', 'two_factor_enabled'])
        .where(
          'email',
          'in',
          credentials.map((c) => c.email),
        )
        .execute()
      expect(users.every((u) => u.two_factor_enabled)).toBe(true)
    },
    SLOW,
  )

  it('свои фоновые задачи seed выполнил сам: API стартует с пустыми очередями рассылки и поиска дублей', async () => {
    // Фоновый процесс API берёт задачу очереди раз в опрос: хвост seed задержал бы живые вебхуки
    // (красный e2e crm-api-acceptance, шаг 5–6).
    const { rows } = await sql<{ name: string; state: string; n: number }>`
      select name, state::text as state, count(*)::int as n from pgboss.job
      where name in (${WEBHOOK_FANOUT_QUEUE}, ${DUPLICATE_SCAN_QUEUE})
      group by name, state order by name, state
    `.execute(h.owner)
    expect(rows.filter((r) => r.state !== 'completed')).toEqual([])
    // Задачи были — и выполнены обработчиками, а не удалены.
    expect(rows.map((r) => r.name)).toEqual([DUPLICATE_SCAN_QUEUE, WEBHOOK_FANOUT_QUEUE])
    expect(rows.every((r) => r.n > 0)).toBe(true)
    expect(firstRunOutput.join('\n')).toMatch(
      /Фоновые задачи seed выполнены: рассылок событий [1-9]\d*, поисков дублей [1-9]\d*$/m,
    )
  })

  it('две сделки «Франча» без контакта: на компанию и только с названием (тикет crm-deals/20)', async () => {
    const rows = await h.owner
      .selectFrom('deal')
      .select(['title', 'organization_id'])
      .where('primary_contact_id', 'is', null)
      .orderBy('organization_id')
      .execute()
    expect(rows).toEqual([
      { title: expect.stringContaining('без контакту'), organization_id: expect.any(String) },
      { title: 'Заявка з виставки — без контакту', organization_id: null },
    ])
  })

  it('две открытые сделки в воронке — только у контакта, заведённого для этого (тикет crm-deals/17); email только example.com, телефоны тестовые', async () => {
    const { rows: doubles } = await sql<{ key: string; n: number }>`
      select l.external_id as key, count(*)::int as n from deal d
        left join external_link l on l.project_id = d.project_id and l.source = ${SEED_SOURCE}
          and l.entity_type = 'contact' and l.entity_id = d.primary_contact_id::text
      where d.status = 'open' and d.archived_at is null and d.deleted_at is null
        and d.merged_into_id is null and d.primary_contact_id is not null
      group by d.project_id, d.pipeline_id, d.primary_contact_id, l.external_id
      having count(*) > 1
    `.execute(h.owner)
    // По одному такому контакту в каждом из двух проектов.
    expect(doubles).toEqual([
      { key: 'dup-archived', n: 2 },
      { key: 'dup-archived', n: 2 },
    ])

    const emails = await h.owner.selectFrom('contact_email').select('email').execute()
    expect(emails.length).toBeGreaterThan(0)
    expect(emails.filter((e) => !e.email.endsWith('@example.com'))).toEqual([])
    const userEmails = await h.owner
      .selectFrom('user')
      .select('email')
      .where('email', 'like', 'seed.%')
      .execute()
    expect(userEmails).toHaveLength(11)
    expect(userEmails.every((u) => u.email.endsWith('@example.com'))).toBe(true)

    // Тестовые номера: +380 70 (код абонентам не выдан) и для правила «имя и последние 9 цифр» —
    // польский +48 70x (платные услуги, не абонентский).
    const phones = await h.owner.selectFrom('contact_phone').select('phone').execute()
    const unusual = phones
      .map((p) => p.phone)
      .filter(
        (phone) => !/^\+(38070\d{7}|4870\d{7})$/.test(phone) || normalizePhone(phone) !== phone,
      )
    // Номера непривычного вида (тикет crm-deals/18) — по одному набору в двух проектах:
    // иностранный, без кода, короткий, с добавочным, две записи общего номера и неполный из заявки
    // (тикет crm-intake/15).
    expect(unusual).toHaveLength(14)
    expect(
      new Set(unusual.filter((phone) => !phone.includes('70 ') && !phone.includes('38070'))),
    ).toEqual(new Set(['+44 7700 900123', '07700 900 456', '2-15']))
  })

  it('один номер у трёх контактов в разной записи — один ключ (тикет crm-deals/18)', async () => {
    const { rows } = await sql<{ keys: number; texts: number; n: number }>`
      select count(distinct k.phone_key)::int as keys, count(distinct k.phone)::int as texts,
        count(*)::int as n
      from external_link l join contact_phone k on k.contact_id::text = l.entity_id
      where l.source = ${SEED_SOURCE} and l.entity_type = 'contact'
        and l.external_id like 'phone-shared-%'
      group by l.project_id
    `.execute(h.owner)
    expect(rows).toEqual([
      { keys: 1, texts: 3, n: 3 },
      { keys: 1, texts: 3, n: 3 },
    ])
  })

  /** Метки проекта (справочник) с пометкой seed, в порядке справочника. */
  async function projectLabels(project: string) {
    return h.owner
      .selectFrom('deal_label as d')
      .leftJoin('external_link as l', (join) =>
        join
          .onRef('l.project_id', '=', 'd.project_id')
          .on('l.source', '=', SEED_SOURCE)
          .on('l.entity_type', '=', 'deal_label')
          .on(sql<SqlBool>`l.entity_id = d.id::text`),
      )
      .select(['d.id', 'd.name', 'd.color', 'd.position', 'd.created_by', 'l.external_id as key'])
      .where('d.project_id', '=', project)
      .orderBy('d.position')
      .execute()
  }

  /** Метки на сделках проекта: сделка, метка, автор. */
  async function projectLabelLinks(project: string) {
    return h.owner
      .selectFrom('deal_label_link')
      .select(['deal_id', 'label_id', 'created_by', 'created_by_api_key_id'])
      .where('project_id', '=', project)
      .execute()
  }

  it(
    'метки сделок (тикет crm-pipedrive-look/43): в каждом проекте 4–5 меток seed, каждая — на сделках плана своего проекта, у части сделок',
    async () => {
      const admin = await h.owner
        .selectFrom('user')
        .select('id')
        .where('email', '=', 'seed.admin@example.com')
        .executeTakeFirstOrThrow()
      for (const code of ['alpi', 'franch']) {
        const project = await projectId(code)
        if (!project) throw new Error(`нет проекта ${code}`)
        const labels = await projectLabels(project)
        expect(labels.length, code).toBeGreaterThanOrEqual(4)
        expect(labels.length, code).toBeLessThanOrEqual(5)
        // Все метки проекта — seed: помечены ключом плана, завёл администратор seed.
        expect(labels.filter((l) => l.key === null || !l.key.startsWith('label-'))).toEqual([])
        expect(labels.every((l) => l.created_by === admin.id)).toBe(true)
        expect(new Set(labels.map((l) => l.name.toLowerCase())).size).toBe(labels.length)
        expect(labels.map((l) => l.position)).toEqual(labels.map((_, n) => n + 1))

        const links = await projectLabelLinks(project)
        const planned = await plannedIds('deal', project)
        const labelled = new Set(links.map((l) => l.deal_id))
        // Метки — у части сделок плана, не у всех и не у одной; только у сделок seed (в том числе
        // готовых дублей приёма: их ключи не `deal-…`).
        expect(labelled.size, code).toBeGreaterThan(planned.size / 10)
        expect(labelled.size, code).toBeLessThan(planned.size)
        const seeded = new Set(
          (
            await h.owner
              .selectFrom('external_link')
              .select('entity_id')
              .where('project_id', '=', project)
              .where('source', '=', SEED_SOURCE)
              .where('entity_type', '=', 'deal')
              .execute()
          ).map((r) => r.entity_id),
        )
        expect([...labelled].filter((id) => !seeded.has(id))).toEqual([])
        // Каждая метка проекта стоит хотя бы на одной сделке.
        const used = new Set(links.map((l) => l.label_id))
        expect(labels.filter((l) => !used.has(l.id)).map((l) => l.name)).toEqual([])
        expect(
          links.every((l) => l.created_by === admin.id && l.created_by_api_key_id === null),
        ).toBe(true)
      }
    },
    SLOW,
  )

  it(
    'метки, удалённые руками со справочника, повторный seed создаёт заново и ставит на сделки плана; снятую руками со сделки метку не возвращает',
    async () => {
      const franch = await projectId('franch')
      const alpi = await projectId('alpi')
      if (!franch || !alpi) throw new Error('нет проекта')
      // В ALPI человек снял метку со сделки seed: сделка и метка остались, метки на ней нет.
      const [removed] = await projectLabelLinks(alpi)
      if (!removed) throw new Error('в ALPI нет меток на сделках')
      await h.owner
        .deleteFrom('deal_label_link')
        .where('deal_id', '=', removed.deal_id)
        .where('label_id', '=', removed.label_id)
        .execute()
      const alpiLinks = (await projectLabelLinks(alpi)).length

      const before = (await projectLabels(franch)).map((l) => ({ name: l.name, color: l.color }))
      const linksBefore = (await projectLabelLinks(franch)).length
      expect(before.length).toBeGreaterThan(0)
      await h.owner.deleteFrom('deal_label').where('project_id', '=', franch).execute()
      expect(await projectLabelLinks(franch)).toEqual([])

      expect(await runSeed(deps, SCALE)).toBe(0)
      expect((await projectLabels(franch)).map((l) => ({ name: l.name, color: l.color }))).toEqual(
        before,
      )
      expect(await projectLabelLinks(franch)).toHaveLength(linksBefore)
      expect(await projectLabelLinks(alpi)).toHaveLength(alpiLinks)
      expect(
        (await projectLabelLinks(alpi)).filter(
          (l) => l.deal_id === removed.deal_id && l.label_id === removed.label_id,
        ),
      ).toEqual([])
    },
    SLOW,
  )

  it(
    'источники, регистрации, журнал входящих, дубли каждого правила и слияния всех видов — в каждом проекте',
    async () => {
      const keys = await readSourceKeys(credentialsFile)
      const now = Date.now()
      for (const code of ['alpi', 'franch']) {
        const pid = await projectId(code)
        if (!pid) throw new Error('нет проекта')

        // Источники: «Вебінар», «Консультація», «Лендінг курсу» и один отключённый, у каждого —
        // воронка своего проекта; ключ — в файле учётных данных, в базе — его отпечаток.
        const { rows: sources } = await sql<{
          id: string
          name: string
          disabled_at: Date | null
          key_hash: string
          pipeline_project: string
        }>`
          select s.id, s.name, s.disabled_at, s.key_hash, p.project_id as pipeline_project
          from intake_source s join pipeline p on p.id = s.pipeline_id
          where s.project_id = ${pid}
        `.execute(h.owner)
        expect(sources).toHaveLength(4)
        expect(sources.map((s) => s.name)).toEqual(
          expect.arrayContaining(['Вебінар', 'Консультація', 'Лендінг курсу']),
        )
        expect(sources.filter((s) => s.disabled_at !== null)).toHaveLength(1)
        expect(sources.every((s) => s.pipeline_project === pid)).toBe(true)
        for (const source of sources) {
          const known = keys.find((k) => k.sourceId === source.id)
          expect(known && hashIntakeKey(known.key)).toBe(source.key_hash)
        }

        // Регистрации: на каждую сделку плана — хотя бы одна, у части сделок — несколько; сделки
        // первого этапа и дальше; метки, идентификаторы рекламы, браузер, extra и просмотры.
        const { rows: regs } = await sql<{
          deal_id: string | null
          stage: number
          form: string | null
          webinar: string | null
          plan_name: string | null
          page_url: string | null
          utm_source: string | null
          utm_campaign: string | null
          fbclid: string | null
          gclid: string | null
          fbp: string | null
          fbc: string | null
          user_agent: string | null
          extra: Record<string, unknown>
          view_minutes: number | null
        }>`
          select r.deal_id, s.position as stage, r.form, r.webinar, r.plan_name, r.page_url,
            r.utm_source, r.utm_campaign, r.fbclid, r.gclid, r.fbp, r.fbc, r.user_agent, r.extra,
            r.view_minutes
          from registration r
          join deal d on d.id = r.deal_id
          join stage s on s.id = d.stage_id
          where r.project_id = ${pid}
        `.execute(h.owner)
        const planned = await plannedIds('deal', pid)
        expect(regs.length).toBeGreaterThan(planned.size)
        expect(new Set(regs.map((r) => r.stage)).size).toBeGreaterThan(1)
        const perDeal = new Map<string, number>()
        for (const r of regs) perDeal.set(r.deal_id ?? '', (perDeal.get(r.deal_id ?? '') ?? 0) + 1)
        expect([...perDeal.values()].some((n) => n >= 2)).toBe(true)
        for (const column of [
          'form',
          'webinar',
          'plan_name',
          'page_url',
          'utm_source',
          'utm_campaign',
          'fbclid',
          'gclid',
          'fbp',
          'fbc',
          'user_agent',
          'view_minutes',
        ] as const) {
          expect(
            regs.some((r) => r[column] !== null),
            column,
          ).toBe(true)
        }
        expect(regs.some((r) => Object.keys(r.extra).length > 0)).toBe(true)

        // Журнал входящих за последние 30 дней: принятые, повторы, ошибки 400 без event_id,
        // просмотры без регистрации и заявки с пометками (тикет crm-intake/15).
        const { rows: inbound } = await sql<{
          channel: string
          outcome: string
          status_code: number
          error_code: string | null
          warnings: string[]
          received_at: Date
        }>`
          select channel, outcome, status_code, error_code, warnings, received_at
          from inbound_request where project_id = ${pid}
        `.execute(h.owner)
        const outcomes = (outcome: string) => inbound.filter((r) => r.outcome === outcome)
        expect(outcomes('accepted').length).toBeGreaterThan(0)
        expect(outcomes('repeat').length).toBeGreaterThan(0)
        expect(outcomes('error').length).toBeGreaterThan(0)
        expect(
          outcomes('error').every(
            (r) => r.status_code === 400 && r.error_code === 'INVALID_EVENT_ID',
          ),
        ).toBe(true)
        expect(new Set(outcomes('accepted').flatMap((r) => r.warnings))).toEqual(
          new Set(REGISTRATION_MARKS),
        )
        // Заявки сида — не сегодняшние: e2e/acceptance.spec.ts ждёт, что новых сделок сегодня нет.
        expect(
          outcomes('accepted')
            .filter((r) => r.warnings.length > 0)
            .every((r) => new Date(r.received_at).getTime() < now - 86_400_000),
        ).toBe(true)
        expect(outcomes('unmatched').length).toBeGreaterThan(0)
        expect(outcomes('unmatched').every((r) => r.channel === 'intake.webinar_view')).toBe(true)
        const times = inbound.map((r) => new Date(r.received_at).getTime())
        expect(Math.min(...times)).toBeGreaterThan(now - 30 * 86_400_000)
        expect(Math.max(...times)).toBeLessThanOrEqual(Date.now())
        expect(Math.max(...times) - Math.min(...times)).toBeGreaterThan(7 * 86_400_000)

        // Дубли: пары каждого правила тикета crm-intake/05 и одна пара с отметкой «не дубль».
        const pairs = await h.owner
          .selectFrom('duplicate_pair')
          .select('reason')
          .distinct()
          .where('project_id', '=', pid)
          .execute()
        expect(pairs.map((p) => p.reason).sort()).toEqual([...DUPLICATE_REASONS].sort())
        const marks = await h.owner
          .selectFrom('not_duplicate')
          .select('entity_type')
          .where('project_id', '=', pid)
          .execute()
        expect(marks).toEqual([{ entity_type: 'contact' }])

        // Слияния контактов: свежие (откат доступен) и старше 30 дней (недоступен); в одно
        // вложено слияние сделок.
        const merges = await h.owner
          .selectFrom('merge_record')
          .select(['id', 'entity_type', 'parent_id', 'merged_at', 'undo_until', 'undone_at'])
          .where('project_id', '=', pid)
          .execute()
        const top = merges.filter((m) => m.entity_type === 'contact' && m.parent_id === null)
        const fresh = top.filter((m) => new Date(m.undo_until).getTime() > now)
        const old = top.filter(
          (m) =>
            new Date(m.undo_until).getTime() < now &&
            new Date(m.merged_at).getTime() < now - 30 * 86_400_000,
        )
        expect(fresh.length).toBeGreaterThanOrEqual(2)
        expect(old.length).toBeGreaterThanOrEqual(1)
        expect(top.every((m) => m.undone_at === null)).toBe(true)
        const nested = merges.filter((m) => m.entity_type === 'deal' && m.parent_id !== null)
        expect(nested.length).toBeGreaterThanOrEqual(1)
        expect(nested.every((m) => fresh.some((f) => f.id === m.parent_id))).toBe(true)
      }
    },
    SLOW,
  )

  it('изоляция: источники, регистрации, журнал, дубли и слияния ссылаются только на свой проект', async () => {
    const { rows } = await sql<{ name: string; n: number }>`
      select 'регистрация - сделка' as name, count(*)::int as n
        from registration r join deal d on d.id = r.deal_id where d.project_id <> r.project_id
      union all select 'регистрация - контакт', count(*)::int
        from registration r join contact c on c.id = r.contact_id where c.project_id <> r.project_id
      union all select 'регистрация - источник', count(*)::int
        from registration r join intake_source s on s.id = r.intake_source_id
        where s.project_id <> r.project_id
      union all select 'источник - воронка', count(*)::int
        from intake_source s join pipeline p on p.id = s.pipeline_id where p.project_id <> s.project_id
      union all select 'событие приёма - источник', count(*)::int
        from intake_event e join intake_source s on s.id = e.intake_source_id
        where s.project_id <> e.project_id
      union all select 'журнал - источник', count(*)::int
        from inbound_request i join intake_source s on s.id = i.intake_source_id
        where s.project_id <> i.project_id
      union all select 'журнал - регистрация', count(*)::int
        from inbound_request i join registration r on r.id::text = i.result->>'registration_id'
        where r.project_id <> i.project_id
      union all select 'пара контактов', count(*)::int
        from duplicate_pair p join contact c on c.id in (p.a_id, p.b_id)
        where p.entity_type = 'contact' and c.project_id <> p.project_id
      union all select 'пара сделок', count(*)::int
        from duplicate_pair p join deal d on d.id in (p.a_id, p.b_id)
        where p.entity_type = 'deal' and d.project_id <> p.project_id
      union all select 'не дубль', count(*)::int
        from not_duplicate p join contact c on c.id in (p.a_id, p.b_id) where c.project_id <> p.project_id
      union all select 'слияние контактов', count(*)::int
        from merge_record m join contact c on c.id in (m.survivor_id, m.merged_id)
        where m.entity_type = 'contact' and c.project_id <> m.project_id
      union all select 'слияние сделок', count(*)::int
        from merge_record m join deal d on d.id in (m.survivor_id, m.merged_id)
        where m.entity_type = 'deal' and d.project_id <> m.project_id
    `.execute(h.owner)
    expect(rows).toHaveLength(12)
    expect(rows.filter((r) => r.n !== 0)).toEqual([])
    // Сравнение выше не пустое: пары, слияния и регистрации нашли свои записи.
    const { rows: found } = await sql<{ pairs: number; merges: number; regs: number }>`
      select
        (select count(*)::int from duplicate_pair p join contact c on c.id = p.a_id) as pairs,
        (select count(*)::int from merge_record m join contact c on c.id = m.merged_id) as merges,
        (select count(*)::int from registration r join deal d on d.id = r.deal_id) as regs
    `.execute(h.owner)
    expect(found[0]?.pairs).toBeGreaterThan(0)
    expect(found[0]?.merges).toBeGreaterThan(0)
    expect(found[0]?.regs).toBeGreaterThan(0)
  })

  it('ключи источников — только в файле учётных данных: не в выводе команды и не в консоли процесса', async () => {
    const keys = await readSourceKeys(credentialsFile)
    expect(keys).toHaveLength(8)
    const output = firstRunOutput.join('\n')
    expect(output).toContain('Ключи источников регистраций')
    expect(output).not.toContain(INTAKE_KEY_PREFIX)
    for (const { key } of keys) expect(output).not.toContain(key.slice(INTAKE_KEY_PREFIX.length))
  })

  it(
    'повторный запуск не меняет числа записей',
    async () => {
      const before = await counts()
      const keys = await readSourceKeys(credentialsFile)
      const apiKeys = await readApiKeySecrets(credentialsFile)
      const links = () =>
        h.owner
          .selectFrom('external_link')
          .select(['project_id', 'entity_type', 'entity_id', 'external_id'])
          .where('source', '=', SEED_SOURCE)
          .orderBy('project_id')
          .orderBy('entity_type')
          .orderBy('external_id')
          .execute()
      const linked = await links()
      expect(await runSeed(deps, SCALE)).toBe(0)
      expect(await counts()).toEqual(before)
      expect(await readSourceKeys(credentialsFile)).toEqual(keys)
      // Те же записи seed, тот же секрет ключа: второй запуск ничего не повторил.
      expect(await links()).toEqual(linked)
      expect(await readApiKeySecrets(credentialsFile)).toEqual(apiKeys)
    },
    SLOW,
  )

  it(
    'после удаления проектов статистика «таблицы пусты» — seed обновляет её после записи проекта',
    async () => {
      // Зависание на 360 с в CI (запуск 47107948521 и другие, тикет crm-filters/27): полный
      // пересчёт пар дублей в writeIntake при статистике планировщика «таблица пуста»
      // (reltuples = 0 при ненулевом relpages) у заполненных contact и contact_phone может идти
      // вложенными циклами минуты. Такую статистику снимает автоочистка после удаления проектов
      // или во время незафиксированной вставки seed — когда придётся. Поэтому seed после записи
      // проекта сам делает ANALYZE, и тест проверяет именно это: из статистики «пусто» (проекты
      // удалены, ANALYZE пустых таблиц, автоочистка выключена, чтобы не поправила её сама) seed
      // выходит со статистикой по записанным строкам. Само зависание тест не воспроизводит: в
      // этом состоянии пересчёт на коде без ANALYZE идёт около 0,8 с (тикет, «Результат»).
      const tables = ['contact', 'contact_phone', 'contact_email', 'deal']
      const stats = async () =>
        (
          await sql<{ relname: string; reltuples: number; relpages: number }>`
            select relname, reltuples, relpages from pg_class
            where relnamespace = 'public'::regnamespace and relname in (${sql.join(tables)})
            order by relname
          `.execute(h.owner)
        ).rows
      // Данные seed есть (и при запуске одного этого теста): после их удаления у таблиц страницы.
      expect(await runSeed(deps, SCALE)).toBe(0)
      try {
        for (const table of tables) {
          await sql`alter table ${sql.table(table)} set (autovacuum_enabled = off)`.execute(h.owner)
        }
        await h.owner.deleteFrom('project').execute()
        for (const table of tables) await sql`analyze ${sql.table(table)}`.execute(h.owner)
        for (const row of await stats()) {
          expect(row.reltuples, row.relname).toBe(0)
          expect(row.relpages, row.relname).toBeGreaterThan(0)
        }

        expect(await runSeed(deps, SCALE)).toBe(0)
        // Без ANALYZE в writeProject здесь у каждой таблицы осталось бы 0.
        for (const row of await stats()) expect(row.reltuples, row.relname).toBeGreaterThan(0)
      } finally {
        for (const table of tables) {
          await sql`alter table ${sql.table(table)} reset (autovacuum_enabled)`.execute(h.owner)
          await sql`analyze ${sql.table(table)}`.execute(h.owner)
        }
      }
    },
    SLOW,
  )

  it(
    'массовые операции (свежие и старше 30 дней), выполненный откат и серия изменений тестового ключа — в каждом проекте',
    async () => {
      const now = Date.now()
      const HOUR = 3_600_000
      for (const code of ['alpi', 'franch']) {
        const pid = await projectId(code)
        if (!pid) throw new Error('нет проекта')
        const jobs = await seedJobs(pid)
        expect(jobs.map((j) => j.action).sort(), code).toEqual([
          'deals.archive',
          'deals.assign',
          'deals.stage',
          'deals.transfer',
          'deals.trash',
        ])
        expect(jobs.every((j) => j.status === 'done' && j.op_id !== null)).toBe(true)
        const job = (key: string) => {
          const found = jobs.find((j) => j.key === key)
          if (!found?.op_id || !found.undo_until || !found.finished_at) {
            throw new Error(`нет операции ${key}`)
          }
          return { ...found, op_id: found.op_id }
        }
        // Свежие — откат доступен; передача и смена ответственного — старше 30 дней.
        for (const key of ['history-archive', 'history-stage', 'history-trash']) {
          expect(new Date(job(key).undo_until ?? 0).getTime(), key).toBeGreaterThan(now)
        }
        for (const key of ['history-assign', 'history-transfer']) {
          expect(new Date(job(key).finished_at ?? 0).getTime(), key).toBeLessThan(
            now - 30 * 24 * HOUR,
          )
          expect(new Date(job(key).undo_until ?? 0).getTime(), key).toBeLessThan(now)
        }
        // Строки истории старой операции — тогда же, когда операция.
        const { rows: oldRows } = await sql<{ n: number; late: number }>`
          select count(*)::int as n,
            count(*) filter (where recorded_at > now() - interval '30 days')::int as late
          from change_log where operation_id = ${job('history-assign').op_id}
        `.execute(h.owner)
        expect(oldRows[0]?.n).toBeGreaterThan(0)
        expect(oldRows[0]?.late).toBe(0)

        /** Ручные правки (человек, без операции) записей операции после её конца. */
        const handEditsAfter = async (operationId: string, field?: string) => {
          const { rows } = await sql<{ n: number }>`
            select count(*)::int as n from change_log c
            join history_operation_record r on r.entity_type = c.entity_type
              and r.entity_id = c.entity_id and r.operation_id = ${operationId}
            join history_operation o on o.id = r.operation_id
            where c.actor_id is not null and c.operation_id is null
              and c.recorded_at > o.finished_at
              and (${field ?? null}::text is null or c.field = ${field ?? null})
          `.execute(h.owner)
          return rows[0]?.n ?? 0
        }
        // Архив ждёт отката владельцем: после него руками снят и снова поставлен архив.
        const archive = job('history-archive')
        expect(archive.undone_by).toBeNull()
        expect(await handEditsAfter(archive.op_id, 'archivedAt')).toBeGreaterThan(0)
        // Смена этапа уже откачена: отчёт — и вернувшиеся, и пропущенные из-за ручной правки.
        const stage = job('history-stage')
        expect(stage.undone_by).not.toBeNull()
        expect(await handEditsAfter(stage.op_id, 'stageId')).toBeGreaterThan(0)
        const { rows: report } = await sql<{ outcome: string; reason: string | null; n: number }>`
          select outcome, reason, count(*)::int as n from history_undo_item
          where undo_id = ${stage.undone_by} group by outcome, reason order by outcome, reason
        `.execute(h.owner)
        expect(report.find((r) => r.outcome === 'reverted')?.n ?? 0).toBeGreaterThan(0)
        expect(report.find((r) => r.reason === 'CHANGED_AFTER')?.n ?? 0).toBeGreaterThan(0)
        const { rows: undoJob } = await sql<{ status: string }>`
          select j.status from history_operation u join bulk_job j on j.id = u.bulk_job_id
          where u.id = ${stage.undone_by}
        `.execute(h.owner)
        expect(undoJob).toEqual([{ status: 'done' }])

        // Тестовый ключ и его запросы за последние сутки (не за последний час).
        const key = await h.owner
          .selectFrom('api_key')
          .select(['id', 'revoked_at'])
          .where('project_id', '=', pid)
          .where('name', '=', SEED_API_KEY_NAME)
          .executeTakeFirstOrThrow()
        expect(key.revoked_at).toBeNull()
        const ops = await h.owner
          .selectFrom('history_operation')
          .select(['id', 'started_at', 'finished_at'])
          .where('api_key_id', '=', key.id)
          .execute()
        expect(ops.length).toBeGreaterThanOrEqual(6)
        for (const op of ops) {
          const at = new Date(op.started_at).getTime()
          expect(at).toBeGreaterThan(now - 24 * HOUR)
          expect(at).toBeLessThan(now - HOUR)
        }
        const opIds = ops.map((o) => o.id)
        const created = await h.owner
          .selectFrom('history_operation_created')
          .select('entity_type')
          .distinct()
          .where('operation_id', 'in', opIds)
          .execute()
        expect(created.map((c) => c.entity_type).sort()).toEqual(['contact', 'deal', 'note'])
        const fields = await h.owner
          .selectFrom('change_log')
          .select('field')
          .distinct()
          .where('operation_id', 'in', opIds)
          .where('actor_api_key_id', '=', key.id)
          .execute()
        expect(fields.map((f) => f.field)).toEqual(expect.arrayContaining(['stageId', 'ownerId']))
        // Правка и удаление заметки ключом (тикет crm-history/14): строки истории заметки `text`
        // и `deletedAt` от запросов ключа; удалённая ключом заметка — в корзине, удалена тогда
        // же, когда запрос (не в последний час).
        const noteFields = await h.owner
          .selectFrom('change_log')
          .select('field')
          .distinct()
          .where('operation_id', 'in', opIds)
          .where('entity_type', '=', 'note')
          .execute()
        expect(noteFields.map((f) => f.field).sort(), code).toEqual(['deletedAt', 'text'])
        const keyTrashed = await h.owner
          .selectFrom('note')
          .select('deleted_at')
          .where('project_id', '=', pid)
          .where('deleted_by_api_key_id', '=', key.id)
          .execute()
        expect(keyTrashed, code).toHaveLength(1)
        expect(new Date(keyTrashed[0]?.deleted_at ?? 0).getTime()).toBeLessThan(now - HOUR)
        // У части — ручные правки после ключа: и у изменённой сделки, и у созданной.
        let later = 0
        for (const id of opIds) later += await handEditsAfter(id)
        expect(later).toBeGreaterThanOrEqual(2)
      }
    },
    SLOW,
  )

  it('изоляция: операции, откаты, ключ и его записи — только в своём проекте', async () => {
    const { rows } = await sql<{ name: string; n: number }>`
      select 'операция - задача' as name, count(*)::int as n
        from history_operation o join bulk_job j on j.id = o.bulk_job_id
        where j.project_id <> o.project_id
      union all select 'операция - ключ', count(*)::int
        from history_operation o join api_key k on k.id in (o.api_key_id, o.undo_api_key_id)
        where k.project_id <> o.project_id
      union all select 'затронутая сделка', count(*)::int
        from history_operation_record r join deal d on d.id = r.entity_id
        where r.entity_type = 'deal' and d.project_id <> r.project_id
      union all select 'созданное', count(*)::int
        from history_operation_created c
        left join deal d on c.entity_type = 'deal' and d.id = c.entity_id
        left join contact k on c.entity_type = 'contact' and k.id = c.entity_id
        left join note n on c.entity_type = 'note' and n.id = c.entity_id
        where coalesce(d.project_id, k.project_id, n.project_id) <> c.project_id
      union all select 'строка истории - операция', count(*)::int
        from change_log c join history_operation o on o.id = c.operation_id
        where o.project_id <> c.project_id
      union all select 'отчёт отката - сделка', count(*)::int
        from history_undo_item i join deal d on d.id = i.entity_id
        where i.entity_type = 'deal' and d.project_id <> i.project_id
      union all select 'заметка ключа - сделка', count(*)::int
        from note n join deal d on d.id = n.deal_id
        where n.author_api_key_id is not null and d.project_id <> n.project_id
      union all select 'задача - инициатор не участник', count(*)::int
        from bulk_job j
        where not exists (
          select 1 from project_member m where m.project_id = j.project_id and m.user_id = j.initiator_id
        )
    `.execute(h.owner)
    expect(rows).toHaveLength(8)
    expect(rows.filter((r) => r.n !== 0)).toEqual([])
    // У каждого проекта — свой ключ и свои операции; ролью приложения в контексте одного
    // проекта операции, ключи и отчёты другого не видны.
    const alpi = await projectId('alpi')
    const franch = await projectId('franch')
    if (!alpi || !franch) throw new Error('нет проекта')
    const keys = await h.owner
      .selectFrom('api_key')
      .select('project_id')
      .where('name', '=', SEED_API_KEY_NAME)
      .execute()
    expect(keys.map((k) => k.project_id).sort()).toEqual([alpi, franch].sort())
    for (const [own, other] of [
      [alpi, franch],
      [franch, alpi],
    ] as const) {
      const seen = await withProject(h.appDb, own, async (trx) => ({
        ops: await trx.selectFrom('history_operation').select('project_id').distinct().execute(),
        keys: await trx.selectFrom('api_key').select('project_id').distinct().execute(),
        undo: await trx.selectFrom('history_undo_item').select('project_id').distinct().execute(),
        jobs: await trx.selectFrom('bulk_job').select('project_id').distinct().execute(),
      }))
      for (const found of Object.values(seen)) {
        expect(found.map((r) => r.project_id)).toEqual([own])
        expect(found.map((r) => r.project_id)).not.toContain(other)
      }
    }
  })

  it('секрет тестового ключа — только в файле учётных данных: не в выводе команды и не в консоли процесса', async () => {
    const secrets = await readApiKeySecrets(credentialsFile)
    expect(secrets.map((k) => k.project).sort()).toEqual(['alpi', 'franch'])
    const output = firstRunOutput.join('\n')
    expect(output).toContain('Секрет тестового ключа API')
    for (const { apiKeyId, secret, name } of secrets) {
      expect(name).toBe(SEED_API_KEY_NAME)
      // Секрет из файла — секрет ключа в базе (по нему ключ и работает).
      const row = await h.owner
        .selectFrom('api_key')
        .select('secret_hash')
        .where('id', '=', apiKeyId)
        .executeTakeFirstOrThrow()
      expect(row.secret_hash).toBe(hashApiKeySecret(secret))
      expect(output).not.toContain(secret)
      expect(output).not.toContain(secret.slice(API_KEY_SECRET_PREFIX.length))
    }
  })

  it(
    'на данных seed: свежая операция откатывается с пропусками в отчёте, старая — нет; откат ключа за сутки даёт непустой отчёт',
    async () => {
      const { app, runQueued } = appWithBulk()
      // Администратор seed — администратор обоих проектов.
      const { browser } = await signInSeed('admin')
      for (const code of ['alpi', 'franch']) {
        const pid = await projectId(code)
        if (!pid) throw new Error('нет проекта')
        const call = (path: string, body?: unknown) =>
          browser.call(app, body === undefined ? 'GET' : 'POST', path, {
            project: pid,
            ...(body === undefined ? {} : { body }),
          })
        const json = async <T>(res: Response, status: number): Promise<T> => {
          const text = await res.text()
          expect(res.status, text).toBe(status)
          return JSON.parse(text) as T
        }
        const jobs = await seedJobs(pid)
        const opOf = (key: string) => {
          const id = jobs.find((j) => j.key === key)?.op_id
          if (!id) throw new Error(`нет операции ${key}`)
          return id
        }

        // Экран «Історія операцій»: свежий архив можно отменить, откаченную смену этапа — нет;
        // откат seed — в том же списке; старых операций в списке за 30 дней нет.
        const list = await json<{ data: HistoryOperationItem[] }>(
          await call('/v1/history/operations?limit=100'),
          200,
        )
        const item = (id: string) => list.data.find((i) => i.id === id)
        expect(item(opOf('history-archive'))).toMatchObject({ undoable: true, reason: null })
        expect(item(opOf('history-stage'))).toMatchObject({
          undoable: false,
          reason: 'OPERATION_ALREADY_UNDONE',
        })
        expect(list.data.some((i) => i.kind === 'undo')).toBe(true)
        expect(item(opOf('history-assign'))).toBeUndefined()

        // Старая операция — отказ: срок отката прошёл.
        for (const key of ['history-assign', 'history-transfer']) {
          const refused = await call(`/v1/history/operations/${opOf(key)}/undo/preview`, {})
          expect(await json<{ code: string }>(refused, 409)).toMatchObject({ code: 'UNDO_EXPIRED' })
        }

        // Свежий архив: предпросмотр и отчёт — вернулись все, кроме сделки с ручной правкой.
        const archive = opOf('history-archive')
        const preview = await json<UndoCounts>(
          await call(`/v1/history/operations/${archive}/undo/preview`, {}),
          200,
        )
        expect(preview.records.reverted).toBeGreaterThan(0)
        expect(preview.skipped.CHANGED_AFTER).toBeGreaterThan(0)
        const started = await json<UndoStarted>(
          await call(`/v1/history/operations/${archive}/undo`, {}),
          202,
        )
        await runQueued()
        const report = await json<UndoProgress>(
          await call(`/v1/history/undos/${started.undoId}`),
          200,
        )
        expect(report.status).toBe('done')
        expect(report.counts.records).toEqual(preview.records)
        expect(report.counts.skipped.CHANGED_AFTER).toBe(preview.skipped.CHANGED_AFTER)

        // Откат тестового ключа за последние сутки: созданное — в корзину, этап и ответственный
        // — назад, сделки с ручной правкой после ключа — в отчёте пропущенными.
        const key = await h.owner
          .selectFrom('api_key')
          .select('id')
          .where('project_id', '=', pid)
          .where('name', '=', SEED_API_KEY_NAME)
          .executeTakeFirstOrThrow()
        const period = {
          from: new Date(Date.now() - 24 * 3_600_000).toISOString(),
          to: new Date().toISOString(),
        }
        const keyPreview = await json<UndoCounts>(
          await call(`/v1/api-keys/${key.id}/undo/preview`, period),
          200,
        )
        expect(keyPreview.records.reverted).toBeGreaterThan(0)
        expect(
          keyPreview.skipped.CHANGED_AFTER + keyPreview.skipped.CHANGED_AFTER_CREATE,
        ).toBeGreaterThan(0)
        const keyStarted = await json<UndoStarted>(
          await call(`/v1/api-keys/${key.id}/undo`, period),
          202,
        )
        await runQueued()
        const keyReport = await json<UndoProgress>(
          await call(`/v1/history/undos/${keyStarted.undoId}?limit=200`),
          200,
        )
        expect(keyReport.status).toBe('done')
        expect(keyReport.items.length).toBeGreaterThan(0)
        // Те же записи, что в предпросмотре; отказ базы (контакт сделки, которую человек менял
        // после ключа, в корзину не уходит) предпросмотр не видит — запись уходит в пропуски.
        expect(keyReport.counts.records.reverted).toBeGreaterThan(0)
        expect(keyReport.counts.records.reverted + keyReport.counts.records.skipped).toBe(
          keyPreview.records.reverted + keyPreview.records.skipped,
        )
        const trashed = await h.owner
          .selectFrom('deal')
          .select('id')
          .where('project_id', '=', pid)
          .where('deleted_at', 'is not', null)
          .where(
            'id',
            'in',
            keyReport.items
              .filter(
                (i) => i.entityType === 'deal' && i.field === null && i.outcome === 'reverted',
              )
              .map((i) => i.entityId)
              .concat('00000000-0000-0000-0000-000000000000'),
          )
          .execute()
        expect(trashed.length).toBeGreaterThan(0)
      }
    },
    SLOW,
  )

  it(
    'экран «Дублі» на данных seed показывает группы каждого правила; свежее слияние откатывается, старое — нет',
    async () => {
      const alpi = await projectId('alpi')
      if (!alpi) throw new Error('нет проекта')
      const { browser } = await signInSeed('admin')
      type Group = { reasons: string[]; recordIds: string[] }
      const groups = async (type: 'contact') => {
        const all: Group[] = []
        let cursor: string | null = null
        do {
          const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
          const res = await browser.api('GET', `/v1/duplicates?type=${type}&limit=200${query}`, {
            project: alpi,
          })
          expect(res.status).toBe(200)
          const body = (await res.json()) as { data: Group[]; next_cursor: string | null }
          all.push(...body.data)
          cursor = body.next_cursor
        } while (cursor !== null)
        return all
      }
      const contactGroups = await groups('contact')
      const reasons = new Set(contactGroups.flatMap((g) => g.reasons))
      for (const reason of ['phone', 'email', 'mark', 'name_phone']) {
        expect([...reasons]).toContain(reason)
      }
      expect(contactGroups.some((g) => g.recordIds.length === 3)).toBe(true)
      // Пара с отметкой «не дубль» на экране не предлагается.
      const marked = await h.owner
        .selectFrom('not_duplicate')
        .select(['a_id', 'b_id'])
        .where('project_id', '=', alpi)
        .executeTakeFirstOrThrow()
      expect(
        contactGroups.some(
          (g) => g.recordIds.includes(marked.a_id) && g.recordIds.includes(marked.b_id),
        ),
      ).toBe(false)

      const merges = await h.owner
        .selectFrom('merge_record')
        .select(['id', 'undo_until'])
        .where('project_id', '=', alpi)
        .where('entity_type', '=', 'contact')
        .where('parent_id', 'is', null)
        .orderBy('merged_at')
        .execute()
      const old = merges.find((m) => new Date(m.undo_until).getTime() < Date.now())
      const fresh = merges.find((m) => new Date(m.undo_until).getTime() > Date.now())
      if (!old || !fresh) throw new Error('нет свежего или старого слияния')
      const undo = (id: string) => browser.api('POST', `/v1/merges/${id}/undo`, { project: alpi })
      const refused = await undo(old.id)
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ code: 'MERGE_UNDO_EXPIRED' })
      const undone = await undo(fresh.id)
      expect(undone.status).toBe(200)
    },
    SLOW,
  )

  it(
    'под менеджером видны его сделки и общая очередь, сделки других менеджеров — нет',
    async () => {
      const alpi = await projectId('alpi')
      if (!alpi) throw new Error('нет проекта')
      const credential = (await readCredentials(credentialsFile)).find((c) => c.role === 'manager')
      if (!credential) throw new Error('нет менеджера')
      const manager = await h.owner
        .selectFrom('user')
        .select('id')
        .where('email', '=', credential.email)
        .executeTakeFirstOrThrow()

      // Вход паролем и кодом 2FA из учётных данных, которые напечатал seed.
      const browser = h.browser()
      const signIn = await browser.api('POST', '/auth/sign-in/email', {
        body: { email: credential.email, password: credential.password },
      })
      expect(signIn.status).toBe(200)
      expect(await signIn.json()).toMatchObject({ twoFactorRedirect: true })
      const verified = await browser.api('POST', '/auth/two-factor/verify-totp', {
        body: { code: totp(credential.totpSecret) },
      })
      expect(verified.status).toBe(200)

      // Сделки на месте: удалённая в корзину (операция seed) и слитая отвечают 404 и владельцу.
      const deals = await h.owner
        .selectFrom('deal')
        .select(['id', 'owner_id'])
        .where('project_id', '=', alpi)
        .where('deleted_at', 'is', null)
        .where('merged_into_id', 'is', null)
        .orderBy('id')
        .execute()
      const own = deals.filter((d) => d.owner_id === manager.id).slice(0, 15)
      const queue = deals.filter((d) => d.owner_id === null).slice(0, 15)
      const others = deals
        .filter((d) => d.owner_id !== null && d.owner_id !== manager.id)
        .slice(0, 15)
      expect(own.length).toBeGreaterThan(0)
      expect(queue.length).toBeGreaterThan(0)
      expect(others.length).toBeGreaterThan(0)
      const status = async (id: string) =>
        (await browser.api('GET', `/v1/deals/${id}`, { project: alpi })).status
      for (const d of [...own, ...queue]) expect(await status(d.id)).toBe(200)
      for (const d of others) expect(await status(d.id)).toBe(404)
    },
    SLOW,
  )

  it(
    '--reset удаляет созданное командой и не трогает записи, созданные руками',
    async () => {
      await freshSeed()
      const alpi = await projectId('alpi')
      if (!alpi) throw new Error('нет проекта')
      const author = await h.auth.api
        .createUser({
          body: {
            email: `hand-${crypto.randomUUID()}@example.test`,
            password: 'ручний-пароль-1',
            name: 'Ручний',
          },
        })
        .then((r) => r.user)
      // Сделки плана (`deal-…`) по порядку ключа: не сделки приёма, не слитые и не в корзине,
      // у контакта плана, который не участвует в слиянии. Выбор по случайному id попадал на
      // слитую сделку: сброс оставлял и её оставшуюся сделку, тест падал.
      const seededDeals = await h.owner
        .selectFrom('deal as d')
        .innerJoin('pipeline as p', 'p.id', 'd.pipeline_id')
        .innerJoin('external_link as l', (join) =>
          join
            .onRef('l.project_id', '=', 'd.project_id')
            .on('l.source', '=', SEED_SOURCE)
            .on('l.entity_type', '=', 'deal')
            .on(sql<SqlBool>`l.entity_id = d.id::text`),
        )
        .innerJoin('external_link as cl', (join) =>
          join
            .onRef('cl.project_id', '=', 'd.project_id')
            .on('cl.source', '=', SEED_SOURCE)
            .on('cl.entity_type', '=', 'contact')
            .on(sql<SqlBool>`cl.entity_id = d.primary_contact_id::text`),
        )
        .select(['d.id', 'd.primary_contact_id', 'd.status', 'd.archived_at'])
        .where('d.project_id', '=', alpi)
        .where('p.code', '=', 'alpi')
        .where('l.external_id', 'like', 'deal-%')
        .where('cl.external_id', 'like', 'contact-%')
        .where('d.merged_into_id', 'is', null)
        .where('d.deleted_at', 'is', null)
        .where(sql<SqlBool>`not exists (
          select 1 from merge_record m where d.primary_contact_id in (m.survivor_id, m.merged_id)
        )`)
        .orderBy('l.external_id')
        .execute()
      // C1 — контакт открытой неархивной сделки seed: на нём ручные заметка и файл, а позже —
      // ручная открытая сделка в той же воронке.
      const d2 = seededDeals.find((d) => d.status === 'open' && d.archived_at === null)
      if (!d2) throw new Error('нет открытой сделки')
      const c1 = d2.primary_contact_id ?? ''
      const seen = new Set([c1])
      const [d1, d3, d4] = seededDeals.filter(
        (d) =>
          !seen.has(d.primary_contact_id ?? '') && Boolean(seen.add(d.primary_contact_id ?? '')),
      )
      if (!d1 || !d3 || !d4) throw new Error('мало сделок')

      // Руками: контакт без сделок, организация, товар без строк и товар в строке сделки seed,
      // заметка и файл на сделке и на контакте seed, участник сделки seed, сделка у контакта
      // seed в другой воронке, отдельный проект с контактом.
      const auto = await h.owner
        .selectFrom('stage as s')
        .innerJoin('pipeline as p', 'p.id', 's.pipeline_id')
        .select(['s.id', 's.pipeline_id'])
        .where('p.project_id', '=', alpi)
        .where('p.code', '=', 'autowebinars')
        .orderBy('s.position')
        .executeTakeFirstOrThrow()
      const addContact = (first_name: string) =>
        h.owner
          .insertInto('contact')
          .values({ project_id: alpi, first_name })
          .returning('id')
          .executeTakeFirstOrThrow()
      const handContact = await addContact('Ручний')
      const handParticipant = await addContact('Учасник')
      const handOrg = await h.owner
        .insertInto('organization')
        .values({ project_id: alpi, name: 'Ручна організація' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const [handProduct, lonelyProduct] = [
        {
          id: await insertProduct(h.owner, { project_id: alpi, name: 'Ручний товар' }, { EUR: 10 }),
        },
        {
          id: await insertProduct(
            h.owner,
            { project_id: alpi, name: 'Ручний товар без рядків' },
            { EUR: 20 },
          ),
        },
      ]
      const handLine = await h.owner
        .insertInto('deal_product')
        .values({
          project_id: alpi,
          deal_id: d3.id,
          product_id: handProduct.id,
          quantity: 1,
          unit_price: 10,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('deal_participant')
        .values({
          project_id: alpi,
          deal_id: d4.id,
          contact_id: handParticipant.id,
          role: 'колега',
        })
        .execute()
      await h.owner
        .insertInto('note')
        .values([
          { project_id: alpi, deal_id: d1.id, text: 'Нотатка до угоди', author_id: author.id },
          { project_id: alpi, contact_id: c1, text: 'Нотатка до контакту', author_id: author.id },
        ])
        .execute()
      const fileRow = (target: { deal_id: string } | { contact_id: string }) => {
        const id = crypto.randomUUID()
        return {
          id,
          project_id: alpi,
          ...target,
          name: 'договір.pdf',
          content_type: 'application/pdf',
          size: 1,
          storage_key: `${alpi}/${id}`,
          author_id: author.id,
        }
      }
      await h.owner
        .insertInto('file')
        .values([fileRow({ deal_id: d1.id }), fileRow({ contact_id: c1 })])
        .execute()
      // Контакт плана без сделки в «Автовебінарах» — тоже по ключу плана, не слитый.
      const seededAutoContact = await h.owner
        .selectFrom('contact as c')
        .innerJoin('external_link as l', (join) =>
          join
            .onRef('l.project_id', '=', 'c.project_id')
            .on('l.source', '=', SEED_SOURCE)
            .on('l.entity_type', '=', 'contact')
            .on(sql<SqlBool>`l.entity_id = c.id::text`),
        )
        .select('c.id')
        .where('c.project_id', '=', alpi)
        .where('l.external_id', 'like', 'contact-%')
        .where('c.merged_into_id', 'is', null)
        .where(sql<SqlBool>`not exists (
          select 1 from merge_record m where c.id in (m.survivor_id, m.merged_id)
        )`)
        .where('c.id', 'not in', [
          c1,
          d1.primary_contact_id,
          d3.primary_contact_id,
          d4.primary_contact_id,
        ])
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('deal')
                .select('id')
                .whereRef('primary_contact_id', '=', 'c.id')
                .where('pipeline_id', '=', auto.pipeline_id),
            ),
          ),
        )
        .orderBy('l.external_id')
        .executeTakeFirstOrThrow()
      const handDeal = await h.owner
        .insertInto('deal')
        .values({
          project_id: alpi,
          title: 'Ручна угода',
          pipeline_id: auto.pipeline_id,
          stage_id: auto.id,
          primary_contact_id: seededAutoContact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const other = await createProject(h.owner, { code: 'hand-made', name: 'Ручний' })
      await h.owner
        .insertInto('contact')
        .values({ project_id: other.id, first_name: 'Чужий' })
        .execute()

      const log: string[] = []
      const loud = { log: (m: string) => log.push(m), error: (m: string) => log.push(m) }
      expect(await runSeed({ ...deps, out: loud }, ['--reset'])).toBe(0)

      expect(await projectId('franch')).toBeUndefined()
      expect(await projectId('alpi')).toBe(alpi)
      const ids = async (
        table: 'deal' | 'contact' | 'organization' | 'product' | 'note' | 'file',
      ) =>
        (
          await sql<{
            id: string
          }>`select id::text as id from ${sql.table(table)} where project_id = ${alpi}`.execute(
            h.owner,
          )
        ).rows
          .map((r) => r.id)
          .sort()
      // Сделки seed с ручными заметкой и файлом, строкой товара, участником — на месте.
      expect(await ids('deal')).toEqual([handDeal.id, d1.id, d3.id, d4.id].sort())
      expect(await ids('contact')).toEqual(
        [
          handContact.id,
          handParticipant.id,
          seededAutoContact.id,
          c1,
          d1.primary_contact_id,
          d3.primary_contact_id,
          d4.primary_contact_id,
        ].sort(),
      )
      expect(await ids('organization')).toEqual([handOrg.id])
      expect(await ids('product')).toEqual(
        expect.arrayContaining([handProduct.id, lonelyProduct.id]),
      )
      expect(await ids('note')).toHaveLength(2)
      expect(await ids('file')).toHaveLength(2)
      // Данные эпика crm-history: операции, откаты, тестовый ключ и его заметки — удалены.
      for (const table of ['bulk_job', 'history_operation', 'api_key'] as const) {
        expect(
          await h.owner.selectFrom(table).select('id').where('project_id', '=', alpi).execute(),
          table,
        ).toEqual([])
      }
      expect(
        await h.owner
          .selectFrom('change_log')
          .select('id')
          .where('project_id', '=', alpi)
          .where('operation_id', 'is not', null)
          .execute(),
      ).toEqual([])
      expect(await readApiKeySecrets(credentialsFile)).toEqual([])
      expect(
        await h.owner
          .selectFrom('deal_product')
          .select('id')
          .where('id', '=', handLine.id)
          .execute(),
      ).toHaveLength(1)
      expect(
        await h.owner
          .selectFrom('deal_participant')
          .select('contact_id')
          .where('deal_id', '=', d4.id)
          .execute(),
      ).toEqual([{ contact_id: handParticipant.id }])
      expect(log.join('\n')).toMatch(/Оставлены записи seed[^\n]*сделок 3, контактов 5/)
      expect(
        await h.owner
          .selectFrom('contact')
          .select('first_name')
          .where('project_id', '=', other.id)
          .execute(),
      ).toEqual([{ first_name: 'Чужий' }])
      // Пользователи seed — участники оставленного проекта ALPI: остаются, как и их пароли.
      expect(await readCredentials(credentialsFile)).toHaveLength(11)

      // Ручная открытая сделка у контакта C1 в воронке ALPI: повторный запуск всё равно создаёт
      // сделку плана для C1 в этой воронке — открытых сделок может быть несколько.
      const alpiStage = await h.owner
        .selectFrom('stage as s')
        .innerJoin('pipeline as p', 'p.id', 's.pipeline_id')
        .select(['s.id', 's.pipeline_id'])
        .where('p.project_id', '=', alpi)
        .where('p.code', '=', 'alpi')
        .orderBy('s.position')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('deal')
        .values({
          project_id: alpi,
          title: 'Ручна відкрита',
          pipeline_id: alpiStage.pipeline_id,
          stage_id: alpiStage.id,
          primary_contact_id: c1,
        })
        .execute()
      log.length = 0
      expect(await runSeed({ ...deps, out: loud }, SCALE)).toBe(0)
      expect(log.join('\n')).not.toContain('пропущено сделок')
      const { rows: seededNow } = await sql<{ n: number }>`
        select count(*)::int as n from external_link
        where project_id = ${alpi} and source = 'seed' and entity_type = 'deal'
          and external_id like 'deal-%'
      `.execute(h.owner)
      expect(seededNow).toEqual([{ n: 500 }])
    },
    SLOW,
  )

  // Отдельный тест, а не продолжение предыдущего: в одном тесте было три запуска seed и три
  // сброса, и под нагрузкой параллельных файлов тест выходил за SLOW.
  it(
    '--reset без ручных записей удаляет проекты seed и их пользователей целиком; потом seed создаёт всё заново',
    async () => {
      await freshSeed()
      const alpi = await projectId('alpi')
      if (!alpi) throw new Error('нет проекта')
      const other = await createProject(h.owner, { code: 'hand-made', name: 'Ручний' })
      // Поле, заведённое руками, держит проект seed, как воронка не из настройки.
      const dealGroup = await h.owner
        .selectFrom('field_group')
        .select('id')
        .where('project_id', '=', alpi)
        .where('entity', '=', 'deal')
        .executeTakeFirstOrThrow()
      const handField = await h.owner
        .insertInto('field_definition')
        .values({
          project_id: alpi,
          entity: 'deal',
          group_id: dealGroup.id,
          code: 'ruchne_pole',
          name_uk: 'Ручне поле',
          type: 'text',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      expect(await runSeed(deps, ['--reset'])).toBe(0)
      expect(await projectId('alpi')).toBe(alpi)
      await h.owner.deleteFrom('field_definition').where('id', '=', handField.id).execute()
      // Поля стартовой настройки со значениями (first_value_at) уходят вместе с проектом.
      expect(
        await h.owner
          .selectFrom('field_definition')
          .select('id')
          .where('project_id', '=', alpi)
          .where('first_value_at', 'is not', null)
          .execute(),
      ).not.toEqual([])
      expect(await runSeed(deps, ['--reset'])).toBe(0)
      expect(await projectId('alpi')).toBeUndefined()
      for (const table of ['field_group', 'field_definition', 'field_option'] as const) {
        expect(await h.owner.selectFrom(table).select('id').execute(), table).toEqual([])
      }
      expect(await projectId('franch')).toBeUndefined()
      expect(await projectId('hand-made')).toBe(other.id)
      expect(
        await h.owner.selectFrom('user').select('id').where('email', 'like', 'seed.%').execute(),
      ).toEqual([])
      expect(existsSync(credentialsFile)).toBe(false)

      // После --reset seed создаёт всё заново.
      expect(await runSeed(deps, SCALE)).toBe(0)
      expect((await plannedIds('deal', (await projectId('alpi')) ?? '')).size).toBe(500)
    },
    SLOW,
  )

  it(
    '--reset удаляет только метки seed: ручная метка и метка seed на ручной сделке остаются, ручная метка держит проект',
    async () => {
      await freshSeed()
      const alpi = await projectId('alpi')
      const franch = await projectId('franch')
      if (!alpi || !franch) throw new Error('нет проекта')
      const admin = await h.owner
        .selectFrom('user')
        .select('id')
        .where('email', '=', 'seed.admin@example.com')
        .executeTakeFirstOrThrow()
      const [kept, ...seedLabels] = await projectLabels(alpi)
      if (!kept || seedLabels.length === 0) throw new Error('в ALPI нет меток seed')
      const handLabel = await h.owner
        .insertInto('deal_label')
        .values({ project_id: alpi, name: 'Ручна мітка', color: 'gray', position: 99 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const seedSource = await h.owner
        .selectFrom('intake_source')
        .select(['id', 'created_by'])
        .where('project_id', '=', alpi)
        .limit(1)
        .executeTakeFirstOrThrow()
      // Ручная сделка (выигранная) с меткой seed и ручной меткой.
      const stage = await h.owner
        .selectFrom('stage')
        .select(['id', 'pipeline_id'])
        .where('project_id', '=', alpi)
        .executeTakeFirstOrThrow()
      const handContact = await h.owner
        .insertInto('contact')
        .values({ project_id: alpi, first_name: 'Ручний' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const handDeal = await h.owner
        .insertInto('deal')
        .values({
          project_id: alpi,
          title: 'Ручна угода з міткою',
          pipeline_id: stage.pipeline_id,
          stage_id: stage.id,
          status: 'won',
          won_at: new Date(),
          primary_contact_id: handContact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('deal_label_link')
        .values(
          [kept.id, handLabel.id].map((labelId) => ({
            project_id: alpi,
            deal_id: handDeal.id,
            label_id: labelId,
            // Метку seed поставила заявка источника seed (тикет crm-intake/18).
            ...(labelId === kept.id
              ? { created_by_intake_source_id: seedSource.id }
              : { created_by: admin.id }),
          })),
        )
        .execute()
      // В «Франч» руками заведена только метка: проект остаётся, метки seed уходят.
      const franchHand = await h.owner
        .insertInto('deal_label')
        .values({ project_id: franch, name: 'Ручна', color: 'blue', position: 99 })
        .returning('id')
        .executeTakeFirstOrThrow()

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      expect(await projectId('alpi')).toBe(alpi)
      expect((await projectLabels(alpi)).map((l) => l.id).sort()).toEqual(
        [kept.id, handLabel.id].sort(),
      )
      // Сделки seed, которые сброс оставил (в них слиты другие), могут нести метку `kept`; меток
      // удалённых seed на сделках нет.
      const links = await projectLabelLinks(alpi)
      expect(links.filter((l) => l.label_id !== kept.id && l.label_id !== handLabel.id)).toEqual([])
      expect(
        links
          .filter((l) => l.deal_id === handDeal.id)
          .map((l) => l.label_id)
          .sort(),
      ).toEqual([kept.id, handLabel.id].sort())
      // Источника seed больше нет: автор его метки — тот, кто завёл источник.
      expect(
        await h.owner
          .selectFrom('deal_label_link')
          .select(['created_by', 'created_by_intake_source_id'])
          .where('deal_id', '=', handDeal.id)
          .where('label_id', '=', kept.id)
          .execute(),
      ).toEqual([{ created_by: seedSource.created_by, created_by_intake_source_id: null }])
      expect(await projectId('franch')).toBe(franch)
      expect((await projectLabels(franch)).map((l) => l.id)).toEqual([franchHand.id])
      expect(await projectLabelLinks(franch)).toEqual([])
    },
    SLOW,
  )

  it(
    '--reset оставляет сделку seed, в которую слили ручную сделку, — сброс проекта не срывается',
    async () => {
      await freshSeed()
      const alpi = await projectId('alpi')
      if (!alpi) throw new Error('нет проекта')
      // Первая по ключу плана сделка, которая сама не слита и в которую ничего не слито: иначе
      // сброс оставил бы и её пару (случайный id попадал на слитую сделку — тест падал).
      const survivor = await h.owner
        .selectFrom('deal as d')
        .innerJoin('external_link as l', (join) =>
          join
            .onRef('l.project_id', '=', 'd.project_id')
            .on('l.source', '=', SEED_SOURCE)
            .on('l.entity_type', '=', 'deal')
            .on(sql<SqlBool>`l.entity_id = d.id::text`),
        )
        .select(['d.id', 'd.pipeline_id', 'd.stage_id', 'd.primary_contact_id'])
        .where('d.project_id', '=', alpi)
        .where('l.external_id', 'like', 'deal-%')
        .where('d.merged_into_id', 'is', null)
        .where(sql<SqlBool>`not exists (select 1 from deal h where h.merged_into_id = d.id)`)
        .orderBy('l.external_id')
        .executeTakeFirstOrThrow()
      const handContact = await h.owner
        .insertInto('contact')
        .values({ project_id: alpi, first_name: 'Злитий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      // Ручная сделка, слитая в сделку seed (тикет crm-intake/02): скрыта, ссылается на неё.
      const hidden = await h.owner
        .insertInto('deal')
        .values({
          project_id: alpi,
          title: 'Ручна злита',
          pipeline_id: survivor.pipeline_id,
          stage_id: survivor.stage_id,
          primary_contact_id: handContact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .updateTable('deal')
        .set({ merged_into_id: survivor.id, merged_at: new Date() })
        .where('id', '=', hidden.id)
        .execute()

      const log: string[] = []
      const loud = { log: (m: string) => log.push(m), error: (m: string) => log.push(m) }
      expect(await runSeed({ ...deps, out: loud }, ['--reset'])).toBe(0)

      expect(await projectId('alpi')).toBe(alpi)
      const deals = await h.owner
        .selectFrom('deal')
        .select(['id', 'merged_into_id'])
        .where('project_id', '=', alpi)
        .execute()
      expect(deals).toHaveLength(2)
      expect(deals).toEqual(
        expect.arrayContaining([
          { id: survivor.id, merged_into_id: null },
          { id: hidden.id, merged_into_id: survivor.id },
        ]),
      )
      expect(log.join('\n')).toMatch(/Оставлены записи seed[^\n]*сделок 1/)
    },
    SLOW,
  )

  it(
    '--reset оставляет контакт seed, в который слили ручной контакт, — сброс проекта не срывается',
    async () => {
      await freshSeed()
      const alpi = await projectId('alpi')
      if (!alpi) throw new Error('нет проекта')
      // Два контакта с меткой seed без сделок — здесь: сброс решает по ним, а не по данным плана.
      const seedContact = async (name: string) => {
        const row = await h.owner
          .insertInto('contact')
          .values({ project_id: alpi, first_name: name })
          .returning('id')
          .executeTakeFirstOrThrow()
        await h.owner
          .insertInto('external_link')
          .values({
            project_id: alpi,
            entity_type: 'contact',
            entity_id: row.id,
            source: SEED_SOURCE,
            external_id: `merge-test-${row.id}`,
          })
          .execute()
        return row
      }
      const survivor = await seedContact('Демо, у якого злиття')
      // Контрольный: такой же контакт seed без слияния сброс удаляет.
      const free = await seedContact('Демо без злиття')
      // Ручной контакт, слитый в контакт seed (тикет crm-intake/01): скрыт, ссылается на него.
      const hidden = await h.owner
        .insertInto('contact')
        .values({ project_id: alpi, first_name: 'Злитий руками' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .updateTable('contact')
        .set({ merged_into_id: survivor.id, merged_at: new Date() })
        .where('id', '=', hidden.id)
        .execute()

      const log: string[] = []
      const loud = { log: (m: string) => log.push(m), error: (m: string) => log.push(m) }
      expect(await runSeed({ ...deps, out: loud }, ['--reset'])).toBe(0)

      expect(await projectId('alpi')).toBe(alpi)
      const contacts = await h.owner
        .selectFrom('contact')
        .select(['id', 'merged_into_id'])
        .where('id', 'in', [survivor.id, hidden.id])
        .execute()
      expect(contacts).toEqual(
        expect.arrayContaining([
          { id: survivor.id, merged_into_id: null },
          { id: hidden.id, merged_into_id: survivor.id },
        ]),
      )
      expect(contacts).toHaveLength(2)
      expect(
        await h.owner.selectFrom('contact').select('id').where('id', '=', free.id).execute(),
      ).toEqual([])
      expect(log.join('\n')).toMatch(/Оставлены записи seed[^\n]*контактов [1-9]/)
    },
    SLOW,
  )

  it(
    '--reset и seed дважды подряд — та же серия изменений тестового ключа, с правкой и удалением заметки',
    async () => {
      /**
       * Серия запросов тестового ключа каждого проекта по порядку времени: ключ запроса в плане,
       * поля строк истории его операции и виды созданного (id между запусками разные).
       */
      const series = async () => {
        const { rows } = await sql<{
          project: string
          request: string
          fields: string
          created: string
        }>`
          select p.code as project, l.external_id as request,
            coalesce((
              select string_agg(distinct c.entity_type || '.' || coalesce(c.field, '-'), ','
                order by c.entity_type || '.' || coalesce(c.field, '-'))
              from change_log c where c.operation_id = o.id
            ), '') as fields,
            coalesce((
              select string_agg(distinct cr.entity_type, ',' order by cr.entity_type)
              from history_operation_created cr where cr.operation_id = o.id
            ), '') as created
          from history_operation o
          join project p on p.id = o.project_id
          join api_key k on k.id = o.api_key_id
          join external_link l on l.entity_type = 'history_operation'
            and l.entity_id = o.id::text and l.source = ${SEED_SOURCE}
          where k.name = ${SEED_API_KEY_NAME}
          order by p.code, o.started_at
        `.execute(h.owner)
        return rows
      }
      await freshSeed()
      const first = await series()
      // Правка и удаление заметки ключом (тикет crm-history/14) — в серии каждого проекта.
      for (const project of ['alpi', 'franch']) {
        expect(first.filter((r) => r.project === project).slice(-2), project).toEqual([
          { project, request: 'key-note-edit', fields: 'note.text', created: '' },
          { project, request: 'key-note-delete', fields: 'note.deletedAt', created: '' },
        ])
      }

      expect(await runSeed(deps, ['--reset'])).toBe(0)
      expect(await runSeed(deps, SCALE)).toBe(0)
      expect(await series()).toEqual(first)
    },
    2 * SLOW,
  )

  it('повтор проваленной задачи подошёл в выборке со свежими задачами — seed выполняет свежие до конца, а повтор — один раз за проход: попытки не сгорают, проход конечен', async () => {
    // Проход seed бывает дольше паузы повтора (у рассылки — от 10 с): pg-boss отдаёт ту же
    // задачу снова, и выборка уже засчитывает попытку. Повтор старше свежих задач (порядок выборки
    // pg-boss — priority, created_on), поэтому он приходит первым в выборке, а свежие стоят за ним.
    // Пауза здесь нулевая, чтобы не ждать; предел попыток — настоящий, очереди рассылки (5 повторов).
    const projectId = randomUUID()
    // Задача без eventId: обработчик рассылки падает на ней.
    await enqueueFanouts(h.owner, [{ projectId } as FanoutMessage])
    const job = sql<{ id: string; state: string; retry_count: number; retry_limit: number }>`
      select id, state::text as state, retry_count, retry_limit from pgboss.job
      where name = ${WEBHOOK_FANOUT_QUEUE} and data->>'projectId' = ${projectId}
    `
    const id = (await job.execute(h.owner)).rows[0]?.id ?? ''
    await sql`
      update pgboss.job set retry_delay = 0, retry_backoff = false
      where name = ${WEBHOOK_FANOUT_QUEUE} and id = ${id}
    `.execute(h.owner)
    // Свежие задачи — больше двух выборок seed (по 200): первая — упавшая задача и 199 свежих,
    // вторая — её повтор и ещё 199, остальные — только в третьей выборке, после повтора. Событий
    // нет, обработчик рассылки на них ничего не делает и не падает.
    const freshProjectId = randomUUID()
    const FRESH = 450
    for (let i = 0; i < FRESH; i++) {
      await enqueueFanouts(h.owner, [{ projectId: freshProjectId, eventId: randomUUID() }])
    }
    const fresh = sql<{ state: string; n: number }>`
      select state::text as state, count(*)::int as n from pgboss.job
      where name = ${WEBHOOK_FANOUT_QUEUE} and data->>'projectId' = ${freshProjectId}
      group by state order by state
    `
    try {
      const result = await drainSeedJobs(h.appUrl, h.appDb)
      // Повтор не остановил очередь: свежие задачи за ним seed выполнил, API они не достались.
      expect((await fresh.execute(h.owner)).rows).toEqual([{ state: 'completed', n: FRESH }])
      // Две выборки упавшей задачи — два запуска обработчика: каждая засчитанная попытка была
      // запуском. Третьей выборки в этом проходе нет: дальше задачу повторяет API, попытки у неё
      // остались.
      expect(result.failed).toBe(2)
      expect((await job.execute(h.owner)).rows).toEqual([
        { id, state: 'retry', retry_count: 1, retry_limit: 5 },
      ])
    } finally {
      await sql`
        delete from pgboss.job
        where name = ${WEBHOOK_FANOUT_QUEUE} and data->>'projectId' in (${projectId}, ${freshProjectId})
      `.execute(h.owner)
    }
  })
})
