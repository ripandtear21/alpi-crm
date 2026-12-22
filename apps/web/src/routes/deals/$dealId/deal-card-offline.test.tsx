import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeContactsApi } from '../../../components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from '../../../components/custom-fields/custom-fields-api.tsx'
import { fakeCustomFieldsApi } from '../../../components/custom-fields/fake-custom-fields-api.ts'
import { ContactsApiProvider } from '../../../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from '../../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../../components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from '../../../components/timeline/fake-timeline-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeDealsApi } from '../fake-deals-api.ts'
import type { DealCard, DealChange } from './deal-card-api.ts'
import { DEAL_ID, fakeDealCardApi, ORGANIZATION_ID } from './fake-deal-card-api.ts'

// Правки карточки сделки без сети (тикет crm-pipedrive-look/77): сразу отказ, форма открыта,
// отмена работает, после появления сети сама правка не уходит. Настоящее дерево маршрутов;
// сеть пропадает и появляется событиями окна, как в браузере.

const NEW_ID = '00000000-0000-4000-9200-0000000000d2'
const NEW_NAME = 'Вигадана школа'
const OLD_NAME = 'Студія Мельник'
const OFFLINE = 'Немає мережі. Зміну не збережено: повторіть, коли зв’язок з’явиться.'
const UNKNOWN = 'Не вдалося виконати дію. Спробуйте ще раз.'

const goOffline = () => act(async () => void window.dispatchEvent(new Event('offline')))
/** Сеть появилась; отложенной правке хватило бы времени уйти. */
const goOnline = () =>
  act(async () => {
    window.dispatchEvent(new Event('online'))
    await new Promise((done) => setTimeout(done, 20))
  })

afterEach(() => onlineManager.setOnline(true))

async function renderCard() {
  const api = fakeDealCardApi()
  api.organizations.push({ id: NEW_ID, name: NEW_NAME, address: null, website: null, custom: {} })
  const sent: DealChange[] = []
  const update = api.update
  api.update = (projectId, dealId, change) => {
    sent.push(change)
    return update(projectId, dealId, change)
  }
  const contacts = fakeContactsApi({ contacts: [] })
  contacts.organizations = api.organizations
  contacts.organization = api.organization
  const timeline = fakeTimelineApi([])
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [`/p/alpi/deals/${DEAL_ID}`] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: fakeDealsApi(),
    dealCard: api,
    timeline,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fakeCustomFieldsApi()}>
          <ContactsApiProvider api={contacts}>
            <TasksApiProvider api={fakeTasksApi()}>
              <RouterProvider router={router} />
            </TasksApiProvider>
          </ContactsApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return { api, sent, timeline, update }
}

const pencil = () => screen.findByRole('button', { name: 'Змінити: Організація' })

/** Открытая правка организации с новым выбором. */
async function chooseNew(): Promise<HTMLElement> {
  fireEvent.click(await pencil())
  const form = await screen.findByRole('form', { name: 'Організація' })
  fireEvent.change(within(form).getByRole('combobox'), { target: { value: 'школа' } })
  fireEvent.mouseDown(await within(form).findByRole('option', { name: NEW_NAME }))
  return form
}

const press = (scope: HTMLElement, name: string) =>
  fireEvent.click(within(scope).getByRole('button', { name }))

const CANCELS: [string, (form: HTMLElement) => void][] = [
  ['«Скасувати»', (form) => press(form, 'Скасувати')],
  ['Escape', (form) => fireEvent.keyDown(within(form).getByRole('combobox'), { key: 'Escape' })],
]

