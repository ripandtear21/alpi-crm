import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { fakePreferencesApi } from '../../format/fake-preferences-api.ts'
import { FormatProvider } from '../../format/format-provider.tsx'
import type { PreferencesApi } from '../../format/preferences-api.ts'
import { createI18n } from '../../i18n/index.ts'
import { computerDay } from '../../test/project-clock.ts'
import { settle } from '../../test/settle.ts'
import { typePart, typeWhole } from '../date-input/type-date.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { fakeFromPipedriveApi } from '../from-pipedrive/fake-from-pipedrive-api.ts'
import { FromPipedriveApiProvider } from '../from-pipedrive/from-pipedrive-api.tsx'
import {
  fakeValueListsApi,
  listValue,
  slowValueListsApi,
} from '../value-lists/fake-value-lists-api.ts'
import { type ValueListsApi, ValueListsApiProvider } from '../value-lists/value-lists-api.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from './fake-tasks-api.ts'
import { TaskDialog } from './task-dialog.tsx'
import { TaskForm, type TaskFormProps } from './task-form.tsx'
import { TasksApiProvider } from './tasks-api-context.tsx'

// Форма задачи (тикет crm-tasks/05): какой запрос уходит в API для задачи на время, на день и
// на несколько дней, «тривалість», «виконано» с «Результат», подстановка из сделки, архивный
// тип и календарь дня ответственного справа.

/** `preferences` — личные настройки формата; без них — dmy и 24h. */
function renderForm(
  api: FakeTasksApi,
  props: Partial<TaskFormProps> = {},
  preferences?: PreferencesApi,
  values: ValueListsApi = fakeValueListsApi(),
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const saved: unknown[] = []
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <FormatProvider api={preferences} userId={ids.me} projectId="project-1">
          <ValueListsApiProvider api={values}>
            <TasksApiProvider api={api}>
              <TaskForm
                projectId="project-1"
                currentUserId={ids.me}
                anchor={{ entity: 'deals', id: ids.deal }}
                onSaved={(task) => saved.push(task)}
                {...props}
              />
            </TasksApiProvider>
          </ValueListsApiProvider>
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { saved }
}

/** Форма готова: типы загружены (кнопка первого типа на месте). */
async function form() {
  await screen.findByRole('button', { name: 'Дзвінок' })
  return screen.getByRole('form', { name: 'Нова задача' })
}

