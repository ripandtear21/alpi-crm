import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ApiKeyWithSecret, RoleSummary } from '@alpi/shared'
import { serve } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { runPipedriveFiltersCli } from '../cli/pipedrive-filters.ts'
import { runSeed } from '../cli/seed.ts'
import { pipedriveExport } from '../pipedrive-filters/fixtures.ts'
import type { ImportReport } from '../pipedrive-filters/import.ts'
import { readCredentials, type SeedCredential } from '../seed/users.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type RequestOptions,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { totp } from '../testing/totp.ts'
import {
  type FilterAutomation,
  type FilterEntity,
  filterAutomation,
  type KeyFilter,
  type KeyRecord,
} from './filter-automation.ts'
import type { KeyAnswer } from './history-automation.ts'
import { addDays, addMonths, localDate, mondayOf, zonedInstant } from './task-clock.ts'

// Приёмка эпика crm-filters (тикет crm-filters/11; .scratch/crm-filters/spec.md, «Приёмка
// владельцем»): сквозной сценарий на настоящем API поверх embedded PostgreSQL с данными
// `pnpm seed` (runSeed, 1/20 объёма — как стенд e2e).
//
// Тестовая автоматизация (./filter-automation.ts) ведёт себя как n8n: настоящий HTTP-запрос к
// API, поднятому этим тестом на 127.0.0.1, только с ключом API. Пользователи, команды, воронки,
// сделки, задачи, регистрации, сохранённые и стартовые фильтры — из seed; сценарий ничего не
// готовит руками (Done when, пункт 4), кроме своих сделок с меткой прогона `TAG` там, где шагу
// нужен заранее известный набор (шаги 3, 6, 7).
//
// Ожидаемые наборы тест считает сам — прямо по таблицам базы служебной ролью (`h.owner`), своими
// словами, а не построителем фильтров API: «не в корзине, не слита, не в архиве», «нет
// невыполненной задачи», «есть регистрация с UTM facebook» и т. д. «Сегодня», неделя и «N днів
// тому» — по поясу проекта seed (Europe/Kyiv), как велит ADR 0007.
//
// Люди сценария (seed/plan.ts): seed.manager01 — тимлид команды 1 (право «общие фильтры», охват
// «команда»), seed.manager02 — менеджер команды 1 (охват «свои», без «общих фильтров»),
// seed.manager07 — менеджер команды 2. Шаги идут по порядку на одних данных.
// Номера шагов — номера тикета 11 (раздел «Что сделать»), не spec.md.

const SLOW = 240_000
const DAY = 86_400_000
const TAG = `Фільтри-${randomBytes(3).toString('hex')}`
const TEAM_LEAD = 'seed.manager01@example.com'
const MANAGER = 'seed.manager02@example.com'
const OTHER_TEAM_MANAGER = 'seed.manager07@example.com'
const KEY_NAME = 'Автоматизація фільтрів (тест)'
const PLAIN_KEY_NAME = 'Автоматизація без загальних фільтрів (тест)'

/** Стартовые фильтры проекта (packages/shared/src/saved-filters/builtin.ts). */
type BuiltinKey = 'open_without_tasks' | 'lost' | 'stale' | 'older_than_3_months'

/** Сделка выдачи `/v1/deals` (deals/board.ts, BoardDeal) — поля, которые смотрит сценарий. */
interface Deal {
  id: string
  title: string
  stageId: string
  status: 'open' | 'won' | 'lost'
  ownerId: string | null
  amount: number
  createdAt: string
  updatedAt: string
  rottenSince: string | null
}

interface Page<T> {
  data: T[]
  next_cursor: string | null
}

interface Task {
  id: string
  typeId: string
  dealId: string | null
}

/** Сделка проекта в базе — то, из чего тест сам считает ожидаемые наборы. */
interface DealRow {
  id: string
  title: string
  status: string
  stageId: string
  ownerId: string | null
  contactId: string
  createdAt: Date
  archived: boolean
}

/** Клиент с сессией пользователя seed: запросы — к приложению этого теста. */
interface Session {
  id: string
  api(method: Method, path: string, options?: RequestOptions): Promise<Response>
  call(target: Target, method: Method, path: string, options?: RequestOptions): Promise<Response>
}

const sorted = (ids: Iterable<string>) => [...ids].sort()
const filterParam = (conditions: unknown) => encodeURIComponent(JSON.stringify(conditions))

