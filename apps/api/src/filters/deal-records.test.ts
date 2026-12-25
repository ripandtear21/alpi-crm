import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  type FilterGroup,
  fullPermissions,
  parseFilter,
  type RoleSummary,
  type SavedFilterResponse,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DealsPage } from '../deals/board.ts'
import type { TaskScopeRole } from '../tasks/scope.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemFields } from '../testing/problem.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { compileFilter } from './compile.ts'
import { type CatalogField, loadFilterCatalog } from './custom.ts'

// Условия фильтра сделок по основному контакту (`contact.*`), организации (`organization.*`) и
// регистрациям (`registration.*`) сделки (тикет crm-filters/16). Настоящий PostgreSQL;
// построитель — ролью приложения в контексте проекта (row-level security), права и скрытые
// поля — через API сессией. Имена — вымышленные.

/** Часовой пояс проектов по умолчанию (migrations/0001_project_isolation.ts). */
const KYIV = 'Europe/Kyiv'

/**
 * 4 декабря 2026, пятница, 00:30 по Киеву (UTC+2); по UTC ещё 3 декабря. Неделя — с понедельника
 * 30 ноября, месяц — декабрь.
 */
const NOW = '2026-12-03T22:30:00.000Z'
/** 1 декабря, 00:30 по Киеву — этот месяц; по UTC ещё ноябрь. */
const DEC_1_KYIV = '2026-11-30T22:30:00.000Z'
/** 30 ноября, 23:30 по Киеву — прошлый месяц; по UTC — тоже 30 ноября. */
const NOV_30_KYIV = '2026-11-30T21:30:00.000Z'
/** 30 ноября, понедельник, 00:30 по Киеву — эта неделя; по UTC — воскресенье 29-го. */
const MON_KYIV = '2026-11-29T22:30:00.000Z'
/** 29 ноября, воскресенье, 23:30 по Киеву — прошлая неделя. */
const SUN_KYIV = '2026-11-29T21:30:00.000Z'

interface SeedContact {
  language?: 'uk' | 'ru'
  createdAt?: string
  custom?: Record<string, unknown>
}

interface SeedOrganization {
  name: string
  address?: string
  custom?: Record<string, unknown>
  deleted?: boolean
}

interface SeedRegistration {
  form?: string
  pageUrl?: string
  utmSource?: string
  utmMedium?: string
  utmCampaign?: string
  registeredAt?: string
}

interface SeedDeal {
  contact: SeedContact
  organization?: SeedOrganization
  /** Участник сделки (deal_participant) — не основной контакт. */
  participant?: SeedContact
  registrations?: SeedRegistration[]
  owner?: string | null
}

