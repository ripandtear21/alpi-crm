import { randomInt, randomUUID } from 'node:crypto'
import {
  type InboundRequestView,
  type IntakeSourceFieldInput,
  type IntakeSourceSummary,
  type IntakeSourceWithKey,
  MAX_LABELS_PER_DEAL,
  type Page,
  type RegistrationAccepted,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DealView } from '../deals/store.ts'
import {
  type ApiHarness,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { problemOf } from '../testing/problem.ts'

// Значения заявки в сумме, дате закрытия, метках и организации сделки (тикет crm-intake/18) на
// настоящем PostgreSQL ролью приложения. Имена, телефоны и названия — выдуманные.

let counter = 0
const unique = (name: string) => `${name} ${++counter}`
const fakePhone = () => `+38067${randomInt(1_000_000, 9_999_999)}`

describe('поля самой сделки из заявки', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let other: string
  let pipeline: string
  let hot: string
  let vip: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    user = admin,
  ) => user.api(method, `/v1${path}`, { project, ...(body === undefined ? {} : { body }) })

  async function insertLabel(name: string, projectId = project, position = ++counter) {
    const { id } = await h.owner
      .insertInto('deal_label')
      .values({ project_id: projectId, name, color: 'red', position })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function insertOrganization(name: string, projectId = project, deleted = false) {
    const { id } = await h.owner
      .insertInto('organization')
      .values({ project_id: projectId, name, ...(deleted ? { deleted_at: new Date() } : {}) })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const organizations = async (name: string, projectId = project) =>
    (
      await h.owner
        .selectFrom('organization')
        .select('id')
        .where('project_id', '=', projectId)
        .where('name', '=', name)
        .execute()
    ).map(({ id }) => id)

  /** Новый список соответствий источника; что было, тест называет сам. */
  const setFields = (source: IntakeSourceSummary, fields: unknown[], user = admin) =>
    call(
      'PATCH',
      `/intake-sources/${source.id}`,
      { fieldsBefore: source.fields.map(({ id }) => id), fields },
      user,
    )

  async function createSource(fields: IntakeSourceFieldInput[]): Promise<IntakeSourceWithKey> {
    const created = await json<IntakeSourceWithKey>(
      await call('POST', '/intake-sources', { name: unique('Форма'), pipelineId: pipeline }),
      201,
    )
    if (fields.length === 0) return created
    return { ...created, source: await json(await setFields(created.source, fields)) }
  }

  const ALL: IntakeSourceFieldInput[] = [
    { key: 'budget', target: 'amount', currency: 'UAH' },
    { key: 'deadline', target: 'expectedCloseDate' },
    { key: 'tags', target: 'labelIds' },
    { key: 'company', target: 'organizationId' },
  ]

  const send = (source: IntakeSourceWithKey, body: Record<string, unknown>) =>
    h.app.request(`${ORIGIN}/intake/registrations`, {
      method: 'POST',
      headers: { origin: ORIGIN, authorization: `Bearer ${source.key}` },
      body: JSON.stringify(body),
    })

  async function register(
    source: IntakeSourceWithKey,
    body: Record<string, unknown>,
    phone = fakePhone(),
  ) {
    const answer = await json<RegistrationAccepted>(
      await send(source, { event_id: unique('targets'), phone, ...body }),
      201,
    )
    if (!answer.deal_id) throw new Error('у заявки нет сделки')
    return { ...answer, deal_id: answer.deal_id }
  }

  const dealOf = async (id: string) => json<DealView>(await call('GET', `/deals/${id}`))

  const journal = async (source: IntakeSourceWithKey, user = admin) =>
    (
      await json<Page<InboundRequestView>>(
        await call('GET', `/intake-sources/${source.source.id}/requests`, undefined, user),
      )
    ).data

  const issuesOf = async (source: IntakeSourceWithKey) =>
    (await journal(source))[0]?.fieldIssues.map((issue) => [issue.key, issue.target, issue.reason])

  const historyOf = (dealId: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['field', 'before', 'after', 'actor_id', 'actor_intake_source_id'])
      .where('entity_id', '=', dealId)
      .orderBy('field')
      .execute()

  const labelAuthors = (dealId: string) =>
    h.owner
      .selectFrom('deal_label_link')
      .select(['label_id', 'created_by', 'created_by_api_key_id', 'created_by_intake_source_id'])
      .where('deal_id', '=', dealId)
      .execute()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_intake_deal_targets')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Поля угоди А')).id
    other = (await h.createProject(admin, 'Поля угоди Б')).id
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'targets', name: 'Заявки', position: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipeline = id
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Новий', position: 1 })
      .execute()
    hot = await insertLabel('Гарячий')
    vip = await insertLabel('VIP, постійний')
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('новая сделка: сумма в выбранной валюте, дата, метки по названию без учёта регистра, организация', async () => {
    const source = await createSource(ALL)
    const company = unique('ТОВ «Вигадана»')
    const known = await insertOrganization(company)
    const answer = await register(source, {
      budget: '1 500,50',
      deadline: '24.12.2026',
      tags: 'гарячий; vip',
      company: ` ${company} `,
    })
    expect(answer.warnings).toEqual(['DEAL_FIELDS_SKIPPED'])
    expect(await issuesOf(source)).toEqual([['tags', 'labelIds', 'unknown_label']])
    expect(await dealOf(answer.deal_id)).toMatchObject({
      amount: 1500.5,
      currency: 'UAH',
      expectedCloseDate: '2026-12-24',
      labelIds: [hot],
      organizationId: known,
      custom: {},
    })
    // Сумма считается указанной, а автор метки — источник.
    const { amount_entered } = await h.owner
      .selectFrom('deal')
      .select('amount_entered')
      .where('id', '=', answer.deal_id)
      .executeTakeFirstOrThrow()
    expect(amount_entered).toBe(true)
    expect(await labelAuthors(answer.deal_id)).toEqual([
      {
        label_id: hot,
        created_by: null,
        created_by_api_key_id: null,
        created_by_intake_source_id: source.source.id,
      },
    ])
    // Новая сделка истории полей не пишет.
    expect(await historyOf(answer.deal_id)).toEqual([])
  })

  it('виды значений: валюта в самом значении, объект без валюты, запятая внутри названия метки, список', async () => {
    const source = await createSource(ALL)
    const euro = await register(source, { budget: '€ 20', tags: 'vip, ПОСТІЙНИЙ' })
    expect(await dealOf(euro.deal_id)).toMatchObject({
      amount: 20,
      currency: 'EUR',
      labelIds: [vip],
    })
    const object = await register(source, { budget: { amount: 10 }, tags: ['Гарячий', 'гарячий'] })
    expect(await dealOf(object.deal_id)).toMatchObject({
      amount: 10,
      currency: 'UAH',
      labelIds: [hot],
    })
    // Ключей в заявке нет — сделка прежняя: 0 EUR, без отметки «сумму указали».
    const plain = await register(source, { budget: ' ', tags: [''], company: [''] })
    expect(plain.warnings).toEqual([])
    expect(await dealOf(plain.deal_id)).toMatchObject({
      amount: 0,
      currency: 'EUR',
      expectedCloseDate: null,
      labelIds: [],
      organizationId: null,
    })
  })

  // [ключ, прислано, причина в журнале]
  const refused: [string, unknown, string][] = [
    ['budget', 'багато', 'type'],
    ['budget', '1.500', 'type'],
    ['budget', '.50', 'type'],
    ['budget', '100 злотих', 'currency'],
    ['budget', '-5', 'range'],
    ['deadline', 'завтра', 'format'],
    ['deadline', '30.02.2026', 'format'],
    ['deadline', '01.01.0026', 'year'],
    ['tags', 'Невідома мітка', 'unknown_label'],
    ['tags', { name: 'Гарячий' }, 'type'],
    ['company', ['ТОВ А', 'ТОВ Б'], 'type'],
    ['company', { name: 'ТОВ А' }, 'type'],
    ['company', true, 'type'],
    ['company', 'я'.repeat(201), 'too_long'],
  ]

  it.each(refused)(
    'не распознано %s = %j — заявка принята, поле пустое, причина в журнале: %s',
    async (key, value, reason) => {
      const source = await createSource(ALL)
      const labels = await h.owner.selectFrom('deal_label').select('id').execute()
      const answer = await register(source, { [key]: value })
      expect(answer).toMatchObject({ deal_created: true, warnings: ['DEAL_FIELDS_SKIPPED'] })
      const target = ALL.find((field) => 'key' in field && field.key === key)
      expect(await issuesOf(source)).toEqual([
        [key, target && 'target' in target ? target.target : null, reason],
      ])
      expect(await dealOf(answer.deal_id)).toMatchObject({
        amount: 0,
        expectedCloseDate: null,
        labelIds: [],
        organizationId: null,
      })
      expect(await h.owner.selectFrom('deal_label').select('id').execute()).toEqual(labels)
    },
  )

  it('два соответствия на одно поле — первое подошедшее; метки — из всех', async () => {
    const source = await createSource([
      { key: 'a', target: 'amount', currency: 'EUR' },
      { key: 'b', target: 'amount', currency: 'USD' },
      { key: 'c', target: 'amount', currency: 'UAH' },
      { key: 'x', target: 'labelIds' },
      { key: 'y', target: 'labelIds' },
    ])
    const { deal_id } = await register(source, {
      a: 'дорого',
      b: 5,
      c: 7,
      x: 'Гарячий',
      y: 'VIP, постійний',
    })
    expect(await dealOf(deal_id)).toMatchObject({
      amount: 5,
      currency: 'USD',
      labelIds: [hot, vip],
    })
    expect(await issuesOf(source)).toEqual([['a', 'amount', 'type']])
  })

  it('открытая сделка: заполняется только пустое, метки добавляются, в истории — источник', async () => {
    const source = await createSource(ALL)
    const phone = fakePhone()
    const { deal_id } = await register(source, {}, phone)
    await json(await call('PUT', `/deals/${deal_id}/labels/${vip}`))
    await h.owner.deleteFrom('change_log').where('entity_id', '=', deal_id).execute()
    const before = await dealOf(deal_id)

    const company = unique('ТОВ «Відкрита»')
    const body = { budget: '300', deadline: '2026-12-31', tags: 'Гарячий', company }
    expect(await register(source, body, phone)).toMatchObject({
      deal_id,
      deal_created: false,
      warnings: [],
    })
    const filled = await dealOf(deal_id)
    const [organizationId] = await organizations(company)
    expect(filled).toMatchObject({
      amount: 300,
      currency: 'UAH',
      expectedCloseDate: '2026-12-31',
      labelIds: [hot, vip],
      organizationId,
    })
    expect(filled.updatedAt > before.updatedAt).toBe(true)
    const by = { actor_id: null, actor_intake_source_id: source.source.id }
    const history = [
      { field: 'amount', before: 0, after: 300, ...by },
      { field: 'currency', before: 'EUR', after: 'UAH', ...by },
      { field: 'expectedCloseDate', before: null, after: '2026-12-31', ...by },
      { field: 'labels', before: [vip], after: [hot, vip], ...by },
      { field: 'organizationId', before: null, after: organizationId, ...by },
    ]
    expect(await historyOf(deal_id)).toEqual(history)

    // Всё заполнено: другие значения ничего не меняют и организацию не создают.
    const late = unique('ТОВ «Пізня»')
    const again = await register(
      source,
      { budget: '999 EUR', deadline: '2027-01-01', tags: 'гарячий', company: late },
      phone,
    )
    expect(again).toMatchObject({ deal_id, warnings: [] })
    expect(await dealOf(deal_id)).toEqual(filled)
    expect(await historyOf(deal_id)).toEqual(history)
    expect(await organizations(late)).toEqual([])
  })

  it('сумма сделки с товарами и сумма, которую указали нулём, не меняются', async () => {
    const source = await createSource(ALL)
    const product = await json<{ id: string }>(
      await call('POST', '/products', { name: unique('Курс'), prices: { EUR: 40 } }),
      201,
    )
    const withLines = fakePhone()
    const first = await register(source, {}, withLines)
    await json(
      await call('POST', `/deals/${first.deal_id}/products`, {
        productId: product.id,
        quantity: 1,
      }),
      201,
    )
    const zero = fakePhone()
    const second = await register(source, {}, zero)
    await json(await call('PATCH', `/deals/${second.deal_id}`, { amount: 0 }))

    for (const [phone, id] of [
      [withLines, first.deal_id],
      [zero, second.deal_id],
    ] as const) {
      expect(await register(source, { budget: 500 }, phone)).toMatchObject({
        deal_id: id,
        warnings: [],
      })
      expect(await dealOf(id)).toMatchObject({ amount: 0, currency: 'EUR' })
    }
  })

  it('у сделки уже сто меток — новая не ставится, причина в журнале; чужая метка не видна', async () => {
    const source = await createSource(ALL)
    const phone = fakePhone()
    const { deal_id } = await register(source, {}, phone)
    const many: string[] = []
    for (let i = 0; i < MAX_LABELS_PER_DEAL - 1; i++) many.push(await insertLabel(unique('Багато')))
    await h.owner
      .insertInto('deal_label_link')
      .values(
        many.map((id) => ({
          project_id: project,
          deal_id,
          label_id: id,
          created_by: admin.id,
        })),
      )
      .execute()
    const foreign = unique('Чужа мітка')
    await insertLabel(foreign, other)
    await register(source, { tags: ['Гарячий', 'VIP, постійний', foreign] }, phone)
    expect((await dealOf(deal_id)).labelIds).toHaveLength(MAX_LABELS_PER_DEAL)
    expect(await issuesOf(source)).toEqual([
      ['tags', 'labelIds', 'unknown_label'],
      ['tags', 'labelIds', 'label_limit'],
    ])
  })

  describe('организация по названию', () => {
    it('точное название: другой регистр, корзина и чужой проект — не она, создаётся новая', async () => {
      const source = await createSource(ALL)
      const name = unique('ТОВ «Точна»')
      const others = [
        await insertOrganization(name.toUpperCase()),
        await insertOrganization(name, other),
        await insertOrganization(name, project, true),
      ]
      const first = await dealOf((await register(source, { company: name })).deal_id)
      expect(first.organizationId).not.toBeNull()
      expect(others).not.toContain(first.organizationId)
      const { created_by, owner_id, project_id } = await h.owner
        .selectFrom('organization')
        .select(['created_by', 'owner_id', 'project_id'])
        .where('id', '=', first.organizationId ?? '')
        .executeTakeFirstOrThrow()
      expect([created_by, owner_id, project_id]).toEqual([null, null, project])
      // Следующая заявка находит её.
      const second = await dealOf((await register(source, { company: name })).deal_id)
      expect(second.organizationId).toBe(first.organizationId)
      expect(await organizations(name, other)).toEqual([others[1]])
    })

    it('несколько с одним названием — не выбирается ни одна', async () => {
      const source = await createSource(ALL)
      const name = unique('ТОВ «Двійник»')
      await insertOrganization(name)
      await insertOrganization(name)
      const answer = await register(source, { company: name })
      expect(answer.warnings).toEqual(['DEAL_FIELDS_SKIPPED'])
      expect((await dealOf(answer.deal_id)).organizationId).toBeNull()
      expect(await issuesOf(source)).toEqual([
        ['company', 'organizationId', 'several_organizations'],
      ])
      expect(await organizations(name)).toHaveLength(2)
    })

    it('заявки разных людей с одним новым названием сразу — одна организация', async () => {
      const source = await createSource(ALL)
      const name = unique('ТОВ «Одночасна»')
      const answers = await Promise.all(
        Array.from({ length: 6 }, () => register(source, { company: name })),
      )
      const [created, ...rest] = await organizations(name)
      expect(rest).toEqual([])
      for (const { deal_id } of answers) {
        expect((await dealOf(deal_id)).organizationId).toBe(created)
      }
    })

    it('одна заявка пришла дважды сразу — одна сделка и одна организация', async () => {
      const source = await createSource(ALL)
      const name = unique('ТОВ «Повтор»')
      const body = { event_id: unique('twin'), phone: fakePhone(), company: name }
      const answers = await Promise.all([send(source, body), send(source, body)])
      expect(answers.map((res) => res.status).sort()).toEqual([200, 201])
      expect(await organizations(name)).toHaveLength(1)
    })
  })

  describe('настройка и права', () => {
    async function memberWith(actions: Record<string, string[]>): Promise<SignedInUser> {
      const user = await h.signIn()
      const role = await h.owner
        .insertInto('role')
        .values({
          project_id: project,
          name: unique('Роль'),
          permissions: JSON.stringify({
            actions: { integrations: ['view', 'edit'], ...actions },
            scopes: { deals: { read: 'all', write: 'all' } },
          }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: project, user_id: user.id, role_id: role.id })
        .execute()
      return user
    }

    it('ответ называет поле и валюту; прежние сохраняются по id; в журнале проекта — тоже имя поля', async () => {
      const source = await createSource(ALL)
      expect(source.source.fields).toEqual(
        ALL.map((field) => ({
          ...field,
          id: expect.any(String),
          field: null,
          hidden: false,
          problem: null,
        })),
      )
      const kept = source.source.fields.slice(0, 2).map(({ id }) => ({ id }))
      const next = await json<IntakeSourceSummary>(await setFields(source.source, kept))
      expect(next.fields).toEqual(source.source.fields.slice(0, 2))
      const [last] = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('entity_id', '=', source.source.id)
        .where('action', '=', 'intake_source.updated')
        .orderBy('occurred_at', 'desc')
        .limit(1)
        .execute()
      expect(last?.details).toMatchObject({
        before: { fields: ALL },
        after: { fields: ALL.slice(0, 2) },
      })
    })

    it('не та форма — 400', async () => {
      const { source } = await createSource([])
      const wrong: unknown[] = [
        { key: 'a', target: 'title' },
        { key: 'a', target: 'amount' },
        { key: 'a', target: 'amount', currency: 'PLN' },
        { key: 'a', target: 'labelIds', currency: 'EUR' },
        { key: 'a', target: 'labelIds', fieldId: randomUUID() },
        { key: ' ', target: 'labelIds' },
        { target: 'labelIds' },
      ]
      for (const field of wrong) {
        const res = await setFields(source, [field])
        expect(res.status, JSON.stringify(field)).toBe(400)
      }
    })

    it('новое соответствие — только туда, куда роль пишет руками; организация — с правом создавать организации', async () => {
      const deals = ['view', 'edit']
      const cases: [Record<string, string[]>, string[]][] = [
        // Права роли → поля, которые она может направить.
        [{ deals: ['view'], organizations: ['view', 'create'] }, []],
        [{ deals, organizations: [] }, ['amount', 'expectedCloseDate', 'labelIds']],
        [{ deals, organizations: ['view'] }, ['amount', 'expectedCloseDate', 'labelIds']],
        [
          { deals, organizations: ['view', 'create'] },
          ['amount', 'expectedCloseDate', 'labelIds', 'organizationId'],
        ],
      ]
      for (const [actions, allowed] of cases) {
        const user = await memberWith(actions)
        for (const field of ALL) {
          if (!('target' in field)) continue
          const { source } = await createSource([])
          const res = await setFields(source, [field], user)
          const may = allowed.includes(field.target)
          expect([field.target, res.status], JSON.stringify(actions)).toEqual([
            field.target,
            may ? 200 : 403,
          ])
          if (!may) expect(await problemOf(res)).toMatchObject({ code: 'PERMISSION_DENIED' })
        }
      }
    })

    it('роль не видит организаций: соответствие и причина скрыты, прежнее сохраняется', async () => {
      const source = await createSource(ALL)
      await register(source, { company: true, budget: 'багато' })
      const limited = await memberWith({ deals: ['view', 'edit'] })
      const [row] = await journal(source, limited)
      expect(row?.fieldIssues).toEqual([
        { key: 'budget', field: null, target: 'amount', reason: 'type' },
        { key: 'company', field: null, reason: null },
      ])
      const shown = (
        await json<IntakeSourceSummary[]>(await call('GET', '/intake-sources', undefined, limited))
      ).find(({ id }) => id === source.source.id)
      expect(shown?.fields.at(-1)).toEqual({
        id: source.source.fields.at(-1)?.id,
        key: 'company',
        field: null,
        hidden: true,
        problem: null,
      })
      const kept = source.source.fields.map(({ id }) => ({ id }))
      await json(await setFields(source.source, kept.slice(1), limited))
      const name = unique('ТОВ «Далі»')
      const { deal_id } = await register(source, { company: name })
      expect([(await dealOf(deal_id)).organizationId]).toEqual(await organizations(name))
    })
  })

  // Автор «источник» есть только у меток от заявки: дальше метка живёт как поставленная человеком.
  it('метка от заявки: снимается, ставится обратно, находится фильтром, переходит при слиянии и возвращается откатом', async () => {
    const source = await createSource(ALL)
    const label = unique('Від заявки')
    const labelId = await insertLabel(label)
    const { deal_id } = await register(source, { tags: label })
    const filter = encodeURIComponent(
      JSON.stringify({ and: [{ field: 'labels', op: 'in', value: [labelId] }] }),
    )
    const found = async () =>
      (await json<{ data: DealView[] }>(await call('GET', `/deals?filter=${filter}`))).data.map(
        ({ id }) => id,
      )
    expect(await found()).toEqual([deal_id])

    await json(await call('DELETE', `/deals/${deal_id}/labels/${labelId}`))
    expect(await found()).toEqual([])
    await json(await call('PUT', `/deals/${deal_id}/labels/${labelId}`))
    expect(await labelAuthors(deal_id)).toEqual([
      expect.objectContaining({ created_by: admin.id, created_by_intake_source_id: null }),
    ])

    const merged = await register(source, { tags: label })
    const survivor = await register(source, {})
    const { merge } = await json<{ merge: { id: string } }>(
      await call('POST', `/deals/${survivor.deal_id}/merge`, { merge_deal_id: merged.deal_id }),
    )
    expect((await dealOf(survivor.deal_id)).labelIds).toEqual([labelId])
    await json(await call('POST', `/merges/${merge.id}/undo`))
    expect((await dealOf(survivor.deal_id)).labelIds).toEqual([])
    expect(await labelAuthors(merged.deal_id)).toEqual([
      expect.objectContaining({
        label_id: labelId,
        created_by_intake_source_id: source.source.id,
      }),
    ])
  })

  // Последним: список валют проекта дальше другой.
  it('знак валюты из списка проекта — в сумму и своё поле; неоднозначный — отказ с причиной в журнале (тикет crm-build/41)', async () => {
    const group = await json<{ id: string }>(
      await call('POST', '/field-groups', { entity: 'deal', nameUk: 'Гроші' }),
      201,
    )
    const field = await json<{ id: string; code: string }>(
      await call('POST', '/fields', { groupId: group.id, nameUk: 'Внесок', type: 'money' }),
      201,
    )
    const source = await createSource([
      { key: 'budget', target: 'amount', currency: 'UAH' },
      { key: 'fee', fieldId: field.id },
    ])
    /** Сумма, своё поле и причины отказов заявки с деньгами `text`. */
    const sent = async (text: string) => {
      const { deal_id } = await register(source, { budget: text, fee: text })
      const { amount, currency, custom } = await dealOf(deal_id)
      const [row] = await journal(source)
      const reasons = row?.fieldIssues.map((issue) => issue.reason)
      return { amount: `${amount} ${currency}`, custom, reasons }
    }
    const written = (amount: number, currency: string) => ({
      amount: `${amount} ${currency}`,
      custom: { [field.code]: { amount, currency } },
      reasons: [],
    })
    const refusedAs = (reason: string) => ({
      amount: '0 EUR',
      custom: {},
      reasons: [reason, reason],
    })
    const list = (code: string, archived = false) =>
      h.owner
        .insertInto('project_currency')
        .values({
          project_id: project,
          code,
          position: 9,
          archived_at: archived ? new Date() : null,
        })
        .execute()

    expect(await sent('100 zł')).toEqual(refusedAs('currency'))
    await list('PLN')
    expect(await sent('100 zł')).toEqual(written(100, 'PLN'))
    expect(await sent('$ 100')).toEqual(written(100, 'USD'))
    await list('CAD')
    expect(await sent('$ 100')).toEqual(refusedAs('currency'))
    expect(await sent('100 USD')).toEqual(written(100, 'USD'))
    await list('CZK', true)
    expect(await sent('100 Kč')).toEqual(refusedAs('archived_currency'))
  })
})
