import type { Database } from '@alpi/db'
import type { Transaction } from 'kysely'
import { describe, expect, it } from 'vitest'
import { refused } from './records.ts'
import {
  buildUndoRegistry,
  type UndoContext,
  type UndoFieldValue,
  type UndoHandlerPart,
  UndoRefusal,
  UndoRegistryError,
} from './registry.ts'

// Сборка реестра обработчиков отката из частей (тикет crm-history/03): основа записи и части
// тикетов 04 и 05 для одного вида записи не затирают друг друга. Без базы: обработчики — заглушки.

const trx = {} as Transaction<Database>
const ctx = {} as UndoContext

/** Основа вида `deal`: состояние и права. */
const base: UndoHandlerPart = {
  entityType: 'deal',
  states: async () => new Map(),
  inScope: async () => new Set(),
}

/** Часть с полями `fields`, которая запоминает, какие значения ей дали. */
function fieldsPart(
  fields: string[],
  calls: UndoFieldValue[][],
  humanAt?: string,
): UndoHandlerPart {
  return {
    entityType: 'deal',
    fields: new Set(fields),
    async revert(_trx, _id, values) {
      calls.push([...values])
    },
    ...(humanAt
      ? {
          editAfter: async () => ({
            at: humanAt,
            actorId: `u-${humanAt}`,
            apiKeyId: null,
            intakeSourceId: null,
          }),
        }
      : {}),
  }
}