describe('условия по контакту, организации и регистрациям сделки (crm-filters/16)', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Роль «Таємні контакти»: группа полей контакта «Таємна» скрыта. */
  let limited: SignedInUser
  /** Роль «Угоди всі, контакти свої»: охват чтения контактов уже охвата сделок. */
  let scoped: SignedInUser
  let projectA: string
  let projectB: string
  let city: FieldDefinitionSummary
  let met: FieldDefinitionSummary
  let vip: FieldDefinitionSummary
  let industry: FieldDefinitionSummary
  /** Поле контакта «пользователь»: значение «я» у ключа API — 400. */
  let curator: FieldDefinitionSummary
  /** Группа видимых полей контакта. */
  let contactsGroup: FieldGroupSummary
  /** Ключ API проекта A с полными правами: «я» у него нет. */
  let key: KeyClient
  let counter = 0

  const api =
    (user: SignedInUser, project = projectA) =>
    (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
      user.api(method, `/v1${path}`, { project, ...(body === undefined ? {} : { body }) })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  const q = (value: unknown) => encodeURIComponent(JSON.stringify(value))

  async function group(entity: 'contact' | 'organization', nameUk: string, project = projectA) {
    return json<FieldGroupSummary>(
      await api(admin, project)('POST', '/field-groups', { entity, nameUk }),
      201,
    )
  }

  async function createField(
    groupId: string,
    code: string,
    type: string,
    project = projectA,
  ): Promise<FieldDefinitionSummary> {
    return json(
      await api(admin, project)('POST', '/fields', {
        groupId,
        nameUk: `Поле ${code}`,
        code,
        type,
      }),
      201,
    )
  }

  async function createPipeline(projectId = projectA) {
    counter += 1
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `dr${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id: pipeline.id, stage: stage.id }
  }

  async function insertContact(projectId: string, contact: SeedContact): Promise<string> {
    counter += 1
    const row = await h.owner
      .insertInto('contact')
      .values({
        project_id: projectId,
        first_name: `Клієнт${counter}`,
        last_name: 'Вигаданий',
        language: contact.language ?? null,
        custom: JSON.stringify(contact.custom ?? {}),
        ...(contact.createdAt ? { created_at: contact.createdAt } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  let intakeSource: Record<string, string> = {}

  /** Источник заявок проекта (для внешнего ключа регистрации). */
  async function sourceOf(projectId: string, pipelineId: string): Promise<string> {
    const known = intakeSource[projectId]
    if (known) return known
    const row = await h.owner
      .insertInto('intake_source')
      .values({
        project_id: projectId,
        name: `Вебінари ${++counter}`,
        pipeline_id: pipelineId,
        key_hash: String(counter).padStart(64, 'd'),
        key_prefix: 'alpi_src_drt',
        created_by: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    intakeSource = { ...intakeSource, [projectId]: row.id }
    return row.id
  }

  /** Сделки прямо в базе (служебной ролью): контакт, организация, участник, регистрации. */
  async function seed(
    pipeline: { id: string; stage: string },
    deals: SeedDeal[],
    projectId = projectA,
  ): Promise<string[]> {
    const out: string[] = []
    for (const deal of deals) {
      const contactId = await insertContact(projectId, deal.contact)
      let organizationId: string | null = null
      if (deal.organization) {
        const org = await h.owner
          .insertInto('organization')
          .values({
            project_id: projectId,
            name: deal.organization.name,
            address: deal.organization.address ?? null,
            custom: JSON.stringify(deal.organization.custom ?? {}),
            deleted_at: deal.organization.deleted ? new Date() : null,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        organizationId = org.id
      }
      counter += 1
      const row = await h.owner
        .insertInto('deal')
        .values({
          project_id: projectId,
          title: `Угода ${counter}`,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stage,
          amount: 0,
          currency: 'EUR',
          owner_id: deal.owner === undefined ? admin.id : deal.owner,
          primary_contact_id: contactId,
          organization_id: organizationId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      if (deal.participant) {
        await h.owner
          .insertInto('deal_participant')
          .values({
            project_id: projectId,
            deal_id: row.id,
            contact_id: await insertContact(projectId, deal.participant),
          })
          .execute()
      }
      for (const reg of deal.registrations ?? []) {
        await h.owner
          .insertInto('registration')
          .values({
            project_id: projectId,
            intake_source_id: await sourceOf(projectId, pipeline.id),
            event_id: `podiya-${++counter}`,
            contact_id: contactId,
            deal_id: row.id,
            form: reg.form ?? null,
            page_url: reg.pageUrl ?? null,
            utm_source: reg.utmSource ?? null,
            utm_medium: reg.utmMedium ?? null,
            utm_campaign: reg.utmCampaign ?? null,
            registered_at: reg.registeredAt ?? null,
          })
          .execute()
      }
      out.push(row.id)
    }
    return out
  }

  /** Каталог полей сделок для полных прав: свои поля, поля контакта и организации. */
  async function fullCatalog(projectId = projectA): Promise<CatalogField[]> {
    return withProject(h.appDb, projectId, (trx) =>
      loadFilterCatalog(trx, fullPermissions(), 'deal'),
    )
  }

  /** Права роли и смотрящий для построителя: из них он берёт охват задач и охват контактов. */
  const fullRole = (): TaskScopeRole => ({
    permissions: fullPermissions(),
    viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
  })

  /**
   * id сделок воронки `pipelineId` по условию `condition` на момент NOW: parseFilter с каталогом
   * полных прав и построитель ролью приложения в контексте проекта. `role` — FilterViewer.tasks:
   * права и смотрящий, из них построитель берёт охват чтения контактов (условия `contact.*`);
   * null — не передан.
   */
  async function matching(
    pipelineId: string,
    condition: object,
    projectId = projectA,
    role: TaskScopeRole | null = fullRole(),
  ): Promise<string[]> {
    const custom = await fullCatalog(projectId)
    const parsed = parseFilter(
      'deals',
      { and: [{ field: 'pipeline', op: 'eq', value: pipelineId }, condition] },
      custom,
    )
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
    if (!parsed.ok) return []
    const rows = await withProject(h.appDb, projectId, (trx) =>
      trx
        .selectFrom('deal')
        .select('deal.id')
        .where(
          compileFilter('deals', parsed.filter, {
            actorId: admin.id,
            custom,
            zones: zonesOf(KYIV, null),
            now: new Date(NOW),
            ...(role ? { tasks: role } : {}),
          }),
        )
        .execute(),
    )
    return rows.map((row) => row.id).sort()
  }

  const sorted = (...ids: (string | undefined)[]) => ids.map((id) => id ?? '').sort()

  /** id сделок выдачи `/v1/deals` пользователя `user` по фильтру (любой статус). */
  async function listed(user: SignedInUser, params: string, project = projectA) {
    const page = await json<DealsPage & { unavailableConditions?: number }>(
      await api(user, project)('GET', `/deals?status=any&limit=200&${params}`),
    )
    return { ids: page.data.map((deal) => deal.id).sort(), page }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_filter_deal_records')
    admin = await h.signIn('owner')
    limited = await h.signIn()
    scoped = await h.signIn()
    projectA = (await h.createProject(admin, 'Записи А')).id
    projectB = (await h.createProject(admin, 'Записи Б')).id
    const contacts = await group('contact', 'Контакти')
    contactsGroup = contacts
    const hidden = await group('contact', 'Таємна')
    const organizations = await group('organization', 'Організації')
    city = await createField(contacts.id, 'city', 'text')
    met = await createField(contacts.id, 'met', 'date')
    vip = await createField(hidden.id, 'vip', 'text')
    industry = await createField(organizations.id, 'industry', 'text')
    curator = await createField(contacts.id, 'curator', 'user')
    key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
    // Роль «Таємні контакти»: группа «Таємна» полей контакта скрыта.
    const limitedRole = await json<RoleSummary>(
      await admin.api('POST', '/roles', {
        project: projectA,
        body: {
          name: 'Таємні контакти',
          permissions: {
            actions: { deals: ['view'], contacts: ['view'], organizations: ['view'] },
            scopes: {
              deals: { read: 'all', write: 'all' },
              contacts: { read: 'all', write: 'all' },
            },
            fieldGroups: { [hidden.id]: 'hidden' },
          },
        },
      }),
      201,
    )
    // Роль «Угоди всі, контакти свої».
    const scopedRole = await json<RoleSummary>(
      await admin.api('POST', '/roles', {
        project: projectA,
        body: {
          name: 'Угоди всі, контакти свої',
          permissions: {
            actions: { deals: ['view'], contacts: ['view'], organizations: ['view'] },
            scopes: {
              deals: { read: 'all', write: 'all' },
              contacts: { read: 'own', write: 'own' },
            },
          },
        },
      }),
      201,
    )
    await h.owner
      .insertInto('project_member')
      .values([
        { project_id: projectA, user_id: limited.id, role_id: limitedRole.id },
        { project_id: projectA, user_id: scoped.id, role_id: scopedRole.id },
      ])
      .execute()
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('основной контакт сделки', () => {
    it('«Контакт: мова = uk», «створено — цей місяць», пользовательское поле; участник сделки не считается', async () => {
      const pipeline = await createPipeline()
      const [uk, ru, none] = await seed(pipeline, [
        {
          contact: {
            language: 'uk',
            createdAt: DEC_1_KYIV,
            custom: { city: 'Київ', met: '2026-12-02' },
          },
        },
        // Участник с теми же значениями сделку не добавляет: «контакт» сделки — основной.
        {
          contact: { language: 'ru', createdAt: NOV_30_KYIV, custom: { city: 'Львів' } },
          participant: {
            language: 'uk',
            createdAt: DEC_1_KYIV,
            custom: { city: 'Київ', met: '2026-12-02' },
          },
        },
        { contact: { createdAt: '2026-10-01T10:00:00Z' } },
      ])
      const run = (condition: object) => matching(pipeline.id, condition)

      expect(await run({ field: 'contact.language', op: 'eq', value: 'uk' })).toEqual(sorted(uk))
      expect(await run({ field: 'contact.language', op: 'empty' })).toEqual(sorted(none))
      expect(await run({ field: 'contact.language', op: 'neq', value: 'uk' })).toEqual(
        sorted(ru, none),
      )
      // «Цей місяць» — по поясу проекта: 1 декабря 00:30 по Киеву (по UTC ещё ноябрь) — да,
      // 30 ноября 23:30 — нет.
      expect(
        await run({ field: 'contact.createdAt', op: 'eq', value: { relative: 'this_month' } }),
      ).toEqual(sorted(uk))
      expect(await run({ field: 'contact.name', op: 'starts_with', value: 'клієнт' })).toEqual(
        sorted(uk, ru, none),
      )
      // Пользовательские поля контакта — по коду и по id; относительная дата — тоже.
      expect(await run({ field: 'contact.custom.city', op: 'eq', value: 'київ' })).toEqual(
        sorted(uk),
      )
      expect(await run({ field: `contact.custom.${city.id}`, op: 'empty' })).toEqual(sorted(none))
      expect(
        await run({
          field: `contact.custom.${met.id}`,
          op: 'eq',
          value: { relative: 'this_week' },
        }),
      ).toEqual(sorted(uk))
    })

    it('у ссылки на поле контакта — id в сохранённом виде; поле самой сделки с тем же кодом не подходит', async () => {
      const custom = await fullCatalog()
      const parsed = parseFilter(
        'deals',
        { and: [{ field: 'contact.custom.city', op: 'eq', value: 'Київ' }] },
        custom,
      )
      expect(parsed).toEqual({
        ok: true,
        filter: { and: [{ field: `contact.custom.${city.id}`, op: 'eq', value: 'Київ' }] },
      })
      // Поле контакта — не поле сделки и не поле организации.
      for (const field of ['custom.city', `custom.${city.id}`, 'organization.custom.city']) {
        const wrong = parseFilter('deals', { and: [{ field, op: 'not_empty' }] }, custom)
        expect(wrong, field).toMatchObject({ ok: false, error: { unknownCustomField: field } })
      }
    })
  })

  describe('организация сделки', () => {
    it('«Організація: назва містить …», пользовательское поле; сделка без организации — только под «порожньо»', async () => {
      const pipeline = await createPipeline()
      const [alfa, beta, without, trashed] = await seed(pipeline, [
        { contact: {}, organization: { name: 'Альфа Груп', custom: { industry: 'IT' } } },
        {
          contact: {},
          organization: {
            name: 'Бета',
            address: 'Київ, вул. Вигадана 1',
            custom: { industry: 'Торгівля' },
          },
        },
        { contact: {} },
        // Организация в корзине — как её нет.
        {
          contact: {},
          organization: { name: 'Альфа Стара', custom: { industry: 'IT' }, deleted: true },
        },
      ])
      const run = (condition: object) => matching(pipeline.id, condition)

      expect(await run({ field: 'organization.name', op: 'contains', value: 'альфа' })).toEqual(
        sorted(alfa),
      )
      expect(await run({ field: 'organization.custom.industry', op: 'eq', value: 'IT' })).toEqual(
        sorted(alfa),
      )
      // «Не …» — только сделки с организацией.
      expect(await run({ field: 'organization.name', op: 'neq', value: 'Бета' })).toEqual(
        sorted(alfa),
      )
      expect(
        await run({ field: `organization.custom.${industry.id}`, op: 'neq', value: 'IT' }),
      ).toEqual(sorted(beta))
      expect(await run({ field: 'organization.address', op: 'not_empty' })).toEqual(sorted(beta))
      // «Порожньо» — и сделки без организации.
      expect(await run({ field: 'organization.address', op: 'empty' })).toEqual(
        sorted(alfa, without, trashed),
      )
      expect(await run({ field: 'organization.custom.industry', op: 'empty' })).toEqual(
        sorted(without, trashed),
      )
      expect(
        await run({
          field: 'organization.createdAt',
          op: 'gt',
          value: '2026-01-01T00:00:00+02:00',
        }),
      ).toEqual(sorted(alfa, beta))
    })
  })

  describe('скрытые от роли поля контакта', () => {
    it('условие по полю контакта из скрытой группы не применяется и есть в unavailableConditions; прямой запрос — 422', async () => {
      const pipeline = await createPipeline()
      const [secret, plain] = await seed(pipeline, [
        { contact: { custom: { vip: 'так', city: 'Київ' } } },
        { contact: { custom: { city: 'Київ' } } },
      ])
      const conditions: FilterGroup = {
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline.id },
          { field: 'contact.custom.vip', op: 'eq', value: 'так' },
        ],
      }
      // Администратор видит поле: условие применяется.
      expect((await listed(admin, `filter=${q(conditions)}`)).ids).toEqual(sorted(secret))

      // Прямой запрос с полем скрытой группы — как с неизвестным кодом.
      for (const [user, field] of [
        [limited, 'contact.custom.vip'],
        [limited, `contact.custom.${vip.id}`],
        [admin, 'contact.custom.nope'],
        [admin, 'organization.custom.city'],
      ] as const) {
        const res = await api(user)(
          'GET',
          `/deals?filter=${q({ and: [{ field, op: 'not_empty' }] })}`,
        )
        expect(problemFields(await json(res, 422), 422), field).toMatchObject({
          code: 'CUSTOM_FIELD_UNKNOWN',
        })
      }

      // Общий фильтр с этим условием: у «Таємні контакти» оно не применяется.
      const saved = await json<SavedFilterResponse>(
        await api(admin)('POST', '/filters', {
          type: 'deals',
          name: 'VIP-клієнти',
          visibility: 'project',
          conditions,
        }),
        201,
      )
      const mine = await listed(admin, `filter_id=${saved.id}`)
      expect(mine.ids).toEqual(sorted(secret))
      expect(mine.page.unavailableConditions).toBe(0)
      const theirs = await listed(limited, `filter_id=${saved.id}`)
      expect(theirs.page.unavailableConditions).toBe(1)
      expect(theirs.ids).toEqual(sorted(secret, plain))
      const opened = await json<SavedFilterResponse>(
        await api(limited)('GET', `/filters/${saved.id}`),
      )
      expect(opened.unavailableConditions).toBe(1)
      expect(opened.conditions).toEqual({
        and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }],
      })
      expect(JSON.stringify(opened)).not.toContain(vip.id)
    })

    it('поле контакта в архиве: прямой запрос — 422, в сохранённом фильтре не применяется', async () => {
      const old = await createField(contactsGroup.id, `old${++counter}`, 'text')
      const pipeline = await createPipeline()
      const [marked, plain] = await seed(pipeline, [
        { contact: { custom: { [old.code]: 'так' } } },
        { contact: {} },
      ])
      const conditions: FilterGroup = {
        and: [
          { field: 'pipeline', op: 'eq', value: pipeline.id },
          { field: `contact.custom.${old.code}`, op: 'eq', value: 'так' },
        ],
      }
      expect((await listed(admin, `filter=${q(conditions)}`)).ids).toEqual(sorted(marked))
      const saved = await json<SavedFilterResponse>(
        await api(admin)('POST', '/filters', {
          type: 'deals',
          name: 'Старе поле',
          visibility: 'project',
          conditions,
        }),
        201,
      )
      await json(await api(admin)('POST', `/fields/${old.id}/archive`))
      const res = await api(admin)('GET', `/deals?filter=${q(conditions)}`)
      expect(problemFields(await json(res, 422), 422)).toMatchObject({
        code: 'CUSTOM_FIELD_UNKNOWN',
      })
      const opened = await listed(admin, `filter_id=${saved.id}`)
      expect(opened.page.unavailableConditions).toBe(1)
      expect(opened.ids).toEqual(sorted(marked, plain))
      const response = await json<SavedFilterResponse>(
        await api(admin)('GET', `/filters/${saved.id}`),
      )
      expect(response.unavailableConditions).toBe(1)
    })
  })

  describe('охват контактов смотрящего', () => {
    // Охват чтения контактов построитель берёт из FilterViewer.tasks — прав роли и смотрящего,
    // которые выдача сделок (deals/board.ts, dealsWhere) и массовая операция уже передают.
    it('условие по контакту не находит сделку, чей контакт вне охвата контактов смотрящего, — ни одним оператором', async () => {
      const pipeline = await createPipeline()
      // Сделка «своя» у scoped: её контакт ему виден (охват контактов — по сделкам).
      const [own, foreign, foreignEmpty] = await seed(pipeline, [
        { contact: { language: 'ru', custom: { city: 'Одеса' } }, owner: scoped.id },
        { contact: { language: 'ru', custom: { city: 'Одеса' } } },
        { contact: {} },
      ])
      const all = { and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }] }
      // Чужие сделки в его выдаче есть: охват сделок — «все».
      expect((await listed(scoped, `filter=${q(all)}`)).ids).toEqual(
        sorted(own, foreign, foreignEmpty),
      )
      const cases: [object, (string | undefined)[], (string | undefined)[]][] = [
        [{ field: 'contact.language', op: 'eq', value: 'ru' }, [own, foreign], [own]],
        [
          { field: 'contact.name', op: 'starts_with', value: 'К' },
          [own, foreign, foreignEmpty],
          [own],
        ],
        [{ field: 'contact.custom.city', op: 'eq', value: 'Одеса' }, [own, foreign], [own]],
        // «Не …» и «порожньо» тоже не отвечают на контакт вне охвата.
        [
          { field: 'contact.language', op: 'neq', value: 'uk' },
          [own, foreign, foreignEmpty],
          [own],
        ],
        [{ field: 'contact.custom.city', op: 'neq', value: 'Київ' }, [own, foreign], [own]],
        [{ field: 'contact.language', op: 'empty' }, [foreignEmpty], []],
        [{ field: 'contact.custom.city', op: 'empty' }, [foreignEmpty], []],
        [
          { field: 'contact.name', op: 'not_contains', value: 'zzz' },
          [own, foreign, foreignEmpty],
          [own],
        ],
      ]
      for (const [condition, byAdmin, byScoped] of cases) {
        const filter = { and: [...all.and, condition] }
        const label = JSON.stringify(condition)
        expect((await listed(admin, `filter=${q(filter)}`)).ids, label).toEqual(sorted(...byAdmin))
        expect((await listed(scoped, `filter=${q(filter)}`)).ids, label).toEqual(
          sorted(...byScoped),
        )
      }
    })

    it('«URL сторінки» регистрации проверяется только у регистраций, чей контакт в охвате контактов смотрящего; остальные поля регистрации — у всех', async () => {
      // /v1/registrations отдаёт адрес страницы только при видимом контакте регистрации
      // (registrations.ts, toView): в строке запроса бывают email и телефон клиента.
      const pipeline = await createPipeline()
      const [own, foreign, without] = await seed(pipeline, [
        {
          contact: {},
          owner: scoped.id,
          registrations: [{ pageUrl: 'https://example.com/?email=svij@x.ua', utmSource: 'google' }],
        },
        {
          contact: {},
          registrations: [
            { pageUrl: 'https://example.com/?email=chuzhyj@x.ua', utmSource: 'google' },
          ],
        },
        { contact: {} },
      ])
      const byPipeline = { field: 'pipeline', op: 'eq', value: pipeline.id }
      const cases: [object, (string | undefined)[], (string | undefined)[]][] = [
        [{ field: 'registration.pageUrl', op: 'contains', value: 'chuzhyj' }, [foreign], []],
        [{ field: 'registration.pageUrl', op: 'contains', value: 'svij' }, [own], [own]],
        [
          { field: 'registration.pageUrl', op: 'starts_with', value: 'https://example.com' },
          [own, foreign],
          [own],
        ],
        [{ field: 'registration.pageUrl', op: 'not_contains', value: 'svij' }, [foreign], []],
        [
          { field: 'registration.pageUrl', op: 'neq', value: 'https://example.com/' },
          [own, foreign],
          [own],
        ],
        [{ field: 'registration.pageUrl', op: 'not_empty' }, [own, foreign], [own]],
        // «Порожньо» не отличает чужую регистрацию с адресом от чужой без адреса: адрес скрыт,
        // как в /v1/registrations (там он null).
        [{ field: 'registration.pageUrl', op: 'empty' }, [without], [foreign, without]],
        // Остальные поля регистрации охвата не имеют: их /v1/registrations отдаёт всем, кто
        // видит сделку.
        [
          { field: 'registration.utmSource', op: 'eq', value: 'google' },
          [own, foreign],
          [own, foreign],
        ],
      ]
      for (const [condition, byAdmin, byScoped] of cases) {
        const filter = { and: [byPipeline, condition] }
        const label = JSON.stringify(condition)
        expect((await listed(admin, `filter=${q(filter)}`)).ids, label).toEqual(sorted(...byAdmin))
        expect((await listed(scoped, `filter=${q(filter)}`)).ids, label).toEqual(
          sorted(...byScoped),
        )
        const count = await json<{ count: number }>(
          await api(scoped)('GET', `/deals/count?status=any&filter=${q(filter)}`),
        )
        expect(count.count, label).toBe(byScoped.length)
      }
      // Без права смотреть контакты (или без прав в построителе) адрес не проверяется ни у одной
      // регистрации; UTM — как прежде.
      const noContacts: TaskScopeRole = {
        permissions: {
          ...fullPermissions(),
          actions: { ...fullPermissions().actions, contacts: [] },
        },
        viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
      }
      const pageUrl = { field: 'registration.pageUrl', op: 'not_empty' }
      expect(await matching(pipeline.id, pageUrl)).toEqual(sorted(own, foreign))
      expect(await matching(pipeline.id, pageUrl, projectA, noContacts)).toEqual([])
      expect(await matching(pipeline.id, pageUrl, projectA, null)).toEqual([])
    })

    it('без прав на контакты (или без прав в построителе) условие по контакту не находит ни одной сделки', async () => {
      const pipeline = await createPipeline()
      const [deal] = await seed(pipeline, [
        {
          contact: { language: 'uk', custom: { city: 'Київ' } },
          organization: { name: 'Альфа Груп' },
          registrations: [{ utmSource: 'google' }],
        },
      ])
      const noContacts: TaskScopeRole = {
        permissions: {
          ...fullPermissions(),
          actions: { ...fullPermissions().actions, contacts: [] },
        },
        viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
      }
      for (const condition of [
        { field: 'contact.language', op: 'eq', value: 'uk' },
        { field: 'contact.language', op: 'neq', value: 'ru' },
        { field: 'contact.custom.city', op: 'not_empty' },
        { field: 'contact.custom.met', op: 'empty' },
      ]) {
        const label = JSON.stringify(condition)
        expect(await matching(pipeline.id, condition), label).toEqual(sorted(deal))
        expect(await matching(pipeline.id, condition, projectA, noContacts), label).toEqual([])
        expect(await matching(pipeline.id, condition, projectA, null), label).toEqual([])
      }
      // Регистрации охвата и своего права не имеют: права роли на них не влияют.
      const registration = { field: 'registration.utmSource', op: 'eq', value: 'google' }
      expect(await matching(pipeline.id, registration, projectA, null)).toEqual(sorted(deal))
      expect(await matching(pipeline.id, registration, projectA, noContacts)).toEqual(sorted(deal))
    })

    it('без права смотреть организации (или без прав в построителе) условие по организации не находит ни одной сделки, и «порожньо» тоже', async () => {
      const pipeline = await createPipeline()
      const [beta, without] = await seed(pipeline, [
        {
          contact: {},
          organization: {
            name: 'Бета',
            address: 'Київ, вул. Вигадана 1',
            custom: { industry: 'IT' },
          },
        },
        { contact: {} },
      ])
      const noOrganizations: TaskScopeRole = {
        permissions: {
          ...fullPermissions(),
          actions: { ...fullPermissions().actions, organizations: [] },
        },
        viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
      }
      const cases: [object, (string | undefined)[]][] = [
        [{ field: 'organization.name', op: 'eq', value: 'Бета' }, [beta]],
        [{ field: 'organization.name', op: 'neq', value: 'Альфа' }, [beta]],
        [{ field: 'organization.address', op: 'not_empty' }, [beta]],
        [{ field: 'organization.address', op: 'empty' }, [without]],
        [{ field: 'organization.website', op: 'empty' }, [beta, without]],
        [{ field: 'organization.custom.industry', op: 'eq', value: 'IT' }, [beta]],
        [{ field: 'organization.custom.industry', op: 'empty' }, [without]],
      ]
      for (const [condition, expected] of cases) {
        const label = JSON.stringify(condition)
        expect(await matching(pipeline.id, condition), label).toEqual(sorted(...expected))
        expect(await matching(pipeline.id, condition, projectA, noOrganizations), label).toEqual([])
        expect(await matching(pipeline.id, condition, projectA, null), label).toEqual([])
      }
      // Контакт роли без организаций виден: права на организации его не закрывают.
      expect(
        await matching(
          pipeline.id,
          { field: 'contact.name', op: 'starts_with', value: 'Клієнт' },
          projectA,
          noOrganizations,
        ),
      ).toEqual(sorted(beta, without))
    })
  })

  describe('роль без права смотреть контакты или организации', () => {
    /** Участник проекта A с ролью: сделки — все, `resource` — без права смотреть. */
    async function memberWithout(resource: 'contacts' | 'organizations'): Promise<SignedInUser> {
      const actions: Record<string, string[]> = {
        deals: ['view'],
        contacts: ['view'],
        organizations: ['view'],
      }
      delete actions[resource]
      const role = await json<RoleSummary>(
        await admin.api('POST', '/roles', {
          project: projectA,
          body: {
            name: `Без ${resource} ${++counter}`,
            permissions: {
              actions,
              scopes: {
                deals: { read: 'all', write: 'all' },
                contacts: { read: 'all', write: 'all' },
              },
            },
          },
        }),
        201,
      )
      const user = await h.signIn()
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: user.id, role_id: role.id })
        .execute()
      return user
    }

    it('без организаций: системные поля организации не находят ни одной сделки (и в счётчике), пользовательские — 422 и unavailableConditions', async () => {
      const user = await memberWithout('organizations')
      const pipeline = await createPipeline()
      const [beta, without] = await seed(pipeline, [
        {
          contact: {},
          organization: {
            name: 'Бета',
            address: 'Київ, вул. Вигадана 1',
            custom: { industry: 'IT' },
          },
        },
        { contact: {} },
      ])
      const byPipeline = { field: 'pipeline', op: 'eq', value: pipeline.id }
      for (const [condition, expected] of [
        [{ field: 'organization.address', op: 'not_empty' }, [beta]],
        [{ field: 'organization.address', op: 'empty' }, [without]],
        [{ field: 'organization.createdBy', op: 'empty' }, [beta, without]],
        [{ field: 'organization.name', op: 'starts_with', value: 'Б' }, [beta]],
      ] as const) {
        const filter = { and: [byPipeline, condition] }
        const label = JSON.stringify(condition)
        expect((await listed(admin, `filter=${q(filter)}`)).ids, label).toEqual(sorted(...expected))
        expect((await listed(user, `filter=${q(filter)}`)).ids, label).toEqual([])
        const count = await json<{ count: number }>(
          await api(user)('GET', `/deals/count?status=any&filter=${q(filter)}`),
        )
        expect(count.count, label).toBe(0)
      }
      // Пользовательское поле организации для него — как неизвестное.
      const custom = {
        and: [byPipeline, { field: 'organization.custom.industry', op: 'eq', value: 'IT' }],
      }
      expect((await listed(admin, `filter=${q(custom)}`)).ids).toEqual(sorted(beta))
      expect(
        problemFields(await json(await api(user)('GET', `/deals?filter=${q(custom)}`), 422), 422),
      ).toMatchObject({ code: 'CUSTOM_FIELD_UNKNOWN' })
      const saved = await json<SavedFilterResponse>(
        await api(admin)('POST', '/filters', {
          type: 'deals',
          name: `Галузь IT ${++counter}`,
          visibility: 'project',
          conditions: custom,
        }),
        201,
      )
      const opened = await listed(user, `filter_id=${saved.id}`)
      expect(opened.page.unavailableConditions).toBe(1)
      expect(opened.ids).toEqual(sorted(beta, without))
      const response = await json<SavedFilterResponse>(
        await api(user)('GET', `/filters/${saved.id}`),
      )
      expect(response.unavailableConditions).toBe(1)
      expect(JSON.stringify(response)).not.toContain(industry.id)
    })

    it('без контактов: пользовательское поле контакта — 422 и unavailableConditions, системное не находит ни одной сделки', async () => {
      const user = await memberWithout('contacts')
      const pipeline = await createPipeline()
      const [kyiv, other] = await seed(pipeline, [
        { contact: { language: 'uk', custom: { city: 'Київ' } } },
        { contact: {} },
      ])
      const byPipeline = { field: 'pipeline', op: 'eq', value: pipeline.id }
      const custom = {
        and: [byPipeline, { field: 'contact.custom.city', op: 'eq', value: 'Київ' }],
      }
      expect((await listed(admin, `filter=${q(custom)}`)).ids).toEqual(sorted(kyiv))
      expect(
        problemFields(await json(await api(user)('GET', `/deals?filter=${q(custom)}`), 422), 422),
      ).toMatchObject({ code: 'CUSTOM_FIELD_UNKNOWN' })
      const saved = await json<SavedFilterResponse>(
        await api(admin)('POST', '/filters', {
          type: 'deals',
          name: `Київ ${++counter}`,
          visibility: 'project',
          conditions: custom,
        }),
        201,
      )
      const opened = await listed(user, `filter_id=${saved.id}`)
      expect(opened.page.unavailableConditions).toBe(1)
      expect(opened.ids).toEqual(sorted(kyiv, other))
      const system = { and: [byPipeline, { field: 'contact.language', op: 'empty' }] }
      expect((await listed(admin, `filter=${q(system)}`)).ids).toEqual(sorted(other))
      expect((await listed(user, `filter=${q(system)}`)).ids).toEqual([])
    })
  })

  describe('значение «я» у ключа API', () => {
    it('«я» в contact.createdBy, organization.createdBy и пользовательском поле контакта — 400 на /v1/deals и /v1/filters, а не 500', async () => {
      const pipeline = await createPipeline()
      await seed(pipeline, [{ contact: { custom: { curator: admin.id } } }])
      const conditions = [
        { field: 'contact.createdBy', op: 'eq', value: 'me' },
        { field: 'organization.createdBy', op: 'in', value: ['me'] },
        { field: 'contact.custom.curator', op: 'eq', value: 'me' },
        { field: `contact.custom.${curator.id}`, op: 'neq', value: 'me' },
      ]
      for (const condition of conditions) {
        const filter = { and: [{ field: 'pipeline', op: 'eq', value: pipeline.id }, condition] }
        const label = JSON.stringify(condition)
        // У пользователя «я» — он сам.
        expect(
          (await api(admin)('GET', `/deals?status=any&filter=${q(filter)}`)).status,
          label,
        ).toBe(200)
        expect((await key.api('GET', `/v1/deals?filter=${q(filter)}`)).status, label).toBe(400)
        const created = await key.api('POST', '/v1/filters', {
          body: { type: 'deals', name: 'Мої', visibility: 'personal', conditions: filter },
        })
        expect(created.status, label).toBe(400)
        // Общий фильтр пользователя с «я»: ключ получает 400 по filter_id, а не 500.
        const saved = await json<SavedFilterResponse>(
          await api(admin)('POST', '/filters', {
            type: 'deals',
            name: `З «я» ${++counter}`,
            visibility: 'project',
            conditions: filter,
          }),
          201,
        )
        expect((await key.api('GET', `/v1/deals?filter_id=${saved.id}`)).status, label).toBe(400)
        expect((await api(admin)('GET', `/deals?filter_id=${saved.id}`)).status, label).toBe(200)
      }
    })
  })

  describe('регистрации сделки', () => {
    it('«UTM Source = google» среди двух регистраций, «Форма — порожньо» без регистраций, «Дата реєстрації — цей тиждень» по поясу проекта', async () => {
      const pipeline = await createPipeline()
      const [both, facebook, without] = await seed(pipeline, [
        {
          contact: {},
          registrations: [
            { utmSource: 'facebook', form: 'Вебінар', registeredAt: MON_KYIV },
            { utmSource: 'google', utmMedium: 'cpc', pageUrl: 'https://example.com/webinar' },
          ],
        },
        {
          contact: {},
          registrations: [{ utmSource: 'facebook', utmCampaign: 'zima', registeredAt: SUN_KYIV }],
        },
        { contact: {} },
      ])
      const run = (condition: object) => matching(pipeline.id, condition)

      expect(await run({ field: 'registration.utmSource', op: 'eq', value: 'google' })).toEqual(
        sorted(both),
      )
      expect(await run({ field: 'registration.utmSource', op: 'eq', value: 'Facebook' })).toEqual(
        sorted(both, facebook),
      )
      // «Порожньо» — ни у одной регистрации нет значения (и сделка без регистраций).
      expect(await run({ field: 'registration.form', op: 'empty' })).toEqual(
        sorted(facebook, without),
      )
      expect(await run({ field: 'registration.form', op: 'not_empty' })).toEqual(sorted(both))
      expect(await run({ field: 'registration.utmMedium', op: 'eq', value: 'cpc' })).toEqual(
        sorted(both),
      )
      expect(
        await run({ field: 'registration.utmCampaign', op: 'contains', value: 'zim' }),
      ).toEqual(sorted(facebook))
      expect(
        await run({ field: 'registration.pageUrl', op: 'starts_with', value: 'https://example' }),
      ).toEqual(sorted(both))
      // Понедельник 00:30 по Киеву — эта неделя (по UTC ещё воскресенье); воскресенье 23:30 —
      // прошлая.
      expect(
        await run({
          field: 'registration.registeredAt',
          op: 'eq',
          value: { relative: 'this_week' },
        }),
      ).toEqual(sorted(both))
      expect(
        await run({
          field: 'registration.registeredAt',
          op: 'eq',
          value: { relative: 'last_week' },
        }),
      ).toEqual(sorted(facebook))
      expect(await run({ field: 'registration.registeredAt', op: 'empty' })).toEqual(
        sorted(without),
      )
    })

    it('условия по регистрациям одной сделки читают их по индексу registration_deal_idx', async () => {
      const custom = await fullCatalog()
      for (const condition of [
        { field: 'registration.utmSource', op: 'eq', value: 'google' },
        { field: 'registration.form', op: 'empty' },
        { field: 'registration.registeredAt', op: 'eq', value: { relative: 'this_week' } },
      ]) {
        const parsed = parseFilter('deals', { and: [condition] }, custom)
        expect(parsed.ok).toBe(true)
        if (!parsed.ok) continue
        const where = compileFilter('deals', parsed.filter, {
          actorId: admin.id,
          custom,
          zones: zonesOf(KYIV, null),
        })
        // Сделка одна: для многих база вправе собрать подходящие регистрации один раз (rowExists).
        // Регистраций — тысячи, до отката к точке: горстку строк дешевле прочесть целиком.
        const plan = await h.owner.transaction().execute(async (trx) => {
          await sql`set local session_replication_role = replica`.execute(trx)
          await sql`savepoint few_registrations`.execute(trx)
          await sql`
            insert into registration (project_id, intake_source_id, event_id, contact_id, deal_id)
            select gen_random_uuid(), gen_random_uuid(), n::text, gen_random_uuid(), gen_random_uuid()
            from generate_series(1, 5000) n`.execute(trx)
          const rows = await sql<{ 'QUERY PLAN': string }>`
            explain select deal.id from deal where deal.id = ${randomUUID()} and ${where}
          `.execute(trx)
          await sql`rollback to savepoint few_registrations`.execute(trx)
          return rows.rows.map((row) => row['QUERY PLAN']).join('\n')
        })
        expect(plan, JSON.stringify(condition)).toContain('registration_deal_idx')
      }
    })
  })

  describe('изоляция проектов', () => {
    it('условия по контакту, организации и регистрациям не видят строк другого проекта', async () => {
      const pipeline = await createPipeline()
      const [dealA] = await seed(pipeline, [
        {
          contact: { language: 'uk', custom: { city: 'Київ' } },
          organization: { name: 'Альфа Груп', custom: { industry: 'IT' } },
          registrations: [{ utmSource: 'google', form: 'Вебінар' }],
        },
      ])
      const custom = await fullCatalog()
      const conditions: object[] = [
        { field: 'contact.language', op: 'eq', value: 'uk' },
        { field: 'contact.custom.city', op: 'eq', value: 'Київ' },
        { field: 'organization.name', op: 'eq', value: 'Альфа Груп' },
        { field: 'organization.custom.industry', op: 'eq', value: 'IT' },
        { field: 'registration.utmSource', op: 'eq', value: 'google' },
        { field: 'registration.form', op: 'not_empty' },
      ]
      // Строка «сделки» с id, проектом, контактом и организацией сделки A, а запрос — в контексте
      // A или B: подзапросы видят строки только своего проекта.
      const row = await h.owner
        .selectFrom('deal')
        .select(['primary_contact_id', 'organization_id'])
        .where('id', '=', dealA ?? '')
        .executeTakeFirstOrThrow()
      async function asDealA(projectId: string, condition: object): Promise<string[]> {
        const parsed = parseFilter('deals', { and: [condition] }, custom)
        expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
        if (!parsed.ok) return []
        const where = compileFilter('deals', parsed.filter, {
          actorId: admin.id,
          custom,
          zones: zonesOf(KYIV, null),
          now: new Date(NOW),
          tasks: {
            permissions: fullPermissions(),
            viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
          },
        })
        const rows = await withProject(h.appDb, projectId, (trx) =>
          sql<{ id: string }>`
            select deal.id from (
              select cast(${dealA} as uuid) as id, cast(${projectA} as uuid) as project_id,
                cast(${row.primary_contact_id} as uuid) as primary_contact_id,
                cast(${row.organization_id} as uuid) as organization_id
            ) deal
            where ${where}
          `.execute(trx),
        )
        return rows.rows.map((r) => r.id)
      }
      for (const condition of conditions) {
        const label = JSON.stringify(condition)
        expect(await asDealA(projectA, condition), label).toEqual([dealA])
        expect(await asDealA(projectB, condition), label).toEqual([])
      }

      // Через API: в проекте B те же условия находят только сделку B.
      const pipelineB = await createPipeline(projectB)
      const contactsB = await group('contact', 'Контакти Б', projectB)
      await createField(contactsB.id, 'city', 'text', projectB)
      const [dealB] = await seed(
        pipelineB,
        [
          {
            contact: { language: 'uk', custom: { city: 'Київ' } },
            registrations: [{ utmSource: 'google' }],
          },
        ],
        projectB,
      )
      for (const condition of [
        { field: 'contact.custom.city', op: 'eq', value: 'Київ' },
        { field: 'registration.utmSource', op: 'eq', value: 'google' },
      ]) {
        const filter = { and: [condition] }
        const inB = (await listed(admin, `filter=${q(filter)}`, projectB)).ids
        expect(inB).toEqual([dealB])
        const inA = (await listed(admin, `filter=${q(filter)}`)).ids
        expect(inA).toContain(dealA)
        expect(inA).not.toContain(dealB)
      }
    })
  })
})
