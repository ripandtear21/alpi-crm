import { randomInt, randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import type { MemberListEntry, TeamSummary } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadMemberAccess } from '../roles/access.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { problemOf } from '../testing/problem.ts'
import type { DealOwner } from './board.ts'
import { assignDeals } from './bulk.ts'
import type { DealView } from './store.ts'
import { transferDeals } from './transfer.ts'

// Ответственный передаёт свою сделку (тикет crm-pipedrive-look/78): любому действующему участнику
// проекта, без права «передача сделок» и без проверки охвата нового ответственного. Чужая сделка,
// общая очередь, снятие ответственного и создание — как раньше. На настоящем PostgreSQL, API ходит
// ролью приложения. Имена и телефоны — вымышленные.

describe('ответственный передаёт свою сделку', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let pipeline: string
  let stages: string[]
  let requiredStage: string
  /** Менеджеры без команды: сделки — только свои. */
  let manager: SignedInUser
  let colleague: SignedInUser
  /** Тимлид и менеджер его команды. */
  let lead: SignedInUser
  let mate: SignedInUser
  /** Видит все сделки, меняет только свои; без «передачи сделок». */
  let readAll: SignedInUser
  /** Видит и меняет все сделки; без «передачи сделок». */
  let writeAll: SignedInUser
  /** Только смотрит сделки. */
  let viewer: SignedInUser
  /** Участник проекта, отключён. */
  let disabled: SignedInUser
  /** Участник только другого проекта. */
  let stranger: SignedInUser

  const call = (user: SignedInUser, method: Method, path: string, body?: unknown) =>
    user.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  async function json<T>(res: Response, status = 200): Promise<T> {
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(status)
    return (await res.json()) as T
  }

  /** Код ответа и код отказа одной парой. */
  const refusal = async (res: Response) => [res.status, (await problemOf(res)).code]

  /** Сделка ответственного `ownerId` со своим новым контактом (создаёт администратор). */
  async function dealOf(ownerId: string | null): Promise<DealView> {
    return json<DealView>(
      await call(admin, 'POST', '/v1/deals', {
        title: 'Угода',
        pipelineId: pipeline,
        contact: {
          firstName: 'Олена',
          lastName: 'Вигадана',
          phones: [`+38067${randomInt(1_000_000, 9_999_999)}`],
        },
        ownerId,
      }),
      201,
    )
  }

  const ownerOf = async (dealId: string) =>
    (
      await h.owner
        .selectFrom('deal')
        .select('owner_id')
        .where('id', '=', dealId)
        .executeTakeFirstOrThrow()
    ).owner_id

  const ownerHistory = (dealId: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['before', 'after', 'actor_id'])
      .where('entity_id', '=', dealId)
      .where('field', '=', 'ownerId')
      .orderBy('occurred_at')
      .execute()

  /** Оба пути одиночной смены ответственного: `PUT` карточки и списка и действие `owner`. */
  const PATHS = [
    ['PUT', ''],
    ['POST', '/owner'],
  ] as const
  const give = (
    user: SignedInUser,
    dealId: string,
    ownerId: string | null,
    [method, action]: readonly ['PUT' | 'POST', '' | '/owner'] = PATHS[0],
  ) => call(user, method, `/v1/deals/${dealId}${action}`, { ownerId })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_own_transfer')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Своя угода')).id
    const other = (await h.createProject(admin, 'Інший проєкт')).id
    const users = await Promise.all(Array.from({ length: 9 }, () => h.signIn()))
    ;[manager, colleague, lead, mate, readAll, writeAll, viewer, disabled, stranger] = users as [
      SignedInUser,
      SignedInUser,
      SignedInUser,
      SignedInUser,
      SignedInUser,
      SignedInUser,
      SignedInUser,
      SignedInUser,
      SignedInUser,
    ]
    for (const user of [manager, colleague, mate, disabled]) {
      await h.addMember(project, user.id, 'manager')
    }
    await h.addMember(project, lead.id, 'teamlead')
    await h.addMember(other, stranger.id, 'manager')
    for (const [user, name, permissions] of [
      [
        readAll,
        'Бачить усе',
        {
          actions: { deals: ['view', 'create', 'edit'] },
          scopes: { deals: { read: 'all', write: 'own' } },
        },
      ],
      [
        writeAll,
        'Змінює усе',
        {
          actions: { deals: ['view', 'create', 'edit'] },
          scopes: { deals: { read: 'all', write: 'all' } },
        },
      ],
      [viewer, 'Лише дивиться', { actions: { deals: ['view'] } }],
    ] as const) {
      const role = await h.owner
        .insertInto('role')
        .values({ project_id: project, name, permissions: JSON.stringify(permissions) })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: project, user_id: user.id, role_id: role.id })
        .execute()
    }
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('user_id', '=', disabled.id)
      .execute()
    const team = await json<TeamSummary>(
      await call(admin, 'POST', '/teams', { name: 'Команда', leadUserId: lead.id }),
      201,
    )
    await json(await call(admin, 'PUT', `/members/${mate.id}/team`, { teamId: team.id }))

    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'own', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stages = []
    for (const [index, name] of ['Новий лід', 'Рішення'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    requiredStage = stages[1] ?? ''
  })

  afterAll(async () => {
    await h?.stop()
  })

  it.each(PATHS)(
    'менеджер — участнику вне своего охвата (%s /v1/deals/:id%s): успех, история, сделка ушла',
    async (...path) => {
      const deal = await dealOf(manager.id)
      const given = await json<DealView>(await give(manager, deal.id, colleague.id, path))
      // Ответ — та же сделка с новым ответственным: ничего, чего менеджер не видел до передачи.
      expect(given).toEqual({ ...deal, ownerId: colleague.id, updatedAt: given.updatedAt })
      expect(await ownerOf(deal.id)).toBe(colleague.id)
      expect((await ownerHistory(deal.id)).at(-1)).toEqual({
        before: manager.id,
        after: colleague.id,
        actor_id: manager.id,
      })
      // Прежнему ответственному сделки больше нет: ни прочитать, ни забрать обратно.
      expect(await refusal(await call(manager, 'GET', `/v1/deals/${deal.id}`))).toEqual([
        404,
        'DEAL_NOT_FOUND',
      ])
      expect(await refusal(await give(manager, deal.id, manager.id, path))).toEqual([
        404,
        'DEAL_NOT_FOUND',
      ])
      expect(await ownerOf(deal.id)).toBe(colleague.id)
    },
  )

  it.each(PATHS)(
    'чужая сделка, общая очередь и снятие ответственного (%s /v1/deals/:id%s) — отказ, как раньше',
    async (...path) => {
      const foreign = await dealOf(colleague.id)
      const queued = await dealOf(null)
      const mine = await dealOf(manager.id)
      const denied = [403, 'PERMISSION_DENIED']
      expect(await refusal(await give(manager, foreign.id, manager.id, path))).toEqual([
        404,
        'DEAL_NOT_FOUND',
      ])
      // Чужая видна или даже доступна для изменения — ответственного без права не сменить.
      expect(await refusal(await give(readAll, foreign.id, manager.id, path))).toEqual(denied)
      expect(await refusal(await give(writeAll, foreign.id, manager.id, path))).toEqual(denied)
      expect(await refusal(await give(writeAll, foreign.id, writeAll.id, path))).toEqual(denied)
      expect(await refusal(await give(manager, queued.id, colleague.id, path))).toEqual(denied)
      expect(await refusal(await give(manager, mine.id, null, path))).toEqual(denied)
      expect(await ownerOf(foreign.id)).toBe(colleague.id)
      expect(await ownerOf(queued.id)).toBeNull()
      expect(await ownerOf(mine.id)).toBe(manager.id)
    },
  )

  it('новая сделка сразу на коллегу — отказ, как раньше', async () => {
    const mine = await dealOf(manager.id)
    const res = await call(manager, 'POST', '/v1/deals', {
      title: 'Для колеги',
      pipelineId: pipeline,
      contactId: mine.primaryContactId,
      ownerId: colleague.id,
    })
    expect(await refusal(res)).toEqual([403, 'PERMISSION_DENIED'])
  })

  it('отключённый и чужой проекту — 422 OWNER_NOT_MEMBER, ответ один и тот же', async () => {
    const deal = await dealOf(manager.id)
    for (const ownerId of [disabled.id, stranger.id, 'no-such-user']) {
      for (const path of PATHS) {
        const res = await give(manager, deal.id, ownerId, path)
        expect(res.status).toBe(422)
        expect(await problemOf(res)).toEqual({ code: 'OWNER_NOT_MEMBER' })
      }
    }
    expect(await ownerOf(deal.id)).toBe(manager.id)
  })

  it('тимлид: свою — за пределы команды, сделку подчинённого — только в команде', async () => {
    const own = await dealOf(lead.id)
    const team = await dealOf(mate.id)
    expect(await refusal(await give(lead, team.id, manager.id))).toEqual([403, 'PERMISSION_DENIED'])
    expect(await ownerOf(team.id)).toBe(mate.id)
    expect((await json<DealView>(await give(lead, own.id, manager.id))).ownerId).toBe(manager.id)
  })

  it('роль без «сделки: изменять» свою сделку не передаёт', async () => {
    const deal = await dealOf(viewer.id)
    for (const path of PATHS) {
      expect(await refusal(await give(viewer, deal.id, colleague.id, path))).toEqual([
        403,
        'PERMISSION_DENIED',
      ])
    }
    expect(await ownerOf(deal.id)).toBe(viewer.id)
  })

  it('массовая передача и передача всех сделок менеджеру закрыты', async () => {
    const deal = await dealOf(manager.id)
    const bulk = await call(manager, 'POST', '/v1/bulk-jobs', {
      action: 'deals.assign',
      selection: { ids: [deal.id] },
      params: { ownerId: colleague.id },
    })
    expect(await refusal(bulk)).toEqual([403, 'PERMISSION_DENIED'])
    const all = await call(manager, 'POST', `/v1/members/${manager.id}/transfer`, {
      kinds: ['deals'],
      toUserIds: [colleague.id],
    })
    expect(await refusal(all)).toEqual([403, 'PERMISSION_DENIED'])
    expect(await ownerOf(deal.id)).toBe(manager.id)
  })

  describe('вместе с другими полями одним запросом PUT', () => {
    it('поля меняются вместе с ответственным; негодное поле — отказ, и ответственный прежний', async () => {
      const deal = await dealOf(manager.id)
      const res = await call(manager, 'PUT', `/v1/deals/${deal.id}`, {
        ownerId: colleague.id,
        amount: -1,
      })
      expect(res.status).toBe(400)
      // Контакт вне охвата не привязать и при передаче: правила других полей прежние.
      const foreign = await dealOf(colleague.id)
      expect(
        await refusal(
          await call(manager, 'PUT', `/v1/deals/${deal.id}`, {
            ownerId: colleague.id,
            primaryContactId: foreign.primaryContactId,
          }),
        ),
      ).toEqual([404, 'CONTACT_NOT_FOUND'])
      // Этап этим запросом не меняется, `PATCH` не меняет ответственного.
      expect(
        (
          await call(manager, 'PUT', `/v1/deals/${deal.id}`, {
            ownerId: colleague.id,
            stageId: requiredStage,
          })
        ).status,
      ).toBe(400)
      expect(
        (await call(manager, 'PATCH', `/v1/deals/${deal.id}`, { ownerId: colleague.id })).status,
      ).toBe(400)
      expect(await ownerOf(deal.id)).toBe(manager.id)

      const both = await json<DealView>(
        await call(manager, 'PUT', `/v1/deals/${deal.id}`, { ownerId: colleague.id, amount: 250 }),
      )
      expect(both).toMatchObject({
        ownerId: colleague.id,
        amount: 250,
        stageId: deal.stageId,
        status: 'open',
      })
    })

    it('обязательное «всегда» поле нельзя очистить передачей; пустое с прежних времён не мешает', async () => {
      const group = await json<{ id: string }>(
        await call(admin, 'POST', '/v1/field-groups', { entity: 'deal', nameUk: 'Супровід' }),
        201,
      )
      const field = await json<{ id: string }>(
        await call(admin, 'POST', '/v1/fields', {
          groupId: group.id,
          code: 'dogovir',
          type: 'text',
          nameUk: 'Договір',
        }),
        201,
      )
      const empty = await dealOf(manager.id)
      const filled = await dealOf(manager.id)
      await json(
        await call(admin, 'PUT', `/v1/deals/${filled.id}`, { custom: { dogovir: 'Д-0001' } }),
      )
      await json(
        await call(admin, 'PUT', `/v1/fields/${field.id}`, { required: { mode: 'always' } }),
      )

      const cleared = await call(manager, 'PUT', `/v1/deals/${filled.id}`, {
        ownerId: colleague.id,
        custom: { dogovir: null },
      })
      expect(await refusal(cleared)).toEqual([422, 'REQUIRED_FIELDS_MISSING'])
      expect(await ownerOf(filled.id)).toBe(manager.id)
      // Как у передачи по праву: заполненность проверяют этап и выигрыш, а не смена ответственного.
      expect((await json<DealView>(await give(manager, empty.id, colleague.id))).ownerId).toBe(
        colleague.id,
      )
      // Соседние проверки создают сделки без этого поля.
      await json(await call(admin, 'PUT', `/v1/fields/${field.id}`, { required: { mode: 'none' } }))
    })
  })

  describe('одновременная передача', () => {
    /** Ждёт, пока блокировку ждут `count` запросов, — не дольше 10 секунд. */
    async function lockWaiters(count = 1) {
      const deadline = Date.now() + 10_000
      for (;;) {
        const { rows } = await sql<{ waiting: number }>`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `.execute(h.owner)
        if ((rows[0]?.waiting ?? 0) >= count) return
        if (Date.now() > deadline) throw new Error('запрос не дошёл до блокировки')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    /** Запрос `user` приходит, пока другая транзакция передаёт его сделку `dealId` коллеге. */
    async function whileGivenToColleague(dealId: string, request: () => Promise<Response>) {
      let answer: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await trx
          .updateTable('deal')
          .set({ owner_id: colleague.id })
          .where('id', '=', dealId)
          .execute()
        answer = request()
        await lockWaiters()
      })
      return answer as Promise<Response>
    }

    it.each(PATHS)(
      'сделку уже передали (%s /v1/deals/:id%s): прежний ответственный её не меняет при любом охвате',
      async (...path) => {
        for (const [user, expected] of [
          // Сделка ушла из охвата чтения.
          [manager, [404, 'DEAL_NOT_FOUND']],
          // Видна, но больше не своя.
          [readAll, [403, 'PERMISSION_DENIED']],
          // Менять можно, но передать — только свою.
          [writeAll, [403, 'PERMISSION_DENIED']],
        ] as const) {
          const deal = await dealOf(user.id)
          const res = await whileGivenToColleague(deal.id, () => give(user, deal.id, mate.id, path))
          expect(await refusal(res)).toEqual(expected)
          expect(await ownerOf(deal.id)).toBe(colleague.id)
        }
      },
    )

    // Отключение нового ответственного в ту же секунду: сделка либо не достаётся отключённому, либо
    // досталась до отключения и видна в числе его записей (тикет crm-build/28). Порядок запросов задаёт блокировка таблицы, а не случай.
    const disable = (userId: string) => call(admin, 'POST', `/members/${userId}/disable`)
    const added: string[] = []
    async function newManager() {
      const user = await h.signIn()
      await h.addMember(project, user.id, 'manager')
      added.push(user.id)
      return user
    }
    // Списки людей ниже ждут только участников из beforeAll.
    afterAll(async () => {
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('user_id', 'in', added)
        .execute()
    })
    /** Открытых сделок за отключённым в списке участников. */
    const heldDeals = async (userId: string) => {
      const list = await json<MemberListEntry[]>(
        await call(admin, 'GET', '/members?include=records'),
      )
      const member = list.find((m) => m.userId === userId)
      expect(member?.disabled).toBe(true)
      return member?.records?.deals
    }

    it.each(PATHS)(
      'участника отключают раньше (%s /v1/deals/:id%s): передача ждёт и отвечает 422',
      async (...path) => {
        const leaving = await newManager()
        const deal = await dealOf(manager.id)
        let disabling: Promise<Response> | undefined
        let giving: Promise<Response> | undefined
        await h.owner.transaction().execute(async (trx) => {
          // Отключение записано, но не закончено: ждёт журнал.
          await sql`lock table audit_log in share mode`.execute(trx)
          disabling = disable(leaving.id)
          await lockWaiters(1)
          giving = give(manager, deal.id, leaving.id, path)
          await lockWaiters(2)
        })
        expect((await disabling)?.status).toBe(200)
        expect(await refusal((await giving) as Response)).toEqual([422, 'OWNER_NOT_MEMBER'])
        expect(await ownerOf(deal.id)).toBe(manager.id)
      },
    )

    it.each(PATHS)(
      'участнику передают раньше (%s /v1/deals/:id%s): отключение ждёт и видит сделку',
      async (...path) => {
        const receiver = await newManager()
        const deal = await dealOf(manager.id)
        let disabling: Promise<Response> | undefined
        let giving: Promise<Response> | undefined
        await h.owner.transaction().execute(async (trx) => {
          // Участник проверен, запись сделки ждёт таблицу; строку сделки прочитать можно.
          await sql`lock table deal in share mode`.execute(trx)
          giving = give(manager, deal.id, receiver.id, path)
          await lockWaiters(1)
          disabling = disable(receiver.id)
          // Не ждёт передачу — успеет закончиться: тогда ответ 200, а не 409.
          await Promise.race([lockWaiters(2), disabling])
        })
        expect((await giving)?.status).toBe(200)
        expect((await disabling)?.status).toBe(200)
        expect(await heldDeals(receiver.id)).toBe(1)
        expect(await ownerOf(deal.id)).toBe(receiver.id)
      },
    )

    // Участник получает сделку сам (тикет crm-pipedrive-look/80): `prepare` готовит данные, а
    // возвращает запрос, после которого открытая сделка — его.
    const GAINS: [string, (user: SignedInUser) => Promise<() => Promise<Response>>][] = [
      [
        '«взять в работу»',
        async (user) => {
          const queued = await dealOf(null)
          return () => call(user, 'POST', `/v1/deals/${queued.id}/take`)
        },
      ],
      [
        'создание',
        async (user) => () =>
          call(user, 'POST', '/v1/deals', {
            title: 'Моя угода',
            pipelineId: pipeline,
            contact: { firstName: 'Ірина', lastName: 'Вигадана' },
          }),
      ],
      [
        'допродажа',
        async (user) => {
          const won = await dealOf(user.id)
          await json(await call(admin, 'POST', `/v1/deals/${won.id}/win`))
          return () => call(user, 'POST', `/v1/deals/${won.id}/upsell`, { pipelineId: pipeline })
        },
      ],
    ]
    const openDealsOfUser = async (userId: string) =>
      (
        await h.owner
          .selectFrom('deal')
          .select('id')
          .where('owner_id', '=', userId)
          .where('status', '=', 'open')
          .execute()
      ).length

    it.each(GAINS)('%s: участника отключают раньше — отказ 422, сделки нет', async (_, prepare) => {
      const leaving = await newManager()
      const gain = await prepare(leaving)
      let disabling: Promise<Response> | undefined
      let gaining: Promise<Response> | undefined
      await h.owner.transaction().execute(async (trx) => {
        await sql`lock table audit_log in share mode`.execute(trx)
        disabling = disable(leaving.id)
        await lockWaiters(1)
        gaining = gain()
        await lockWaiters(2)
      })
      expect((await disabling)?.status).toBe(200)
      expect(await refusal((await gaining) as Response)).toEqual([422, 'OWNER_NOT_MEMBER'])
      expect(await openDealsOfUser(leaving.id)).toBe(0)
    })

    it.each(GAINS)(
      '%s: сделку получают раньше — отключение ждёт и видит её',
      async (_, prepare) => {
        const taker = await newManager()
        const gain = await prepare(taker)
        let disabling: Promise<Response> | undefined
        let gaining: Promise<Response> | undefined
        await h.owner.transaction().execute(async (trx) => {
          await sql`lock table deal in share mode`.execute(trx)
          gaining = gain()
          await lockWaiters(1)
          disabling = disable(taker.id)
          await Promise.race([lockWaiters(2), disabling])
        })
        expect([200, 201]).toContain((await gaining)?.status)
        expect((await disabling)?.status).toBe(200)
        expect(await heldDeals(taker.id)).toBe(1)
        expect(await openDealsOfUser(taker.id)).toBe(1)
      },
    )

    it('«взять в работу» вместе с массовой передачей и отключением: взаимной блокировки нет', async () => {
      const taker = await newManager()
      const first = await dealOf(manager.id)
      const queued = await dealOf(null)
      let disabling: Promise<Response> | undefined
      await withProject(h.appDb, project, async (trx) => {
        const access = await loadMemberAccess(trx, admin.id)
        if (!access) throw new Error('администратор не участник проекта')
        const ctx = {
          bulkJobId: randomUUID(),
          projectId: project,
          initiatorId: admin.id,
          access,
          viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' as const },
          timeZone: null,
          params: { ownerId: taker.id },
        }
        await assignDeals.apply(trx, first.id, ctx)
        disabling = disable(taker.id)
        await lockWaiters(1)
        // Отключение уже ждёт порцию, а «взять в работу» не ждёт ни его, ни порцию.
        const res = await call(taker, 'POST', `/v1/deals/${queued.id}/take`)
        expect(res.status).toBe(200)
        await assignDeals.apply(trx, queued.id, ctx)
      })
      expect((await disabling)?.status).toBe(200)
      expect(await heldDeals(taker.id)).toBe(2)
    })

    // Получателя отключили после запуска операции: её порция проверяет его ещё раз.
    it.each([
      ['массовая передача', assignDeals, () => ({ ownerId: disabled.id })],
      [
        'передача всех сделок сотрудника',
        transferDeals,
        () => ({ fromUserId: manager.id, toUserId: disabled.id }),
      ],
    ] as const)('%s: получатель уже отключён — отказ по этой сделке', async (_, action, params) => {
      const deal = await dealOf(manager.id)
      const applied = withProject(h.appDb, project, async (trx) => {
        const access = await loadMemberAccess(trx, admin.id)
        if (!access) throw new Error('администратор не участник проекта')
        await action.apply(trx, deal.id, {
          bulkJobId: randomUUID(),
          projectId: project,
          initiatorId: admin.id,
          access,
          viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' as const },
          timeZone: null,
          params: params(),
        })
      })
      await expect(applied).rejects.toMatchObject({ code: 'OWNER_NOT_MEMBER' })
      expect(await ownerOf(deal.id)).toBe(manager.id)
    })

    it('вместе с массовой передачей и отключением: взаимной блокировки нет', async () => {
      const receiver = await newManager()
      const first = await dealOf(manager.id)
      const second = await dealOf(manager.id)
      let disabling: Promise<Response> | undefined
      await withProject(h.appDb, project, async (trx) => {
        // Порция массовой передачи: каждая запись — «сделка, потом участник».
        const access = await loadMemberAccess(trx, admin.id)
        if (!access) throw new Error('администратор не участник проекта')
        const ctx = {
          bulkJobId: randomUUID(),
          projectId: project,
          initiatorId: admin.id,
          access,
          viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' as const },
          timeZone: null,
          params: { ownerId: receiver.id },
        }
        await assignDeals.apply(trx, first.id, ctx)
        disabling = disable(receiver.id)
        await lockWaiters(1)
        // Отключение уже ждёт порцию, а одиночная передача его не ждёт. Ждала бы она, держа
        // вторую сделку, — порция, дойдя до этой сделки, замкнула бы круг (40P01).
        const res = await give(manager, second.id, receiver.id)
        expect(res.status).toBe(200)
        await assignDeals.apply(trx, second.id, ctx)
      })
      expect((await disabling)?.status).toBe(200)
      expect(await heldDeals(receiver.id)).toBe(2)
    })
  })

  describe('GET /v1/deals/owners', () => {
    const owners = async (user: SignedInUser, query = '') =>
      json<DealOwner[]>(await call(user, 'GET', `/v1/deals/owners${query}`))
    const ids = (list: DealOwner[]) => list.map((owner) => owner.id).sort()
    const active = () =>
      [admin, manager, colleague, lead, mate, readAll, writeAll, viewer].map((u) => u.id).sort()

    it('for=write — все действующие участники проекта, только id и имя', async () => {
      for (const user of [manager, lead, readAll, admin]) {
        const list = await owners(user, '?for=write')
        expect(ids(list)).toEqual(active())
        for (const owner of list) expect(Object.keys(owner).sort()).toEqual(['id', 'name'])
      }
    })

    it('for=write без «сделки: изменять» — никого: передать свою сделку роль не может', async () => {
      expect(await owners(viewer, '?for=write')).toEqual([])
    })

    it('без параметра и for=filter — прежний список по охвату чтения', async () => {
      for (const query of ['', '?for=filter']) {
        expect(ids(await owners(manager, query))).toEqual([manager.id])
        expect(ids(await owners(lead, query))).toEqual([lead.id, mate.id].sort())
        expect(ids(await owners(readAll, query))).toEqual(active())
      }
      // «Власники» меню фильтров берут людей из того же прежнего списка.
      const favorite = await call(manager, 'PUT', `/v1/filter-favorites/users/${colleague.id}`)
      expect(favorite.status).toBe(404)
    })

    it('другое значение — 400', async () => {
      const res = await call(manager, 'GET', '/v1/deals/owners?for=all')
      expect(await refusal(res)).toEqual([400, 'INVALID_DEAL'])
    })
  })

  it('после передачи: новый ответственный видит контакт, заметки и открытые задачи, прежний — нет', async () => {
    const type = await h.owner
      .insertInto('task_type')
      .values({ project_id: project, name: 'Дзвінок (тест)', icon: 'call', sort: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await dealOf(manager.id)
    const contact = `/v1/contacts/${deal.primaryContactId}`
    const notes = `/v1/deals/${deal.id}/notes`
    await json(await call(manager, 'POST', notes, { text: 'Домовились на п’ятницю' }), 201)
    const task = await json<{ id: string }>(
      await call(manager, 'POST', '/v1/tasks', {
        typeId: type.id,
        subject: 'Передзвонити',
        startDate: '2026-12-10',
        dealId: deal.id,
      }),
      201,
    )
    expect((await call(colleague, 'GET', contact)).status).toBe(404)
    await json(await give(manager, deal.id, colleague.id))

    // Новый ответственный: контакт, заметки и открытая задача — вместе со сделкой (тикет 85).
    await json(await call(colleague, 'GET', contact))
    expect(JSON.stringify(await json(await call(colleague, 'GET', notes)))).toContain(
      'Домовились на п’ятницю',
    )
    expect(await json(await call(colleague, 'GET', `/v1/tasks/${task.id}`))).toMatchObject({
      ownerId: colleague.id,
      dealId: deal.id,
    })
    const page = await json<{ data: { id: string; nextTask: unknown }[] }>(
      await call(colleague, 'GET', '/v1/deals?limit=200'),
    )
    expect(page.data.find((row) => row.id === deal.id)?.nextTask).toMatchObject({
      taskId: task.id,
    })

    // Прежний: ни сделки, ни заметок, ни контакта (создавал не он), ни задачи.
    expect((await call(manager, 'GET', contact)).status).toBe(404)
    expect((await call(manager, 'GET', notes)).status).toBe(404)
    expect((await call(manager, 'GET', `/v1/tasks/${task.id}`)).status).toBe(404)
  })
})
