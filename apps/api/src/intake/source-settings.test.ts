import { randomInt } from 'node:crypto'
import type {
  FieldDefinitionSummary,
  FieldGroupSummary,
  FieldType,
  InboundRequestView,
  IntakeSourceKeys,
  IntakeSourceSummary,
  IntakeSourceUpdateInput,
  IntakeSourceWithKey,
  Page,
  RegistrationAccepted,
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
import { handleRegistration } from './journal.ts'

// Настройка источника заявок (тикет crm-intake/16): название, воронка и этап меняются; значения
// заявки идут в поля сделки по соответствиям; из-за соответствий приём не отказывает. Настоящий
// PostgreSQL, API ходит ролью приложения. Имена, телефоны и email — выдуманные.

let counter = 0
const SECRET = 'ТАЄМНЕ-ЗНАЧЕННЯ'

describe('настройка источника заявок', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let other: string
  let pipeline: { id: string; stages: string[] }
  let second: { id: string; stages: string[] }
  let foreign: { id: string; stages: string[] }
  let group: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    inside = project,
    user = admin,
  ) => user.api(method, `/v1${path}`, { project: inside, ...(body === undefined ? {} : { body }) })

  /** Воронка с тремя этапами, id этапов по порядку. */
  async function createPipeline(projectId = project) {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `set${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [i, name] of ['Нова', 'Кваліфікація', 'Зустріч'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: i + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  async function createSource(
    settings: IntakeSourceUpdateInput = {},
    pipelineId = pipeline.id,
    inside = project,
  ): Promise<IntakeSourceWithKey> {
    const created = await json<IntakeSourceWithKey>(
      await call('POST', '/intake-sources', { name: `Форма ${++counter}`, pipelineId }, inside),
      201,
    )
    if (Object.keys(settings).length === 0) return created
    return { ...created, source: await update(created, settings, inside) }
  }

  /** Правка источника; к списку соответствий добавляются id нынешних, если тест их не назвал. */
  async function change(
    { source }: Pick<IntakeSourceWithKey, 'source'>,
    body: Record<string, unknown> | IntakeSourceUpdateInput,
    inside = project,
    user = admin,
  ) {
    const now =
      body.fields === undefined
        ? undefined
        : await h.owner
            .selectFrom('intake_source_field')
            .select('id')
            .where('intake_source_id', '=', source.id)
            .orderBy('position')
            .orderBy('id')
            .execute()
    return call(
      'PATCH',
      `/intake-sources/${source.id}`,
      { ...(now && { fieldsBefore: now.map(({ id }) => id) }), ...body },
      inside,
      user,
    )
  }

  const update = async (
    source: Pick<IntakeSourceWithKey, 'source'>,
    body: IntakeSourceUpdateInput,
    inside = project,
  ) => json<IntakeSourceSummary>(await change(source, body, inside))

  const sourceOf = async (id: string, user = admin) =>
    (
      await json<IntakeSourceSummary[]>(
        await call('GET', '/intake-sources', undefined, project, user),
      )
    ).find((s) => s.id === id)

  async function createField(
    type: FieldType,
    options?: string[],
    groupId = group,
  ): Promise<FieldDefinitionSummary> {
    const n = ++counter
    return json<FieldDefinitionSummary>(
      await call('POST', '/fields', {
        groupId,
        nameUk: `Поле ${n}`,
        code: `f_${n}`,
        type,
        ...(options
          ? { options: options.map((nameUk) => ({ nameUk, nameRu: `${nameUk} (рос)` })) }
          : {}),
      }),
      201,
    )
  }

  const send = (key: string, body: Record<string, unknown>) =>
    h.app.request(`${ORIGIN}/intake/registrations`, {
      method: 'POST',
      headers: { origin: ORIGIN, authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    })

  /** Заявка нового человека: принята, со сделкой. */
  async function register(
    source: IntakeSourceWithKey,
    body: Record<string, unknown>,
    phone = `+38067${randomInt(1_000_000, 9_999_999)}`,
  ) {
    const answer = await json<RegistrationAccepted>(
      await send(source.key, { event_id: `set-${++counter}`, phone, ...body }),
      201,
    )
    if (!answer.deal_id) throw new Error('у заявки нет сделки')
    return { ...answer, deal_id: answer.deal_id }
  }

  const dealOf = async (id: string) => json<DealView>(await call('GET', `/deals/${id}`))

  const journal = async (source: IntakeSourceWithKey, user = admin) =>
    (
      await json<Page<InboundRequestView>>(
        await call('GET', `/intake-sources/${source.source.id}/requests`, undefined, project, user),
      )
    ).data

  const historyOf = (dealId: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['field', 'before', 'after', 'actor_id', 'actor_intake_source_id'])
      .where('entity_id', '=', dealId)
      .orderBy('field')
      .execute()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_intake_source_settings')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Налаштування А')).id
    other = (await h.createProject(admin, 'Налаштування Б')).id
    pipeline = await createPipeline()
    second = await createPipeline()
    foreign = await createPipeline(other)
    group = (
      await json<FieldGroupSummary>(
        await call('POST', '/field-groups', { entity: 'deal', nameUk: 'З заявки' }),
        201,
      )
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('название, воронка и этап', () => {
    it('меняются без смены ключа; прежняя сделка остаётся, новая — на выбранном этапе', async () => {
      const source = await createSource()
      const old = await dealOf((await register(source, { name: 'Перша' })).deal_id)
      expect([old.pipelineId, old.stageId]).toEqual([pipeline.id, pipeline.stages[0]])

      const name = `Нова назва ${++counter}`
      const changed = await update(source, {
        name,
        pipelineId: second.id,
        stageId: second.stages[1] as string,
      })
      expect(changed).toMatchObject({
        name,
        pipeline: { id: second.id },
        stage: { id: second.stages[1], name: 'Кваліфікація', deleted: false },
        keyPrefix: source.source.keyPrefix,
      })
      // Тот же ключ, та же форма без имени формы — в названии сделки новое название источника.
      const fresh = await dealOf((await register(source, { name: 'Друга' })).deal_id)
      expect(fresh).toMatchObject({
        title: `Друга · ${name}`,
        pipelineId: second.id,
        stageId: second.stages[1],
      })
      expect(await dealOf(old.id)).toMatchObject({
        pipelineId: pipeline.id,
        stageId: pipeline.stages[0],
      })

      // Другая воронка без этапа — первый этап новой воронки.
      expect((await update(source, { pipelineId: pipeline.id })).stage).toBeNull()
      const first = await dealOf((await register(source, {})).deal_id)
      expect(first.stageId).toBe(pipeline.stages[0])
    })

    it('этап другой воронки и чужого проекта, архивная и чужая воронка, занятое название — отказ, настройка прежняя', async () => {
      const taken = await createSource()
      const source = await createSource({ stageId: pipeline.stages[1] as string })
      const archived = await createPipeline()
      await h.owner
        .updateTable('pipeline')
        .set({ archived_at: new Date() })
        .where('id', '=', archived.id)
        .execute()
      const field = await createField('text')
      const cases: [IntakeSourceUpdateInput, number, string][] = [
        [{ stageId: second.stages[0] as string }, 422, 'STAGE_NOT_FOUND'],
        [{ stageId: foreign.stages[0] as string }, 422, 'STAGE_NOT_FOUND'],
        [{ pipelineId: second.id, stageId: pipeline.stages[1] as string }, 422, 'STAGE_NOT_FOUND'],
        [{ pipelineId: archived.id }, 422, 'PIPELINE_NOT_FOUND'],
        [{ pipelineId: foreign.id }, 422, 'PIPELINE_NOT_FOUND'],
        [
          { name: taken.source.name, fields: [{ key: 'city', fieldId: field.id }] },
          409,
          'INTAKE_SOURCE_NAME_TAKEN',
        ],
        // Отказ соответствию не оставляет и нового названия.
        [
          { name: 'Половина', fields: [{ key: 'city', fieldId: pipeline.id }] },
          422,
          'FIELD_NOT_FOUND',
        ],
      ]
      for (const [body, status, code] of cases) {
        const res = await change(source, body)
        expect(res.status, JSON.stringify(body)).toBe(status)
        expect(await problemOf(res)).toMatchObject({ code })
      }
      expect(await sourceOf(source.source.id)).toEqual(source.source)
      // Этап чужой воронки не пускает и сама база.
      await expect(
        h.owner
          .updateTable('intake_source')
          .set({ stage_id: second.stages[0] as string })
          .where('id', '=', source.source.id)
          .execute(),
      ).rejects.toThrow(/intake_source_stage_fkey/)
    })

    it('воронку сменили после проверки ключа — заявка идёт в открытую сделку новой воронки', async () => {
      const source = await createSource()
      // Источник, каким его запомнила проверка ключа: до смены воронки.
      const checked = { id: source.source.id, projectId: project }
      const phone = `+38067${randomInt(1_000_000, 9_999_999)}`
      // Первая заявка — ещё в прежнюю воронку: запомни приём воронку источника, следующие легли бы сюда.
      const old = await register(source, {}, phone)
      await update(source, { pipelineId: second.id })
      const { deal_id } = await register(source, {}, phone)
      expect(deal_id).not.toBe(old.deal_id)
      const answer = await handleRegistration(
        h.appDb,
        checked,
        JSON.stringify({ event_id: `set-${++counter}`, phone }),
      )
      expect(answer.body).toMatchObject({ deal_id, deal_created: false })
    })

    it('этап удалён — заявка принята на первый этап с предупреждением; воронка в архиве — отказ, как раньше', async () => {
      const own = await createPipeline()
      const source = await createSource({ stageId: own.stages[2] as string }, own.id)
      expect((await call('DELETE', `/pipelines/${own.id}/stages/${own.stages[2]}`)).status).toBe(
        204,
      )
      const answer = await register(source, {})
      expect(answer.warnings).toEqual(['STAGE_DELETED'])
      expect((await dealOf(answer.deal_id)).stageId).toBe(own.stages[0])
      expect((await journal(source))[0]?.warnings).toEqual(['STAGE_DELETED'])
      // Настройка показывает этап удалённым, остальное в ней правится по-прежнему.
      expect((await sourceOf(source.source.id))?.stage?.deleted).toBe(true)
      expect((await update(source, { dealMode: 'new_deal' })).stage?.deleted).toBe(true)

      await call('PUT', `/pipelines/${own.id}`, { archived: true })
      const refused = await send(source.key, { event_id: `set-${++counter}`, phone: '0671112233' })
      expect(refused.status).toBe(422)
      expect(await problemOf(refused)).toMatchObject({ code: 'PIPELINE_ARCHIVED' })
    })
  })

  describe('значения заявки в полях сделки', () => {
    it('постоянный ключ, UTM и ключ из extra — в поля новой сделки', async () => {
      const [form, utm, city, name] = [
        await createField('text'),
        await createField('text'),
        await createField('text'),
        await createField('text'),
      ]
      const source = await createSource({
        fields: [
          { key: 'form', fieldId: form.id },
          { key: 'utm_campaign', fieldId: utm.id },
          // Google Forms шлёт вопрос ключом, бывает с пробелом в конце.
          { key: 'Ваше місто ', fieldId: city.id },
          // Имена свойств объекта — обычные ключи; в заявке их нет.
          { key: 'constructor', fieldId: name.id },
        ],
      })
      const answer = await register(source, {
        form: 'Літня форма',
        utm_campaign: 'summer',
        'Ваше місто ': ' Львів ',
      })
      expect(answer.warnings).toEqual([])
      const deal = await dealOf(answer.deal_id)
      expect(deal.custom).toEqual({
        [form.code]: 'Літня форма',
        [utm.code]: 'summer',
        [city.code]: 'Львів',
      })
      const { first_value_at } = await h.owner
        .selectFrom('field_definition')
        .select('first_value_at')
        .where('id', '=', city.id)
        .executeTakeFirstOrThrow()
      expect(first_value_at).not.toBeNull()
    })

    // [тип, прислано, в поле] — значение в поле; строка-причина — поле пустое.
    const cases: [FieldType, unknown, { value: unknown } | string][] = [
      ['text', 'Київ', { value: 'Київ' }],
      ['text', 42, { value: '42' }],
      ['text', ['а', 'б'], { value: 'а, б' }],
      ['text', { city: 'Київ' }, 'type'],
      ['text', 'я'.repeat(501), 'too_long'],
      ['long_text', 'Довга відповідь\nз двох рядків', { value: 'Довга відповідь\nз двох рядків' }],
      ['address', 'вул. Вигадана, 1', { value: 'вул. Вигадана, 1' }],
      ['number', 7, { value: 7 }],
      ['number', '1 500,50', { value: 1500.5 }],
      ['number', '-3.5', { value: -3.5 }],
      ['number', '1,500', 'type'],
      ['number', '1.500', { value: 1.5 }],
      ['number', '12345678901234567890', 'type'],
      ['number', 'багато', 'type'],
      ['number', `1${' '.repeat(50_000)}x`, 'type'],
      ['money', '1500 UAH', { value: { amount: 1500, currency: 'UAH' } }],
      ['money', '€ 20,50', { value: { amount: 20.5, currency: 'EUR' } }],
      ['money', '300 грн.', { value: { amount: 300, currency: 'UAH' } }],
      ['money', '1500.50 EUR', { value: { amount: 1500.5, currency: 'EUR' } }],
      ['money', '1 500,00 грн', { value: { amount: 1500, currency: 'UAH' } }],
      ['money', '0.5 EUR', { value: { amount: 0.5, currency: 'EUR' } }],
      ['money', '1.500 EUR', 'type'],
      ['money', '1,500 EUR', 'type'],
      ['money', '€ -12.500', 'type'],
      ['money', { amount: 10, currency: 'USD' }, { value: { amount: 10, currency: 'USD' } }],
      ['money', 1500, 'currency'],
      ['money', '-5 EUR', 'range'],
      ['date', '2026-12-24', { value: '2026-12-24' }],
      ['date', '4.2.2026', { value: '2026-02-04' }],
      // 23:30 по UTC — уже следующий день по Киеву.
      ['date', '2026-12-24T23:30:00Z', { value: '2026-12-25' }],
      ['date', '2026-12-24 23:30', { value: '2026-12-24' }],
      ['date', '30.02.2026', 'format'],
      ['date', '12/24/2026', 'format'],
      ['time', '9:05', { value: '09:05' }],
      ['time', '2026-12-24T23:30:00+0000', { value: '01:30' }],
      ['time', '25:00', 'format'],
      [
        'date_range',
        '01.02.2026 - 05.02.2026',
        { value: { from: '2026-02-01', to: '2026-02-05' } },
      ],
      ['date_range', '05.02.2026 – 01.02.2026', 'range'],
      ['date_range', '01.02.2026', 'type'],
      ['boolean', 'Так', { value: true }],
      ['boolean', 0, { value: false }],
      ['boolean', 'можливо', 'type'],
      ['phone', '067 000 00 00', { value: '067 000 00 00' }],
      ['phone', 'немає', 'format'],
      ['email', 'Olena@Example.com', { value: 'olena@example.com' }],
      ['email', 'olena', 'format'],
      ['url', 'https://example.com/a', { value: 'https://example.com/a' }],
      ['url', 'example.com', 'format'],
      ['user', 'nobody@example.com', 'unknown_user'],
    ]

    it('каждый тип: значение приводится к типу поля, не подошло — поле пустое, причина в журнале, заявка принята', async () => {
      const fields: FieldDefinitionSummary[] = []
      for (const [type] of cases) fields.push(await createField(type))
      const source = await createSource({
        fields: fields.map((field, i) => ({ key: `q${i}`, fieldId: field.id })),
      })
      const body = Object.fromEntries(cases.map(([, sent], i) => [`q${i}`, sent]))
      const answer = await register(source, body)
      expect(answer.warnings).toEqual(['DEAL_FIELDS_SKIPPED'])

      const { custom } = await dealOf(answer.deal_id)
      const [row] = await journal(source)
      const got = cases.map(([type, sent], i) => {
        const value = custom[fields[i]?.code ?? '']
        const issue = row?.fieldIssues.find((f) => f.key === `q${i}`)
        return [type, sent, value === undefined ? issue?.reason : { value }]
      })
      expect(got).toEqual(cases)
      expect(row?.fieldIssues.length).toBe(
        cases.filter(([, , to]) => typeof to === 'string').length,
      )
    })

    it('участник по email; список — по названию на любом языке без учёта регистра и пробелов; нового варианта нет', async () => {
      const user = await createField('user')
      const one = await createField('single_option', ['Продажі', 'Маркетинг, SMM'])
      const missing = await createField('single_option', ['Продажі'])
      const archived = await createField('single_option', ['Старий'])
      const many = await createField('multi_option', ['Маркетинг, SMM', 'Продажі', 'HR'])
      const partly = await createField('multi_option', ['Продажі', 'HR'])
      const listed = await createField('multi_option', ['Продажі', 'HR'])
      const optionId = (field: FieldDefinitionSummary, i: number) => field.options[i]?.id as string
      await json(
        await call('PUT', `/fields/${archived.id}/options/${optionId(archived, 0)}`, {
          archived: true,
        }),
      )
      const source = await createSource({
        fields: [
          { key: 'manager', fieldId: user.id },
          { key: 'course', fieldId: one.id },
          { key: 'unknown', fieldId: missing.id },
          { key: 'old', fieldId: archived.id },
          { key: 'course', fieldId: many.id },
          { key: 'topics', fieldId: partly.id },
          { key: 'list', fieldId: listed.id },
        ],
      })
      const { email } = await h.owner
        .selectFrom('user')
        .select('email')
        .where('id', '=', admin.id)
        .executeTakeFirstOrThrow()
      const answer = await register(source, {
        manager: email.toUpperCase(),
        course: '  маркетинг, smm (РОС) ',
        unknown: 'Дизайн',
        old: 'Старий',
        topics: 'продажі; дизайн',
        list: ['hr', 'ПРОДАЖІ'],
      })
      expect(answer.warnings).toEqual(['DEAL_FIELDS_SKIPPED'])
      expect((await dealOf(answer.deal_id)).custom).toEqual({
        [user.code]: admin.id,
        [one.code]: optionId(one, 1),
        // Запятая внутри названия список не делит.
        [many.code]: [optionId(many, 0)],
        [listed.code]: [optionId(listed, 0), optionId(listed, 1)],
      })
      const [row] = await journal(source)
      expect(row?.fieldIssues.map((f) => [f.key, f.field?.id, f.reason])).toEqual([
        ['unknown', missing.id, 'unknown_option'],
        ['old', archived.id, 'archived_option'],
        ['topics', partly.id, 'unknown_option'],
      ])
      const options = await h.owner
        .selectFrom('field_option')
        .select('id')
        .where('field_id', 'in', [missing.id, partly.id])
        .execute()
      expect(options).toHaveLength(3)

      // Внешнему сервису — только общее предупреждение, без полей, ключей и вариантов.
      expect(Object.keys(answer).sort()).toEqual([
        'contact_created',
        'contact_id',
        'deal_created',
        'deal_id',
        'registration_id',
        'warnings',
      ])
    })

    it('event_id и owner_email — тоже ключи; негодный owner_email виден в журнале причиной', async () => {
      const [event, owner, note] = [
        await createField('text'),
        await createField('user'),
        await createField('email'),
      ]
      const source = await createSource({
        fields: [
          { key: 'event_id', fieldId: event.id },
          { key: 'owner_email', fieldId: owner.id },
          { key: 'owner_email', fieldId: note.id },
        ],
      })
      const id = `set-${++counter}`
      const answer = await register(source, { event_id: id, owner_email: 'не пошта' })
      expect(answer.warnings).toEqual(['DEAL_FIELDS_SKIPPED', 'OWNER_NOT_FOUND'])
      expect((await dealOf(answer.deal_id)).custom).toEqual({ [event.code]: id })
      const [row] = await journal(source)
      expect(row?.fieldIssues.map((issue) => [issue.key, issue.reason])).toEqual([
        ['owner_email', 'unknown_user'],
        ['owner_email', 'format'],
      ])
    })

    it('код поля как у свойства объекта: пустое поле открытой сделки заполняется, в истории «было» пусто', async () => {
      const field = await json<FieldDefinitionSummary>(
        await call('POST', '/fields', {
          groupId: group,
          nameUk: 'Конструктор',
          code: 'constructor',
          type: 'text',
        }),
        201,
      )
      const source = await createSource({ fields: [{ key: 'builder', fieldId: field.id }] })
      const phone = `+38067${randomInt(1_000_000, 9_999_999)}`
      const { deal_id } = await register(source, {}, phone)
      const again = await register(source, { builder: 'Дім' }, phone)
      expect(again).toMatchObject({ deal_id, deal_created: false, warnings: [] })
      expect(Object.entries((await dealOf(deal_id)).custom)).toEqual([['constructor', 'Дім']])
      expect(await historyOf(deal_id)).toEqual([
        expect.objectContaining({ field: 'custom.constructor', before: null, after: 'Дім' }),
      ])
    })

    it('два ключа на одно поле — первый подошедший; ключа нет или он пуст — без предупреждения', async () => {
      const field = await createField('number')
      const source = await createSource({
        fields: [
          { key: 'age', fieldId: field.id },
          { key: 'вік', fieldId: field.id },
        ],
      })
      const both = await register(source, { age: 'тридцять', вік: '30' })
      expect((await dealOf(both.deal_id)).custom).toEqual({ [field.code]: 30 })
      const first = await register(source, { age: 20, вік: 30 })
      expect((await dealOf(first.deal_id)).custom).toEqual({ [field.code]: 20 })
      const empty = await register(source, { age: '  ', вік: null })
      expect(empty.warnings).toEqual([])
      expect((await dealOf(empty.deal_id)).custom).toEqual({})
    })

    it('открытая сделка: заполняются только пустые поля, в истории — источник; этап прежний, повтор ничего не пишет', async () => {
      const [filled, blank, stays] = [
        await createField('text'),
        await createField('text'),
        await createField('text'),
      ]
      const source = await createSource({
        stageId: pipeline.stages[1] as string,
        fields: [
          { key: 'city', fieldId: filled.id },
          { key: 'course', fieldId: blank.id },
        ],
      })
      const phone = `+38067${randomInt(1_000_000, 9_999_999)}`
      const { deal_id } = await register(source, { city: 'Львів' }, phone)
      await json(
        await call('PATCH', `/deals/${deal_id}`, { custom: { [stays.code]: 'від менеджера' } }),
      )
      await json(
        await call('POST', `/deals/${deal_id}/stage`, { stageId: pipeline.stages[2] as string }),
      )
      await h.owner.deleteFrom('change_log').where('entity_id', '=', deal_id).execute()
      const before = await dealOf(deal_id)

      const body = { event_id: `set-${++counter}`, city: 'Одеса', course: 'Продажі' }
      const answer = await register(source, body, phone)
      expect(answer).toMatchObject({ deal_id, deal_created: false, warnings: [] })
      const after = await dealOf(deal_id)
      expect(after.custom).toEqual({
        [filled.code]: 'Львів',
        [blank.code]: 'Продажі',
        [stays.code]: 'від менеджера',
      })
      expect(after.stageId).toBe(pipeline.stages[2])
      expect(after.updatedAt > before.updatedAt).toBe(true)
      const history = [
        {
          field: `custom.${blank.code}`,
          before: null,
          after: 'Продажі',
          actor_id: null,
          actor_intake_source_id: source.source.id,
        },
      ]
      expect(await historyOf(deal_id)).toEqual(history)
      // Новое значение заполненного поля — в самой заявке.
      const { extra } = await h.owner
        .selectFrom('registration')
        .select('extra')
        .where('id', '=', answer.registration_id as string)
        .executeTakeFirstOrThrow()
      expect(extra).toMatchObject({ city: 'Одеса' })

      // Поле очистили, заявку прислали ещё раз — она уже проведена.
      await json(await call('PATCH', `/deals/${deal_id}`, { custom: { [blank.code]: null } }))
      const again = await json<RegistrationAccepted>(await send(source.key, { phone, ...body }))
      expect(again).toMatchObject({ deal_id, warnings: [] })
      expect((await dealOf(deal_id)).custom).not.toHaveProperty(blank.code)
    })

    it('заявка, которая ничего не добавила, время сделки не сдвигает; прежние заявки не разносятся', async () => {
      const field = await createField('text')
      const source = await createSource()
      const phone = `+38067${randomInt(1_000_000, 9_999_999)}`
      const { deal_id } = await register(source, { city: 'Львів' }, phone)
      await update(source, { fields: [{ key: 'city', fieldId: field.id }] })
      const before = await dealOf(deal_id)
      expect(before.custom).toEqual({})
      await register(source, {}, phone)
      expect((await dealOf(deal_id)).updatedAt).toBe(before.updatedAt)
    })
  })

  describe('поле изменилось после настройки', () => {
    it('архив, удаление и смена типа — предупреждение, не отказ; настройка показывает причину', async () => {
      const [archived, deleted, retyped, converting] = [
        await createField('text'),
        await createField('text'),
        await createField('text'),
        await createField('number'),
      ]
      const source = await createSource({
        fields: [archived, deleted, retyped, converting].map((field, i) => ({
          key: `k${i}`,
          fieldId: field.id,
        })),
      })
      await call('DELETE', `/fields/${deleted.id}`)
      const set = (id: string, values: Record<string, unknown>) =>
        h.owner.updateTable('field_definition').set(values).where('id', '=', id).execute()
      await set(archived.id, { archived_at: new Date() })
      await set(converting.id, { converting_to: 'text' })
      await json(await call('PUT', `/fields/${retyped.id}`, { type: 'number' }))

      const problems = ['field_archived', 'field_deleted', 'field_type_changed', 'field_converting']
      const shown = await sourceOf(source.source.id)
      expect(shown?.fields.map((f) => f.problem)).toEqual(problems)
      expect(shown?.fields[1]?.field).toBeNull()

      const answer = await register(source, { k0: 'а', k1: 'б', k2: '5', k3: 6 })
      expect(answer.warnings).toEqual(['DEAL_FIELDS_SKIPPED'])
      expect((await dealOf(answer.deal_id)).custom).toEqual({})
      const [row] = await journal(source)
      expect([...(row?.fieldIssues ?? [])].sort((a, b) => a.key.localeCompare(b.key))).toEqual(
        problems.map((reason, i) => expect.objectContaining({ key: `k${i}`, reason })),
      )

      // Поле выбрали заново — соответствие работает с новым типом; прежние по id остаются.
      const kept = shown?.fields.filter((_, i) => i !== 2).map(({ id }) => ({ id })) ?? []
      const fixed = await update(source, {
        fields: [{ key: 'k2', fieldId: retyped.id }, ...kept],
      })
      expect(fixed.fields.map((f) => [f.key, f.problem])).toEqual([
        ['k2', null],
        ['k0', 'field_archived'],
        ['k1', 'field_deleted'],
        ['k3', 'field_converting'],
      ])
      const next = await register(source, { k2: '5' })
      expect(next.warnings).toEqual([])
      expect((await dealOf(next.deal_id)).custom).toEqual({ [retyped.code]: 5 })
    })
  })

  describe('права, скрытые группы и проекты', () => {
    async function memberWith(
      actions: ('view' | 'create' | 'edit')[],
      fieldGroups: Record<string, 'hidden' | 'read' | 'edit'> = {},
      deals: ('view' | 'edit')[] = ['view', 'edit'],
    ): Promise<SignedInUser> {
      const user = await h.signIn()
      const role = await h.owner
        .insertInto('role')
        .values({
          project_id: project,
          name: `Роль ${++counter}`,
          permissions: JSON.stringify({
            actions: { integrations: actions, deals },
            scopes: { deals: { read: 'all', write: 'all' } },
            fieldGroups,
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

    it('без «интеграции: изменять» настройку не сменить', async () => {
      const source = await createSource()
      const viewer = await memberWith(['view', 'create'])
      const res = await change(source, { name: 'Чужа' }, project, viewer)
      expect(res.status).toBe(403)
      expect(await sourceOf(source.source.id)).toEqual(source.source)
    })

    it('скрытая группа: значение пишется, но название, причина и вариант не раскрываются; соответствие сохраняется', async () => {
      const hidden = (
        await json<FieldGroupSummary>(
          await call('POST', '/field-groups', { entity: 'deal', nameUk: 'Таємна група' }),
          201,
        )
      ).id
      const secret = await createField('text', undefined, hidden)
      const option = await createField('single_option', ['Один'], hidden)
      const open = await createField('text')
      const source = await createSource({
        fields: [
          { key: 'a', fieldId: secret.id },
          { key: 'b', fieldId: option.id },
          { key: 'c', fieldId: open.id },
        ],
      })
      const answer = await register(source, { a: SECRET, b: 'Інший', c: 'видно' })
      expect((await dealOf(answer.deal_id)).custom).toEqual({
        [secret.code]: SECRET,
        [open.code]: 'видно',
      })

      const limited = await memberWith(['view', 'edit'], { [hidden]: 'hidden' })
      const [row] = await journal(source, limited)
      expect(row?.fieldIssues).toEqual([{ key: 'b', field: null, reason: null }])
      const shown = await sourceOf(source.source.id, limited)
      expect(shown?.fields.map((f) => [f.key, f.field?.id ?? null, f.hidden])).toEqual([
        ['a', null, true],
        ['b', null, true],
        ['c', open.id, false],
      ])
      const text = JSON.stringify([row?.fieldIssues, shown])
      for (const word of [secret.id, secret.nameUk, option.id, option.nameUk, 'unknown_option']) {
        expect(text).not.toContain(word)
      }
      const deal = await json<DealView>(
        await call('GET', `/deals/${answer.deal_id}`, undefined, project, limited),
      )
      expect(JSON.stringify(deal)).not.toContain(SECRET)

      // Новое соответствие со скрытым полем — как с несуществующим; прежние сохраняются по id.
      const denied = await change(
        source,
        { fields: [{ key: 'x', fieldId: secret.id }] },
        project,
        limited,
      )
      expect(denied.status).toBe(422)
      expect(await problemOf(denied)).toMatchObject({ code: 'FIELD_NOT_FOUND' })
      const kept = shown?.fields.slice(0, 2).map(({ id }) => ({ id })) ?? []
      await json(await change(source, { fields: kept }, project, limited))
      expect((await sourceOf(source.source.id))?.fields.map((f) => f.field?.id)).toEqual([
        secret.id,
        option.id,
      ])

      // Группа «только чтение»: писать в неё через источник нельзя, как и руками.
      const reader = await memberWith(['view', 'edit'], { [hidden]: 'read' })
      const readOnly = await change(
        source,
        { fields: [{ key: 'x', fieldId: secret.id }] },
        project,
        reader,
      )
      expect(readOnly.status).toBe(403)

      // Роль без «сделки: изменять» и без записи о группе полей менять не может — и здесь тоже.
      const looker = await memberWith(['view', 'edit'], {}, ['view'])
      const lookOnly = await change(
        source,
        { fields: [{ key: 'x', fieldId: open.id }] },
        project,
        looker,
      )
      expect(lookOnly.status).toBe(403)
      // Группа открыта явно, но саму сделку роль не меняет — отказ тот же.
      const opened = await memberWith(['view', 'edit'], { [group]: 'edit' }, ['view'])
      const noDeals = await change(
        source,
        { fields: [{ key: 'x', fieldId: open.id }] },
        project,
        opened,
      )
      expect(noDeals.status).toBe(403)
      // Скрытая группа отвечает ей как всем: такого поля нет.
      const blind = await memberWith(['view', 'edit'], { [hidden]: 'hidden' }, ['view'])
      const unseen = await change(
        source,
        { fields: [{ key: 'x', fieldId: secret.id }] },
        project,
        blind,
      )
      expect(unseen.status).toBe(422)

      // Журнал проекта: ключи и id полей, без названий.
      const details = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('entity_id', '=', source.source.id)
        .where('action', '=', 'intake_source.updated')
        .execute()
      expect(details.length).toBeGreaterThan(0)
      expect(JSON.stringify(details)).not.toContain(secret.nameUk)
    })

    it('поле контакта, архивное и чужое, чужое соответствие, лишние ключи — отказ', async () => {
      const contactGroup = await json<FieldGroupSummary>(
        await call('POST', '/field-groups', { entity: 'contact', nameUk: 'Контакт' }),
        201,
      )
      const ofContact = await createField('text', undefined, contactGroup.id)
      const open = await createField('text')
      const mine = await createSource({ fields: [{ key: 'a', fieldId: open.id }] })
      const source = await createSource()
      const archived = await createField('text')
      expect((await call('POST', `/fields/${archived.id}/archive`)).status).toBe(200)
      const foreignGroup = await json<FieldGroupSummary>(
        await call('POST', '/field-groups', { entity: 'deal', nameUk: 'Чужа' }, other),
        201,
      )
      const theirs = await json<FieldDefinitionSummary>(
        await call(
          'POST',
          '/fields',
          { groupId: foreignGroup.id, nameUk: 'Чуже', type: 'text' },
          other,
        ),
        201,
      )
      for (const { id: fieldId } of [ofContact, archived, theirs]) {
        const notFound = await change(source, { fields: [{ key: 'a', fieldId }] })
        expect(notFound.status).toBe(422)
        expect(await problemOf(notFound)).toMatchObject({ code: 'FIELD_NOT_FOUND' })
      }

      const own = mine.source.fields[0]?.id as string
      const invalid: unknown[] = [
        [{ id: own }],
        [{ key: '  ', fieldId: open.id }],
        [{ key: 'a'.repeat(201), fieldId: open.id }],
        [{ key: 'a', fieldId: open.id, extra: 1 }],
        [{ key: 'a' }],
        ['a'],
        'a',
      ]
      for (const fields of invalid) {
        const res = await change(source, { fields })
        expect(res.status, JSON.stringify(fields)).toBe(400)
      }
      // Своё соответствие дважды — тоже не та форма.
      expect((await change(mine, { fields: [{ id: own }, { id: own }] })).status).toBe(400)
      expect((await sourceOf(mine.source.id))?.fields).toEqual(mine.source.fields)
    })

    it('соответствия успел изменить другой — 409, его правка цела; без прежнего списка — отказ', async () => {
      const [first, theirs, mine] = [
        await createField('text'),
        await createField('text'),
        await createField('text'),
      ]
      const source = await createSource({ fields: [{ key: 'a', fieldId: first.id }] })
      const own = source.source.fields[0]?.id as string
      const opened = [own]
      const changed = await update(source, {
        fields: [{ id: own }, { key: 'b', fieldId: theirs.id }],
      })
      const late = await change(source, {
        name: 'Запізніла назва',
        fieldsBefore: opened,
        fields: [{ id: own }, { key: 'c', fieldId: mine.id }],
      })
      expect(late.status).toBe(409)
      expect(await problemOf(late)).toMatchObject({ code: 'INTAKE_SOURCE_FIELDS_CHANGED' })
      expect(await sourceOf(source.source.id)).toEqual(changed)

      for (const body of [
        { fields: [{ id: own }] },
        { fieldsBefore: opened },
        { fields: [], fieldsBefore: ['не id'] },
      ]) {
        const res = await call('PATCH', `/intake-sources/${source.source.id}`, body)
        expect(res.status, JSON.stringify(body)).toBe(400)
      }
      expect(await sourceOf(source.source.id)).toEqual(changed)
    })

    it('другой проект не видит источник, его ключи и не ставит его поле', async () => {
      const field = await createField('text')
      const source = await createSource({ fields: [{ key: 'a', fieldId: field.id }] })
      expect((await change(source, { name: 'Чужа' }, other)).status).toBe(404)
      const keys = await call('GET', `/intake-sources/${source.source.id}/keys`, undefined, other)
      expect(keys.status).toBe(404)
      const stranger = await createSource({}, foreign.id, other)
      const res = await change(stranger, { fields: [{ key: 'a', fieldId: field.id }] }, other)
      expect(res.status).toBe(422)
    })
  })

  it('подсказка ключей — из заявок этого источника, без значений', async () => {
    const source = await createSource()
    const { keys } = await json<IntakeSourceKeys>(
      await call('GET', `/intake-sources/${source.source.id}/keys`),
    )
    expect(keys).toEqual([])
    await register(source, { city: SECRET, utm_source: 'google' })
    await register(source, { 'Ваш курс': 'Продажі' })
    await send(source.key, { lost: 'без event_id' })
    const answer = await json<IntakeSourceKeys>(
      await call('GET', `/intake-sources/${source.source.id}/keys`),
    )
    expect([...answer.keys].sort()).toEqual(['city', 'event_id', 'phone', 'utm_source', 'Ваш курс'])
    expect(JSON.stringify(answer)).not.toContain(SECRET)
  })
})
