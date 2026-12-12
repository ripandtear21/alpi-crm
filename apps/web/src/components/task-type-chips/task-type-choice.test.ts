import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { storedTaskTypes, storeTaskTypes, useTaskTypeChoice } from './task-type-choice.ts'

// Общий выбор чипов типов задач (тикет crm-pipedrive-look/67): память браузера за пользователем и
// проектом, испорченная память — «Усі», типы не из справочника отбрасываются.

const ME = 'user-me'
const OTHER = 'user-other'
const PROJECT = 'project-1'
const CALL = '00000000-0000-4000-9400-000000000001'
const MEETING = '00000000-0000-4000-9400-000000000002'
const GONE = '00000000-0000-4000-9400-0000000000ff'
const ARCHIVED = '00000000-0000-4000-9400-000000000003'

describe('память выбора чипов', () => {
  it('без выбора — пусто («Усі»); запомненный выбор читается обратно', () => {
    expect(storedTaskTypes(ME, PROJECT)).toEqual([])
    storeTaskTypes(ME, PROJECT, [CALL, MEETING])
    expect(storedTaskTypes(ME, PROJECT)).toEqual([CALL, MEETING])
    storeTaskTypes(ME, PROJECT, [])
    expect(storedTaskTypes(ME, PROJECT)).toEqual([])
  })

  it('у другого пользователя и в другом проекте — свой выбор', () => {
    storeTaskTypes(ME, PROJECT, [CALL])
    expect(storedTaskTypes(OTHER, PROJECT)).toEqual([])
    expect(storedTaskTypes(ME, 'project-2')).toEqual([])
  })

  it('испорченная память — «Усі»; не строки отбрасываются', () => {
    const key = (() => {
      storeTaskTypes(ME, PROJECT, [CALL])
      const found = Object.keys(window.localStorage).find((k) => k.includes(ME))
      if (!found) throw new Error('выбор не записан в localStorage')
      return found
    })()
    window.localStorage.setItem(key, '{')
    expect(storedTaskTypes(ME, PROJECT)).toEqual([])
    window.localStorage.setItem(key, JSON.stringify({ types: [CALL] }))
    expect(storedTaskTypes(ME, PROJECT)).toEqual([])
    window.localStorage.setItem(key, JSON.stringify([CALL, 7, null, MEETING]))
    expect(storedTaskTypes(ME, PROJECT)).toEqual([CALL, MEETING])
  })
})

describe('useTaskTypeChoice', () => {
  it('выбор одного экрана виден другому экрану и после перезагрузки', () => {
    const list = renderHook(() => useTaskTypeChoice(ME, PROJECT))
    expect(list.result.current.types).toEqual([])
    act(() => list.result.current.choose([CALL, MEETING]))
    expect(list.result.current.types).toEqual([CALL, MEETING])
    list.unmount()

    const calendar = renderHook(() => useTaskTypeChoice(ME, PROJECT))
    expect(calendar.result.current.types).toEqual([CALL, MEETING])
    act(() => calendar.result.current.choose([MEETING]))
    calendar.unmount()

    expect(renderHook(() => useTaskTypeChoice(ME, PROJECT)).result.current.types).toEqual([MEETING])
  })

  it('типы, которых нет в справочнике, отбрасываются, когда он загружен', () => {
    storeTaskTypes(ME, PROJECT, [CALL, GONE])
    const choice = renderHook(
      ({ known }: { known?: { id: string }[] }) => useTaskTypeChoice(ME, PROJECT, known),
      { initialProps: {} },
    )
    expect(choice.result.current.types).toEqual([CALL, GONE])
    choice.rerender({ known: [{ id: CALL }, { id: MEETING }] })
    expect(choice.result.current.types).toEqual([CALL])
  })

  it('смена проекта без нового экрана — выбор того проекта', () => {
    storeTaskTypes(ME, 'project-2', [MEETING])
    const choice = renderHook(({ project }) => useTaskTypeChoice(ME, project), {
      initialProps: { project: PROJECT },
    })
    act(() => choice.result.current.choose([CALL]))
    choice.rerender({ project: 'project-2' })
    expect(choice.result.current.types).toEqual([MEETING])
    choice.rerender({ project: PROJECT })
    expect(choice.result.current.types).toEqual([CALL])
  })

  it('память недоступна (setItem бросает) — выбор всё равно меняется на экране', () => {
    const setItem = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('квота', 'QuotaExceededError')
    })
    try {
      const choice = renderHook(() => useTaskTypeChoice(ME, PROJECT))
      act(() => choice.result.current.choose([CALL]))
      expect(choice.result.current.types).toEqual([CALL])
      expect(setItem).toHaveBeenCalled()
    } finally {
      setItem.mockRestore()
    }
    expect(storedTaskTypes(ME, PROJECT)).toEqual([])
  })

  it('архивный тип справочника (он показан чипом) остаётся выбранным', () => {
    storeTaskTypes(ME, PROJECT, [ARCHIVED])
    const known = [{ id: CALL }, { id: ARCHIVED }]
    const choice = renderHook(() => useTaskTypeChoice(ME, PROJECT, known))
    expect(choice.result.current.types).toEqual([ARCHIVED])
  })
})
