import { fullPermissions, SORTABLE_COLUMNS } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import type { DealsPage } from './board.ts'

// Сортировка сделок как в нашем Pipedrive (тикет crm-filters/24) на настоящем PostgreSQL, API
// ходит ролью приложения: каждое поле «Сортувати за» канбана и каждая колонка списка в обе
// стороны, пустые значения — в конце при обоих направлениях, равные — по id, страницы курсора
// без пропусков и повторов. Ожидаемый порядок считает тест по значениям, которые сам записал.
// Имена — вымышленные; тексты разных строк различаются первой буквой, поэтому порядок не зависит
// от правил сравнения строк базы.

type Key = string | number | null
type Direction = 'asc' | 'desc'

/** Ожидаемый порядок: непустые по значению, равные — по id, пустые — в конце; всё по `direction`. */
function expectedOrder(keys: ReadonlyMap<string, Key>, direction: Direction): string[] {
  const sign = direction === 'asc' ? 1 : -1
  const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0)
  const ids = [...keys.keys()]
  const filled = ids.filter((id) => keys.get(id) !== null)
  const empty = ids.filter((id) => keys.get(id) === null)
  filled.sort((a, b) => sign * (cmp(keys.get(a) as Key & {}, keys.get(b) as Key & {}) || cmp(a, b)))
  empty.sort((a, b) => sign * cmp(a, b))
  return [...filled, ...empty]
}

