import { describe, expect, it } from 'vitest'
import {
  CHANGED_FIELDS,
  EVENT_BODY_MAX_BYTES,
  EVENT_CATALOG,
  EVENT_REASON_SCHEMA,
  EVENT_TYPE_TITLES,
  EVENT_TYPES,
  eventBodyProblem,
  eventBodySchema,
  eventEntityFact,
  MAX_CHANGED_FIELDS,
} from './index.ts'

// Каталог событий (тикет crm-api/05): проверка тела по схеме типа и схема для описания API.

const ID = '0b6f6c1e-6a52-4d8e-9a4e-3f1d2c5b7a90'
const OTHER = '7c1d0e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f'

function body(
  type: string,
  facts: Record<string, unknown>,
  actor: unknown = { type: 'user', id: 'u1' },
) {
  return {
    type,
    timestamp: '2026-11-04T10:15:00.000Z',
    data: { event_id: `evt_${ID}`, project_id: OTHER, ...facts, actor },
  }
}

describe('каталог событий', () => {
  it('тело deal.stage_changed из примера тикета проходит схему', () => {
    const stageChanged = body(
      'deal.stage_changed',
      {
        deal_id: ID,
        from: { pipeline_id: ID, stage_id: OTHER },
        to: { pipeline_id: OTHER, stage_id: ID },
      },
      { type: 'api_key', id: OTHER },
    )
    expect(eventBodyProblem(stageChanged)).toBeNull()
  })

  it('лишнее поле в data — ошибка: имя или телефон в тело не попадут', () => {
    const withName = body('contact.created', { contact_id: ID, first_name: 'Вигадана' })
    expect(eventBodyProblem(withName)).toBe('data.first_name: лишнее поле')
  })

  it('нет факта, неверный вид факта, неизвестный тип, неверный автор — ошибка', () => {
    expect(eventBodyProblem(body('deal.won', { deal_id: ID }))).toBe('data.stage_id: нет поля')
    expect(eventBodyProblem(body('deal.won', { deal_id: ID, stage_id: 'x' }))).toBe(
      'data.stage_id: ожидается uuid',
    )
    expect(eventBodyProblem(body('deal.repainted', { deal_id: ID }))).toBe(
      'type: неизвестный тип события',
    )
    expect(
      eventBodyProblem(
        body('deal.archived', { deal_id: ID }, { type: 'user', id: 'u1', name: 'Х' }),
      ),
    ).toBe('data.actor.name: лишнее поле')
    expect(
      eventBodyProblem(body('deal.archived', { deal_id: ID }, { type: 'api_key', id: 'k' })),
    ).toBe('data.actor.id: ожидается uuid')
  })

  it('ответственный — id пользователя или null', () => {
    const owner = (from: unknown, to: unknown) =>
      eventBodyProblem(
        body('deal.owner_changed', { deal_id: ID, from_user_id: from, to_user_id: to }),
      )
    expect(owner(null, 'u2')).toBeNull()
    expect(owner('u1', null)).toBeNull()
    expect(owner('', null)).toBe('data.from_user_id: ожидается id пользователя или null')
  })

  it('схема для описания API называет каждое поле data из каталога; reason — необязательное', () => {
    for (const type of EVENT_TYPES) {
      const schema = eventBodySchema(type)
      const data = schema.properties.data
      expect(data.required).toEqual([
        'event_id',
        'project_id',
        ...Object.keys(EVENT_CATALOG[type].facts),
        'actor',
      ])
      expect(Object.keys(data.properties)).toEqual([...data.required, 'reason'])
      expect((data.properties as Record<string, unknown>).reason).toEqual(EVENT_REASON_SCHEMA)
      expect(schema.properties.type.const).toBe(type)
    }
  })
})

