import { randomUUID } from 'node:crypto'
import { fullPermissions } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { up as moveLeftTasks } from '../../../../packages/db/migrations/0066_merged_tasks.ts'
import { TASK_BULK_REGISTRY } from '../tasks/bulk.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { problemOf } from '../testing/problem.ts'
import type { UndoSkip } from './registry.ts'

// Задачи при слиянии (тикет crm-pipedrive-look/88; ADR 0005, «Consequences»): задачи второй сделки
// и связи задач со вторым контактом переходят к оставшейся записи, откат возвращает ровно их; что
// видит тот, кому задачи закрыты; порядок блокировок — на настоящем PostgreSQL. Имена и темы —
// выдуманные.

describe('задачи при слиянии', () => {
  let h: ApiHarness
  let project: string
  let pipeline: string
  let stage: string
  let taskType: string
  let admin: SignedInUser
  /** Все права, задачи — только свои. */
  let own: SignedInUser
  /** Все права, на задачи — никаких. */
  let blind: SignedInUser
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_merge_tasks')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Злиття із задачами')).id
    own = await h.signIn()
    blind = await h.signIn()
    const ownRole = fullPermissions()
    ownRole.scopes.tasks = { read: 'own', write: 'own' }
    const blindRole = fullPermissions()
    blindRole.actions.tasks = []
    for (const [user, permissions] of [
      [own, ownRole],
      [blind, blindRole],
    ] as const) {
      await h.owner
        .insertInto('project_member')
        .values({
          project_id: project,
          user_id: user.id,
          role_id: await createRole(h, project, permissions),
        })
        .execute()
    }
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'merge-tasks', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stage = (
      await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    taskType = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: project, name: 'Дзвінок (тест)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  // ---- Данные и чтение -----------------------------------------------------------------------

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const call = (method: Method, path: string, body?: unknown, user = admin) =>
    user.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  async function contactOf(): Promise<string> {
    const row = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Открытая сделка; у каждой — свой контакт, если он не назван. */
  async function dealOf(contactId?: string): Promise<string> {
    const row = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline,
        stage_id: stage,
        owner_id: admin.id,
        primary_contact_id: contactId ?? (await contactOf()),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  interface TaskOptions {
    dealId?: string
    contactIds?: string[]
    ownerId?: string
    done?: boolean
    trashed?: boolean
  }

  async function taskOf(options: TaskOptions): Promise<string> {
    const ownerId = options.ownerId ?? admin.id
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: project,
        type_id: taskType,
        subject: `Таємна тема ${++counter}`,
        start_date: '2026-12-28',
        end_date: '2026-12-29',
        owner_id: ownerId,
        deal_id: options.dealId ?? null,
        created_by: ownerId,
        done_at: options.done ? new Date('2026-12-20T10:00:00Z') : null,
        done_by: options.done ? ownerId : null,
        deleted_at: options.trashed ? new Date('2026-12-21T10:00:00Z') : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const contactId of options.contactIds ?? []) {
      await h.owner
        .insertInto('task_contact')
        .values({ project_id: project, task_id: id, contact_id: contactId })
        .execute()
    }
    return id
  }

  /** Всё, чего слияние не должно менять. */
  const stateOf = (id: string) =>
    h.owner
      .selectFrom('task')
      .select(['owner_id', 'subject', 'start_date', 'end_date', 'done_at', 'done_by', 'deleted_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()

  const dealOfTask = async (id: string) =>
    (
      await h.owner
        .selectFrom('task')
        .select('deal_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).deal_id

  const peopleOf = async (id: string) =>
    (
      await h.owner
        .selectFrom('task_contact')
        .select('contact_id')
        .where('task_id', '=', id)
        .orderBy('contact_id')
        .execute()
    ).map((row) => row.contact_id)

  const historyOf = (id: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['field', 'before', 'after', 'actor_id'])
      .where('entity_type', '=', 'task')
      .where('entity_id', '=', id)
      .orderBy('recorded_at')
      .execute()

  const eventsOf = async (id: string) =>
    (
      await h.owner
        .selectFrom('webhook_event')
        .select(['type', 'body'])
        .where('entity_id', '=', id)
        .orderBy('created_at')
        .execute()
    ).map((row) => row.type)

  const ROUTE = { deal: 'deals', contact: 'contacts' } as const
  type Entity = keyof typeof ROUTE
  const body = (entity: Entity, mergedId: string) => ({ [`merge_${entity}_id`]: mergedId })

  const send = (entity: Entity, survivorId: string, mergedId: string, user = admin) =>
    call('POST', `/v1/${ROUTE[entity]}/${survivorId}/merge`, body(entity, mergedId), user)

  /** Сливает `mergedId` в `survivorId`; ответ — id слияния. */
  async function merge(entity: Entity, survivorId: string, mergedId: string, user = admin) {
    const done = await json<{ merge: { id: string } }>(
      await send(entity, survivorId, mergedId, user),
    )
    return done.merge.id
  }

  const preview = async (entity: Entity, survivorId: string, mergedId: string, user = admin) =>
    json<{ tasks: number; tasksHidden: boolean }>(
      await call(
        'POST',
        `/v1/${ROUTE[entity]}/${survivorId}/merge/preview`,
        body(entity, mergedId),
        user,
      ),
    )

  const undo = async (mergeId: string, user = admin) =>
    (
      await json<{ skipped: UndoSkip[] }>(
        await call('POST', `/v1/merges/${mergeId}/undo`, undefined, user),
      )
    ).skipped

  const skip = (kind: string, itemId: string | null, reason: 'gone' | 'changed') =>
    expect.objectContaining({ kind, itemId, reason })

  const sorted = (...ids: string[]) => [...ids].sort()

  // ---- Сделки --------------------------------------------------------------------------------

  describe('сделки', () => {
    it('открытая, выполненная, чужая и лежащая в корзине задачи второй сделки переходят как есть', async () => {
      const [survivor, merged] = [await dealOf(), await dealOf()]
      const open = await taskOf({ dealId: merged })
      const done = await taskOf({ dealId: merged, done: true })
      const foreign = await taskOf({ dealId: merged, ownerId: own.id })
      const trashed = await taskOf({ dealId: merged, trashed: true })
      const kept = await taskOf({ dealId: survivor })
      const elsewhere = await taskOf({ dealId: await dealOf() })
      const all = [open, done, foreign, trashed]
      const before = await Promise.all(all.map(stateOf))

      expect(await preview('deal', survivor, merged)).toMatchObject({
        tasks: 4,
        tasksHidden: false,
      })
      expect(await dealOfTask(open)).toBe(merged)
      await merge('deal', survivor, merged)

      expect(await Promise.all(all.map(dealOfTask))).toEqual(all.map(() => survivor))
      expect(await Promise.all(all.map(stateOf))).toEqual(before)
      for (const id of all) {
        expect(await historyOf(id)).toEqual([
          { field: 'dealId', before: merged, after: survivor, actor_id: admin.id },
        ])
      }
      expect(await eventsOf(open)).toEqual(['task.updated'])
      // О задаче в корзине внешним системам уже сообщили «удалена».
      expect(await eventsOf(trashed)).toEqual([])
      expect(await dealOfTask(elsewhere)).not.toBe(survivor)
      expect(await historyOf(kept)).toEqual([])
    })

    it('откат возвращает ровно перешедшие задачи; задача, поставленная после слияния, остаётся', async () => {
      const [survivor, merged] = [await dealOf(), await dealOf()]
      const moved = await taskOf({ dealId: merged })
      const trashed = await taskOf({ dealId: merged, trashed: true })
      const kept = await taskOf({ dealId: survivor })
      const mergeId = await merge('deal', survivor, merged)
      const later = await taskOf({ dealId: survivor })

      expect(await undo(mergeId)).toEqual([])
      expect(await Promise.all([moved, trashed, kept, later].map(dealOfTask))).toEqual([
        merged,
        merged,
        survivor,
        survivor,
      ])
      expect((await historyOf(moved)).at(-1)).toMatchObject({ before: survivor, after: merged })
      expect(await eventsOf(moved)).toEqual(['task.updated', 'task.updated'])
      expect((await stateOf(trashed)).deleted_at).not.toBeNull()
    })

    it('откат не затирает поздние правки: привязанная к другой сделке, отвязанная и удалённая названы', async () => {
      const [survivor, merged, other] = [await dealOf(), await dealOf(), await dealOf()]
      const [relinked, unlinked, purged, edited, dropped] = [
        await taskOf({ dealId: merged }),
        await taskOf({ dealId: merged }),
        await taskOf({ dealId: merged }),
        await taskOf({ dealId: merged }),
        await taskOf({ dealId: merged }),
      ]
      const mergeId = await merge('deal', survivor, merged)
      await json(await call('PATCH', `/v1/tasks/${relinked}`, { dealId: other }))
      await json(await call('PATCH', `/v1/tasks/${unlinked}`, { dealId: null }))
      expect((await call('DELETE', `/v1/tasks/${purged}`)).status).toBe(204)
      expect((await call('DELETE', `/v1/tasks/${purged}/permanent`)).status).toBe(204)
      await json(
        await call('PATCH', `/v1/tasks/${edited}`, {
          subject: 'Нова тема',
          startDate: '2027-01-05',
          ownerId: own.id,
        }),
      )
      await json(await call('POST', `/v1/tasks/${edited}/complete`, {}))
      expect((await call('DELETE', `/v1/tasks/${dropped}`)).status).toBe(204)
      const before = await stateOf(edited)

      const skipped = await undo(mergeId)
      expect(skipped).toHaveLength(3)
      expect(skipped).toEqual(
        expect.arrayContaining([
          skip('task', relinked, 'changed'),
          skip('task', unlinked, 'changed'),
          skip('task', purged, 'gone'),
        ]),
      )
      expect(await dealOfTask(relinked)).toBe(other)
      expect(await dealOfTask(unlinked)).toBeNull()
      // Правка остальных полей остаётся, а сама задача возвращается ко второй сделке.
      expect(before.subject).toBe('Нова тема')
      expect(await stateOf(edited)).toEqual(before)
      expect(await dealOfTask(edited)).toBe(merged)
      // Убранная в корзину возвращается к ней в корзине, как заметка (crm-intake/spec.md).
      expect(await dealOfTask(dropped)).toBe(merged)
      expect((await stateOf(dropped)).deleted_at).not.toBeNull()
    })

    it('слияние, сделанное до переноса задач, откатывается: задачи остаются у своей сделки', async () => {
      const [survivor, merged] = [await dealOf(), await dealOf()]
      const task = await taskOf({ dealId: merged })
      const mergeId = await merge('deal', survivor, merged)
      // Так выглядит прежнее слияние: задача на скрытой сделке, в записи слияния её нет.
      await h.owner.deleteFrom('merge_moved_item').where('merge_id', '=', mergeId).execute()
      await h.owner.updateTable('task').set({ deal_id: merged }).where('id', '=', task).execute()
      const newer = await taskOf({ dealId: survivor })
      expect(await undo(mergeId)).toEqual([])
      expect(await dealOfTask(task)).toBe(merged)
      expect(await dealOfTask(newer)).toBe(survivor)
    })

    it('цепочка слияний: задача идёт до последней сделки и возвращается по шагам', async () => {
      const [first, second, third] = [await dealOf(), await dealOf(), await dealOf()]
      const task = await taskOf({ dealId: first })
      const one = await merge('deal', second, first)
      const two = await merge('deal', third, second)
      expect(await dealOfTask(task)).toBe(third)
      expect(await undo(two)).toEqual([])
      expect(await dealOfTask(task)).toBe(second)
      expect(await undo(one)).toEqual([])
      expect(await dealOfTask(task)).toBe(first)
    })
  })

  // ---- Контакты ------------------------------------------------------------------------------

  describe('контакты', () => {
    it('связи задач переходят; общая задача связана с оставшимся один раз; остальные люди на месте', async () => {
      const [survivor, merged, third] = [await contactOf(), await contactOf(), await contactOf()]
      const single = await taskOf({ contactIds: [merged] })
      const shared = await taskOf({ contactIds: [survivor, merged, third], done: true })
      const trashed = await taskOf({ contactIds: [merged], trashed: true })
      const elsewhere = await taskOf({ contactIds: [third] })
      const before = await Promise.all([single, shared, trashed].map(stateOf))

      expect(await preview('contact', survivor, merged)).toMatchObject({
        tasks: 3,
        tasksHidden: false,
      })
      const mergeId = await merge('contact', survivor, merged)
      expect(await peopleOf(single)).toEqual([survivor])
      expect(await peopleOf(shared)).toEqual(sorted(survivor, third))
      expect(await peopleOf(trashed)).toEqual([survivor])
      expect(await peopleOf(elsewhere)).toEqual([third])
      expect(await Promise.all([single, shared, trashed].map(stateOf))).toEqual(before)
      expect(await historyOf(shared)).toEqual([
        {
          field: 'contactIds',
          before: sorted(survivor, merged, third),
          after: sorted(survivor, third),
          actor_id: admin.id,
        },
      ])
      expect(await eventsOf(single)).toEqual(['task.updated'])
      expect(await eventsOf(trashed)).toEqual([])

      expect(await undo(mergeId)).toEqual([])
      expect(await peopleOf(single)).toEqual([merged])
      expect(await peopleOf(shared)).toEqual(sorted(survivor, merged, third))
      expect(await peopleOf(trashed)).toEqual([merged])
      expect(await peopleOf(elsewhere)).toEqual([third])
    })

    it('откат не затирает поздние правки людей задачи; удалённая и изменённая названы', async () => {
      const [survivor, merged, third] = [await contactOf(), await contactOf(), await contactOf()]
      const [replaced, sharedOff, added, purged] = [
        await taskOf({ contactIds: [merged] }),
        await taskOf({ contactIds: [survivor, merged] }),
        await taskOf({ contactIds: [merged] }),
        await taskOf({ contactIds: [merged] }),
      ]
      const mergeId = await merge('contact', survivor, merged)
      await json(await call('PATCH', `/v1/tasks/${replaced}`, { contactIds: [third] }))
      await json(await call('PATCH', `/v1/tasks/${sharedOff}`, { contactIds: [] }))
      await json(await call('PATCH', `/v1/tasks/${added}`, { contactIds: [survivor, third] }))
      expect((await call('DELETE', `/v1/tasks/${purged}`)).status).toBe(204)
      expect((await call('DELETE', `/v1/tasks/${purged}/permanent`)).status).toBe(204)
      const later = await taskOf({ contactIds: [survivor] })

      const skipped = await undo(mergeId)
      expect(skipped).toHaveLength(3)
      expect(skipped).toEqual(
        expect.arrayContaining([
          skip('task_contact', replaced, 'changed'),
          skip('task_contact', sharedOff, 'changed'),
          skip('task_contact', purged, 'gone'),
        ]),
      )
      expect(await peopleOf(replaced)).toEqual([third])
      expect(await peopleOf(sharedOff)).toEqual([])
      expect(await peopleOf(added)).toEqual(sorted(merged, third))
      expect(await peopleOf(later)).toEqual([survivor])
    })

    it('вместе с контактами объединены выбранные сделки: задачи сделки переходят, откат возвращает и называет изменённую', async () => {
      const [survivor, merged] = [await contactOf(), await contactOf()]
      const [kept, hidden] = [await dealOf(survivor), await dealOf(merged)]
      const both = await taskOf({ dealId: hidden, contactIds: [merged] })
      const relinked = await taskOf({ dealId: hidden })
      const done = await json<{ merge: { id: string } }>(
        await call('POST', `/v1/contacts/${survivor}/merge`, {
          merge_contact_id: merged,
          deal_pairs: [{ keep_deal_id: kept, merge_deal_id: hidden }],
        }),
      )
      const mergeId = done.merge.id
      expect(await dealOfTask(both)).toBe(kept)
      expect(await peopleOf(both)).toEqual([survivor])
      await json(await call('PATCH', `/v1/tasks/${relinked}`, { dealId: null }))

      expect(await undo(mergeId)).toEqual([skip('task', relinked, 'changed')])
      expect(await dealOfTask(both)).toBe(hidden)
      expect(await peopleOf(both)).toEqual([merged])
      expect(await dealOfTask(relinked)).toBeNull()
    })
  })

  // ---- Права ---------------------------------------------------------------------------------

  describe('права: слияние не показывает закрытых задач', () => {
    const cases = [
      ['deal', 'task'],
      ['contact', 'task_contact'],
    ] as const
    const linked = (entity: Entity, id: string) =>
      entity === 'deal' ? { dealId: id } : { contactIds: [id] }
    const pairOf = async (entity: Entity) =>
      entity === 'deal' ? [await dealOf(), await dealOf()] : [await contactOf(), await contactOf()]
    const unlink = (entity: Entity) => (entity === 'deal' ? { dealId: null } : { contactIds: [] })

    it.each(cases)(
      '%s: предпросмотр считает только видимые, о закрытых — без числа',
      async (entity) => {
        const [survivor = '', merged = ''] = await pairOf(entity)
        const mine = await taskOf({ ...linked(entity, merged), ownerId: own.id })
        const foreign = [await taskOf(linked(entity, merged)), await taskOf(linked(entity, merged))]
        expect(await preview(entity, survivor, merged, own)).toMatchObject({
          tasks: 1,
          tasksHidden: true,
        })
        expect(await preview(entity, survivor, merged, blind)).toMatchObject({
          tasks: 0,
          tasksHidden: true,
        })
        const text = await (await send(entity, survivor, merged, own)).text()
        for (const id of foreign) expect(text).not.toContain(id)
        expect(text).not.toContain('Таємна тема')
        // Перешли все, а видит он по-прежнему одну.
        const list = await json<{ data: { id: string }[] }>(
          await call('GET', `/v1/tasks?${entity}=${survivor}`, undefined, own),
        )
        expect(list.data.map((task) => task.id)).toEqual([mine])
        for (const id of foreign) {
          expect((await call('GET', `/v1/tasks/${id}`, undefined, own)).status).toBe(404)
        }
      },
    )

    it.each(cases)(
      '%s: итог отката называет свою задачу, о чужих — одна строка',
      async (entity, kind) => {
        const [survivor = '', merged = ''] = await pairOf(entity)
        const mine = await taskOf({ ...linked(entity, merged), ownerId: own.id })
        const foreign = [await taskOf(linked(entity, merged)), await taskOf(linked(entity, merged))]
        const purged = await taskOf(linked(entity, merged))
        const mergeId = await merge(entity, survivor, merged, own)
        for (const id of [mine, ...foreign]) {
          await json(await call('PATCH', `/v1/tasks/${id}`, unlink(entity)))
        }
        await h.owner.deleteFrom('task').where('id', '=', purged).execute()
        const skipped = await undo(mergeId, own)
        expect(skipped).toHaveLength(2)
        expect(skipped).toEqual([
          skip(kind, mine, 'changed'),
          { kind: 'hidden_task', itemId: null, field: null, value: null, reason: 'changed' },
        ])
        // Журнал проекта пишет пропуски целиком.
        const entry = await h.owner
          .selectFrom('audit_log')
          .select('details')
          .where('project_id', '=', project)
          .where('action', '=', `${entity}.unmerged`)
          .where(sql<boolean>`details ->> 'mergeId' = ${mergeId}`)
          .limit(1)
          .executeTakeFirstOrThrow()
        expect((entry.details as { skipped: unknown[] }).skipped).toHaveLength(4)
      },
    )
  })

  // ---- Одновременно --------------------------------------------------------------------------

  async function lockWaiters(): Promise<number> {
    const { rows } = await sql<{ n: string }>`
      select count(*) as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `.execute(h.owner)
    return Number(rows[0]?.n ?? 0)
  }

  async function waitForWaiters(n: number, what: string) {
    for (let i = 0; i < 500; i++) {
      if ((await lockWaiters()) >= n) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`не дождались ${n} ожидающих блокировку: ${what}`)
  }

  describe('одновременно', () => {
    /** Пара записей с задачей второй и сама вторая: что держит и чего ждёт перенос из Pipedrive. */
    async function pairWithTask(entity: Entity) {
      if (entity === 'deal') {
        const [survivor, merged] = [await dealOf(), await dealOf()]
        return { survivor, merged, task: await taskOf({ dealId: merged }) }
      }
      const [survivor, merged] = [await contactOf(), await contactOf()]
      return { survivor, merged, task: await taskOf({ contactIds: [merged] }) }
    }

    // Перенос из Pipedrive держит задачу и потом берёт её сделку или людей (внешний ключ): он
    // должен дойти до конца, а не стать жертвой взаимной блокировки.
    it.each([
      ['deal', 'слияние'],
      ['deal', 'откат'],
      ['contact', 'слияние'],
      ['contact', 'откат'],
    ] as const)(
      '%s, %s: другой держит задачу и потом берёт запись — оба проходят',
      async (entity, action) => {
        const { survivor, merged, task } = await pairWithTask(entity)
        const mergeId = action === 'откат' ? await merge(entity, survivor, merged) : null
        let running: Promise<Response> | undefined
        await h.owner.transaction().execute(async (trx) => {
          await sql`select id from task where id = ${task} for update`.execute(trx)
          running =
            mergeId === null
              ? send(entity, survivor, merged)
              : call('POST', `/v1/merges/${mergeId}/undo`)
          // Слияние уже взяло записи: ждать задачу оно не должно.
          await new Promise((resolve) => setTimeout(resolve, 300))
          await sql`
            select id from ${sql.table(entity)} where id = ${survivor} for key share
          `.execute(trx)
        })
        await json((await running) as Response)
        if (entity === 'deal') {
          expect(await dealOfTask(task)).toBe(mergeId === null ? survivor : merged)
        } else {
          expect(await peopleOf(task)).toEqual([mergeId === null ? survivor : merged])
        }
      },
    )

    it('задачу держат долго: 409 MERGE_RETRY, ничего не изменилось, повтор проходит', async () => {
      const { survivor, merged, task } = await pairWithTask('deal')
      await h.owner.transaction().execute(async (trx) => {
        await sql`select id from task where id = ${task} for update`.execute(trx)
        const res = await send('deal', survivor, merged)
        expect(res.status).toBe(409)
        expect((await problemOf(res)).code).toBe('MERGE_RETRY')
      })
      expect(await dealOfTask(task)).toBe(merged)
      expect(
        await h.owner
          .selectFrom('merge_record')
          .select('id')
          .where('merged_id', '=', merged)
          .execute(),
      ).toEqual([])
      await merge('deal', survivor, merged)
      expect(await dealOfTask(task)).toBe(survivor)
    })

    it('«виконано» задачи сделки второго контакта, пока идёт слияние контактов: оба проходят', async () => {
      const [survivor, merged] = [await contactOf(), await contactOf()]
      const deal = await dealOf(merged)
      const task = await taskOf({ dealId: deal, contactIds: [merged] })
      let completing: Promise<Response> | undefined
      let merging: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // «Виконано» берёт сделку и встаёт на задаче; слияние приходит следом.
        await sql`select id from task where id = ${task} for update`.execute(trx)
        completing = call('POST', `/v1/tasks/${task}/complete`, {})
        await waitForWaiters(1, '«виконано» ждёт задачу')
        merging = send('contact', survivor, merged)
        await waitForWaiters(2, 'слияние ждёт сделку')
      })
      await json((await completing) as Response)
      await json((await merging) as Response)
      expect(await peopleOf(task)).toEqual([survivor])
      expect((await stateOf(task)).done_at).not.toBeNull()
    })

    it('задачу привязывают ко второму контакту, пока его сливают: связи со скрытым не остаётся', async () => {
      const [survivor, merged] = [await contactOf(), await contactOf()]
      const task = await taskOf({ contactIds: [merged] })
      const other = await taskOf({})
      let merging: Promise<Response> | undefined
      let linking: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`select id from contact where id = ${merged} for update`.execute(trx)
        merging = send('contact', survivor, merged)
        await waitForWaiters(1, 'слияние ждёт контакт')
        linking = call('PATCH', `/v1/tasks/${other}`, { contactIds: [merged] })
        await waitForWaiters(2, 'привязка ждёт контакт')
      })
      await json((await merging) as Response)
      expect([200, 404]).toContain(((await linking) as Response).status)
      expect(await peopleOf(task)).toEqual([survivor])
      expect(await peopleOf(other)).not.toContain(merged)
    })
  })

  // Правка встала на строке задачи, а слияние её уже перенесло: после ожидания у задачи другие
  // люди и сделка, и правка обязана исходить из них, а не из прочитанного до слияния.
  describe('правка ждала задачу, пока шло слияние контактов', () => {
    async function duringMerge(edit: (merged: string, task: string) => Promise<Response>) {
      const [survivor, merged] = [await contactOf(), await contactOf()]
      const task = await taskOf({ contactIds: [merged] })
      const { id: note } = await h.owner
        .insertInto('note')
        .values({ project_id: project, contact_id: merged, text: 'Нотатка', author_id: admin.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      let merging: Promise<Response> | undefined
      let editing: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Задачи слияние переносит раньше заметок: оно встаёт на заметке, уже держа задачу.
        await sql`select id from note where id = ${note} for update`.execute(trx)
        merging = send('contact', survivor, merged)
        await waitForWaiters(1, 'слияние ждёт заметку')
        editing = edit(merged, task)
        await waitForWaiters(2, 'правка ждёт задачу')
      })
      const { merge: record } = await json<{ merge: { id: string } }>((await merging) as Response)
      return { survivor, merged, task, mergeId: record.id, res: (await editing) as Response }
    }

    const peopleHistory = async (task: string) =>
      (await historyOf(task)).filter((row) => row.field === 'contactIds')

    it('список людей со слитым контактом: 404, связь с оставшимся цела, отмена её возвращает', async () => {
      const extra = await contactOf()
      const { survivor, merged, task, mergeId, res } = await duringMerge((second, id) =>
        call('PATCH', `/v1/tasks/${id}`, { contactIds: [second, extra] }),
      )
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toMatchObject({
        code: 'CONTACT_NOT_FOUND',
        details: { contactId: merged },
      })
      expect(await peopleOf(task)).toEqual([survivor])
      expect(await peopleHistory(task)).toHaveLength(1)
      expect(await undo(mergeId)).toEqual([])
      expect(await peopleOf(task)).toEqual([merged])
    })

    /** Массовое действие с задачей — до конца; ответ — её итог. */
    async function bulk(action: string, id: string, params = {}): Promise<Response> {
      const ops = bulkOperations(h, TASK_BULK_REGISTRY, project)
      const job = await ops.bulk(admin, action, [id], params)
      expect(job).toMatchObject({ status: 'done', failed: 0 })
      return Response.json(job)
    }

    it.each([
      ['тема', (id: string) => call('PATCH', `/v1/tasks/${id}`, { subject: 'Нова тема' })],
      ['массовое «виконано»', (id: string) => bulk('tasks.complete', id)],
      ['массовая передача', (id: string) => bulk('tasks.assign', id, { ownerId: own.id })],
    ])('%s: проходит, люди — от слияния, лишней записи о людях нет', async (_name, edit) => {
      const { survivor, merged, task, res } = await duringMerge((_second, id) => edit(id))
      await json(res)
      expect(await peopleOf(task)).toEqual([survivor])
      expect(await peopleHistory(task)).toEqual([
        { field: 'contactIds', before: [merged], after: [survivor], actor_id: admin.id },
      ])
      expect(await historyOf(task)).not.toHaveLength(1)
    })

    it('сделка и организация: правка темы видит новую сделку и прежнюю организацию', async () => {
      const [survivor, merged] = [await contactOf(), await contactOf()]
      const [kept, hidden] = [await dealOf(survivor), await dealOf(merged)]
      const { id: organization } = await h.owner
        .insertInto('organization')
        .values({ project_id: project, name: `ТОВ Вигадане ${++counter}` })
        .returning('id')
        .executeTakeFirstOrThrow()
      const task = await taskOf({ dealId: hidden, contactIds: [merged] })
      await h.owner
        .updateTable('task')
        .set({ organization_id: organization })
        .where('id', '=', task)
        .execute()
      const { id: note } = await h.owner
        .insertInto('note')
        .values({ project_id: project, contact_id: merged, text: 'Нотатка', author_id: admin.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      let merging: Promise<Response> | undefined
      let renaming: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`select id from note where id = ${note} for update`.execute(trx)
        merging = call('POST', `/v1/contacts/${survivor}/merge`, {
          merge_contact_id: merged,
          deal_pairs: [{ keep_deal_id: kept, merge_deal_id: hidden }],
        })
        await waitForWaiters(1, 'слияние ждёт заметку')
        renaming = call('PATCH', `/v1/tasks/${task}`, { subject: 'Нова тема' })
        await waitForWaiters(2, 'правка ждёт задачу')
      })
      await json((await merging) as Response)
      expect(await json((await renaming) as Response)).toMatchObject({
        subject: 'Нова тема',
        dealId: kept,
        organizationId: organization,
        contactIds: [survivor],
      })
      expect(await dealOfTask(task)).toBe(kept)
      expect((await historyOf(task)).map((row) => row.field).sort()).toEqual([
        'contactIds',
        'dealId',
        'subject',
      ])
    })
  })

  // Миграция 0066_merged_tasks (packages/db/src/merged-tasks.test.ts) — на прежнем слиянии.
  describe('прежнее слияние после миграции', () => {
    it.each(['deal', 'contact'] as const)(
      '%s: задачи у оставшейся записи, отмена возвращает их второй',
      async (entity) => {
        const [survivor, merged] =
          entity === 'deal'
            ? [await dealOf(), await dealOf()]
            : [await contactOf(), await contactOf()]
        const mergeId = await merge(entity, survivor, merged)
        // Прежний код задач не переносил: они остались у скрытой записи.
        const task = await taskOf(
          entity === 'deal' ? { dealId: merged } : { contactIds: [merged, survivor].sort() },
        )
        const holds = async () =>
          entity === 'deal' ? [await dealOfTask(task)] : await peopleOf(task)

        await moveLeftTasks(h.owner as Kysely<unknown>)
        expect(await holds()).toEqual([survivor])
        expect(await undo(mergeId)).toEqual([])
        expect(await holds()).toEqual(entity === 'deal' ? [merged] : sorted(merged, survivor))
      },
    )
  })

  it('чужой проект: слияние не видит и не двигает его задач', async () => {
    const foreign = (await h.createProject(admin, 'Інший проєкт')).id
    const type = await h.owner
      .insertInto('task_type')
      .values({ project_id: foreign, name: 'Дзвінок (інший)', icon: 'call', sort: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const id = randomUUID()
    await h.owner
      .insertInto('task')
      .values({
        id,
        project_id: foreign,
        type_id: type.id,
        subject: 'Чужа',
        start_date: '2026-12-28',
        end_date: '2026-12-28',
        owner_id: admin.id,
        created_by: admin.id,
      } as never)
      .execute()
    const [survivor, merged] = [await dealOf(), await dealOf()]
    await merge('deal', survivor, merged)
    expect(await dealOfTask(id)).toBeNull()
    expect(await historyOf(id)).toEqual([])
  })
})
