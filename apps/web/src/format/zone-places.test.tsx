import type { FilterCondition } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ConditionDraft, ConditionRow } from '../components/filter-menu/condition-row.tsx'
import { MergeList } from '../components/merge/undo-merge.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../components/task-form/fake-tasks-api.ts'
import { TaskForm } from '../components/task-form/task-form.tsx'
import type { Task } from '../components/task-form/tasks-api.ts'
import { TasksApiProvider } from '../components/task-form/tasks-api-context.tsx'
import { taskDue } from '../components/timeline/focus.tsx'
import { createI18n } from '../i18n/index.ts'
import { MomentInput, useMomentField } from '../routes/deals/moment-field.tsx'
import { ChangeText } from '../routes/settings/history/change-text.tsx'
import { fakeTaskCalendarApi } from '../routes/tasks/calendar/fake-calendar-api.ts'
import { TasksCalendarPage } from '../routes/tasks/calendar/tasks-calendar-page.tsx'
import { InZones } from '../test/in-zones.tsx'
import { settle } from '../test/settle.ts'
import { fakePreferencesApi } from './fake-preferences-api.ts'
import { FormatProvider } from './format-provider.tsx'
import type { PreferencesApi } from './preferences-api.ts'
import { rememberZone } from './remembered-zone.ts'
import { zonesOf } from './zones.ts'

// Места экрана, где важен пояс (тикет crm-build/35): две пары глаз на одну задачу, день проекта у дат
// продажи, подсказки фильтра. Проект — в Киеве; компьютер всех — в Токио: его часы ничего не решают.
// «Сейчас» — 10 декабря 2026, 23:30 UTC: в Киеве и Мадриде уже 11-е, в Нью-Йорке ещё 10-е.

const NOW = '2026-12-10T23:30:00Z'
const MADRID = 'Europe/Madrid'
const NEW_YORK = 'America/New_York'

beforeEach(() => {
  vi.stubEnv('TZ', 'Asia/Tokyo')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(NOW))
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label)
const setValue = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } })
const times = () =>
  `${field('Дата початку').value} ${field('Час початку').value} – ${field('Час закінчення').value} ${field('Дата закінчення').value}`
const marks = () => [...document.querySelectorAll('.zone-mark')].map((mark) => mark.textContent)

function taskForm(api: FakeTasksApi, task?: Task) {
  return (
    <TasksApiProvider api={api}>
      <TaskForm
        projectId="project-1"
        currentUserId={ids.me}
        anchor={{ entity: 'deals', id: ids.deal }}
        onSaved={() => {}}
        {...(task ? { task } : {})}
      />
    </TasksApiProvider>
  )
}

async function openForm(personal: string | null, api: FakeTasksApi, task?: Task) {
  cleanup()
  render(<InZones personal={personal}>{taskForm(api, task)}</InZones>)
  await screen.findByRole('button', { name: 'Дзвінок' })
}

async function save(sent: () => number) {
  const before = sent()
  fireEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
  await waitFor(() => expect(sent()).toBe(before + 1))
}

