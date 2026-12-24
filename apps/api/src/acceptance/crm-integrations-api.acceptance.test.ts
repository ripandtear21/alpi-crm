import { randomUUID } from 'node:crypto'
import {
  type DealLabelSummary,
  type FieldDefinitionSummary,
  type FieldEntity,
  type FieldGroupSummary,
  type FilterGroup,
  fullPermissions,
  type IntakeSourceWithKey,
  type ListCount,
  type ProductSummary,
  type RegistrationAccepted,
  type RolePermissions,
  type SavedFilterResponse,
  type WebinarViewAccepted,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BoardDeal } from '../deals/board.ts'
import type { DealView } from '../deals/store.ts'
import type { NoteView } from '../notes/notes.ts'
import type { RegistrationView } from '../registrations/registrations.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient, keyRequest } from '../testing/api-key.ts'
import { problemFields, problemOf } from '../testing/problem.ts'

// Приёмка эпика crm-integrations-api (тикет crm-integrations-api/14;
// .scratch/crm-integrations-api/spec.md, «Приёмка владельцем», пункты 1–10): сквозной сценарий
// ключом API с ролью «все» на настоящем PostgreSQL, API ходит ролью приложения.
//
// Данных `pnpm seed` здесь нет: они считаются от текущего времени, а сценарий от него не зависит.
// Два проекта — «ALPI» и «Франч» — заводит этот тест теми же маршрутами, что администратор, с
// одинаковыми названиями, телефоном человека, event_id и id фильтра Pipedrive: смешение проектов
// видно сразу. Регистрации присылает источник настоящим приёмом; служебным подключением тест
// ставит только то, чего API не принимает, — время прихода регистрации и id фильтра в Pipedrive.
//
// Шаги идут по порядку на одних данных: каждый следующий опирается на записи предыдущего.
// Имена, телефоны (+380 70 — код абонентам не выдан) и адреса — выдуманные.

const SLOW = 180_000
const ENTITIES = ['deal', 'contact', 'organization'] as const
/** Время ответа API: ISO 8601 в UTC. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
/** Сутки пункта 3: `from` входит, `to` — нет. */
const DAY = { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }
const PERIOD = `/v1/registrations?from=${DAY.from}&to=${DAY.to}`
const PIPEDRIVE_FILTER = 735
const WEBINAR = 'Вебінар «Старт»'

interface Person {
  name: string
  phone: string
  email: string
}
const OLENA: Person = {
  name: 'Олена Приймальна',
  phone: '+380709000001',
  email: 'olena@example.com',
}
const PETRO: Person = { name: 'Петро Другий', phone: '+380709000002', email: 'petro@example.com' }
const MARIA: Person = { name: 'Марія Третя', phone: '+380709000003', email: 'maria@example.com' }
const IVAN: Person = { name: 'Іван Наступний', phone: '+380709000004', email: 'ivan@example.com' }

/** Регистрация, принятая источником: её id, контакт и сделка. */
interface Registered {
  id: string
  contact: string
  deal: string
}

/** Проект сценария со справочниками, источником регистраций и ключом. */
interface World {
  project: string
  pipeline: string
  /** «Бронь» и товар пакета. */
  booking: ProductSummary
  pack: ProductSummary
  groups: Record<FieldEntity, FieldGroupSummary>
  hiddenGroups: Record<FieldEntity, FieldGroupSummary>
  fields: Record<FieldEntity, FieldDefinitionSummary>
  hiddenFields: Record<FieldEntity, FieldDefinitionSummary>
  /** Ключ источника регистраций. */
  sourceKey: string
  /** Ключ API: охват сделок и контактов «все»; группы `hiddenGroups` от роли скрыты. */
  key: KeyClient
}

const permissions = (change: (p: RolePermissions) => void): RolePermissions => {
  const p = fullPermissions()
  change(p)
  return p
}

const byEntity = async <T>(make: (entity: FieldEntity) => Promise<T>) => ({
  deal: await make('deal'),
  contact: await make('contact'),
  organization: await make('organization'),
})

async function json<T>(res: Response, status = 200): Promise<T> {
  const text = await res.text()
  expect(res.status, text).toBe(status)
  return JSON.parse(text) as T
}

/** Отказ целиком: статус и тело без общей части. */
const refusal = async (res: Response) => ({ status: res.status, body: await problemOf(res) })
const refused = (status: number, code: string) => ({ status, body: { code } })

const filterQuery = (filter: FilterGroup) => encodeURIComponent(JSON.stringify(filter))
const labelled = (labelId: string) =>
  `/v1/deals?filter=${filterQuery({ and: [{ field: 'labels', op: 'in', value: [labelId] }] })}`

const ids = (rows: { id: string }[]) => rows.map((row) => row.id)

/** Регистрация контакта из корзины: девять полей с персональными данными пусты (тикет 16). */
const closed = (open: RegistrationView): RegistrationView => ({
  ...open,
  name: null,
  phone: null,
  phoneRaw: null,
  dialCode: null,
  email: null,
  pageUrl: null,
  referrer: null,
  extra: {},
  view: open.view && { ...open.view, extra: null },
})