describe('приёмка crm-filters: меню «Фільтр», канбан, условия, фильтры задач, контактов и организаций, ключ API, перенос', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let server: Server
  let apiBase: string
  let credentialsFile: string
  let admin: Session
  let teamLead: Session
  let manager: Session
  let otherTeamManager: Session
  let projectId: string
  let pipelineId: string
  /** Этапы воронки ALPI: название → id. */
  let stages: Map<string, string>
  let team1: string
  let team1Members: string[]
  let builtin: Record<BuiltinKey, string>
  /** Тип задачи «Передзвонити» проекта ALPI. */
  let callbackType: string
  let today: string

  /** Шаг 3: личный фильтр менеджера. */
  let managerFilter: KeyFilter
  /** Шаг 10: ключ «как n8n» с охватом «все» и «общими фильтрами» и ключ без них. */
  let n8n: FilterAutomation
  let plainKey: FilterAutomation

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Тело ответа автоматизации с ожидаемым кодом. */
  function success<T>(answer: KeyAnswer<T>, status = 200): T {
    expect(answer.status, JSON.stringify(answer.body)).toBe(status)
    return answer.body as T
  }

  async function problemCode(res: Response, status: number): Promise<string> {
    return (await json<{ code: string }>(res, status)).code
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
    const user = await h.owner
      .selectFrom('user')
      .select('id')
      .where('email', '=', credential.email)
      .executeTakeFirstOrThrow()
    return {
      id: user.id,
      api: (method, p, options) => browser.call(app, method, p, { project: projectId, ...options }),
      call: (target, method, p, options) =>
        browser.call(target, method, p, { project: projectId, ...options }),
    }
  }

  /** Все записи списка `path` (`/v1/deals?…`) глазами `who` — по курсору. */
  async function all<T extends { id: string }>(who: Session, pathAndQuery: string): Promise<T[]> {
    const items: T[] = []
    let cursor: string | null = null
    const glue = pathAndQuery.includes('?') ? '&' : '?'
    do {
      const next: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
      const page: Page<T> = await json(
        await who.api('GET', `${pathAndQuery}${glue}limit=200${next}`),
      )
      items.push(...page.data)
      cursor = page.next_cursor
    } while (cursor !== null)
    return items
  }

  const dealIds = async (who: Session, query: string) =>
    sorted((await all<Deal>(who, `/v1/deals?${query}`)).map((d) => d.id))

  // ---- Ожидания по базе ------------------------------------------------------------------------

  /** Сделки ALPI, которые видны в списках: не в корзине и не слиты (deals/board.ts, dealsWhere). */
  async function dealRows(): Promise<DealRow[]> {
    const rows = await h.owner
      .selectFrom('deal')
      .select([
        'id',
        'title',
        'status',
        'stage_id',
        'owner_id',
        'primary_contact_id',
        'created_at',
        'archived_at',
      ])
      .where('project_id', '=', projectId)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .execute()
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      stageId: r.stage_id,
      ownerId: r.owner_id,
      contactId: r.primary_contact_id ?? '',
      createdAt: new Date(r.created_at),
      archived: r.archived_at !== null,
    }))
  }

  /** Сделки, видные в списке без условия по архиву: не в архиве. */
  const listed = async () => (await dealRows()).filter((d) => !d.archived)

  /** Охват «свои» (deals/scope.ts): свои сделки и общая очередь. */
  const ownScope = (who: Session) => (d: DealRow) => d.ownerId === who.id || d.ownerId === null

  /** Сделки с невыполненной задачей не в корзине — у них «Наступна задача» не пуста. */
  async function dealsWithOpenTasks(): Promise<Set<string>> {
    const rows = await h.owner
      .selectFrom('task')
      .select('deal_id')
      .where('project_id', '=', projectId)
      .where('deleted_at', 'is', null)
      .where('done_at', 'is', null)
      .where('deal_id', 'is not', null)
      .execute()
    return new Set(rows.map((r) => r.deal_id as string))
  }

  const ilikeStart = (text: string, prefix: string) =>
    text.toLocaleLowerCase('uk').startsWith(prefix.toLocaleLowerCase('uk'))
  const ilikeContains = (text: string, part: string) =>
    text.toLocaleLowerCase('uk').includes(part.toLocaleLowerCase('uk'))

  /** Новая сделка `title` с новым выдуманным контактом от имени `who`; этап — по названию. */
  async function createDeal(who: Session, title: string, stage?: string): Promise<Deal> {
    return json<Deal>(
      await who.api('POST', '/v1/deals', {
        body: {
          title,
          pipelineId,
          ...(stage ? { stageId: stageId(stage) } : {}),
          contact: { firstName: 'Вигаданий', lastName: `Клієнт ${randomBytes(2).toString('hex')}` },
        },
      }),
      201,
    )
  }

  const stageId = (name: string) => {
    const id = stages.get(name)
    if (!id) throw new Error(`в воронке ALPI нет этапа «${name}»`)
    return id
  }

  /** Задача «Передзвонити» сделки на завтра от имени `who`. */
  async function createTask(who: Session, dealId: string): Promise<Task> {
    return json<Task>(
      await who.api('POST', '/v1/tasks', {
        body: {
          typeId: callbackType,
          subject: `${TAG}: передзвонити`,
          startDate: addDays(today, 1),
          dealId,
        },
      }),
      201,
    )
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_crm_filters_acceptance')
    const dir = await mkdtemp(path.join(tmpdir(), 'alpi-crm-filters-acceptance-'))
    credentialsFile = path.join(dir, 'seed-credentials.json')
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

    const storage = path.join(dir, 'storage')
    await mkdir(storage)
    app = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(storage) })
    // Автоматизация ходит к API по сети, как n8n: настоящий HTTP-сервер на свободном порту.
    server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () =>
        resolve(s as Server),
      )
    })
    apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    projectId = (
      await h.owner
        .selectFrom('project')
        .select('id')
        .where('code', '=', 'alpi')
        .executeTakeFirstOrThrow()
    ).id
    const pipeline = await h.owner
      .selectFrom('pipeline')
      .select('id')
      .where('project_id', '=', projectId)
      .where('code', '=', 'alpi')
      .executeTakeFirstOrThrow()
    pipelineId = pipeline.id
    const stageRows = await h.owner
      .selectFrom('stage')
      .select(['id', 'name'])
      .where('pipeline_id', '=', pipelineId)
      .where('deleted_at', 'is', null)
      .execute()
    stages = new Map(stageRows.map((s) => [s.name, s.id]))
    const teams = await h.owner
      .selectFrom('team')
      .select(['id', 'name'])
      .where('project_id', '=', projectId)
      .execute()
    const teamId = (name: string) => {
      const found = teams.find((t) => t.name === name)
      if (!found) throw new Error(`в seed нет команды «${name}»`)
      return found.id
    }
    team1 = teamId('Команда 1')
    team1Members = (
      await h.owner
        .selectFrom('project_member')
        .select('user_id')
        .where('project_id', '=', projectId)
        .where('team_id', '=', team1)
        .execute()
    ).map((m) => m.user_id)
    const starters = await h.owner
      .selectFrom('saved_filter')
      .select(['id', 'builtin_key'])
      .where('project_id', '=', projectId)
      .where('builtin_key', 'is not', null)
      .execute()
    builtin = Object.fromEntries(starters.map((s) => [s.builtin_key, s.id])) as Record<
      BuiltinKey,
      string
    >
    callbackType = (
      await h.owner
        .selectFrom('task_type')
        .select('id')
        .where('project_id', '=', projectId)
        .where('name', '=', 'Передзвонити')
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
    expect(byEmail(TEAM_LEAD).role).toBe('teamlead')
    expect(byEmail(MANAGER).role).toBe('manager')
    expect(byEmail(OTHER_TEAM_MANAGER).role).toBe('manager')
    teamLead = await signIn(byEmail(TEAM_LEAD))
    manager = await signIn(byEmail(MANAGER))
    otherTeamManager = await signIn(byEmail(OTHER_TEAM_MANAGER))
    expect(team1Members).toContain(teamLead.id)
    expect(team1Members).toContain(manager.id)
    expect(team1Members).not.toContain(otherTeamManager.id)
  }, SLOW)

  afterAll(async () => {
    vi.useRealTimers()
    if (server) {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
    await h?.stop()
  })

  it('1. менеджер: список без фильтра — все статусы, счётчик равен числу сделок; четыре стартовых фильтра и поиск в меню', async () => {
    const shown = await all<Deal>(manager, '/v1/deals?status=any')
    const expected = (await listed()).filter(ownScope(manager))
    expect(sorted(shown.map((d) => d.id))).toEqual(sorted(expected.map((d) => d.id)))
    expect(new Set(shown.map((d) => d.status))).toEqual(new Set(['open', 'won', 'lost']))
    const count = await json<{ count: number; approximate: boolean }>(
      await manager.api('GET', '/v1/deals/count?status=any'),
    )
    expect(count).toMatchObject({ count: shown.length, approximate: false })

    expect(Object.keys(builtin).sort()).toEqual(
      ['lost', 'older_than_3_months', 'open_without_tasks', 'stale'].sort(),
    )
    const menu = await json<KeyFilter[]>(await manager.api('GET', '/v1/filters?type=deals'))
    for (const id of Object.values(builtin)) expect(menu.map((f) => f.id)).toContain(id)
    // Поиск меню — по части названия без учёта регистра.
    const found = await json<KeyFilter[]>(
      await manager.api('GET', `/v1/filters?type=deals&q=${encodeURIComponent('застоя')}`),
    )
    expect(found.map((f) => f.id)).toContain(builtin.stale)
    expect(found.every((f) => ilikeContains(f.name, 'застоя'))).toBe(true)
  })

  it('2. «Власники → Я» — только свои сделки; команда — сделки её участников; команда в «Обране»', async () => {
    const mine = await all<Deal>(
      manager,
      `/v1/deals?status=any&filter=${filterParam({ and: [{ field: 'owner', op: 'eq', value: 'me' }] })}`,
    )
    expect(mine.length).toBeGreaterThan(0)
    expect(mine.every((d) => d.ownerId === manager.id)).toBe(true)
    expect(sorted(mine.map((d) => d.id))).toEqual(
      sorted((await listed()).filter((d) => d.ownerId === manager.id).map((d) => d.id)),
    )

    // Тимлид (охват «команда») выбирает свою команду — сделки всех её участников.
    const team = `filter=${filterParam({ and: [{ field: 'owner', op: 'in_team', value: team1 }] })}`
    const ofTeam = await dealIds(teamLead, `status=any&${team}`)
    const expectedTeam = (await listed()).filter(
      (d) => d.ownerId !== null && team1Members.includes(d.ownerId),
    )
    expect(new Set(expectedTeam.map((d) => d.ownerId)).size).toBeGreaterThan(1)
    expect(ofTeam).toEqual(sorted(expectedTeam.map((d) => d.id)))
    // Менеджер с охватом «свои» той же командой видит только свои сделки команды.
    expect(await dealIds(manager, `status=any&${team}`)).toEqual(sorted(mine.map((d) => d.id)))

    // Звёздочка у команды — она в «Обране» менеджера.
    expect((await manager.api('PUT', `/v1/filter-favorites/teams/${team1}`)).status).toBe(204)
    const favorites = await json<{ teams: { id: string; name: string }[] }>(
      await manager.api('GET', '/v1/filter-favorites?type=deals'),
    )
    expect(favorites.teams.map((t) => t.id)).toContain(team1)
  })

  it('3. новый личный фильтр: «Створено — цей тиждень» І («починається з „Тест“» АБО «не містить „VIP“») І «Наступна задача — порожньо»', async () => {
    const tagged = {
      test: await createDeal(manager, `Тест ${TAG} перший`),
      testVip: await createDeal(manager, `Тест ${TAG} VIP`),
      vip: await createDeal(manager, `Угода ${TAG} VIP`),
      plain: await createDeal(manager, `Угода ${TAG} звичайна`),
      withTask: await createDeal(manager, `Тест ${TAG} із задачею`),
      lastWeek: await createDeal(manager, `Тест ${TAG} минулого тижня`),
    }
    await createTask(manager, tagged.withTask.id)
    const weekStart = zonedInstant(mondayOf(today), '00:00')
    await h.owner
      .updateTable('deal')
      .set({ created_at: new Date(weekStart.getTime() - 12 * 3_600_000) })
      .where('id', '=', tagged.lastWeek.id)
      .execute()

    const conditions = {
      and: [
        { field: 'createdAt', op: 'eq', value: { relative: 'this_week' } },
        {
          or: [
            { field: 'title', op: 'starts_with', value: 'Тест' },
            { field: 'title', op: 'not_contains', value: 'VIP' },
          ],
        },
        { field: 'nextTaskDate', op: 'empty' },
      ],
    }
    managerFilter = await json<KeyFilter>(
      await manager.api('POST', '/v1/filters', {
        body: { type: 'deals', name: `Тест і не VIP ${TAG}`, visibility: 'personal', conditions },
      }),
      201,
    )
    expect(managerFilter).toMatchObject({ visibility: 'personal', ownerId: manager.id })

    const withTasks = await dealsWithOpenTasks()
    const expected = (await listed())
      .filter(ownScope(manager))
      .filter(
        (d) =>
          d.createdAt >= weekStart &&
          (ilikeStart(d.title, 'Тест') || !ilikeContains(d.title, 'VIP')) &&
          !withTasks.has(d.id),
      )
    const shown = await dealIds(manager, `status=any&filter_id=${managerFilter.id}`)
    expect(shown).toEqual(sorted(expected.map((d) => d.id)))
    const ofTag = Object.values(tagged).map((d) => d.id)
    expect(shown.filter((id) => ofTag.includes(id))).toEqual(
      sorted([tagged.test.id, tagged.testVip.id, tagged.plain.id]),
    )

    // Фильтр — в «Фільтри» меню; звёздочка — во «Обране».
    const menu = await json<KeyFilter[]>(await manager.api('GET', '/v1/filters?type=deals'))
    expect(menu.map((f) => f.id)).toContain(managerFilter.id)
    expect((await manager.api('PUT', `/v1/filters/${managerFilter.id}/favorite`)).status).toBe(204)
    const favorites = await json<{ filters: { id: string }[] }>(
      await manager.api('GET', '/v1/filter-favorites?type=deals'),
    )
    expect(favorites.filters.map((f) => f.id)).toContain(managerFilter.id)
  })

  it('4. канбан: по умолчанию открытые; «Показати закриті угоди» — все; «Статус = Програно» — проигранные; сортировка; удалённой нет нигде', async () => {
    // Этап, где в seed есть открытые, выигранные и проигранные сделки.
    const rows = await listed()
    const stageOf = [...stages.values()].find((id) => {
      const statuses = new Set(rows.filter((d) => d.stageId === id).map((d) => d.status))
      return statuses.has('open') && statuses.has('won') && statuses.has('lost')
    })
    if (!stageOf) throw new Error('в seed нет этапа ALPI с открытыми, выигранными и проигранными')
    const column = `view=kanban&pipeline=${pipelineId}&stage=${stageOf}`
    const inStage = (status?: string) =>
      sorted(
        rows
          .filter((d) => d.stageId === stageOf && (status === undefined || d.status === status))
          .map((d) => d.id),
      )

    expect(await dealIds(admin, column)).toEqual(inStage('open'))
    const closedToo = await all<Deal>(admin, `/v1/deals?${column}&status=any`)
    expect(sorted(closedToo.map((d) => d.id))).toEqual(inStage())
    const lost = `filter=${filterParam({ and: [{ field: 'status', op: 'eq', value: 'lost' }] })}`
    expect(await dealIds(admin, `${column}&${lost}`)).toEqual(inStage('lost'))
    // Счётчик колонки меняется вместе с выбором.
    const aggregates = async (query: string) => {
      const body = await json<{ stages: { stageId: string; count: number }[] }>(
        await admin.api('GET', `/v1/pipelines/${pipelineId}/aggregates?${query}`),
      )
      return body.stages.find((s) => s.stageId === stageOf)?.count ?? 0
    }
    expect(await aggregates('')).toBe(inStage('open').length)
    expect(await aggregates('status=any')).toBe(inStage().length)
    expect(await aggregates(lost)).toBe(inStage('lost').length)

    // «Сортувати за»: по умолчанию «Створено», новые сверху; «Сума» в обе стороны.
    const settings = await json<{ dealKanbanSort: { column: string; direction: string } }>(
      await manager.api('GET', '/v1/view-settings'),
    )
    expect(settings.dealKanbanSort).toEqual({ column: 'createdAt', direction: 'desc' })
    const created = (
      await all<Deal>(admin, `/v1/deals?${column}&status=any&sort=createdAt:desc`)
    ).map((d) => Date.parse(d.createdAt))
    expect(created).toEqual([...created].sort((a, b) => b - a))
    const amounts = async (direction: 'asc' | 'desc') =>
      (await all<Deal>(admin, `/v1/deals?${column}&status=any&sort=amount:${direction}`)).map(
        (d) => d.amount,
      )
    const up = await amounts('asc')
    expect(up).toEqual([...up].sort((a, b) => a - b))
    const down = await amounts('desc')
    expect(down).toEqual([...down].sort((a, b) => b - a))

    // Сделка в корзине — ни в списке, ни на канбане, ни с каким фильтром.
    const removed = closedToo.find((d) => d.status === 'lost')
    if (!removed) throw new Error('нет проигранной сделки на этапе')
    expect((await admin.api('DELETE', `/v1/deals/${removed.id}`)).status).toBe(204)
    for (const query of [
      'status=any&archived=any',
      `${column}`,
      `${column}&status=any`,
      `${column}&${lost}`,
      `status=any&archived=any&${lost}`,
      `filter_id=${builtin.lost}`,
      `status=any&archived=any&filter=${filterParam({ and: [{ field: 'title', op: 'eq', value: removed.title }] })}`,
    ]) {
      expect(await dealIds(admin, query), query).not.toContain(removed.id)
    }
  })

  it('5. стартовый «Усі відкриті без задач»: открытые без невыполненных задач; менеджер без права — 403, тимлид с правом — 200', async () => {
    const withTasks = await dealsWithOpenTasks()
    const expected = (await listed()).filter((d) => d.status === 'open' && !withTasks.has(d.id))
    expect(expected.length).toBeGreaterThan(0)
    const starterDeals = await all<Deal & { nextTask: { state: string } | null }>(
      admin,
      `/v1/deals?filter_id=${builtin.open_without_tasks}`,
    )
    expect(sorted(starterDeals.map((d) => d.id))).toEqual(sorted(expected.map((d) => d.id)))
    // У каждой — жёлтая метка «нет задач» (spec.md, «Приёмка владельцем», шаг 6).
    expect(starterDeals.filter((d) => d.nextTask?.state !== 'none')).toEqual([])

    const original = await json<KeyFilter>(
      await admin.api('GET', `/v1/filters/${builtin.open_without_tasks}`),
    )
    expect(original).toMatchObject({ visibility: 'project', ownerId: null, apiKeyId: null })
    const changed = {
      name: `Відкриті без задач (${TAG})`,
      conditions: {
        and: [
          ...(original.conditions as { and: unknown[] }).and,
          { field: 'amount', op: 'gt', value: 0 },
        ],
      },
    }
    expect(
      await problemCode(
        await manager.api('PATCH', `/v1/filters/${original.id}`, { body: changed }),
        403,
      ),
    ).toBe('PERMISSION_DENIED')
    const byLead = await json<KeyFilter>(
      await teamLead.api('PATCH', `/v1/filters/${original.id}`, { body: changed }),
    )
    expect(byLead).toMatchObject({ name: changed.name, conditions: changed.conditions })
    // Администратор возвращает как было: стартовый нужен следующим шагам.
    await json(
      await admin.api('PATCH', `/v1/filters/${original.id}`, {
        body: { name: original.name, conditions: original.conditions },
      }),
    )
  })

  it('6. условия задач, регистраций, товара, контакта, истории этапов и относительных дат; «сьогодні» у полуночи по Киеву', async () => {
    const rows = await listed()
    const check = async (label: string, condition: unknown, expected: DealRow[]) => {
      expect(expected.length, `${label}: в seed нет ни одной подходящей сделки`).toBeGreaterThan(0)
      expect(
        await dealIds(admin, `status=any&filter=${filterParam({ and: [condition] })}`),
        label,
      ).toEqual(sorted(expected.map((d) => d.id)))
    }

    // «Дата останньої задачі — до 7 днів тому»: последняя выполненная задача раньше дня 7 дней назад.
    const done = await h.owner
      .selectFrom('task')
      .select(['deal_id', 'done_at'])
      .where('project_id', '=', projectId)
      .where('deleted_at', 'is', null)
      .where('done_at', 'is not', null)
      .where('deal_id', 'is not', null)
      .execute()
    const lastDone = new Map<string, number>()
    for (const t of done) {
      const at = new Date(t.done_at as Date).getTime()
      lastDone.set(t.deal_id as string, Math.max(lastDone.get(t.deal_id as string) ?? 0, at))
    }
    const sevenDaysAgo = zonedInstant(addDays(today, -7), '00:00').getTime()
    await check(
      '«Дата останньої задачі — до 7 днів тому»',
      { field: 'lastTaskDate', op: 'lt', value: { relative: 'days_ago', n: 7 } },
      rows.filter((d) => (lastDone.get(d.id) ?? Number.POSITIVE_INFINITY) < sevenDaysAgo),
    )

    // «UTM Source дорівнює facebook» — есть регистрация с таким UTM.
    const facebook = await h.owner
      .selectFrom('registration')
      .select(['deal_id', 'utm_source'])
      .where('project_id', '=', projectId)
      .where('deal_id', 'is not', null)
      .execute()
    const fromFacebook = new Set(
      facebook
        .filter((r) => (r.utm_source ?? '').toLowerCase() === 'facebook')
        .map((r) => r.deal_id as string),
    )
    await check(
      '«UTM Source = facebook»',
      { field: 'registration.utmSource', op: 'eq', value: 'facebook' },
      rows.filter((d) => fromFacebook.has(d.id)),
    )

    // «Пакет — START»: строка товара «Платформа: пакет Start».
    const start = await h.owner
      .selectFrom('product')
      .select('id')
      .where('project_id', '=', projectId)
      .where('name', '=', 'Платформа: пакет Start')
      .executeTakeFirstOrThrow()
    const withStart = new Set(
      (
        await h.owner
          .selectFrom('deal_product')
          .select('deal_id')
          .where('project_id', '=', projectId)
          .where('product_id', '=', start.id)
          .execute()
      ).map((r) => r.deal_id),
    )
    await check(
      '«Пакет = START»',
      { field: 'product', op: 'eq', value: start.id },
      rows.filter((d) => withStart.has(d.id)),
    )

    // «Контакт: мова — uk»: основной контакт не в корзине с языком uk.
    const ukContacts = new Set(
      (
        await h.owner
          .selectFrom('contact')
          .select('id')
          .where('project_id', '=', projectId)
          .where('deleted_at', 'is', null)
          .where('language', '=', 'uk')
          .execute()
      ).map((c) => c.id),
    )
    await check(
      '«Контакт: мова = uk»',
      { field: 'contact.language', op: 'eq', value: 'uk' },
      rows.filter((d) => ukContacts.has(d.contactId)),
    )

    // «Етап — був „Був на вебінарі“»: сделка, ушедшая с этапа дальше, тоже подходит.
    const webinar = stageId('Був на вебінарі')
    const moved = await createDeal(admin, `Етап був ${TAG}`, 'Був на вебінарі')
    await json(
      await admin.api('POST', `/v1/deals/${moved.id}/stage`, {
        // Назад на первый этап: у этапов дальше «Був на вебінарі» в пресете ALPI обязательные поля.
        body: { stageId: stageId('Новий лід') },
      }),
    )
    const entries = await h.owner
      .selectFrom('deal_stage_entry')
      .select('deal_id')
      .where('project_id', '=', projectId)
      .where('stage_id', '=', webinar)
      .execute()
    const wasOnWebinar = new Set(entries.map((e) => e.deal_id))
    expect(wasOnWebinar.has(moved.id)).toBe(true)
    await check(
      '«Етап — був „Був на вебінарі“»',
      { field: 'stage', op: 'was', value: [webinar] },
      (await listed()).filter((d) => wasOnWebinar.has(d.id)),
    )

    // «Створено — 3 місяці тому або раніше» — фильтр проекта из seed.
    const threeMonths = zonedInstant(addDays(addMonths(today, -3), 1), '00:00')
    const seedFilter = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', projectId)
      .where('name', '=', 'Створено 3 місяці тому або раніше')
      .executeTakeFirstOrThrow()
    const old = (await listed()).filter((d) => d.createdAt < threeMonths)
    expect(old.length).toBeGreaterThan(0)
    expect(await dealIds(admin, `status=any&filter_id=${seedFilter.id}`)).toEqual(
      sorted(old.map((d) => d.id)),
    )

    // «Створено — сьогодні» у полуночи: «сегодня» — день по Киеву, а не по UTC (ADR 0007).
    const afterMidnight = await createDeal(admin, `Північ ${TAG} після`)
    const beforeMidnight = await createDeal(admin, `Північ ${TAG} до`)
    for (const [deal, at] of [
      [afterMidnight, zonedInstant(today, '00:10')],
      [beforeMidnight, zonedInstant(addDays(today, -1), '23:50')],
    ] as const) {
      await h.owner.updateTable('deal').set({ created_at: at }).where('id', '=', deal.id).execute()
    }
    const createdToday = `status=any&filter=${filterParam({
      and: [
        { field: 'createdAt', op: 'eq', value: { relative: 'today' } },
        { field: 'title', op: 'starts_with', value: `Північ ${TAG}` },
      ],
    })}`
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: zonedInstant(today, '00:30') })
      expect(await dealIds(admin, createdToday)).toEqual([afterMidnight.id])
      vi.setSystemTime(zonedInstant(addDays(today, -1), '23:55'))
      expect(await dealIds(admin, createdToday)).toEqual([beforeMidnight.id])
    } finally {
      vi.useRealTimers()
    }
  })

  it('7. срок неактивности 7 днів: застоявшаяся сделка в «Застояні» и с rottenSince; правка, заметка, файл и выполненная задача снимают отметку, новая задача — нет', async () => {
    const first = 'Новий лід'
    const firstId = stageId(first)
    const stage = await json<{ rottingDays: number | null }>(
      await admin.api('PUT', `/v1/pipelines/${pipelineId}/stages/${firstId}`, {
        body: { rottingDays: 7 },
      }),
    )
    expect(stage.rottingDays).toBe(7)

    const names = ['змінена', 'з заметкою', 'з файлом', 'з виконаною задачею', 'з новою задачею']
    const deals: Deal[] = []
    for (const name of names) deals.push(await createDeal(admin, `Застій ${TAG} ${name}`, first))
    const [edited, noted, filed, completed, planned] = deals as [Deal, Deal, Deal, Deal, Deal]
    const completedTask = await createTask(admin, completed.id)
    const eightDaysAgo = new Date(Date.now() - 8 * DAY)
    await h.owner
      .updateTable('deal')
      .set({ updated_at: eightDaysAgo })
      .where(
        'id',
        'in',
        deals.map((d) => d.id),
      )
      .execute()

    const ofTag = `filter=${filterParam({ and: [{ field: 'title', op: 'starts_with', value: `Застій ${TAG}` }] })}`
    const stale = () => dealIds(admin, `filter_id=${builtin.stale}&${ofTag}`)
    const rotten = async () =>
      sorted(
        (
          await all<Deal>(
            admin,
            `/v1/deals?view=kanban&pipeline=${pipelineId}&stage=${firstId}&${ofTag}`,
          )
        )
          .filter((d) => d.rottenSince !== null)
          .map((d) => d.id),
      )
    expect(await stale()).toEqual(sorted(deals.map((d) => d.id)))
    expect(await rotten()).toEqual(sorted(deals.map((d) => d.id)))

    await json(
      await admin.api('PATCH', `/v1/deals/${edited.id}`, {
        body: { title: `${edited.title} (змінено)` },
      }),
    )
    await json(
      await admin.api('POST', `/v1/deals/${noted.id}/notes`, { body: { text: 'Дзвонив клієнту' } }),
      201,
    )
    const upload: Target = {
      request: (input, init) => {
        const headers = new Headers(init.headers)
        headers.set('content-type', 'application/octet-stream')
        return app.request(input, {
          ...init,
          headers,
          body: new TextEncoder().encode('вигаданий договір'),
        })
      },
    }
    await json(
      await admin.call(upload, 'POST', `/v1/deals/${filed.id}/files?name=dogovir.txt`),
      201,
    )
    await json(await admin.api('POST', `/v1/tasks/${completedTask.id}/complete`, { body: {} }))
    await createTask(admin, planned.id)

    expect(await stale()).toEqual([planned.id])
    expect(await rotten()).toEqual([planned.id])
  })

  it('8. тимлид сохраняет фильтр команды: участник видит, другая команда — 404; менеджер без «общих фильтров» — 403', async () => {
    const conditions = { and: [{ field: 'owner', op: 'in_team', value: team1 }] }
    const teamFilter = await json<KeyFilter>(
      await teamLead.api('POST', '/v1/filters', {
        body: { type: 'deals', name: `Моя команда ${TAG}`, visibility: 'team', conditions },
      }),
      201,
    )
    expect(teamFilter).toMatchObject({ visibility: 'team', teamId: team1 })
    await json(await manager.api('GET', `/v1/filters/${teamFilter.id}`))
    const managerMenu = await json<KeyFilter[]>(await manager.api('GET', '/v1/filters?type=deals'))
    expect(managerMenu.map((f) => f.id)).toContain(teamFilter.id)

    expect(
      await problemCode(await otherTeamManager.api('GET', `/v1/filters/${teamFilter.id}`), 404),
    ).toBe('FILTER_NOT_FOUND')
    expect(
      await problemCode(
        await otherTeamManager.api('GET', `/v1/deals?filter_id=${teamFilter.id}`),
        404,
      ),
    ).toBe('FILTER_NOT_FOUND')
    const otherMenu = await json<KeyFilter[]>(
      await otherTeamManager.api('GET', '/v1/filters?type=deals'),
    )
    expect(otherMenu.map((f) => f.id)).not.toContain(teamFilter.id)
    // Фильтр команды 1 из seed — так же.
    const seedTeam = otherMenu.find((f) => f.name === 'Команда 1: створено цього тижня')
    expect(seedTeam).toBeUndefined()
    expect(managerMenu.some((f) => f.name === 'Команда 1: створено цього тижня')).toBe(true)

    for (const visibility of ['project', 'team'] as const) {
      expect(
        await problemCode(
          await manager.api('POST', '/v1/filters', {
            body: { type: 'deals', name: `Увесь проєкт ${TAG}`, visibility, conditions },
          }),
          403,
        ),
        visibility,
      ).toBe('PERMISSION_DENIED')
    }
  })

  it('9. фильтр задач «Тип = Передзвонити І Угода: етап = …»: GET /v1/tasks?filter_id= — верные задачи в охвате задач', async () => {
    const handedOver = stageId('Передано в роботу')
    const conditions = {
      and: [
        { field: 'type', op: 'eq', value: callbackType },
        { field: 'deal.stage', op: 'eq', value: handedOver },
      ],
    }
    const tasksFilter = await json<KeyFilter>(
      await admin.api('POST', '/v1/filters', {
        body: {
          type: 'tasks',
          name: `Передзвонити в роботі ${TAG}`,
          visibility: 'project',
          conditions,
        },
      }),
      201,
    )
    const stageDeals = new Set(
      (await dealRows()).filter((d) => d.stageId === handedOver).map((d) => d.id),
    )
    const expected = (
      await h.owner
        .selectFrom('task')
        .select(['id', 'deal_id'])
        .where('project_id', '=', projectId)
        .where('deleted_at', 'is', null)
        .where('type_id', '=', callbackType)
        .execute()
    ).filter((t) => t.deal_id !== null && stageDeals.has(t.deal_id))
    expect(expected.length, 'в seed нет задач «Передзвонити» на этапе').toBeGreaterThan(0)
    const byAdmin = sorted(
      (await all<Task>(admin, `/v1/tasks?filter_id=${tasksFilter.id}`)).map((t) => t.id),
    )
    expect(byAdmin).toEqual(sorted(expected.map((t) => t.id)))

    // Менеджер — только задачи своего охвата: пересечение с тем, что он видит без фильтра.
    const visible = new Set((await all<Task>(manager, '/v1/tasks?done=all')).map((t) => t.id))
    const byManager = sorted(
      (await all<Task>(manager, `/v1/tasks?filter_id=${tasksFilter.id}`)).map((t) => t.id),
    )
    expect(byManager).toEqual(byAdmin.filter((id) => visible.has(id)))
    expect(byManager.length).toBeLessThan(byAdmin.length)
  })

  it('10. ключом API: фильтры проекта и стартовые без личных; POST, PATCH, DELETE своего; filter_id как у администратора; чужой личный — 404; страницы контактов, организаций и задач', async () => {
    const roles = await json<RoleSummary[]>(await admin.api('GET', '/roles'))
    const roleId = (template: string) => {
      const found = roles.find((r) => r.templateKey === template)
      if (!found) throw new Error(`в seed нет роли с шаблоном ${template}`)
      return found.id
    }
    // Администратор создаёт ключи и вписывает секреты в автоматизацию: «Керівник» — охват «все» и
    // «общие фильтры»; «Менеджер» — без них.
    const key = await json<ApiKeyWithSecret>(
      await admin.api('POST', '/v1/api-keys', { body: { name: KEY_NAME, roleId: roleId('head') } }),
      201,
    )
    n8n = filterAutomation(apiBase, key.secret)
    const plain = await json<ApiKeyWithSecret>(
      await admin.api('POST', '/v1/api-keys', {
        body: { name: PLAIN_KEY_NAME, roleId: roleId('manager') },
      }),
      201,
    )
    plainKey = filterAutomation(apiBase, plain.secret)

    // Видны фильтры проекта и стартовые; личных и командных — ни одного.
    const listedByKey = success(await n8n.listFilters('deals'))
    const projectFilters = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', projectId)
      .where('entity', '=', 'deals')
      .where('visibility', '=', 'project')
      .execute()
    expect(sorted(listedByKey.map((f) => f.id))).toEqual(sorted(projectFilters.map((f) => f.id)))
    for (const id of Object.values(builtin)) expect(listedByKey.map((f) => f.id)).toContain(id)
    expect(listedByKey.every((f) => f.visibility === 'project')).toBe(true)

    // Свой фильтр: создать, изменить, удалить.
    const conditions = { and: [{ field: 'status', op: 'eq', value: 'lost' }] }
    const own = success(
      await n8n.createFilter({
        type: 'deals',
        name: `n8n ${TAG}`,
        visibility: 'personal',
        conditions,
      }),
      201,
    )
    expect(own).toMatchObject({ apiKeyId: key.key.id, ownerId: null, visibility: 'personal' })
    expect(success(await n8n.listFilters('deals')).map((f) => f.id)).toContain(own.id)
    const renamed = success(await n8n.updateFilter(own.id, { name: `n8n ${TAG} (змінено)` }))
    expect(renamed.name).toBe(`n8n ${TAG} (змінено)`)
    expect(success(await n8n.deleteFilter(own.id), 204)).toBeNull()
    expect((await n8n.getFilter(own.id)).status).toBe(404)

    // Фильтр проекта ключом: выдача по filter_id совпадает с выдачей сессии администратора.
    const shared = success(
      await n8n.createFilter({
        type: 'deals',
        name: `n8n проєкт ${TAG}`,
        visibility: 'project',
        conditions: {
          and: [
            { field: 'stage', op: 'eq', value: stageId('Передано в роботу') },
            { field: 'nextTaskDate', op: 'not_empty' },
          ],
        },
      }),
      201,
    )
    const byKey = sorted((await n8n.all('deals', { filter_id: shared.id })).map((d) => d.id))
    expect(byKey.length).toBeGreaterThan(0)
    expect(byKey).toEqual(await dealIds(admin, `filter_id=${shared.id}`))

    // Чужие личные — 404: менеджера (шаг 3) и тестового ключа seed.
    const seedKeyFilter = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', projectId)
      .where('name', '=', 'Ключ API: нові ліди за 7 днів')
      .executeTakeFirstOrThrow()
    for (const id of [managerFilter.id, seedKeyFilter.id]) {
      for (const answer of [
        await n8n.getFilter(id),
        await n8n.page('deals', { filter_id: id }),
        await n8n.updateFilter(id, { name: 'Чужий' }),
        await n8n.deleteFilter(id),
      ]) {
        expect(answer.status, JSON.stringify(answer.body)).toBe(404)
        expect((answer.body as { code: string }).code).toBe('FILTER_NOT_FOUND')
      }
    }

    // Стартовый: ключ без «общих фильтров» — 403; с ними и охватом «все» — 200.
    const starter = success(await n8n.getFilter(builtin.lost))
    const refused = await plainKey.updateFilter(builtin.lost, { name: `Програні ${TAG}` })
    expect(refused.status).toBe(403)
    expect(success(await n8n.updateFilter(builtin.lost, { name: `Програні ${TAG}` })).name).toBe(
      `Програні ${TAG}`,
    )
    success(await n8n.updateFilter(builtin.lost, { name: starter.name }))

    // Контакты, организации и задачи по сохранённому фильтру — страницы.
    const pages: [FilterEntity, Record<string, unknown>][] = [
      ['contacts', { and: [{ field: 'language', op: 'eq', value: 'uk' }] }],
      ['organizations', { and: [{ field: 'contact.language', op: 'eq', value: 'uk' }] }],
      ['tasks', { and: [{ field: 'type', op: 'eq', value: callbackType }] }],
    ]
    for (const [entity, filter] of pages) {
      const saved = success(
        await n8n.createFilter({
          type: entity,
          name: `n8n ${entity} ${TAG}`,
          visibility: 'project',
          conditions: filter,
        }),
        201,
      )
      const page = success(await n8n.page(entity, { filter_id: saved.id, limit: '5' }))
      expect(Array.isArray(page.data), entity).toBe(true)
      expect(page.data.length, entity).toBeLessThanOrEqual(5)
      // Организаций у ALPI в seed нет (клиенты — люди; организации — у «Франча», шаг 12):
      // страница организаций ключа ALPI пуста, но это страница с курсором.
      if (entity === 'organizations') expect(page).toMatchObject({ data: [], next_cursor: null })
      else expect(page.data.length, entity).toBeGreaterThan(0)
    }
  })

  it('11. менеджер «свои» с общим «Усі програні» видит только свои проигранные', async () => {
    const byManager = await all<Deal>(manager, `/v1/deals?filter_id=${builtin.lost}`)
    const lost = (await listed()).filter((d) => d.status === 'lost')
    const expected = lost.filter(ownScope(manager))
    expect(expected.length).toBeGreaterThan(0)
    expect(sorted(byManager.map((d) => d.id))).toEqual(sorted(expected.map((d) => d.id)))
    expect(byManager.every((d) => d.status === 'lost')).toBe(true)
    expect(byManager.every((d) => d.ownerId === manager.id || d.ownerId === null)).toBe(true)
    // У администратора с тем же фильтром — и чужие: охват здесь действительно что-то отсекает.
    expect((await dealIds(admin, `filter_id=${builtin.lost}`)).length).toBe(lost.length)
    expect(lost.length).toBeGreaterThan(expected.length)
  })

  it('12. фильтры контактов и организаций: «Угода: етап» І «Задача: тип = Передзвонити»; «Контакт: мова = uk»; охват «свои» не отдаёт чужих сделок', async () => {
    const handedOver = stageId('Передано в роботу')
    const contactsFilter = await json<KeyFilter>(
      await admin.api('POST', '/v1/filters', {
        body: {
          type: 'contacts',
          name: `Передзвонити в роботі ${TAG}`,
          visibility: 'project',
          conditions: {
            and: [
              { field: 'deal.stage', op: 'eq', value: handedOver },
              { field: 'task.type', op: 'eq', value: callbackType },
            ],
          },
        },
      }),
      201,
    )
    const deals = await dealRows()
    const contactsOnStage = (who?: Session) =>
      new Set(
        deals
          .filter((d) => d.stageId === handedOver && (who === undefined || ownScope(who)(d)))
          .map((d) => d.contactId),
      )
    const calledContacts = new Set(
      (
        await h.owner
          .selectFrom('task_contact as tc')
          .innerJoin('task as t', 't.id', 'tc.task_id')
          .select('tc.contact_id')
          .where('tc.project_id', '=', projectId)
          .where('t.deleted_at', 'is', null)
          .where('t.type_id', '=', callbackType)
          .execute()
      ).map((r) => r.contact_id),
    )
    const liveContacts = new Set(
      (
        await h.owner
          .selectFrom('contact')
          .select('id')
          .where('project_id', '=', projectId)
          .where('deleted_at', 'is', null)
          .where('merged_into_id', 'is', null)
          .execute()
      ).map((c) => c.id),
    )
    const onStage = contactsOnStage()
    const expected = [...liveContacts].filter((id) => onStage.has(id) && calledContacts.has(id))
    expect(expected.length, 'в seed нет таких контактов').toBeGreaterThan(0)
    const byAdmin = sorted(
      (await all<KeyRecord>(admin, `/v1/contacts?filter_id=${contactsFilter.id}`)).map((c) => c.id),
    )
    expect(byAdmin).toEqual(sorted(expected))

    // Менеджер с охватом «свои»: сделка условия — только в его охвате.
    const ownStage = contactsOnStage(manager)
    const byManager = sorted(
      (await all<KeyRecord>(manager, `/v1/contacts?filter_id=${contactsFilter.id}`)).map(
        (c) => c.id,
      ),
    )
    expect(byManager.every((id) => byAdmin.includes(id) && ownStage.has(id))).toBe(true)
    expect(byManager.length).toBeLessThan(byAdmin.length)

    // Организации — у «Франча» (у ALPI в seed их нет, клиенты — люди): «Контакт: мова = uk» и
    // «Угода: статус = Виграно». Администратор seed — участник обоих проектов.
    const franch = (
      await h.owner
        .selectFrom('project')
        .select('id')
        .where('code', '=', 'franch')
        .executeTakeFirstOrThrow()
    ).id
    const inFranch = { project: franch }
    const organizations = new Set(
      (
        await h.owner
          .selectFrom('organization')
          .select('id')
          .where('project_id', '=', franch)
          .where('deleted_at', 'is', null)
          .execute()
      ).map((o) => o.id),
    )
    const ukOrganizations = (
      await h.owner
        .selectFrom('contact')
        .select('organization_id')
        .where('project_id', '=', franch)
        .where('deleted_at', 'is', null)
        .where('language', '=', 'uk')
        .execute()
    ).map((c) => c.organization_id)
    // При объёме 1/20 выигранных сделок у «Франча» может не быть (5 % из 15): администратор
    // выигрывает одну открытую сделку организации, как сделал бы менеджер.
    const toWin = await h.owner
      .selectFrom('deal')
      .select('id')
      .where('project_id', '=', franch)
      .where('deleted_at', 'is', null)
      .where('status', '=', 'open')
      .where('archived_at', 'is', null)
      .where('organization_id', 'is not', null)
      .orderBy('created_at')
      .executeTakeFirstOrThrow()
    await json(await admin.api('POST', `/v1/deals/${toWin.id}/win`, { ...inFranch, body: {} }))
    const wonOrganizations = (
      await h.owner
        .selectFrom('deal')
        .select('organization_id')
        .where('project_id', '=', franch)
        .where('deleted_at', 'is', null)
        .where('merged_into_id', 'is', null)
        .where('status', '=', 'won')
        .execute()
    ).map((d) => d.organization_id)
    for (const [label, condition, matched] of [
      [
        '«Контакт: мова = uk»',
        { field: 'contact.language', op: 'eq', value: 'uk' },
        ukOrganizations,
      ],
      [
        '«Угода: статус = Виграно»',
        { field: 'deal.status', op: 'eq', value: 'won' },
        wonOrganizations,
      ],
    ] as const) {
      const orgFilter = await json<KeyFilter>(
        await admin.api('POST', '/v1/filters', {
          ...inFranch,
          body: {
            type: 'organizations',
            name: `${label} ${TAG}`,
            visibility: 'project',
            conditions: { and: [condition] },
          },
        }),
        201,
      )
      const expectedOrgs = [...organizations].filter((id) => matched.includes(id))
      expect(expectedOrgs.length, `${label}: в seed нет таких организаций`).toBeGreaterThan(0)
      const byAdminOrgs = await all<KeyRecord>(
        {
          ...admin,
          api: (method, p, options) => admin.api(method, p, { ...inFranch, ...options }),
        },
        `/v1/organizations?filter_id=${orgFilter.id}`,
      )
      expect(sorted(byAdminOrgs.map((o) => o.id)), label).toEqual(sorted(expectedOrgs))
    }
  })

  it('13. столбцы и предпросмотр: columns сохраняются и отдаются; предпросмотр (filter=, limit=10) и счётчик совпадают с сохранённым фильтром', async () => {
    const conditions = {
      and: [
        { field: 'stage', op: 'eq', value: stageId('Передано в роботу') },
        { field: 'createdAt', op: 'gte', value: { relative: 'months_ago', n: 6 } },
      ],
    }
    const columns = ['title', 'stage', 'owner', 'amount', 'createdAt']
    const saved = await json<KeyFilter>(
      await admin.api('POST', '/v1/filters', {
        body: {
          type: 'deals',
          name: `Стовпці ${TAG}`,
          visibility: 'personal',
          conditions,
          columns,
        },
      }),
      201,
    )
    expect(saved.columns).toEqual(columns)
    expect(
      (await json<KeyFilter>(await admin.api('GET', `/v1/filters/${saved.id}`))).columns,
    ).toEqual(columns)
    // Фильтр без галочки столбцы не меняет.
    const without = await json<KeyFilter>(
      await admin.api('POST', '/v1/filters', {
        body: { type: 'deals', name: `Без стовпців ${TAG}`, visibility: 'personal', conditions },
      }),
      201,
    )
    expect(without.columns).toBeNull()

    // «Попередній перегляд» — те же запросы, что у клиента (lists-api.ts): первые 10 и число.
    const defaults = 'status=any&archived=any'
    const preview = await json<Page<Deal>>(
      await admin.api('GET', `/v1/deals?${defaults}&filter=${filterParam(conditions)}&limit=10`),
    )
    const savedPage = await json<Page<Deal>>(
      await admin.api('GET', `/v1/deals?${defaults}&filter_id=${saved.id}&limit=10`),
    )
    expect(preview.data.length).toBeGreaterThan(0)
    expect(preview.data.map((d) => d.id)).toEqual(savedPage.data.map((d) => d.id))
    const previewCount = await json<{ count: number }>(
      await admin.api('GET', `/v1/deals/count?${defaults}&filter=${filterParam(conditions)}`),
    )
    const savedCount = await json<{ count: number }>(
      await admin.api('GET', `/v1/deals/count?${defaults}&filter_id=${saved.id}`),
    )
    expect(previewCount.count).toBe(savedCount.count)
    expect(savedCount.count).toBe(
      (await dealIds(admin, `${defaults}&filter_id=${saved.id}`)).length,
    )
  })

  it('14. перенос: pipedrive-filters import на выдуманной выгрузке для ALPI и «Франч» — отчёт с перенесёнными и несопоставленными, повтор без дублей', async () => {
    // Выдуманная выгрузка тестов переноса; её сотрудники — пользователи seed (email из seed).
    const exported = pipedriveExport()
    const seedEmails: Record<string, string> = {
      'olena@example.test': 'seed.manager01@example.com',
      'petro@example.test': 'seed.manager03@example.com',
      'iryna@example.test': 'seed.manager02@example.com',
    }
    const dictionaries = exported.dictionaries as Record<string, unknown[]>
    dictionaries.users = (dictionaries.users as { email: string }[]).map((u) => ({
      ...u,
      email: seedEmails[u.email] ?? u.email,
    }))
    const dir = await mkdtemp(path.join(tmpdir(), 'alpi-crm-filters-import-'))
    const file = path.join(dir, 'vygadana.pipedrive-export.json')
    await writeFile(file, JSON.stringify(exported))

    const run = async (project: string) => {
      const lines: string[] = []
      const code = await runPipedriveFiltersCli(['import', file, '--project', project, '--apply'], {
        env: {},
        cwd: dir,
        out: { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
        db: h.appDb,
        fetch: (async () => {
          throw new Error('сеть в переносе не нужна')
        }) as typeof fetch,
      })
      expect(code, lines.join('\n')).toBe(0)
      return JSON.parse(
        await readFile(path.join(dir, `vygadana.import-${project}.json`), 'utf8'),
      ) as ImportReport
    }
    const transferredIn = async (code: string) =>
      h.owner
        .selectFrom('saved_filter as f')
        .innerJoin('project as p', 'p.id', 'f.project_id')
        .select(['f.id', 'f.source_pipedrive_id'])
        .where('p.code', '=', code)
        .where('f.source_pipedrive_id', 'is not', null)
        .execute()

    const reports: Record<string, ImportReport> = {}
    for (const code of ['alpi', 'franch']) {
      const report = await run(code)
      reports[code] = report
      expect(report).toMatchObject({ apply: true, project: { code } })
      expect(report.transferred, code).toBeGreaterThan(0)
      expect(report.skipped, code).toBeGreaterThan(0)
      expect(
        report.rows.filter((r) => r.status === 'skipped').every((r) => r.problems.length > 0),
      ).toBe(true)
      const created = report.rows.filter((r) => r.status === 'created' || r.status === 'updated')
      expect(created.length, code).toBe(report.transferred)
      expect(sorted((await transferredIn(code)).map((f) => f.id))).toEqual(
        // Совпавший со стартовым («Застояні») обновляет стартовый — он тоже получает id Pipedrive.
        sorted(created.flatMap((r) => (r.crmId === null ? [] : [r.crmId]))),
      )
    }
    // Каждый фильтр — в своём проекте: этап «Франча» — только туда, воронка ALPI — только в ALPI.
    const rowOf = (code: string, id: number) =>
      reports[code]?.rows.find((r) => r.pipedriveId === id)
    expect(rowOf('franch', 110)?.status).toBe('created')
    expect(rowOf('alpi', 110)?.status).toBe('skipped')
    expect(rowOf('alpi', 111)?.status).toBe('created')
    expect(rowOf('franch', 111)?.status).toBe('skipped')
    // Личный сотрудника, которого нет в CRM, — несопоставлен в обоих.
    for (const code of ['alpi', 'franch']) {
      expect(rowOf(code, 120)?.problems.map((p) => p.reason)).toContain('no_user')
    }

    // Повтор — без дублей: те же фильтры обновлены, новых нет.
    for (const code of ['alpi', 'franch']) {
      const before = sorted((await transferredIn(code)).map((f) => f.id))
      const again = await run(code)
      expect(
        again.rows.some((r) => r.status === 'created'),
        code,
      ).toBe(false)
      expect(again.transferred).toBe(reports[code]?.transferred)
      expect(sorted((await transferredIn(code)).map((f) => f.id))).toEqual(before)
    }
  })
})