describe('форма задачи', () => {
  it('одна задача: у каждого своими часами; изменили время — уходит тот же момент часами проекта', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({ startDate: '2026-12-10', startTime: '01:30', endTime: '02:15' })
    api.tasks.push(task)
    await openForm(null, api, task)
    expect(times()).toBe('2026-12-10 01:30 – 02:15 2026-12-10')
    expect(marks()).toEqual([])
    expect(document.querySelector('.task-form__zone')).toBeNull()

    await openForm(NEW_YORK, api, task)
    expect(times()).toBe('2026-12-09 18:30 – 19:15 2026-12-09')
    expect(marks()).toEqual(['GMT-5'])
    expect(document.querySelector('.zone-mark')?.getAttribute('title')).toBe(
      'Ваш часовий пояс: America/New York',
    )
    setValue('Час початку', '19:30')
    await save(() => api.calls.update.length)
    expect(api.calls.update.at(-1)?.change).toEqual({ startTime: '02:30', endTime: '03:15' })
  })

  it('дату и время не трогали — в запросе их нет, и в повторный час осени тоже', async () => {
    const api = fakeTasksApi()
    // 1 ноября 07:20 и 08:20 в Киеве — оба 01:20 в Нью-Йорке: первый из них обратно не перевести.
    const task = fakeTask({ startDate: '2026-11-01', startTime: '07:20', endTime: '07:50' })
    task.endDate = '2026-11-01'
    api.tasks.push(task)
    await openForm(NEW_YORK, api, task)
    expect(times()).toBe('2026-11-01 01:20 – 01:50 2026-11-01')
    setValue('Тема', 'Інша тема')
    await save(() => api.calls.update.length)
    expect(api.calls.update.at(-1)?.change).toEqual({ subject: 'Інша тема' })
  })

  it('новая задача: день — смотрящего, а не проекта и не компьютера; введённое — его часами', async () => {
    const api = fakeTasksApi()
    await openForm(NEW_YORK, api)
    expect(field('Дата початку').value).toBe('2026-12-10')
    setValue('Час початку', '20:00')
    await save(() => api.calls.create.length)
    expect(api.calls.create.at(-1)).toMatchObject({
      startDate: '2026-12-11',
      startTime: '03:00',
      endDate: '2026-12-11',
      endTime: '03:30',
    })
    await openForm(null, api)
    expect(field('Дата початку').value).toBe('2026-12-11')
  })

  it('задача на день и без даты — одна дата у всех', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({ startDate: '2026-12-10' })
    for (const personal of [null, NEW_YORK, 'Asia/Tokyo']) {
      await openForm(personal, api, task)
      expect(times()).toBe('2026-12-10  –  2026-12-10')
    }
    await openForm(NEW_YORK, api)
    await save(() => api.calls.create.length)
    expect(api.calls.create.at(-1)).toMatchObject({ startDate: '2026-12-10', startTime: null })
  })

  it.each([
    ['свой пояс сбросили', MADRID, null, 'GMT+1', '10:00'],
    ['выбрали свой', null, MADRID, 'GMT+2', '09:00'],
  ])('%s при открытой форме: введённое — прежними часами', async (_, before, after, mark, sent) => {
    const preferences = fakePreferencesApi({ timeZone: before })
    const tasks = fakeTasksApi()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const shell = (api: PreferencesApi, children: ReactNode) => (
      <I18nextProvider i18n={createI18n('uk')}>
        <QueryClientProvider client={client}>
          <FormatProvider api={api} userId="user-1" projectId="project-1" timeZone="Europe/Kyiv">
            {children}
          </FormatProvider>
        </QueryClientProvider>
      </I18nextProvider>
    )
    rememberZone('user-1', before)
    render(shell(preferences, taskForm(tasks)))
    await screen.findByRole('button', { name: 'Дзвінок' })
    setValue('Дата початку', '2026-12-15')
    setValue('Час початку', '09:00')
    expect(marks()).toEqual(before === null ? [] : [mark])

    // Пояс сменили в другой вкладке.
    preferences.saved.timeZone = after
    await act(async () => {
      rememberZone('user-1', after)
      window.dispatchEvent(new Event('storage'))
    })
    await waitFor(() => expect(preferences.reads).toHaveLength(2))
    await settle()
    expect(times()).toBe('2026-12-15 09:00 – 09:30 2026-12-15')
    // Подпись видна: часы этой формы — уже не те, что на остальном экране.
    expect(marks()).toEqual([mark])
    await save(() => tasks.calls.create.length)
    expect(tasks.calls.create.at(-1)).toMatchObject({ startDate: '2026-12-15', startTime: sent })
  })
})

describe('срок задачи и «сегодня»', () => {
  const due = (task: Partial<Task>, personal: string | null) =>
    taskDue(fakeTask(task), zonesOf('Europe/Kyiv', personal))

  it('задача на день: просрочена и «сегодня» — по дню смотрящего', () => {
    const day = { startDate: '2026-12-10' }
    expect(due(day, null)).toBe('overdue')
    expect(due(day, MADRID)).toBe('overdue')
    expect(due(day, NEW_YORK)).toBe('today')
    expect(due({ startDate: '2026-12-11' }, NEW_YORK)).toBe('future')
    expect(due({ startDate: '2026-12-11' }, null)).toBe('today')
  })

  it('задача со временем просрочена у всех разом: момент один', () => {
    const past = { startDate: '2026-12-11', startTime: '01:00', endTime: '01:29' }
    const next = { startDate: '2026-12-11', startTime: '01:00', endTime: '01:31' }
    for (const personal of [null, MADRID, NEW_YORK, 'Asia/Tokyo']) {
      expect(due({ ...past, endDate: '2026-12-11' }, personal)).toBe('overdue')
      expect(due({ ...next, endDate: '2026-12-11' }, personal)).toBe('today')
    }
  })
})

