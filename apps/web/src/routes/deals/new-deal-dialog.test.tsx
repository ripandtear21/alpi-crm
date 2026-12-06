import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { DealLabelsApiProvider } from '../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  type FakeDealLabelsApi,
  fakeDealLabelsApi,
} from '../../components/deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from '../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { DealsApiError } from './deals-api.ts'
import { type FakeDealsApi, fakeDealsApi, ORGANIZATION_ID } from './fake-deals-api.ts'

// Окно «Нова угода» (тикет crm-pipedrive-look/22): организация (по умолчанию — организация
// выбранного контакта, новая — из поиска), ожидаемая дата закрытия и метки уходят в
// `POST /v1/deals`; отказ API по этим полям показывается у поля. Окно открывается кнопкой
// «+ Угода» канбана в настоящем дереве маршрутов (вошедший пользователь, подставные API).

const HOT = dealLabel({ name: 'Гарячий клієнт', color: 'red', position: 1 })
const VIP = dealLabel({ name: 'VIP', color: 'purple', position: 2 })

async function openDialog({
  api = fakeDealsApi(),
  labels = fakeDealLabelsApi({ labels: [HOT, VIP] }),
  language = 'uk',
}: {
  api?: FakeDealsApi
  labels?: FakeDealLabelsApi
  language?: Language
} = {}) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/deals'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: api,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <TasksApiProvider api={fakeTasksApi()}>
          <DealLabelsApiProvider api={labels}>
            <RouterProvider router={router} />
          </DealLabelsApiProvider>
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  // Первый показ канбана (дерево маршрутов, воронки, колонки) под нагрузкой дольше секунды.
  const button = await screen.findByRole(
    'button',
    { name: language === 'uk' ? '+ Угода' : '+ Сделка' },
    { timeout: 5000 },
  )
  fireEvent.click(button)
  const form = await screen.findByRole('form', {
    name: language === 'uk' ? 'Нова угода' : 'Новая сделка',
  })
  return { api, labels, form }
}

/** Контакт «Марко Вигаданий» из поиска подставного API (его организация — ORGANIZATION_ID). */
async function chooseMarko(form: HTMLElement) {
  fireEvent.change(within(form).getByRole('combobox', { name: 'Контакт' }), {
    target: { value: 'Мар' },
  })
  fireEvent.mouseDown(await within(form).findByRole('option', { name: /Марко Вигаданий/ }))
}

/** Поле «Мітки»: список флажков LabelPicker (его группа «Мітки») с подписью и ошибкой. */
async function labelsField(form: HTMLElement, name = 'Мітки') {
  const group = await within(form).findByRole('group', { name })
  return group.closest('.ui-field') as HTMLElement
}

const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))

