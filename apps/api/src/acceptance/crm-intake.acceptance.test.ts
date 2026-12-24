import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  ApiKeyWithSecret,
  InboundReplayQueued,
  InboundReplayStatus,
  InboundRequestView,
  IntakeSourceSummary,
  IntakeSourceWithKey,
  RoleSummary,
} from '@alpi/shared'
import { serve } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { runSeed } from '../cli/seed.ts'
import type { DuplicateGroupView } from '../duplicates/routes.ts'
import { type Jobs, startJobs } from '../jobs/jobs.ts'
import type { MergePreview, MergeResult, UndoResult } from '../merge/contacts.ts'
import { readCredentials, type SeedCredential } from '../seed/users.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type RequestOptions,
  startApiHarness,
} from '../testing/api-harness.ts'
import { keyRequest } from '../testing/api-key.ts'
import { problemFields } from '../testing/problem.ts'
import { totp } from '../testing/totp.ts'
import { NO_TRASH_PURGERS } from '../trash/purge.ts'
import {
  type FakePerson,
  fakePerson,
  type IntakeAnswer,
  type RegistrationBody,
  type TestSource,
  testSource,
} from './intake-source.ts'

// Приёмка эпика crm-intake (тикет crm-intake/11; .scratch/crm-intake/spec.md, «Приёмка
// владельцем»): сквозной сценарий на настоящем API и обработчике фоновых задач (pg-boss: поиск
// дублей после регистрации и слияния, «провести заново») поверх embedded PostgreSQL с данными
// `pnpm seed` (runSeed, 1/20 объёма — как стенд e2e).
//
// Тестовый источник (./intake-source.ts) ведёт себя как HTTP-узел n8n: настоящий HTTP-запрос к
// API, поднятому этим тестом на 127.0.0.1, только с ключом источника. Администратор ALPI и
// ключ API — пользователи и роли seed; группа «один телефон в разной записи» экрана «Дублі» —
// готовый дубль seed (dup-phone, тикет crm-intake/10). Остальные данные — выдуманные.
//
// Шаги идут по порядку на одних данных: каждый следующий опирается на записи предыдущего.

const SLOW = 180_000
const SOURCE_NAME = 'Вебінар (тест)'
const FORM = 'Реєстрація на вебінар'
const WEBINAR = 'Вебінар «Старт» (тест)'

/** Клиент с сессией пользователя seed: запросы — к приложению этого теста. */
interface Session {
  id: string
  api(method: Method, path: string, options?: RequestOptions): Promise<Response>
}

/** Регистрация в ответе API (registrations/openapi.ts, RegistrationSchema). */
interface RegistrationView {
  id: string
  sourceId: string
  sourceName: string
  contactId: string
  dealId: string | null
  eventId: string
  createdAt: string
  view: { startedAt: string | null; finishedAt: string | null; minutes: number | null } | null
  [field: string]: unknown
}

/** Событие журнала событий (transactional outbox) с телом `data`. */
interface EventRow {
  type: string
  actor_type: string
  actor_id: string
  data: Record<string, unknown>
}

