import { describe, expect, it } from 'vitest'
import type { CustomFilterField } from './custom.ts'
import { FILTER_FIELDS, type FilterFieldSpec, operatorsOf, parseFilter } from './index.ts'

// Фильтры задач (тикет crm-filters/17): сущность `tasks` языка условий — поля задачи, поля её
// сделки `deal.*`, любого контакта задачи `contact.*` и организации `organization.*`. SQL и охват —
// apps/api/src/filters/tasks.test.ts и apps/api/src/tasks/filter-id.test.ts.

const STAGE = '0f8fad5b-d9cb-469f-a165-70867728950e'
const TYPE = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const TEAM = '9b2f2b4e-6a55-4d0e-9d3c-1e1b0e2b7a11'

const fields: Record<string, FilterFieldSpec> = FILTER_FIELDS.tasks
const ops = (field: string) => {
  const spec = fields[field]
  if (!spec) throw new Error(`нет поля ${field}`)
  return operatorsOf(spec)
}

/** Каталог задач: поля сделки, контакта и организации задачи (своих полей у задачи нет). */
const CATALOG: CustomFilterField[] = [
  { id: '11111111-1111-4111-8111-111111111111', code: 'budget', type: 'number', via: 'deal' },
  { id: '22222222-2222-4222-8222-222222222222', code: 'city', type: 'text', via: 'contact' },
  {
    id: '33333333-3333-4333-8333-333333333333',
    code: 'segment',
    type: 'text',
    via: 'organization',
  },
  { id: '44444444-4444-4444-8444-444444444444', code: 'signed', type: 'date', via: 'deal' },
]