function setValue(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function fieldValue(label: string): string {
  return (screen.getByLabelText(label) as HTMLInputElement).value
}

async function save(api: FakeTasksApi) {
  const before = api.calls.create.length
  await userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
  await waitFor(() => expect(api.calls.create.length).toBe(before + 1))
  return api.calls.create.at(-1)
}

describe('Форма задачи: запрос создания', () => {
  // Тикет crm-deals/24: поле не обрезает вставленное молча — лишнее видно, и задача не уходит.
  it('заметка: 100 000 символов уходит целиком, длиннее — отказ с числом лишних', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    const field = () => screen.getByLabelText('Нотатка')
    setValue('Нотатка', 'ї'.repeat(100_001))
    expect(field().getAttribute('aria-invalid')).toBe('true')
    await userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
    const alerts = await screen.findAllByRole('alert')
    expect(alerts.map((alert) => alert.textContent?.replace(/\s/g, ' '))).toEqual([
      'Задовго: 100 001 символів, можна до 100 000. Приберіть 1.',
      'Нотатка: Задовго: 100 001 символів, можна до 100 000. Приберіть 1.',
    ])
    expect(api.calls.create).toHaveLength(0)

    setValue('Нотатка', 'ї'.repeat(100_000))
    expect((await save(api))?.note).toHaveLength(100_000)
  })

  it('задача на время: тип, тема, дата, «з — по», сделка с контактом и организацией', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    await userEvent.click(screen.getByRole('button', { name: 'Зустріч' }))
    await userEvent.type(screen.getByLabelText('Тема'), 'Пробне заняття')
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '10:00')
    // Время начала без конца — конец через 30 хвилин.
    expect(fieldValue('Час закінчення')).toBe('10:30')
    expect(fieldValue('Дата закінчення')).toBe('2026-12-10')
    await userEvent.selectOptions(screen.getByLabelText('Важливість'), 'high')
    await userEvent.type(screen.getByLabelText('Нотатка'), 'Взяти підручник')

    expect(await save(api)).toEqual({
      typeId: ids.meeting,
      subject: 'Пробне заняття',
      startDate: '2026-12-10',
      startTime: '10:00',
      endDate: '2026-12-10',
      endTime: '10:30',
      priority: 'high',
      busy: 'busy',
      note: 'Взяти підручник',
      location: null,
      ownerId: ids.me,
      dealId: ids.deal,
      organizationId: ids.organization,
      contactIds: [ids.contact],
    })
  })

  // Тикет crm-deals/23: место — текст; только адрес https без имени в нём открывается ссылкой.
  it('место: текст — без ссылки, адрес https — ссылкой в новой вкладке без адреса CRM', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    const link = () => screen.queryByRole('link', { name: /Відкрити посилання/ })
    for (const text of [
      'вул. Тестова, 12',
      'http://meet.example.com/a',
      'javascript:alert(1)',
      'https://bank.example.com@other.example.com/',
      'https://meet.example.com/a кімната 2',
    ]) {
      setValue('Місце', text)
      expect(link(), text).toBeNull()
    }
    setValue('Місце', ' https://meet.example.com/alpi?x=1 ')
    expect(link()?.textContent).toBe('Відкрити посилання: meet.example.com')
    expect(link()?.getAttribute('href')).toBe('https://meet.example.com/alpi?x=1')
    expect(link()?.getAttribute('target')).toBe('_blank')
    expect(link()?.getAttribute('rel')).toBe('noopener noreferrer')
    expect((await save(api))?.location).toBe('https://meet.example.com/alpi?x=1')
  })

  it('задача на день: без времени уходит пустое startTime, не 00:00', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-11')

    const body = await save(api)
    expect(body).toMatchObject({
      typeId: ids.call,
      subject: null,
      startDate: '2026-12-11',
      startTime: null,
      endDate: '2026-12-11',
      endTime: null,
    })
  })

  it('задача на несколько дней: конец в другой день', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '09:00')
    setValue('Дата закінчення', '2026-12-12')
    setValue('Час закінчення', '18:00')

    expect(await save(api)).toMatchObject({
      startDate: '2026-12-10',
      startTime: '09:00',
      endDate: '2026-12-12',
      endTime: '18:00',
    })
  })

  it('«тривалість» пересчитывает конец, перенос начала сохраняет длительность', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '10:00')
    await userEvent.selectOptions(screen.getByLabelText('Тривалість'), '60')
    expect(fieldValue('Час закінчення')).toBe('11:00')

    setValue('Час початку', '23:30')
    expect(fieldValue('Дата закінчення')).toBe('2026-12-11')
    expect(fieldValue('Час закінчення')).toBe('00:30')

    await userEvent.selectOptions(screen.getByLabelText('Тривалість'), '90')
    expect(fieldValue('Час закінчення')).toBe('01:00')

    expect(await save(api)).toMatchObject({
      startDate: '2026-12-10',
      startTime: '23:30',
      endDate: '2026-12-11',
      endTime: '01:00',
    })
  })

  it('галочка «виконано» с «Результат» закрывает задачу после создания', async () => {
    const api = fakeTasksApi()
    const { saved } = renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    await userEvent.click(screen.getByLabelText('Позначити як виконане'))
    await screen.findByRole('option', { name: 'Не відповідає' })
    await userEvent.selectOptions(screen.getByLabelText('Результат'), 'no_answer')
    await save(api)

    await waitFor(() => expect(api.calls.complete).toHaveLength(1))
    const created = api.tasks[0]
    expect(api.calls.complete[0]).toEqual({ taskId: created?.id, result: 'no_answer' })
    expect(created?.doneAt).not.toBeNull()
    await waitFor(() => expect(saved).toHaveLength(1))
  })

  it('архивный результат стоит у своей задачи, а новой не предлагается (тикет crm-tasks/19)', async () => {
    const values = fakeValueListsApi({
      taskResults: [
        listValue({ code: 'completed', nameUk: 'Готово', position: 1 }),
        listValue({ code: 'old', nameUk: 'Старе', position: 2, archivedAt: '2026-12-01T10:00Z' }),
      ],
    })
    const offered = () =>
      within(screen.getByLabelText('Результат'))
        .getAllByRole('option')
        .map((option) => option.textContent)
    const api = fakeTasksApi()
    const task = fakeTask({ doneAt: '2026-12-09T10:00:00.000Z', result: 'old' })
    renderForm(api, { task }, undefined, values)
    await screen.findByRole('option', { name: 'Готово' })
    expect(offered()).toEqual(['Не вказано', 'Готово', 'Старе'])
    expect(fieldValue('Результат')).toBe('old')
    cleanup()

    renderForm(api, {}, undefined, values)
    await form()
    await userEvent.click(screen.getByLabelText('Позначити як виконане'))
    await screen.findByRole('option', { name: 'Готово' })
    expect(offered()).toEqual(['Не вказано', 'Готово'])
  })

  it('результаты загружаются — сказано под полем; отказ — ошибка и повтор (тикет crm-tasks/19)', async () => {
    const { api: values, fail } = slowValueListsApi()
    renderForm(fakeTasksApi(), {}, undefined, values)
    await form()
    await userEvent.click(screen.getByLabelText('Позначити як виконане'))
    const select = screen.getByLabelText('Результат')
    expect(within(select).getAllByRole('option')).toHaveLength(1)
    const loading = screen.getByText('Завантаження…')
    expect(loading.getAttribute('role')).toBe('status')
    expect(select.getAttribute('aria-describedby')).toBe(loading.id)

    fail()
    const alert = await screen.findByText('Не вдалося завантажити список значень.')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(select.getAttribute('aria-describedby')).toBe(alert.id)
    expect(screen.queryByText('Завантаження…')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Спробувати ще раз' }))
    expect(await within(select).findByRole('option', { name: 'Не відповідає' })).toBeTruthy()
    expect(screen.queryByText('Не вдалося завантажити список значень.')).toBeNull()
    expect(select.getAttribute('aria-describedby')).toBeNull()
  })

  it('без галочки «виконано» задача остаётся открытой', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    expect(screen.queryByLabelText('Результат')).toBeNull()
    await save(api)
    expect(api.calls.complete).toHaveLength(0)
  })
})

