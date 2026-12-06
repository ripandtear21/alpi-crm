import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import type { OrganizationInput } from '../../components/contact-form/contacts-api.ts'
import { fakeContactsApi } from '../../components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from '../../components/custom-fields/custom-fields-api.tsx'
import {
  fakeCustomFieldsApi,
  fieldDef,
  fieldGroup,
} from '../../components/custom-fields/fake-custom-fields-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { ContactsApiProvider } from '../../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeListsApi, fakeOrganizationRow } from '../deals/list/fake-lists-api.ts'
import type { OrganizationRow } from '../deals/list/lists-api.ts'

// «+ Організація» и окно новой организации (тикет crm-pipedrive-look/20) в настоящем дереве
// маршрутов: подставные клиенты списков, организаций и своих полей. Имена вымышленные.

afterEach(cleanup)

const group = fieldGroup({ entity: 'organization' })
const FIELDS = [
  fieldDef({
    entity: 'organization',
    groupId: group.id,
    code: 'edrpou',
    nameUk: 'ЄДРПОУ',
    isImportant: true,
  }),
  fieldDef({
    entity: 'organization',
    groupId: group.id,
    code: 'segment',
    nameUk: 'Сегмент',
    required: { mode: 'always' },
  }),
  fieldDef({ entity: 'organization', groupId: group.id, code: 'note', nameUk: 'Примітка' }),
]

function withoutCreate(permissions: RolePermissions): RolePermissions {
  return {
    ...permissions,
    actions: {
      ...permissions.actions,
      organizations: permissions.actions.organizations.filter((action) => action !== 'create'),
    },
  }
}

async function renderOrganizations(
  permissions: RolePermissions = fullPermissions(),
  organizations: OrganizationRow[] = [fakeOrganizationRow({ name: 'Альфа' })],
) {
  const lists = fakeListsApi({ organizations }, permissions)
  const contacts = fakeContactsApi()
  const sent: OrganizationInput[] = []
  const create = contacts.createOrganization.bind(contacts)
  contacts.createOrganization = async (projectId, input) => {
    sent.push(input)
    const created = await create(projectId, input)
    lists.rows.organizations.push(fakeOrganizationRow({ id: created.id, name: created.name }))
    return created
  }
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/organizations'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fakeCustomFieldsApi({ groups: [group], fields: FIELDS })}>
          <ContactsApiProvider api={contacts}>
            <RouterProvider router={router} />
          </ContactsApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('table', { name: /за фільтром/ })
  return { contacts, sent }
}

async function openDialog() {
  fireEvent.click(await screen.findByRole('button', { name: '+ Організація' }))
  const dialog = await screen.findByRole('dialog', { name: 'Нова організація' })
  // Свои поля приходят отдельным запросом.
  await within(dialog).findByLabelText('ЄДРПОУ')
  return dialog
}

function fill(dialog: HTMLElement, label: string, value: string) {
  fireEvent.change(within(dialog).getByLabelText(label), { target: { value } })
}

describe('«+ Організація» в списке организаций', () => {
  it('создаёт организацию с адресом, сайтом и своими полями — она в списке', async () => {
    const { contacts, sent } = await renderOrganizations()
    const dialog = await openDialog()
    // Обычное поле без «важного» в окне не показывается.
    expect(within(dialog).queryByLabelText('Примітка')).toBeNull()
    fill(dialog, 'Назва *', 'Бета Лінгва')
    fill(dialog, 'Адреса', 'Київ, вул. Вигадана, 1')
    fill(dialog, 'Вебсайт', 'beta.example.test')
    fill(dialog, 'Сегмент *', 'Школи')
    fill(dialog, 'ЄДРПОУ', '12345678')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(contacts.calls).toEqual(['createOrganization'])
    expect(sent).toEqual([
      {
        name: 'Бета Лінгва',
        address: 'Київ, вул. Вигадана, 1',
        website: 'beta.example.test',
        custom: { segment: 'Школи', edrpou: '12345678' },
      },
    ])
    const created = contacts.organizations.at(-1)
    const link = await within(screen.getByRole('status')).findByRole('link', {
      name: 'Бета Лінгва',
    })
    expect(link.getAttribute('href')).toBe(`/p/alpi/organizations/${created?.id}`)
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Бета Лінгва' })
  })

  it('важное поле можно оставить пустым; поле «всегда» — нет', async () => {
    const { contacts, sent } = await renderOrganizations()
    const dialog = await openDialog()
    fill(dialog, 'Назва *', 'Гамма')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await within(dialog).findByText('Заповніть поле.')
    expect(contacts.calls).toEqual([])

    fill(dialog, 'Сегмент *', 'Курси')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(contacts.calls).toEqual(['createOrganization']))
    expect(sent[0]).toEqual({
      name: 'Гамма',
      address: null,
      website: null,
      custom: { segment: 'Курси' },
    })
  })

  it('без названия «Зберегти» недоступна', async () => {
    await renderOrganizations()
    const dialog = await openDialog()
    const save = within(dialog).getByRole('button', { name: 'Зберегти' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fill(dialog, 'Назва *', '   ')
    expect(save.disabled).toBe(true)
    fill(dialog, 'Назва *', 'Дельта')
    expect(save.disabled).toBe(false)
  })

  it('без права «організації: створювати» кнопки нет', async () => {
    await renderOrganizations(withoutCreate(fullPermissions()))
    expect(screen.queryByRole('button', { name: '+ Організація' })).toBeNull()
  })

  it('кнопка и окно — без нарушений axe', async () => {
    await renderOrganizations()
    const button = await screen.findByRole('button', { name: '+ Організація' })
    expect(await axeViolations(button.closest('.list-head') as Element)).toEqual([])
    const dialog = await openDialog()
    expect(await axeViolations(dialog)).toEqual([])
  })
})

describe('колонка «Власник» списка организаций (тикет crm-pipedrive-look/46)', () => {
  it('по умолчанию — последняя; имя владельца, без владельца — пустая ячейка', async () => {
    await renderOrganizations(fullPermissions(), [
      fakeOrganizationRow({ name: 'Альфа', ownerId: 'user-2', ownerName: 'Арсен Тестовий' }),
      fakeOrganizationRow({ name: 'Бета', ownerId: null, ownerName: null }),
    ])
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((cell) => cell.textContent?.trim() ?? '')
    expect(headers.at(-1)).toMatch(/^Власник/)
    const ownerIndex = headers.length - 1
    const cellsOf = (name: string) => {
      const row = within(table).getByRole('link', { name }).closest('tr') as HTMLElement
      return within(row).getAllByRole('cell')
    }
    const alpha = cellsOf('Альфа')
    const beta = cellsOf('Бета')
    expect(alpha[alpha.length - 1]?.textContent).toBe('Арсен Тестовий')
    expect(beta[beta.length - 1]?.textContent).toBe('')
    expect(ownerIndex).toBeGreaterThan(0)
  })
})