describe('сортировка сделок (тикет crm-filters/24)', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let mate: SignedInUser
  let projectId: string
  let counter = 0
  /** Сделки D0…D7 по порядку вставки. */
  let deals: string[] = []
  /** Ключи сортировки по колонке: id сделки → значение (null — пусто). */
  const keys = new Map<string, Map<string, Key>>()

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Все страницы выдачи по `limit` штук: id по порядку. */
  async function allPages(user: SignedInUser, params: string, limit = 2): Promise<string[]> {
    const out: string[] = []
    let cursor: string | null = null
    do {
      const url: string = `/v1/deals?status=any&archived=any&limit=${limit}&${params}${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      }`
      const page: DealsPage = await json(await user.api('GET', url, { project: projectId }))
      out.push(...page.data.map((d) => d.id))
      cursor = page.next_cursor
      expect(out.length, url).toBeLessThan(100)
    } while (cursor)
    return out
  }

  const at = (day: number, hour = 9) => new Date(Date.UTC(2026, 10, day, hour, 0, 0))

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_sort')
    admin = await h.signIn('owner')
    mate = await h.signIn()
    projectId = (await h.createProject(admin, 'Сортування')).id
    await h.addMember(projectId, mate.id, 'manager')
    await h.owner
      .updateTable('user')
      .set({ name: 'Борис Вигаданий' })
      .where('id', '=', admin.id)
      .execute()
    await h.owner
      .updateTable('user')
      .set({ name: 'Анна Вигадана' })
      .where('id', '=', mate.id)
      .execute()

    // Две воронки: «Продажі» (позиция 60, этапы 1 и 2) и «Агенти» (позиция 50, этап 1).
    const pipeline = async (name: string, position: number, stages: number) => {
      counter += 1
      const { id } = await h.owner
        .insertInto('pipeline')
        .values({ project_id: projectId, code: `sort${counter}`, name, position })
        .returning('id')
        .executeTakeFirstOrThrow()
      const ids: string[] = []
      for (let p = 1; p <= stages; p++) {
        const stage = await h.owner
          .insertInto('stage')
          .values({ project_id: projectId, pipeline_id: id, name: `Етап ${p}`, position: p })
          .returning('id')
          .executeTakeFirstOrThrow()
        ids.push(stage.id)
      }
      return { id, stages: ids }
    }
    const sales = await pipeline('Продажі', 60, 2)
    const agents = await pipeline('Агенти', 50, 1)

    const group = await h.owner
      .insertInto('lost_reason_group')
      .values({ project_id: projectId, name: 'Причини' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const reason = async (name: string) =>
      (
        await h.owner
          .insertInto('lost_reason')
          .values({ project_id: projectId, group_id: group.id, name })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    const budget = await reason('Бюджет')
    const analog = await reason('Аналог')

    const organization = async (name: string, deleted = false) =>
      (
        await h.owner
          .insertInto('organization')
          .values({
            project_id: projectId,
            name,
            deleted_at: deleted ? new Date() : null,
            deleted_by: deleted ? admin.id : null,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    const dream = await organization('Мрія')
    const alliance = await organization('Альянс')
    const quantum = await organization('Квант')
    const star = await organization('Зірка', true)

    const product = (
      await h.owner
        .insertInto('product')
        .values({ project_id: projectId, name: 'Пакет' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const taskType = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: projectId, name: 'Дзвінок', icon: 'call', sort: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id

    const fieldGroup = await json<{ id: string }>(
      await admin.api('POST', '/v1/field-groups', {
        project: projectId,
        body: { entity: 'deal', nameUk: 'Сортування' },
      }),
      201,
    )
    const score = await json<{ id: string }>(
      await admin.api('POST', '/v1/fields', {
        project: projectId,
        body: {
          groupId: fieldGroup.id,
          nameUk: 'Бал',
          nameRu: 'Балл',
          code: 'score',
          type: 'number',
        },
      }),
      201,
    )

    interface Seed {
      title: string
      pipeline: { id: string; stages: string[] }
      stage: number
      status: 'open' | 'won' | 'lost'
      lostReason?: string
      /** Причина проигрыша свободным вводом (вместо lostReason). */
      lostReasonText?: string
      amount: number
      currency: 'EUR' | 'UAH' | 'USD'
      owner: string | null
      contact: string
      organization: string | null
      createdAt: Date
      updatedAt: Date
      stageChangedAt: Date
      closedAt?: Date
      archivedAt?: Date
      expectedClose: string | null
      /** Задачи: начало (дата, время), выполнена, в корзине. */
      tasks: { date: string; time?: string; done?: boolean; deleted?: boolean }[]
      products: number
      score?: number
    }
    const seeds: Seed[] = [
      {
        title: 'Гамма',
        pipeline: sales,
        stage: 2,
        status: 'open',
        amount: 100,
        currency: 'EUR',
        owner: admin.id,
        contact: 'Ярослав',
        organization: dream,
        createdAt: at(1),
        updatedAt: at(20),
        stageChangedAt: at(5),
        expectedClose: '2026-12-20',
        tasks: [
          { date: '2026-12-10', time: '10:00' },
          { date: '2026-11-01', done: true },
          { date: '2026-11-02', done: true },
        ],
        products: 2,
        score: 5,
      },
      {
        title: 'Альфа',
        pipeline: sales,
        stage: 1,
        status: 'won',
        amount: 200,
        currency: 'UAH',
        owner: mate.id,
        contact: 'Олег',
        organization: null,
        createdAt: at(1),
        updatedAt: at(18),
        stageChangedAt: at(5),
        closedAt: at(15),
        expectedClose: null,
        tasks: [{ date: '2026-11-03', done: true, deleted: true }],
        products: 0,
      },
      {
        title: 'Дельта',
        pipeline: agents,
        stage: 1,
        status: 'lost',
        lostReason: budget,
        amount: 100,
        currency: 'EUR',
        owner: null,
        contact: 'Богдан',
        organization: alliance,
        createdAt: at(3),
        updatedAt: at(22),
        stageChangedAt: at(7),
        closedAt: at(12),
        expectedClose: '2026-12-05',
        tasks: [{ date: '2026-11-04', done: true }],
        products: 1,
        score: 12,
      },
      {
        title: 'Бета',
        pipeline: sales,
        stage: 1,
        status: 'open',
        amount: 0,
        currency: 'USD',
        owner: admin.id,
        contact: 'Віра',
        organization: dream,
        createdAt: at(4),
        updatedAt: at(19),
        stageChangedAt: at(8),
        archivedAt: at(25),
        expectedClose: '2026-12-20',
        tasks: [{ date: '2026-12-08' }, { date: '2026-12-09', time: '08:00' }],
        products: 1,
        score: 5,
      },
      {
        title: 'Жета',
        pipeline: sales,
        stage: 2,
        status: 'won',
        amount: 200,
        currency: 'UAH',
        owner: mate.id,
        contact: 'Галина',
        organization: star,
        createdAt: at(5),
        updatedAt: at(17),
        stageChangedAt: at(9),
        closedAt: at(16),
        expectedClose: null,
        tasks: [
          { date: '2026-11-05', done: true },
          { date: '2026-12-01', deleted: true },
        ],
        products: 0,
      },
      {
        title: 'Епсилон',
        pipeline: agents,
        stage: 1,
        status: 'lost',
        lostReason: analog,
        amount: 100,
        currency: 'EUR',
        owner: null,
        contact: 'Дмитро',
        organization: null,
        createdAt: at(6),
        updatedAt: at(21),
        stageChangedAt: at(10),
        closedAt: at(13),
        expectedClose: '2027-01-10',
        tasks: [{ date: '2026-12-11' }],
        products: 3,
        score: 1,
      },
      {
        title: 'Вега',
        pipeline: sales,
        stage: 1,
        status: 'open',
        amount: 50,
        currency: 'USD',
        owner: admin.id,
        contact: 'Тарас',
        organization: quantum,
        createdAt: at(7),
        updatedAt: at(23),
        stageChangedAt: at(11),
        archivedAt: at(24),
        expectedClose: '2026-11-30',
        tasks: [
          { date: '2026-11-06', done: true },
          { date: '2026-11-07', done: true },
          { date: '2026-11-08', done: true },
        ],
        products: 0,
      },
      // Свободная причина проигрыша (тикет crm-pipedrive-look/47): сортируется по её тексту.
      {
        title: 'Зета',
        pipeline: agents,
        stage: 1,
        status: 'lost',
        lostReasonText: 'Вже купив',
        amount: 300,
        currency: 'EUR',
        owner: mate.id,
        contact: 'Зоя',
        organization: null,
        createdAt: at(8),
        updatedAt: at(26),
        stageChangedAt: at(12),
        closedAt: at(14),
        expectedClose: null,
        tasks: [],
        products: 0,
      },
    ]

    deals = []
    for (const seed of seeds) {
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: seed.contact, last_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: seed.title,
          pipeline_id: seed.pipeline.id,
          stage_id: seed.pipeline.stages[seed.stage - 1] ?? '',
          status: seed.status,
          lost_reason_id: seed.lostReason ?? null,
          lost_reason_text: seed.lostReasonText ?? null,
          won_at: seed.status === 'won' ? (seed.closedAt ?? null) : null,
          lost_at: seed.status === 'lost' ? (seed.closedAt ?? null) : null,
          amount: seed.amount,
          currency: seed.currency,
          owner_id: seed.owner,
          primary_contact_id: contact.id,
          organization_id: seed.organization,
          created_at: seed.createdAt,
          stage_changed_at: seed.stageChangedAt,
          archived_at: seed.archivedAt ?? null,
          expected_close_date: seed.expectedClose,
          created_by: admin.id,
          custom: JSON.stringify(seed.score === undefined ? {} : { score: seed.score }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      for (const task of seed.tasks) {
        await h.owner
          .insertInto('task')
          .values({
            project_id: projectId,
            type_id: taskType,
            subject: `Задача ${++counter}`,
            start_date: task.date,
            start_time: task.time ?? null,
            end_date: task.date,
            owner_id: admin.id,
            created_by: admin.id,
            deal_id: deal.id,
            done_at: task.done ? new Date() : null,
            done_by: task.done ? admin.id : null,
            deleted_at: task.deleted ? new Date() : null,
            deleted_by: task.deleted ? admin.id : null,
          })
          .execute()
      }
      for (let p = 0; p < seed.products; p++) {
        await h.owner
          .insertInto('deal_product')
          .values({
            project_id: projectId,
            deal_id: deal.id,
            product_id: product,
            quantity: 1,
            unit_price: 10,
          })
          .execute()
      }
      // «Час оновлення» — последним: заметки, файлы и задачи его не трогают после этой строки.
      await h.owner
        .updateTable('deal')
        .set({ updated_at: seed.updatedAt })
        .where('id', '=', deal.id)
        .execute()
      deals.push(deal.id)
    }

    const names = new Map([
      [admin.id, 'Борис Вигаданий'],
      [mate.id, 'Анна Вигадана'],
    ])
    const orgNames = new Map([
      [dream, 'Мрія'],
      [alliance, 'Альянс'],
      [quantum, 'Квант'],
    ])
    const reasons = new Map([
      [budget, 'Бюджет'],
      [analog, 'Аналог'],
    ])
    const iso = (d: Date | undefined) => (d === undefined ? null : d.toISOString())
    const pipelinePosition = new Map([
      [sales.id, 60],
      [agents.id, 50],
    ])
    /** Ближайшая открытая задача открытой сделки: начало, задача на день — конец дня. */
    const nextTask = (seed: Seed): Key => {
      if (seed.status !== 'open') return null
      const starts = seed.tasks
        .filter((t) => !t.done && !t.deleted)
        .map((t) => `${t.date}T${t.time ?? '23:59:59.999999'}`)
        .sort()
      return starts[0] ?? null
    }
    const columns: Record<string, (seed: Seed) => Key> = {
      title: (s) => s.title,
      pipeline: (s) => (s.pipeline.id === sales.id ? 'Продажі' : 'Агенти'),
      // Этап — по порядку воронки и этапа в ней.
      stage: (s) => (pipelinePosition.get(s.pipeline.id) ?? 0) * 1000 + s.stage,
      // Статус — открыта, выиграна, проиграна.
      status: (s) => ['open', 'won', 'lost'].indexOf(s.status),
      amount: (s) => s.amount,
      currency: (s) => s.currency,
      owner: (s) => (s.owner === null ? null : (names.get(s.owner) ?? null)),
      contact: (s) => `${s.contact} Вигаданий`,
      // Организация в корзине — как пустая.
      organization: (s) =>
        s.organization === null ? null : (orgNames.get(s.organization) ?? null),
      createdAt: (s) => iso(s.createdAt),
      stageChangedAt: (s) => iso(s.stageChangedAt),
      wonAt: (s) => (s.status === 'won' ? iso(s.closedAt) : null),
      lostAt: (s) => (s.status === 'lost' ? iso(s.closedAt) : null),
      // Причина из справочника — по названию, свободная — по тексту.
      lostReason: (s) =>
        s.lostReason === undefined
          ? (s.lostReasonText ?? null)
          : (reasons.get(s.lostReason) ?? null),
      archivedAt: (s) => iso(s.archivedAt),
      nextTask,
      updatedAt: (s) => iso(s.updatedAt),
      expectedCloseDate: (s) => s.expectedClose,
      doneTaskCount: (s) => s.tasks.filter((t) => t.done && !t.deleted).length,
      openTaskCount: (s) => s.tasks.filter((t) => !t.done && !t.deleted).length,
      productCount: (s) => s.products,
      [`custom.${score.id}`]: (s) => s.score ?? null,
    }
    for (const [column, keyOf] of Object.entries(columns)) {
      keys.set(column, new Map(seeds.map((seed, i) => [deals[i] ?? '', keyOf(seed)])))
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('тест покрывает каждую колонку сортировки сделок и пользовательское поле', () => {
    const covered = [...keys.keys()]
    for (const column of SORTABLE_COLUMNS.deals) expect(covered, column).toContain(column)
    expect(covered.some((column) => column.startsWith('custom.'))).toBe(true)
  })

  for (const direction of ['asc', 'desc'] as const) {
    it(`каждое поле по ${direction}: порядок по значению, равные — по id, пустые — в конце; страницы по 2 без пропусков и повторов`, async () => {
      for (const [column, byId] of keys) {
        const seen = await allPages(admin, `sort=${encodeURIComponent(`${column}:${direction}`)}`)
        expect(seen, `${column}:${direction}`).toEqual(expectedOrder(byId, direction))
      }
    })
  }

  it('ключ по имени контакта не раскрывает контакт вне охвата: такие сделки — как пустые', async () => {
    const viewer = await h.signIn()
    const permissions = fullPermissions()
    permissions.scopes.contacts.read = 'own'
    const role = await createRole(h, projectId, permissions)
    await h.addMember(projectId, viewer.id)
    await h.owner
      .updateTable('project_member')
      .set({ role_id: role })
      .where('project_id', '=', projectId)
      .where('user_id', '=', viewer.id)
      .execute()
    // Свои контакты зрителя (contacts/scope.ts): контакт D4 — он его создал; контакты D2 и D5 —
    // их сделки в общей очереди (без ответственного). Остальные — вне охвата.
    const d4 = deals[4] ?? ''
    const { primary_contact_id } = await h.owner
      .selectFrom('deal')
      .select('primary_contact_id')
      .where('id', '=', d4)
      .executeTakeFirstOrThrow()
    await h.owner
      .updateTable('contact')
      .set({ created_by: viewer.id })
      .where('id', '=', primary_contact_id)
      .execute()
    const own = new Map([
      [deals[2], 'Богдан Вигаданий'],
      [d4, 'Галина Вигаданий'],
      [deals[5], 'Дмитро Вигаданий'],
    ])
    const visible = new Map(deals.map((id) => [id, own.get(id) ?? null]))
    for (const direction of ['asc', 'desc'] as const) {
      expect(await allPages(viewer, `sort=contact:${direction}`), direction).toEqual(
        expectedOrder(visible, direction),
      )
    }
  })

  it('равные и пустые значения на многих страницах: каждая сделка ровно один раз, по id', async () => {
    const [first] = deals
    const { pipeline_id, stage_id } = await h.owner
      .selectFrom('deal')
      .select(['pipeline_id', 'stage_id'])
      .where('id', '=', first ?? '')
      .executeTakeFirstOrThrow()
    // Ещё 9 сделок без организации, ожидаемой даты и задач, с одной суммой.
    const twins: string[] = []
    for (let i = 0; i < 9; i++) {
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: projectId, first_name: 'Близнюк', last_name: 'Вигаданий' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: 'Близнюк',
          pipeline_id,
          stage_id,
          amount: 70,
          primary_contact_id: contact.id,
          created_at: at(2),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      twins.push(deal.id)
    }
    const filter = encodeURIComponent(
      JSON.stringify({ and: [{ field: 'title', op: 'eq', value: 'Близнюк' }] }),
    )
    const byId = (dir: Direction) =>
      [...twins].sort((a, b) => (dir === 'asc' ? (a < b ? -1 : 1) : a < b ? 1 : -1))
    for (const column of [
      'amount',
      'organization',
      'expectedCloseDate',
      'createdAt',
      'productCount',
    ]) {
      for (const direction of ['asc', 'desc'] as const) {
        const seen = await allPages(admin, `filter=${filter}&sort=${column}:${direction}`)
        expect(seen, `${column}:${direction}`).toEqual(byId(direction))
      }
    }
  })
})