// Тикет crm-pipedrive-look/87.
describe('Форма задачи: без даты (тикет crm-tasks/16)', () => {
  const undated = () => screen.getByRole('checkbox', { name: 'Без дати' }) as HTMLInputElement
  const disabled = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).disabled
  const NO_DATE = { startDate: null, startTime: null, endDate: null, endTime: null }

  it('«Без дати» — уходят пустые начало, конец и время; снятая отметка возвращает прежние', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    // Новая задача, как и раньше, — на сегодня: дату убирают сами.
    expect(undated().checked).toBe(false)
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '10:00')
    setValue('Дата закінчення', '2026-12-12')
    setValue('Час закінчення', '11:00')

    await userEvent.click(undated())
    expect(fieldValue('Дата початку')).toBe('')
    for (const label of ['Час початку', 'Час закінчення', 'Дата закінчення']) {
      expect(fieldValue(label), label).toBe('')
      expect(disabled(label), label).toBe(true)
    }
    expect(disabled('Тривалість')).toBe(true)
    expect(await save(api)).toMatchObject(NO_DATE)

    await userEvent.click(undated())
    expect(fieldValue('Дата початку')).toBe('2026-12-10')
    expect(fieldValue('Час початку')).toBe('10:00')
    expect(fieldValue('Дата закінчення')).toBe('2026-12-12')
    expect(fieldValue('Час закінчення')).toBe('11:00')
  })

  it('стёртая дата — то же самое; другая дата после неё сохраняет время и длительность', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '10:00')
    setValue('Час закінчення', '11:30')
    setValue('Дата початку', '')
    expect(undated().checked).toBe(true)
    setValue('Дата початку', '2026-12-15')
    expect(await save(api)).toMatchObject({
      startDate: '2026-12-15',
      startTime: '10:00',
      endDate: '2026-12-15',
      endTime: '11:30',
    })
  })

  it('задача без даты: снять отметку — сегодня; сохранить без изменений — без запроса; снять дату у другой — четыре поля', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({ subject: 'Колись', startDate: null })
    const dated = fakeTask({ startDate: '2026-12-10', startTime: '10:00', endTime: '10:30' })
    api.tasks.push(task, dated)
    const press = () => userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
    const { saved } = renderForm(api, { task })
    await screen.findByRole('form', { name: 'Змінити задачу' })
    expect(undated().checked).toBe(true)
    await press()
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(api.calls.update).toEqual([])
    await userEvent.click(undated())
    expect(fieldValue('Дата початку')).toBe(computerDay())
    expect(fieldValue('Дата закінчення')).toBe(computerDay())
    cleanup()

    renderForm(api, { task: dated })
    await screen.findByRole('form', { name: 'Змінити задачу' })
    await userEvent.click(undated())
    await press()
    await waitFor(() => expect(api.calls.update).toEqual([{ taskId: dated.id, change: NO_DATE }]))
  })
})

