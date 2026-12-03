import { describe, expect, it } from 'vitest'
import { blockLanes } from './block-layout.ts'

// Дорожки блоков колонки дня: пересекающиеся по времени задачи стоят рядом.

const at = (hours: number, minutes = 0) => hours * 60 + minutes

describe('blockLanes', () => {
  it('две задачи в одно время — две дорожки по половине ширины', () => {
    const lanes = blockLanes([
      { id: 'a', start: at(11, 30), end: at(12) },
      { id: 'b', start: at(11, 30), end: at(12) },
    ])
    expect(lanes.get('a')).toEqual({ lane: 0, lanes: 2 })
    expect(lanes.get('b')).toEqual({ lane: 1, lanes: 2 })
  })

  it('задачи встык и порознь — на всю ширину', () => {
    const lanes = blockLanes([
      { id: 'a', start: at(9), end: at(10) },
      { id: 'b', start: at(10), end: at(11) },
      { id: 'c', start: at(15), end: at(16) },
    ])
    expect([...lanes.values()]).toEqual([
      { lane: 0, lanes: 1 },
      { lane: 0, lanes: 1 },
      { lane: 0, lanes: 1 },
    ])
  })

  it('задача встык после пересекающихся — новая группа на всю ширину', () => {
    const lanes = blockLanes([
      { id: 'a', start: at(9), end: at(10) },
      { id: 'b', start: at(9, 30), end: at(10) },
      { id: 'c', start: at(10), end: at(11) },
    ])
    expect(lanes.get('a')).toEqual({ lane: 0, lanes: 2 })
    expect(lanes.get('b')).toEqual({ lane: 1, lanes: 2 })
    expect(lanes.get('c')).toEqual({ lane: 0, lanes: 1 })
  })

  it('цепочка пересечений — одна группа; освободившаяся дорожка занимается снова', () => {
    // a 9–11 пересекает b 10–12; c 11–13 встаёт на дорожку a; d 14–15 — отдельно.
    const lanes = blockLanes([
      { id: 'd', start: at(14), end: at(15) },
      { id: 'c', start: at(11), end: at(13) },
      { id: 'b', start: at(10), end: at(12) },
      { id: 'a', start: at(9), end: at(11) },
    ])
    expect(lanes.get('a')).toEqual({ lane: 0, lanes: 2 })
    expect(lanes.get('b')).toEqual({ lane: 1, lanes: 2 })
    expect(lanes.get('c')).toEqual({ lane: 0, lanes: 2 })
    expect(lanes.get('d')).toEqual({ lane: 0, lanes: 1 })
  })

  it('три задачи внутри длинной — три дорожки на всю группу', () => {
    const lanes = blockLanes([
      { id: 'long', start: at(9), end: at(17) },
      { id: 'x', start: at(10), end: at(11) },
      { id: 'y', start: at(10, 30), end: at(12) },
      { id: 'z', start: at(13), end: at(14) },
    ])
    expect(lanes.get('long')).toEqual({ lane: 0, lanes: 3 })
    expect(lanes.get('x')).toEqual({ lane: 1, lanes: 3 })
    expect(lanes.get('y')).toEqual({ lane: 2, lanes: 3 })
    expect(lanes.get('z')).toEqual({ lane: 1, lanes: 3 })
  })
})
