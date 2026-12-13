import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { isNewer, optionalIdSchema, parse, pdTimes, sameTime } from './pd-schema.ts'

// Разбор записей Pipedrive (тикет crm-pipedrive-sync/29): общие схемы и сравнение версий.

describe('pd-schema', () => {
  it('необязательный id: 0, null и пусто — null; число — как есть; отрицательный — ошибка', () => {
    const schema = z.object({ owner_id: optionalIdSchema })
    expect(parse(schema, 'deal', { owner_id: 0 }).owner_id).toBeNull()
    expect(parse(schema, 'deal', { owner_id: null }).owner_id).toBeNull()
    expect(parse(schema, 'deal', {}).owner_id).toBeNull()
    expect(parse(schema, 'deal', { owner_id: 7 }).owner_id).toBe(7)
    expect(() => parse(schema, 'deal', { owner_id: -1 })).toThrow(
      'Pipedrive deal: запись не той формы (owner_id)',
    )
  })

  it('время записи: без update_time — add_time; без обоих — ошибка', () => {
    const add = '2025-04-02T09:30:00Z'
    expect(pdTimes('deal', 5, add, null)).toEqual({
      createdAt: new Date(add),
      updatedAt: new Date(add),
    })
    expect(() => pdTimes('deal', 5, null, null)).toThrow('Pipedrive deal 5: нет update_time')
  })

  it('сравнение версий: строка из базы — тоже время', () => {
    const t = new Date('2025-04-02T09:30:00Z')
    expect(isNewer(t, '2025-04-02T09:29:59Z')).toBe(true)
    expect(isNewer(t, t.toISOString())).toBe(false)
    expect(sameTime(t, '2025-04-02T09:30:00.000Z')).toBe(true)
    expect(sameTime(t, new Date('2025-04-02T09:30:01Z'))).toBe(false)
  })
})
