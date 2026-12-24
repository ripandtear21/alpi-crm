import type { Database } from '@alpi/db'
import { fullPermissions } from '@alpi/shared'
import type { Transaction } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import type { UndoProgress } from '../history/routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import type { DealMergeResult } from '../merge/deal-core.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type RequestOptions,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { DEAL_BULK_REGISTRY } from './bulk.ts'
import type { DealView } from './store.ts'

// Проигрыш без причины (тикет crm-deals/25): причину можно не указывать, а проект включает
// требование сам (`PUT /project/settings`). Здесь — сам проигрыш человеком и ключом, настройка с
// правом и изоляцией, и все места, где пустая причина читается: карточка, список, отборы,
// сортировка, выгрузка, история, событие, возврат в открытые, слияние с отменой, отмена массового
// действия и изменений ключа, повтор с тем же Idempotency-Key. Настоящий PostgreSQL, API ходит
// ролью приложения. Имена — выдуманные.

const EMPTY = { lostReasonId: null, lostReasonText: null }

describe('проигрыш без причины', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let admin: SignedInUser
  let head: SignedInUser
  let key: KeyClient
  let project: string
  let other: string
  let pipeline: string
  let stages: string[]
  let reason: string
  let counter = 0
  const actions = new Map([
    ...DEAL_BULK_REGISTRY,
    [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)] as const,
  ])
  const queued: BulkJobMessage[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_lost_no_reason')
    const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
      queued.push(message)
    }
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    head = await h.signIn()
    project = (await h.createProject(admin, 'Програш А')).id
    other = (await h.createProject(admin, 'Програш Б')).id
    await h.addMember(project, head.id, 'head')
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'main', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stages = (
      await h.owner
        .insertInto('stage')
        .values(
          ['Новий', 'Рахунок'].map((name, i) => ({
            project_id: project,
            pipeline_id: pipeline,
            name,
            position: i + 1,
          })),
        )
        .returning(['id', 'position'])
        .execute()
    )
      .sort((a, b) => a.position - b.position)
      .map((s) => s.id)
    const group = await h.owner
      .insertInto('lost_reason_group')
      .values({ project_id: project, name: 'Клієнт' })
      .returning('id')
      .executeTakeFirstOrThrow()
    reason = (
      await h.owner
        .insertInto('lost_reason')
        .values({ project_id: project, group_id: group.id, name: 'Дорого' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
  })

  afterAll(async () => {
    await h?.stop()
  })

  // Требование включает сам тест.
  beforeEach(async () => {
    await h.owner.deleteFrom('project_setting').execute()
  })

  const call = (method: Method, path: string, body?: unknown, options: RequestOptions = {}) =>
    admin.call(app, method, path, {
      project,
      ...(body === undefined ? {} : { body }),
      ...options,
    })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const refusal = async (res: Response) => ({
    status: res.status,
    code: ((await res.json()) as { code: string }).code,
  })
  const REQUIRED = { status: 422, code: 'LOST_REASON_REQUIRED' }

  const requireReason = async (lostReasonRequired: boolean) =>
    expect(await json(await call('PUT', '/project/settings', { lostReasonRequired }))).toEqual({
      lostReasonRequired,
    })

  async function openDeal(title = `Угода ${++counter}`): Promise<string> {
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title,
        pipeline_id: pipeline,
        stage_id: stages[0] ?? '',
        primary_contact_id: contact.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return deal.id
  }

  const lose = (id: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    call('POST', `/v1/deals/${id}/lose`, body, { headers })
  const card = async (id: string) => json<DealView>(await call('GET', `/v1/deals/${id}`))

  const events = async (id: string) =>
    (
      await h.owner
        .selectFrom('webhook_event')
        .select(['type', 'body'])
        .where('entity_id', '=', id)
        .orderBy('occurred_at')
        .execute()
    ).map((e) => ({ type: e.type, data: (e.body as { data: Record<string, unknown> }).data }))

  async function runJob(id: string) {
    const message = queued.find((m) => m.bulkJobId === id)
    if (!message) throw new Error(`задачи ${id} нет в очереди`)
    await runBulkJob(h.appDb, actions, message, { batchSize: 10 })
  }

  async function finishUndo(res: Response): Promise<UndoProgress> {
    const started = await json<{ undoId: string; bulkJobId: string }>(res, 202)
    await runJob(started.bulkJobId)
    return json<UndoProgress>(await call('GET', `/v1/history/undos/${started.undoId}?limit=200`))
  }

  describe('требование выключено (по умолчанию)', () => {
    it('человек и ключ проигрывают без причины; комментарий сохраняется; карточка, история, событие', async () => {
      const byPerson = await openDeal()
      const lost = await json<DealView>(await lose(byPerson, { lostComment: 'Не відповідає' }))
      const expected = { status: 'lost', ...EMPTY, lostComment: 'Не відповідає' }
      expect(lost).toMatchObject(expected)
      expect(lost.lostAt).not.toBeNull()
      expect(await card(byPerson)).toMatchObject(expected)
      const log = await h.owner
        .selectFrom('change_log')
        .select('field')
        .where('entity_id', '=', byPerson)
        .execute()
      expect(log.map((l) => l.field).sort()).toEqual(['lostAt', 'lostComment', 'status'])
      expect(await events(byPerson)).toEqual([
        {
          type: 'deal.lost',
          data: expect.objectContaining({
            deal_id: byPerson,
            stage_id: stages[0],
            lost_reason_id: null,
          }),
        },
      ])

      // Ключ: пустое тело, оба null и запрос совсем без тела.
      for (const options of [{ body: {} }, { body: EMPTY }, {}]) {
        const byKey = await openDeal()
        expect(
          await json<DealView>(await key.api('POST', `/v1/deals/${byKey}/lose`, options)),
        ).toMatchObject({ status: 'lost', ...EMPTY, lostComment: null })
      }
    })

    it('причина из справочника и текстом — как раньше, обе сразу — отказ', async () => {
      const listed = await openDeal()
      expect(await json(await lose(listed, { lostReasonId: reason }))).toMatchObject({
        lostReasonId: reason,
        lostReasonText: null,
      })
      const text = await openDeal()
      expect(await json(await lose(text, { lostReasonText: 'Переїхав' }))).toMatchObject({
        lostReasonId: null,
        lostReasonText: 'Переїхав',
      })
      const both = await openDeal()
      expect(
        await refusal(await lose(both, { lostReasonId: reason, lostReasonText: 'Дорого' })),
      ).toEqual({ status: 422, code: 'LOST_REASON_CONFLICT' })
      expect(await card(both)).toMatchObject({ status: 'open' })
    })

    it('тело, которое не прочиталось, — отказ: сделка не проигрывается, причина не пропадает молча', async () => {
      const deal = await openDeal()
      for (const [type, body, status] of [
        ['application/json', '{"lostReasonText":', 400],
        ['application/json', '["Дорого"]', 400],
        ['text/plain', 'lostReasonText=Дорого', 415],
        ['application/x-www-form-urlencoded', 'lostReasonText=Expensive', 415],
        [null, 'lostReasonText=Дорого', 415],
        [null, '{"lostReasonText":"Дорого"}', 415],
      ] as const) {
        const res = await h.app.request(`${ORIGIN}/v1/deals/${deal}/lose`, {
          method: 'POST',
          headers: {
            origin: ORIGIN,
            authorization: `Bearer ${key.secret}`,
            ...(type === null ? {} : { 'content-type': type }),
          },
          // Байтами: строке fetch сам поставил бы text/plain.
          body: new TextEncoder().encode(body),
        })
        expect([type, body, res.status]).toEqual([type, body, status])
      }
      expect(await card(deal)).toMatchObject({ status: 'open' })
    })

    it('уже проигранная: непереданная причина остаётся, null снимает, новая заменяет прежнюю', async () => {
      const deal = await openDeal()
      const first = await json<DealView>(await lose(deal, { lostReasonText: 'Переїхав' }))
      // Повтор без причины и правка одного комментария указанную причину не стирают.
      await json(await lose(deal))
      await json(await lose(deal, { lostComment: 'Навесні' }))
      // null снимает своё поле: чужое (текст) остаётся.
      await json(await lose(deal, { lostReasonId: null }))
      expect(await card(deal)).toMatchObject({
        lostReasonText: 'Переїхав',
        lostComment: 'Навесні',
        lostAt: first.lostAt,
      })
      await json(await lose(deal, { lostReasonId: reason }))
      expect(await card(deal)).toMatchObject({ lostReasonId: reason, lostReasonText: null })
      await json(await lose(deal, EMPTY))
      expect(await card(deal)).toMatchObject({ status: 'lost', ...EMPTY, lostComment: 'Навесні' })
      // «Проиграна» — один раз; каждая правка причины и комментария — deal.updated.
      expect((await events(deal)).map((e) => [e.type, e.data.changed_fields])).toEqual([
        ['deal.lost', undefined],
        ['deal.updated', ['lostComment']],
        ['deal.updated', ['lostReasonId', 'lostReasonText']],
        ['deal.updated', ['lostReasonId']],
      ])
    })

    it('возврат в открытые и новый проигрыш: событие deal.reopened, пустые поля', async () => {
      const deal = await openDeal()
      await json(await lose(deal, { lostComment: 'Помилка' }))
      const reopened = await json<DealView>(await call('POST', `/v1/deals/${deal}/reopen`, {}))
      expect(reopened).toMatchObject({ status: 'open', ...EMPTY, lostComment: null, lostAt: null })
      await json(await lose(deal))
      expect(await card(deal)).toMatchObject({ status: 'lost', ...EMPTY, lostComment: null })
      expect((await events(deal)).map((e) => e.type)).toEqual([
        'deal.lost',
        'deal.reopened',
        'deal.lost',
      ])
    })
  })

  describe('требование включено', () => {
    it('без причины — 422 человеку и ключу, сделка открыта; с причиной — проходит', async () => {
      await requireReason(true)
      const deal = await openDeal()
      for (const body of [{}, EMPTY, { lostComment: 'Лише коментар' }]) {
        expect(await refusal(await lose(deal, body))).toEqual(REQUIRED)
        expect(await refusal(await key.api('POST', `/v1/deals/${deal}/lose`, { body }))).toEqual(
          REQUIRED,
        )
      }
      expect(await card(deal)).toMatchObject({ status: 'open' })
      expect(await events(deal)).toEqual([])
      expect(await json(await lose(deal, { lostReasonText: 'Дорого' }))).toMatchObject({
        status: 'lost',
        lostReasonText: 'Дорого',
      })
      const byKey = await openDeal()
      await json(
        await key.api('POST', `/v1/deals/${byKey}/lose`, { body: { lostReasonId: reason } }),
      )

      await requireReason(false)
      await json(await lose(await openDeal()))
    })

    it('уже проигранные без причины не трогает; снять указанную причину не даёт', async () => {
      const without = await openDeal()
      await json(await lose(without))
      const given = await openDeal()
      await json(await lose(given, { lostReasonId: reason }))
      await requireReason(true)
      expect(await card(without)).toMatchObject({ status: 'lost', ...EMPTY })
      expect(await json(await lose(without, { lostComment: 'Уточнили' }))).toMatchObject({
        ...EMPTY,
        lostComment: 'Уточнили',
      })
      expect(await refusal(await lose(given, EMPTY))).toEqual(REQUIRED)
      expect(await json(await lose(given, { lostComment: 'Уточнили' }))).toMatchObject({
        lostReasonId: reason,
      })
      // После возврата в открытые проигрыш — новый: причина нужна.
      await json(await call('POST', `/v1/deals/${without}/reopen`, {}))
      expect(await refusal(await lose(without))).toEqual(REQUIRED)
    })

    it('повтор с тем же Idempotency-Key — сохранённый ответ, даже если требование включили позже', async () => {
      const deal = await openDeal()
      const send = (idempotency: string) =>
        key.api('POST', `/v1/deals/${deal}/lose`, {
          body: {},
          headers: { 'Idempotency-Key': idempotency },
        })
      const first = await json<DealView>(await send('lose-1'))
      await json(await call('POST', `/v1/deals/${deal}/reopen`, {}))
      await requireReason(true)
      const again = await send('lose-1')
      expect(again.headers.get('Idempotent-Replayed')).toBe('true')
      expect(await json<DealView>(again)).toEqual(first)
      // Повтор ничего не выполняет: сделка осталась открытой, новое значение — новый проигрыш.
      expect(await card(deal)).toMatchObject({ status: 'open' })
      expect(await refusal(await send('lose-2'))).toEqual(REQUIRED)
    })
  })

  describe('настройка проекта', () => {
    const settings = async (projectId: string, who = admin) =>
      (
        await json<{ lostReasonRequired: boolean }>(
          await who.call(app, 'GET', '/project', { project: projectId }),
        )
      ).lostReasonRequired

    it('по умолчанию выключена; меняется в своём проекте и пишется в журнал один раз', async () => {
      expect(await settings(project)).toBe(false)
      await requireReason(true)
      await requireReason(true)
      expect(await settings(project, head)).toBe(true)
      expect(await settings(other)).toBe(false)
      const log = await h.owner
        .selectFrom('audit_log')
        .select(['project_id', 'actor_id', 'entity_id', 'details'])
        .where('action', '=', 'project.settings_updated')
        .orderBy('occurred_at', 'desc')
        .limit(1)
        .execute()
      expect(log).toEqual([
        {
          project_id: project,
          actor_id: admin.id,
          entity_id: project,
          details: {
            before: { lostReasonRequired: false },
            after: { lostReasonRequired: true },
          },
        },
      ])
    })

    it('без права «доступ к настройкам проекта» — 403, ключу закрыто, чужое тело — 400', async () => {
      const put = (who: Pick<SignedInUser, 'call'>, body: unknown) =>
        who.call(app, 'PUT', '/project/settings', { project, body })
      const body = { lostReasonRequired: true }
      expect(await refusal(await put(head, body))).toEqual({
        status: 403,
        code: 'PERMISSION_DENIED',
      })
      expect(await refusal(await put(key, body))).toEqual({
        status: 403,
        code: 'API_KEY_NOT_ALLOWED',
      })
      for (const wrong of [{}, { lostReasonRequired: 'true' }, { ...body, projectId: other }, []]) {
        expect(await refusal(await put(admin, wrong))).toEqual({
          status: 400,
          code: 'INVALID_INPUT',
        })
      }
      expect(await settings(project)).toBe(false)
    })
  })

  it('список, канбан, отборы «пусто» и «не пусто», сортировка, выгрузка', async () => {
    const mark = `Читання ${++counter}`
    const titles = ['без причини', 'довідник', 'текст', 'відкрита'].map((t) => `${mark}: ${t}`)
    const [without = '', listed = '', text = '', open = ''] = await Promise.all(
      titles.map((title) => openDeal(title)),
    )
    await json(await lose(without))
    await json(await lose(listed, { lostReasonId: reason }))
    await json(await lose(text, { lostReasonText: 'Переїхав' }))
    const only = (conditions: unknown[]) =>
      encodeURIComponent(
        JSON.stringify({
          and: [{ field: 'title', op: 'starts_with', value: mark }, ...conditions],
        }),
      )
    const found = async (conditions: unknown[], sort = 'title:asc') => {
      const page = await json<{ data: { id: string }[] }>(
        await call(
          'GET',
          `/v1/deals?status=any&sort=${sort}&limit=50&pipeline=${pipeline}&filter=${only(conditions)}`,
        ),
      )
      return page.data.map((d) => d.id)
    }
    const lostOnly = { field: 'status', op: 'eq', value: 'lost' }
    expect(await found([lostOnly, { field: 'lostReason', op: 'empty' }])).toEqual([without])
    expect((await found([{ field: 'lostReason', op: 'empty' }])).sort()).toEqual(
      [without, open].sort(),
    )
    expect((await found([{ field: 'lostReason', op: 'not_empty' }])).sort()).toEqual(
      [listed, text].sort(),
    )
    expect(
      (await found([lostOnly, { field: 'lostReason', op: 'not_in', value: [reason] }])).sort(),
    ).toEqual([without, text].sort())
    // Пустые — в конце при любом направлении, и страницы курсором их не теряют.
    expect(await found([lostOnly], 'lostReason:asc')).toEqual([listed, text, without])
    expect(await found([lostOnly], 'lostReason:desc')).toEqual([text, listed, without])
    const paged: string[] = []
    let cursor: string | null = null
    do {
      const page: { data: { id: string }[]; next_cursor: string | null } = await json(
        await call(
          'GET',
          `/v1/deals?status=any&sort=lostReason:asc&limit=1&filter=${only([lostOnly])}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        ),
      )
      paged.push(...page.data.map((d) => d.id))
      cursor = page.next_cursor
    } while (cursor !== null)
    expect(paged).toEqual([listed, text, without])

    const res = await call(
      'GET',
      `/v1/deals/export.csv?status=any&sort=title:asc&columns=title,lostReason&lang=uk&filter=${only([])}`,
    )
    expect((await res.text()).trimEnd().split('\r\n')).toEqual([
      'Назва,Причина програшу,Коментар до програшу',
      `${mark}: без причини,,`,
      `${mark}: відкрита,,`,
      `${mark}: довідник,Дорого,`,
      `${mark}: текст,Переїхав,`,
    ])
  })

  it('слияние сделок с пустой причиной и его отмена: у обеих всё как было', async () => {
    const survivor = await openDeal()
    const merged = await openDeal()
    await json(await lose(survivor, { lostComment: 'Перша' }))
    await json(await lose(merged))
    await requireReason(true)
    const before = [await card(survivor), await card(merged)]
    const result = await json<DealMergeResult>(
      await call('POST', `/v1/deals/${survivor}/merge`, { merge_deal_id: merged }),
    )
    expect(result.deal).toMatchObject({ status: 'lost', ...EMPTY, lostComment: 'Перша' })
    await json(await call('POST', `/v1/merges/${result.merge.id}/undo`))
    for (const [index, id] of [survivor, merged].entries()) {
      const { updatedAt: _then, ...was } = before[index] as DealView & { updatedAt: string }
      expect(await card(id)).toMatchObject(was)
    }
  })

  it('отмена массового действия и изменений ключа: проигранная без причины остаётся проигранной', async () => {
    const deal = await openDeal()
    await json(await lose(deal))
    await requireReason(true)
    const job = await json<{ id: string }>(
      await call('POST', '/v1/bulk-jobs', {
        action: 'deals.assign',
        selection: { ids: [deal] },
        params: { ownerId: admin.id },
      }),
      202,
    )
    await runJob(job.id)
    expect(await card(deal)).toMatchObject({ ownerId: admin.id })
    const operation = await h.owner
      .selectFrom('history_operation')
      .select('id')
      .where('bulk_job_id', '=', job.id)
      .executeTakeFirstOrThrow()
    const undone = await finishUndo(
      await call('POST', `/v1/history/operations/${operation.id}/undo`),
    )
    expect(undone.status).toBe('done')
    expect(await card(deal)).toMatchObject({ status: 'lost', ownerId: null, ...EMPTY })

    // Ключ изменил сумму и проиграл сделку без причины; откат ключа возвращает сумму, а итог
    // сделки он не возвращает никогда (history/key-undo/fields.ts).
    await requireReason(false)
    const role = await createRole(h, project, fullPermissions())
    const author = await createApiKey(h, admin, project, role)
    const from = new Date(Date.now() - 1000).toISOString()
    const changed = await openDeal()
    await json(await author.api('PATCH', `/v1/deals/${changed}`, { body: { amount: 500 } }))
    await json(await author.api('POST', `/v1/deals/${changed}/lose`, { body: {} }))
    const report = await finishUndo(
      await call('POST', `/v1/api-keys/${author.id}/undo`, {
        from,
        to: new Date(Date.now() + 60_000).toISOString(),
      }),
    )
    expect(report.status).toBe('done')
    expect(await card(changed)).toMatchObject({ status: 'lost', amount: 0, ...EMPTY })
  })
})
