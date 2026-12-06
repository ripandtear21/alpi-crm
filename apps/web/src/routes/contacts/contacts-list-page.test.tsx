import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeContactsApi, sampleContact } from '../../components/contact-form/fake-contacts-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { ContactsApiProvider } from '../../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeContactRow, fakeListsApi } from '../deals/list/fake-lists-api.ts'
import type { ContactRow } from '../deals/list/lists-api.ts'

// «+ Людина» в списке контактов (тикет crm-pipedrive-look/20) в настоящем дереве маршрутов:
// подставные клиенты списков и контактов; созданный контакт попадает и в выдачу списка.
// Имена вымышленные.

afterEach(cleanup)

function withoutCreate(permissions: RolePermissions): RolePermissions {
  return {
    ...permissions,
    actions: {
      ...permissions.actions,
      contacts: permissions.actions.contacts.filter((action) => action !== 'create'),
    },
  }
}

async function renderContacts(
  permissions: RolePermissions = fullPermissions(),
  rows: ContactRow[] = [fakeContactRow({ firstName: 'Ірина', lastName: 'Мельник' })],
) {
  const lists = fakeListsApi({ contacts: rows }, permissions)
  const contacts = fakeContactsApi({
    contacts: [sampleContact({ phones: ['+380671234567'] })],
  })
  // Созданный контакт — и в выдаче списка, как на сервере.
  const create = contacts.createContact.bind(contacts)
  contacts.createContact = async (projectId, input) => {
    const created = await create(projectId, input)
    lists.rows.contacts.push(
      fakeContactRow({
        id: created.id,
        firstName: created.firstName,
        lastName: created.lastName,
        phone: created.phones[0] ?? null,
      }),
    )
    return created
  }
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/contacts'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <ContactsApiProvider api={contacts}>
          <RouterProvider router={router} />
        </ContactsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('table', { name: /за фільтром/ })
  return { lists, contacts }
}

function fill(dialog: HTMLElement, label: string, value: string) {
  fireEvent.change(within(dialog).getByLabelText(label), { target: { value } })
}

describe('«+ Людина» в списке контактов', () => {
  it('создаёт контакт: он в списке, сообщение со ссылкой на карточку', async () => {
    const { contacts } = await renderContacts()
    fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    fill(dialog, "Ім'я", 'Остап')
    fill(dialog, 'Прізвище', 'Вигаданий')
    fill(dialog, 'Телефон (основний)', '067 555 44 33')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(contacts.calls).toEqual(['createContact'])
    const created = contacts.contacts.at(-1)
    const link = await within(screen.getByRole('status')).findByRole('link', {
      name: 'Остап Вигаданий',
    })
    expect(link.getAttribute('href')).toBe(`/p/alpi/contacts/${created?.id}`)
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Остап Вигаданий' })
  })

  it('дубль телефона — предупреждение со ссылкой на существующий контакт, как в форме', async () => {
    const { contacts } = await renderContacts()
    fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    fill(dialog, "Ім'я", 'Остап')
    fill(dialog, 'Телефон (основний)', '+380 67 123 45 67')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))

    const alert = await within(dialog).findByRole('alert')
    expect(within(alert).getByRole('link', { name: 'Відкрити існуючий' })).toBeTruthy()
    expect(contacts.calls).toEqual([])
  })

  it('без права «контакти: створювати» кнопки нет', async () => {
    await renderContacts(withoutCreate(fullPermissions()))
    expect(screen.queryByRole('button', { name: '+ Людина' })).toBeNull()
  })

  it('кнопка и окно — без нарушений axe', async () => {
    await renderContacts()
    const button = await screen.findByRole('button', { name: '+ Людина' })
    expect(await axeViolations(button.closest('.list-head') as Element)).toEqual([])
    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    expect(await axeViolations(dialog)).toEqual([])
  })
})

// Колонки как в Pipedrive (тикет crm-pipedrive-look/19): набор и порядок по умолчанию, числа
// сделок, дата следующей задачи и «Власник»; у контакта без владельца ячейка пустая.
describe('колонки списка контактов', () => {
  const rows = () => [
    fakeContactRow({
      firstName: 'Ірина',
      lastName: 'Мельник',
      email: 'iryna@example.test',
      organizationId: '00000000-0000-4000-9800-000000000001',
      organizationName: 'ТОВ Вигадка',
      ownerId: 'user-2',
      ownerName: 'Остап Тестовий',
      closedDeals: 2,
      openDeals: 3,
      nextTaskDate: '2026-12-08',
    }),
    fakeContactRow({
      firstName: 'Павло',
      lastName: 'Безвласний',
      ownerId: null,
      ownerName: null,
      closedDeals: 0,
      openDeals: 0,
      nextTaskDate: null,
    }),
  ]

  /** Заголовки колонок данных: без колонки флажков и без значка сортировки (aria-hidden). */
  function headers(table: HTMLElement): string[] {
    return within(table)
      .getAllByRole('columnheader')
      .filter((th) => !within(th).queryByRole('checkbox'))
      .map((th) => (th.textContent ?? '').replace(/[↕↑↓]/g, '').trim())
  }

  /** Ячейки строки контакта `name`, без ячейки флажка. */
  function cells(table: HTMLElement, name: string): string[] {
    const link = within(table).getByRole('link', { name })
    const row = link.closest('tr') as HTMLElement
    return within(row)
      .getAllByRole('cell')
      .filter((td) => !within(td).queryByRole('checkbox'))
      .map((td) => (td.textContent ?? '').trim())
  }

  it('по умолчанию — колонки Pipedrive по порядку, с «Власник»', async () => {
    await renderContacts(fullPermissions(), rows())
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Ірина Мельник' })
    expect(headers(table)).toEqual([
      "Ім'я",
      'Організація',
      'Email',
      'Телефон',
      'Закриті угоди',
      'Відкриті угоди',
      'Дата наступної задачі',
      'Власник',
    ])
  })

  it('числа сделок, дата задачи и имя владельца; без владельца — пустая ячейка', async () => {
    await renderContacts(fullPermissions(), rows())
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Ірина Мельник' })
    expect(cells(table, 'Ірина Мельник')).toEqual([
      'Ірина Мельник',
      'ТОВ Вигадка',
      'iryna@example.test',
      '+380671234567',
      '2',
      '3',
      '08.12.2026',
      'Остап Тестовий',
    ])
    expect(cells(table, 'Павло Безвласний')).toEqual([
      'Павло Безвласний',
      '',
      '',
      '+380671234567',
      '0',
      '0',
      '',
      '',
    ])
  })

  it('таблица с новыми колонками — без нарушений axe', async () => {
    await renderContacts(fullPermissions(), rows())
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Ірина Мельник' })
    expect(await axeViolations(table)).toEqual([])
  })
})
