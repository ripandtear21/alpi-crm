import { fireEvent, render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { DayColumn, type DayColumnTask, TASK_DRAG_TYPE } from './day-column.tsx'

// Колонка дня (тикет crm-tasks/05): задачи без времени и на несколько дней — строкой сверху,
// задачи со временем — по времени начала; подсвеченная задача отмечена aria-current.

function task(fields: Partial<DayColumnTask> & Pick<DayColumnTask, 'id' | 'subject'>) {
  return {
    startDate: '2026-12-10',
    startTime: null,
    endDate: '2026-12-10',
    endTime: null,
    busy: 'busy' as const,
    doneAt: null,
    ...fields,
  }
}

function renderDay(tasks: DayColumnTask[], highlightId?: string) {
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <DayColumn
        date="2026-12-10"
        tasks={tasks}
        highlightId={highlightId ?? null}
        label="День: Я Менеджер, 10 грудня"
      />
    </I18nextProvider>,
  )
  return screen.getByRole('region', { name: 'День: Я Менеджер, 10 грудня' })
}

describe('Колонка дня', () => {
  it('без времени и на несколько дней — сверху; со временем — по началу', () => {
    const day = renderDay([
      task({ id: 't1', subject: 'Пізня зустріч', startTime: '16:00', endTime: '17:00' }),
      task({ id: 't2', subject: 'Підготувати договір' }),
      task({ id: 't3', subject: 'Ранковий дзвінок', startTime: '09:00', endTime: '09:15' }),
      task({
        id: 't4',
        subject: 'Виставка',
        startDate: '2026-12-09',
        startTime: '10:00',
        endDate: '2026-12-11',
        endTime: '18:00',
      }),
    ])
    const allDay = within(day).getByRole('list', { name: 'Без часу' })
    const timed = within(day).getByRole('list', { name: 'За часом' })
    expect(
      within(allDay)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([expect.stringContaining('Підготувати договір'), expect.stringContaining('Виставка')])
    const rows = within(timed)
      .getAllByRole('listitem')
      .map((item) => item.textContent)
    expect(rows).toEqual([
      expect.stringContaining('Ранковий дзвінок'),
      expect.stringContaining('Пізня зустріч'),
    ])
    expect(rows[0]).toContain('09:00–09:15')
    expect(allDay.compareDocumentPosition(timed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('задачи в одно время стоят рядом и делят ширину, отдельная — на всю ширину', () => {
    const day = renderDay([
      task({ id: 't1', subject: 'Доплата', startTime: '11:30', endTime: '12:00' }),
      task({ id: 't2', subject: 'Дзвінок', startTime: '11:30', endTime: '12:00' }),
      task({ id: 't3', subject: 'Зустріч', startTime: '15:00', endTime: '16:00' }),
    ])
    const styleOf = (subject: string) =>
      (within(day).getByText(subject, { exact: false }).closest('li') as HTMLElement).style
    expect([styleOf('Доплата').left, styleOf('Дзвінок').left].sort()).toEqual([
      'calc(0% + 2px)',
      'calc(50% + 2px)',
    ])
    expect(styleOf('Доплата').width).toBe('calc(50% - 4px)')
    expect(styleOf('Дзвінок').width).toBe('calc(50% - 4px)')
    expect(styleOf('Зустріч').left).toBe('calc(0% + 2px)')
    expect(styleOf('Зустріч').width).toBe('calc(100% - 4px)')
  })

  it('задача на 15 минут — блок не ниже строки текста, время и название в одну строку', () => {
    const day = renderDay([
      task({ id: 't1', subject: 'Ранковий дзвінок', startTime: '09:00', endTime: '09:15' }),
      task({ id: 't2', subject: 'Нарада', startTime: '11:00', endTime: '12:00' }),
    ])
    const block = (subject: string) =>
      within(day).getByText(subject, { exact: false }).closest('li') as HTMLElement
    const short = block('Ранковий дзвінок')
    expect(short.textContent).toBe('09:00–09:15 Ранковий дзвінок')
    // Сетка — 24 часа по 40 px (day-column.css); строка блока — 18 px текста и 2 px рамки.
    const heightPx = (Number.parseFloat(short.style.height) / 100) * 24 * 40
    expect(Math.round(heightPx * 1000) / 1000).toBeGreaterThanOrEqual(20)
    // Короче часа — одна строка с обрезкой (day-column__block--short); час и длиннее — переносится.
    expect(short.classList.contains('day-column__block--short')).toBe(true)
    expect(block('Нарада').classList.contains('day-column__block--short')).toBe(false)
  })

  it('подсвечивает задачу формы', () => {
    const day = renderDay(
      [
        task({ id: 't1', subject: 'Чужа', startTime: '10:00', endTime: '11:00' }),
        task({ id: 'draft', subject: 'Нова', startTime: '12:00', endTime: '12:30' }),
      ],
      'draft',
    )
    const current = within(day)
      .getAllByRole('listitem')
      .filter((item) => item.getAttribute('aria-current') === 'true')
    expect(current.map((item) => item.textContent)).toEqual([expect.stringContaining('Нова')])
  })

  it('календарь: задача без права не тащится и не несёт id; с правом — несёт', () => {
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <DayColumn
          date="2026-12-10"
          label="четвер, 10 грудня"
          tasks={[
            task({ id: 'own', subject: 'Своя', startTime: '10:00', endTime: '11:00' }),
            task({ id: 'foreign', subject: 'Чужа', startTime: '12:00', endTime: '13:00' }),
          ]}
          actions={{
            canDrag: (item) => item.id === 'own',
            onDrop: () => {},
            onOpen: () => {},
          }}
        />
      </I18nextProvider>,
    )
    const carried = (subject: string) => {
      const data = new Map<string, string>()
      const item = screen.getByText(subject, { exact: false }).closest('li')
      if (!item) throw new Error(subject)
      const started = fireEvent.dragStart(item, {
        dataTransfer: {
          setData: (type: string, value: string) => data.set(type, value),
          getData: (type: string) => data.get(type) ?? '',
          types: [],
        },
      })
      return { draggable: item.getAttribute('draggable'), started, id: data.get(TASK_DRAG_TYPE) }
    }
    expect(carried('Чужа')).toEqual({ draggable: 'false', started: false, id: undefined })
    expect(carried('Своя')).toEqual({ draggable: 'true', started: true, id: 'own' })
  })

  it('пустой день — текст «Немає задач»', () => {
    const day = renderDay([])
    expect(within(day).getByText('Немає задач на цей день')).toBeTruthy()
  })
})
