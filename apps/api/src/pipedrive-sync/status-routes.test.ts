import { randomUUID } from 'node:crypto'
import { fullPermissions, PAGE_LIMIT_MAX } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { encodePageCursor } from '../filters/page.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { raiseIssue } from './links.ts'
import { RECONCILE_STATE_ENTITY } from './reconcile.ts'
import {
  ISSUES_SORT,
  type IssuePage,
  listIssues,
  readSyncStatus,
  type SyncStatus,
} from './status.ts'

// Состояние синхронизации с Pipedrive и её проблемы для администратора (тикет
// crm-pipedrive-sync/21) на настоящем PostgreSQL, API ходит ролью приложения. Главное —
// видимость: администратор проекта видит только свой проект, проблемы и строки аккаунта —
// только администратор системы; менеджер и ключ API — 403. Данные выдуманные.

const HOUR = 60 * 60 * 1000

describe('состояние синхронизации с Pipedrive', () => {
  let h: ApiHarness
  /** Администратор системы и создатель (администратор) обоих проектов. */
  let owner: SignedInUser
  /** Администратор проекта A, не администратор системы. */
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  /** Этап CRM проекта A, связанный с этапом Pipedrive 11. */
  let crmStage: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const status = async (user: SignedInUser, project = projectA) =>
    json<SyncStatus>(await user.api('GET', '/v1/pipedrive-sync/status', { project }))
  const issues = async (user: SignedInUser, query = '', project = projectA) =>
    json<IssuePage>(await user.api('GET', `/v1/pipedrive-sync/issues${query}`, { project }))

  /** Курсор опроса и сверки — служебной ролью. */
  async function cursor(entity: string, values: Record<string, unknown>) {
    await h.owner
      .insertInto('pipedrive_cursor')
      .values({ entity, ...values })
      .onConflict((oc) => oc.column('entity').doUpdateSet(values))
      .execute()
  }

  const row = (
    pipelineId: number | null,
    stageId: number,
    currency: string,
    pipedrive: [number, number],
    crm: [number, number],
  ) => ({
    pipelineId,
    stageId,
    currency,
    pipedrive: { count: pipedrive[0], cents: pipedrive[1] },
    crm: { count: crm[0], cents: crm[1] },
  })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_pipedrive_status')
    owner = await h.signIn('owner')
    admin = await h.signIn()
    manager = await h.signIn()
    projectA = (await h.createProject(owner, 'Синк Альфа')).id
    projectB = (await h.createProject(owner, 'Синк Бета')).id
    await h.addMember(projectA, admin.id, 'admin')
    await h.addMember(projectB, admin.id, 'manager')
    await h.addMember(projectA, manager.id, 'manager')

    await h.owner
      .updateTable('project')
      .set({ pipedrive_mirror: true })
      .where('id', 'in', [projectA, projectB])
      .execute()
    await h.owner
      .insertInto('pipedrive_route')
      .values([
        { pipedrive_pipeline_id: 1, project_id: projectA, pipeline_code: 'shkola' },
        { pipedrive_pipeline_id: 2, project_id: projectB, pipeline_code: 'franch' },
      ])
      .execute()
    // Ссылки воронки и этапа CRM (id записей — выдуманные: ссылке запись не нужна).
    const stage = { id: randomUUID(), pipeline_id: randomUUID() }
    crmStage = stage.id
    await h.owner
      .insertInto('external_link')
      .values([
        {
          project_id: projectA,
          entity_type: 'stage',
          entity_id: stage.id,
          source: 'pipedrive',
          external_id: '11',
        },
        {
          project_id: projectA,
          entity_type: 'pipeline',
          entity_id: stage.pipeline_id,
          source: 'pipedrive',
          external_id: '1',
        },
      ])
      .execute()

    // Итог сверки: этап 11 — в CRM на одну сделку меньше, этап 12 — совпадает (воронка 1 — A);
    // этап 21 — воронка 2 (B); этап 31 — воронка без маршрута; этап 41 — сделки без воронки.
    await cursor(RECONCILE_STATE_ENTITY, {
      last_full_at: new Date(Date.now() - 8 * HOUR),
      backfill_state: JSON.stringify({
        at: new Date(Date.now() - 8 * HOUR).toISOString(),
        entities: [{ name: 'deal', records: 7, rewritten: 1, failed: 1 }],
        pipelines: [
          row(1, 11, 'UAH', [3, 450_000], [2, 300_000]),
          row(1, 12, 'EUR', [2, 20_000], [2, 20_000]),
          row(2, 21, 'EUR', [5, 1_000], [4, 900]),
          row(3, 31, 'USD', [1, 100], [0, 0]),
          row(null, 41, 'USD', [1, 100], [0, 0]),
          { pipelineId: 1, stageId: 'зламаний' },
        ],
        failed: [{ entity: 'deal', id: 1019, code: 'HTTP_500' }],
        failedTotal: 1,
        leadsMissing: [],
      }),
    })
    await cursor('deal_history', { backfill_state: JSON.stringify({ done: 40, total: 120 }) })

    // Проблемы — тем же путём, что синхронизация (links.ts): проектные — с RLS, аккаунтные —
    // функцией аккаунта.
    const issue = (
      entity: string,
      pipedriveId: number,
      projectId: string | null,
      code: string,
      blocking: boolean,
    ) => raiseIssue(h.appDb, { entity, pipedriveId, projectId, code, blocking })
    await issue('deal', 501, projectA, 'NO_CONTACT', true)
    await issue('deal', 502, projectA, 'LOST_REASON_ARCHIVED', true)
    // Учётная запись с временным паролем — участие ждёт решения администратора (тикет 16).
    await issue('user', 77, projectA, 'MEMBER_NEEDS_REVIEW', false)
    await issue('deal', 900, projectB, 'UNKNOWN_CURRENCY', true)
    // Отключён в Pipedrive, а доступ в CRM сохраняет (пароль, администратор системы) — аккаунт.
    await issue('user', 78, null, 'USER_KEEPS_ACCESS', false)
    await issue('deal', 902, null, 'NO_ROUTE', true)
    // Закрытая проблема не считается.
    await issue('deal', 503, projectA, 'UNKNOWN_CURRENCY', true)
    await h.owner
      .updateTable('pipedrive_issue')
      .set({ resolved_at: sql`now()` })
      .where('pipedrive_id', '=', '503')
      .execute()
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('администратор проекта видит состояние и проблемы своего проекта; аккаунтной части нет', async () => {
    const body = await status(admin)
    expect(body.mirror).toBe(true)
    expect(body.issues).toEqual({
      open: 3,
      blocking: 2,
      codes: [
        { code: 'LOST_REASON_ARCHIVED', open: 1, blocking: 1 },
        { code: 'NO_CONTACT', open: 1, blocking: 1 },
        { code: 'MEMBER_NEEDS_REVIEW', open: 1, blocking: 0 },
      ],
    })
    expect(body.account).toBeNull()
    expect(body.backfill).toEqual({ history: { done: 40, total: 120 }, files: null })

    const page = await issues(admin)
    expect(page.next_cursor).toBeNull()
    expect(page.data.map((i) => [i.entity, i.pipedriveId, i.code, i.blocking, i.account])).toEqual(
      expect.arrayContaining([
        ['deal', '501', 'NO_CONTACT', true, false],
        ['deal', '502', 'LOST_REASON_ARCHIVED', true, false],
        ['user', '77', 'MEMBER_NEEDS_REVIEW', false, false],
      ]),
    )
    expect(page.data).toHaveLength(3)
  })

  it('проблемы проекта B из контекста A не видны; из B — только свои, и только администратору B', async () => {
    const fromA = await issues(owner)
    expect(fromA.data.map((i) => i.pipedriveId)).not.toContain('900')
    const fromB = await issues(owner, '', projectB)
    expect(fromB.data.filter((i) => !i.account).map((i) => [i.pipedriveId, i.code])).toEqual([
      ['900', 'UNKNOWN_CURRENCY'],
    ])
    expect((await status(owner, projectB)).issues.codes).toEqual([
      { code: 'UNKNOWN_CURRENCY', open: 1, blocking: 1 },
    ])
    // В B администратор проекта A — менеджер.
    const res = await admin.api('GET', '/v1/pipedrive-sync/issues', { project: projectB })
    expect(res.status).toBe(403)
  })

  it('запросы сами отбирают проект: и на подключении без политик проекта проблем B в A нет', async () => {
    // Вторая линия к политикам строк: служебное подключение их не проходит.
    const page = await listIssues(h.owner, projectA, {
      systemOwner: false,
      code: null,
      cursor: undefined,
      limit: 100,
    })
    expect(page.data.map((i) => i.pipedriveId)).not.toContain('900')
    const state = await readSyncStatus(h.owner, projectA, { systemOwner: false, now: new Date() })
    expect(state.issues.codes.map((c) => c.code)).not.toContain('UNKNOWN_CURRENCY')
  })

  it('администратору системы — и проблемы аккаунта без проекта, неудачные записи сверки и воронки без маршрута', async () => {
    const body = await status(owner)
    expect(body.account?.issues).toEqual({
      open: 2,
      blocking: 1,
      codes: [
        { code: 'NO_ROUTE', open: 1, blocking: 1 },
        { code: 'USER_KEEPS_ACCESS', open: 1, blocking: 0 },
      ],
    })
    expect(body.account?.failed).toEqual([{ entity: 'deal', id: '1019', code: 'HTTP_500' }])
    expect(body.account?.failedTotal).toBe(1)
    expect(body.account?.unroutedRows.map((r) => [r.pipelineId, r.stageId])).toEqual([
      [3, 31],
      [null, 41],
    ])
    // Проектная часть — та же, что у администратора проекта.
    expect(body.issues).toEqual((await status(admin)).issues)

    const page = await issues(owner)
    expect(page.data.filter((i) => i.account).map((i) => [i.pipedriveId, i.code])).toEqual(
      expect.arrayContaining([
        ['78', 'USER_KEEPS_ACCESS'],
        ['902', 'NO_ROUTE'],
      ]),
    )
    expect(page.data).toHaveLength(5)
    // Администратору проекта проблем аккаунта нет.
    expect((await issues(admin)).data.some((i) => i.account)).toBe(false)
  })

  it('неполный список: администратору системы — сколько записей не пришло; у остальных проблем null', async () => {
    const list = { entity: 'list', pipedriveId: 'deals', projectId: null, code: 'INCOMPLETE_LIST' }
    await raiseIssue(h.appDb, { ...list, blocking: false })
    await cursor('list', { backfill_state: JSON.stringify({ deals: 250 }) })
    try {
      const page = await issues(owner)
      expect(page.data.filter((i) => i.missing !== null)).toMatchObject([
        { pipedriveId: 'deals', code: 'INCOMPLETE_LIST', missing: 250, account: true },
      ])
      expect(page.data).toHaveLength(6)
      expect((await issues(admin)).data.map((i) => i.missing)).toEqual([null, null, null])
    } finally {
      await h.owner.deleteFrom('pipedrive_issue').where('entity', '=', 'list').execute()
      await h.owner.deleteFrom('pipedrive_cursor').where('entity', '=', 'list').execute()
    }
  })

  it('отчёт сверки: разница по этапу, где в CRM на одну сделку меньше; совпадающие числа — пустая разница', async () => {
    const report = (await status(admin)).report
    expect(report?.rows).toEqual([
      {
        pipelineId: 1,
        stageId: 11,
        crmPipelineId: expect.any(String),
        crmStageId: crmStage,
        currency: 'UAH',
        pipedrive: { count: 3, cents: 450_000 },
        crm: { count: 2, cents: 300_000 },
        diff: { count: -1, cents: -150_000 },
      },
      {
        pipelineId: 1,
        stageId: 12,
        crmPipelineId: expect.any(String),
        crmStageId: null,
        currency: 'EUR',
        pipedrive: { count: 2, cents: 20_000 },
        crm: { count: 2, cents: 20_000 },
        diff: null,
      },
    ])
    expect(report?.differences).toBe(1)
    // Строки воронки проекта B — только в B.
    expect((await status(owner, projectB)).report?.rows.map((r) => r.stageId)).toEqual([21])
  })

  it('в ответах нет имён, email, телефонов и названий — только id, коды, числа и время', async () => {
    const strings: string[] = []
    const walk = (value: unknown) => {
      if (typeof value === 'string') strings.push(value)
      else if (Array.isArray(value)) value.forEach(walk)
      else if (value && typeof value === 'object') Object.values(value).forEach(walk)
    }
    for (const body of [await status(owner), await issues(owner)]) walk(body)
    // Допустимые значения — перечислены явно: имя вроде «ivan» сюда не пройдёт.
    const values = new Set([
      // коды проблем и неудачных записей
      'NO_CONTACT',
      'LOST_REASON_ARCHIVED',
      'MEMBER_NEEDS_REVIEW',
      'USER_KEEPS_ACCESS',
      'NO_ROUTE',
      'HTTP_500',
      // предупреждения
      'POLL_STALE',
      'WEBHOOK_SILENT',
      // валюты отчёта
      'UAH',
      'EUR',
      'USD',
      // сущности Pipedrive
      'deal',
      'user',
    ])
    const formats = [
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, // id CRM
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, // время
      /^\d+$/, // id Pipedrive
    ]
    const odd = strings.filter((s) => !values.has(s) && !formats.some((re) => re.test(s)))
    expect(odd).toEqual([])
    const text = JSON.stringify(await status(owner))
    for (const secret of ['Синк', owner.email, admin.email, 'shkola']) {
      expect(text).not.toContain(secret)
    }
  })

  it('предупреждения: опроса не было больше часа; вебхук молчит больше суток', async () => {
    // Опроса не было вовсе — предупреждение.
    expect((await status(admin)).warnings).toEqual(['POLL_STALE'])
    for (const entity of ['user', 'dictionary', 'deal', 'note']) {
      await cursor(entity, { last_poll_at: new Date(Date.now() - 5 * 60 * 1000) })
    }
    // Поля опрос читает раз в час — их старое время не считается.
    await cursor('field', { last_poll_at: new Date(Date.now() - 5 * HOUR) })
    const fresh = await status(admin)
    expect(fresh.warnings).toEqual([])
    expect(fresh.lastPollAt).not.toBeNull()

    // Опрос, оборвавшийся на заметках: их время старше часа.
    await cursor('note', { last_poll_at: new Date(Date.now() - 2 * HOUR) })
    expect((await status(admin)).warnings).toEqual(['POLL_STALE'])
    await cursor('note', { last_poll_at: new Date(Date.now() - 60 * 1000) })

    await h.owner
      .insertInto('pipedrive_inbox')
      .values({
        meta_id: 'meta-1',
        entity: 'deal',
        action: 'change',
        pipedrive_id: '501',
        received_at: new Date(Date.now() - 30 * HOUR),
      })
      .execute()
    const silent = await status(admin)
    expect(silent.warnings).toEqual(['WEBHOOK_SILENT'])
    expect(silent.lastWebhookAt).not.toBeNull()

    // Вне зеркала опроса и вебхука нет — и предупреждений.
    await h.owner
      .updateTable('project')
      .set({ pipedrive_mirror: false })
      .where('id', '=', projectA)
      .execute()
    try {
      const off = await status(admin)
      expect([off.mirror, off.warnings]).toEqual([false, []])
    } finally {
      await h.owner
        .updateTable('project')
        .set({ pipedrive_mirror: true })
        .where('id', '=', projectA)
        .execute()
    }
  })

  it('проблемы — страницами курсором, отбор по коду; неверный курсор и код — 400', async () => {
    const first = await issues(admin, '?limit=2')
    expect(first.data).toHaveLength(2)
    expect(first.next_cursor).not.toBeNull()
    const second = await issues(admin, `?limit=2&cursor=${first.next_cursor}`)
    expect(second.data).toHaveLength(1)
    expect(second.next_cursor).toBeNull()
    const ids = [...first.data, ...second.data].map((i) => i.id)
    expect(new Set(ids).size).toBe(3)

    const only = await issues(admin, '?code=MEMBER_NEEDS_REVIEW')
    expect(only.data.map((i) => i.pipedriveId)).toEqual(['77'])

    // Невозможная дата в курсоре — 400 INVALID_INPUT, а не ошибка базы (500); так же — курсор
    // другой выдачи и прежний формат «время|id».
    const badDate = encodePageCursor(ISSUES_SORT, {
      v: '2026-99-99T99:99:99.000000Z',
      id: randomUUID(),
    })
    const otherSort = encodePageCursor('createdAt:desc', {
      v: '2026-01-01T00:00:00.000000Z',
      id: randomUUID(),
    })
    const oldFormat = Buffer.from(`2026-99-99T99:99:99.000000Z|${randomUUID()}`).toString(
      'base64url',
    )
    for (const raw of [badDate, otherSort, oldFormat]) {
      const res = await admin.api('GET', `/v1/pipedrive-sync/issues?cursor=${raw}`, {
        project: projectA,
      })
      expect(res.status, raw).toBe(400)
      expect(await problemOf(res)).toMatchObject({ code: 'INVALID_INPUT' })
    }

    for (const query of [
      '?cursor=bm9wZQ',
      '?code=no%20code',
      '?limit=0',
      `?limit=${PAGE_LIMIT_MAX + 1}`,
    ]) {
      const res = await admin.api('GET', `/v1/pipedrive-sync/issues${query}`, {
        project: projectA,
      })
      expect(res.status, query).toBe(400)
    }
    // Предел страницы — общий для всех списков API.
    expect((await issues(admin, `?limit=${PAGE_LIMIT_MAX}`)).data).toHaveLength(3)
  })

  it('проект вне зеркала: времена, отчёт и ход загрузки (таблицы аккаунта) — null; администратору системы — видны', async () => {
    // Опрос, сверка и вебхук к этому времени были (тесты выше): проект C их не видит.
    const projectC = (await h.createProject(owner, 'Синк Гамма')).id
    await h.addMember(projectC, admin.id, 'admin')
    const body = await status(admin, projectC)
    expect(body).toMatchObject({
      mirror: false,
      lastPollAt: null,
      lastReconcileAt: null,
      lastWebhookAt: null,
      warnings: [],
      report: null,
      backfill: { history: null, files: null },
      account: null,
    })
    const system = await status(owner, projectC)
    expect(system.lastPollAt).not.toBeNull()
    expect(system.lastReconcileAt).not.toBeNull()
    expect(system.lastWebhookAt).not.toBeNull()
    expect(system.backfill.history).toEqual({ done: 40, total: 120 })
  })

  it('ход загрузки: {done,total} читается и рядом с другими полями состояния; без них — нет данных', async () => {
    try {
      // Состояние загрузки истории (тикет 19) — с полями хода и своими полями.
      await cursor('deal_history', {
        backfill_state: JSON.stringify({
          after: '2026-01-01T00:00:00Z',
          complete: false,
          retry: [1500, 1501],
          done: 5,
          total: 9,
        }),
      })
      await cursor('file', { backfill_state: JSON.stringify({ after: 'x', complete: false }) })
      expect((await status(admin)).backfill).toEqual({
        history: { done: 5, total: 9 },
        files: null,
      })
    } finally {
      await cursor('deal_history', { backfill_state: JSON.stringify({ done: 40, total: 120 }) })
      await h.owner.deleteFrom('pipedrive_cursor').where('entity', '=', 'file').execute()
    }
  })

  it('менеджер — 403 PERMISSION_DENIED на обоих маршрутах', async () => {
    for (const path of ['/v1/pipedrive-sync/status', '/v1/pipedrive-sync/issues']) {
      const res = await manager.api('GET', path, { project: projectA })
      expect(res.status, path).toBe(403)
      expect((await problemOf(res)).code).toBe('PERMISSION_DENIED')
    }
  })

  it('ключ API — 403 API_KEY_NOT_ALLOWED на обоих маршрутах при любой роли', async () => {
    const key = await createApiKey(
      h,
      owner,
      projectA,
      await createRole(h, projectA, fullPermissions()),
    )
    for (const path of ['/v1/pipedrive-sync/status', '/v1/pipedrive-sync/issues']) {
      const res = await key.api('GET', path)
      expect(res.status, path).toBe(403)
      expect((await problemOf(res)).code).toBe('API_KEY_NOT_ALLOWED')
    }
  })

  it('GET /v1/openapi.json описывает оба маршрута — со схемой сессии, без bearer', async () => {
    type Operation = {
      security?: Record<string, string[]>[]
      responses: Record<string, { content?: Record<string, { example?: unknown }> }>
    }
    const doc = await json<{
      paths: Record<string, Record<string, Operation>>
      components: { securitySchemes: Record<string, { type: string; in?: string }> }
    }>(await h.request('GET', '/v1/openapi.json'))
    for (const path of ['/pipedrive-sync/status', '/pipedrive-sync/issues']) {
      const operation = doc.paths[path]?.get
      expect(operation?.security, path).toEqual([{ session: [] }])
      expect(operation?.responses['200']?.content?.['application/json']?.example).toBeDefined()
      expect(operation?.responses['403']).toBeDefined()
    }
    expect(doc.components.securitySchemes.session).toMatchObject({ type: 'apiKey', in: 'cookie' })
  })
})
