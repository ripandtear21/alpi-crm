import type { FieldType } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { withSyncProject } from './context.ts'
import { PIPEDRIVE_FIELD_GROUP } from './field-groups.ts'
import {
  crmFieldType,
  FIELD_DELETED,
  FIELD_TYPE_CHANGED,
  fetchPdFields,
  filledFieldKeys,
  type MappedCustom,
  mapCustomValues,
  PD_FIELD_TYPES,
  type PdField,
  PURCHASE_FIELDS,
  raiseUnmappedFields,
  readPdField,
  syncProjectFields,
  UNMAPPED_FIELD,
} from './fields.ts'

// Поля 1:1 как в Pipedrive (тикет crm-pipedrive-sync/08, ADR 0008): описания полей Pipedrive →
// поля CRM в проекте, где у поля есть значения; значения записи → `custom` по ссылкам. Pipedrive
// поддельный (fetch подменён), названия, ключи и значения выдуманы. Запись — ролью приложения.

const TOKEN = 'vygadanyi-token-fields-0123456789'

let h: ApiHarness
let admin: SignedInUser
let counter = 0

/** Выдуманный ключ-хэш поля Pipedrive: 40 шестнадцатеричных знаков. */
function newKey(): string {
  counter += 1
  return `f${counter.toString(16).padStart(39, '0')}`
}

/** Описание пользовательского поля в виде ответа `/api/v2/dealFields`. */
function rawField(
  name: string,
  type: string,
  extra: {
    key?: string
    options?: { id: number; label: string }[]
    important?: boolean
    pipelines?: number[]
    custom?: boolean
  } = {},
) {
  return {
    field_name: name,
    field_code: extra.key ?? newKey(),
    field_type: type,
    options: extra.options ?? null,
    subfields: null,
    is_custom_field: extra.custom ?? true,
    is_optional_response_field: false,
    ui_visibility: {
      add_visible_flag: true,
      details_visible_flag: true,
      show_in_pipelines: {
        show_in_all: extra.pipelines === undefined,
        pipeline_ids: extra.pipelines ?? [],
      },
    },
    important_fields: { enabled: extra.important ?? false, stage_ids: [] },
  }
}

function field(...args: Parameters<typeof rawField>): PdField {
  const parsed = readPdField(rawField(...args))
  if (!parsed) throw new Error('описание поля не прочитано')
  return parsed
}

const catalog = (fields: PdField[]) => new Map(fields.map((f) => [f.key, f]))

/** Поддельный Pipedrive: описания полей сделок страницами по курсору. */
function fakePipedrive(pages: unknown[][]) {
  const urls: URL[] = []
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    urls.push(url)
    if (url.pathname !== '/api/v2/dealFields') return new Response('{}', { status: 404 })
    const n = Number(url.searchParams.get('cursor') ?? '0')
    const body = {
      success: true,
      data: pages[n] ?? [],
      additional_data: { next_cursor: n + 1 < pages.length ? String(n + 1) : null },
    }
    return new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof globalThis.fetch
  let now = 0
  const client = createPipedriveClient({
    token: TOKEN,
    fetch,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
  })
  return { client, urls }
}

interface Project {
  id: string
  pipelineId: string
  stageId: string
}