describe('сборка реестра обработчиков отката', () => {
  it('две части одного вида: поля объединены, revert раздаёт значения по частям полей', async () => {
    const bulkCalls: UndoFieldValue[][] = []
    const keyCalls: UndoFieldValue[][] = []
    const registry = buildUndoRegistry([
      base,
      fieldsPart(['archivedAt', 'ownerId'], bulkCalls),
      fieldsPart(['title'], keyCalls),
    ])
    const deal = registry.get('deal')
    expect([...(deal?.fields ?? [])].sort()).toEqual(['archivedAt', 'ownerId', 'title'])

    await deal?.revert?.(
      trx,
      'id',
      [
        { field: 'title', value: 'Було' },
        { field: 'ownerId', value: null },
      ],
      ctx,
    )
    expect(bulkCalls).toEqual([[{ field: 'ownerId', value: null }]])
    expect(keyCalls).toEqual([[{ field: 'title', value: 'Було' }]])

    // Поле без части — ошибка до любого изменения.
    await expect(
      deal?.revert?.(trx, 'id', [{ field: 'stageId', value: 'x' }], ctx),
    ).rejects.toThrow(/stageId/)
    expect(bulkCalls).toHaveLength(1)
  })

  it('порядок частей: из корзины запись выходит до своих полей, в корзину уходит после них', async () => {
    const order: string[] = []
    const part = (name: string, field: string, rest: Partial<UndoHandlerPart> = {}) => ({
      entityType: 'deal',
      fields: new Set([field]),
      revert: async () => {
        order.push(name)
      },
      ...rest,
    })
    const deal = buildUndoRegistry([
      part('корзина', 'deletedAt', { states: base.states, inScope: base.inScope }),
      part('название', 'title'),
      part('люди', 'primaryContactId', { beforeBase: true }),
    ]).get('deal')
    const revert = async (deletedAt: string | null) => {
      order.length = 0
      const values = [
        { field: 'deletedAt', value: deletedAt },
        { field: 'title', value: 'Було' },
        { field: 'primaryContactId', value: null },
      ]
      await deal?.revert?.(trx, 'id', values, ctx)
      return [...order]
    }
    expect(await revert(null)).toEqual(['люди', 'корзина', 'название'])
    expect(await revert('2026-01-01T00:00:00.000Z')).toEqual(['люди', 'название', 'корзина'])
  })

  it('правка человеком — самая поздняя из частей', async () => {
    const registry = buildUndoRegistry([
      base,
      fieldsPart(['a'], [], '2026-01-01T00:00:00.000Z'),
      fieldsPart(['b'], [], '2026-02-01T00:00:00.000Z'),
    ])
    const edit = await registry.get('deal')?.editAfter?.(trx, 'id', new Date(0), [])
    expect(edit?.actorId).toBe('u-2026-02-01T00:00:00.000Z')
  })

  it('противоречия частей — ошибка сборки', () => {
    expect(() => buildUndoRegistry([base, base])).toThrow(UndoRegistryError)
    expect(() =>
      buildUndoRegistry([base, fieldsPart(['title'], []), fieldsPart(['title'], [])]),
    ).toThrow(/title/)
    expect(() => buildUndoRegistry([fieldsPart(['title'], [])])).toThrow(/основы/)
    expect(() =>
      buildUndoRegistry([base, { entityType: 'deal', fields: new Set(['title']) }]),
    ).toThrow(/revert/)
    expect(() =>
      buildUndoRegistry([
        { ...base, trash: async () => {} },
        { entityType: 'deal', trash: async () => {} },
      ]),
    ).toThrow(/trash/)
  })

  // Тикет crm-history/15.
  it('сверка: каждая часть получает только свои поля, ответы частей объединены; связанные поля — одна группа', async () => {
    const asked: string[][] = []
    const inspecting = (fields: string[], linked?: string[][]): UndoHandlerPart => ({
      ...fieldsPart(fields, []),
      ...(linked ? { linked } : {}),
      async inspect(_trx, records) {
        asked.push(records.flatMap((r) => r.values.map((v) => v.field)))
        return new Map(
          records.map((r) => [r.id, new Map(r.values.map((v) => [v.field, { current: v.value }]))]),
        )
      },
    })
    const deal = buildUndoRegistry([
      base,
      fieldsPart(['ownerId'], []),
      inspecting(['amount', 'currency'], [['amount', 'currency']]),
      inspecting(['title']),
    ]).get('deal')
    expect([...(deal?.inspected ?? [])].sort()).toEqual(['amount', 'currency', 'title'])
    expect(deal?.linked.get('amount')).toBe(deal?.linked.get('currency'))
    expect(deal?.linked.has('title')).toBe(false)

    const values = [
      { field: 'title', value: 'Було' },
      { field: 'amount', value: 5 },
    ]
    const found = await deal?.inspect?.(trx, [{ id: 'id', values }], ctx, [], { lock: false })
    expect(asked).toEqual([['amount'], ['title']])
    expect(Object.fromEntries(found?.get('id') ?? [])).toEqual({
      title: { current: 'Було' },
      amount: { current: 5 },
    })

    // Связанные поля без сверки или чужие для части — ошибка сборки.
    expect(() =>
      buildUndoRegistry([base, { ...fieldsPart(['a', 'b'], []), linked: [['a', 'b']] }]),
    ).toThrow(UndoRegistryError)
    expect(() => buildUndoRegistry([base, inspecting(['a'], [['a', 'b']])])).toThrow(
      UndoRegistryError,
    )
  })

  // Тикет crm-history/16.
  it('поля по началу имени (`custom.`) достаются своей части — и сверка, и возврат; поле с полным именем — его части; группы записей — не больше одной части на вид', async () => {
    const named: UndoFieldValue[][] = []
    const custom: UndoFieldValue[][] = []
    const part = (calls: UndoFieldValue[][]): UndoHandlerPart => ({
      ...fieldsPart([], calls),
      async inspect(_trx, records) {
        return new Map(
          records.map((r) => [r.id, new Map(r.values.map((v) => [v.field, { current: v.value }]))]),
        )
      },
    })
    const units = async (_trx: unknown, ids: readonly string[]) => [[...ids].reverse()]
    const deal = buildUndoRegistry([
      base,
      { ...part(named), fields: new Set(['title']), units },
      { ...part(custom), prefix: 'custom.' },
    ]).get('deal')
    for (const names of [deal?.fields, deal?.inspected]) {
      expect(names?.has('custom.city')).toBe(true)
      expect(names?.has('title')).toBe(true)
      expect(names?.has('customCity')).toBe(false)
    }
    expect(await deal?.units?.(trx, ['a', 'b'], [])).toEqual([['b', 'a']])

    const values = [
      { field: 'custom.city', value: 'Було' },
      { field: 'title', value: 'Було' },
    ]
    const found = await deal?.inspect?.(trx, [{ id: 'id', values }], ctx, [], { lock: false })
    expect([...(found?.get('id')?.keys() ?? [])].sort()).toEqual(['custom.city', 'title'])
    await deal?.revert?.(trx, 'id', values, ctx)
    expect(named).toEqual([[{ field: 'title', value: 'Було' }]])
    expect(custom).toEqual([[{ field: 'custom.city', value: 'Було' }]])
    await expect(
      deal?.revert?.(trx, 'id', [{ field: 'customCity', value: 'x' }], ctx),
    ).rejects.toThrow(/customCity/)

    expect(() => buildUndoRegistry([base, { entityType: 'deal', prefix: 'custom.' }])).toThrow(
      /revert/,
    )
    expect(() =>
      buildUndoRegistry([
        { ...base, units },
        { entityType: 'deal', units },
      ]),
    ).toThrow(/units/)
  })
})

describe('отказ функции модуля в откате', () => {
  const codeOf = (outcome: Parameters<typeof refused>[0]) => {
    try {
      refused(outcome)
      return null
    } catch (error) {
      expect(error).toBeInstanceOf(UndoRefusal)
      return (error as UndoRefusal).code
    }
  }

  it('403 — нет прав; 404 и 409 — код модуля (охват уже проверен, запись не в том состоянии)', () => {
    expect(codeOf({ ok: true })).toBeNull()
    expect(codeOf({ ok: false, status: 403, code: 'PERMISSION_DENIED' })).toBe('PERMISSION_DENIED')
    expect(codeOf({ ok: false, status: 404, code: 'DEAL_NOT_FOUND' })).toBe('DEAL_NOT_FOUND')
    expect(codeOf({ ok: false, status: 409, code: 'NOT_IN_TRASH' })).toBe('NOT_IN_TRASH')
  })
})
