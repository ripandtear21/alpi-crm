import { renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useHeld } from './held-data.ts'

// Данные открытой формы (тикет crm-pipedrive-look/83). В окнах — denied-forms.test.tsx.

const render = (value: string | undefined, key: string) =>
  renderHook(
    (props: { value: string | undefined; key: string }) => useHeld(props.value, props.key),
    {
      initialProps: { value, key },
    },
  )

it('данные ушли — остаётся последнее прочитанное, новый ответ его сменяет', () => {
  const { result, rerender } = render(undefined, 'a')
  expect(result.current).toBeUndefined()
  rerender({ value: 'Перша', key: 'a' })
  rerender({ value: 'Друга', key: 'a' })
  rerender({ value: undefined, key: 'a' })
  rerender({ value: undefined, key: 'a' })
  expect(result.current).toBe('Друга')
  rerender({ value: 'Третя', key: 'a' })
  expect(result.current).toBe('Третя')
})

it('данные о другом: прежние не показываются и при возврате', () => {
  const { result, rerender } = render('Перша', 'a')
  rerender({ value: undefined, key: 'b' })
  expect(result.current).toBeUndefined()
  rerender({ value: undefined, key: 'a' })
  expect(result.current).toBeUndefined()
})