describe('Форма задачи: недописанные дата и время', () => {
  const press = () => userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
  const input = (label: string) => screen.getByLabelText(label)

  it.each([
    ['Дата початку', 'Введіть дату повністю або очистьте поле.'],
    ['Час початку', 'Введіть час повністю (ГГ:ХХ) або очистьте поле.'],
    ['Час закінчення', 'Введіть час повністю (ГГ:ХХ) або очистьте поле.'],
    ['Дата закінчення', 'Введіть дату повністю або очистьте поле.'],
  ])('«%s» недописано — ошибка с названием поля, запроса нет', async (label, text) => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '10:00')
    typePart(input(label))
    expect(document.body.textContent).not.toContain('unfinished')
    await press()
    expect(screen.getByRole('alert').textContent).toBe(`${label}: ${text}`)
    expect(input(label).getAttribute('aria-invalid')).toBe('true')
    expect(api.calls.create).toEqual([])
  })

  it('начало переписывают по частям: конец и длительность не теряются', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '10:00')
    setValue('Дата закінчення', '2026-12-12')
    setValue('Час закінчення', '11:00')
    typePart(input('Час початку'))
    typePart(input('Дата початку'))
    expect(fieldValue('Дата закінчення')).toBe('2026-12-12')
    expect(fieldValue('Час закінчення')).toBe('11:00')
    typeWhole(input('Дата початку'), '2026-12-15')
    typeWhole(input('Час початку'), '12:00')
    expect(await save(api)).toMatchObject({
      startDate: '2026-12-15',
      startTime: '12:00',
      endDate: '2026-12-17',
      endTime: '13:00',
    })
  })

  it.each(['0026-12-10', '20265-12-10'])('год вне границ (%s) — отказ', async (day) => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    typeWhole(input('Дата початку'), day)
    await press()
    expect(screen.getByRole('alert').textContent).toBe(
      'Дата початку: Рік має бути від 1800 до 2999.',
    )
    expect(api.calls.create).toEqual([])
  })

  it('стёртое целиком время — задача на день', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '10:00')
    typePart(input('Час початку'))
    typeWhole(input('Час початку'), '')
    expect(await save(api)).toMatchObject({ startTime: null, endTime: null })
  })
})

