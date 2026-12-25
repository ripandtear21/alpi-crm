import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrganizationInput } from '../../components/contact-form/contacts-api.ts'
import {
  fakeContactsApi,
  ORGANIZATION_ID,
} from '../../components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from '../../components/custom-fields/custom-fields-api.tsx'
import {
  fakeCustomFieldsApi,
  fieldDef,
  fieldGroup,
} from '../../components/custom-fields/fake-custom-fields-api.ts'
import { typePart, typeWhole } from '../../components/date-input/type-date.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { ContactsApiProvider } from '../../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeListsApi, fakeOrganizationRow } from '../deals/list/fake-lists-api.ts'
import {
  expectConditionsRow,
  expectInOrder,
  panelOf,
  toolbarOf,
} from '../deals/list/list-toolbar-shape.ts'
import type { OrganizationRow } from '../deals/list/lists-api.ts'

// «+ Організація» и окно новой организации (тикет crm-pipedrive-look/20) в настоящем дереве
// маршрутов: подставные клиенты списков, организаций и своих полей. Имена вымышленные.

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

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
  return { contacts, sent, lists }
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

  // Тикет crm-pipedrive-look/86: фокус терялся вместе с окном.
  it('фокус — на названии, а после закрытия окна — на кнопке «+ Організація»', async () => {
    await renderOrganizations()
    const add = await screen.findByRole('button', { name: '+ Організація' })
    for (const close of ['Скасувати', 'Зберегти']) {
      add.focus()
      const dialog = await openDialog()
      expect(document.activeElement).toBe(within(dialog).getByLabelText('Назва *'))
      fill(dialog, 'Назва *', 'Дельта')
      fill(dialog, 'Сегмент *', 'Школи')
      fireEvent.click(within(dialog).getByRole('button', { name: close }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(document.activeElement).toBe(add)
    }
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

  it('панель в две строки (тикет crm-pipedrive-look/51): «+ Організація» и счётчик в первой, «Вивантажити CSV» — пункт «⋯»', async () => {
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const { lists } = await renderOrganizations()
    const create = await screen.findByRole('button', { name: '+ Організація' })
    // Зелёная кнопка создания панели (тикет 50), а не главная лавандовая кнопка.
    expect(create.classList).toContain('page-toolbar__create')
    expect(create.classList).not.toContain('ui-button--primary')
    const { rows, slot } = toolbarOf(create)
    expect(rows).toHaveLength(2)
    const [first, second] = rows
    // Слева: заголовок (его убирает тикет 63) и кнопка создания.
    const start = slot(first, 'start')
    expectInOrder(within(start).getByRole('heading', { level: 1, name: 'Організації' }), create)
    const end = slot(first, 'end')
    const more = within(end).getByRole('button', { name: 'Інші дії зі списком' })
    expectInOrder(
      await within(end).findByText('Знайдено: 1'),
      within(end).getByRole('button', { name: /^Фільтр: / }),
      more,
    )
    if (!second) throw new Error('нет второй строки панели')
    expectConditionsRow(second)
    expect(within(second).getByRole('button', { name: 'Додати умову' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Вивантажити CSV' })).toBeNull()

    fireEvent.click(more)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Вивантажити CSV' }))
    expect(await screen.findByText('Файл вивантажено.')).toBeTruthy()
    expect(lists.calls.find((c) => c.method === 'exportCsv')).toMatchObject({
      entity: 'organizations',
    })
  })

  it('без права «організації: створювати» кнопки нет', async () => {
    await renderOrganizations(withoutCreate(fullPermissions()))
    expect(screen.queryByRole('button', { name: '+ Організація' })).toBeNull()
  })

  it('кнопка и окно — без нарушений axe', async () => {
    await renderOrganizations()
    const button = await screen.findByRole('button', { name: '+ Організація' })
    expect(await axeViolations(panelOf(button))).toEqual([])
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

// Правка в ячейке списка организаций (тикет crm-pipedrive-look/18): тот же механизм, что у
// списка сделок (inline-cell.tsx). Название, адрес и сайт уходят запросом изменения организации
// карточки (ContactsApi, одно поле), свои поля — `updateRelated`; подставные клиенты меняют и
// строку подставного списка, как сервер.
describe('правка в ячейке списка организаций', () => {
  const READ_ONLY_GROUP = '00000000-0000-4000-9700-000000009998'
  const segment = fieldDef({ entity: 'organization', groupId: group.id, code: 'segment' })
  const founded = fieldDef({
    entity: 'organization',
    groupId: group.id,
    code: 'founded',
    type: 'date',
    nameUk: 'Дата заснування',
  })
  const locked = fieldDef({
    entity: 'organization',
    groupId: READ_ONLY_GROUP,
    code: 'locked',
    nameUk: 'Закрите',
  })
  const HIDDEN_GROUP = '00000000-0000-4000-9700-000000009997'
  const secret = fieldDef({
    entity: 'organization',
    groupId: HIDDEN_GROUP,
    code: 'secret',
    nameUk: 'Таємне',
  })

  async function renderEditable(permissions: RolePermissions = fullPermissions()) {
    const lists = fakeListsApi(
      {
        organizations: [
          fakeOrganizationRow({
            id: ORGANIZATION_ID,
            name: 'Альфа',
            website: 'alfa.example.test',
            custom: { segment: 'Школи', locked: 'Так', secret: 'Ні' },
          }),
        ],
      },
      permissions,
    )
    lists.customFields = [{ ...segment, nameUk: 'Сегмент' }, founded, locked, secret]
    lists.permissions.fieldGroups = {
      ...lists.permissions.fieldGroups,
      [READ_ONLY_GROUP]: 'read',
      [HIDDEN_GROUP]: 'hidden',
    }
    lists.savedColumns.organizations = [
      'name',
      'address',
      'website',
      `custom.${segment.id}`,
      `custom.${founded.id}`,
      `custom.${locked.id}`,
      `custom.${secret.id}`,
    ]
    const contacts = fakeContactsApi()
    // Что ушло в запрос изменения организации; изменённая организация — и в строке списка.
    // Строка заменяется новым объектом: выдача подставного списка отдаёт сами строки, и правка
    // на месте изменила бы и данные в кэше запроса, так что перечитывание не заметило бы разницы.
    const changeRow = (id: string, change: (row: OrganizationRow) => Partial<OrganizationRow>) => {
      lists.rows.organizations = lists.rows.organizations.map((item) =>
        item.id === id ? { ...item, ...change(item) } : item,
      )
    }
    const sent: OrganizationInput[] = []
    const update = contacts.updateOrganization.bind(contacts)
    contacts.updateOrganization = async (projectId, id, input) => {
      const saved = await update(projectId, id, input)
      sent.push(input)
      changeRow(id, () => ({ name: saved.name, address: saved.address, website: saved.website }))
      return saved
    }
    const related = lists.updateRelated.bind(lists)
    lists.updateRelated = async (projectId, record, id, change) => {
      const match = await related(projectId, record, id, change)
      changeRow(id, (row) => ({ custom: { ...row.custom, ...change.custom } }))
      return match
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
          <ContactsApiProvider api={contacts}>
            <RouterProvider router={router} />
          </ContactsApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    )
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Альфа' })
    return { lists, contacts, sent }
  }

  const table = () => screen.findByRole('table', { name: /за фільтром/ })
  /** Строка организации — последняя строка таблицы (строка данных одна). */
  const row = async () => {
    const rows = within(await table()).getAllByRole('row')
    return rows[rows.length - 1] as HTMLElement
  }
  const pencil = async (field: string) =>
    within(await row()).findByRole('button', { name: `Змінити «${field}»` })
  const pencils = async () =>
    within(await table())
      .queryAllByRole('button', { name: /^Змінити/ })
      .map((button) => button.getAttribute('aria-label'))

  it('сайт: Enter сохраняет — новый сайт в строке, в запросе только сайт', async () => {
    const { contacts, sent } = await renderEditable()
    fireEvent.click(await pencil('Сайт'))
    const input = within(await row()).getByRole('textbox', { name: 'Сайт' })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: 'https://alfa-school.example.test' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(async () =>
      expect((await row()).textContent).toContain('https://alfa-school.example.test'),
    )
    expect(contacts.calls).toEqual([`updateOrganization:${ORGANIZATION_ID}`])
    expect(sent).toEqual([{ website: 'https://alfa-school.example.test' }])
    expect(within(await row()).queryByRole('textbox')).toBeNull()
  })

  it('название и адрес: уход фокуса сохраняет; пустой адрес — null', async () => {
    const { sent } = await renderEditable()
    fireEvent.click(await pencil('Назва'))
    const name = within(await row()).getByRole('textbox', { name: 'Назва' })
    fireEvent.change(name, { target: { value: 'Альфа-2' } })
    fireEvent.blur(name)
    expect(await within(await table()).findByRole('link', { name: 'Альфа-2' })).toBeTruthy()

    fireEvent.click(await pencil('Адреса'))
    const address = within(await row()).getByRole('textbox', { name: 'Адреса' })
    fireEvent.change(address, { target: { value: 'Київ, вул. Вигадана, 1' } })
    fireEvent.keyDown(address, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('вул. Вигадана'))

    fireEvent.click(await pencil('Адреса'))
    const cleared = within(await row()).getByRole('textbox', { name: 'Адреса' })
    fireEvent.change(cleared, { target: { value: '  ' } })
    fireEvent.keyDown(cleared, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).not.toContain('вул. Вигадана'))

    expect(sent).toEqual([
      { name: 'Альфа-2' },
      { address: 'Київ, вул. Вигадана, 1' },
      { address: null },
    ])
  })

  it('пустое название не сохраняется: запроса нет, в live-области — «неправильне значення»', async () => {
    const { contacts } = await renderEditable()
    fireEvent.click(await pencil('Назва'))
    const name = within(await row()).getByRole('textbox', { name: 'Назва' })
    fireEvent.change(name, { target: { value: ' ' } })
    fireEvent.keyDown(name, { key: 'Enter' })

    expect((await screen.findByRole('alert')).textContent).toMatch(/неправильне значення/)
    expect(await within(await table()).findByRole('link', { name: 'Альфа' })).toBeTruthy()
    expect(contacts.calls).toEqual([])
  })

  it('своё поле организации сохраняется через updateRelated; группа «только чтение» и скрытая — без карандаша', async () => {
    const { lists } = await renderEditable()
    fireEvent.click(await pencil('Сегмент'))
    const input = within(await row()).getByRole('textbox', { name: 'Сегмент' })
    fireEvent.change(input, { target: { value: 'Курси' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(async () => expect((await row()).textContent).toContain('Курси'))
    expect(lists.calls.filter((call) => call.method === 'updateRelated')).toEqual([
      {
        method: 'updateRelated',
        entity: `organization:${ORGANIZATION_ID}`,
        value: { custom: { segment: 'Курси' } },
      },
    ])
    expect(await pencils()).not.toContain('Змінити «Закрите»')
    expect(await pencils()).not.toContain('Змінити «Таємне»')
    // Поле скрытой группы роль не видит вовсе: колонки нет.
    expect(within(await table()).queryByRole('columnheader', { name: /Таємне/ })).toBeNull()
  })

  // Тикет crm-pipedrive-look/87: сообщение ячейки снимает сама ячейка.
  it('недописанная дата: сообщение, запроса нет; дописали и сохранили — сообщения нет', async () => {
    const { lists } = await renderEditable()
    fireEvent.click(await pencil('Дата заснування'))
    const input = within(await row()).getByLabelText('Дата заснування', { selector: 'input' })
    typePart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect((await screen.findByRole('alert')).textContent).toContain('Введіть дату повністю')
    const sentCustom = () => lists.calls.filter((call) => call.method === 'updateRelated')
    expect(sentCustom()).toEqual([])

    typeWhole(input, '1899-07-04')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('04.07.1899'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(sentCustom()).toHaveLength(1)

    fireEvent.click(await pencil('Дата заснування'))
    const again = within(await row()).getByLabelText('Дата заснування', { selector: 'input' })
    typePart(again)
    fireEvent.blur(again)
    await screen.findByRole('alert')
    fireEvent.keyDown(again, { key: 'Escape' })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(sentCustom()).toHaveLength(1)
  })

  it('без права «організації: змінювати» карандашей нет', async () => {
    const permissions = fullPermissions()
    permissions.actions.organizations = permissions.actions.organizations.filter(
      (action) => action !== 'edit',
    )
    await renderEditable(permissions)
    // «+ Організація» видна только после загрузки прав (общий запрос с ListView): без этого
    // ожидания карандашей не было бы и с правом.
    expect(await screen.findByRole('button', { name: '+ Організація' })).toBeTruthy()
    expect(await pencils()).toEqual([])
    expect((await row()).textContent).toContain('alfa.example.test')
  })

  it('таблица с карандашами и с открытой правкой сайта — без нарушений axe', async () => {
    await renderEditable()
    await pencil('Сайт')
    expect(await axeViolations(await table())).toEqual([])
    fireEvent.click(await pencil('Сайт'))
    expect(await axeViolations(await table())).toEqual([])
  })
})
