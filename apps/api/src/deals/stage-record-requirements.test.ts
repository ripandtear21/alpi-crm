import { randomInt, randomUUID } from 'node:crypto'
import {
  fullPermissions,
  type IntakeSourceWithKey,
  type MissingRecordField,
  type MissingSystemField,
  type PipelineRequiredFields,
  type RequirableSystemField,
  type RequiredFieldsMissing,
  type RolePermissions,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BulkAction, BulkActionRegistry } from '../bulk/registry.ts'
import type { BulkJobSummary } from '../bulk/routes.ts'
import {
  type ApiHarness,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { deadlockOn } from '../testing/deadlock.ts'
import { problemFields } from '../testing/problem.ts'
import { DEAL_BULK_REGISTRY } from './bulk.ts'
import { DEAL_CHANGE_REGISTRY } from './bulk-change.ts'
import type { DealView } from './store.ts'

// Требования этапа: метки и участники сделки, поля основного контакта и организации, свои поля тоже, и
// заполнение пустого массовым переносом (тикет crm-fields/12), сменой этапа и выигрышем (тикет
// crm-deals/35) — на настоящем PostgreSQL, API ходит ролью приложения. Имена, телефоны и адреса —
// выдуманные.

type Entity = 'contact' | 'organization'

interface Place {
  id: string
  /** «Новий», «Рішення», «Оплата». */
  stages: [string, string, string]
}

interface OwnField {
  id: string
  code: string
  entity: Entity
  groupId: string
  nameUk: string
}

describe('требования этапа к меткам, участникам, контакту и организации', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let ops: ReturnType<typeof bulkOperations>
  let label: string
  let friend: string
  let ofContact: OwnField
  let ofOrganization: OwnField
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_record_requirements')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Вимоги етапу')).id
    ops = bulkOperations(h, [...DEAL_BULK_REGISTRY, ...DEAL_CHANGE_REGISTRY], project)
    label = await createLabel()
    friend = await contact({ firstName: 'Учасниця' })
    ofContact = await ownField('contact')
    ofOrganization = await ownField('organization')
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response | Promise<Response>, status = 200): Promise<T> {
    const answer = await res
    const text = await answer.text()
    expect(answer.status, text).toBe(status)
    return (text === '' ? undefined : JSON.parse(text)) as T
  }

  type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  const as =
    (who: Pick<SignedInUser, 'call'>) =>
    (method: Method, path: string, body?: unknown): Promise<Response> =>
      who.call(ops.app, method, `/v1${path}`, { project, ...(body === undefined ? {} : { body }) })
  const call = (method: Method, path: string, body?: unknown) => as(admin)(method, path, body)

  async function createLabel(): Promise<string> {
    counter += 1
    const created = await json<{ id: string }>(
      call('POST', '/deal-labels', { name: `Мітка ${counter}`, color: 'red' }),
      201,
    )
    return created.id
  }

  async function contact(body: Record<string, unknown> = {}): Promise<string> {
    counter += 1
    return (
      await json<{ id: string }>(
        call('POST', '/contacts', { firstName: `Клієнт ${counter}`, ...body }),
        201,
      )
    ).id
  }

  async function organization(body: Record<string, unknown> = {}): Promise<string> {
    counter += 1
    return (
      await json<{ id: string }>(
        call('POST', '/organizations', { name: `ТОВ Вигадане ${counter}`, ...body }),
        201,
      )
    ).id
  }

  /** Организация другого проекта. */
  async function foreignOrganization(): Promise<string> {
    const other = (await h.createProject(admin, `Інший проєкт ${++counter}`)).id
    const created = await json<{ id: string }>(
      admin.call(ops.app, 'POST', '/v1/organizations', {
        project: other,
        body: { name: 'ТОВ Чуже' },
      }),
      201,
    )
    return created.id
  }

  /** Своё текстовое поле контакта или организации в своей группе. */
  async function ownField(entity: Entity): Promise<OwnField> {
    const n = ++counter
    const group = await json<{ id: string }>(
      call('POST', '/field-groups', { entity, nameUk: `Група ${n}` }),
      201,
    )
    const field = { code: `own_${entity}_${n}`, nameUk: `Власне поле ${n}` }
    const { id } = await json<{ id: string }>(
      call('POST', '/fields', { groupId: group.id, type: 'text', ...field }),
      201,
    )
    return { id, entity, groupId: group.id, ...field }
  }

  type Rule = RequirableSystemField | OwnField

  const setRules = async (at: Place, rules: { on: Rule; stageId: string | null }[]) =>
    json<PipelineRequiredFields>(
      call('PUT', `/pipelines/${at.id}/required-fields`, {
        rules: rules.flatMap(({ on, stageId }) =>
          typeof on === 'string' ? [{ field: on, stageId }] : [],
        ),
        custom: rules.flatMap(({ on, stageId }) =>
          typeof on === 'string' ? [] : [{ fieldId: on.id, stageId }],
        ),
      }),
    )

  /** Воронка из трёх этапов; `fields` обязательны с «Рішення». */
  async function place(...fields: Rule[]): Promise<Place> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `rec${n}`, name: `Воронка ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of ['Новий', 'Рішення', 'Оплата'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    const at: Place = { id, stages: stages as Place['stages'] }
    if (fields.length > 0) {
      await setRules(
        at,
        fields.map((on) => ({ on, stageId: at.stages[1] })),
      )
    }
    return at
  }

  interface Seed {
    amount?: number
    amount_entered?: boolean
    currency?: string
    expected_close_date?: string
    organization_id?: string
    primary_contact_id?: string
    owner_id?: string
  }

  /** Сделка на первом этапе в обход API: незаполненная, кроме `values`. */
  async function deal(at: Place, values: Seed = {}): Promise<string> {
    counter += 1
    return (
      await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: `Угода ${counter}`,
          pipeline_id: at.id,
          stage_id: at.stages[0],
          created_by: admin.id,
          ...values,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  }

  const view = (id: string) => json<DealView>(call('GET', `/deals/${id}`))
  const stageOf = async (id: string) =>
    (
      await h.owner
        .selectFrom('deal')
        .select('stage_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).stage_id
  const historyOf = async (id: string) =>
    (await h.owner.selectFrom('change_log').select('field').where('entity_id', '=', id).execute())
      .map((row) => row.field)
      .sort()

  const toStage = (
    id: string,
    stageId: string,
    fill?: Record<string, unknown>,
    who: Pick<SignedInUser, 'call'> = admin,
  ) => as(who)('POST', `/deals/${id}/stage`, { stageId, ...(fill ? { fill } : {}) })

  /** Участник с правами `change` от полных. */
  async function member(change: (permissions: RolePermissions) => void): Promise<SignedInUser> {
    const user = await h.signIn()
    const permissions = fullPermissions()
    change(permissions)
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: user.id,
        role_id: await createRole(h, project, permissions),
      })
      .execute()
    return user
  }
  /** Ждёт, пока запрос встанет в ожидание блокировки. */
  async function untilLockWait() {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await sql<{ count: string }>`
        select count(*) from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `.execute(h.owner)
      if (Number(rows[0]?.count) > 0) return
      if (Date.now() > deadline) throw new Error('запрос не встал в ожидание блокировки')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  const without = (list: string[], value: string) => list.splice(list.indexOf(value), 1)

  type Missing = MissingSystemField | MissingRecordField
  const can = (code: RequirableSystemField): MissingSystemField => ({ code, fillable: true })
  const own = ({ entity, code, nameUk }: OwnField, fillable = true): MissingRecordField => ({
    entity,
    code,
    nameUk,
    nameRu: null,
    fillable,
  })
  const pathOf = (field: Missing) =>
    'entity' in field ? `${field.entity}Custom.${field.code}` : field.code

  /** Отказ этапа называет ровно эти поля, а закрытые от роли — числом. */
  async function refused(
    answer: Response | Promise<Response>,
    missing: Missing[],
    hiddenCount = 0,
  ) {
    const body = problemFields(await json(answer, 422), 422) as unknown as {
      code: string
      details: RequiredFieldsMissing
      errors?: { field: string; code: string }[]
    }
    const system = missing.filter((field) => !('entity' in field))
    const records = missing.filter((field) => 'entity' in field)
    expect(body.code).toBe('STAGE_REQUIREMENTS_MISSING')
    expect(body.details).toEqual({
      fields: [],
      names: [],
      hiddenCount,
      ...(system.length > 0 ? { system } : {}),
      ...(records.length > 0 ? { records } : {}),
    })
    // Названных полей нет — нет и `errors`.
    const named = (body.errors ?? []).map(({ field }) => field)
    expect(named.sort()).toEqual(missing.map(pathOf).sort())
  }

  interface Case {
    name: string
    rule: () => Rule
    /** Заполненный контакт и организация: тело их создания. */
    contact?: () => Promise<Record<string, unknown>> | Record<string, unknown>
    organization?: () => Record<string, unknown>
    /** Тело создания сделки с заполненным полем. */
    create?: () => Record<string, unknown>
    fill: () => Promise<Record<string, unknown>> | Record<string, unknown>
    /** Что записано после заполнения. */
    written: (saved: { deal: DealView; contact: Json; organization: Json }) => unknown
    value: () => unknown
  }
  type Json = Record<string, unknown>

  let company = ''
  const cases: Case[] = [
    {
      name: 'метки',
      rule: () => 'labels',
      create: () => ({ labelIds: [label] }),
      fill: () => ({ labels: [label] }),
      written: (saved) => saved.deal.labelIds,
      value: () => [label],
    },
    {
      name: 'участники',
      rule: () => 'participants',
      create: () => ({ participants: [{ contactId: friend }] }),
      fill: () => ({ participants: [{ contactId: friend, role: 'Бухгалтерка' }] }),
      written: (saved) => saved.deal.participants.map((person) => person.contactId),
      value: () => [friend],
    },
    ...(
      [
        ['contactLastName', 'lastName', () => 'Вигадана'],
        ['contactJobTitle', 'jobTitle', () => 'Директорка'],
        ['contactBirthday', 'birthday', () => '1990-05-17'],
        ['contactLanguage', 'language', () => 'uk'],
        ['contactOrganizationId', 'organizationId', () => company],
        ['contactOwnerId', 'ownerId', () => admin.id],
      ] as const
    ).map(
      ([code, field, value]): Case => ({
        name: code,
        rule: () => code,
        contact: () => ({ [field]: value() }),
        fill: () => ({ [code]: value() }),
        written: (saved) => saved.contact[field],
        value,
      }),
    ),
    ...(
      [
        ['organizationAddress', 'address', () => 'м. Вигадане, вул. Тестова, 1'],
        ['organizationWebsite', 'website', () => 'https://example.com'],
        ['organizationOwnerId', 'ownerId', () => admin.id],
      ] as const
    ).map(
      ([code, field, value]): Case => ({
        name: code,
        rule: () => code,
        organization: () => ({ [field]: value() }),
        fill: () => ({ [code]: value() }),
        written: (saved) => saved.organization[field],
        value,
      }),
    ),
    {
      name: 'своё поле контакта',
      rule: () => ofContact,
      contact: () => ({ custom: { [ofContact.code]: 'так' } }),
      fill: () => ({ contactCustom: { [ofContact.code]: 'так' } }),
      written: (saved) => (saved.contact.custom as Json)[ofContact.code],
      value: () => 'так',
    },
    {
      name: 'своё поле организации',
      rule: () => ofOrganization,
      organization: () => ({ custom: { [ofOrganization.code]: 'ні' } }),
      fill: () => ({ organizationCustom: { [ofOrganization.code]: 'ні' } }),
      written: (saved) => (saved.organization.custom as Json)[ofOrganization.code],
      value: () => 'ні',
    },
  ]

  describe('каждое требование', () => {
    beforeAll(async () => {
      company = await organization()
    })

    const missingOf = (rule: Rule): Missing => (typeof rule === 'string' ? can(rule) : own(rule))

    /** Контакт и организация сделки: пустые (владелец без `null` — создатель) или с заполненным полем. */
    const records = async (item: Case, filled: boolean) => ({
      primary_contact_id: await contact({
        ownerId: null,
        ...(filled ? await item.contact?.() : {}),
      }),
      organization_id: await organization({
        ownerId: null,
        ...(filled ? item.organization?.() : {}),
      }),
    })

    const saved = async (id: string) => {
      const deal = await view(id)
      return {
        deal,
        contact: await json<Json>(call('GET', `/contacts/${deal.primaryContactId}`)),
        organization: await json<Json>(call('GET', `/organizations/${deal.organizationId}`)),
      }
    }

    it.each(cases)('$name: переход, выигрыш и ключ API', async (item) => {
      const at = await place(item.rule())
      const missing = missingOf(item.rule())
      const id = await deal(at, await records(item, false))
      await refused(toStage(id, at.stages[1]), [missing])
      // «З етапу X» — и на этапах после него, и при выигрыше.
      await refused(toStage(id, at.stages[2]), [missing])
      await refused(call('POST', `/deals/${id}/win`), [missing])
      expect(await stageOf(id)).toBe(at.stages[0])

      const key = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      await refused(toStage(id, at.stages[1], undefined, key), [missing])
      await json(toStage(id, at.stages[1], await item.fill(), key))
      expect(item.written(await saved(id))).toEqual(item.value())
      // Значение записано: дальше — уже без него.
      await json(toStage(id, at.stages[2]))

      const won = await deal(at, await records(item, false))
      const answer = await json<DealView>(
        call('POST', `/deals/${won}/win`, { fill: await item.fill() }),
      )
      expect(answer.status).toBe('won')
      expect(item.written(await saved(won))).toEqual(item.value())
    })

    it.each(cases)('$name: создание сделки и перенос в другую воронку', async (item) => {
      const at = await place(item.rule())
      const missing = missingOf(item.rule())
      const create = async (filled: boolean) => {
        const given = await records(item, filled)
        return call('POST', '/deals', {
          title: 'Нова',
          pipelineId: at.id,
          stageId: at.stages[1],
          contactId: given.primary_contact_id,
          organizationId: given.organization_id,
          ...(filled ? item.create?.() : {}),
        })
      }
      await refused(create(false), [missing])
      expect((await json<DealView>(create(true), 201)).stageId).toBe(at.stages[1])

      const from = await place()
      const id = await deal(from, await records(item, false))
      const move = (body: Json = {}) =>
        call('POST', `/deals/${id}/move`, { pipelineId: at.id, stageId: at.stages[1], ...body })
      await refused(move(), [missing])
      await json(move({ fill: await item.fill() }))
      expect(item.written(await saved(id))).toEqual(item.value())
    })

    it.each(cases)('$name: массовый перенос', async (item) => {
      const at = await place(item.rule())
      const from = await place()
      const empty = await deal(from, await records(item, false))
      const filled = await deal(from, await records(item, true))
      if (item.create) await json(toStage(filled, from.stages[1], await item.fill()))
      const job = await ops.bulk(admin, 'deals.move', [empty, filled], {
        pipelineId: at.id,
        stageId: at.stages[1],
      })
      expect(job.errors).toMatchObject([{ recordId: empty, code: 'STAGE_REQUIREMENTS_MISSING' }])
      const code = pathOf(missingOf(item.rule()))
      expect(job.errors[0]?.message).toContain(code)
      expect(await stageOf(empty)).toBe(from.stages[0])
      expect(await stageOf(filled)).toBe(at.stages[1])
    })
  })

  it('«лише при виграші»: этапы свободны, выигрыш требует', async () => {
    const at = await place()
    await setRules(at, [
      { on: 'labels', stageId: null },
      { on: ofContact, stageId: null },
    ])
    const id = await deal(at, { primary_contact_id: await contact() })
    await json(toStage(id, at.stages[2]))
    await refused(call('POST', `/deals/${id}/win`), [can('labels'), own(ofContact)])
  })

  it('контакта и организации у сделки нет: их поля не заполнены; выбранные вместе с полями — проходит', async () => {
    const at = await place('contactLastName', 'organizationAddress', ofContact, ofOrganization)
    const id = await deal(at)
    const missing = [
      can('contactLastName'),
      can('organizationAddress'),
      own(ofContact),
      own(ofOrganization),
    ]
    await refused(toStage(id, at.stages[1]), missing)
    // Поля записи без самой записи писать некуда.
    const nowhere = await toStage(id, at.stages[1], { contactLastName: 'Нікому' })
    expect(problemFields(await json(nowhere, 400), 400)).toMatchObject({
      code: 'INVALID_DEAL',
      details: { path: 'fill.contactLastName' },
    })
    const [person, firm] = [await contact(), await organization()]
    await json(
      toStage(id, at.stages[1], {
        primaryContactId: person,
        organizationId: firm,
        contactLastName: 'Вигадана',
        organizationAddress: 'вул. Тестова, 2',
        contactCustom: { [ofContact.code]: 'а' },
        organizationCustom: { [ofOrganization.code]: 'б' },
      }),
    )
    expect(await view(id)).toMatchObject({ primaryContactId: person, organizationId: firm })
    expect(await json(call('GET', `/contacts/${person}`))).toMatchObject({
      lastName: 'Вигадана',
      custom: { [ofContact.code]: 'а' },
    })
    expect(await json(call('GET', `/organizations/${firm}`))).toMatchObject({
      address: 'вул. Тестова, 2',
      custom: { [ofOrganization.code]: 'б' },
    })
  })

  it('основной контакт участником не считается; участник добавляется к имеющимся', async () => {
    const at = await place('participants')
    const main = await contact()
    const id = await deal(at, { primary_contact_id: main })
    const asSelf = await toStage(id, at.stages[1], { participants: [{ contactId: main }] })
    expect(asSelf.status).toBeGreaterThanOrEqual(400)
    expect(await stageOf(id)).toBe(at.stages[0])
    await json(toStage(id, at.stages[1], { participants: [{ contactId: friend }] }))
    const second = await contact()
    const more = await json<DealView>(
      toStage(id, at.stages[2], { participants: [{ contactId: second, role: 'Поруч' }] }),
    )
    expect(more.participants.map((person) => person.contactId)).toEqual([friend, second])
  })

  it('отказ любой части ничего не меняет: ни меток, ни участников, ни полей контакта и организации', async () => {
    const at = await place('labels', 'contactLastName', 'organizationAddress', 'participants')
    const [person, firm] = [await contact(), await organization()]
    const id = await deal(at, { primary_contact_id: person, organization_id: firm })
    const good = {
      labels: [label],
      participants: [{ contactId: friend }],
      contactLastName: 'Вигадана',
      organizationAddress: 'вул. Тестова, 3',
    }
    const history = [await historyOf(id), await historyOf(person), await historyOf(firm)]
    const { labels: _labels, ...noLabels } = good
    for (const fill of [
      noLabels,
      { ...good, labels: [randomUUID()] },
      { ...good, participants: [{ contactId: randomUUID() }] },
      { ...good, contactLastName: '' },
      { ...good, contactLastName: null },
      { ...good, organizationAddress: ' ' },
      // Этап этих полей не требует: пустое стёрло бы записанное, а `fill` только заполняет.
      { ...good, contactJobTitle: '' },
      { ...good, organizationWebsite: ' ' },
      { ...good, contactBirthday: '2026-02-31' },
      { ...good, contactOwnerId: randomUUID() },
      { ...good, contactCustom: { [ofContact.code]: 5 } },
      { ...good, contactCustom: { [ofContact.code]: null } },
      { ...good, organizationCustom: { немає: 'x' } },
      { ...good, contactFirstName: 'Зайве' },
    ]) {
      const res = await toStage(id, at.stages[1], fill)
      expect(res.status, JSON.stringify(fill)).toBeGreaterThanOrEqual(400)
      expect(res.status, JSON.stringify(fill)).toBeLessThan(500)
      const after = [await historyOf(id), await historyOf(person), await historyOf(firm)]
      expect(after, JSON.stringify(fill)).toEqual(history)
      expect(await view(id)).toMatchObject({
        labelIds: [],
        participants: [],
        stageId: at.stages[0],
      })
    }
    await json(toStage(id, at.stages[1], good))
  })

  it('свои поля: отказ о значении называет поле вместе с `fill`', async () => {
    const at = await place(ofContact)
    const id = await deal(at, { primary_contact_id: await contact() })
    const res = await toStage(id, at.stages[1], { contactCustom: { [ofContact.code]: 5 } })
    expect(problemFields(await json(res, 422), 422)).toMatchObject({
      code: 'CUSTOM_FIELD_INVALID',
      details: { path: `fill.contactCustom.${ofContact.code}` },
    })
  })

  it('контакт и организация в корзине: поля названы, но заполнить их нельзя', async () => {
    const at = await place(
      'contactPhone',
      'contactJobTitle',
      'organizationAddress',
      ofContact,
      ofOrganization,
    )
    const [person, firm] = [await contact(), await organization()]
    const id = await deal(at, { primary_contact_id: person, organization_id: firm })
    const missing = (fillable: boolean) => [
      { code: 'contactPhone' as const, fillable },
      { code: 'contactJobTitle' as const, fillable },
      { code: 'organizationAddress' as const, fillable },
      own(ofContact, fillable),
      own(ofOrganization, fillable),
    ]
    await refused(toStage(id, at.stages[1]), missing(true))
    const trashed = { deleted_at: new Date() }
    await h.owner.updateTable('contact').set(trashed).where('id', '=', person).execute()
    await h.owner.updateTable('organization').set(trashed).where('id', '=', firm).execute()
    await refused(toStage(id, at.stages[1]), missing(false))
    const forced = await toStage(id, at.stages[1], { organizationAddress: 'вул. Тестова, 5' })
    expect(await json(forced, 404)).toMatchObject({ code: 'ORGANIZATION_NOT_FOUND' })
  })

  it('архивное своё поле не требуется, а правило остаётся; вернулось поле — вернулось и требование', async () => {
    const field = await ownField('contact')
    const at = await place(field)
    const archived = (at: Date | null) =>
      h.owner
        .updateTable('field_definition')
        .set({ archived_at: at })
        .where('id', '=', field.id)
        .execute()
    const id = await deal(at, { primary_contact_id: await contact() })
    await archived(new Date())
    const path = `/pipelines/${at.id}/required-fields`
    const free = { rules: [], custom: [], hiddenStages: [] }
    expect(await json(call('GET', path))).toEqual(free)
    // Сохранение с пустым списком правило на архивном поле не снимает.
    await json(call('PUT', path, { rules: [], custom: [] }))
    await json(toStage(id, at.stages[1]))
    await json(toStage(id, at.stages[0]))
    await archived(null)
    await refused(toStage(id, at.stages[1]), [own(field)])
  })

  it('приём заявок требованиями не останавливается', async () => {
    const at = await place()
    const required: Rule[] = ['labels', 'participants', 'contactJobTitle', 'organizationAddress']
    await setRules(
      at,
      [...required, ofContact].map((on) => ({ on, stageId: at.stages[0] })),
    )
    const source = await json<IntakeSourceWithKey>(
      call('POST', '/intake-sources', { name: 'Лендінг', pipelineId: at.id, dealMode: 'new_deal' }),
      201,
    )
    const res = h.app.request(`${ORIGIN}/intake/registrations`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        authorization: `Bearer ${source.key}`,
      },
      body: JSON.stringify({
        event_id: randomUUID(),
        phone: `+38050${randomInt(1_000_000, 9_999_999)}`,
        name: 'Олена Вигадана',
      }),
    })
    const { deal_id } = await json<{ deal_id: string }>(Promise.resolve(res), 201)
    expect(await stageOf(deal_id)).toBe(at.stages[0])
  })

  describe('закрытое для роли', () => {
    /** Воронка с требованиями к контакту и организации и сделка `owner` с их заполненными именами. */
    async function secret(owner: SignedInUser) {
      const at = await place(
        'participants',
        'contactJobTitle',
        'organizationAddress',
        ofContact,
        ofOrganization,
      )
      const id = await deal(at, {
        owner_id: owner.id,
        primary_contact_id: await contact({ firstName: 'Прихована', lastName: 'Особа' }),
        organization_id: await organization({ name: 'Таємне товариство' }),
      })
      return { at, id }
    }
    const SECRETS = () => [
      'Прихована',
      'Особа',
      'Таємне',
      'contactJobTitle',
      'organizationAddress',
      'participants',
      ofContact.code,
      ofContact.nameUk,
      ofContact.id,
      ofOrganization.code,
      ofOrganization.nameUk,
      ofOrganization.id,
    ]

    async function silent(res: Response) {
      const text = await res.clone().text()
      for (const word of SECRETS()) expect(text).not.toContain(word)
      return res
    }

    it('без права смотреть контакты и организации — только число: в отказе, журнале ошибок и настройке', async () => {
      const user = await member((permissions) => {
        permissions.actions.contacts = []
        permissions.actions.organizations = []
      })
      const { at, id } = await secret(user)
      await refused(await silent(await toStage(id, at.stages[1], undefined, user)), [], 5)
      await refused(await silent(await as(user)('POST', `/deals/${id}/win`)), [], 5)

      const from = await place()
      const other = await deal(from, { owner_id: user.id })
      const job = await ops.bulk(user, 'deals.move', [other], {
        pipelineId: at.id,
        stageId: at.stages[1],
      })
      expect(job.errors).toMatchObject([{ code: 'STAGE_REQUIREMENTS_MISSING' }])
      expect(job.errors[0]?.message).toContain('скрытых полей: 5')
      for (const word of SECRETS()) expect(JSON.stringify(job)).not.toContain(word)

      const settings = await silent(await as(user)('GET', `/pipelines/${at.id}/required-fields`))
      expect(await json(settings)).toEqual({
        rules: [],
        custom: [],
        hiddenStages: Array.from({ length: 5 }, () => at.stages[1]),
      })
      expect(await stageOf(id)).toBe(at.stages[0])
    })

    it('`fill` прав не прибавляет, и отказ один: записи нет, она пуста или заполнена, значение годится или нет', async () => {
      const blind = await member((permissions) => {
        permissions.actions.contacts = []
        permissions.actions.organizations = []
      })
      const reader = await member((permissions) => {
        without(permissions.actions.contacts, 'edit')
        without(permissions.actions.organizations, 'edit')
      })
      const at = await place()
      const custom = (field: OwnField) => ({ custom: { [field.code]: 'так' } })
      const deals = [
        await deal(at),
        await deal(at, {
          primary_contact_id: await contact(),
          organization_id: await organization(),
        }),
        await deal(at, {
          primary_contact_id: await contact({ jobTitle: 'Директорка', ...custom(ofContact) }),
          organization_id: await organization({
            address: 'вул. Тестова, 4',
            ...custom(ofOrganization),
          }),
        }),
      ]
      for (const who of [blind, reader]) {
        for (const fill of [
          { contactJobTitle: 'Директорка' },
          { contactPhone: 'немає цифр' },
          { contactBirthday: '2026-02-31' },
          { contactCustom: { [ofContact.code]: 'так' } },
          { contactCustom: { [ofContact.code]: 5 } },
          { organizationAddress: 'вул. Тестова, 4' },
          { organizationOwnerId: randomUUID() },
          { organizationCustom: { [ofOrganization.code]: 'так' } },
          { organizationCustom: { nemaie: 'так' } },
        ]) {
          for (const id of deals) {
            const res = await toStage(id, at.stages[1], fill, who)
            const body = problemFields(await json(res, 403), 403)
            expect(body, JSON.stringify(fill)).toEqual({ code: 'PERMISSION_DENIED' })
            expect(await stageOf(id)).toBe(at.stages[0])
          }
        }
      }
    })

    it('контакт вне охвата чтения: его поля — числом, поля организации — с названием', async () => {
      const user = await member((permissions) => {
        permissions.scopes.contacts = { read: 'own', write: 'own' }
        permissions.scopes.deals = { read: 'all', write: 'all' }
      })
      const { at, id } = await secret(admin)
      const res = await toStage(id, at.stages[1], undefined, user)
      const text = await res.clone().text()
      for (const word of [
        'Прихована',
        'Особа',
        'contactJobTitle',
        ofContact.code,
        ofContact.nameUk,
      ]) {
        expect(text).not.toContain(word)
      }
      await refused(res, [can('participants'), can('organizationAddress'), own(ofOrganization)], 2)
      const forced = await toStage(id, at.stages[1], { contactJobTitle: 'Ні' }, user)
      expect([403, 404]).toContain(forced.status)
    })

    it('контакт видно, а менять можно только свои: у чужого без создателя поля названы, но не заполнить', async () => {
      const scoped = (permissions: RolePermissions) => {
        permissions.scopes.contacts = { read: 'all', write: 'own' }
        permissions.scopes.deals = { read: 'all', write: 'all' }
      }
      const user = await member(scoped)
      const permissions = fullPermissions()
      scoped(permissions)
      const key = await createApiKey(h, admin, project, await createRole(h, project, permissions))
      const at = await place('contactPhone', 'contactJobTitle', ofContact)
      /** Контакт, как из загрузки Pipedrive: ни пользователя-создателя, ни ключа. */
      const loaded = async (ownerId: string | null) => {
        const person = await contact()
        await h.owner
          .updateTable('contact')
          .set({ owner_id: ownerId, created_by: null, created_by_api_key_id: null })
          .where('id', '=', person)
          .execute()
        return deal(at, { owner_id: admin.id, primary_contact_id: person })
      }
      const missing = (fillable: boolean): Missing[] => [
        { code: 'contactPhone', fillable },
        { code: 'contactJobTitle', fillable },
        own(ofContact, fillable),
      ]
      for (const id of [await loaded(admin.id), await loaded(null)]) {
        for (const who of [user, key]) {
          await refused(toStage(id, at.stages[1], undefined, who), missing(false))
          const forced = await toStage(id, at.stages[1], { contactJobTitle: 'Ні' }, who)
          expect([403, 404]).toContain(forced.status)
        }
      }
      const mine = await loaded(user.id)
      await refused(toStage(mine, at.stages[1], undefined, user), missing(true))
      await refused(toStage(mine, at.stages[1], undefined, key), missing(false))
    })

    it('скрытая группа — числом; «только чтение» и право без «изменять» — названо, но не заполнить', async () => {
      const hidden = await member((permissions) => {
        permissions.fieldGroups[ofContact.groupId] = 'hidden'
        permissions.fieldGroups[ofOrganization.groupId] = 'read'
      })
      const { at, id } = await secret(hidden)
      const res = await toStage(id, at.stages[1], undefined, hidden)
      const text = await res.clone().text()
      expect(text).not.toContain(ofContact.code)
      expect(text).not.toContain(ofContact.nameUk)
      await refused(
        res,
        [
          can('participants'),
          can('contactJobTitle'),
          can('organizationAddress'),
          own(ofOrganization, false),
        ],
        1,
      )
      // Скрытое поле в `fill` — тот же ответ, что на поле, которого нет.
      const named = await toStage(
        id,
        at.stages[1],
        { contactCustom: { [ofContact.code]: 'x' } },
        hidden,
      )
      const unknown = await toStage(id, at.stages[1], { contactCustom: { nemaie: 'x' } }, hidden)
      expect(named.status).toBe(unknown.status)
      const answer = await named.text()
      expect(answer).toBe((await unknown.text()).replaceAll('nemaie', ofContact.code))
      // И то же самое, когда у контакта в нём как раз это значение.
      const known = await deal(at, {
        primary_contact_id: await contact({ custom: { [ofContact.code]: 'x' } }),
      })
      const guessed = { contactCustom: { [ofContact.code]: 'x' } }
      const same = await toStage(known, at.stages[1], guessed, hidden)
      expect([same.status, await same.text()]).toEqual([named.status, answer])

      const reader = await member((permissions) => {
        without(permissions.actions.contacts, 'edit')
        without(permissions.actions.organizations, 'edit')
      })
      const other = await secret(reader)
      await refused(toStage(other.id, other.at.stages[1], undefined, reader), [
        can('participants'),
        { code: 'contactJobTitle', fillable: false },
        { code: 'organizationAddress', fillable: false },
        own(ofContact, false),
        own(ofOrganization, false),
      ])
      const forced = await toStage(
        other.id,
        other.at.stages[1],
        { contactJobTitle: 'Директорка' },
        reader,
      )
      expect(await json(forced, 403)).toMatchObject({ code: 'PERMISSION_DENIED' })
    })

    it('настройка: правило на закрытом поле сохранение не снимает, а поставить его — как на несуществующее', async () => {
      const user = await member((permissions) => {
        permissions.actions.contacts = []
        permissions.fieldGroups[ofOrganization.groupId] = 'hidden'
      })
      const at = await place('contactJobTitle', 'amount', ofContact, ofOrganization)
      const path = `/pipelines/${at.id}/required-fields`
      const put = (body: unknown) => as(user)('PUT', path, body)
      const saved = await json<PipelineRequiredFields>(
        put({ rules: [{ field: 'labels', stageId: null }], custom: [] }),
      )
      expect(saved).toEqual({
        rules: [{ field: 'labels', stageId: null }],
        custom: [],
        hiddenStages: [at.stages[1], at.stages[1], at.stages[1]],
      })
      const all = await json<PipelineRequiredFields>(call('GET', path))
      expect(all.rules).toEqual([
        { field: 'labels', stageId: null },
        { field: 'contactJobTitle', stageId: at.stages[1] },
      ])
      expect(all.custom.map((rule) => rule.fieldId)).toEqual([ofContact.id, ofOrganization.id])

      const answers = []
      for (const fieldId of [ofContact.id, ofOrganization.id, randomUUID()]) {
        const res = await put({ rules: [], custom: [{ fieldId, stageId: null }] })
        expect(res.status).toBe(400)
        const { code, details } = problemFields((await res.json()) as Json, 400) as Json
        answers.push({ code, details })
      }
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1)
      const closed = await put({ rules: [{ field: 'contactJobTitle', stageId: null }] })
      const nonexistent = await put({ rules: [{ field: 'title', stageId: null }] })
      expect(problemFields((await closed.json()) as Json, 400)).toEqual(
        problemFields((await nonexistent.json()) as Json, 400),
      )
    })
  })

  describe('настройка своих полей', () => {
    it('правила с названиями; без `custom` остаются, пустой список снимает; поле сделки, чужое и дважды — 400; в журнале — id', async () => {
      const at = await place()
      const path = `/pipelines/${at.id}/required-fields`
      const rule = { fieldId: ofContact.id, stageId: at.stages[1] }
      const shown = {
        ...rule,
        entity: 'contact',
        code: ofContact.code,
        nameUk: ofContact.nameUk,
        nameRu: null,
      }
      expect(await json(call('PUT', path, { rules: [], custom: [rule] }))).toEqual({
        rules: [],
        custom: [shown],
        hiddenStages: [],
      })
      const amount = { field: 'amount', stageId: null }
      expect(await json(call('PUT', path, { rules: [amount] }))).toEqual({
        rules: [amount],
        custom: [shown],
        hiddenStages: [],
      })
      const audit = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('entity_id', '=', at.id)
        .orderBy('occurred_at')
        .execute()
      expect(audit[0]?.details).toMatchObject({ after: { requiredFields: [rule] } })
      expect(JSON.stringify(audit)).not.toContain(ofContact.nameUk)

      const group = await json<{ id: string }>(
        call('POST', '/field-groups', { entity: 'deal', nameUk: 'Поля угоди' }),
        201,
      )
      const dealField = await json<{ id: string }>(
        call('POST', '/fields', {
          groupId: group.id,
          type: 'text',
          code: 'deal_own',
          nameUk: 'Поле угоди',
        }),
        201,
      )
      for (const [custom, wrong] of [
        [[{ fieldId: dealField.id, stageId: null }], 'custom.0.fieldId'],
        [[rule, { fieldId: randomUUID(), stageId: null }], 'custom.1.fieldId'],
        [[rule, { ...rule, stageId: null }], 'custom.1.fieldId'],
        [[{ fieldId: ofContact.id }], 'custom.0.stageId'],
        ['ні', 'custom'],
      ] as const) {
        const res = await call('PUT', path, { rules: [], custom })
        expect(problemFields(await json(res, 400), 400)).toMatchObject({
          code: 'INVALID_INPUT',
          details: { path: wrong },
        })
      }
      expect(await json(call('PUT', path, { rules: [amount], custom: [] }))).toEqual({
        rules: [amount],
        custom: [],
        hiddenStages: [],
      })
    })
  })

  it('своё поле окончательно удаляют, пока сохраняется настройка: она сохранена, правила на нём нет', async () => {
    const field = await ownField('contact')
    const at = await place(field, 'labels')
    const now = new Date()
    await h.owner
      .updateTable('field_definition')
      .set({ archived_at: now, purge_requested_at: now })
      .where('id', '=', field.id)
      .execute()
    const rules = [{ field: 'amount', stageId: null }]
    let pending: Promise<Response> | undefined
    // Удаление поля ещё не закончено, когда начинается сохранение: оно должно его дождаться.
    await h.owner.transaction().execute(async (trx) => {
      await trx.deleteFrom('field_definition').where('id', '=', field.id).execute()
      pending = call('PUT', `/pipelines/${at.id}/required-fields`, { rules, custom: [] })
      await untilLockWait()
    })
    expect(await json(pending as Promise<Response>)).toEqual({
      rules,
      custom: [],
      hiddenStages: [],
    })
  })

  describe('поля, на которых стоят правила, переставляют в тот же миг', () => {
    const rules = [{ field: 'amount' as const, stageId: null }]
    /** Записи журнала действий о настройке воронки. */
    async function audits(id: string) {
      const rows = await h.owner
        .selectFrom('audit_log')
        .select('action')
        .where('entity_id', '=', id)
        .execute()
      return rows.length
    }

    it('взаимная блокировка: сохранение повторено и записано один раз', async () => {
      const fields = [await ownField('contact'), await ownField('contact')]
      const at = await place(...fields)
      expect(await audits(at.id)).toBe(1)
      const [first, last] = fields.map(({ id }) => id).sort() as [string, string]
      const path = `/pipelines/${at.id}/required-fields`
      const hold = (trx: typeof h.owner, id: string) =>
        trx.selectFrom('field_definition').select('id').where('id', '=', id).forUpdate().execute()
      let pending: Promise<Response> | undefined
      // Перестановка взяла поля в обратном порядке. Блокировку замечает сохранение, а не она.
      await h.owner.transaction().execute(async (trx) => {
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await hold(trx, last)
        pending = call('PUT', path, { rules })
        await untilLockWait()
        await hold(trx, first)
      })
      const saved = await json<PipelineRequiredFields>(pending as Promise<Response>)
      expect(saved.rules).toEqual(rules)
      expect(saved.custom.map((rule) => rule.fieldId).sort()).toEqual([first, last])
      expect(await json(call('GET', path))).toEqual(saved)
      expect(await audits(at.id)).toBe(2)
    })

    it('блокировка на каждой попытке: 503, прежние правила на месте', async () => {
      const at = await place('labels')
      const path = `/pipelines/${at.id}/required-fields`
      const before = await json(call('GET', path))
      const res = await deadlockOn(h.owner, 'system_field_required_stage', () =>
        call('PUT', path, { rules }),
      )
      expect(await json(res, 503)).toMatchObject({ code: 'RECORDS_BUSY' })
      expect(await json(call('GET', path))).toEqual(before)
      expect(await audits(at.id)).toBe(1)
    })
  })

  // Тикет crm-deals/35: окно «Нова угода» ставит выбранную организацию и новому контакту.
  describe('новая сделка с новым контактом: организация контакта', () => {
    const create = (at: Place, body: Json, headers: Record<string, string> = {}) =>
      admin.call(ops.app, 'POST', '/v1/deals', {
        project,
        headers,
        body: { title: 'Нова', pipelineId: at.id, stageId: at.stages[1], ...body },
      })
    /** Организации контактов с этим именем. */
    const named = async (firstName: string) =>
      (
        await h.owner
          .selectFrom('contact')
          .select('organization_id')
          .where('first_name', '=', firstName)
          .execute()
      ).map((row) => row.organization_id)
    const newName = () => `Новий ${++counter}`

    it('этап требует организацию контакта: с ней сделка создана, с одной организацией сделки — нет', async () => {
      const at = await place('contactOrganizationId')
      const firm = await organization()
      const [alone, both] = [newName(), newName()]
      // Прежний запрос: организация сделки контакту сама не достаётся.
      await refused(create(at, { contact: { firstName: alone }, organizationId: firm }), [
        can('contactOrganizationId'),
      ])
      expect(await named(alone)).toEqual([])
      const created = await json<DealView>(
        create(at, {
          contact: { firstName: both, organizationId: firm },
          organizationId: firm,
        }),
        201,
      )
      expect(created).toMatchObject({ stageId: at.stages[1], organizationId: firm })
      expect(await named(both)).toEqual([firm])
    })

    it('ключ API: организация сделки новому контакту не ставится, пока её не назвали у контакта', async () => {
      const at = await place()
      const firm = await organization()
      const key = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      const send = (contact: Json) =>
        as(key)('POST', '/deals', {
          title: 'Нова',
          pipelineId: at.id,
          stageId: at.stages[1],
          organizationId: firm,
          contact,
        })
      const [before, after] = [newName(), newName()]
      await json(send({ firstName: before }), 201)
      await json(send({ firstName: after, organizationId: firm }), 201)
      expect([await named(before), await named(after)]).toEqual([[null], [firm]])
    })

    it('имеющемуся контакту организация сделки не ставится', async () => {
      const at = await place()
      const [person, firm] = [await contact(), await organization()]
      await json(create(at, { contactId: person, organizationId: firm }), 201)
      expect(await json(call('GET', `/contacts/${person}`))).toMatchObject({
        organizationId: null,
      })
    })

    it('организация в корзине или другого проекта — 404, не создано ничего', async () => {
      const at = await place()
      const trashed = await organization()
      await json(call('DELETE', `/organizations/${trashed}`), 204)
      const foreign = await foreignOrganization()
      for (const organizationId of [trashed, foreign]) {
        const firstName = newName()
        const body = await json<{ code: string }>(
          create(at, { contact: { firstName, organizationId } }),
          404,
        )
        expect(body.code).toBe('ORGANIZATION_NOT_FOUND')
        expect(await named(firstName)).toEqual([])
      }
      const deals = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('pipeline_id', '=', at.id)
        .execute()
      expect(deals).toEqual([])
    })

    it('повтор с тем же Idempotency-Key: одна сделка и один контакт с организацией', async () => {
      const at = await place('contactOrganizationId')
      const firm = await organization()
      const firstName = newName()
      const headers = { 'Idempotency-Key': randomUUID() }
      const body = { contact: { firstName, organizationId: firm }, organizationId: firm }
      const first = await json<DealView>(create(at, body, headers), 201)
      const again = await json<DealView>(create(at, body, headers), 201)
      expect(again.id).toBe(first.id)
      expect(await named(firstName)).toEqual([firm])
    })
  })

  const FIELDS = ['amount', 'expectedCloseDate', 'organizationId', 'ownerId', 'labels'] as const

  /** Что из заполняемого записано у сделки. */
  const read = async (id: string) => {
    const row = await h.owner
      .selectFrom('deal')
      .select([
        'pipeline_id',
        'stage_id',
        'amount',
        'currency',
        'organization_id',
        'owner_id',
        sql<string | null>`expected_close_date::text`.as('expected_close_date'),
      ])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const labels = await h.owner
      .selectFrom('deal_label_link')
      .select('label_id')
      .where('deal_id', '=', id)
      .execute()
    return { ...row, labels: labels.map((row) => row.label_id) }
  }

  describe('массовый перенос заполняет пустое', () => {
    async function scene() {
      const [from, at] = [await place(), await place(...FIELDS)]
      const fill = {
        amount: 700.5,
        currency: 'UAH',
        expectedCloseDate: '2027-01-15',
        organizationId: await organization(),
        ownerId: admin.id,
        labels: [label],
      }
      const params = { pipelineId: at.id, stageId: at.stages[1], fill }
      return { from, at, fill, params }
    }

    it('пустые получают значения, заполненные не меняются; отмена возвращает этап и пустоту', async () => {
      const { from, at, fill, params } = await scene()
      const colleague = await member(() => {})
      const own = await createLabel()
      const empty = await deal(from)
      const full = await deal(from, {
        amount: 5,
        currency: 'EUR',
        expected_close_date: '2026-12-31',
        organization_id: await organization(),
        owner_id: colleague.id,
      })
      await json(toStage(full, from.stages[1], { labels: [own] }))
      const half = await deal(from, { amount: 9, currency: 'USD' })
      const ids = [empty, full, half]
      const before = await Promise.all(ids.map(read))
      const job = await ops.bulk(admin, 'deals.move', ids, params)
      expect(job.errors).toEqual([])
      const placed = { pipeline_id: at.id, stage_id: at.stages[1] }
      const filled = {
        ...placed,
        amount: '700.50',
        currency: 'UAH',
        expected_close_date: '2027-01-15',
        organization_id: fill.organizationId,
        owner_id: admin.id,
        labels: [label],
      }
      expect(await read(empty)).toEqual(filled)
      expect(await read(full)).toEqual({ ...before[1], ...placed })
      // Валюта заполненной суммы — её же, а не операции.
      expect(await read(half)).toEqual({ ...filled, amount: '9.00', currency: 'USD' })

      const undone = await ops.undo(admin, job.id)
      expect(undone.counts.records).toEqual({ reverted: 3, skipped: 0 })
      expect(await Promise.all(ids.map(read))).toEqual(before)
      // Поля снова пустые: этап их опять требует.
      const again = call('POST', `/deals/${empty}/move`, {
        pipelineId: at.id,
        stageId: at.stages[1],
      })
      await refused(again, FIELDS.map(can))
    })

    it('не введённое поле: сделки без него остаются на месте с кодом поля, введённое у них не записано', async () => {
      const { from, at, params } = await scene()
      const { amount: _amount, currency: _currency, labels: _labels, ...rest } = params.fill
      const empty = await deal(from)
      const known = await deal(from, { amount: 3 })
      await json(toStage(known, from.stages[1], { labels: [label] }))
      const job = await ops.bulk(admin, 'deals.move', [empty, known], { ...params, fill: rest })
      expect(job.errors).toMatchObject([{ recordId: empty, code: 'STAGE_REQUIREMENTS_MISSING' }])
      expect(job.errors[0]?.message).toContain('amount, labels')
      expect(await read(empty)).toMatchObject({
        stage_id: from.stages[0],
        organization_id: null,
        owner_id: null,
        expected_close_date: null,
      })
      expect(await read(known)).toMatchObject({ stage_id: at.stages[1], owner_id: admin.id })
    })

    it('сделка со строками товаров: ни суммы, ни валюты; сумма обязательна — остаётся, в журнале `amount`', async () => {
      const { from, at, fill, params } = await scene()
      const product = await h.owner
        .insertInto('product')
        .values({ project_id: project, name: `Товар ${++counter}` })
        .returning('id')
        .executeTakeFirstOrThrow()
      const withLine = async (currency: string) => {
        const id = await deal(from, { currency })
        const line = { productId: product.id, quantity: 1, unitPrice: 100 }
        await json(call('POST', `/deals/${id}/products`, line), 201)
        return id
      }
      const pricesOf = async (id: string) =>
        (
          await h.owner
            .selectFrom('deal_product')
            .select('unit_price')
            .where('deal_id', '=', id)
            .execute()
        ).map((row) => Number(row.unit_price))
      const [other, same] = [await withLine('EUR'), await withLine('UAH')]
      const plain = await deal(from)
      const before = await Promise.all([other, same].map(read))

      const job = await ops.bulk(admin, 'deals.move', [other, same, plain], params)
      const refusal = { code: 'STAGE_REQUIREMENTS_MISSING' }
      expect(job.errors).toHaveLength(2)
      expect(job.errors).toEqual(
        expect.arrayContaining(
          [other, same].map((recordId) => expect.objectContaining({ recordId, ...refusal })),
        ),
      )
      for (const error of job.errors) {
        expect(error.message).toContain(': amount')
        expect(error.message).not.toContain('amount,')
      }
      // Не записано ничего: этап, сумма, валюта, цены строк и прочие поля — прежние.
      expect(await Promise.all([other, same].map(read))).toEqual(before)
      expect(await Promise.all([other, same].map(pricesOf))).toEqual([[100], [100]])
      expect(await read(plain)).toMatchObject({
        stage_id: at.stages[1],
        amount: '700.50',
        currency: 'UAH',
      })

      // Этап суммы не требует: сделка переезжает, прочее заполнено, сумма и валюта — прежние.
      const free = await place()
      const moved = await ops.bulk(admin, 'deals.move', [other], {
        pipelineId: free.id,
        stageId: free.stages[1],
        fill,
      })
      expect(moved.errors).toEqual([])
      expect(await read(other)).toMatchObject({
        stage_id: free.stages[1],
        amount: '0.00',
        currency: 'EUR',
        organization_id: fill.organizationId,
        labels: [label],
      })
      expect(await pricesOf(other)).toEqual([100])
    })

    it('чужой ответственный без «передачи сделок» — отказ только сделкам очереди; себя ставит каждый', async () => {
      const user = await member((permissions) => without(permissions.standalone, 'transfer_deals'))
      const [from, at] = [await place(), await place('ownerId')]
      const queue = await deal(from)
      const mine = await deal(from, { owner_id: user.id })
      const move = (ids: string[], ownerId: string) =>
        ops.bulk(user, 'deals.move', ids, {
          pipelineId: at.id,
          stageId: at.stages[1],
          fill: { ownerId },
        })
      const denied = await move([queue, mine], admin.id)
      expect(denied.errors).toMatchObject([{ recordId: queue, code: 'PERMISSION_DENIED' }])
      expect(await read(queue)).toMatchObject({ owner_id: null, stage_id: from.stages[0] })
      expect(await read(mine)).toMatchObject({ owner_id: user.id, stage_id: at.stages[1] })

      const taken = await move([queue], user.id)
      expect(taken.errors).toEqual([])
      expect((await read(queue)).owner_id).toBe(user.id)
      // Взял сам этой операцией — сам и вернёт в очередь.
      const undone = await ops.undo(user, taken.id)
      expect(undone.counts.records).toEqual({ reverted: 1, skipped: 0 })
      expect(await read(queue)).toMatchObject({ owner_id: null, stage_id: from.stages[0] })
    })

    it('поставил ответственным другого, а «передачи сделок» больше нет: отмена сделку не трогает', async () => {
      const user = await member(() => {})
      const [from, at] = [await place(), await place('ownerId')]
      const queue = await deal(from)
      const job = await ops.bulk(user, 'deals.move', [queue], {
        pipelineId: at.id,
        stageId: at.stages[1],
        fill: { ownerId: admin.id },
      })
      expect(job.errors).toEqual([])
      const permissions = fullPermissions()
      without(permissions.standalone, 'transfer_deals')
      const { role_id } = await h.owner
        .selectFrom('project_member')
        .select('role_id')
        .where('user_id', '=', user.id)
        .executeTakeFirstOrThrow()
      await h.owner
        .updateTable('role')
        .set({ permissions: JSON.stringify(permissions) })
        .where('id', '=', role_id)
        .execute()
      const undone = await ops.undo(user, job.id)
      expect(undone.counts.records).toEqual({ reverted: 0, skipped: 1 })
      expect(await read(queue)).toMatchObject({ owner_id: admin.id, stage_id: at.stages[1] })
    })

    it('отказ до запуска: организация, метка и поле, которых нельзя', async () => {
      const { from, params } = await scene()
      const id = await deal(from)
      const blind = await member((permissions) => {
        permissions.actions.organizations = []
      })
      const reason = (fill: unknown, who: SignedInUser = admin) =>
        json<{ code: string; detail: string; details: { code: string } }>(
          ops.launch(who, 'deals.move', [id], { ...params, fill }),
          400,
        )
      const closed = await reason({ organizationId: params.fill.organizationId }, blind)
      const missing = await reason({ organizationId: randomUUID() })
      expect([closed.detail, closed.details]).toEqual([missing.detail, missing.details])
      expect(closed.details).toMatchObject({ code: 'ORGANIZATION_NOT_FOUND' })
      for (const [fill, path] of [
        [{ amount: 5 }, 'fill.currency'],
        [{ currency: 'EUR' }, 'fill.amount'],
        [{ amount: null, currency: 'EUR' }, 'fill.amount'],
        [{ ownerId: null }, 'fill.ownerId'],
        [{ contactPhone: '+380501112233' }, 'fill.contactPhone'],
        [{ participants: [{ contactId: friend }] }, 'fill.participants'],
        [{ products: [] }, 'fill.products'],
        [[], 'fill'],
      ] as const) {
        const body = await reason(fill)
        expect(body.details.code, path).toBe('INVALID_DEAL')
        expect(body.detail).toContain(path)
      }
      expect((await reason({ labels: [randomUUID()] })).details).toMatchObject({
        code: 'LABEL_NOT_FOUND',
      })
      expect(await stageOf(id)).toBe(from.stages[0])
    })

    it('порция откатилась и повторена: значения записаны один раз', async () => {
      const { from, at, params } = await scene()
      const ids = [await deal(from), await deal(from), await deal(from), await deal(from)]
      const victim = ids[3]
      const original = ops.actions.get('deals.move') as BulkAction
      let failed = false
      const flaky: BulkActionRegistry = new Map([
        ...ops.actions,
        [
          'deals.move',
          {
            ...original,
            async apply(trx, id, ctx) {
              await original.apply(trx, id, ctx)
              if (id === victim && !failed) {
                failed = true
                throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
              }
            },
          } satisfies BulkAction,
        ],
      ])
      const job = await json<BulkJobSummary>(ops.launch(admin, 'deals.move', ids, params), 202)
      const options = { batchSize: 2 }
      const stop = { ...options, signal: AbortSignal.abort() }
      await expect(ops.run(job.id, stop, flaky)).rejects.toThrow('остановлен')
      await expect(ops.run(job.id, options, flaky)).rejects.toThrow('deadlock')
      await ops.run(job.id, options, flaky)
      await ops.run(job.id, options, flaky)
      expect(await ops.details(admin, job.id)).toMatchObject({
        status: 'done',
        processed: 4,
        failed: 0,
      })
      for (const id of ids) {
        expect(await read(id)).toMatchObject({ stage_id: at.stages[1], labels: [label] })
        expect(await historyOf(id)).toEqual(
          [
            'amount',
            'currency',
            'expectedCloseDate',
            'labels',
            'organizationId',
            'ownerId',
            'pipelineId',
            'stageId',
          ].sort(),
        )
      }
    })

    it('сделку перевели дальше после операции: отмена её не трогает — ни этапа, ни заполненного', async () => {
      const { from, at, fill, params } = await scene()
      const id = await deal(from)
      const job = await ops.bulk(admin, 'deals.move', [id], params)
      await json(toStage(id, at.stages[2]))
      const undone = await ops.undo(admin, job.id)
      expect(undone.counts.records).toEqual({ reverted: 0, skipped: 1 })
      expect(await read(id)).toMatchObject({
        pipeline_id: at.id,
        stage_id: at.stages[2],
        amount: '700.50',
        organization_id: fill.organizationId,
        owner_id: admin.id,
        labels: [label],
      })
    })
  })

  // Тикет crm-deals/35: то же заполнение у смены этапа и у выигрыша.
  describe('массовая смена этапа и массовый выигрыш заполняют пустое', () => {
    const REFUSED = 'STAGE_REQUIREMENTS_MISSING'

    /** Своё поле сделки, обязательное по правилам `stages`. */
    async function dealField(stages: { pipelineId: string; stageId: string | null }[]) {
      const n = ++counter
      const group = await json<{ id: string }>(
        call('POST', '/field-groups', { entity: 'deal', nameUk: `Група ${n}` }),
        201,
      )
      const code = `deal_${n}`
      await json(
        call('POST', '/fields', {
          groupId: group.id,
          type: 'text',
          code,
          nameUk: `Поле ${n}`,
          required: { mode: 'stages', stages },
        }),
        201,
      )
      return code
    }

    /** Статус и свои поля сделки. */
    const rest = (id: string) =>
      h.owner
        .selectFrom('deal')
        .select(['status', 'won_at', 'custom'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    const all = async (id: string) => ({ ...(await read(id)), ...(await rest(id)) })

    async function values() {
      return {
        amount: 700.5,
        currency: 'UAH',
        expectedCloseDate: '2027-01-15',
        organizationId: await organization(),
        ownerId: admin.id,
        labels: [label],
      }
    }

    /** Сделка со строкой товара; сумма пустая. */
    async function withProduct(at: Place): Promise<string> {
      const product = await h.owner
        .insertInto('product')
        .values({ project_id: project, name: `Товар ${++counter}` })
        .returning('id')
        .executeTakeFirstOrThrow()
      const id = await deal(at, { currency: 'EUR' })
      const line = { productId: product.id, quantity: 1, unitPrice: 100 }
      await json(call('POST', `/deals/${id}/products`, line), 201)
      return id
    }

    it('смена этапа: пустые получают значения, заполненные не меняются; отмена возвращает всё', async () => {
      const at = await place(...FIELDS)
      const code = await dealField([{ pipelineId: at.id, stageId: at.stages[1] }])
      const fill = await values()
      const colleague = await member(() => {})
      const empty = await deal(at)
      const full = await deal(at, {
        amount: 5,
        currency: 'EUR',
        expected_close_date: '2026-12-31',
        organization_id: await organization(),
        owner_id: colleague.id,
      })
      await json(call('PATCH', `/deals/${full}`, { custom: { [code]: 'своё' } }))
      const own = await createLabel()
      await json(call('PUT', `/deals/${full}/labels/${own}`))
      const ids = [empty, full]
      const before = await Promise.all(ids.map(all))
      const job = await ops.bulk(admin, 'deals.stage', ids, {
        stageId: at.stages[1],
        custom: { [code]: 'общее' },
        fill,
      })
      expect(job.errors).toEqual([])
      expect(await all(empty)).toMatchObject({
        stage_id: at.stages[1],
        amount: '700.50',
        currency: 'UAH',
        expected_close_date: '2027-01-15',
        organization_id: fill.organizationId,
        owner_id: admin.id,
        labels: [label],
        custom: { [code]: 'общее' },
      })
      expect(await all(full)).toEqual({ ...before[1], stage_id: at.stages[1] })

      const undone = await ops.undo(admin, job.id)
      expect(undone.counts.records).toEqual({ reverted: 2, skipped: 0 })
      expect(await Promise.all(ids.map(all))).toEqual(before)
    })

    it('смена этапа: без `fill` — как раньше; не введённое поле называет журнал, введённое не записано', async () => {
      const at = await place('ownerId', 'labels')
      const [ready, empty] = [await deal(at, { owner_id: admin.id }), await deal(at)]
      await json(call('PUT', `/deals/${ready}/labels/${label}`))
      for (const params of [{}, { fill: { ownerId: admin.id } }]) {
        const job = await ops.bulk(admin, 'deals.stage', [ready, empty], {
          stageId: at.stages[1],
          ...params,
        })
        expect(job.errors).toMatchObject([{ recordId: empty, code: REFUSED }])
        expect(job.errors[0]?.message).toContain(
          'fill' in params ? 'этапа: labels' : 'этапа: ownerId, labels',
        )
        expect(await stageOf(ready)).toBe(at.stages[1])
        expect(await read(empty)).toMatchObject({ stage_id: at.stages[0], owner_id: null })
      }
    })

    it('сделка со строками товаров: сумма и валюта прежние — и у смены этапа, и у выигрыша', async () => {
      const at = await place('amount')
      const id = await withProduct(at)
      const before = await all(id)
      const fill = { amount: 700, currency: 'UAH' }
      for (const [action, params] of [
        ['deals.stage', { stageId: at.stages[1], fill }],
        ['deals.win', { fill }],
      ] as const) {
        const job = await ops.bulk(admin, action, [id], params)
        expect(job.errors, action).toMatchObject([{ recordId: id, code: REFUSED }])
        expect(job.errors[0]?.message).toContain('amount')
        expect(await all(id)).toEqual(before)
      }
    })

    it('сделка уже на этом этапе получает пустое; этап другой воронки — прежний отказ, не записано ничего', async () => {
      const [at, other] = [await place('ownerId'), await place('ownerId')]
      const [here, there] = [await deal(at), await deal(other)]
      await h.owner
        .updateTable('deal')
        .set({ stage_id: at.stages[1] })
        .where('id', '=', here)
        .execute()
      const job = await ops.bulk(admin, 'deals.stage', [here, there], {
        stageId: at.stages[1],
        fill: { ownerId: admin.id },
      })
      expect(job.errors).toMatchObject([{ recordId: there, code: 'STAGE_NOT_IN_PIPELINE' }])
      expect((await read(here)).owner_id).toBe(admin.id)
      expect(await read(there)).toMatchObject({ stage_id: other.stages[0], owner_id: null })
    })

    it('выигрыш: сделки разных воронок и этапов — каждой только то, чего требует её воронка', async () => {
      const [first, second] = [await place(), await place()]
      const code = await dealField([{ pipelineId: second.id, stageId: null }])
      await setRules(first, [
        { on: 'amount', stageId: first.stages[1] },
        { on: 'labels', stageId: null },
      ])
      await setRules(second, [{ on: 'expectedCloseDate', stageId: second.stages[2] }])
      const fill = await values()
      const [one, two] = [await deal(first), await deal(second)]
      const paid = await deal(first, { amount: 5, currency: 'EUR' })
      await json(toStage(two, second.stages[1]))
      const ids = [one, two, paid]
      const before = await Promise.all(ids.map(all))

      const job = await ops.bulk(admin, 'deals.win', ids, { custom: { [code]: 'Договір 1' }, fill })
      expect(job.errors).toEqual([])
      const won = { status: 'won', won_at: expect.any(Date) }
      expect(await all(one)).toEqual({
        ...before[0],
        ...won,
        amount: '700.50',
        currency: 'UAH',
        labels: [label],
      })
      expect(await all(two)).toEqual({
        ...before[1],
        ...won,
        expected_close_date: '2027-01-15',
        custom: { [code]: 'Договір 1' },
      })
      expect(await all(paid)).toEqual({ ...before[2], ...won, labels: [label] })

      const undone = await ops.undo(admin, job.id)
      expect(undone.counts.records).toEqual({ reverted: 3, skipped: 0 })
      expect(await Promise.all(ids.map(all))).toEqual(before)
    })

    it('выигрыш без `fill` — как раньше; уже выигранная сделка получает пустое, не теряя даты', async () => {
      const at = await place()
      const [plain, open] = [await deal(at), await deal(at)]
      expect((await ops.bulk(admin, 'deals.win', [plain], {})).errors).toEqual([])
      const { won_at } = await rest(plain)
      await setRules(at, [{ on: 'ownerId', stageId: null }])
      const refusal = await ops.bulk(admin, 'deals.win', [plain, open], {})
      expect(refusal.errors).toMatchObject([{ recordId: open, code: REFUSED }])
      const job = await ops.bulk(admin, 'deals.win', [plain, open], { fill: { ownerId: admin.id } })
      expect(job.errors).toEqual([])
      expect(await all(plain)).toMatchObject({ status: 'won', won_at, owner_id: admin.id })
      expect(await all(open)).toMatchObject({ status: 'won', owner_id: admin.id })
    })

    it('чужой ответственный без «передачи сделок» — отказ сделке очереди; себя ставит каждый', async () => {
      const user = await member((permissions) => without(permissions.standalone, 'transfer_deals'))
      const at = await place('ownerId')
      for (const [action, params] of [
        ['deals.stage', { stageId: at.stages[1] }],
        ['deals.win', {}],
      ] as const) {
        const queue = await deal(at)
        const denied = await ops.bulk(user, action, [queue], {
          ...params,
          fill: { ownerId: admin.id },
        })
        expect(denied.errors, action).toMatchObject([
          { recordId: queue, code: 'PERMISSION_DENIED' },
        ])
        expect(await all(queue)).toMatchObject({ owner_id: null, status: 'open' })
        expect(await stageOf(queue)).toBe(at.stages[0])
        const taken = await ops.bulk(user, action, [queue], {
          ...params,
          fill: { ownerId: user.id },
        })
        expect(taken.errors, action).toEqual([])
        expect((await read(queue)).owner_id).toBe(user.id)
      }
    })

    it('отказ до запуска: организация скрытая, из корзины и чужая — как несуществующая; очистить поле нельзя', async () => {
      const at = await place()
      const code = await dealField([{ pipelineId: at.id, stageId: null }])
      const id = await deal(at)
      const blind = await member((permissions) => {
        permissions.actions.organizations = []
      })
      const [firm, trashed] = [await organization(), await organization()]
      await json(call('DELETE', `/organizations/${trashed}`), 204)
      const foreign = await foreignOrganization()
      for (const [action, params] of [
        ['deals.stage', { stageId: at.stages[1] }],
        ['deals.win', {}],
      ] as const) {
        const reason = async (extra: Json, who: SignedInUser = admin) =>
          (
            await json<{ details: { code: string } }>(
              ops.launch(who, action, [id], { ...params, ...extra }),
              400,
            )
          ).details.code
        const chosen = (organizationId: string) => ({ fill: { organizationId } })
        expect(await reason(chosen(firm), blind), action).toBe('ORGANIZATION_NOT_FOUND')
        for (const gone of [trashed, foreign, randomUUID()]) {
          expect(await reason(chosen(gone)), action).toBe('ORGANIZATION_NOT_FOUND')
        }
        expect(await reason({ fill: { labels: [randomUUID()] } }), action).toBe('LABEL_NOT_FOUND')
        expect(await reason({ custom: { [code]: null } }), action).toBe('INVALID_DEAL')
        expect(await reason({ fill: { contactPhone: '+380000000000' } }), action).toBe(
          'INVALID_DEAL',
        )
      }
      expect(await all(id)).toMatchObject({ stage_id: at.stages[0], status: 'open' })
    })

    it('после операции сделку передвинули или открыли: отмена не трогает ни её места, ни заполненного', async () => {
      const at = await place('ownerId', 'labels')
      const fill = { ownerId: admin.id, labels: [label] }
      const [staged, won] = [await deal(at), await deal(at)]
      const stage = await ops.bulk(admin, 'deals.stage', [staged], { stageId: at.stages[1], fill })
      const win = await ops.bulk(admin, 'deals.win', [won], { fill })
      expect([...stage.errors, ...win.errors]).toEqual([])
      await json(toStage(staged, at.stages[2]))
      await json(call('POST', `/deals/${won}/reopen`))
      for (const [job, id, stageId] of [
        [stage, staged, at.stages[2]],
        [win, won, at.stages[0]],
      ] as const) {
        const undone = await ops.undo(admin, job.id)
        expect(undone.counts.records).toEqual({ reverted: 0, skipped: 1 })
        expect(await all(id)).toMatchObject({
          stage_id: stageId,
          status: 'open',
          owner_id: admin.id,
          labels: [label],
        })
      }
    })

    it('ответственный сделкам очереди: задачи остаются у своих людей, уведомлений о них нет', async () => {
      const at = await place('ownerId')
      const [author, recipient] = [await member(() => {}), await member(() => {})]
      const type = await h.owner
        .insertInto('task_type')
        .values({ project_id: project, name: 'Дзвінок (тест)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
      for (const [action, params] of [
        ['deals.move', { pipelineId: at.id, stageId: at.stages[1] }],
        ['deals.stage', { stageId: at.stages[1] }],
        ['deals.win', {}],
      ] as const) {
        const ids = [await deal(at), await deal(at)]
        await h.owner
          .insertInto('task')
          .values(
            ids.map((id) => ({
              project_id: project,
              type_id: type.id,
              subject: `Задача ${++counter}`,
              start_date: '2026-12-28',
              end_date: '2026-12-28',
              owner_id: author.id,
              deal_id: id,
              created_by: author.id,
            })),
          )
          .execute()
        const fill = { ownerId: recipient.id }
        const job = await ops.bulk(admin, action, ids, { ...params, fill })
        expect(job.errors, action).toEqual([])
        const owners = await Promise.all(ids.map(async (id) => (await read(id)).owner_id))
        expect(owners, action).toEqual([recipient.id, recipient.id])
        const tasks = await h.owner
          .selectFrom('task')
          .select('owner_id')
          .where('deal_id', 'in', ids)
          .execute()
        expect(tasks, action).toEqual([{ owner_id: author.id }, { owner_id: author.id }])
      }
      const notices = await h.owner
        .selectFrom('notification')
        .select('kind')
        .where('user_id', '=', recipient.id)
        .execute()
      expect(notices).toEqual([])
    })

    describe('после операции сменили этап, воронку или статус: отмена оставляет заполненное', () => {
      interface Later {
        name: string
        action: 'deals.move' | 'deals.stage' | 'deals.win'
        /** Как сделка стояла до операции; нет — открыта в чужой воронке (перенос) или на первом этапе. */
        before?: (at: Place) => { stage_id?: string; status?: string; won_at?: Date }
        later: (id: string, at: Place, other: Place) => Promise<Response>
        /** Что отмена вернула из того, что записала сама операция; пусто — ничего. */
        returned: string[]
        left: (at: Place, other: Place) => Json
      }
      const win = (id: string) => call('POST', `/deals/${id}/win`)
      const cases: Later[] = [
        {
          name: 'выиграли, потом сменили этап',
          action: 'deals.win',
          later: (id, at) => toStage(id, at.stages[1]),
          returned: ['status', 'wonAt'],
          left: (at) => ({ stage_id: at.stages[1], status: 'open' }),
        },
        {
          name: 'выиграли, потом перенесли в другую воронку',
          action: 'deals.win',
          later: (id, _at, other) => call('POST', `/deals/${id}/move`, { pipelineId: other.id }),
          returned: ['status', 'wonAt'],
          left: (_at, other) => ({ pipeline_id: other.id, status: 'open' }),
        },
        {
          name: 'сменили этап, потом выиграли',
          action: 'deals.stage',
          later: win,
          returned: ['stageId'],
          left: (at) => ({ stage_id: at.stages[0], status: 'won' }),
        },
        {
          name: 'перенесли, потом выиграли',
          action: 'deals.move',
          later: win,
          returned: ['pipelineId', 'stageId'],
          left: (_at, other) => ({ pipeline_id: other.id, status: 'won' }),
        },
        {
          name: 'сделка уже стояла на этапе, потом её передвинули',
          action: 'deals.stage',
          before: (at) => ({ stage_id: at.stages[1] }),
          later: (id, at) => toStage(id, at.stages[2]),
          returned: [],
          left: (at) => ({ stage_id: at.stages[2], status: 'open' }),
        },
        {
          name: 'сделка уже была выиграна, потом её открыли',
          action: 'deals.win',
          before: () => ({ status: 'won', won_at: new Date() }),
          later: (id) => call('POST', `/deals/${id}/reopen`),
          returned: [],
          left: (at) => ({ stage_id: at.stages[0], status: 'open' }),
        },
        {
          name: 'сделка уже стояла там, куда переносили, потом её выиграли',
          action: 'deals.move',
          before: (at) => ({ stage_id: at.stages[1] }),
          later: win,
          returned: [],
          left: (at) => ({ stage_id: at.stages[1], status: 'won' }),
        },
      ]

      it.each(cases)('$name', async ({ action, before, later, returned, left }) => {
        const [at, other] = [await place('amount', 'ownerId', 'labels'), await place()]
        const id = await deal(action === 'deals.move' && !before ? other : at)
        if (before) {
          await h.owner.updateTable('deal').set(before(at)).where('id', '=', id).execute()
        }
        const target = { pipelineId: at.id, stageId: at.stages[1] }
        const job = await ops.bulk(admin, action, [id], {
          ...(action === 'deals.win' ? {} : target),
          fill: { amount: 700, currency: 'UAH', ownerId: admin.id, labels: [label] },
        })
        expect(job.errors).toEqual([])
        const filled = {
          amount: '700.00',
          currency: 'UAH',
          owner_id: admin.id,
          labels: [label],
        }
        expect(await all(id)).toMatchObject(filled)
        await json(later(id, at, other))
        const undone = await ops.undo(admin, job.id)
        const fields = (outcome: string) =>
          undone.items.flatMap((item) => (item.outcome === outcome ? [item.field] : [])).sort()
        expect(fields('reverted')).toEqual(returned)
        expect(fields('skipped')).toEqual(expect.arrayContaining(['amount', 'labels', 'ownerId']))
        expect(undone.items.find((item) => item.field === 'amount')).toMatchObject({
          reason: 'CHANGED_AFTER',
          laterEdit: { actorId: admin.id },
        })
        expect(await all(id)).toMatchObject({ ...filled, ...left(at, other) })
      })

      it('правка другого поля отмене не мешает: возвращается и этап, и пустота', async () => {
        const at = await place('labels')
        const id = await deal(at)
        const before = await all(id)
        const job = await ops.bulk(admin, 'deals.stage', [id], {
          stageId: at.stages[1],
          fill: { labels: [label] },
        })
        await json(call('PATCH', `/deals/${id}`, { title: 'Перейменована' }))
        const undone = await ops.undo(admin, job.id)
        expect(undone.counts.records).toEqual({ reverted: 1, skipped: 0 })
        expect(await all(id)).toEqual(before)
      })

      it('статус записала синхронизация, строки истории нет: выигрыш не возвращается, заполненное остаётся', async () => {
        const at = await place('ownerId', 'labels')
        const id = await deal(at)
        const fill = { ownerId: admin.id, labels: [label] }
        const job = await ops.bulk(admin, 'deals.win', [id], { fill })
        expect(job.errors).toEqual([])
        await h.owner
          .updateTable('deal')
          .set({ status: 'lost', won_at: null, lost_at: new Date() })
          .where('id', '=', id)
          .execute()
        const undone = await ops.undo(admin, job.id)
        expect(undone.counts.records).toEqual({ reverted: 0, skipped: 1 })
        expect(await all(id)).toMatchObject({
          status: 'lost',
          owner_id: admin.id,
          labels: [label],
        })
      })

      it('операции, которая ничего не заполняла, это не касается: сумма возвращается и после смены этапа, и после отмены выигрыша', async () => {
        const at = await place()
        const [moved, won] = [await deal(at), await deal(at)]
        const before = await Promise.all([moved, won].map(all))
        const amount = await ops.bulk(admin, 'deals.amount', [moved, won], {
          amount: 5,
          currency: 'EUR',
        })
        await json(toStage(moved, at.stages[1]))
        const winning = await ops.bulk(admin, 'deals.win', [won], {})
        expect([...amount.errors, ...winning.errors]).toEqual([])
        await ops.undo(admin, winning.id)
        const undone = await ops.undo(admin, amount.id)
        expect(undone.counts.records).toEqual({ reverted: 2, skipped: 0 })
        expect(await Promise.all([moved, won].map(all))).toEqual([
          { ...before[0], stage_id: at.stages[1] },
          before[1],
        ])
      })

      it('массовой смены ответственного это тоже не касается: прежний возвращается и после смены этапа', async () => {
        const at = await place()
        const id = await deal(at, { owner_id: (await member(() => {})).id })
        const before = await all(id)
        const job = await ops.bulk(admin, 'deals.assign', [id], { ownerId: admin.id })
        expect(job.errors).toEqual([])
        await json(toStage(id, at.stages[1]))
        const undone = await ops.undo(admin, job.id)
        expect(undone.counts.records).toEqual({ reverted: 1, skipped: 0 })
        expect(await all(id)).toEqual({ ...before, stage_id: at.stages[1] })
      })
    })
  })
})
