import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  ApiKeyWithSecret,
  NextTaskState,
  RoleSummary,
  WebhookEndpointWithSecret,
} from '@alpi/shared'
import { serve } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkActionRegistry } from '../bulk/registry.ts'
import type { BulkJobDetails, BulkJobSummary } from '../bulk/routes.ts'
import { runSeed } from '../cli/seed.ts'
import type { BoardDeal, DealsPage } from '../deals/board.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { TRANSFER_DEALS_ACTION, transferDeals } from '../deals/transfer.ts'
import type { WebhookDeliveryOptions } from '../events/deliver.ts'
import { type Jobs, startJobs } from '../jobs/jobs.ts'
import { sendTaskReminders } from '../notifications/reminders.ts'
import type {
  NotificationSettings,
  NotificationsPage,
  NotificationView,
} from '../notifications/routes.ts'
import { readCredentials, type SeedCredential } from '../seed/users.ts'
import { STARTER_TASK_TYPES } from '../task-types/starter.ts'
import type { TaskTypeSummary } from '../task-types/task-types.ts'
import { TASK_BULK_REGISTRY } from '../tasks/bulk.ts'
import type { TaskView } from '../tasks/store.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type RequestOptions,
  startApiHarness,
} from '../testing/api-harness.ts'
import { totp } from '../testing/totp.ts'
import { NO_TRASH_PURGERS } from '../trash/purge.ts'
import type { TrashPage } from '../trash/routes.ts'
import { type KeyAnswer, startTestWebhook, type TestWebhook } from './history-automation.ts'
import { type KeyTask, type TaskAutomation, taskAutomation } from './task-automation.ts'
import {
  addDays,
  addMonths,
  localDate,
  localTime,
  minutesBetween,
  mondayOf,
  zonedInstant,
} from './task-clock.ts'

// Приёмка эпика crm-tasks (тикет crm-tasks/13; .scratch/crm-tasks/spec.md, «Приёмка владельцем»):
// сквозной сценарий на настоящем API и обработчике фоновых задач (pg-boss: рассылка и доставка
// событий) поверх embedded PostgreSQL с данными `pnpm seed` (runSeed, 1/20 объёма — как стенд
// e2e). Напоминания (шаг 8) — функция фоновой задачи `task-reminders` (sendTaskReminders) с
// подменённым временем: без реального ожидания минут до начала задачи.
//
// Тестовая автоматизация (./task-automation.ts) ведёт себя как n8n: настоящий HTTP-запрос к API,
// поднятому этим тестом на 127.0.0.1, только с ключом API; тестовый вебхук (startTestWebhook
// приёмки crm-history) — HTTP-сервер этого теста, проверяет подпись каждого события.
//
// Кто есть кто (пользователи, команды и роли — из seed):
// - администратор — шаг 1, ключ API и вебхук;
// - «менеджер» — менеджер команды 1 seed с ролью «Менеджер» (охват задач и сделок «свои»): шаги
//   2–8 и 10. Метки сделок seed случайны, поэтому менеджер выбирается среди seed.manager02…05
//   так, чтобы у его сделок были все четыре метки и просроченная сделка с одной открытой задачей
//   с началом не позже послезавтра (это и есть её просроченная задача): после её выполнения
//   ближайшей станет задача, которую шаг 3 ставит на послезавтра. «Передати»
//   шага 6 он делает сам: ответственным можно назначить любого действующего участника проекта,
//   как в Pipedrive (тикет crm-tasks/14), а переданные задачи уходят из его охвата «свои»;
// - получатель передачи — другой менеджер команды 1 с ролью «Менеджер».
//
// Шаги идут по порядку на одних данных: каждый следующий опирается на записи предыдущего. Сделки
// шагов 2 и 5 менеджер создаёт сам (выдуманные названия с меткой прогона); остальные — сделки
// seed. Все данные, кроме пользователей, воронок и сделок seed, — выдуманные.

const SLOW = 240_000
const TAG = `Задачі-${randomBytes(3).toString('hex')}`
const KEY_NAME = 'Автоматизація задач (тест)'
/** События задач, на которые подписан тестовый вебхук. */
const SUBSCRIBED = ['task.created', 'task.updated', 'task.completed'] as const
/** Менеджеры команды 1 seed с ролью «Менеджер» (seed.manager01 — тимлид команды). */
const TEAM_MANAGERS = ['02', '03', '04', '05'].map((n) => `seed.manager${n}@example.com`)
const MINUTE = 60_000

/** Клиент с сессией пользователя seed: запросы — к приложению этого теста. */
interface Session {
  id: string
  api(method: Method, path: string, options?: RequestOptions): Promise<Response>
}

/** Сделки менеджера seed, которые сценарий берёт по их метке. */
interface SeedDeals {
  none: BoardDeal
  future: BoardDeal
  today: BoardDeal
  overdue: BoardDeal
  /** Единственная открытая задача просроченной сделки с началом не позже послезавтра. */
  overdueTask: TaskView
}