describe('окно «Нова угода»: организация, дата закрытия, метки', { timeout: 20_000 }, () => {
  it('организация подставляется от контакта; метки и дата уходят в POST, созданная сделка их имеет', async () => {
    const { api, form } = await openDialog()
    // До выбора контакта организации нет — поле поиска.
    expect(within(form).getByRole('combobox', { name: 'Організація' })).toBeTruthy()
    await chooseMarko(form)
    expect(await within(form).findByText('ТОВ «Вигадана школа»')).toBeTruthy()
    expect(within(form).queryByRole('combobox', { name: 'Організація' })).toBeNull()

    fireEvent.click(await within(form).findByRole('checkbox', { name: 'VIP' }))
    fireEvent.click(within(form).getByRole('checkbox', { name: 'Гарячий клієнт' }))
    fireEvent.change(within(form).getByLabelText('Очікувана дата закриття'), {
      target: { value: '2026-12-31' },
    })
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({
      contactId: '00000000-0000-4000-9400-000000000002',
      organizationId: ORGANIZATION_ID,
      expectedCloseDate: '2026-12-31',
      // В порядке справочника, а не нажатий.
      labelIds: [HOT.id, VIP.id],
    })
    const created = api.deals[0]
    expect(created?.organizationName).toBe('ТОВ «Вигадана школа»')
    expect(created?.labelIds).toEqual([HOT.id, VIP.id])
    // Карточка канбана созданной сделки — с организацией и полоской меток.
    const card = await within(
      await screen.findByRole('region', { name: 'Етап Новий лід' }),
    ).findByRole('article', { name: 'Марко Вигаданий —' })
    expect(within(card).getByText('ТОВ «Вигадана школа»')).toBeTruthy()
    expect(await within(card).findByRole('img', { name: 'Гарячий клієнт, VIP' })).toBeTruthy()
  })

  it('новая организация создаётся из поиска и уходит в POST; пустые поля не отправляются', async () => {
    const { api, form } = await openDialog()
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Ірина' },
    })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Організація' }), {
      target: { value: 'Нова школа' },
    })
    fireEvent.mouseDown(
      await within(form).findByRole('option', { name: 'Створити організацію «Нова школа»' }),
    )
    expect(await within(form).findByText('Нова школа')).toBeTruthy()
    const createdOrganization = api.organizations.find((org) => org.name === 'Нова школа')
    expect(api.calls).toEqual([{ action: 'createOrganization', value: 'Нова школа' }])
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const sent = api.calls[1]?.value as Record<string, unknown>
    expect(sent.organizationId).toBe(createdOrganization?.id)
    expect(sent).not.toHaveProperty('expectedCloseDate')
    expect(sent).not.toHaveProperty('labelIds')
  })

  it('выбранная вручную организация не меняется при смене контакта; «Прибрати» — без организации', async () => {
    const { api, form } = await openDialog()
    fireEvent.change(within(form).getByRole('combobox', { name: 'Організація' }), {
      target: { value: 'Вигад' },
    })
    fireEvent.mouseDown(await within(form).findByRole('option', { name: 'ТОВ «Вигадана школа»' }))
    fireEvent.click(within(form).getByRole('button', { name: 'Прибрати організацію' }))
    await chooseMarko(form)
    // Пользователь сам убрал организацию — организация контакта не возвращается.
    expect(within(form).getByRole('combobox', { name: 'Організація' })).toBeTruthy()
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).not.toHaveProperty('organizationId')
  })

  it('отказ API по меткам (422) — у поля «Мітки», по дате (400) — у поля даты', async () => {
    const { api, form } = await openDialog()
    await chooseMarko(form)
    fireEvent.click(await within(form).findByRole('checkbox', { name: 'VIP' }))
    api.failNext = new DealsApiError(422, 'DEAL_LABEL_LIMIT_REACHED')
    submit()
    const labelsGroup = await labelsField(form)
    expect((await within(labelsGroup).findByRole('alert')).textContent).toBe(
      'Угоді можна поставити не більше 20 міток.',
    )

    api.failNext = new DealsApiError(400, 'INVALID_DEAL', { path: 'expectedCloseDate' })
    const date = within(form).getByLabelText('Очікувана дата закриття')
    fireEvent.change(date, { target: { value: '2026-12-31' } })
    submit()
    await waitFor(() => expect(date.getAttribute('aria-invalid')).toBe('true'))
    expect(within(labelsGroup).queryByRole('alert')).toBeNull()
    const note = document.getElementById(date.getAttribute('aria-describedby') ?? '')
    expect(note?.textContent).toBe('Перевірте поле «очікувана дата закриття».')
  })

  it('организации больше нет (404) — у поля «Організація»', async () => {
    const { api, form } = await openDialog()
    await chooseMarko(form)
    await within(form).findByText('ТОВ «Вигадана школа»')
    api.failNext = new DealsApiError(404, 'ORGANIZATION_NOT_FOUND')
    submit()
    const organization = within(form).getByRole('group', { name: 'Організація' })
    expect((await within(organization).findByRole('alert')).textContent).toBe(
      'Організації більше немає. Виберіть іншу.',
    )
  })

  it('порядок полей — как в Pipedrive: контакт, организация, название, сумма, воронка и этап, метки, дата', async () => {
    const { form } = await openDialog()
    const labels = await labelsField(form)
    const order = [
      within(form).getByRole('combobox', { name: 'Контакт' }),
      within(form).getByRole('combobox', { name: 'Організація' }),
      within(form).getByRole('textbox', { name: 'Назва' }),
      within(form).getByRole('textbox', { name: 'Сума' }),
      within(form).getByRole('combobox', { name: 'Воронка' }),
      within(form).getByRole('combobox', { name: 'Етап' }),
      labels,
      within(form).getByLabelText('Очікувана дата закриття'),
    ]
    for (let index = 1; index < order.length; index += 1) {
      const previous = order[index - 1] as HTMLElement
      const next = order[index] as HTMLElement
      expect(previous.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('по-русски — подписи новых полей', async () => {
    const { form } = await openDialog({ language: 'ru' })
    expect(within(form).getByRole('combobox', { name: 'Организация' })).toBeTruthy()
    expect((await labelsField(form, 'Метки')).textContent).toContain('Метки')
    expect(within(form).getByLabelText('Ожидаемая дата закрытия')).toBeTruthy()
  })

  it('axe: окно с организацией, метками и датой без нарушений', async () => {
    const { form } = await openDialog()
    await chooseMarko(form)
    await within(form).findByText('ТОВ «Вигадана школа»')
    await within(form).findByRole('checkbox', { name: 'VIP' })
    expect(await axeViolations(screen.getByRole('dialog'))).toEqual([])
  })
})
