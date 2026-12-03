import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import type { NextTaskLabel } from '../../../components/next-task/next-task-badge.tsx'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { NextTaskCell } from './next-task-cell.tsx'

// Ячейка «Наступна задача» списка сделок (тикет crm-tasks/15): рядом с цветной меткой — дата
// ближайшей задачи и время, если оно есть, как в Pipedrive. Дата приходит из API уже в часовом
// поясе проекта (YYYY-MM-DD) и пояс браузера её не сдвигает.

function renderCell(nextTask: NextTaskLabel | null, language: Language = 'uk') {
  const view = render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient()}>
        <NextTaskCell
          nextTask={nextTask}
          projectId="project-1"
          currentUserId="user-1"
          deal={{ id: 'deal-1', title: 'Курс англійської' }}
        />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return view.container
}

describe('ячейка «Наступна задача»', () => {
  it('задача со временем — дата и время рядом с меткой', () => {
    const cell = renderCell({
      state: 'overdue',
      taskId: 'task-1',
      startDate: '2026-12-01',
      startTime: '09:30',
    })
    expect(screen.getByRole('button', { name: 'Наступна задача: прострочена' })).toBeTruthy()
    const when = cell.querySelector('time') as HTMLTimeElement
    expect(when.getAttribute('datetime')).toBe('2026-12-01T09:30')
    expect(when.textContent).toBe('1 груд., 09:30')
    expect(when.dataset.state).toBe('overdue')
  })

  it('задача на день — только дата; по-русски', () => {
    const cell = renderCell(
      { state: 'future', taskId: 'task-1', startDate: '2027-01-15', startTime: null },
      'ru',
    )
    const when = cell.querySelector('time') as HTMLTimeElement
    expect(when.getAttribute('datetime')).toBe('2027-01-15')
    expect(when.textContent).toBe('15 янв.')
  })

  it('у сделки без задач — значок ⚠ без даты', () => {
    const cell = renderCell({ state: 'none' })
    const badge = screen.getByRole('button', { name: 'Наступна задача: немає задач' })
    expect(badge.textContent).toBe('⚠')
    expect(cell.querySelector('time')).toBeNull()
  })

  it('задача вне охвата — метка без даты; выигранная сделка — пусто', () => {
    expect(renderCell({ state: 'today', hidden: true }).querySelector('time')).toBeNull()
    expect(renderCell(null).textContent).toBe('')
  })
})