/** Задача с датой; у задачи без даты (тикет crm-tasks/16) пусты и начало, и конец. */
type DatedTask = TaskView & { startDate: string; endDate: string }
const isDated = (t: TaskView): t is DatedTask => t.startDate !== null && t.endDate !== null
function dated(t: TaskView): DatedTask {
  if (!isDated(t)) throw new Error(`у задачи ${t.id} нет даты`)
  return t
}

describe('приёмка crm-tasks: задачи от карточки до колокольчика и ключа API', () => {
  let h: ApiHarness
  let jobs: Jobs
  let app: ReturnType<typeof createApp>
  let server: Server
  /** Адрес API этого теста: на него шлёт тестовая автоматизация. */
  let apiBase: string
  let webhook: TestWebhook
  let admin: Session
  let manager: Session
  /** Получатель «Передати» шага 6. */
  let recipient: Session
  let projectId: string
  let pipelineId: string
  /** Сегодня в часовом поясе проекта (на начало прогона). */
  let today: string
  let types: TaskTypeSummary[]
  let seedDeals: SeedDeals

  /** Шаг 2: сделка менеджера и задача к ней. */
  let focusDeal: string
  let focusTask: TaskView
  /** Шаг 6: три выполненные и две переданные задачи менеджера. */
  let completedIds: string[]
  let transferredIds: string[]

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Тело ответа автоматизации с ожидаемым кодом успеха. */
  function success<T>(answer: KeyAnswer<T>, status = 200): T {
    expect(answer.status, JSON.stringify(answer.body)).toBe(status)
    return answer.body as T
  }

  async function problem(
    res: Response,
    status: number,
  ): Promise<{ code: string; details?: unknown }> {
    return json<{ code: string; details?: unknown }>(res, status)
  }

  const until = (check: () => Promise<void> | void, timeout = 60_000) =>
    vi.waitFor(check, { timeout, interval: 250 })

  /** Массовое действие: выполняет очередь, как в приложении; итог — с журналом ошибок. */
  async function bulk(who: Session, action: string, ids: string[], params = {}) {
    const body = { action, selection: { ids }, params }
    const { id } = await json<BulkJobSummary>(await who.api('POST', '/v1/bulk-jobs', { body }), 202)
    let job: BulkJobDetails | undefined
    await until(async () => {
      job = await json<BulkJobDetails>(await who.api('GET', `/v1/bulk-jobs/${id}`))
      expect(job.status).toBe('done')
    })
    return job as BulkJobDetails
  }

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
    return {
      id: await userId(credential.email),
      api: (method, p, options) => browser.call(app, method, p, { project: projectId, ...options }),
    }
  }

  async function userId(email: string): Promise<string> {
    const user = await h.owner
      .selectFrom('user')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow()
    return user.id
  }

  const typeId = (name: string): string => {
    const found = types.find((t) => t.name === name)
    if (!found) throw new Error(`нет типа задачи «${name}»`)
    return found.id
  }

  /** Все сделки выдачи `GET /v1/deals?<query>` глазами `who` (все страницы). */
  async function deals(who: Session, query: Record<string, string>): Promise<BoardDeal[]> {
    const items: BoardDeal[] = []
    let cursor: string | null = null
    do {
      const params = new URLSearchParams({ limit: '200', ...query })
      if (cursor !== null) params.set('cursor', cursor)
      const page: DealsPage = await json(await who.api('GET', `/v1/deals?${params}`))
      items.push(...page.data)
      cursor = page.next_cursor
    } while (cursor !== null)
    return items
  }

  /** Условие фильтра «Наступна задача» = `state`. */
  const nextTaskIs = (state: NextTaskState) =>
    JSON.stringify({ and: [{ field: 'nextTask', op: 'eq', value: state }] })

  /** Метка сделки `dealId` на канбане её воронки глазами `who`. */
  async function kanbanLabel(who: Session, dealId: string): Promise<NextTaskState | null> {
    const deal = (await deals(who, { view: 'kanban', pipeline: pipelineId, owner: 'me' })).find(
      (d) => d.id === dealId,
    )
    if (!deal) throw new Error(`сделки ${dealId} нет на канбане`)
    return deal.nextTask?.state ?? null
  }

  /**
   * Все задачи `GET /v1/tasks?<query>` глазами `who` (все страницы). Без `done` в `query` —
   * открытые (`done=false`), как шлёт экран «Задачі» без «Показати виконані»: у API умолчания
   * нет, без `done` он отдаёт все задачи (тикет crm-filters/39).
   */
  async function tasks(who: Session, query: Record<string, string> = {}): Promise<TaskView[]> {
    const items: TaskView[] = []
    let cursor: string | null = null
    do {
      const params = new URLSearchParams({ limit: '200', done: 'false', ...query })
      if (cursor !== null) params.set('cursor', cursor)
      const page: { data: TaskView[]; next_cursor: string | null } = await json(
        await who.api('GET', `/v1/tasks?${params}`),
      )
      items.push(...page.data)
      cursor = page.next_cursor
    } while (cursor !== null)
    return items
  }

  /** «Фокус» карточки сделки: её невыполненные задачи (как клиент, timeline-api.ts). */
  const focusOf = (who: Session, dealId: string) => tasks(who, { deal: dealId, done: 'false' })

  async function notifications(who: Session): Promise<NotificationView[]> {
    return (await json<NotificationsPage>(await who.api('GET', '/v1/notifications?limit=100'))).data
  }

  /** Напоминания колокольчика `who` о задаче `taskId`. */
  async function remindersOf(who: Session, taskId: string): Promise<NotificationView[]> {
    return (await notifications(who)).filter(
      (n) => n.kind === 'task_reminder' && n.task?.id === taskId,
    )
  }

  /** Новая сделка менеджера с выдуманным контактом. */
  async function newDeal(who: Session, title: string): Promise<string> {
    const deal = await json<{ id: string }>(
      await who.api('POST', '/v1/deals', {
        body: {
          title: `${TAG}: ${title}`,
          pipelineId,
          contact: { firstName: 'Клієнт', lastName: `Задачний ${TAG}` },
        },
      }),
      201,
    )
    return deal.id
  }

  /**
   * Сделки менеджера `ownerId` воронки ALPI (её канбан смотрит шаг 3) с каждой из четырёх меток
   * глазами администратора; null — какой-то метки нет или у каждой просроченной сделки есть ещё
   * одна задача не позже послезавтра: шаг 3 ставит задачу на послезавтра и ждёт, что ближайшей
   * станет она.
   */
  async function seedDealsOf(ownerId: string): Promise<SeedDeals | null> {
    const of = async (state: NextTaskState) =>
      deals(admin, { pipeline: pipelineId, owner: ownerId, filter: nextTaskIs(state) })
    const [none, future, todayDeals, overdue] = await Promise.all([
      of('none'),
      of('future'),
      of('today'),
      of('overdue'),
    ])
    // «Сегодня» — задача на день или со временем не раньше чем через 20 минут: метка не
    // станет «просрочено», пока сценарий дойдёт до шага 3.
    const soon = new Date(Date.now() + 20 * MINUTE)
    const todayDeal = todayDeals.find(
      (d) =>
        d.nextTask?.startTime === null ||
        (localDate(soon) === today && (d.nextTask?.startTime ?? '') >= localTime(soon)),
    )
    if (!none[0] || !future[0] || !todayDeal) return null
    for (const deal of overdue) {
      const open = await tasks(admin, { deal: deal.id })
      const near = open.filter(isDated).filter((t) => t.startDate <= addDays(today, 2))
      const only = near[0]
      if (near.length === 1 && only && only.ownerId === ownerId) {
        return {
          none: none[0],
          future: future[0],
          today: todayDeal,
          overdue: deal,
          overdueTask: only,
        }
      }
    }
    return null
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_crm_tasks_acceptance')
    const credentialsFile = path.join(
      await mkdtemp(path.join(tmpdir(), 'alpi-crm-tasks-acceptance-')),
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

    // Реестр массовых действий — как в index.ts.
    const bulkActions: BulkActionRegistry = new Map([
      [TRANSFER_DEALS_ACTION, transferDeals],
      ...DEAL_BULK_REGISTRY,
      ...TASK_BULK_REGISTRY,
    ])
    // Приёмник событий — http на 127.0.0.1: разрешено, как WEBHOOK_ALLOW_INSECURE_URLS=1 в тестах.
    const webhooks: WebhookDeliveryOptions = {
      secretKey: randomBytes(32),
      allowInsecureUrls: true,
      timeoutMs: 5_000,
    }
    // Без расписаний: напоминания шаг 8 вызывает сам, с подменённым временем.
    jobs = await startJobs({
      connectionString: h.appUrl,
      db: h.appDb,
      bulkActions,
      trashPurgers: NO_TRASH_PURGERS,
      pollingIntervalSeconds: 0.5,
      schedule: false,
      webhooks,
      webhookQueue: { retryLimit: 2, retryDelay: 1, retryBackoff: false, expireInSeconds: 30 },
    })
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      bulk: { actions: bulkActions, enqueue: jobs.enqueueBulk },
      webhooks,
    })
    // Автоматизация ходит к API по сети, как n8n: настоящий HTTP-сервер на свободном порту.
    server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () =>
        resolve(s as Server),
      )
    })
    apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    webhook = await startTestWebhook()

    projectId = (
      await h.owner
        .selectFrom('project')
        .select('id')
        .where('code', '=', 'alpi')
        .executeTakeFirstOrThrow()
    ).id
    pipelineId = (
      await h.owner
        .selectFrom('pipeline')
        .select('id')
        .where('project_id', '=', projectId)
        .where('code', '=', 'alpi')
        .executeTakeFirstOrThrow()
    ).id
    today = localDate(new Date())

    const credentials = await readCredentials(credentialsFile)
    const byEmail = (email: string) => {
      const found = credentials.find((c) => c.email === email)
      if (!found) throw new Error(`в seed нет пользователя ${email}`)
      return found
    }
    const adminCredential = credentials.find((c) => c.role === 'admin')
    if (!adminCredential) throw new Error('seed без администратора')
    admin = await signIn(adminCredential)
    types = await json<TaskTypeSummary[]>(await admin.api('GET', '/v1/task-types'))

    // Менеджер сценария — первый из команды 1, у чьих сделок есть все четыре метки.
    let chosen: string | undefined
    for (const email of TEAM_MANAGERS) {
      expect(byEmail(email).role).toBe('manager')
      const found = await seedDealsOf(await userId(email))
      if (found) {
        chosen = email
        seedDeals = found
        break
      }
    }
    if (!chosen) throw new Error('ни у одного менеджера команды 1 нет сделок со всеми метками')
    const other = TEAM_MANAGERS.find((email) => email !== chosen) ?? ''
    manager = await signIn(byEmail(chosen))
    recipient = await signIn(byEmail(other))
  }, SLOW)

  afterAll(async () => {
    await jobs?.stop()
    if (server) {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
    await webhook?.close()
    await h?.stop()
  })

  it('1. администратор: 22 стартовых типа; добавить, переставить, заархивировать тип; удалить задачу и восстановить из «Кошика»', async () => {
    // Стартовый набор — 22 типа со значками, по порядку списка владельца (spec, «Стартовые типы»).
    expect(types).toHaveLength(22)
    expect(types.map((t) => ({ name: t.name, icon: t.icon }))).toEqual(
      STARTER_TASK_TYPES.map((t) => ({ name: t.name, icon: t.icon })),
    )
    expect(types.every((t) => t.archivedAt === null)).toBe(true)

    const added = await json<TaskTypeSummary>(
      await admin.api('POST', '/v1/task-types', { body: { name: `Тест ${TAG}`, icon: 'call' } }),
      201,
    )
    const all = await json<TaskTypeSummary[]>(
      await admin.api('GET', '/v1/task-types?archived=true'),
    )
    expect(all.at(-1)?.id).toBe(added.id)
    // Перенос нового типа на первое место: порядок — все типы проекта, с архивными.
    const order = [added.id, ...all.filter((t) => t.id !== added.id).map((t) => t.id)]
    const reordered = await json<TaskTypeSummary[]>(
      await admin.api('PUT', '/v1/task-types/order', { body: { ids: order } }),
    )
    expect(reordered.map((t) => t.id)).toEqual(order)

    const archived = await json<TaskTypeSummary>(
      await admin.api('PATCH', `/v1/task-types/${added.id}`, { body: { archived: true } }),
    )
    expect(archived.archivedAt).not.toBeNull()
    const active = await json<TaskTypeSummary[]>(await admin.api('GET', '/v1/task-types'))
    expect(active.map((t) => t.id)).toEqual(types.map((t) => t.id))
    // Архивный тип форма не предлагает: новая задача с ним — 422.
    expect(
      (
        await problem(
          await admin.api('POST', '/v1/tasks', {
            body: { typeId: added.id, subject: `${TAG}: архівний тип`, startDate: today },
          }),
          422,
        )
      ).code,
    ).toBe('TASK_TYPE_ARCHIVED')

    // Удалить задачу из «Фокуса» сделки seed другой команды и восстановить её в «Кошику».
    const other = (await tasks(admin, { owner: await userId('seed.manager07@example.com') })).find(
      (t) => t.dealId !== null,
    )
    if (!other?.dealId) throw new Error('у seed.manager07 нет открытой задачи по сделке')
    expect(await admin.api('DELETE', `/v1/tasks/${other.id}`).then((r) => r.status)).toBe(204)
    expect((await problem(await admin.api('GET', `/v1/tasks/${other.id}`), 404)).code).toBe(
      'TASK_NOT_FOUND',
    )
    expect((await focusOf(admin, other.dealId)).map((t) => t.id)).not.toContain(other.id)
    const trash = await json<TrashPage>(await admin.api('GET', '/v1/trash?type=task&limit=200'))
    expect(trash.data.find((i) => i.id === other.id)).toMatchObject({
      type: 'task',
      title: other.subject,
    })
    await json<TaskView>(await admin.api('POST', `/v1/tasks/${other.id}/restore`))
    expect((await focusOf(admin, other.dealId)).map((t) => t.id)).toContain(other.id)
    const after = await json<TrashPage>(await admin.api('GET', '/v1/trash?type=task&limit=200'))
    expect(after.data.some((i) => i.id === other.id)).toBe(false)
  })

  it('2. менеджер создаёт задачу к сделке: «Звонок 📞», тема, завтра 10:00–10:30, важность высокая; она в «Фокусе»', async () => {
    focusDeal = await newDeal(manager, 'угода з дзвінком')
    const tomorrow = addDays(today, 1)
    focusTask = await json<TaskView>(
      await manager.api('POST', '/v1/tasks', {
        body: {
          typeId: typeId('Звонок 📞'),
          subject: `${TAG}: дзвінок клієнту`,
          startDate: tomorrow,
          startTime: '10:00',
          endDate: tomorrow,
          endTime: '10:30',
          priority: 'high',
          busy: 'busy',
          ownerId: manager.id,
          dealId: focusDeal,
        },
      }),
      201,
    )
    expect(focusTask).toMatchObject({
      typeId: typeId('Звонок 📞'),
      startDate: tomorrow,
      startTime: '10:00',
      endTime: '10:30',
      priority: 'high',
      ownerId: manager.id,
      dealId: focusDeal,
      doneAt: null,
    })
    expect((await focusOf(manager, focusDeal)).map((t) => t.id)).toEqual([focusTask.id])
    // Календарь дня ответственного справа от формы: его задачи на выбранный день.
    const day = await tasks(manager, {
      owner: manager.id,
      from: tomorrow,
      to: tomorrow,
      done: 'all',
    })
    expect(day.map((t) => t.id)).toContain(focusTask.id)
  })

  it('3. канбан: метки none, future, today, overdue; «виконано» у просроченной → задача на послезавтра → future', async () => {
    expect(await kanbanLabel(manager, focusDeal)).toBe('future')
    expect(await kanbanLabel(manager, seedDeals.none.id)).toBe('none')
    expect(await kanbanLabel(manager, seedDeals.future.id)).toBe('future')
    expect(await kanbanLabel(manager, seedDeals.today.id)).toBe('today')
    expect(await kanbanLabel(manager, seedDeals.overdue.id)).toBe('overdue')

    // Клик по красной метке — ближайшая задача сделки.
    const board = await deals(manager, { view: 'kanban', pipeline: pipelineId, owner: 'me' })
    const overdue = board.find((d) => d.id === seedDeals.overdue.id)
    expect(overdue?.nextTask).toMatchObject({ state: 'overdue', taskId: seedDeals.overdueTask.id })

    const done = await json<TaskView>(
      await manager.api('POST', `/v1/tasks/${seedDeals.overdueTask.id}/complete`, {
        body: { result: 'completed' },
      }),
    )
    expect(done.doneAt).not.toBeNull()
    // Окно «Запланувати наступну задачу»: та же сделка, послезавтра.
    const dayAfter = addDays(today, 2)
    const next = await json<TaskView>(
      await manager.api('POST', '/v1/tasks', {
        body: {
          typeId: typeId('Передзвонити'),
          subject: `${TAG}: наступна задача`,
          startDate: dayAfter,
          startTime: '11:00',
          endDate: dayAfter,
          endTime: '11:30',
          ownerId: manager.id,
          dealId: seedDeals.overdue.id,
        },
      }),
      201,
    )
    expect(await kanbanLabel(manager, seedDeals.overdue.id)).toBe('future')
    const relabelled = (
      await deals(manager, { view: 'kanban', pipeline: pipelineId, owner: 'me' })
    ).find((d) => d.id === seedDeals.overdue.id)
    expect(relabelled?.nextTask).toMatchObject({ taskId: next.id, startDate: dayAfter })
  })

  it('4. список сделок: сортировка и фильтр «Наступна задача»', async () => {
    const order: NextTaskState[] = ['overdue', 'today', 'future']
    const sorted = await deals(manager, { owner: 'me', sort: 'nextTask:asc' })
    // Без ближайшей даты («немає задач» и «є задача без дати») — в конце, между собой вперемешку.
    const ranks = sorted.map((d) => {
      const rank = order.indexOf(d.nextTask?.state ?? 'none')
      return rank === -1 ? order.length : rank
    })
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b))
    expect(['none', 'undated']).toContain(sorted.at(-1)?.nextTask?.state)

    const overdue = await deals(manager, { owner: 'me', filter: nextTaskIs('overdue') })
    expect(overdue.every((d) => d.nextTask?.state === 'overdue')).toBe(true)
    // Просроченная сделка шага 3 после «виконано» и новой задачи в фильтр не попадает.
    expect(overdue.map((d) => d.id)).not.toContain(seedDeals.overdue.id)
    const none = await deals(manager, { owner: 'me', filter: nextTaskIs('none') })
    expect(none.map((d) => d.id)).toContain(seedDeals.none.id)
    expect(none.map((d) => d.id)).not.toContain(focusDeal)
  })

  it('5. выигрыш сделки → задача типа «Задача» через 3 месяца', async () => {
    const dealId = await newDeal(manager, 'виграна угода')
    // Выигрыш в воронке ALPI требует обязательных полей этапов: экран открывает форму их
    // заполнения (тикет crm-fields/04). Здесь менеджер «заполняет» их значениями выигранной
    // сделки seed той же воронки.
    const missing = await problem(
      await manager.api('POST', `/v1/deals/${dealId}/win`, { body: {} }),
      422,
    )
    expect(missing.code).toBe('STAGE_REQUIREMENTS_MISSING')
    const codes = (missing.details as { fields: string[] }).fields
    const sample = (await deals(admin, { pipeline: pipelineId, status: 'won' })).find((d) =>
      codes.every((code) => d.custom[code] !== undefined && d.custom[code] !== null),
    )
    if (!sample) throw new Error('нет выигранной сделки seed со всеми обязательными полями')
    const custom = Object.fromEntries(codes.map((code) => [code, sample.custom[code]]))
    const won = await json<{ status: string; wonAt: string | null }>(
      await manager.api('POST', `/v1/deals/${dealId}/win`, { body: { custom } }),
    )
    expect(won.status).toBe('won')
    // Подсказка «задача через 3 місяці»: первый действующий тип со значком «task» — «Задача».
    const hintType = types.find((t) => t.icon === 'task')
    expect(hintType?.name).toBe('Задача')
    const wonOn = won.wonAt === null ? today : localDate(new Date(won.wonAt))
    const startDate = addMonths(wonOn, 3)
    const task = await json<TaskView>(
      await manager.api('POST', '/v1/tasks', {
        body: {
          typeId: hintType?.id,
          subject: null,
          startDate,
          startTime: null,
          endDate: startDate,
          endTime: null,
          ownerId: manager.id,
          dealId,
        },
      }),
      201,
    )
    expect(task).toMatchObject({
      typeId: hintType?.id,
      subject: 'Задача',
      startDate,
      startTime: null,
    })
    expect((await focusOf(manager, dealId)).map((t) => t.id)).toEqual([task.id])
    // У выигранной сделки метки нет.
    const [deal] = (await deals(manager, { owner: 'me', status: 'won' })).filter(
      (d) => d.id === dealId,
    )
    expect(deal?.nextTask).toBeNull()
  })

  it('6. экран «Задачі»: быстрые фильтры; массово «Виконано» трёх и «Передати» двух задач', async () => {
    const todo = await tasks(manager)
    expect(todo.length).toBeGreaterThan(0)
    expect(todo.every((t) => t.doneAt === null && t.ownerId === manager.id)).toBe(true)

    const todays = await tasks(manager, { period: 'today' })
    expect(todays.map(dated).every((t) => t.startDate <= today && t.endDate >= today)).toBe(true)
    expect(todays.map((t) => t.id)).toEqual(
      todo
        .filter(isDated)
        .filter((t) => t.startDate <= today && t.endDate >= today)
        .map((t) => t.id),
    )
    // «Прострочено» — открытая задача, чей конец прошёл (без времени — со следующего дня после
    // даты конца). Конец задачи может наступить между запросом и проверкой, поэтому ответ
    // сверяется с отбором из «Список справ» на моменты до и после запроса.
    const overdueAt = (at: Date) =>
      todo
        .filter(isDated)
        .filter((t) => {
          const time = t.endTime ?? t.startTime
          return time === null
            ? t.endDate < localDate(at)
            : zonedInstant(t.endDate, time).getTime() < at.getTime()
        })
        .map((t) => t.id)
    const before = new Date()
    const overdue = (await tasks(manager, { overdue: 'true' })).map((t) => t.id)
    const after = new Date()
    for (const id of overdueAt(before)) expect(overdue).toContain(id)
    for (const id of overdue) expect(overdueAt(after)).toContain(id)
    const nextMonday = addDays(mondayOf(today), 7)
    const nextWeek = await tasks(manager, { period: 'next_week' })
    expect(nextWeek.map((t) => t.id)).toEqual(
      todo
        .filter(isDated)
        .filter((t) => t.startDate <= addDays(nextMonday, 6) && t.endDate >= nextMonday)
        .map((t) => t.id),
    )
    const calls = await tasks(manager, { type: typeId('Звонок 📞') })
    expect(calls.map((t) => t.id)).toContain(focusTask.id)
    expect(calls.every((t) => t.typeId === typeId('Звонок 📞'))).toBe(true)
    expect((await tasks(manager, { owner: manager.id })).map((t) => t.id)).toEqual(
      todo.map((t) => t.id),
    )

    // Пять задач менеджера, не связанных со сделками шагов 2–5 и 9.
    const reserved = new Set([focusDeal, seedDeals.none.id, seedDeals.overdue.id])
    const free = todo.filter((t) => t.dealId === null || !reserved.has(t.dealId))
    expect(free.length).toBeGreaterThanOrEqual(5)
    completedIds = free.slice(0, 3).map((t) => t.id)
    transferredIds = free.slice(3, 5).map((t) => t.id)

    expect(await bulk(manager, 'tasks.complete', completedIds)).toMatchObject({
      processed: 3,
      failed: 0,
    })
    const doneNow = await tasks(manager, { done: 'true' })
    for (const id of completedIds) expect(doneNow.map((t) => t.id)).toContain(id)

    // «Передати» — сам менеджер с охватом «свои»: ответственным можно поставить любого
    // действующего участника проекта (тикет crm-tasks/14).
    expect(
      await bulk(manager, 'tasks.assign', transferredIds, { ownerId: recipient.id }),
    ).toMatchObject({ processed: 2, failed: 0 })
    const theirs = await tasks(recipient)
    for (const id of transferredIds) expect(theirs.map((t) => t.id)).toContain(id)
    // Переданные задачи ушли из охвата менеджера: в списке их нет, карточка — 404.
    const mine = (await tasks(manager, { done: 'all' })).map((t) => t.id)
    for (const id of transferredIds) {
      expect(mine).not.toContain(id)
      expect((await manager.api('GET', `/v1/tasks/${id}`)).status).toBe(404)
    }
  })

  it('7. календарь: перенос задачи на 15:00 — время изменилось, длительность та же', async () => {
    const before = dated(
      await json<TaskView>(await manager.api('GET', `/v1/tasks/${focusTask.id}`)),
    )
    const duration = minutesBetween(
      { date: before.startDate, time: before.startTime ?? '00:00' },
      { date: before.endDate, time: before.endTime ?? '00:00' },
    )
    expect(duration).toBe(30)
    // Клиент шлёт все четыре поля периода (components/task-calendar/task-move.ts).
    const moved = dated(
      await json<TaskView>(
        await manager.api('PATCH', `/v1/tasks/${focusTask.id}`, {
          body: {
            startDate: before.startDate,
            startTime: '15:00',
            endDate: before.endDate,
            endTime: '15:30',
          },
        }),
      ),
    )
    expect(moved).toMatchObject({
      startDate: before.startDate,
      startTime: '15:00',
      endTime: '15:30',
    })
    expect(
      minutesBetween(
        { date: moved.startDate, time: moved.startTime ?? '00:00' },
        { date: moved.endDate, time: moved.endTime ?? '00:00' },
      ),
    ).toBe(duration)
    const week = await tasks(manager, {
      from: mondayOf(moved.startDate),
      to: addDays(mondayOf(moved.startDate), 6),
      done: 'all',
    })
    expect(week.find((t) => t.id === focusTask.id)).toMatchObject({ startTime: '15:00' })
    focusTask = moved
  })

  it('8. напоминание за 15 минут — один раз; после смены настройки на 5 минут — за 5; получатель видит «вам передали 2 задачі»', async () => {
    expect(
      await json<NotificationSettings>(await manager.api('GET', '/v1/notifications/settings')),
    ).toEqual({
      reminderMinutes: 15,
      morningHour: 9,
    })
    const start = zonedInstant(dated(focusTask).startDate, focusTask.startTime ?? '')
    const at = (minutes: number) => new Date(start.getTime() + minutes * MINUTE)

    // Задача task-reminders раз в минуту — здесь с подменённым временем.
    await sendTaskReminders(h.appDb, at(-16))
    expect(await remindersOf(manager, focusTask.id)).toHaveLength(0)
    for (const minutes of [-15, -14, -10, -1, 0]) await sendTaskReminders(h.appDb, at(minutes))
    const reminders = await remindersOf(manager, focusTask.id)
    expect(reminders).toHaveLength(1)
    expect(reminders[0]?.taskStartAt).toBe(start.toISOString())

    expect(
      await json<NotificationSettings>(
        await manager.api('PUT', '/v1/notifications/settings', { body: { reminderMinutes: 5 } }),
      ),
    ).toEqual({ reminderMinutes: 5, morningHour: 9 })
    const tomorrow = addDays(today, 1)
    const later = await json<TaskView>(
      await manager.api('POST', '/v1/tasks', {
        body: {
          typeId: typeId('Передзвонити'),
          subject: `${TAG}: нагадування за 5 хвилин`,
          startDate: tomorrow,
          startTime: '17:00',
          endDate: tomorrow,
          endTime: '17:15',
          ownerId: manager.id,
        },
      }),
      201,
    )
    const laterStart = zonedInstant(tomorrow, '17:00')
    for (const minutes of [-15, -10, -6]) {
      await sendTaskReminders(h.appDb, new Date(laterStart.getTime() + minutes * MINUTE))
    }
    expect(await remindersOf(manager, later.id)).toHaveLength(0)
    for (const minutes of [-5, -4]) {
      await sendTaskReminders(h.appDb, new Date(laterStart.getTime() + minutes * MINUTE))
    }
    expect(await remindersOf(manager, later.id)).toHaveLength(1)

    // Передача шага 6 — одним уведомлением «вам передали 2 задачі» от менеджера.
    const assigned = (await notifications(recipient)).filter((n) => n.kind === 'task_assigned')
    expect(assigned).toHaveLength(1)
    expect(assigned[0]).toMatchObject({
      count: 2,
      task: null,
      actor: { type: 'user', id: manager.id },
    })
  })

  it(
    '9. ключом API: создать, изменить, закрыть задачу — вебхук получил task.created, task.updated, task.completed; метка сделки пересчиталась',
    async () => {
      // Администратор создаёт тестовый вебхук и вписывает его секрет подписи в автоматизацию.
      const endpoint = await json<WebhookEndpointWithSecret>(
        await admin.api('POST', '/v1/webhook-endpoints', {
          body: { url: webhook.url, description: 'Задачі (тест)', eventTypes: [...SUBSCRIBED] },
        }),
        201,
      )
      webhook.configure(endpoint.secret)
      // Ключ с ролью «Керівник» (охват задач «все»): ключ с «свои» не видит ни одной задачи.
      const roles = await json<RoleSummary[]>(await admin.api('GET', '/roles'))
      const head = roles.find((r) => r.templateKey === 'head')
      const created = await json<ApiKeyWithSecret>(
        await admin.api('POST', '/v1/api-keys', { body: { name: KEY_NAME, roleId: head?.id } }),
        201,
      )
      const n8n: TaskAutomation = taskAutomation(apiBase, created.secret)

      const dealId = seedDeals.none.id
      expect(await kanbanLabel(manager, dealId)).toBe('none')
      const tomorrow = addDays(today, 1)
      const task: KeyTask = success(
        await n8n.createTask({
          typeId: typeId("Зв'язатися"),
          subject: `${TAG}: задача автоматизації`,
          startDate: tomorrow,
          startTime: '12:00',
          endDate: tomorrow,
          endTime: '12:30',
          ownerId: manager.id,
          dealId,
        }),
        201,
      )
      expect(task.createdByApiKeyId).toBe(created.key.id)
      expect(await kanbanLabel(manager, dealId)).toBe('future')

      const updated = success(
        // Задача на день сегодня: метка «сегодня» до конца дня, от времени прогона не зависит.
        await n8n.updateTask(task.id, {
          startDate: today,
          startTime: null,
          endDate: today,
          endTime: null,
        }),
      )
      expect(updated).toMatchObject({ startDate: today, startTime: null })
      expect(await kanbanLabel(manager, dealId)).toBe('today')

      const closed = success(await n8n.completeTask(task.id, 'connected'))
      expect(closed).toMatchObject({ result: 'connected' })
      expect(closed.doneAt).not.toBeNull()
      expect(await kanbanLabel(manager, dealId)).toBe('none')

      await until(() => {
        const received = webhook.events.filter((e) => e.data.task_id === task.id)
        expect(received.map((e) => e.type)).toEqual([...SUBSCRIBED])
        for (const event of received) {
          expect(event.data).toMatchObject({
            deal_id: dealId,
            owner_id: manager.id,
            actor: { type: 'api_key', id: created.key.id },
          })
        }
      })
      expect(webhook.rejected()).toBe(0)
    },
    SLOW,
  )

  it('10. менеджер с охватом «свои»: чужих задач нет в списке и календаре; прямой запрос — 404; массовое действие с чужой — 403', async () => {
    // Чужая задача — открытая задача другого менеджера команды, взятая глазами администратора
    // (не из шагов выше: шаг 10 проверяет охват сам по себе).
    const foreignTask = (await tasks(admin, { owner: recipient.id }))
      .filter(isDated)
      .find((t) => !transferredIds?.includes(t.id))
    if (!foreignTask) throw new Error('у другого менеджера нет открытой задачи')
    const foreign = foreignTask.id

    const list = await tasks(manager, { done: 'all' })
    expect(list.length).toBeGreaterThan(0)
    expect(list.filter((t) => t.ownerId !== manager.id)).toEqual([])
    expect(list.map((t) => t.id)).not.toContain(foreign)

    // Календарь — период чужой задачи: администратор видит в нём задачи других менеджеров.
    const from = foreignTask.startDate
    const to = foreignTask.endDate
    const everyone = await tasks(admin, { from, to, done: 'all' })
    expect(everyone.map((t) => t.id)).toContain(foreign)
    const calendar = await tasks(manager, { from, to, done: 'all' })
    expect(calendar.filter((t) => t.ownerId !== manager.id)).toEqual([])
    expect(calendar.map((t) => t.id)).not.toContain(foreign)

    expect((await problem(await manager.api('GET', `/v1/tasks/${foreign}`), 404)).code).toBe(
      'TASK_NOT_FOUND',
    )
    const own = list.find((t) => t.doneAt === null)
    if (!own) throw new Error('у менеджера нет открытой задачи')
    // Массовое действие чужую задачу не меняет и её темы не называет; своя выполнена.
    const { errors } = await bulk(manager, 'tasks.complete', [own.id, foreign])
    expect(errors.map((e) => [e.recordId, e.code, e.title])).toEqual([
      [foreign, 'OUT_OF_SCOPE', null],
    ])
    const doneAt = async (who: Session, id: string) =>
      (await json<TaskView>(await who.api('GET', `/v1/tasks/${id}`))).doneAt
    expect(await doneAt(manager, own.id)).not.toBeNull()
    expect(await doneAt(admin, foreign)).toBeNull()
  })
})
