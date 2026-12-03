import { describe, expect, it } from 'vitest'
import {
  BUILTIN_FILTER_KEYS,
  isBuiltinFilterKey,
  isStageRottingDays,
  STAGE_ROTTING_DAYS_MAX,
  STAGE_ROTTING_DAYS_MIN,
} from './index.ts'

describe('ключи встроенных фильтров', () => {
  it('принимает только ключи из BUILTIN_FILTER_KEYS', () => {
    for (const key of BUILTIN_FILTER_KEYS) expect(isBuiltinFilterKey(key)).toBe(true)
    for (const value of ['all_deleted', 'LOST', '', null, undefined, 3, {}]) {
      expect(isBuiltinFilterKey(value), String(value)).toBe(false)
    }
  })
})

describe('срок неактивности этапа', () => {
  it('целое от 1 до 3650', () => {
    expect([STAGE_ROTTING_DAYS_MIN, STAGE_ROTTING_DAYS_MAX]).toEqual([1, 3650])
    for (const days of [1, 7, 3650]) expect(isStageRottingDays(days), String(days)).toBe(true)
    for (const value of [0, -1, 3651, 4000, 1.5, Number.NaN, '7', null, undefined]) {
      expect(isStageRottingDays(value), String(value)).toBe(false)
    }
  })
})