describe('календарь задач', () => {
  async function openCalendar(personal: string | null, tasks: FakeTasksApi) {
    cleanup()
    render(
      <InZones personal={personal}>
        <TasksApiProvider api={tasks}>
          <TasksCalendarPage
            api={fakeTaskCalendarApi(tasks, '2026-12-10', ids.me)}
            projectId="project-1"
            projectCode="ALPI"
            userId={ids.me}
          />
        </TasksApiProvider>
      </InZones>,
    )
    await screen.findByText('Пізній дзвінок', { exact: false })
  }

  it('задача стоит в дне и часе смотрящего; подпись пояса — только у того, чьи часы другие', async () => {
    const tasks = fakeTasksApi()
    tasks.tasks.push(
      fakeTask({
        subject: 'Пізній дзвінок',
        startDate: '2026-12-11',
        startTime: '01:30',
        endDate: '2026-12-11',
        endTime: '02:30',
      }),
    )
    const place = () => {
      const block = screen.getByText('Пізній дзвінок', { exact: false }).closest('li')
      return [block?.closest('section')?.getAttribute('aria-label'), block?.textContent]
    }
    await openCalendar(null, tasks)
    expect(place()[0]).toContain('11 грудня 2026')
    expect(place()[1]).toContain('01:30–02:30')
    expect(marks()).toEqual([])

    await openCalendar(NEW_YORK, tasks)
    expect(place()[0]).toContain('10 грудня 2026')
    expect(place()[1]).toContain('18:30–19:30')
    expect(marks()).toEqual(['GMT-5'])

    // Перетащили на 10:00 — своих, а не проекта; длительность прежняя.
    const hours = screen.getByRole('region', { name: /10 грудня 2026 — за годинами$/ })
    const data = new Map<string, string>()
    const dataTransfer = {
      get types() {
        return [...data.keys()]
      },
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
    }
    const block = screen.getByText('Пізній дзвінок', { exact: false }).closest('li') as HTMLElement
    const target = hours.querySelector('[data-time="10:00"]') as HTMLElement
    fireEvent.dragStart(block, { dataTransfer })
    fireEvent.dragOver(target, { dataTransfer })
    fireEvent.drop(target, { dataTransfer })
    await waitFor(() => expect(tasks.calls.update).toHaveLength(1))
    expect(tasks.calls.update[0]?.change).toEqual({
      startDate: '2026-12-10',
      startTime: '17:00',
      endDate: '2026-12-10',
      endTime: '18:00',
    })
  })
})

function Moments({ onRead }: { onRead: (moments: string) => void }) {
  const created = useMomentField('viewer')
  const won = useMomentField('project')
  return (
    <>
      <MomentInput label="Створена" field={created} />
      <MomentInput label="Дата виграшу" field={won} />
      <button type="button" onClick={() => onRead(`${created.read()} ${won.read()}`)}>
        Надіслати
      </button>
    </>
  )
}

