import { describe, expect, it } from 'vitest'
import type { DayColumnTask } from './day-column.tsx'
import { addDays, coversDay, mondayOf, taskMove } from './task-move.ts'

// Перенос задачи перетаскиванием (тикет crm-tasks/10): длительность сохраняется, строка
// «без часу» снимает время у задачи из сетки, клетка месяца меняет только день.

function task(fields: Partial<DayColumnTask> = {}): DayColumnTask {
  return {
    id: 't1',
    subject: 'Дзвінок',
    startDate: '2026-12-08',
    startTime: '10:00',
    endDate: '2026-12-08',
    endTime: '11:30',
    busy: 'busy',
    doneAt: null,
    ...fields,
  }
}

describe('даты календаря', () => {
  it('addDays переходит через месяц и год', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02')
    expect(addDays('2026-12-01', -1)).toBe('2026-11-30')
  })

  it('неделя — с понедельника', () => {
    expect(mondayOf('2026-12-10')).toBe('2026-12-07')
    expect(mondayOf('2026-12-07')).toBe('2026-12-07')
    expect(mondayOf('2026-12-13')).toBe('2026-12-07')
  })
})

describe('taskMove', () => {
  it('на 15:00 другого дня: новое начало, конец — через ту же длительность', () => {
    expect(taskMove(task(), { date: '2026-12-09', time: '15:00' })).toEqual({
      startDate: '2026-12-09',
      startTime: '15:00',
      endDate: '2026-12-09',
      endTime: '16:30',
    })
  })

  it('длительность через полночь переносит дату конца', () => {
    expect(taskMove(task(), { date: '2026-12-09', time: '23:30' })).toEqual({
      startDate: '2026-12-09',
      startTime: '23:30',
      endDate: '2026-12-10',
      endTime: '01:00',
    })
  })

  it('задача со временем без конца остаётся без конца', () => {
    expect(taskMove(task({ endTime: null }), { date: '2026-12-09', time: '15:00' })).toEqual({
      startDate: '2026-12-09',
      startTime: '15:00',
      endDate: '2026-12-09',
      endTime: null,
    })
  })

  it('задача без времени на сетку — 30 минут, как новая в форме', () => {
    expect(
      taskMove(task({ startTime: null, endTime: null }), { date: '2026-12-09', time: '15:00' }),
    ).toEqual({
      startDate: '2026-12-09',
      startTime: '15:00',
      endDate: '2026-12-09',
      endTime: '15:30',
    })
  })

  it('в строку «без часу» — время снимается, число дней то же', () => {
    expect(taskMove(task(), { date: '2026-12-10', time: null })).toEqual({
      startDate: '2026-12-10',
      startTime: null,
      endDate: '2026-12-10',
      endTime: null,
    })
    expect(
      taskMove(task({ startTime: null, endTime: null, endDate: '2026-12-10' }), {
        date: '2026-12-11',
        time: null,
      }),
    ).toEqual({ startDate: '2026-12-11', startTime: null, endDate: '2026-12-13', endTime: null })
  })

  // Тикет crm-build/35: звонок 16:30–17:30 в Киеве у человека в Токио идёт через полночь.
  it('из строки «без часу» в неё же — тот же час, обе даты сдвигаются', () => {
    const overnight = task({ startTime: '23:30', endDate: '2026-12-09', endTime: '00:30' })
    expect(taskMove(overnight, { date: '2026-12-10', time: null })).toEqual({
      startDate: '2026-12-10',
      startTime: '23:30',
      endDate: '2026-12-11',
      endTime: '00:30',
    })
  })

  it('задача без даты получает день, куда её бросили; на сетку — ещё и 30 минут', () => {
    const undated = task({ startDate: null, startTime: null, endDate: null, endTime: null })
    const day = { startDate: '2026-12-15', startTime: null, endDate: '2026-12-15', endTime: null }
    expect(taskMove(undated, { date: '2026-12-15' })).toEqual(day)
    expect(taskMove(undated, { date: '2026-12-15', time: null })).toEqual(day)
    expect(taskMove(undated, { date: '2026-12-15', time: '23:45' })).toEqual({
      startDate: '2026-12-15',
      startTime: '23:45',
      endDate: '2026-12-16',
      endTime: '00:15',
    })
    expect(coversDay(undated, '2026-12-15')).toBe(false)
  })

  it('в клетку месяца — тот же час, обе даты сдвигаются', () => {
    expect(taskMove(task({ endDate: '2026-12-09' }), { date: '2026-12-15' })).toEqual({
      startDate: '2026-12-15',
      startTime: '10:00',
      endDate: '2026-12-16',
      endTime: '11:30',
    })
  })
})
