import { describe, expect, it } from 'vitest'
import { dropColumn, moveColumn, toggleColumn } from './column-order.ts'

// Порядок колонок панели «Налаштування стовпців» (тикет crm-pipedrive-look/15).

const COLUMNS = ['a', 'b', 'c', 'd']

describe('moveColumn', () => {
  it('сдвигает на одну позицию вверх и вниз', () => {
    expect(moveColumn(COLUMNS, 'c', -1)).toEqual(['a', 'c', 'b', 'd'])
    expect(moveColumn(COLUMNS, 'b', 1)).toEqual(['a', 'c', 'b', 'd'])
  })

  it('на краю и без колонки — тот же список', () => {
    expect(moveColumn(COLUMNS, 'a', -1)).toBe(COLUMNS)
    expect(moveColumn(COLUMNS, 'd', 1)).toBe(COLUMNS)
    expect(moveColumn(COLUMNS, 'x', 1)).toBe(COLUMNS)
  })
})

describe('dropColumn', () => {
  it('вниз — после цели, вверх — перед ней', () => {
    expect(dropColumn(COLUMNS, 'a', 'c')).toEqual(['b', 'c', 'a', 'd'])
    expect(dropColumn(COLUMNS, 'd', 'b')).toEqual(['a', 'd', 'b', 'c'])
  })

  it('на себя или без колонки — тот же список', () => {
    expect(dropColumn(COLUMNS, 'b', 'b')).toBe(COLUMNS)
    expect(dropColumn(COLUMNS, 'x', 'b')).toBe(COLUMNS)
    expect(dropColumn(COLUMNS, 'b', 'x')).toBe(COLUMNS)
  })
})

describe('toggleColumn', () => {
  it('видимая уходит, невидимая встаёт в конец', () => {
    expect(toggleColumn(COLUMNS, 'b')).toEqual(['a', 'c', 'd'])
    expect(toggleColumn(COLUMNS, 'e')).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})
