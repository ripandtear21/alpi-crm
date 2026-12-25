import { withProject } from '@alpi/db'
import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  fullPermissions,
  type RolePermissions,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { phoneRow } from '../contacts/phones.ts'
import { loadFilterCatalog } from '../filters/custom.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { type BoardDeal, type DealsPage, listDealsPage } from './board.ts'

// Колонки полей основного контакта и организации в списке сделок (тикет crm-pipedrive-look/16)
// на настоящем PostgreSQL, API ходит ролью приложения: значения отдаются только для колонок из
// `columns=`; телефон и email — основные (как в списке контактов); контакт вне охвата
// контактов роли и записи без права «смотреть» — без значений (как `contactName`); поле из
// скрытой от роли группы не отдаётся, а колонка по нему — 422; страница на 50 строк с тремя
// такими колонками — то же число запросов к базе, что на 5. Имена — выдуманные.

const RELATED_KEYS = [
  'contactPhone',
  'contactEmail',
  'contactCustom',
  'organizationAddress',
  'organizationWebsite',
  'organizationCustom',
] as const

const q = (value: unknown) => encodeURIComponent(JSON.stringify(value))

describe('колонки полей контакта и организации в списке сделок', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Охват контактов «свои», группа «Таємне» контакта скрыта. */
  let limited: SignedInUser
  /** Только сделки: контакты и организации смотреть нельзя. */
  let dealsOnly: SignedInUser
  let projectA: string
  let pipeline: string
  let stage: string
  /** Контакт limited (в его охвате) с телефонами, email и своими полями. */
  let own: string
  /** Контакт администратора: вне охвата limited. */
  let foreign: string
  let organization: string
  let ownDeal: string
  let foreignDeal: string
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function group(entity: 'contact' | 'organization', nameUk: string) {
    return json<FieldGroupSummary>(
      await admin.api('POST', '/v1/field-groups', { project: projectA, body: { entity, nameUk } }),
      201,
    )
  }

  async function field(groupId: string, code: string, nameUk: string) {
    return json<FieldDefinitionSummary>(
      await admin.api('POST', '/v1/fields', {
        project: projectA,
        body: { groupId, nameUk, code, type: 'text' },
      }),
      201,
    )
  }

  async function contact(seed: {
    createdBy: string
    phones?: { phone: string; primary?: boolean }[]
    emails?: { email: string; primary?: boolean }[]
    custom?: Record<string, unknown>
    projectId?: string
  }): Promise<string> {
    counter += 1
    const projectId = seed.projectId ?? projectA
    const row = await h.owner
      .insertInto('contact')
      .values({
        project_id: projectId,
        first_name: `Клієнт ${counter}`,
        created_by: seed.createdBy,
        custom: JSON.stringify(seed.custom ?? {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const { phone, primary } of seed.phones ?? []) {
      await h.owner
        .insertInto('contact_phone')
        .values({
          project_id: projectId,
          contact_id: row.id,
          ...phoneRow(phone),
          is_primary: primary ?? false,
        })
        .execute()
    }
    for (const { email, primary } of seed.emails ?? []) {
      await h.owner
        .insertInto('contact_email')
        .values({ project_id: projectId, contact_id: row.id, email, is_primary: primary ?? false })
        .execute()
    }
    return row.id
  }

  async function deal(seed: {
    contact: string
    organization?: string | null
    title: string
  }): Promise<string> {
    const row = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectA,
        title: seed.title,
        pipeline_id: pipeline,
        stage_id: stage,
        amount: 0,
        currency: 'EUR',
        owner_id: admin.id,
        primary_contact_id: seed.contact,
        organization_id: seed.organization ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Сделки «Колонки …» по названию; `columns` — параметр `columns=` как есть. */
  async function rows(user: SignedInUser, columns?: string, status = 200) {
    const filter = q({ and: [{ field: 'title', op: 'starts_with', value: 'Колонки' }] })
    const res = await user.api(
      'GET',
      `/v1/deals?sort=title:asc&filter=${filter}${columns === undefined ? '' : `&columns=${encodeURIComponent(columns)}`}`,
      { project: projectA },
    )
    if (status !== 200) {
      expect(res.status, await res.text()).toBe(status)
      return []
    }
    return (await json<DealsPage>(res)).data
  }

  const byId = (list: BoardDeal[], id: string) => {
    const found = list.find((row) => row.id === id)
    if (!found) throw new Error(`нет сделки ${id}`)
    return found
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_related_columns')
    admin = await h.signIn('owner')
    limited = await h.signIn()
    dealsOnly = await h.signIn()
    projectA = (await h.createProject(admin, 'Колонки контакту')).id
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: projectA, code: 'rc1', name: 'Воронка rc1', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stage = (
      await h.owner
        .insertInto('stage')
        .values({ project_id: projectA, pipeline_id: pipeline, name: 'Новий лід', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id

    const contactGroup = await group('contact', 'Про клієнта')
    const secretGroup = await group('contact', 'Таємне')
    const organizationGroup = await group('organization', 'Про компанію')
    await field(contactGroup.id, 'misto', 'Місто')
    await field(secretGroup.id, 'sekret', 'Таємниця')
    await field(organizationGroup.id, 'galuz', 'Галузь')

    const limitedPermissions = fullPermissions()
    limitedPermissions.scopes.contacts = { read: 'own', write: 'own' }
    limitedPermissions.fieldGroups = { [secretGroup.id]: 'hidden' }
    const dealsOnlyPermissions = fullPermissions()
    dealsOnlyPermissions.actions.contacts = []
    dealsOnlyPermissions.actions.organizations = []
    for (const [user, permissions] of [
      [limited, limitedPermissions],
      [dealsOnly, dealsOnlyPermissions],
    ] as const) {
      const role = await createRole(h, projectA, permissions satisfies RolePermissions)
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: user.id, role_id: role })
        .execute()
    }

    own = await contact({
      createdBy: limited.id,
      // Основной — не первый по алфавиту: отдаётся основной, как в списке контактов.
      phones: [{ phone: '+380501112233' }, { phone: '+380671112233', primary: true }],
      emails: [{ email: 'olena@example.com', primary: true }, { email: 'a@example.com' }],
      custom: { misto: 'Київ', sekret: 'таємниця контакту' },
    })
    foreign = await contact({
      createdBy: admin.id,
      phones: [{ phone: '+380931112233', primary: true }],
      emails: [{ email: 'chuzhyi@example.com', primary: true }],
      custom: { misto: 'Львів' },
    })
    organization = (
      await h.owner
        .insertInto('organization')
        .values({
          project_id: projectA,
          name: 'ТОВ «Вигадка»',
          address: 'Київ, вул. Вигадана, 1',
          website: 'https://vyhadka.example',
          custom: JSON.stringify({ galuz: 'Освіта' }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    ownDeal = await deal({ contact: own, organization, title: 'Колонки 1' })
    foreignDeal = await deal({ contact: foreign, title: 'Колонки 2' })
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('без columns= полей контакта и организации в ответе нет', async () => {
    const list = await rows(admin)
    expect(list.map((row) => row.id)).toEqual([ownDeal, foreignDeal])
    for (const row of list) {
      for (const key of RELATED_KEYS) expect(row).not.toHaveProperty(key)
    }
  })

  it('отдаются только запрошенные колонки: основной телефон контакта и адрес организации', async () => {
    const list = await rows(admin, 'title,contact.phone,organization.address')
    const row = byId(list, ownDeal)
    expect(row.contactPhone).toBe('+380671112233')
    expect(row.organizationAddress).toBe('Київ, вул. Вигадана, 1')
    for (const key of [
      'contactEmail',
      'contactCustom',
      'organizationWebsite',
      'organizationCustom',
    ]) {
      expect(row).not.toHaveProperty(key)
    }
    // Сделка без организации — адрес пустой.
    expect(byId(list, foreignDeal).organizationAddress).toBeNull()
  })

  it('email, сайт и свои поля — по коду; в `contactCustom` только запрошенные поля', async () => {
    const list = await rows(
      admin,
      'contact.email,organization.website,contact.custom.misto,organization.custom.galuz',
    )
    const row = byId(list, ownDeal)
    expect(row.contactEmail).toBe('olena@example.com')
    expect(row.organizationWebsite).toBe('https://vyhadka.example')
    // Значение `sekret` у контакта есть, но колонка не запрошена.
    expect(row.contactCustom).toEqual({ misto: 'Київ' })
    expect(row.organizationCustom).toEqual({ galuz: 'Освіта' })
    expect(byId(list, foreignDeal).organizationCustom).toEqual({})
  })

  it('контакт вне охвата контактов роли — без телефона, email и своих полей, как без имени', async () => {
    const list = await rows(limited, 'contact.phone,contact.email,contact.custom.misto')
    const mine = byId(list, ownDeal)
    expect(mine.contactName).not.toBeNull()
    expect(mine.contactPhone).toBe('+380671112233')
    expect(mine.contactCustom).toEqual({ misto: 'Київ' })
    const other = byId(list, foreignDeal)
    expect(other.contactName).toBeNull()
    expect(other.contactPhone).toBeNull()
    expect(other.contactEmail).toBeNull()
    expect(other.contactCustom).toEqual({})
    expect(JSON.stringify(list)).not.toContain('chuzhyi@example.com')
    expect(JSON.stringify(list)).not.toContain('Львів')
  })

  it('поле скрытой от роли группы не отдаётся: колонка по нему — 422, администратору — значение', async () => {
    expect((await rows(admin, 'contact.custom.sekret')).map((r) => r.contactCustom)).toContainEqual(
      { sekret: 'таємниця контакту' },
    )
    await rows(limited, 'contact.custom.sekret', 422)
    const list = await rows(limited, 'contact.custom.misto')
    expect(JSON.stringify(list)).not.toContain('таємниця контакту')
  })

  it('без права смотреть контакты и организации — стандартные поля пустые, свои — 422', async () => {
    const list = await rows(dealsOnly, 'contact.phone,contact.email,organization.address')
    const row = byId(list, ownDeal)
    expect(row.contactPhone).toBeNull()
    expect(row.contactEmail).toBeNull()
    expect(row.organizationAddress).toBeNull()
    await rows(dealsOnly, 'contact.custom.misto', 422)
    await rows(dealsOnly, 'organization.custom.galuz', 422)
  })

  it('выгрузка CSV: те же колонки контакта и организации, у чужого контакта и без права — пусто (тикет crm-filters/43)', async () => {
    const columns = [
      'title',
      'contact.phone',
      'contact.email',
      'contact.custom.misto',
      'organization.address',
      'organization.custom.galuz',
    ]
    const file = async (user: SignedInUser, chosen: string[], status = 200) => {
      const res = await user.api(
        'GET',
        `/v1/deals/export.csv?sort=title:asc&lang=uk&columns=${encodeURIComponent(chosen.join(','))}`,
        { project: projectA },
      )
      const text = await res.text()
      expect(res.status, text).toBe(status)
      return text.trimEnd().split('\r\n')
    }
    const [header, mine, other] = await file(admin, columns)
    expect(header).toBe(
      'Назва,Телефон (Контакт),Інші телефони (Контакт),Email (Контакт),Інші email (Контакт),Місто (Контакт),Адреса (Організація),Галузь (Організація)',
    )
    expect(mine).toBe(
      'Колонки 1,+380671112233,+380501112233,olena@example.com,a@example.com,Київ,"Київ, вул. Вигадана, 1",Освіта',
    )
    expect(other).toBe('Колонки 2,+380931112233,,chuzhyi@example.com,,Львів,,')
    // Контакт вне охвата — пустые ячейки, как в списке.
    const scoped = await file(limited, columns)
    expect(scoped[1]).toBe(mine)
    expect(scoped[2]).toBe('Колонки 2,,,,,,,')
    // Поле скрытой группы — отказ, а не столбец; без права смотреть контакты — пусто.
    await file(limited, ['title', 'contact.custom.sekret'], 422)
    expect((await file(dealsOnly, ['title', 'contact.phone', 'organization.address']))[1]).toBe(
      'Колонки 1,,,',
    )
  })

  it('незнакомая колонка — 400', async () => {
    await rows(admin, 'contact.name', 400)
    await rows(admin, 'deal.custom.misto', 400)
  })

  it('страница на 50 строк с тремя колонками контакта и организации — столько же запросов к базе, сколько на 5', async () => {
    const projectC = (await h.createProject(admin, 'Колонки контакту В')).id
    const contactGroup = await json<FieldGroupSummary>(
      await admin.api('POST', '/v1/field-groups', {
        project: projectC,
        body: { entity: 'contact', nameUk: 'Про клієнта' },
      }),
      201,
    )
    await json<FieldDefinitionSummary>(
      await admin.api('POST', '/v1/fields', {
        project: projectC,
        body: { groupId: contactGroup.id, nameUk: 'Місто', code: 'misto', type: 'text' },
      }),
      201,
    )
    const pipelineC = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: projectC, code: 'rc9', name: 'Воронка rc9', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const stageC = (
      await h.owner
        .insertInto('stage')
        .values({ project_id: projectC, pipeline_id: pipelineC, name: 'Новий лід', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const organizations = await h.owner
      .insertInto('organization')
      .values(
        Array.from({ length: 50 }, (_, i) => ({
          project_id: projectC,
          name: `Організація ${i}`,
          address: `Адреса ${i}`,
        })),
      )
      .returning('id')
      .execute()
    for (let i = 0; i < 50; i++) {
      const id = await contact({
        createdBy: admin.id,
        projectId: projectC,
        phones: [{ phone: `+3805000000${String(i).padStart(2, '0')}`, primary: true }],
        custom: { misto: `Місто ${i}` },
      })
      await h.owner
        .insertInto('deal')
        .values({
          project_id: projectC,
          title: `Угода ${String(i).padStart(2, '0')}`,
          pipeline_id: pipelineC,
          stage_id: stageC,
          amount: 0,
          currency: 'EUR',
          owner_id: admin.id,
          primary_contact_id: id,
          organization_id: organizations[i]?.id ?? null,
        })
        .execute()
    }
    let queries = 0
    const counting = h.appDb.withPlugin({
      transformQuery: (args) => {
        queries += 1
        return args.node
      },
      transformResult: async (args) => args.result,
    })
    const columns = ['contact.phone', 'contact.custom.', 'organization.address']
    const countFor = async (limit: number) => {
      const page = await withProject(counting, projectC, async (trx) => {
        const permissions = fullPermissions()
        const custom = await loadFilterCatalog(trx, permissions, 'deal')
        const misto = custom.find((f) => f.code === 'misto' && f.via === 'contact')
        if (!misto) throw new Error('нет поля misto в каталоге')
        queries = 0
        return listDealsPage(
          {
            db: trx,
            projectId: projectC,
            actorId: admin.id,
            permissions,
            scope: { read: 'all', write: 'all' },
            viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
          },
          { status: 'any', archived: 'false', custom, zones: zonesOf('Europe/Kyiv', null) },
          {
            limit,
            sort: { column: 'title', direction: 'asc' },
            columns: columns.map((c) => (c === 'contact.custom.' ? `${c}${misto.id}` : c)),
          },
        )
      })
      return { page, queries }
    }
    const five = await countFor(5)
    const fifty = await countFor(50)
    expect(five.page.data).toHaveLength(5)
    expect(fifty.page.data).toHaveLength(50)
    expect(fifty.page.data[0]).toMatchObject({
      contactPhone: '+380500000000',
      contactCustom: { misto: 'Місто 0' },
      organizationAddress: 'Адреса 0',
    })
    expect(fifty.page.data[49]).toMatchObject({
      contactPhone: '+380500000049',
      organizationAddress: 'Адреса 49',
    })
    expect(fifty.queries).toBe(five.queries)
  }, 60_000)
})