describe('день проекта: даты выигрыша, проигрыша и окно отката', () => {
  it('дата выигрыша — часами проекта, создания — своими; чей пояс, сказано под полем', () => {
    const read = vi.fn<(moments: string) => void>()
    render(
      <InZones personal={NEW_YORK}>
        <Moments onRead={read} />
      </InZones>,
    )
    expect(field('Створена').value).toBe('2026-12-10T18:30')
    expect(field('Дата виграшу').value).toBe('2026-12-11T01:30')
    expect(screen.getByText('Ваш часовий пояс: America/New York (GMT-5)')).toBeTruthy()
    expect(screen.getByText('Часовий пояс проєкту: Europe/Kyiv (GMT+2)')).toBeTruthy()
    setValue('Створена', '2026-12-09T12:00')
    setValue('Дата виграшу', '2026-12-09T12:00')
    fireEvent.click(screen.getByRole('button', { name: 'Надіслати' }))
    expect(read).toHaveBeenCalledWith('2026-12-09T17:00:00.000Z 2026-12-09T10:00:00.000Z')

    cleanup()
    render(
      <InZones personal={null}>
        <Moments onRead={read} />
      </InZones>,
    )
    expect(field('Створена').value).toBe('2026-12-11T01:30')
    expect(document.querySelector('.ui-field__hint')).toBeNull()
  })

  it('журнал изменений: выигрыш и время задачи — часами проекта с подписью, создание — своими', () => {
    const change = (name: string, value: string) => (
      <p>
        <ChangeText
          projectId="project-1"
          item={{ entityType: 'deal', field: name, change: { from: null, to: value } }}
          name={() => null}
        />
      </p>
    )
    const all = (
      <>
        {change('wonAt', '2026-12-01T23:30:00Z')}
        {change('startTime', '10:00')}
        {change('createdAt', '2026-12-01T23:30:00Z')}
      </>
    )
    const texts = () => [...document.querySelectorAll('p')].map((p) => p.textContent)
    render(<InZones personal={NEW_YORK}>{all}</InZones>)
    expect(texts()[0]).toContain('02.12.2026 01:30 GMT+2')
    expect(texts()[1]).toContain('10:00 GMT+2')
    expect(texts()[2]).toContain('01.12.2026 18:30')
    cleanup()
    render(<InZones personal={null}>{all}</InZones>)
    expect(texts()[0]).toContain('02.12.2026 01:30')
    expect(texts().join('')).not.toContain('GMT')
  })

  it('последний день отката слияния — один у всех', () => {
    const list = (
      <MergeList
        ns="contact-card"
        headingId="merges"
        block={{ section: 's', head: 'h' }}
        items={[
          {
            id: 'merge-1',
            mergedAt: '2026-11-10T23:30:00Z',
            undoUntil: '2026-12-10T23:30:00Z',
          } as never,
        ]}
        mergedName={() => 'Олена Тестова'}
        canUndo={false}
        renderUndo={() => null}
      />
    )
    render(<InZones personal={NEW_YORK}>{list}</InZones>)
    expect(screen.getByRole('listitem').textContent).toContain('11.12.2026')
    expect(marks()).toEqual(['GMT+2'])
    cleanup()
    render(<InZones personal={null}>{list}</InZones>)
    expect(screen.getByRole('listitem').textContent).toContain('11.12.2026')
    expect(marks()).toEqual([])
  })
})

describe('даты в фильтре', () => {
  const VIEWER_DAY = 'Рахуємо за часовим поясом того, хто дивиться'

  function openRow(personal: string | null, condition: FilterCondition) {
    cleanup()
    const onChange = vi.fn<(next: ConditionDraft) => void>()
    render(
      <InZones personal={personal}>
        <ConditionRow
          entity="deals"
          options={{}}
          customFields={[]}
          condition={{ value: undefined, ...condition }}
          onChange={onChange}
          onRemove={() => {}}
        />
      </InZones>,
    )
    const row = document.querySelector<HTMLElement>('fieldset.filter-condition') as HTMLElement
    return { row, onChange }
  }

  it('точная дата — день проекта у каждого; чей это день, сказано только тому, чьи часы другие', () => {
    // Полночь 10 декабря в Киеве.
    const exact: FilterCondition = { field: 'wonAt', op: 'gt', value: '2026-12-09T22:00:00.000Z' }
    for (const personal of [null, NEW_YORK]) {
      const { row, onChange } = openRow(personal, exact)
      const date = within(row).getByLabelText<HTMLInputElement>('Значення')
      expect(date.value).toBe('2026-12-10')
      fireEvent.change(date, { target: { value: '2026-07-01' } })
      expect(onChange.mock.calls.at(-1)?.[0].value).toBe('2026-06-30T21:00:00.000Z')
      expect(row.textContent?.includes('Часовий пояс проєкту: Europe/Kyiv (GMT+2)')).toBe(
        personal !== null,
      )
      expect(row.textContent).not.toContain(VIEWER_DAY)
    }
  })

  it('«сьогодні» — день того, кто смотрит: об этом сказано тому, чьи часы не как у проекта', () => {
    const today: FilterCondition = { field: 'createdAt', op: 'eq', value: { relative: 'today' } }
    expect(openRow(NEW_YORK, today).row.textContent).toContain(VIEWER_DAY)
    expect(openRow(null, today).row.textContent).not.toContain(VIEWER_DAY)
    expect(openRow('Europe/Helsinki', today).row.textContent).not.toContain(VIEWER_DAY)
    const now: FilterCondition = { field: 'createdAt', op: 'lt', value: { relative: 'now' } }
    expect(openRow(NEW_YORK, now).row.textContent).not.toContain(VIEWER_DAY)
  })
})