describe('Форма задачи: подстановка и типы', () => {
  it('из карточки сделки подставлены сделка, её основной контакт и организация', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    const deal = screen.getByRole('group', { name: 'Угода' })
    const people = screen.getByRole('group', { name: 'Люди' })
    const organization = screen.getByRole('group', { name: 'Організація' })
    expect(await within(deal).findByText('Курс англійської')).toBeTruthy()
    expect(await within(people).findByText('Олена Тестова')).toBeTruthy()
    expect(await within(organization).findByText('ТОВ Тестова школа')).toBeTruthy()
  })

  it('сделка без контакта (тикет crm-deals/21): подставлены сделка и организация, людей нет', async () => {
    const api = fakeTasksApi()
    for (const deal of api.deals) deal.primaryContactId = null
    renderForm(api)
    await form()
    const organization = screen.getByRole('group', { name: 'Організація' })
    expect(await within(organization).findByText('ТОВ Тестова школа')).toBeTruthy()
    const people = screen.getByRole('group', { name: 'Люди' })
    expect(within(people).queryByText('Олена Тестова')).toBeNull()
    expect(document.body.textContent).not.toContain('null')
  })

  it('вне окна (вкладка ленты) «Зберегти» — маленькая, в самой форме', async () => {
    renderForm(fakeTasksApi())
    const fields = await form()
    const saveButton = within(fields).getByRole('button', { name: 'Зберегти' })
    expect(saveButton.closest('.task-form__actions')).not.toBeNull()
    expect(saveButton.classList.contains('ui-button--sm')).toBe(true)
  })

  it('архивного типа нет среди кнопок; порядок — из настроек', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    const types = within(screen.getByRole('group', { name: 'Тип' })).getAllByRole('button')
    expect(types.map((button) => button.getAttribute('aria-label'))).toEqual(['Дзвінок', 'Зустріч'])
    expect(screen.queryByRole('button', { name: 'Дожим' })).toBeNull()
  })

  // Тикет crm-pipedrive-look/81.
  it('привязка: «Нічого не знайдено» — только после ответа сервера', async () => {
    const api = fakeTasksApi()
    let answer = () => {}
    api.search = () =>
      new Promise((resolve) => {
        answer = () => resolve([])
      })
    renderForm(api)
    await form()
    await userEvent.type(screen.getByLabelText('Знайти людину'), 'Щось')
    await new Promise((done) => setTimeout(done, 400))
    expect(screen.queryByText('Нічого не знайдено')).toBeNull()
    answer()
    expect(await screen.findByText('Нічого не знайдено')).toBeTruthy()
  })

  // Тикет crm-pipedrive-look/86: прежний пустой ответ относился к прежнему тексту.
  it('привязка: после пустого ответа новый поиск не говорит «Нічого не знайдено» до своего', async () => {
    const api = fakeTasksApi()
    const answers: (() => void)[] = []
    api.search = () => new Promise((resolve) => answers.push(() => resolve([])))
    renderForm(api)
    await form()
    const field = screen.getByLabelText('Знайти людину')
    fireEvent.change(field, { target: { value: 'Щось' } })
    await waitFor(() => expect(answers).toHaveLength(1))
    answers[0]?.()
    expect(await screen.findByText('Нічого не знайдено')).toBeTruthy()

    fireEvent.change(field, { target: { value: 'Щось інше' } })
    expect(screen.queryByText('Нічого не знайдено')).toBeNull()
    await waitFor(() => expect(answers).toHaveLength(2))
    expect(screen.queryByText('Нічого не знайдено')).toBeNull()
    answers[1]?.()
    expect(await screen.findByText('Нічого не знайдено')).toBeTruthy()
  })

  it('убранного человека нет в запросе; найденного — добавляет', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    await screen.findByText('Олена Тестова')
    await userEvent.click(screen.getByRole('button', { name: 'Прибрати «Олена Тестова»' }))
    await userEvent.type(screen.getByLabelText('Знайти людину'), 'Петро')
    await userEvent.click(await screen.findByRole('option', { name: 'Петро Пробний' }))
    setValue('Дата початку', '2026-12-10')

    expect(await save(api)).toMatchObject({ contactIds: [ids.otherContact] })
  })
})