describe('правки карточки сделки без сети (тикет crm-pipedrive-look/77)', () => {
  it.each(CANCELS)(
    'организация: отказ сразу, выбор на месте, %s закрывает; сеть появилась — запрос не ушёл',
    async (_name, cancel) => {
      const card = await renderCard()
      const form = await chooseNew()
      await goOffline()
      press(form, 'Зберегти')
      expect((await within(form).findByRole('alert')).textContent).toBe(OFFLINE)
      expect(form.getAttribute('aria-busy')).toBeNull()
      expect(within(form).getByText(NEW_NAME)).toBeTruthy()

      cancel(form)
      expect(screen.queryByRole('form', { name: 'Організація' })).toBeNull()
      expect(screen.getAllByRole('link', { name: OLD_NAME }).length).toBeGreaterThan(0)
      await goOnline()
      expect(card.sent).toEqual([])
      expect(card.api.deals[0]?.organizationId).toBe(ORGANIZATION_ID)
    },
  )

  it('организация: сеть появилась, форма открыта — сохраняет только новое нажатие, один раз', async () => {
    const card = await renderCard()
    const form = await chooseNew()
    await goOffline()
    press(form, 'Зберегти')
    await within(form).findByRole('alert')
    await goOnline()
    expect(card.sent).toEqual([])
    expect(within(form).getByText(NEW_NAME)).toBeTruthy()

    press(form, 'Зберегти')
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Організація' })).toBeNull())
    expect(card.sent).toEqual([{ organizationId: NEW_ID }])
  })

  it('название сделки: то же общее действие — отказ под шапкой, введённое на месте', async () => {
    const card = await renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Змінити назву' }))
    const form = await screen.findByRole('form', { name: 'Змінити назву' })
    const input = within(form).getByRole('textbox') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Без мережі' } })
    await goOffline()
    press(form, 'Зберегти')
    expect((await screen.findByRole('alert')).textContent).toBe(OFFLINE)
    expect(input.value).toBe('Без мережі')
    press(form, 'Скасувати')
    await goOnline()
    expect(card.sent).toEqual([])
    expect(screen.getByRole('heading', { level: 1 }).textContent).not.toContain('Без мережі')
  })

  it('лента карточки (файл) — своё действие, но правило то же: отказ сразу, потом сама не уходит', async () => {
    const card = await renderCard()
    let calls = 0
    // Без сети fetch браузера отклоняется сразу.
    card.timeline.uploadFile = async () => {
      calls += 1
      throw new TypeError('Failed to fetch')
    }
    fireEvent.click(screen.getByRole('tab', { name: 'Файл' }))
    const input = await screen.findByLabelText('Файл', { selector: 'input' })
    await goOffline()
    fireEvent.change(input, { target: { files: [new File(['x'], 'приклад.txt')] } })
    expect(await screen.findByText(UNKNOWN)).toBeTruthy()
    expect((input as HTMLInputElement).disabled).toBe(false)
    await goOnline()
    expect(calls).toBe(1)
  })

  it('сеть пропала во время запроса: отказ в форме, отмена работает; с сетью карточка показывает, что на сервере', async () => {
    const card = await renderCard()
    let drop: (error: Error) => void = () => {}
    let answer: Promise<DealCard> | undefined
    // Сервер правку принял, а ответ не дошёл.
    card.api.update = (...args) => {
      answer = card.update(...args)
      return new Promise((_resolve, reject) => {
        drop = reject
      })
    }
    const form = await chooseNew()
    press(form, 'Зберегти')
    await waitFor(() => expect(form.getAttribute('aria-busy')).toBe('true'))
    await answer
    await goOffline()
    // Запрос ушёл: пока он не закончился, отменить его нельзя.
    const cancel = within(form).getByRole('button', { name: 'Скасувати' }) as HTMLButtonElement
    expect(cancel.disabled).toBe(true)
    await act(async () => drop(new TypeError('Failed to fetch')))
    expect((await within(form).findByRole('alert')).textContent).toBe(UNKNOWN)
    expect(within(form).getByText(NEW_NAME)).toBeTruthy()
    press(form, 'Скасувати')
    expect(screen.queryByRole('form', { name: 'Організація' })).toBeNull()

    await goOnline()
    expect((await screen.findAllByRole('link', { name: NEW_NAME })).length).toBeGreaterThan(0)
  })
})