async function newProject(name: string): Promise<Project> {
  const { id } = await h.createProject(admin, name)
  const pipeline = await h.owner
    .insertInto('pipeline')
    .values({ project_id: id, code: `p${++counter}`, name: 'Продаж', position: 1 })
    .returning('id')
    .executeTakeFirstOrThrow()
  const stage = await h.owner
    .insertInto('stage')
    .values({ project_id: id, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
    .returning('id')
    .executeTakeFirstOrThrow()
  return { id, pipelineId: pipeline.id, stageId: stage.id }
}

/** Ссылка Pipedrive служебной ролью (воронки и пользователей заводят тикеты 06 и 07). */
async function pdLink(
  projectId: string,
  entityType: string,
  entityId: string,
  externalId: string,
): Promise<void> {
  await h.owner
    .insertInto('external_link')
    .values({
      project_id: projectId,
      entity_type: entityType,
      entity_id: entityId,
      source: 'pipedrive',
      external_id: externalId,
    })
    .execute()
}

/** Поле CRM, связанное с ключом Pipedrive в проекте; нет — undefined. */
async function crmField(projectId: string, key: string) {
  const link = await h.owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', 'field')
    .where('external_id', '=', key)
    .executeTakeFirst()
  if (!link) return undefined
  const row = await h.owner
    .selectFrom('field_definition as f')
    .innerJoin('field_group as g', 'g.id', 'f.group_id')
    .select([
      'f.id',
      'f.code',
      'f.name_uk',
      'f.type',
      'f.entity',
      'f.position',
      'f.is_important',
      'f.pipeline_visibility',
      'g.name_uk as group',
    ])
    .where('f.id', '=', link.entity_id)
    .executeTakeFirstOrThrow()
  const options = await h.owner
    .selectFrom('field_option')
    .select(['id', 'name_uk'])
    .where('field_id', '=', row.id)
    .orderBy('position')
    .execute()
  const pipelines = await h.owner
    .selectFrom('field_pipeline')
    .select('pipeline_id')
    .where('field_id', '=', row.id)
    .execute()
  return { ...row, options, pipelines: pipelines.map((p) => p.pipeline_id) }
}

async function fieldCount(projectId: string) {
  const rows = await h.owner
    .selectFrom('field_definition')
    .select('id')
    .where('project_id', '=', projectId)
    .execute()
  return rows.length
}

async function issues(projectId: string, key: string) {
  return h.owner
    .selectFrom('pipedrive_issue')
    .select(['entity', 'code', 'blocking'])
    .where('project_id', '=', projectId)
    .where('pipedrive_id', '=', key)
    .where('resolved_at', 'is', null)
    .execute()
}

async function unmapped(projectId: string, entityType: string, pipedriveId: number) {
  const row = await h.owner
    .selectFrom('pipedrive_unmapped')
    .select('data')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', entityType)
    .where('entity_id', '=', String(pipedriveId))
    .executeTakeFirst()
  return (row?.data.custom_fields ?? {}) as Record<string, unknown>
}

function sync(project: Project, fields: PdField[], filled: Iterable<string>, entity = 'deal') {
  return syncProjectFields(
    h.appDb,
    project.id,
    entity as 'deal' | 'contact' | 'organization',
    fields,
    new Set(filled),
  )
}

function map(project: Project, fields: PdField[], record: unknown): Promise<MappedCustom> {
  return withSyncProject(h.appDb, project.id, (trx) =>
    mapCustomValues(trx, 'deal', record, catalog(fields)),
  )
}

beforeAll(async () => {
  h = await startApiHarness('alpi_sync_fields_test')
  admin = await h.signIn('owner')
})

afterAll(async () => {
  await h?.stop()
})

describe('типы полей Pipedrive → типы CRM', () => {
  const table: [string, FieldType | null][] = [
    ['varchar', 'text'],
    ['varchar_auto', 'text'],
    ['text', 'long_text'],
    ['double', 'number'],
    ['monetary', 'money'],
    ['date', 'date'],
    ['daterange', 'date_range'],
    ['time', 'time'],
    ['enum', 'single_option'],
    ['set', 'multi_option'],
    ['phone', 'phone'],
    ['address', 'address'],
    ['user', 'user'],
    ['timerange', null],
    ['org', null],
    ['people', null],
    ['autocomplete', null],
    ['json', null],
    ['zovsim-novyi-typ', null],
  ]

  it.each(table)('%s → %s', (pdType, crmType) => {
    expect(crmFieldType(pdType)).toBe(crmType)
  })

  it('таблица в коде — ровно поддержанные типы', () => {
    const supported = table.filter(([, crm]) => crm !== null).map(([pd]) => pd)
    expect(Object.keys(PD_FIELD_TYPES).sort()).toEqual(supported.sort())
  })

  it('readPdField: системное поле и описание без ключа — null', () => {
    expect(readPdField(rawField('Назва', 'varchar', { custom: false }))).toBeNull()
    expect(
      readPdField({ field_name: 'Без ключа', field_type: 'varchar', is_custom_field: true }),
    ).toBeNull()
  })
})

describe('поля сделки из поддельного Pipedrive', () => {
  it('все поддержанные типы заведены с тем же названием, группой и порядком вариантов; неподдержанный — UNMAPPED_FIELD и значение в pipedrive_unmapped', async () => {
    const project = await newProject('Поля всіх типів')
    await pdLink(project.id, 'pipeline', project.pipelineId, '501')
    await h.owner
      .insertInto('pipedrive_route')
      .values({ pipedrive_pipeline_id: 501, project_id: project.id, pipeline_code: 'pd-501' })
      .execute()
    const supported = [
      rawField('Коментар джерела', 'varchar'),
      rawField('Автодоповнення', 'varchar_auto'),
      rawField('Довгий опис', 'text'),
      rawField('Кількість учнів', 'double', { important: true }),
      rawField('Очікувана оплата', 'monetary'),
      rawField('Дата дзвінка', 'date'),
      rawField('Період навчання', 'daterange'),
      rawField('Час дзвінка', 'time'),
      rawField('Рівень', 'enum', {
        options: [
          { id: 31, label: 'Третій' },
          { id: 12, label: 'Перший' },
          { id: 20, label: 'Другий' },
        ],
        pipelines: [501],
      }),
      rawField('Інтереси', 'set', {
        options: [
          { id: 7, label: 'Курс' },
          { id: 8, label: 'Вебінар' },
        ],
      }),
      rawField('Телефон батьків', 'phone'),
      rawField('Адреса доставки', 'address'),
      rawField('Куратор', 'user'),
    ]
    const timerange = rawField('Вікно дзвінка', 'timerange')
    const org = rawField('Партнер', 'org')
    const system = rawField('Title', 'varchar', { custom: false })
    const { client, urls } = fakePipedrive([
      [system, ...supported.slice(0, 7)],
      [...supported.slice(7), timerange, org],
    ])

    const fields = await fetchPdFields(client, 'deal')
    expect(urls.map((u) => u.pathname)).toEqual(['/api/v2/dealFields', '/api/v2/dealFields'])
    expect(urls[0]?.searchParams.get('include_fields')).toBe('ui_visibility,important_fields')
    expect(fields.map((f) => f.key)).toEqual([
      ...supported.map((f) => f.field_code),
      timerange.field_code,
      org.field_code,
    ])

    const report = await sync(
      project,
      fields,
      fields.map((f) => f.key),
    )
    expect(report.created).toEqual(supported.map((f) => f.field_code))
    expect(report.unmapped).toEqual([timerange.field_code, org.field_code])

    const created = await Promise.all(supported.map((f) => crmField(project.id, f.field_code)))
    expect(created.map((f) => [f?.name_uk, f?.type, f?.group, f?.entity, f?.position])).toEqual(
      supported.map((f, i) => [
        f.field_name,
        crmFieldType(f.field_type),
        PIPEDRIVE_FIELD_GROUP,
        'deal',
        i + 1,
      ]),
    )
    const level = created[8]
    expect(level?.options.map((o) => o.name_uk)).toEqual(['Третій', 'Перший', 'Другий'])
    expect(level?.pipeline_visibility).toBe('selected')
    expect(level?.pipelines).toEqual([project.pipelineId])
    expect(created[3]?.is_important).toBe(true)
    expect(created[0]?.is_important).toBe(false)
    expect(created[0]?.pipeline_visibility).toBe('all')
    expect(await crmField(project.id, system.field_code)).toBeUndefined()

    for (const f of [timerange, org]) {
      expect(await crmField(project.id, f.field_code)).toBeUndefined()
      expect(await issues(project.id, f.field_code)).toEqual([
        { entity: 'deal_field', code: UNMAPPED_FIELD, blocking: false },
      ])
    }

    const mapped = await map(project, fields, {
      id: 9001,
      custom_fields: {
        [timerange.field_code]: { value: '09:00:00', until: '11:00:00', timezone_id: 318 },
        [org.field_code]: 4401,
        [supported[0]?.field_code ?? '']: 'Сайт',
      },
    })
    expect(mapped.custom).toEqual({ [created[0]?.code ?? '']: 'Сайт' })
    expect(mapped.unmappedFields.sort()).toEqual([timerange.field_code, org.field_code].sort())
    expect(await unmapped(project.id, 'deal', 9001)).toEqual({
      [timerange.field_code]: { value: '09:00:00', until: '11:00:00', timezone_id: 318 },
      [org.field_code]: 4401,
    })
  })

  it('поле с данными только в сделках воронки «Франч» — только в проекте «Франч»; поле без данных — нигде', async () => {
    const alpi = await newProject('ALPI')
    const franch = await newProject('Франч')
    const shared = field('Джерело', 'varchar')
    const franchOnly = field('Потенційний бюджет', 'double')
    const empty = field('Тестове поле', 'varchar')
    const fields = [shared, franchOnly, empty]

    const alpiDeals = [
      { id: 1, custom_fields: { [shared.key]: 'Instagram', [empty.key]: null } },
      { id: 2, custom_fields: { [franchOnly.key]: null, [empty.key]: '  ' } },
    ]
    const franchDeals = [
      { id: 3, custom_fields: { [franchOnly.key]: 25000, [shared.key]: 'Сайт', [empty.key]: '' } },
    ]
    expect([...filledFieldKeys(alpiDeals)]).toEqual([shared.key])
    expect([...filledFieldKeys(franchDeals)].sort()).toEqual([franchOnly.key, shared.key].sort())

    await sync(alpi, fields, filledFieldKeys(alpiDeals))
    await sync(franch, fields, filledFieldKeys(franchDeals))

    expect(await crmField(alpi.id, shared.key)).toBeDefined()
    expect(await crmField(franch.id, shared.key)).toBeDefined()
    expect(await crmField(alpi.id, franchOnly.key)).toBeUndefined()
    expect((await crmField(franch.id, franchOnly.key))?.name_uk).toBe('Потенційний бюджет')
    expect(await crmField(alpi.id, empty.key)).toBeUndefined()
    expect(await crmField(franch.id, empty.key)).toBeUndefined()
  })
})

describe('mapCustomValues', () => {
  it('вариант по id Pipedrive, несколько вариантов, сумма с валютой, интервал дат и прочие типы', async () => {
    const project = await newProject('Значення')
    const level = field('Рівень', 'enum', {
      options: [
        { id: 41, label: 'Початковий' },
        { id: 42, label: 'Середній' },
      ],
    })
    const topics = field('Теми', 'set', {
      options: [
        { id: 51, label: 'Продажі' },
        { id: 52, label: 'Маркетинг' },
        { id: 53, label: 'Фінанси' },
      ],
    })
    const money = field('Очікувана оплата', 'monetary')
    const period = field('Період', 'daterange')
    const time = field('Час', 'time')
    const address = field('Адреса', 'address')
    const curator = field('Куратор', 'user')
    const phone = field('Телефон', 'phone')
    const count = field('Учнів', 'double')
    const date = field('Дата', 'date')
    const fields = [level, topics, money, period, time, address, curator, phone, count, date]
    await sync(
      project,
      fields,
      fields.map((f) => f.key),
    )
    await pdLink(project.id, 'user', admin.id, '7001')

    const codes = Object.fromEntries(
      await Promise.all(
        fields.map(async (f) => [f.key, await crmField(project.id, f.key)] as const),
      ),
    )
    const option = (key: string, label: string) =>
      codes[key]?.options.find((o) => o.name_uk === label)?.id
    const code = (f: PdField) => codes[f.key]?.code ?? ''

    const mapped = await map(project, fields, {
      id: 9101,
      custom_fields: {
        [level.key]: 42,
        [topics.key]: [53, 51],
        [money.key]: { value: 1500.5, currency: 'EUR' },
        [period.key]: { value: '2026-12-01', until: '2026-12-20' },
        [time.key]: '09:30:00',
        [address.key]: { value: 'Київ, вул. Вигадана, 1', locality: 'Київ' },
        [curator.key]: 7001,
        [phone.key]: '+380 67 123 45 67',
        [count.key]: 12,
        [date.key]: '2026-12-13',
      },
    })
    expect(mapped.custom).toEqual({
      [code(level)]: option(level.key, 'Середній'),
      [code(topics)]: [option(topics.key, 'Продажі'), option(topics.key, 'Фінанси')],
      [code(money)]: { amount: 1500.5, currency: 'EUR' },
      [code(period)]: { from: '2026-12-01', to: '2026-12-20' },
      [code(time)]: '09:30',
      [code(address)]: 'Київ, вул. Вигадана, 1',
      [code(curator)]: admin.id,
      [code(phone)]: '+380 67 123 45 67',
      [code(count)]: 12,
      [code(date)]: '2026-12-13',
    })
    expect(mapped.unmappedFields).toEqual([])
    expect(await unmapped(project.id, 'deal', 9101)).toEqual({})

    // Неизвестный вариант, валюта вне EUR/UAH/USD, несвязанный пользователь — в pipedrive_unmapped.
    const odd = await map(project, fields, {
      id: 9102,
      custom_fields: {
        [level.key]: 49,
        [money.key]: { value: 100, currency: 'PLN' },
        [curator.key]: 7999,
        [count.key]: 3,
      },
    })
    expect(odd.custom).toEqual({ [code(count)]: 3 })
    expect(odd.unmappedFields.sort()).toEqual([level.key, money.key, curator.key].sort())
    expect(await unmapped(project.id, 'deal', 9102)).toEqual({
      [level.key]: 49,
      [money.key]: { value: 100, currency: 'PLN' },
      [curator.key]: 7999,
    })

    // Чего проверка значений не пропустит (тикет crm-integrations-api/28), проход не роняет: год
    // 0000 — в pipedrive_unmapped, остальные поля записи на месте. Сумму перенос округляет сам.
    const old = await map(project, fields, {
      id: 9103,
      custom_fields: {
        [date.key]: '0000-01-01',
        [period.key]: { value: '0000-01-01', until: '2026-12-20' },
        [money.key]: { value: 0.000000001, currency: 'EUR' },
        [count.key]: 5,
      },
    })
    expect(old.custom).toEqual({ [code(count)]: 5, [code(money)]: { amount: 0, currency: 'EUR' } })
    expect(await unmapped(project.id, 'deal', 9103)).toEqual({
      [date.key]: '0000-01-01',
      [period.key]: { value: '0000-01-01', until: '2026-12-20' },
    })

    // Год вне границ (тикет crm-pipedrive-look/87): значение цело, проблема несёт исходный день.
    expect(old.unmappedFields.sort()).toEqual([date.key, period.key].sort())
    const years = await map(project, fields, {
      id: 9104,
      custom_fields: {
        [date.key]: '0026-12-13',
        [period.key]: { value: '2026-12-01', until: '20265-12-20' },
        [count.key]: 6,
      },
    })
    expect(years.custom).toEqual({ [code(count)]: 6 })
    const yearIssues = [`${date.key}:0026-12-13`, `${period.key}:20265-12-20`]
    expect(years.unmappedFields.sort()).toEqual(yearIssues.sort())
    expect(await unmapped(project.id, 'deal', 9104)).toEqual({
      [date.key]: '0026-12-13',
      [period.key]: { value: '2026-12-01', until: '20265-12-20' },
    })
    await raiseUnmappedFields(h.appDb, project.id, 'deal', years.unmappedFields)
    for (const id of yearIssues) {
      expect(await issues(project.id, id)).toEqual([
        { entity: 'deal_field', code: UNMAPPED_FIELD, blocking: false },
      ])
    }

    // Повтор той же записи без лишних значений — ключ custom_fields убран из pipedrive_unmapped.
    await map(project, fields, { id: 9102, custom_fields: { [count.key]: 4 } })
    expect(await unmapped(project.id, 'deal', 9102)).toEqual({})

    await raiseUnmappedFields(h.appDb, project.id, 'deal', odd.unmappedFields)
    expect(await issues(project.id, level.key)).toEqual([
      { entity: 'deal_field', code: UNMAPPED_FIELD, blocking: false },
    ])
  })
})

describe('повтор прохода полей', () => {
  it('без дублей; новый вариант добавлен; переименование переименовано; удалённое поле остаётся с проблемой', async () => {
    const project = await newProject('Повтор')
    const key = newKey()
    const gone = field('Застаріле', 'varchar')
    const first = [
      field('Статус оплати', 'enum', {
        key,
        options: [
          { id: 1, label: 'Очікує' },
          { id: 2, label: 'Сплачено' },
        ],
      }),
      gone,
    ]
    const filled = [key, gone.key]
    await sync(project, first, filled)
    const again = await sync(project, first, filled)
    expect(again.created).toEqual([])
    expect(again.renamed).toEqual([])
    expect(await fieldCount(project.id)).toBe(2)
    const before = await crmField(project.id, key)

    const second = [
      field('Статус платежу', 'enum', {
        key,
        options: [
          { id: 3, label: 'Частково' },
          { id: 1, label: 'Очікує' },
          { id: 2, label: 'Сплачено повністю' },
        ],
      }),
    ]
    const report = await sync(project, second, [key])
    expect(report.created).toEqual([])
    expect(report.renamed).toEqual([key])
    expect(report.deleted).toEqual([gone.key])
    expect(await fieldCount(project.id)).toBe(2)

    const after = await crmField(project.id, key)
    expect(after?.id).toBe(before?.id)
    expect(after?.code).toBe(before?.code)
    expect(after?.name_uk).toBe('Статус платежу')
    expect(after?.options.map((o) => o.name_uk)).toEqual([
      'Частково',
      'Очікує',
      'Сплачено повністю',
    ])
    expect(after?.options.find((o) => o.name_uk === 'Очікує')?.id).toBe(
      before?.options.find((o) => o.name_uk === 'Очікує')?.id,
    )

    expect((await crmField(project.id, gone.key))?.name_uk).toBe('Застаріле')
    expect(await issues(project.id, gone.key)).toEqual([
      { entity: 'deal_field', code: FIELD_DELETED, blocking: false },
    ])
  })
})

describe('смена типа поля в Pipedrive', () => {
  it('varchar→enum и enum→varchar у заведённого поля: тип CRM прежний, проход не падает, остальные поля синхронизированы, значения нового вида — в pipedrive_unmapped', async () => {
    const project = await newProject('Зміна типу')
    const channel = newKey()
    const status = newKey()
    const other = newKey()
    const first = [
      field('Канал', 'varchar', { key: channel }),
      field('Статус', 'enum', {
        key: status,
        options: [
          { id: 101, label: 'Новий' },
          { id: 102, label: 'Старий' },
        ],
      }),
      field('Інше', 'varchar', { key: other }),
    ]
    await sync(project, first, [channel, status, other])

    const second = [
      field('Канал', 'enum', { key: channel, options: [{ id: 111, label: 'Сайт' }] }),
      field('Статус', 'varchar', { key: status }),
      field('Інше поле', 'varchar', { key: other }),
      field('Нове поле', 'double'),
    ]
    const fresh = second[3]?.key ?? ''
    const report = await sync(project, second, [channel, status, other, fresh])
    expect(report.retyped).toEqual([channel, status])
    expect(report.renamed).toEqual([other])
    expect(report.created).toEqual([fresh])

    const channelField = await crmField(project.id, channel)
    expect(channelField?.type).toBe('text')
    expect(channelField?.options).toEqual([])
    const statusField = await crmField(project.id, status)
    expect(statusField?.type).toBe('single_option')
    expect(statusField?.options.map((o) => o.name_uk)).toEqual(['Новий', 'Старий'])
    expect((await crmField(project.id, other))?.name_uk).toBe('Інше поле')
    expect((await crmField(project.id, fresh))?.type).toBe('number')
    for (const key of [channel, status]) {
      expect(await issues(project.id, key)).toEqual([
        { entity: 'deal_field', code: FIELD_TYPE_CHANGED, blocking: false },
      ])
    }

    const mapped = await map(project, second, {
      id: 9401,
      custom_fields: { [channel]: 111, [status]: 'Будь-що', [other]: 'Текст', [fresh]: 5 },
    })
    expect(mapped.custom).toEqual({
      [(await crmField(project.id, other))?.code ?? '']: 'Текст',
      [(await crmField(project.id, fresh))?.code ?? '']: 5,
    })
    expect(mapped.unmappedFields.sort()).toEqual([channel, status].sort())
    expect(await unmapped(project.id, 'deal', 9401)).toEqual({
      [channel]: 111,
      [status]: 'Будь-що',
    })
  })

  it('FIELD_TYPE_CHANGED закрывается, когда тип вернулся; FIELD_DELETED — когда поле снова есть (тикет 16)', async () => {
    const project = await newProject('Повернення поля')
    const channel = newKey()
    const gone = newKey()
    const first = [
      field('Канал', 'varchar', { key: channel }),
      field('Тимчасове', 'varchar', { key: gone }),
    ]
    await sync(project, first, [channel, gone])
    // Тип сменили, второе поле удалили — проблемы открыты.
    await sync(
      project,
      [field('Канал', 'enum', { key: channel, options: [{ id: 1, label: 'А' }] })],
      [channel],
    )
    expect(await issues(project.id, channel)).toEqual([
      { entity: 'deal_field', code: FIELD_TYPE_CHANGED, blocking: false },
    ])
    expect(await issues(project.id, gone)).toEqual([
      { entity: 'deal_field', code: FIELD_DELETED, blocking: false },
    ])
    // Тип вернули, поле восстановили — проблемы закрыты.
    const report = await sync(project, first, [channel, gone])
    expect(report.retyped).toEqual([])
    expect(report.deleted).toEqual([])
    expect(await issues(project.id, channel)).toEqual([])
    expect(await issues(project.id, gone)).toEqual([])
  })
})

describe('поля брони и пакетов', () => {
  it('«Пакет», «Пакет послуг», «Дата брони», «Після броні» не заведены, значения — в pipedrive_unmapped, без UNMAPPED_FIELD', async () => {
    expect(PURCHASE_FIELDS).toEqual(
      expect.arrayContaining(['Пакет', 'Пакет послуг', 'Дата брони', 'Після броні']),
    )
    const alpi = await newProject('Бронь ALPI')
    const franch = await newProject('Бронь Франч')
    const pack = field('Пакет', 'enum', { options: [{ id: 61, label: 'PRO' }] })
    const services = field('Пакет послуг', 'set', { options: [{ id: 71, label: 'VIP' }] })
    const booked = field('Дата брони', 'date')
    const after = field('Після броні', 'enum', { options: [{ id: 81, label: 'Так' }] })
    const purchase = [pack, services, booked, after]
    const fields = PURCHASE_FIELDS.filter((name) => !purchase.some((f) => f.name === name))
      .map((name) => field(name, 'varchar'))
      .concat(purchase)
    for (const project of [alpi, franch]) {
      const report = await sync(
        project,
        fields,
        fields.map((f) => f.key),
      )
      expect(report.created).toEqual([])
      expect(report.unmapped).toEqual([])
      expect(await fieldCount(project.id)).toBe(0)
    }

    const values = {
      [pack.key]: 61,
      [services.key]: [71],
      [booked.key]: '2026-11-20',
      [after.key]: 81,
    }
    const mapped = await map(alpi, fields, { id: 9201, custom_fields: values })
    expect(mapped.custom).toEqual({})
    expect(mapped.unmappedFields).toEqual([])
    expect(await unmapped(alpi.id, 'deal', 9201)).toEqual(values)
    for (const f of fields) expect(await issues(alpi.id, f.key)).toEqual([])
  })
})

describe('поля оплаты — обычные поля сделки', () => {
  it('«Страница оплаты», «Дата (страница оплаты)», «Сделка WFP», «Планирует оплату» заведены, значения — в deal.custom и в GET /v1/deals/{id}', async () => {
    const project = await newProject('Оплата')
    const page = field('Страница оплаты', 'text')
    const pageDate = field('Дата (страница оплаты)', 'date')
    const wfp = field('Сделка WFP', 'varchar')
    const plans = field('Планирует оплату', 'enum', {
      options: [
        { id: 91, label: 'На этой неделе' },
        { id: 92, label: 'В этом месяце' },
      ],
    })
    const fields = [page, pageDate, wfp, plans]
    for (const f of fields) expect(PURCHASE_FIELDS).not.toContain(f.name)
    const report = await sync(
      project,
      fields,
      fields.map((f) => f.key),
    )
    expect(report.created).toEqual(fields.map((f) => f.key))

    const created = await Promise.all(fields.map((f) => crmField(project.id, f.key)))
    expect(created.map((f) => [f?.name_uk, f?.type])).toEqual([
      ['Страница оплаты', 'long_text'],
      ['Дата (страница оплаты)', 'date'],
      ['Сделка WFP', 'text'],
      ['Планирует оплату', 'single_option'],
    ])

    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: project.id, first_name: 'Вигаданий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: project.id,
        title: 'Угода з оплатою',
        pipeline_id: project.pipelineId,
        stage_id: project.stageId,
        primary_contact_id: contact.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    const url = 'https://pay.example.test/alpi/9301'
    const mapped = await withSyncProject(h.appDb, project.id, async (trx) => {
      const result = await mapCustomValues(
        trx,
        'deal',
        {
          id: 9301,
          custom_fields: {
            [page.key]: url,
            [pageDate.key]: '2026-12-10',
            [wfp.key]: 'WFP-0001',
            [plans.key]: 92,
          },
        },
        catalog(fields),
      )
      await trx
        .updateTable('deal')
        .set({ custom: JSON.stringify(result.custom) })
        .where('id', '=', deal.id)
        .execute()
      return result
    })
    expect(mapped.unmappedFields).toEqual([])
    expect(await unmapped(project.id, 'deal', 9301)).toEqual({})

    const expected = {
      [created[0]?.code ?? '']: url,
      [created[1]?.code ?? '']: '2026-12-10',
      [created[2]?.code ?? '']: 'WFP-0001',
      [created[3]?.code ?? '']: created[3]?.options.find((o) => o.name_uk === 'В этом месяце')?.id,
    }
    expect(mapped.custom).toEqual(expected)

    const res = await admin.api('GET', `/v1/deals/${deal.id}`, { project: project.id })
    const text = await res.text()
    expect(res.status, text).toBe(200)
    expect((JSON.parse(text) as { custom: Record<string, unknown> }).custom).toEqual(expected)
  })
})