describe('приёмка crm-integrations-api: сервис работает с CRM ключом API', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let alpi: World
  let franch: World
  /** Ключ ALPI с ролью, которой не видны контакты (пункт 4). */
  let noContacts: KeyClient

  /** Регистрации ALPI; у `olena` сделка менеджера. `ivan` пришёл ровно в `to`. */
  let olena: Registered
  let petro: Registered
  let maria: Registered
  let ivan: Registered
  let olenaFranch: Registered

  /** Записи ALPI из пунктов 2 и 6–8: на них пункт 9 проверяет ключ «Франча». */
  let bookingRequest: { body: unknown; headers: Record<string, string> }
  let bookingLine: string
  let meeting: DealLabelSummary
  let vip: DealLabelSummary
  let keyNote: string
  let managerNote: string
  let filter: string

  const session = (world: World, user = admin) => ({
    api: (method: Method, path: string, body?: unknown) =>
      user.api(method, path, {
        project: world.project,
        ...(body === undefined ? {} : { body }),
      }),
  })

  async function createWorld(name: string): Promise<World> {
    const project = (await h.createProject(admin, name)).id
    const post = async <T>(path: string, body: unknown) =>
      json<T>(await admin.api('POST', `/v1${path}`, { project, body }), 201)

    const pipeline = await post<{ id: string }>('/pipelines', { name: 'Продажі', code: 'sales' })
    await post(`/pipelines/${pipeline.id}/stages`, { name: 'Новий лід' })
    const booking = await post<ProductSummary>('/products', { name: 'Бронь', prices: { EUR: 50 } })
    const pack = await post<ProductSummary>('/products', {
      name: 'Пакет «Старт»',
      prices: { EUR: 790 },
    })
    const group = (nameUk: string) => (entity: FieldEntity) =>
      post<FieldGroupSummary>('/field-groups', { entity, nameUk })
    const groups = await byEntity(group('Анкета'))
    const hiddenGroups = await byEntity(group('Внутрішня'))
    const fields = await byEntity((entity) =>
      post<FieldDefinitionSummary>('/fields', {
        groupId: groups[entity].id,
        nameUk: 'Формат',
        code: `${entity}_format`,
        type: 'single_option',
        options: [{ nameUk: 'Групові' }, { nameUk: 'Індивідуальні' }],
      }),
    )
    const hiddenFields = await byEntity((entity) =>
      post<FieldDefinitionSummary>('/fields', {
        groupId: hiddenGroups[entity].id,
        nameUk: 'Маржа',
        code: `${entity}_margin`,
        type: 'text',
      }),
    )
    const source = await post<IntakeSourceWithKey>('/intake-sources', {
      name: 'Лендінг',
      pipelineId: pipeline.id,
    })
    const role = await createRole(
      h,
      project,
      permissions((p) => {
        p.fieldGroups = Object.fromEntries(ENTITIES.map((e) => [hiddenGroups[e].id, 'hidden']))
      }),
    )
    return {
      project,
      pipeline: pipeline.id,
      booking,
      pack,
      groups,
      hiddenGroups,
      fields,
      hiddenFields,
      sourceKey: source.key,
      key: await createApiKey(h, admin, project, role, 'Сервіс (тест)'),
    }
  }

  /** Человек оставил заявку на лендинге; `at` — когда регистрация пришла в CRM. */
  async function register(
    world: World,
    person: Person,
    at: string,
    body: Record<string, unknown> = {},
  ): Promise<Registered> {
    const accepted = await json<RegistrationAccepted>(
      await keyRequest(h.app, world.sourceKey, 'POST', '/intake/registrations', {
        body: {
          event_id: `evt-${person.phone.slice(-4)}`,
          name: person.name,
          phone: person.phone,
          dial_code: '+380',
          email: person.email,
          form: 'Заявка',
          webinar: WEBINAR,
          page_url: `https://example.com/start?email=${person.email}`,
          referrer: `https://example.com/form?email=${person.email}`,
          utm_source: 'facebook',
          utm_medium: 'cpc',
          utm_campaign: 'start',
          registered_at: at,
          telegram: `@${person.email}`,
          ...body,
        },
      }),
      201,
    )
    const { registration_id: id, contact_id: contact, deal_id: deal } = accepted
    if (id === null || contact === null || deal === null) throw new Error('регистрация не принята')
    // Время прихода — начало транзакции приёма, снаружи его не задать.
    await sql`update registration set created_at = ${at} where id = ${id}`.execute(h.owner)
    return { id, contact, deal }
  }

  /** Фильтр сделок «для проекта», помеченный перенесённым из Pipedrive. */
  async function importedFilter(world: World, name: string): Promise<string> {
    const { id } = await json<SavedFilterResponse>(
      await session(world).api('POST', '/v1/filters', {
        type: 'deals',
        name,
        visibility: 'project',
        conditions: { and: [{ field: 'amount', op: 'gte', value: 1000 }] },
      }),
      201,
    )
    await h.owner
      .updateTable('saved_filter')
      .set({ source_pipedrive_id: PIPEDRIVE_FILTER })
      .where('id', '=', id)
      .execute()
    return id
  }

  const createLabel = async (world: World, name: string) =>
    json<DealLabelSummary>(
      await session(world).api('POST', '/v1/deal-labels', { name, color: 'blue' }),
      201,
    )

  const deal = async (key: KeyClient, id: string) =>
    json<DealView>(await key.api('GET', `/v1/deals/${id}`))

  const page = async <T>(key: KeyClient, path: string) =>
    json<{ data: T[]; next_cursor: string | null }>(await key.api('GET', path))

  /** Все строки проекта во всех таблицах, где есть `project_id`, кроме таблиц `skip`. */
  async function snapshot(project: string, skip: string[] = []) {
    const { rows: tables } = await sql<{ name: string }>`
      select c.table_name as name
      from information_schema.columns c
      join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'public' and c.column_name = 'project_id'
        and t.table_type = 'BASE TABLE'
      order by 1`.execute(h.owner)
    const state: Record<string, string[]> = {}
    for (const { name } of tables) {
      if (skip.includes(name)) continue
      const { rows } = await sql<{ row: string }>`
        select to_jsonb(t)::text as row from ${sql.table(name)} t
        where t.project_id = ${project} order by 1`.execute(h.owner)
      state[name] = rows.map((r) => r.row)
    }
    return state
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_crm_integrations_api_acceptance')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    alpi = await createWorld('ALPI')
    franch = await createWorld('Франч')
    await h.addMember(alpi.project, manager.id)
    noContacts = await createApiKey(
      h,
      admin,
      alpi.project,
      await createRole(
        h,
        alpi.project,
        permissions((p) => {
          p.actions.contacts = []
        }),
      ),
    )
    olena = await register(alpi, OLENA, '2026-12-01T00:00:00.000Z', { owner_email: manager.email })
    petro = await register(alpi, PETRO, '2026-12-01T10:00:00.000Z')
    maria = await register(alpi, MARIA, '2026-12-01T23:59:59.999Z')
    ivan = await register(alpi, IVAN, '2026-12-02T00:00:00.000Z')
    olenaFranch = await register(franch, OLENA, '2026-12-01T00:00:00.000Z')
  }, SLOW)

  afterAll(async () => {
    await h?.stop()
  })

  it('1. поля сделок, контактов и организаций — с кодами, типами и вариантами; скрытой от роли группы нет', async () => {
    for (const entity of ENTITIES) {
      const res = await alpi.key.api('GET', `/v1/fields?entity=${entity}`)
      const list = await json<FieldDefinitionSummary[]>(res)
      expect(list).toEqual([alpi.fields[entity]])
      expect(list[0]).toMatchObject({
        code: `${entity}_format`,
        type: 'single_option',
        groupId: alpi.groups[entity].id,
        options: [
          { id: expect.any(String), nameUk: 'Групові' },
          { id: expect.any(String), nameUk: 'Індивідуальні' },
        ],
      })
      expect(await json(await alpi.key.api('GET', `/v1/fields/${alpi.fields[entity].id}`))).toEqual(
        alpi.fields[entity],
      )
      expect(await json(await alpi.key.api('GET', `/v1/field-groups?entity=${entity}`))).toEqual([
        alpi.groups[entity],
      ])
      // Скрытое поле — как несуществующее; администратору оно видно.
      const hidden = `/v1/fields/${alpi.hiddenFields[entity].id}`
      expect(await refusal(await alpi.key.api('GET', hidden))).toEqual(refused(404, 'NOT_FOUND'))
      expect(await json(await session(alpi).api('GET', hidden))).toEqual(alpi.hiddenFields[entity])
    }
  })

  it('2. бронь и пакет — строки товаров с createdAt; повтор с Idempotency-Key не добавляет вторую; сумма и поля сделки прежние', async () => {
    const { key, booking, pack } = alpi
    const catalog = await json<ProductSummary[]>(await key.api('GET', '/v1/products'))
    expect(ids(catalog).sort()).toEqual([booking.id, pack.id].sort())
    expect(catalog).toEqual(expect.arrayContaining([booking, pack]))
    expect(await json(await key.api('GET', `/v1/products/${pack.id}`))).toEqual(pack)

    // Сумму ставит сам сервис: строки товаров её не меняют (ADR 0003).
    const path = `/v1/deals/${olena.deal}`
    const option = alpi.fields.deal.options[0]?.id
    await json(
      await key.api('PATCH', path, { body: { amount: 4200, custom: { deal_format: option } } }),
    )
    const before = await deal(key, olena.deal)
    expect(before).toMatchObject({ amount: 4200, currency: 'EUR', products: [] })
    expect(before.custom).toEqual({ deal_format: option })

    bookingRequest = {
      body: { productId: booking.id, quantity: 1 },
      headers: { 'Idempotency-Key': randomUUID() },
    }
    const first = await key.api('POST', `${path}/products`, bookingRequest)
    expect(first.headers.get('Idempotent-Replayed')).toBeNull()
    const booked = await json<DealView>(first, 201)
    expect(booked.products).toEqual([
      {
        id: expect.any(String),
        productId: booking.id,
        name: 'Бронь',
        quantity: 1,
        unitPrice: 50,
        discount: 0,
        discountType: 'percentage',
        tax: 0,
        taxMethod: 'none',
        comment: null,
        total: 50,
        createdAt: expect.stringMatching(ISO),
      },
    ])
    const replay = await key.api('POST', `${path}/products`, bookingRequest)
    expect(replay.headers.get('Idempotent-Replayed')).toBe('true')
    expect(await json(replay, 201)).toEqual(booked)
    expect((await deal(key, olena.deal)).products).toEqual(booked.products)

    const paid = await json<DealView>(
      await key.api('POST', `${path}/products`, {
        body: { productId: pack.id, quantity: 1 },
        headers: { 'Idempotency-Key': randomUUID() },
      }),
      201,
    )
    const [bookedLine, packLine] = paid.products
    expect(paid.products).toEqual([
      ...booked.products,
      expect.objectContaining({
        productId: pack.id,
        name: 'Пакет «Старт»',
        createdAt: expect.stringMatching(ISO),
      }),
    ])
    // Кроме строк, их итога и «Часу оновлення», в сделке ничего не изменилось.
    const rest = ({ products: _p, productsTotal: _t, updatedAt: _u, ...other }: DealView) => other
    expect(paid.productsTotal).toBe(840)
    expect(rest(paid)).toEqual(rest(before))

    const line = `${path}/products/${packLine?.id}`
    const changed = await json<DealView>(await key.api('PUT', line, { body: { quantity: 2 } }))
    expect(changed.products).toEqual([bookedLine, { ...packLine, quantity: 2, total: 1580 }])
    const removed = await key.api('DELETE', line)
    expect([removed.status, await removed.text()]).toEqual([204, ''])
    const after = await deal(key, olena.deal)
    expect(after.products).toEqual(booked.products)
    expect(rest(after)).toEqual(rest(before))
    bookingLine = bookedLine?.id ?? ''
  })

  it('3. регистрации за сутки — с UTM и dealId, вторая страница по next_cursor; контакт в корзине — без персональных данных', async () => {
    const { key } = alpi
    const all = await page<RegistrationView>(key, `${PERIOD}&limit=50`)
    expect(all.next_cursor).toBeNull()
    const row = (r: Registered, at: string) =>
      expect.objectContaining({
        id: r.id,
        contactId: r.contact,
        dealId: r.deal,
        createdAt: at,
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'start',
      })
    expect(all.data).toEqual([
      row(olena, '2026-12-01T00:00:00.000Z'),
      row(petro, '2026-12-01T10:00:00.000Z'),
      row(maria, '2026-12-01T23:59:59.999Z'),
    ])
    const start = await page<RegistrationView>(key, `${PERIOD}&limit=2`)
    expect(start.data).toEqual(all.data.slice(0, 2))
    const next = await page<RegistrationView>(
      key,
      `${PERIOD}&limit=2&cursor=${encodeURIComponent(start.next_cursor ?? '')}`,
    )
    expect(next).toEqual({ data: all.data.slice(2), next_cursor: null })
    // Регистрация, пришедшая ровно в `to`, — уже в следующих сутках.
    const tomorrow = await page<RegistrationView>(key, `/v1/registrations?from=${DAY.to}`)
    expect(ids(tomorrow.data)).toEqual([ivan.id])

    // Мария посмотрела вебинар; её сделку передали другому контакту, а её — удалили в корзину.
    // Сделка осталась живой, поэтому регистрация остаётся в выдаче.
    expect(
      await json<WebinarViewAccepted>(
        await keyRequest(h.app, alpi.sourceKey, 'POST', '/intake/webinar-views', {
          body: { event_id: 'view-1', email: MARIA.email, webinar: WEBINAR, chat: MARIA.phone },
        }),
      ),
    ).toMatchObject({ matched: true })
    const byId = `/v1/registrations/${maria.id}`
    const open = await json<RegistrationView>(await key.api('GET', byId))
    expect(open).toMatchObject({
      name: MARIA.name,
      phone: MARIA.phone,
      phoneRaw: MARIA.phone,
      dialCode: '+380',
      email: MARIA.email,
      pageUrl: expect.stringContaining(MARIA.email),
      referrer: expect.stringContaining(MARIA.email),
      extra: { telegram: `@${MARIA.email}` },
      view: { extra: { chat: MARIA.phone } },
    })
    const heir = await json<{ id: string }>(
      await key.api('POST', '/v1/contacts', { body: { firstName: 'Платник' } }),
      201,
    )
    await json(
      await session(alpi).api('PUT', `/v1/deals/${maria.deal}`, { primaryContactId: heir.id }),
    )
    const trashed = await session(alpi).api('DELETE', `/v1/contacts/${maria.contact}`)
    expect(trashed.status, await trashed.text()).toBe(204)

    const res = await key.api('GET', `${PERIOD}&limit=50`)
    const text = await res.text()
    expect(res.status, text).toBe(200)
    expect(JSON.parse(text)).toEqual({
      data: [...all.data.slice(0, 2), closed(open)],
      next_cursor: null,
    })
    for (const secret of [MARIA.phone, MARIA.email]) expect(text).not.toContain(secret)
    expect(await json(await key.api('GET', byId))).toEqual(closed(open))
  })

  it('4. список сделок с include=contact — телефоны основного контакта; роли без контактов — contact: null', async () => {
    const path = '/v1/deals?include=contact&limit=20'
    const list = await page<BoardDeal>(alpi.key, path)
    expect(ids(list.data).sort()).toEqual([olena, petro, maria, ivan].map((r) => r.deal).sort())
    expect(list.data.find((row) => row.id === olena.deal)?.contact).toEqual({
      id: olena.contact,
      name: OLENA.name,
      phones: [{ phone: OLENA.phone, isPrimary: true }],
      emails: [{ email: OLENA.email, isPrimary: true }],
    })
    expect(list.data.find((row) => row.id === petro.deal)?.contact?.phones).toEqual([
      { phone: PETRO.phone, isPrimary: true },
    ])

    const res = await noContacts.api('GET', path)
    const text = await res.text()
    expect(res.status, text).toBe(200)
    const blind = (JSON.parse(text) as { data: BoardDeal[] }).data
    expect(ids(blind)).toEqual(ids(list.data))
    expect(blind.map((row) => row.contact)).toEqual(blind.map(() => null))
    for (const person of [OLENA, PETRO, IVAN]) {
      expect(text).not.toContain(person.phone)
      expect(text).not.toContain(person.email)
    }
  })

  it('5. телефон → контакт → его открытые сделки в воронке, последняя изменённая первой; вторая открытая создаётся (тикет crm-deals/17)', async () => {
    const { key, pipeline } = alpi
    // «+» в адресе без кодирования сервер получает пробелом — как в curl из сценария.
    for (const phone of [OLENA.phone, encodeURIComponent(OLENA.phone)]) {
      const found = await page<{ id: string }>(key, `/v1/contacts?phone=${phone}`)
      expect([phone, ids(found.data)]).toEqual([phone, [olena.contact]])
    }
    const recipe = `/v1/deals?primary_contact=${olena.contact}&pipeline=${pipeline}&status=open&sort=updatedAt:desc`
    expect(ids((await page<BoardDeal>(key, recipe)).data)).toEqual([olena.deal])

    const create = {
      body: { title: 'Повторна заявка', pipelineId: pipeline, contactId: olena.contact },
      headers: { 'Idempotency-Key': randomUUID() },
    }
    const second = await json<{ id: string }>(await key.api('POST', '/v1/deals', create), 201)
    // Повтор с тем же ключом третьей сделки не создаёт.
    expect(await json(await key.api('POST', '/v1/deals', create), 201)).toEqual(second)
    expect(ids((await page<BoardDeal>(key, recipe)).data)).toEqual([second.id, olena.deal])
    // Дальше в сценарии у контакта снова одна сделка.
    expect((await session(alpi, admin).api('DELETE', `/v1/deals/${second.id}`)).status).toBe(204)
    const all = await page<BoardDeal>(key, `/v1/deals?primary_contact=${olena.contact}`)
    expect(ids(all.data)).toEqual([olena.deal])
  })

  it('6. метку заводит администратор, ставит и снимает ключ; метка менеджера на месте; фильтр «Мітки» находит сделку', async () => {
    const { key } = alpi
    meeting = await createLabel(alpi, 'Призначена зустріч')
    vip = await createLabel(alpi, 'VIP')
    expect(await json(await key.api('GET', '/v1/deal-labels'))).toEqual([meeting, vip])
    // Метку заводит и ключ, но удалить её не может: удаление сняло бы её со всех сделок (тикет 31).
    const byKey = await json<DealLabelSummary>(
      await key.api('POST', '/v1/deal-labels', { body: { name: 'Від ключа', color: 'red' } }),
      201,
    )
    expect(await json(await key.api('GET', '/v1/deal-labels'))).toEqual([meeting, vip, byKey])
    const ownLabel = `/v1/deal-labels/${byKey.id}`
    expect(await refusal(await key.api('DELETE', ownLabel))).toEqual(
      refused(403, 'API_KEY_NOT_ALLOWED'),
    )
    await json(await session(alpi, admin).api('DELETE', ownLabel))

    const labels = `/v1/deals/${olena.deal}/labels`
    await json(await session(alpi, manager).api('PUT', `${labels}/${vip.id}`))
    // Вторая установка той же метки ничего не меняет.
    for (const _ of [1, 2]) {
      const put = await json<DealView>(await key.api('PUT', `${labels}/${meeting.id}`))
      expect(put.labelIds).toEqual([meeting.id, vip.id])
    }
    expect(ids((await page<BoardDeal>(key, labelled(meeting.id))).data)).toEqual([olena.deal])

    const removed = await json<DealView>(await key.api('DELETE', `${labels}/${meeting.id}`))
    expect(removed.labelIds).toEqual([vip.id])
    expect((await deal(key, olena.deal)).labelIds).toEqual([vip.id])
    expect((await page<BoardDeal>(key, labelled(meeting.id))).data).toEqual([])
    expect(ids((await page<BoardDeal>(key, labelled(vip.id))).data)).toEqual([olena.deal])
  })

  it('7. заметка ключа с HTML: форматирование сохранено, <script> убран, закреплена; менеджер открепляет её, ключ закрепляет заметку менеджера', async () => {
    const { key } = alpi
    const notes = `/v1/deals/${olena.deal}/notes`
    const byManager = session(alpi, manager)
    const pinned = async () => ids((await page<NoteView>(key, `${notes}?pinned=true`)).data)

    const note = await json<NoteView>(
      await key.api('POST', notes, {
        body: {
          text: '<p><b>Зустріч</b> 5 грудня о 15:00</p><script>alert(1)</script>',
          pinned: true,
        },
      }),
      201,
    )
    expect(note).toMatchObject({
      text: '<p><b>Зустріч</b> 5 грудня о 15:00</p>',
      pinnedAt: expect.stringMatching(ISO),
      authorApiKeyId: key.id,
    })
    expect((await page<NoteView>(key, `${notes}?pinned=true`)).data).toEqual([note])

    const unpinned = await json<NoteView>(await byManager.api('DELETE', `${notes}/${note.id}/pin`))
    expect(unpinned).toEqual({ ...note, pinnedAt: null })
    expect(await pinned()).toEqual([])

    const theirs = await json<NoteView>(
      await byManager.api('POST', notes, { text: 'Клієнт просив передзвонити' }),
      201,
    )
    expect(theirs).toMatchObject({ authorId: manager.id, pinnedAt: null })
    const pin = await json<NoteView>(await key.api('PUT', `${notes}/${theirs.id}/pin`))
    expect(pin).toEqual({ ...theirs, pinnedAt: expect.stringMatching(ISO) })
    expect(await pinned()).toEqual([theirs.id])
    keyNote = note.id
    managerNote = theirs.id
  })

  it('8. перенесённый фильтр находится по id Pipedrive, его сделки — по filter_id', async () => {
    const { key } = alpi
    filter = await importedFilter(alpi, 'Дорогі угоди')
    const found = await json<SavedFilterResponse[]>(
      await key.api('GET', `/v1/filters?type=deals&pipedrive_id=${PIPEDRIVE_FILTER}`),
    )
    expect(found).toEqual([
      expect.objectContaining({
        id: filter,
        name: 'Дорогі угоди',
        sourcePipedriveId: PIPEDRIVE_FILTER,
      }),
    ])
    // Сумма от 1000 — только у сделки Олены: 4200 из пункта 2.
    const deals = await page<BoardDeal>(key, `/v1/deals?filter_id=${filter}`)
    expect(ids(deals.data)).toEqual([olena.deal])
  })

  it(
    '9. ключ «Франча» на тех же запросах не видит и не меняет записей ALPI: в списках только свои, по id — 404',
    async () => {
      const { key } = franch
      const own = olenaFranch
      const before = await snapshot(alpi.project)
      // Снимок не пустой там, где ключ «Франча» дальше пробует писать.
      for (const table of ['deal_product', 'deal_label_link', 'note', 'registration', 'deal']) {
        expect(before[table]?.length, table).toBeGreaterThan(0)
      }

      // Бронь ALPI слово в слово, с её же Idempotency-Key: сохранённый ответ ALPI не отдаётся.
      expect(
        await refusal(await key.api('POST', `/v1/deals/${olena.deal}/products`, bookingRequest)),
      ).toEqual(refused(404, 'DEAL_NOT_FOUND'))

      // Свои записи «Франча», пишет ключ: ключ рабочий, отказы ниже — из-за чужого проекта.
      const ownLabel = await createLabel(franch, 'Призначена зустріч')
      const ownFilter = await importedFilter(franch, 'Дорогі угоди')
      const ownLine = await json<DealView>(
        await key.api('POST', `/v1/deals/${own.deal}/products`, {
          body: { productId: franch.booking.id, quantity: 1 },
        }),
        201,
      )
      expect(ownLine).toMatchObject({ id: own.deal, products: [{ productId: franch.booking.id }] })
      await json(await key.api('PUT', `/v1/deals/${own.deal}/labels/${ownLabel.id}`))
      const ownNote = await json<NoteView>(
        await key.api('POST', `/v1/deals/${own.deal}/notes`, { body: { text: 'Своя' } }),
        201,
      )
      // Время последнего запроса ключа и память Idempotency-Key — не данные проекта.
      const ownState = () => snapshot(franch.project, ['api_key', 'idempotency_record'])
      const ownBefore = await ownState()

      const foreign = [
        alpi.project,
        alpi.pipeline,
        alpi.booking.id,
        alpi.pack.id,
        ...ENTITIES.flatMap((e) =>
          ids([alpi.groups[e], alpi.hiddenGroups[e], alpi.fields[e], alpi.hiddenFields[e]]),
        ),
        ...[olena, petro, maria, ivan].flatMap((r) => [r.id, r.contact, r.deal]),
        bookingLine,
        meeting.id,
        vip.id,
        keyNote,
        managerNote,
        filter,
      ]
      /** Ответ ключу «Франча»: ни одного id проекта ALPI ни в каком поле. */
      async function ask(method: Method, path: string, options?: Parameters<KeyClient['api']>[2]) {
        const res = await key.api(method, path, options)
        const text = await res.text()
        for (const id of foreign) expect(text, `${method} ${path}`).not.toContain(id)
        return { status: res.status, body: JSON.parse(text) as unknown }
      }

      // Списки: только свои записи, хотя названия, телефон, event_id и id фильтра те же.
      const lists: [path: string, expected: string[]][] = [
        ...ENTITIES.flatMap((e): [string, string[]][] => [
          [`/v1/fields?entity=${e}&includeArchived=true`, [franch.fields[e].id]],
          [`/v1/field-groups?entity=${e}`, [franch.groups[e].id]],
        ]),
        ['/v1/products?includeArchived=true', [franch.booking.id, franch.pack.id]],
        [`${PERIOD}&limit=50`, [own.id]],
        ['/v1/registrations', [own.id]],
        ['/v1/deals?include=contact&limit=20', [own.deal]],
        [`/v1/contacts?phone=${encodeURIComponent(OLENA.phone)}`, [own.contact]],
        [`/v1/contacts?phone=${encodeURIComponent(PETRO.phone)}`, []],
        [`/v1/deals?primary_contact=${own.contact}&status=open`, [own.deal]],
        [`/v1/deals?primary_contact=${olena.contact}&include=contact`, []],
        [`/v1/deals?pipeline=${alpi.pipeline}&include=contact`, []],
        ['/v1/deal-labels', [ownLabel.id]],
        [labelled(ownLabel.id), [own.deal]],
        [labelled(vip.id), []],
        [`/v1/filters?type=deals&pipedrive_id=${PIPEDRIVE_FILTER}`, [ownFilter]],
        [`/v1/deals/${own.deal}/notes`, [ownNote.id]],
      ]
      for (const [path, expected] of lists) {
        const { status, body } = await ask('GET', path)
        const rows = Array.isArray(body) ? body : (body as { data: { id: string }[] }).data
        expect({ path, status, ids: ids(rows).sort() }).toEqual({
          path,
          status: 200,
          ids: [...expected].sort(),
        })
        // «Чужой клиент» — подсказка о контакте своего проекта, а не соседнего.
        if (path.startsWith('/v1/contacts')) expect(body).toMatchObject({ outOfScope: null })
      }
      // Общий поиск по телефону, который есть в обоих проектах, и по человеку, который есть у ALPI.
      for (const [person, contacts, deals] of [
        [OLENA, [own.contact], [own.deal]],
        [PETRO, [], []],
      ] as const) {
        const q = encodeURIComponent(person.phone)
        type Found = Record<'contacts' | 'deals', { items: { id: string }[] }>
        const plain = (await ask('GET', `/v1/search?q=${q}`)).body as Found
        const linked = (await ask('GET', `/v1/search?q=${q}&deals_by_contact=true`)).body as Found
        expect(ids(plain.contacts.items)).toEqual(contacts)
        expect(ids(linked.deals.items)).toEqual(deals)
      }
      const count = await ask('GET', `/v1/deals/count?primary_contact=${olena.contact}`)
      expect((count.body as ListCount).count).toBe(0)

      // Записи ALPI по id и изменения: каждый отказ — как о несуществующей записи.
      const dealA = `/v1/deals/${olena.deal}`
      const dealB = `/v1/deals/${own.deal}`
      const line = { productId: franch.booking.id, quantity: 1 }
      const refusals: [method: Method, path: string, code: string, body?: unknown][] = [
        ...ENTITIES.map((e): [Method, string, string] => [
          'GET',
          `/v1/fields/${alpi.fields[e].id}`,
          'NOT_FOUND',
        ]),
        ['GET', `/v1/products/${alpi.booking.id}`, 'PRODUCT_NOT_FOUND'],
        // Справочники: чужие товар, варианты поля и метка.
        ['PUT', `/v1/products/${alpi.booking.id}`, 'PRODUCT_NOT_FOUND', { name: 'Чужий' }],
        ...ENTITIES.flatMap((e): [Method, string, string, unknown][] => {
          const options = `/v1/fields/${alpi.fields[e].id}/options`
          return [
            ['POST', options, 'NOT_FOUND', { nameUk: 'Чужий' }],
            [
              'PUT',
              `${options}/${alpi.fields[e].options[0]?.id}`,
              'NOT_FOUND',
              { nameUk: 'Чужий' },
            ],
          ]
        }),
        ['PATCH', `/v1/deal-labels/${vip.id}`, 'LABEL_NOT_FOUND', { color: 'red' }],
        ['GET', `/v1/registrations/${olena.id}`, 'REGISTRATION_NOT_FOUND'],
        ['GET', `${dealA}/registrations`, 'DEAL_NOT_FOUND'],
        ['GET', `/v1/contacts/${olena.contact}/registrations`, 'CONTACT_NOT_FOUND'],
        ['GET', dealA, 'DEAL_NOT_FOUND'],
        ['GET', `/v1/deals?filter_id=${filter}`, 'FILTER_NOT_FOUND'],
        ['GET', `${dealA}/notes?pinned=true`, 'DEAL_NOT_FOUND'],
        // Строки товаров: чужая сделка; свой путь с чужим товаром или строкой.
        ['POST', `${dealA}/products`, 'DEAL_NOT_FOUND', line],
        ['PUT', `${dealA}/products/${bookingLine}`, 'DEAL_NOT_FOUND', { quantity: 9 }],
        ['DELETE', `${dealA}/products/${bookingLine}`, 'DEAL_NOT_FOUND'],
        [
          'POST',
          `${dealB}/products`,
          'PRODUCT_NOT_FOUND',
          { productId: alpi.booking.id, quantity: 1 },
        ],
        ['PUT', `${dealB}/products/${bookingLine}`, 'LINE_NOT_FOUND', { quantity: 9 }],
        ['DELETE', `${dealB}/products/${bookingLine}`, 'LINE_NOT_FOUND'],
        // Сделка в чужой воронке и на чужого человека.
        [
          'POST',
          '/v1/deals',
          'PIPELINE_NOT_FOUND',
          { title: 'Чужа воронка', pipelineId: alpi.pipeline, contactId: own.contact },
        ],
        [
          'POST',
          '/v1/deals',
          'CONTACT_NOT_FOUND',
          { title: 'Чужий контакт', pipelineId: franch.pipeline, contactId: olena.contact },
        ],
        // Метки и заметки.
        ['PUT', `${dealA}/labels/${ownLabel.id}`, 'DEAL_NOT_FOUND'],
        ['DELETE', `${dealA}/labels/${vip.id}`, 'DEAL_NOT_FOUND'],
        ['PUT', `${dealB}/labels/${meeting.id}`, 'LABEL_NOT_FOUND'],
        ['DELETE', `${dealB}/labels/${vip.id}`, 'LABEL_NOT_FOUND'],
        ['POST', `${dealA}/notes`, 'DEAL_NOT_FOUND', { text: 'Чужа', pinned: true }],
        ['PUT', `${dealA}/notes/${keyNote}/pin`, 'DEAL_NOT_FOUND'],
        ['DELETE', `${dealA}/notes/${managerNote}/pin`, 'DEAL_NOT_FOUND'],
        ['PUT', `${dealB}/notes/${keyNote}/pin`, 'NOTE_NOT_FOUND'],
        ['DELETE', `${dealB}/notes/${managerNote}/pin`, 'NOTE_NOT_FOUND'],
      ]
      for (const [method, path, code, body] of refusals) {
        const res = await ask(method, path, body === undefined ? {} : { body })
        expect({
          method,
          path,
          status: res.status,
          ...problemFields(res.body, res.status),
        }).toEqual({ method, path, status: 404, code })
      }
      // Проект — у ключа: заголовок с проектом ALPI доступа не даёт.
      const header = await ask('GET', '/v1/products', { project: alpi.project })
      expect({ status: header.status, body: problemFields(header.body, 403) }).toEqual(
        refused(403, 'PROJECT_FORBIDDEN'),
      )

      expect(await snapshot(alpi.project)).toEqual(before)
      expect(await ownState()).toEqual(ownBefore)
    },
    SLOW,
  )

  it('10. OpenAPI описывает все маршруты эпика для ключа, с их параметрами; страница /v1/docs открывается', async () => {
    type Schema = { properties?: Record<string, Schema>; items?: Schema }
    interface Operation {
      summary?: string
      security?: unknown
      parameters?: { name: string; in: string }[]
    }
    const doc = await json<{
      paths: Record<string, Record<string, Operation>>
      components: { schemas: Record<string, Schema> }
    }>(await alpi.key.api('GET', '/v1/openapi.json'))

    const routes: [method: string, path: string, parameters: string[]][] = [
      // 01 — метаданные полей.
      ['get', '/fields', ['entity', 'includeArchived']],
      ['get', '/fields/{id}', ['id']],
      ['get', '/field-groups', ['entity']],
      // 02 — каталог и строки товаров.
      ['get', '/products', ['includeArchived']],
      ['get', '/products/{id}', ['id']],
      ['post', '/deals/{id}/products', ['id', 'idempotency-key']],
      ['put', '/deals/{id}/products/{lineId}', ['id', 'lineId']],
      ['delete', '/deals/{id}/products/{lineId}', ['id', 'lineId']],
      // 03 — регистрации за период.
      ['get', '/registrations', ['from', 'to', 'source', 'limit', 'cursor']],
      // 04 и 05 — контакт в строке списка, открытая сделка контакта.
      ['get', '/deals', ['include', 'primary_contact', 'pipeline', 'status', 'filter_id']],
      ['get', '/deals/count', ['primary_contact']],
      // 31 — общий поиск и правка справочников.
      ['get', '/search', ['q', 'deals_by_contact']],
      ['post', '/products', ['idempotency-key']],
      ['put', '/products/{id}', ['id']],
      ['post', '/fields/{id}/options', ['id', 'idempotency-key']],
      ['put', '/fields/{id}/options/{optionId}', ['id', 'optionId']],
      ['post', '/deal-labels', ['idempotency-key']],
      ['patch', '/deal-labels/{id}', ['id']],
      // 12 — фильтр по id Pipedrive.
      ['get', '/filters', ['type', 'pipedrive_id']],
      // Готовый API crm-pipedrive-look, на который опирается сценарий.
      ['get', '/deal-labels', []],
      ['put', '/deals/{id}/labels/{labelId}', ['id', 'labelId']],
      ['delete', '/deals/{id}/labels/{labelId}', ['id', 'labelId']],
      ['get', '/deals/{id}/notes', ['id', 'pinned']],
      ['post', '/deals/{id}/notes', ['id', 'idempotency-key']],
      ['put', '/deals/{id}/notes/{noteId}/pin', ['id', 'noteId']],
      ['delete', '/deals/{id}/notes/{noteId}/pin', ['id', 'noteId']],
    ]
    for (const [method, path, parameters] of routes) {
      const operation = doc.paths[path]?.[method]
      expect({
        route: `${method} ${path}`,
        summary: operation?.summary,
        security: operation?.security,
        parameters: operation?.parameters?.map((p) => p.name) ?? [],
      }).toEqual({
        route: `${method} ${path}`,
        summary: expect.stringMatching(/\S/),
        security: [{ bearer: [] }],
        parameters: expect.arrayContaining(parameters),
      })
    }
    // Новые поля ответов: время строки товара и контакт в строке списка.
    const { Deal, DealListItem } = doc.components.schemas
    expect(Deal?.properties?.products?.items?.properties).toHaveProperty('createdAt')
    expect(DealListItem?.properties).toHaveProperty('contact')

    const docs = await h.app.request('http://localhost/v1/docs', {})
    expect(docs.status).toBe(200)
    expect(await docs.text()).toContain('/api/v1/openapi.json')
  })
})