describe('фильтр задач: поля и операторы (crm-filters/17)', () => {
  it('поля задачи — тип, тема, ответственный, начало, конец, важность, занятость, выполнена, дата выполнения, результат, автор, создана, сделка, организация, люди', () => {
    for (const field of [
      'type',
      'subject',
      'owner',
      'startDate',
      'endDate',
      'priority',
      'busy',
      'done',
      'doneAt',
      'result',
      'createdBy',
      'createdAt',
      'deal',
      'organization',
      'contact',
    ]) {
      expect(fields[field], field).toBeDefined()
    }
    expect(ops('owner')).toEqual(['eq', 'neq', 'in', 'not_in', 'in_team'])
    expect(ops('done')).toEqual(['eq', 'neq'])
    expect(ops('busy')).toEqual(['eq', 'neq', 'in', 'not_in'])
    expect(ops('createdBy')).toContain('empty')
    // Задача может быть без даты (crm-tasks/16).
    for (const field of ['startDate', 'endDate']) {
      expect(ops(field), field).toEqual(expect.arrayContaining(['empty', 'not_empty']))
    }
  })

  it('поля сделки задачи — все поля самой сделки, без условий по задачам и вложенных префиксов', () => {
    for (const field of Object.keys(FILTER_FIELDS.deals)) {
      const own = !field.includes('.')
      const taskRelated =
        /^(nextTask|nextTaskDate|lastTaskDate|taskCount|doneTaskCount|openTaskCount)$/
      const expected = own && !taskRelated.test(field)
      expect(Object.hasOwn(fields, `deal.${field}`), `deal.${field}`).toBe(expected)
    }
    expect(ops('deal.stage')).toEqual(['eq', 'neq', 'in', 'not_in', 'first_in_pipeline', 'was'])
    // Контакт и организация — поля их списков, без их связанных записей (тикет crm-filters/22):
    // префиксы — один уровень.
    const own = (field: string) => !field.includes('.') && field !== 'product'
    for (const field of Object.keys(FILTER_FIELDS.contacts)) {
      expect(fields[`contact.${field}`], field).toEqual(
        own(field) ? (FILTER_FIELDS.contacts as Record<string, FilterFieldSpec>)[field] : undefined,
      )
    }
    for (const field of Object.keys(FILTER_FIELDS.organizations)) {
      expect(fields[`organization.${field}`], field).toEqual(
        own(field)
          ? (FILTER_FIELDS.organizations as Record<string, FilterFieldSpec>)[field]
          : undefined,
      )
    }
  })

  it('разбирает «Тип = Передзвонити І Угода: етап = …», «Контакт: мова = uk», «Організація: назва містить …», «Дата виконання — минулий тиждень»', () => {
    const parsed = parseFilter('tasks', {
      and: [
        { field: 'type', op: 'eq', value: TYPE.toUpperCase() },
        { field: 'deal.stage', op: 'eq', value: STAGE },
        { field: 'contact.language', op: 'eq', value: 'uk' },
        { field: 'organization.name', op: 'contains', value: '  Альфа ' },
        { field: 'doneAt', op: 'eq', value: { relative: 'last_week' } },
        { field: 'owner', op: 'in_team', value: TEAM },
        { field: 'deal.stage', op: 'was', value: [STAGE] },
      ],
    })
    expect(parsed).toEqual({
      ok: true,
      filter: {
        and: [
          { field: 'type', op: 'eq', value: TYPE },
          { field: 'deal.stage', op: 'eq', value: STAGE },
          { field: 'contact.language', op: 'eq', value: 'uk' },
          { field: 'organization.name', op: 'contains', value: 'Альфа' },
          { field: 'doneAt', op: 'eq', value: { relative: 'last_week' } },
          { field: 'owner', op: 'in_team', value: TEAM },
          { field: 'deal.stage', op: 'was', value: [STAGE] },
        ],
      },
    })
  })

  it('«час неактивності» — только у полей-дат сделки задачи', () => {
    const rotting = (field: string) =>
      parseFilter('tasks', { and: [{ field, op: 'lt', value: { relative: 'rotting' } }] })
    expect(rotting('deal.updatedAt').ok).toBe(true)
    expect(rotting('deal.stageChangedAt').ok).toBe(true)
    for (const field of ['startDate', 'doneAt', 'createdAt', 'contact.createdAt']) {
      const result = rotting(field)
      expect(result.ok, field).toBe(false)
      if (!result.ok) expect(result.error.path).toBe('.and.0.value.relative')
    }
    // «Увійшов на етап» и у сделки задачи — без «часу неактивності».
    const entered = parseFilter('tasks', {
      and: [
        {
          field: 'deal.stageEntered',
          op: 'lt',
          value: { stage: STAGE, at: { relative: 'rotting' } },
        },
      ],
    })
    expect(entered.ok).toBe(false)
  })

  it('условия по задачам сделки и вложенные префиксы — неизвестное поле', () => {
    for (const field of [
      'deal.nextTask',
      'deal.taskCount',
      'deal.task.type',
      'deal.contact.language',
      'deal.registration.form',
      'deal.product.name',
      'task.type',
      'registration.form',
      'product',
    ]) {
      const result = parseFilter('tasks', { and: [{ field, op: 'empty' }] })
      expect(result, field).toMatchObject({
        ok: false,
        error: { path: '.and.0.field', message: 'неизвестное поле' },
      })
    }
  })

  it('пользовательские поля: сделки, контакта и организации задачи — по каталогу; своих у задачи нет', () => {
    const parsed = parseFilter(
      'tasks',
      {
        and: [
          { field: 'deal.custom.budget', op: 'gte', value: 1000 },
          { field: 'contact.custom.city', op: 'eq', value: 'Львів' },
          { field: 'organization.custom.segment', op: 'contains', value: 'B2B' },
          { field: 'deal.custom.signed', op: 'lt', value: { relative: 'rotting' } },
        ],
      },
      CATALOG,
    )
    expect(parsed).toEqual({
      ok: true,
      filter: {
        and: [
          { field: 'deal.custom.11111111-1111-4111-8111-111111111111', op: 'gte', value: 1000 },
          {
            field: 'contact.custom.22222222-2222-4222-8222-222222222222',
            op: 'eq',
            value: 'Львів',
          },
          {
            field: 'organization.custom.33333333-3333-4333-8333-333333333333',
            op: 'contains',
            value: 'B2B',
          },
          {
            field: 'deal.custom.44444444-4444-4444-8444-444444444444',
            op: 'lt',
            value: { relative: 'rotting' },
          },
        ],
      },
    })
    // Своих пользовательских полей у задачи нет: `custom.…` — неизвестное поле (400), не 422.
    expect(
      parseFilter('tasks', { and: [{ field: 'custom.budget', op: 'empty' }] }, CATALOG),
    ).toMatchObject({ ok: false, error: { path: '.and.0.field', message: 'неизвестное поле' } })
    // Поле не из каталога (скрыто от роли) — unknownCustomField, как у сделок.
    expect(
      parseFilter('tasks', { and: [{ field: 'deal.custom.hidden', op: 'empty' }] }, CATALOG),
    ).toMatchObject({ ok: false, error: { unknownCustomField: 'deal.custom.hidden' } })
    // В фильтре сделок префикса `deal.` нет.
    expect(
      parseFilter('deals', { and: [{ field: 'deal.custom.budget', op: 'empty' }] }, CATALOG),
    ).toMatchObject({ ok: false, error: { path: '.and.0.field', message: 'неизвестное поле' } })
  })
})