describe('Календар дня відповідального', () => {
  function seed(api: FakeTasksApi) {
    api.tasks.push(
      fakeTask({
        subject: 'Зустріч з батьками',
        startDate: '2026-12-10',
        startTime: '12:00',
        endTime: '13:00',
      }),
      fakeTask({ subject: 'Підготувати договір', startDate: '2026-12-10' }),
      fakeTask({ subject: 'Інший день', startDate: '2026-12-11', startTime: '09:00' }),
      fakeTask({
        subject: 'Дзвінок Олени',
        startDate: '2026-12-10',
        startTime: '15:00',
        endTime: '15:30',
        ownerId: ids.olena,
      }),
    )
  }

  it('показывает задачи ответственного на дату, задачи на день — сверху', async () => {
    const api = fakeTasksApi()
    seed(api)
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    const day = screen.getByRole('region', { name: 'Календар дня' })

    const allDay = await within(day).findByRole('list', { name: 'Без часу' })
    const timed = within(day).getByRole('list', { name: 'За часом' })
    await within(timed).findByText('Зустріч з батьками')
    expect(within(allDay).getByText('Підготувати договір')).toBeTruthy()
    expect(within(day).queryByText('Інший день')).toBeNull()
    expect(within(day).queryByText('Дзвінок Олени')).toBeNull()
    // Строка «без часу» — над сеткой часов.
    expect(allDay.compareDocumentPosition(timed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('новая задача подсвечена в дне', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    setValue('Час початку', '10:00')
    const day = screen.getByRole('region', { name: 'Календар дня' })
    const timed = await within(day).findByRole('list', { name: 'За часом' })
    const draft = within(timed)
      .getAllByRole('listitem')
      .find((item) => item.getAttribute('aria-current') === 'true')
    expect(draft?.textContent).toContain('10:00')
  })

  it('смена ответственного перечитывает день', async () => {
    const api = fakeTasksApi()
    seed(api)
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    const day = screen.getByRole('region', { name: 'Календар дня' })
    await within(day).findByText('Зустріч з батьками')

    await userEvent.selectOptions(screen.getByLabelText('Відповідальний'), ids.olena)

    await within(day).findByText('Дзвінок Олени')
    expect(within(day).queryByText('Зустріч з батьками')).toBeNull()
    expect(api.calls.list).toContainEqual(
      expect.objectContaining({
        owner: ids.olena,
        from: '2026-12-10',
        to: '2026-12-10',
        done: 'all',
      }),
    )
  })
})

describe('Календар дня: смена даты', () => {
  it('смена даты начала перечитывает день', async () => {
    const api = fakeTasksApi()
    api.tasks.push(
      fakeTask({ subject: 'Десяте грудня', startDate: '2026-12-10', startTime: '12:00' }),
      fakeTask({ subject: 'Одинадцяте грудня', startDate: '2026-12-11', startTime: '09:00' }),
    )
    renderForm(api)
    await form()
    setValue('Дата початку', '2026-12-10')
    const day = screen.getByRole('region', { name: 'Календар дня' })
    await within(day).findByText('Десяте грудня')

    setValue('Дата початку', '2026-12-11')

    await within(day).findByText('Одинадцяте грудня')
    expect(within(day).queryByText('Десяте грудня')).toBeNull()
    expect(api.calls.list).toContainEqual(
      expect.objectContaining({ owner: ids.me, from: '2026-12-11', to: '2026-12-11' }),
    )
  })
})

describe('Окно задачи', () => {
  const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

  /** `client` — кэш страницы: тот же, когда окно открывают снова. */
  function renderDialog(api: FakeTasksApi, taskId: string, client = newClient()) {
    const closed: number[] = []
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <QueryClientProvider client={client}>
          <TasksApiProvider api={api}>
            <FromPipedriveApiProvider api={fakeFromPipedriveApi()}>
              <TaskDialog
                open
                onClose={() => closed.push(1)}
                projectId="project-1"
                currentUserId={ids.me}
                taskId={taskId}
              />
            </FromPipedriveApiProvider>
          </TasksApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    )
    return { closed, client }
  }

  // Тикет crm-build/35: смена пояса в другой вкладке перечитывает все данные проекта.
  it('связь оборвалась при перечитывании — открытая форма и введённое остаются', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({ subject: 'Дзвінок клієнту' })
    api.tasks.push(task)
    const { client } = renderDialog(api, task.id)
    await userEvent.type(await screen.findByDisplayValue('Дзвінок клієнту'), ' зранку')
    const get = vi.spyOn(api, 'get').mockRejectedValue(new Error('Failed to fetch'))
    await act(() => client.invalidateQueries())
    await waitFor(() => expect(get).toHaveBeenCalled())
    await settle()
    expect(screen.getByDisplayValue('Дзвінок клієнту зранку')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('задачу удалили, а в кэше она есть — вместо живой формы ответ сервера', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({ subject: 'Дзвінок клієнту' })
    api.tasks.push(task)
    const { client } = renderDialog(api, task.id)
    await screen.findByDisplayValue('Дзвінок клієнту')
    cleanup()
    api.tasks.length = 0
    renderDialog(api, task.id, client)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Задачу не знайдено або вона поза вашим охопленням.',
    )
    expect(screen.queryByRole('form')).toBeNull()
  })

  it('задача не прочитана — причина вместо формы', async () => {
    renderDialog(fakeTasksApi(), '00000000-0000-4000-9500-000000000001')
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.queryByRole('form')).toBeNull()
  })

  it('изменение задачи отправляет только изменённые поля и закрывает окно', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({
      subject: 'Дзвінок клієнту',
      startDate: '2026-12-10',
      startTime: '10:00',
      endTime: '10:30',
      dealId: ids.deal,
      contactIds: [ids.contact],
    })
    api.tasks.push(task)
    const { closed } = renderDialog(api, task.id)

    const subject = await screen.findByDisplayValue('Дзвінок клієнту')
    expect(screen.getByRole('form', { name: 'Змінити задачу' })).toBeTruthy()
    expect(await screen.findByText('Курс англійської')).toBeTruthy()
    await userEvent.clear(subject)
    await userEvent.type(subject, 'Передзвонити')
    await userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(api.calls.update).toHaveLength(1))
    expect(api.calls.update[0]).toEqual({ taskId: task.id, change: { subject: 'Передзвонити' } })
    expect(api.calls.create).toHaveLength(0)
    await waitFor(() => expect(closed).toHaveLength(1))
  })

  it('задача со старым годом 0026: другое поле правится, дата не проверяется заново', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({ subject: 'Стара', startDate: '0026-12-10', endDate: '0026-12-10' })
    api.tasks.push(task)
    renderDialog(api, task.id)
    const subject = await screen.findByDisplayValue('Стара')
    await userEvent.type(subject, ' задача')
    await userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls.update).toHaveLength(1))
    expect(api.calls.update[0]?.change).toEqual({ subject: 'Стара задача' })
  })

  it('«Скасувати» и «Зберегти» — в подвале окна, вне прокручиваемого тела (тикет crm-pipedrive-look/49)', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({ subject: 'Дзвінок клієнту' })
    api.tasks.push(task)
    const { closed } = renderDialog(api, task.id)
    await screen.findByDisplayValue('Дзвінок клієнту')

    const dialog = screen.getByRole('dialog', { name: 'Змінити задачу' })
    const foot = dialog.querySelector('.ui-dialog__foot')
    const buttons = [...(foot?.querySelectorAll('button') ?? [])]
    expect(buttons.map((button) => button.textContent)).toEqual(['Скасувати', 'Зберегти'])
    const [cancel, saveButton] = buttons
    expect(saveButton?.className).toBe('ui-button ui-button--primary')
    expect(cancel?.className).toBe('ui-button ui-button--secondary')
    expect(dialog.querySelector('.ui-dialog__body .task-form__actions')).toBeNull()
    // Кнопка вне <form> отправляет форму атрибутом form.
    expect(saveButton?.getAttribute('form')).toBe(
      screen.getByRole('form', { name: 'Змінити задачу' }).id,
    )
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Скасувати' }))
    expect(closed).toHaveLength(1)
  })

  it('снятая галочка «виконано» открывает задачу снова', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({ doneAt: '2026-12-09T10:00:00.000Z', result: 'connected' })
    api.tasks.push(task)
    renderDialog(api, task.id)

    const done = await screen.findByLabelText('Позначити як виконане')
    expect((done as HTMLInputElement).checked).toBe(true)
    await userEvent.click(done)
    await userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(api.calls.reopen).toEqual([task.id]))
    expect(api.calls.update).toHaveLength(0)
  })
})