describe('приёмка crm-intake: регистрация, повтор, просмотр, дубли, слияние с откатом, перепроведение', () => {
  let h: ApiHarness
  let jobs: Jobs
  let app: ReturnType<typeof createApp>
  let server: Server
  /** Адрес API этого теста: на него шлёт тестовый источник. */
  let apiBase: string
  let admin: Session
  let projectId: string
  let pipelineId: string
  /** Этапы воронки ALPI по порядку. */
  let stages: string[]
  /** Ключ API с ролью «Керівник»: запрос по id слитого контакта (шаг 7). */
  let apiKeySecret: string

  let source: IntakeSourceSummary
  let sourceKey: string
  let n8n: TestSource
  /** Момент до первой регистрации сценария: с него «провести заново» (шаг 10). */
  let sinceStep2: string

  /** Человек шагов 2–6 (контакт А), его регистрация, контакт и сделка. */
  let personA: FakePerson
  let first: RegistrationBody
  let contactA: string
  let dealA: string
  let registrationA: string
  /** Регистрация шага 4: тот же человек, другой event_id. */
  let registrationA2: string
  /** Контакт Б шага 6: его email пришёл вместе с телефоном А. */
  let contactB: string

  /** Шаги 8–9: оставшийся контакт, слитый, их сделки и слияние. */
  let contactC: string
  let contactD: string
  let dealC: string
  let dealD: string
  let mergeCD: string
  let noteAfterMerge: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const until = (check: () => Promise<void> | void, timeout = 30_000) =>
    vi.waitFor(check, { timeout, interval: 250 })

  const eventId = (step: string) => `acceptance-${step}-${randomBytes(4).toString('hex')}`

  /** Вход пользователя seed паролем и кодом 2FA из файла учётных данных. */
  async function signIn(credential: SeedCredential): Promise<Session> {
    const browser = h.browser()
    const res = await browser.api('POST', '/auth/sign-in/email', {
      body: { email: credential.email, password: credential.password },
    })
    expect(await json(res)).toMatchObject({ twoFactorRedirect: true })
    await json(
      await browser.api('POST', '/auth/two-factor/verify-totp', {
        body: { code: totp(credential.totpSecret) },
      }),
    )
    const user = await h.owner
      .selectFrom('user')
      .select('id')
      .where('email', '=', credential.email)
      .executeTakeFirstOrThrow()
    return {
      id: user.id,
      api: (method, p, options) => browser.call(app, method, p, { project: projectId, ...options }),
    }
  }

  /** Регистрация выдуманного человека со всеми полями формы и лишним ключом (в `extra`). */
  function registrationOf(person: FakePerson, step: string): RegistrationBody {
    return {
      event_id: eventId(step),
      name: person.name,
      // 070 — код тестовых номеров: без кода страны это номер неизвестной страны (crm-intake/15).
      phone: person.phoneRaw,
      dial_code: '+380',
      email: person.email,
      form: FORM,
      webinar: WEBINAR,
      plan_name: 'Базовий',
      page_url: 'https://example.com/webinar-start?utm_source=facebook',
      referrer: 'https://example.com/',
      utm_source: 'facebook',
      utm_medium: 'cpc',
      utm_campaign: 'start-test',
      utm_term: 'vebinar',
      utm_content: 'banner-1',
      ad_id: '120200000000001',
      gclid: 'test-gclid-1',
      gbraid: 'test-gbraid-1',
      wbraid: 'test-wbraid-1',
      fbclid: 'test-fbclid-1',
      fbp: 'fb.1.1700000000000.1234567890',
      fbc: 'fb.1.1700000000000.test-fbclid-1',
      registered_at: new Date().toISOString(),
      user_agent: 'Mozilla/5.0 (X11; Linux x86_64) Test/1.0',
      telegram_answer: 'так, буду',
    }
  }

  /** Тело ответа источнику с ожидаемым кодом успеха: проверенный код — тело не ошибка. */
  function success<T>(answer: IntakeAnswer<T>, status: number): T {
    expect(answer.status, JSON.stringify(answer.body)).toBe(status)
    return answer.body as T
  }

  /** Регистрация через источник: ответ с ожидаемым кодом, тело — id регистрации, контакта, сделки. */
  async function registered(body: RegistrationBody, status = 201) {
    return success(await n8n.register(body), status)
  }

  async function registration(id: string): Promise<RegistrationView> {
    return json<RegistrationView>(await admin.api('GET', `/v1/registrations/${id}`))
  }

  async function dealRegistrations(dealId: string): Promise<RegistrationView[]> {
    return (
      await json<{ data: RegistrationView[] }>(
        await admin.api('GET', `/v1/deals/${dealId}/registrations`),
      )
    ).data
  }

  async function dealRow(id: string) {
    return h.owner
      .selectFrom('deal')
      .select([
        'title',
        'pipeline_id',
        'stage_id',
        'owner_id',
        'status',
        'primary_contact_id',
        'merged_into_id',
      ])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async function contactRow(id: string) {
    return h.owner
      .selectFrom('contact')
      .select(['merged_into_id', 'deleted_at', 'possible_duplicate', 'possible_duplicate_of'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  /** Открытые нескрытые сделки контакта в воронке ALPI. */
  async function openDealsOf(contactId: string) {
    const rows = await h.owner
      .selectFrom('deal')
      .select('id')
      .where('primary_contact_id', '=', contactId)
      .where('pipeline_id', '=', pipelineId)
      .where('status', '=', 'open')
      .where('merged_into_id', 'is', null)
      .where('deleted_at', 'is', null)
      .execute()
    return rows.map((r) => r.id)
  }

  /** События записей `ids` в журнале событий (по записи, к которой событие относится). */
  async function eventsOf(ids: readonly string[]): Promise<EventRow[]> {
    const rows = await h.owner
      .selectFrom('webhook_event')
      .select(['type', 'actor_type', 'actor_id', 'body'])
      .where('project_id', '=', projectId)
      .where('entity_id', 'in', ids)
      .orderBy('occurred_at')
      .orderBy('id')
      .execute()
    return rows.map(({ body, ...row }) => ({
      ...row,
      data: (body as { data: Record<string, unknown> }).data,
    }))
  }

  /** События типа `type`, у которых в data есть все пары `facts`. */
  async function eventsWith(type: string, facts: Record<string, string>): Promise<EventRow[]> {
    const rows = await h.owner
      .selectFrom('webhook_event')
      .select(['type', 'actor_type', 'actor_id', 'body'])
      .where('project_id', '=', projectId)
      .where('type', '=', type)
      .execute()
    return rows
      .map(({ body, ...row }) => ({
        ...row,
        data: (body as { data: Record<string, unknown> }).data,
      }))
      .filter((e) => Object.entries(facts).every(([k, v]) => e.data[k] === v))
  }

  /** Сколько контактов, сделок и регистраций в проекте, со скрытыми и удалёнными. */
  async function totals() {
    const count = async (table: 'contact' | 'deal' | 'registration') => {
      const { n } = await h.owner
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('project_id', '=', projectId)
        .executeTakeFirstOrThrow()
      return Number(n)
    }
    return {
      contacts: await count('contact'),
      deals: await count('deal'),
      registrations: await count('registration'),
    }
  }

  async function journal(): Promise<InboundRequestView[]> {
    return (
      await json<{ data: InboundRequestView[] }>(
        await admin.api('GET', `/v1/intake-sources/${source.id}/requests?limit=200`),
      )
    ).data
  }

  /** Все группы дублей контактов, видимые администратору (экран «Дублі», вкладка «Контакти»). */
  async function contactGroups(): Promise<DuplicateGroupView[]> {
    const groups: DuplicateGroupView[] = []
    let cursor: string | null = null
    do {
      const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
      const page: { data: DuplicateGroupView[]; next_cursor: string | null } = await json(
        await admin.api('GET', `/v1/duplicates?type=contact&limit=200${query}`),
      )
      groups.push(...page.data)
      cursor = page.next_cursor
    } while (cursor !== null)
    return groups
  }

  async function duplicateCount(): Promise<number> {
    const counts = await json<{ contact: number | null; deal: number | null }>(
      await admin.api('GET', '/v1/duplicates/count'),
    )
    return counts.contact ?? 0
  }

  async function addNote(contactId: string, text: string): Promise<string> {
    const note = await json<{ id: string }>(
      await admin.api('POST', `/v1/contacts/${contactId}/notes`, { body: { text } }),
      201,
    )
    return note.id
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_crm_intake_acceptance')
    const credentialsFile = path.join(
      await mkdtemp(path.join(tmpdir(), 'alpi-crm-intake-acceptance-')),
      'seed-credentials.json',
    )
    const silent = { log: () => {}, error: () => {} }
    expect(
      await runSeed(
        {
          serviceDb: h.owner,
          databaseUrl: h.appUrl,
          appDatabaseUrl: h.appUrl,
          auth: h.auth,
          authUrl: ORIGIN,
          env: { NODE_ENV: 'test' },
          credentialsFile,
          out: silent,
        },
        ['--scale', '0.05'],
      ),
    ).toBe(0)

    jobs = await startJobs({
      connectionString: h.appUrl,
      db: h.appDb,
      bulkActions: new Map(),
      trashPurgers: NO_TRASH_PURGERS,
      pollingIntervalSeconds: 0.5,
      schedule: false,
      inboundReplayRetryLimit: 0,
    })
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      inbound: { enqueueReplay: jobs.enqueueInboundReplay },
    })
    // Источник ходит к API по сети, как n8n: настоящий HTTP-сервер на свободном порту.
    server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () =>
        resolve(s as Server),
      )
    })
    apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const project = await h.owner
      .selectFrom('project')
      .select('id')
      .where('code', '=', 'alpi')
      .executeTakeFirstOrThrow()
    projectId = project.id
    const pipeline = await h.owner
      .selectFrom('pipeline')
      .select('id')
      .where('project_id', '=', projectId)
      .where('code', '=', 'alpi')
      .executeTakeFirstOrThrow()
    pipelineId = pipeline.id
    stages = (
      await h.owner
        .selectFrom('stage')
        .select('id')
        .where('pipeline_id', '=', pipelineId)
        .orderBy('position')
        .execute()
    ).map((s) => s.id)

    const credentials = await readCredentials(credentialsFile)
    const adminCredential = credentials.find((c) => c.role === 'admin')
    if (!adminCredential) throw new Error('seed без администратора')
    admin = await signIn(adminCredential)

    const roles = await json<RoleSummary[]>(await admin.api('GET', '/roles'))
    const head = roles.find((r) => r.templateKey === 'head')
    const key = await json<ApiKeyWithSecret>(
      await admin.api('POST', '/v1/api-keys', {
        body: { name: 'Автоматизація приймання (тест)', roleId: head?.id },
      }),
      201,
    )
    apiKeySecret = key.secret
  }, SLOW)

  afterAll(async () => {
    await jobs?.stop()
    if (server) {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
    await h?.stop()
  })

  it('1. администратор ALPI создаёт источник «Вебінар (тест)» с воронкой ALPI; ключ показан один раз', async () => {
    const created = await json<IntakeSourceWithKey>(
      await admin.api('POST', '/v1/intake-sources', {
        body: { name: SOURCE_NAME, pipelineId },
      }),
      201,
    )
    source = created.source
    sourceKey = created.key
    expect(source).toMatchObject({
      name: SOURCE_NAME,
      pipeline: { id: pipelineId, name: 'ALPI' },
      keyPrefix: sourceKey.slice(0, 12),
      createdBy: { id: admin.id },
      disabledAt: null,
    })
    expect(sourceKey).toMatch(/^alpi_src_/)
    // Второй раз ключ не показывается: ни в списке, ни в журнале источника.
    const listed = await admin.api('GET', '/v1/intake-sources')
    expect(listed.status).toBe(200)
    const text = await listed.text()
    expect(text).toContain(source.id)
    expect(text).not.toContain(sourceKey)
    // Администратор вписывает ключ в автоматизацию.
    n8n = testSource(apiBase, sourceKey)
  })

  it('2. источник присылает регистрацию — 201; новая сделка «<имя> · <форма>» на первом этапе без ответственного; регистрация со всеми полями; события от источника', async () => {
    sinceStep2 = new Date(Date.now() - 1_000).toISOString()
    personA = fakePerson('Олена Приймальна')
    first = registrationOf(personA, 'a1')
    const answer = await registered(first)
    expect(answer).toMatchObject({
      deal_created: true,
      contact_created: true,
      warnings: [],
    })
    contactA = answer.contact_id ?? ''
    dealA = answer.deal_id ?? ''
    registrationA = answer.registration_id ?? ''

    expect(await dealRow(dealA)).toMatchObject({
      title: `${personA.name} · ${FORM}`,
      pipeline_id: pipelineId,
      stage_id: stages[0],
      owner_id: null,
      status: 'open',
      primary_contact_id: contactA,
    })
    expect(await registration(registrationA)).toMatchObject({
      sourceId: source.id,
      sourceName: SOURCE_NAME,
      contactId: contactA,
      dealId: dealA,
      eventId: first.event_id,
      registeredAt: first.registered_at,
      name: personA.name,
      phone: personA.phone,
      phoneRaw: personA.phoneRaw,
      email: personA.email,
      form: FORM,
      webinar: WEBINAR,
      planName: 'Базовий',
      pageUrl: first.page_url,
      referrer: first.referrer,
      utmSource: 'facebook',
      utmMedium: 'cpc',
      utmCampaign: 'start-test',
      utmTerm: 'vebinar',
      utmContent: 'banner-1',
      adId: first.ad_id,
      gclid: first.gclid,
      gbraid: first.gbraid,
      wbraid: first.wbraid,
      fbclid: first.fbclid,
      fbp: first.fbp,
      fbc: first.fbc,
      userAgent: first.user_agent,
      extra: { telegram_answer: 'так, буду' },
      view: null,
    })

    const events = await eventsOf([registrationA, contactA, dealA])
    expect(events.map((e) => e.type).sort()).toEqual(
      ['contact.created', 'deal.created', 'registration.created'].sort(),
    )
    for (const e of events) {
      expect(e).toMatchObject({ actor_type: 'intake_source', actor_id: source.id })
    }
    expect(events.find((e) => e.type === 'registration.created')?.data).toMatchObject({
      registration_id: registrationA,
      contact_id: contactA,
      deal_id: dealA,
      source_id: source.id,
      deal_created: true,
      contact_created: true,
    })
  })

  it('3. тот же запрос ещё раз — 200 с теми же id; второй сделки, регистрации и событий нет; в журнале источника приём и повтор', async () => {
    const before = await totals()
    const eventsBefore = await eventsOf([registrationA, contactA, dealA])
    const again = await registered(first, 200)
    expect(again).toEqual({
      registration_id: registrationA,
      contact_id: contactA,
      deal_id: dealA,
      deal_created: false,
      contact_created: false,
      warnings: [],
    })
    expect(await totals()).toEqual(before)
    expect(await openDealsOf(contactA)).toEqual([dealA])
    expect((await dealRegistrations(dealA)).map((r) => r.id)).toEqual([registrationA])
    expect(await eventsOf([registrationA, contactA, dealA])).toEqual(eventsBefore)

    const rows = (await journal()).filter((r) => r.eventId === first.event_id)
    expect(rows.map((r) => [r.outcome, r.statusCode, r.replayOf])).toEqual([
      ['repeat', 200, null],
      ['accepted', 201, null],
    ])
    expect(rows[1]?.body).toBe(JSON.stringify(first))
  })

  it('4. регистрация того же человека с другим event_id — в ту же открытую сделку; у сделки две регистрации, новые сверху', async () => {
    const body = {
      ...registrationOf(personA, 'a2'),
      form: 'Повторна реєстрація',
      phone: personA.phone,
    }
    const answer = await registered(body)
    expect(answer).toMatchObject({
      contact_id: contactA,
      deal_id: dealA,
      deal_created: false,
      contact_created: false,
    })
    registrationA2 = answer.registration_id ?? ''
    expect(registrationA2).not.toBe(registrationA)
    expect(await openDealsOf(contactA)).toEqual([dealA])
    expect((await dealRegistrations(dealA)).map((r) => r.id)).toEqual([
      registrationA2,
      registrationA,
    ])
    // Существующей сделке приём ничего не меняет (ADR 0003).
    expect(await dealRow(dealA)).toMatchObject({ stage_id: stages[0], owner_id: null })
  })

  it('5. просмотр вебинара по тому же телефону — в регистрации «начал смотреть», «вышел», «минут просмотрено»; незнакомый телефон — matched: false, контакт не создан', async () => {
    const startedAt = new Date(Date.now() - 90 * 60_000).toISOString()
    const finishedAt = new Date(Date.now() - 20 * 60_000).toISOString()
    const viewed = success(
      await n8n.view({
        event_id: eventId('view'),
        phone: personA.phone,
        webinar: WEBINAR,
        started_at: startedAt,
        finished_at: finishedAt,
        minutes: 64,
      }),
      200,
    )
    expect(viewed).toMatchObject({ matched: true })
    const viewedRegistration = viewed.registration_id ?? ''
    expect([registrationA, registrationA2]).toContain(viewedRegistration)
    expect((await registration(viewedRegistration)).view).toMatchObject({
      startedAt,
      finishedAt,
      minutes: 64,
    })

    const stranger = fakePerson('Незнайомий Глядач')
    const before = await totals()
    const unmatched = success(
      await n8n.view({
        event_id: eventId('view-stranger'),
        phone: stranger.phone,
        webinar: WEBINAR,
        minutes: 5,
      }),
      200,
    )
    expect(unmatched).toEqual({ registration_id: null, matched: false })
    expect(await totals()).toEqual(before)
    const strangerPhones = await h.owner
      .selectFrom('contact_phone')
      .select('contact_id')
      .where('phone', '=', stranger.phone)
      .execute()
    expect(strangerPhones).toEqual([])
    expect((await journal()).find((r) => r.outcome === 'unmatched')).toBeDefined()
  })

  it(
    '6. регистрация с телефоном А и email Б — у А с пометкой «возможный дубль»; пара на экране «Дублі», счётчик в шапке вырос',
    async () => {
      const personB = fakePerson('Богдана Подвійна')
      const answerB = await registered(registrationOf(personB, 'b1'))
      contactB = answerB.contact_id ?? ''
      expect(contactB).not.toBe(contactA)
      // У Б свои телефон и email: сам по себе он дублей не даёт, счётчик от него не меняется.
      const countBefore = await duplicateCount()
      expect((await contactGroups()).some((g) => g.recordIds.includes(contactB))).toBe(false)

      const mixed = await registered({
        ...registrationOf(personA, 'a3'),
        phone: personA.phone,
        email: personB.email,
      })
      expect(mixed).toMatchObject({
        contact_id: contactA,
        deal_id: dealA,
        deal_created: false,
        contact_created: false,
      })
      expect(await contactRow(contactA)).toMatchObject({
        possible_duplicate: true,
        possible_duplicate_of: contactB,
      })

      await until(async () => {
        const group = (await contactGroups()).find(
          (g) => g.recordIds.includes(contactA) && g.recordIds.includes(contactB),
        )
        expect(group?.reasons).toContain('mark')
      })
      await until(async () => expect(await duplicateCount()).toBeGreaterThan(countBefore))
    },
    SLOW,
  )

  it(
    '7. «Дублі»: группа из двух контактов с одним телефоном объединена — сделки, регистрации и заметки второго у оставшегося; ключом API по id слитого — 404 CONTACT_MERGED; событие contact.merged',
    async () => {
      const group = (await contactGroups()).find(
        (g) => g.recordIds.length === 2 && g.reasons.length === 1 && g.reasons[0] === 'phone',
      )
      expect(group, 'в seed нет группы dup-phone').toBeDefined()
      const [survivor = '', merged = ''] = group?.recordIds ?? []
      const records = group?.records as { id: string; phones: string[] }[]
      expect(records.map((r) => r.phones)).toEqual([records[0]?.phones, records[0]?.phones])

      // У второго контакта появляются регистрация (по его email — источник без телефона),
      // сделка этой регистрации и заметка.
      const { email } = await h.owner
        .selectFrom('contact_email')
        .select('email')
        .where('contact_id', '=', merged)
        .where('is_primary', '=', true)
        .executeTakeFirstOrThrow()
      const byEmail = await registered({
        event_id: eventId('dup-phone'),
        email,
        form: FORM,
        webinar: WEBINAR,
      })
      expect(byEmail).toMatchObject({ contact_id: merged, deal_created: true })
      const movedDeal = byEmail.deal_id ?? ''
      const movedRegistration = byEmail.registration_id ?? ''
      const movedNote = await addNote(merged, 'Просила передзвонити після вебінару (тест).')

      const preview = await json<MergePreview>(
        await admin.api('POST', `/v1/contacts/${survivor}/merge/preview`, {
          body: { merge_contact_id: merged },
        }),
      )
      expect(preview).toMatchObject({ deals: 1, notes: 1, mergeableDeals: [] })
      const result = await json<MergeResult>(
        await admin.api('POST', `/v1/contacts/${survivor}/merge`, {
          body: { merge_contact_id: merged },
        }),
      )
      expect(result.merge).toMatchObject({ survivorId: survivor, mergedId: merged, undoneAt: null })

      expect(await dealRow(movedDeal)).toMatchObject({ primary_contact_id: survivor })
      expect(await registration(movedRegistration)).toMatchObject({ contactId: survivor })
      const note = await h.owner
        .selectFrom('note')
        .select('contact_id')
        .where('id', '=', movedNote)
        .executeTakeFirstOrThrow()
      expect(note.contact_id).toBe(survivor)
      expect(await contactRow(merged)).toMatchObject({ merged_into_id: survivor })

      const hidden = await keyRequest(app, apiKeySecret, 'GET', `/v1/contacts/${merged}`)
      expect(hidden.status).toBe(404)
      expect(problemFields(await hidden.json(), 404)).toMatchObject({
        code: 'CONTACT_MERGED',
        details: { merged_into_id: survivor },
      })
      expect(
        await eventsWith('contact.merged', { contact_id: survivor, merged_contact_id: merged }),
      ).toHaveLength(1)
      // Объединённой группы на экране больше нет.
      await until(async () =>
        expect((await contactGroups()).some((g) => g.recordIds.includes(merged))).toBe(false),
      )
    },
    SLOW,
  )

  it(
    '8. два контакта с открытыми сделками в одной воронке — окно предлагает объединить и сделки; с выбранной парой у контакта одна открытая сделка; события deal.merged и contact.merged',
    async () => {
      const c = await registered(registrationOf(fakePerson('Христина Основна'), 'c1'))
      const d = await registered(registrationOf(fakePerson('Дарина Друга'), 'd1'))
      contactC = c.contact_id ?? ''
      dealC = c.deal_id ?? ''
      contactD = d.contact_id ?? ''
      dealD = d.deal_id ?? ''
      expect(await openDealsOf(contactC)).toEqual([dealC])
      expect(await openDealsOf(contactD)).toEqual([dealD])

      const preview = await json<MergePreview>(
        await admin.api('POST', `/v1/contacts/${contactC}/merge/preview`, {
          body: { merge_contact_id: contactD },
        }),
      )
      expect(preview.mergeableDeals).toEqual([
        {
          pipeline: { id: pipelineId, name: 'ALPI' },
          survivorDeals: [expect.objectContaining({ id: dealC })],
          mergedDeals: [expect.objectContaining({ id: dealD })],
        },
      ])

      const result = await json<MergeResult>(
        await admin.api('POST', `/v1/contacts/${contactC}/merge`, {
          body: {
            merge_contact_id: contactD,
            deal_pairs: [{ keep_deal_id: dealC, merge_deal_id: dealD }],
          },
        }),
      )
      mergeCD = result.merge.id
      expect(await openDealsOf(contactC)).toEqual([dealC])
      expect(await dealRow(dealD)).toMatchObject({ merged_into_id: dealC })
      expect(await contactRow(contactD)).toMatchObject({ merged_into_id: contactC })
      expect(
        await eventsWith('deal.merged', { deal_id: dealC, merged_deal_id: dealD }),
      ).toHaveLength(1)
      expect(
        await eventsWith('contact.merged', { contact_id: contactC, merged_contact_id: contactD }),
      ).toHaveLength(1)
    },
    SLOW,
  )

  it(
    "9. заметка оставшемуся и «Скасувати об'єднання» шага 8 — оба контакта и обе сделки вернулись, заметка у оставшегося; события deal.unmerged и contact.unmerged",
    async () => {
      noteAfterMerge = await addNote(contactC, "Додано після об'єднання (тест).")
      const undone = await json<UndoResult>(await admin.api('POST', `/v1/merges/${mergeCD}/undo`))
      expect(undone.merge).toMatchObject({ id: mergeCD, undoneAt: expect.any(String) })

      expect(await contactRow(contactD)).toMatchObject({ merged_into_id: null, deleted_at: null })
      expect(await dealRow(dealD)).toMatchObject({
        merged_into_id: null,
        status: 'open',
        primary_contact_id: contactD,
      })
      expect(await openDealsOf(contactC)).toEqual([dealC])
      expect(await openDealsOf(contactD)).toEqual([dealD])
      expect((await admin.api('GET', `/v1/contacts/${contactD}`)).status).toBe(200)
      expect((await admin.api('GET', `/v1/deals/${dealD}`)).status).toBe(200)
      const note = await h.owner
        .selectFrom('note')
        .select('contact_id')
        .where('id', '=', noteAfterMerge)
        .executeTakeFirstOrThrow()
      expect(note.contact_id).toBe(contactC)
      expect(
        await eventsWith('deal.unmerged', { deal_id: dealC, merged_deal_id: dealD }),
      ).toHaveLength(1)
      expect(
        await eventsWith('contact.unmerged', { contact_id: contactC, merged_contact_id: contactD }),
      ).toHaveLength(1)
    },
    SLOW,
  )

  it(
    '10. администратор «провести заново вхідні з моменту» до шага 2 — регистраций, сделок и контактов не прибавилось; в журнале строки «проведено заново»',
    async () => {
      const before = await totals()
      const originals = (await journal()).filter(
        (r) => r.replayOf === null && r.receivedAt >= sinceStep2,
      )
      expect(originals.length).toBeGreaterThan(0)

      const queued = await json<InboundReplayQueued>(
        await admin.api('POST', '/v1/inbound/replay', { body: { since: sinceStep2 } }),
        202,
      )
      expect(queued.since).toBe(sinceStep2)
      await until(async () => {
        const status = await json<InboundReplayStatus>(await admin.api('GET', '/v1/inbound/replay'))
        expect(status.latest).toMatchObject({ since: sinceStep2, failed: false })
        expect(status.latest?.finishedAt).not.toBeNull()
      }, 60_000)

      expect(await totals()).toEqual(before)
      const replayed = (await journal()).filter((r) => r.replayOf !== null)
      expect(replayed.map((r) => r.replayOf).sort()).toEqual(originals.map((r) => r.id).sort())
      for (const row of replayed) expect(['repeat', 'unmatched']).toContain(row.outcome)
      expect(await openDealsOf(contactA)).toEqual([dealA])
    },
    SLOW,
  )

  it('11. источник отключён — следующий запрос получает 401', async () => {
    await json(await admin.api('POST', `/v1/intake-sources/${source.id}/disable`))
    const before = await totals()
    const answer = await n8n.register(registrationOf(fakePerson('Після Вимкнення'), 'off'))
    expect(answer.status).toBe(401)
    expect(problemFields(answer.body, 401)).toMatchObject({ code: 'INTAKE_KEY_INVALID' })
    expect(await totals()).toEqual(before)
  })
})