// Тикет crm-integrations-api/32: какие поля изменились — без значений.
describe('changed_fields', () => {
  const updated = (fields: unknown, type = 'deal.updated', id = 'deal_id') =>
    eventBodyProblem(body(type, { [id]: ID, changed_fields: fields }))
  /** Выдуманный id пользовательского поля номер `n`. */
  const fieldId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

  it('имена полей записи и id пользовательских полей, null — полей слишком много', () => {
    expect(updated(['title', 'amount', OTHER])).toBeNull()
    expect(updated(null)).toBeNull()
    expect(updated(['phones', 'ownerId'], 'contact.updated', 'contact_id')).toBeNull()
    expect(updated(['name'], 'organization.updated', 'organization_id')).toBeNull()
  })

  it('чужое имя, код поля, значение, повтор и пустой список — ошибка', () => {
    for (const fields of [['stageId'], ['status'], ['ownerId'], ['phones'], ['custom.budget']]) {
      expect(updated(fields), fields[0]).toBe('data.changed_fields: неизвестное поле')
    }
    expect(updated([{ field: 'title', after: 'Вигадана' }])).toBe(
      'data.changed_fields: неизвестное поле',
    )
    expect(updated(['title', 'title'])).toBe('data.changed_fields: поле названо дважды')
    for (const fields of [[], 'title', { title: 'Вигадана' }]) {
      expect(updated(fields)).toBe(
        `data.changed_fields: ожидается список из 1–${MAX_CHANGED_FIELDS} полей или null`,
      )
    }
    expect(updated(Array.from({ length: MAX_CHANGED_FIELDS + 1 }, (_, i) => fieldId(i)))).toContain(
      `1–${MAX_CHANGED_FIELDS}`,
    )
  })

  it('у заметки пользовательских полей нет', () => {
    const note = (fields: string[]) =>
      eventBodyProblem(
        body('note.updated', {
          note_id: ID,
          deal_id: OTHER,
          contact_id: null,
          organization_id: null,
          changed_fields: fields,
        }),
      )
    expect(note(['text'])).toBeNull()
    expect(note(['pinnedAt'])).toBeNull()
    expect(note([ID])).toBe('data.changed_fields: неизвестное поле')
  })

  it(`самый длинный список влезает в ${EVENT_BODY_MAX_BYTES} байт`, () => {
    const names: string[] = [...CHANGED_FIELDS.deal_fields]
    const ids = Array.from({ length: MAX_CHANGED_FIELDS - names.length }, (_, i) => fieldId(i))
    expect(updated([...names, ...ids])).toBeNull()
  })
})

