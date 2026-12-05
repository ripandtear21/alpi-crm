import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NOTICE_HIDE_MS, Notice, useAutoHide } from './feedback.tsx'

// Автоскрытие сообщения под действием (тикет crm-filters/38): статус о сохранении и удалении
// фильтра исчезает через 5 секунд, новое сообщение начинает отсчёт заново, ошибка остаётся.

type Message = { kind: 'status' | 'alert'; text: string; autoHide?: true }

/** Экран в миниатюре: сообщение в состоянии и одна строка автоскрытия, как у списков. */
function Screen() {
  const [notice, setNotice] = useState<Message | null>(null)
  useAutoHide(notice?.autoHide ? notice : null, setNotice)
  return (
    <>
      <button
        type="button"
        onClick={() =>
          setNotice({ kind: 'status', text: 'Фільтр «Мої» збережено.', autoHide: true })
        }
      >
        Зберегти
      </button>
      <button type="button" onClick={() => setNotice({ kind: 'alert', text: 'Не вдалося.' })}>
        Помилка
      </button>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
    </>
  )
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useAutoHide', () => {
  it('статус о сохранении исчезает через 5 секунд', () => {
    render(<Screen />)
    fireEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
    expect(screen.getByRole('status').textContent).toBe('Фільтр «Мої» збережено.')
    act(() => vi.advanceTimersByTime(NOTICE_HIDE_MS - 1))
    expect(screen.queryByRole('status')).not.toBeNull()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.queryByRole('status')).toBeNull()
    expect(NOTICE_HIDE_MS).toBe(5000)
  })

  it('новое сообщение начинает отсчёт заново', () => {
    render(<Screen />)
    fireEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
    act(() => vi.advanceTimersByTime(4000))
    fireEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
    act(() => vi.advanceTimersByTime(4000))
    expect(screen.queryByRole('status')).not.toBeNull()
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('сообщение об ошибке остаётся', () => {
    render(<Screen />)
    fireEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
    fireEvent.click(screen.getByRole('button', { name: 'Помилка' }))
    act(() => vi.advanceTimersByTime(NOTICE_HIDE_MS * 3))
    expect(screen.getByRole('alert').textContent).toBe('Не вдалося.')
  })
})