describe('Календар дня: формат даты и времени (тикет crm-pipedrive-look/39)', () => {
  async function dayOf(preferences?: PreferencesApi) {
    const api = fakeTasksApi()
    api.tasks.push(
      fakeTask({
        subject: 'Зустріч',
        startDate: '2026-12-10',
        startTime: '15:13',
        endDate: '2026-12-10',
        endTime: '16:00',
      }),
    )
    renderForm(api, {}, preferences)
    await form()
    setValue('Дата початку', '2026-12-10')
    const day = screen.getByRole('region', { name: 'Календар дня' })
    const item = (await within(day).findByText('Зустріч', { exact: false })).closest('li')
    return { title: () => day.querySelector('h3')?.textContent, item: () => item?.textContent }
  }

  it('dmy и 24h: «10 груд.», «15:13–16:00»', async () => {
    const { title, item } = await dayOf()
    expect(title()).toBe('10 груд.')
    expect(item()).toContain('15:13–16:00')
  })

  it('стёртая дата начала — вместо дня «Без дати», форма на месте (модулю формата не передаётся)', async () => {
    await dayOf()
    setValue('Дата початку', '')
    const day = screen.getByRole('region', { name: 'Календар дня' })
    expect(within(day).getByRole('heading').textContent).toBe('Без дати')
    expect(within(day).queryByRole('list')).toBeNull()
    expect(screen.getByRole('form', { name: 'Нова задача' })).toBeTruthy()
  })

  it('us и 12h: «Dec 10», «3:13 PM–4:00 PM»', async () => {
    const { title, item } = await dayOf(
      fakePreferencesApi({ language: 'uk', dateFormat: 'us', timeFormat: '12h' }),
    )
    await waitFor(() => expect(title()).toBe('Dec 10'))
    expect(item()).toContain('3:13\u00a0PM–4:00\u00a0PM')
  })
})