// Тикет crm-history/06: причина «откат» в обычных событиях и событие «операция откачена».
describe('события отката', () => {
  const undoReason = (operationId: string | null = ID) => ({
    type: 'undo',
    operation_id: operationId,
    undo_id: OTHER,
  })

  /** Факты operation.undone: откат массовой операции, 3 вернулись, 1 пропущена. */
  const undone = (extra: Record<string, unknown> = {}) => ({
    undo_id: OTHER,
    operation_id: ID,
    kind: 'bulk',
    api_key_id: null,
    period_from: null,
    period_to: null,
    reverted: 3,
    skipped: 1,
    ...extra,
  })

  it('reason { type: undo, operation_id, undo_id } в data любого типа проходит схему; без reason — тоже', () => {
    const unarchived = body('deal.unarchived', { deal_id: ID })
    expect(eventBodyProblem(unarchived)).toBeNull()
    expect(
      eventBodyProblem({ ...unarchived, data: { ...unarchived.data, reason: undoReason() } }),
    ).toBeNull()
    // Откат ключа за период: операций много — operation_id null.
    const stage = body('deal.stage_changed', {
      deal_id: ID,
      from: { pipeline_id: ID, stage_id: OTHER },
      to: { pipeline_id: OTHER, stage_id: ID },
    })
    expect(
      eventBodyProblem({ ...stage, data: { ...stage.data, reason: undoReason(null) } }),
    ).toBeNull()
  })

  it('reason: другой тип, лишнее или недостающее поле, не uuid — ошибка', () => {
    const withReason = (reason: unknown) => {
      const unarchived = body('deal.unarchived', { deal_id: ID })
      return eventBodyProblem({ ...unarchived, data: { ...unarchived.data, reason } })
    }
    expect(withReason({ ...undoReason(), type: 'merge' })).toBe('data.reason.type: ожидается undo')
    expect(withReason({ ...undoReason(), note: 'Вигадана' })).toBe('data.reason.note: лишнее поле')
    expect(withReason({ type: 'undo', operation_id: ID })).toBe('data.reason.undo_id: нет поля')
    expect(withReason({ ...undoReason('x') })).toBe(
      'data.reason.operation_id: ожидается uuid или null',
    )
    expect(withReason({ ...undoReason(), undo_id: null })).toBe(
      'data.reason.undo_id: ожидается uuid',
    )
    expect(withReason('undo')).toBe('data.reason: ожидается { type, operation_id, undo_id }')
  })

  it('operation.undone: откат массовой операции и откат ключа за период проходят схему', () => {
    expect(eventBodyProblem(body('operation.undone', undone()))).toBeNull()
    const key = undone({
      operation_id: null,
      kind: 'api_key',
      api_key_id: ID,
      period_from: '2026-11-30T08:00:00.000Z',
      period_to: '2026-11-30T09:00:00.000Z',
      reverted: 0,
      skipped: 0,
    })
    expect(eventBodyProblem(body('operation.undone', key))).toBeNull()
    expect(EVENT_CATALOG['operation.undone'].entity).toBe('operation')
    expect(EVENT_CATALOG['operation.undone'].entityFact).toBe('undo_id')
    expect(EVENT_TYPE_TITLES['operation.undone']).toEqual({
      uk: 'Операцію скасовано',
      ru: 'Операция отменена',
    })
  })

  it('operation.undone: число — целое не меньше нуля, вид — bulk или api_key, время — ISO UTC или null', () => {
    const problem = (extra: Record<string, unknown>) =>
      eventBodyProblem(body('operation.undone', undone(extra)))
    expect(problem({ reverted: -1 })).toBe('data.reverted: ожидается целое число от 0')
    expect(problem({ skipped: 1.5 })).toBe('data.skipped: ожидается целое число от 0')
    expect(problem({ skipped: '2' })).toBe('data.skipped: ожидается целое число от 0')
    expect(problem({ kind: 'trash' })).toBe('data.kind: ожидается bulk или api_key')
    expect(problem({ period_from: '30.11.2026' })).toBe(
      'data.period_from: ожидается время ISO 8601 в UTC или null',
    )
    expect(problem({ api_key_id: 'k' })).toBe('data.api_key_id: ожидается uuid или null')
    expect(problem({ undo_id: null })).toBe('data.undo_id: ожидается uuid')
    expect(problem({ name: 'Вигаданий' })).toBe('data.name: лишнее поле')
  })

  it('факт сущности каждого типа — его факт uuid: у operation.undone — undo_id, у остальных — <entity>_id', () => {
    for (const type of EVENT_TYPES) {
      const fact = eventEntityFact(type)
      const facts: Record<string, string> = EVENT_CATALOG[type].facts
      expect(facts[fact], type).toBe('uuid')
    }
    expect(eventEntityFact('operation.undone')).toBe('undo_id')
    expect(eventEntityFact('deal.won')).toBe('deal_id')
  })

  it('схема operation.undone для описания API: числа, вид, время и id', () => {
    const facts = eventBodySchema('operation.undone').properties.data.properties as Record<
      string,
      unknown
    >
    expect(facts.reverted).toEqual({ type: 'integer', minimum: 0 })
    expect(facts.skipped).toEqual({ type: 'integer', minimum: 0 })
    expect(facts.kind).toEqual({ type: 'string', enum: ['bulk', 'api_key'] })
    expect(facts.period_from).toEqual({ type: ['string', 'null'], format: 'date-time' })
    expect(facts.operation_id).toEqual({ type: ['string', 'null'], format: 'uuid' })
    expect(facts.undo_id).toEqual({ type: 'string', format: 'uuid' })
  })
})
