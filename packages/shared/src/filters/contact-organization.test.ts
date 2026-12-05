import { describe, expect, it } from 'vitest'
import type { CustomFilterField } from './custom.ts'
import { FILTER_FIELDS, parseFilter } from './index.ts'

// Условия по связанным записям в фильтрах контактов и организаций (тикет crm-filters/22): те же
// префиксы, что у фильтров сделок и задач, один уровень; пользовательские поля связанных записей —
// по каталогу с отметкой `via`. SQL — apps/api/src/filters/contact-organization.test.ts.

const UUID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const DEAL_BUDGET = {
  id: '11111111-1111-4111-8111-111111111111',
  code: 'budget',
  type: 'number',
  via: 'deal',
} as const
const ORG_SIZE = {
  id: '22222222-2222-4222-8222-222222222222',
  code: 'size',
  type: 'text',
  via: 'organization',
} as const
const CONTACT_CITY = {
  id: '33333333-3333-4333-8333-333333333333',
  code: 'city',
  type: 'text',
  via: 'contact',
} as const
const DEAL_SIGNED = {
  id: '44444444-4444-4444-8444-444444444444',
  code: 'signed',
  type: 'date',
  via: 'deal',
} as const
const CATALOG: CustomFilterField[] = [DEAL_BUDGET, ORG_SIZE, CONTACT_CITY, DEAL_SIGNED]

const fields = (entity: 'contacts' | 'organizations') => Object.keys(FILTER_FIELDS[entity])

describe('поля связанных записей контактов и организаций (crm-filters/22)', () => {
  it('у контактов — организация, сделки (поля самой сделки), задачи и товары', () => {
    const keys = fields('contacts')
    for (const field of [
      'name',
      'organization',
      'organization.name',
      'organization.address',
      'deal.stage',
      'deal.status',
      'deal.amount',
      'deal.owner',
      'deal.stageEntered',
      'deal.archived',
      'task.type',
      'task.done',
      'task.subject',
      'product',
      'product.name',
      'product.price',
      // Регистрации сделок (crm-filters/34) — исключение из одного уровня префикса.
      'deal.registration.form',
    ]) {
      expect(keys, field).toContain(field)
    }
    // Под `deal.` нет условий по задачам и товарам сделки, её контакту и организации; полей
    // людей у контакта нет.
    for (const field of [
      'deal.nextTask',
      'deal.taskCount',
      'deal.product',
      'deal.task.type',
      'deal.contact.name',
      'contact.name',
      'registration.form',
    ]) {
      expect(keys, field).not.toContain(field)
    }
  })

  it('у организаций — люди, сделки, задачи и товары; своей организации под префиксом нет', () => {
    const keys = fields('organizations')
    for (const field of [
      'name',
      'contact.name',
      'contact.language',
      'deal.status',
      'deal.wonAt',
      'task.done',
      'product',
      'product.quantity',
    ]) {
      expect(keys, field).toContain(field)
    }
    for (const field of ['organization.name', 'deal.organization.name', 'contact.deal.title']) {
      expect(keys, field).not.toContain(field)
    }
  })

  it('условия по связанным записям принимаются и приводятся к единому виду', () => {
    expect(
      parseFilter('contacts', {
        and: [
          { field: 'deal.stage', op: 'eq', value: UUID.toUpperCase() },
          { field: 'task.type', op: 'eq', value: UUID },
          { field: 'organization.name', op: 'contains', value: '  Альфа ' },
          { field: 'product', op: 'eq', value: UUID },
          { field: 'deal.owner', op: 'eq', value: 'me' },
          { field: 'deal.amount', op: 'gt', value: 1000 },
        ],
      }),
    ).toEqual({
      ok: true,
      filter: {
        and: [
          { field: 'deal.stage', op: 'eq', value: UUID },
          { field: 'task.type', op: 'eq', value: UUID },
          { field: 'organization.name', op: 'contains', value: 'Альфа' },
          { field: 'product', op: 'eq', value: UUID },
          { field: 'deal.owner', op: 'eq', value: 'me' },
          { field: 'deal.amount', op: 'gt', value: 1000 },
        ],
      },
    })
    expect(
      parseFilter('organizations', {
        and: [
          { field: 'contact.language', op: 'eq', value: 'uk' },
          { field: 'deal.status', op: 'eq', value: 'won' },
          { field: 'task.done', op: 'eq', value: true },
          { field: 'deal.wonAt', op: 'empty' },
        ],
      }),
    ).toMatchObject({ ok: true })
  })

  it('«час неактивності» — только у дат сделки (`deal.<поле>`, и пользовательских)', () => {
    for (const entity of ['contacts', 'organizations'] as const) {
      expect(
        parseFilter(
          entity,
          {
            and: [
              { field: 'deal.updatedAt', op: 'lt', value: { relative: 'rotting' } },
              { field: 'deal.custom.signed', op: 'lt', value: { relative: 'rotting' } },
            ],
          },
          CATALOG,
        ),
        entity,
      ).toMatchObject({ ok: true })
      for (const field of ['task.doneAt', 'product.createdAt', 'createdAt']) {
        expect(
          parseFilter(entity, { and: [{ field, op: 'lt', value: { relative: 'rotting' } }] }),
          `${entity}.${field}`,
        ).toMatchObject({ ok: false, error: { path: '.and.0.value.relative' } })
      }
    }
  })

  it('пользовательские поля связанных записей — по каталогу, к id; чужой префикс — 400', () => {
    expect(
      parseFilter(
        'contacts',
        {
          and: [
            { field: 'deal.custom.budget', op: 'gte', value: 1000 },
            { field: 'organization.custom.size', op: 'contains', value: 'вел' },
          ],
        },
        CATALOG,
      ),
    ).toEqual({
      ok: true,
      filter: {
        and: [
          { field: `deal.custom.${DEAL_BUDGET.id}`, op: 'gte', value: 1000 },
          { field: `organization.custom.${ORG_SIZE.id}`, op: 'contains', value: 'вел' },
        ],
      },
    })
    expect(
      parseFilter(
        'organizations',
        { and: [{ field: 'contact.custom.city', op: 'eq', value: 'Київ' }] },
        CATALOG,
      ),
    ).toEqual({
      ok: true,
      filter: { and: [{ field: `contact.custom.${CONTACT_CITY.id}`, op: 'eq', value: 'Київ' }] },
    })
    // Поля нет в каталоге (скрытая группа, неизвестный код) — unknownCustomField (API: 422).
    expect(
      parseFilter('contacts', { and: [{ field: 'deal.custom.hidden', op: 'empty' }] }, CATALOG),
    ).toMatchObject({ ok: false, error: { unknownCustomField: 'deal.custom.hidden' } })
    // Префикс, которого у фильтра нет: у контактов — `contact.`, у организаций — `organization.`.
    for (const [entity, field] of [
      ['contacts', 'contact.custom.city'],
      ['organizations', 'organization.custom.size'],
    ] as const) {
      const parsed = parseFilter(entity, { and: [{ field, op: 'not_empty' }] }, CATALOG)
      expect(parsed, field).toMatchObject({ ok: false, error: { path: '.and.0.field' } })
      expect(parsed.ok ? undefined : parsed.error.unknownCustomField).toBeUndefined()
    }
  })
})