/** Доступное имя поля: aria-labelledby, aria-label или его <label>. */
function accessibleName(control: Element): string {
  const by = control.getAttribute('aria-labelledby')
  if (by) {
    return by
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
      .trim()
  }
  const label = control.getAttribute('aria-label')
  if (label) return label
  const labels = (control as HTMLInputElement).labels
  return Array.from(labels ?? [], (item) => item.textContent ?? '')
    .join(' ')
    .trim()
}

/** Видимые подписи формы: подписи полей и групп без скрытых только для читалки. */
function visibleCaptions(fields: HTMLElement): string[] {
  return Array.from(fields.querySelectorAll('.ui-field__label, .task-form__label'))
    .filter((caption) => !caption.matches('.visually-hidden, .vh'))
    .map((caption) => {
      // Подпись поиска с полем внутри (Combobox): видимый текст — без скрытой части.
      const hidden = caption.querySelector(':scope > .vh, :scope > .visually-hidden')
      return hidden ? '' : (caption.textContent ?? '').trim()
    })
    .filter((text) => text !== '')
}

// Тикет crm-pipedrive-look/58: подписи формы задачи одного стиля и без дублей; время — одной
// строкой [дата][час] – [час][дата] (Pipedrive §5.3); типы — рядом чипов с «▾».
describe('Форма задачи: подписи и сетка полей', () => {
  it('у каждого поля одна подпись: доступные имена полей и видимые подписи не повторяются', async () => {
    renderForm(fakeTasksApi())
    const fields = await form()
    const controls = Array.from(fields.querySelectorAll('input, select, textarea'))
    const names = controls.map(accessibleName)
    expect(names.every((name) => name !== '')).toBe(true)
    expect(new Set(names).size).toBe(names.length)

    const captions = visibleCaptions(fields)
    expect(new Set(captions).size).toBe(captions.length)
    expect(captions).toEqual(
      expect.arrayContaining(['Тема', 'Тип', 'Час', 'Важливість', 'Показувати як', 'Тривалість']),
    )
    // Двойных подписей «Початок» / «Дата початку» больше нет: у полей времени — только имя.
    for (const gone of ['Початок', 'Кінець', 'Дата початку', 'Час закінчення']) {
      expect(captions).not.toContain(gone)
    }
  })

  it('время — одной строкой: [дата початку][час початку] – [час закінчення][дата закінчення]', async () => {
    renderForm(fakeTasksApi())
    await form()
    const time = screen.getByRole('group', { name: 'Час' })
    const inputs = time.querySelectorAll('.task-form__time input')
    const order = Array.from(inputs, (input) => accessibleName(input))
    expect(order).toEqual(['Дата початку', 'Час початку', 'Час закінчення', 'Дата закінчення'])
    expect(time.textContent).toContain('–')
    // Все поля формы — обычной высоты, без уменьшенных.
    expect(document.querySelector('.task-form .ui-input--sm, .task-form .ui-select--sm')).toBeNull()
  })

  it('«Важливість», «Показувати як» и «Тривалість» — одним рядом узких полей', async () => {
    renderForm(fakeTasksApi())
    await form()
    const labels = ['Важливість', 'Показувати як', 'Тривалість']
    const rows = labels.map((label) => screen.getByLabelText(label).closest('.task-form__row'))
    expect(rows[0]).not.toBeNull()
    expect(new Set(rows).size).toBe(1)
    for (const label of labels) {
      const field = screen.getByLabelText(label).closest('.ui-field')
      expect(field?.classList.contains('task-form__narrow')).toBe(true)
    }
  })

  it('типы — ряд чипов одного выбора с видимой подписью «Тип», без «Усі»', async () => {
    const api = fakeTasksApi()
    renderForm(api)
    await form()
    const types = screen.getByRole('group', { name: 'Тип' })
    expect(types.classList.contains('task-type-chips')).toBe(true)
    expect(within(types).queryByRole('button', { name: 'Усі' })).toBeNull()
    const pressed = (name: string) =>
      within(types).getByRole('button', { name }).getAttribute('aria-pressed')
    await userEvent.click(within(types).getByRole('button', { name: 'Зустріч' }))
    expect(pressed('Зустріч')).toBe('true')
    expect(pressed('Дзвінок')).toBe('false')
    setValue('Дата початку', '2026-12-10')
    expect(await save(api)).toMatchObject({ typeId: ids.meeting })
  })

  it('axe: форма с рядом времени и типов — без нарушений', async () => {
    renderForm(fakeTasksApi())
    const fields = await form()
    expect(await axeViolations(fields)).toEqual([])
  })
})
