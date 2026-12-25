import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContactInput } from '../../components/contact-form/contacts-api.ts'
import {
  CONTACT_ID,
  fakeContactsApi,
  OTHER_CONTACT_ID,
  sampleContact,
} from '../../components/contact-form/fake-contacts-api.ts'
import { fieldDef } from '../../components/custom-fields/fake-custom-fields-api.ts'
import { typePart, typeWhole } from '../../components/date-input/type-date.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { MENU_ORGANIZATION } from '../../components/filter-menu/fake-filter-menu-api.ts'
import { ContactsApiProvider } from '../../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import {
  fakeValueListsApi,
  slowValueListsApi,
} from '../../components/value-lists/fake-value-lists-api.ts'
import {
  type ValueListsApi,
  ValueListsApiProvider,
} from '../../components/value-lists/value-lists-api.tsx'
import { createI18n } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeContactRow, fakeListsApi } from '../deals/list/fake-lists-api.ts'
import {
  expectConditionsRow,
  expectInOrder,
  panelOf,
  toolbarOf,
} from '../deals/list/list-toolbar-shape.ts'
import type { ContactRow } from '../deals/list/lists-api.ts'

// «+ Людина» в списке контактов (тикет crm-pipedrive-look/20) в настоящем дереве маршрутов:
// подставные клиенты списков и контактов; созданный контакт попадает и в выдачу списка.
// Имена вымышленные.

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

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
  /** Набор колонок, который пользователь выбрал раньше; нет — по умолчанию. */
  columns?: string[],
) {
  const lists = fakeListsApi({ contacts: rows }, permissions)
  if (columns) lists.savedColumns.contacts = columns
  const contacts = fakeContactsApi({
    contacts: [sampleContact({ phones: ['+380671234567'] })],
  })
  // Созданный контакт — и в выдаче списка, как на сервере.
  const create = contacts.createContact.bind(contacts)
  contacts.createContact = async (projectId, input, key) => {
    const created = await create(projectId, input, key)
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

  // Тикет crm-deals/23.
  it('должность и день рождения: недописанная дата не уходит, целая — уходит как день', async () => {
    const { contacts } = await renderContacts()
    fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    fill(dialog, "Ім'я", 'Остап')
    fill(dialog, 'Посада', ' Методист ')
    const birthday = within(dialog).getByLabelText('День народження')
    typePart(birthday)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await within(dialog).findByText('Введіть дату повністю', { exact: false })
    expect(contacts.calls).toEqual([])

    typeWhole(birthday, '1990-03-05')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(contacts.calls).toEqual(['createContact']))
    expect(contacts.contacts.at(-1)).toMatchObject({
      jobTitle: 'Методист',
      birthday: '1990-03-05',
    })
  })

  // Список организаций открывается под своим полем: всё, что стоит выше поля, отодвигает его вниз,
  // и «+ Email» уходила за край окна (e2e/crm-pipedrive-look-acceptance.spec.ts).
  it('должность и день рождения — после организации', async () => {
    await renderContacts()
    fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    const organization = within(dialog).getByLabelText('Знайти організацію')
    for (const label of ['Посада', 'День народження']) {
      expect(
        organization.compareDocumentPosition(within(dialog).getByLabelText(label)) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        label,
      ).toBeTruthy()
    }
  })

  // Тикет crm-deals/18: телефон у клиентов может повторяться, и второго клиента после потерянного
  // ответа останавливает только Idempotency-Key (create-attempt.ts).
  describe('повтор после потерянного ответа', () => {
    async function lostAnswer() {
      const { contacts } = await renderContacts()
      contacts.idempotency.loseNext = true
      fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
      const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
      fill(dialog, "Ім'я", 'Остап')
      fill(dialog, 'Телефон (основний)', '067 555 44 33')
      const save = () => fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      save()
      expect((await within(dialog).findByRole('alert')).textContent).toBe(
        'Не вдалося виконати дію. Спробуйте ще раз.',
      )
      expect(contacts.calls).toEqual(['createContact'])
      return { contacts, dialog, save }
    }

    it('нажали ещё раз — ключ прежний, контакт один, окно закрыто', async () => {
      const { contacts, save } = await lostAnswer()
      save()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(contacts.calls).toEqual(['createContact'])
      expect(new Set(contacts.idempotency.keys).size).toBe(1)
    })

    it('поля изменили — молча второго нет, показана ссылка на созданного; следующее нажатие создаёт ещё одного', async () => {
      const { contacts, dialog, save } = await lostAnswer()
      const created = contacts.contacts.at(-1)
      fill(dialog, "Ім'я", 'Остап Інший')
      fill(dialog, 'Телефон (основний)', '067 555 44 34')
      save()
      const link = await within(dialog).findByRole('link', { name: 'Відкрити існуючий' })
      expect(link.getAttribute('href')).toBe(`/p/alpi/contacts/${created?.id}`)
      expect(within(dialog).getByRole('alert').textContent).toMatch(
        /^Контакт уже створила попередня спроба, відповідь на яку не дійшла\./,
      )
      expect(contacts.calls).toEqual(['createContact'])
      save()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(contacts.calls).toEqual(['createContact', 'createContact'])
      expect(contacts.contacts.at(-1)?.firstName).toBe('Остап Інший')
    })
  })

  // Тикет crm-pipedrive-look/81: на каждой букве список сменялся словами «ничего не найдено».
  it('поиск организации: «Нічого не знайдено» — только после ответа сервера', async () => {
    const full = fullPermissions()
    const { contacts } = await renderContacts({
      ...full,
      actions: { ...full.actions, organizations: [] },
    })
    let answer = () => {}
    contacts.searchOrganizations = () =>
      new Promise((resolve) => {
        answer = () => resolve([])
      })
    fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    fill(dialog, 'Знайти організацію', 'Щось')
    await new Promise((done) => setTimeout(done, 50))
    expect(within(dialog).queryByText('Нічого не знайдено')).toBeNull()
    answer()
    expect(await within(dialog).findByText('Нічого не знайдено')).toBeTruthy()
  })

  it('номер есть у другого клиента — подсказка со ссылкой, контакт создаётся одним нажатием', async () => {
    const { contacts } = await renderContacts()
    fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    fill(dialog, "Ім'я", 'Остап')
    fill(dialog, 'Телефон (основний)', '+380 67 123 45 67')
    const hint = await within(dialog).findByRole('status')
    expect(hint.textContent).toBe('Такий номер уже є у клієнта Ірина Мельник.')
    expect(within(hint).getByRole('link').getAttribute('href')).toBe(
      `/p/alpi/contacts/${CONTACT_ID}`,
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(contacts.calls).toEqual(['createContact']))
    expect(contacts.contacts.at(-1)?.phones).toEqual(['+380 67 123 45 67'])
  })

  // Тикет crm-deals/19: форма записывает то, что сказал клиент.
  it.each([
    ['украинский', '067 555 44 33'],
    ['иностранный', '612 345 678'],
    ['короткий', '12-34'],
    ['с добавочным', '032 212 34 56 доб. 12'],
  ])('телефон %s сохраняется как введён', async (_label, phone) => {
    const { contacts } = await renderContacts()
    fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    fill(dialog, "Ім'я", 'Остап')
    fill(dialog, 'Телефон (основний)', phone)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(contacts.calls).toEqual(['createContact']))
    expect(contacts.contacts.at(-1)?.phones).toEqual([phone])
  })

  it.each([
    ['без цифр', 'не сказав'],
    ['длиннее 100 знаков', `067 ${'1'.repeat(100)}`],
  ])('телефон %s не сохраняется, причина — у поля', async (_label, phone) => {
    const { contacts } = await renderContacts()
    fireEvent.click(await screen.findByRole('button', { name: '+ Людина' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    fill(dialog, "Ім'я", 'Остап')
    fill(dialog, 'Телефон (основний)', phone)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'У номері має бути хоча б одна цифра, а весь текст — не довший за 100 знаків.',
    )
    expect(contacts.calls).toEqual([])
  })

  it('панель в две строки (тикет crm-pipedrive-look/51): «+ Людина» и счётчик в первой, «Вивантажити CSV» — пункт «⋯»', async () => {
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const { lists } = await renderContacts()
    const create = await screen.findByRole('button', { name: '+ Людина' })
    // Зелёная кнопка создания панели (тикет 50), а не главная лавандовая кнопка.
    expect(create.classList).toContain('page-toolbar__create')
    expect(create.classList).not.toContain('ui-button--primary')
    const { rows, slot } = toolbarOf(create)
    expect(rows).toHaveLength(2)
    const [first, second] = rows
    // Слева: заголовок (его убирает тикет 63) и кнопка создания.
    const start = slot(first, 'start')
    expectInOrder(within(start).getByRole('heading', { level: 1, name: 'Контакти' }), create)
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
    expect(lists.calls.find((c) => c.method === 'exportCsv')).toMatchObject({ entity: 'contacts' })
  })

  it('без права «контакти: створювати» кнопки нет', async () => {
    await renderContacts(withoutCreate(fullPermissions()))
    expect(screen.queryByRole('button', { name: '+ Людина' })).toBeNull()
  })

  it('кнопка и окно — без нарушений axe', async () => {
    await renderContacts()
    const button = await screen.findByRole('button', { name: '+ Людина' })
    expect(await axeViolations(panelOf(button))).toEqual([])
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

  it('ближайшая задача без даты — «Без дати», а не пустая ячейка (тикет crm-tasks/16)', async () => {
    const undated = { nextTaskDate: null, nextTaskUndated: true } as const
    await renderContacts(fullPermissions(), [
      fakeContactRow({ firstName: 'Ірина', lastName: 'Мельник', ...undated }),
      fakeContactRow({ firstName: 'Павло', lastName: 'Без задач', nextTaskDate: null }),
    ])
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Ірина Мельник' })
    expect(cells(table, 'Ірина Мельник')).toContain('Без дати')
    expect(cells(table, 'Павло Без задач')).not.toContain('Без дати')
  })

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
      '+380 67 123 4567',
      '2',
      '3',
      '08.12.2026',
      'Остап Тестовий',
    ])
    expect(cells(table, 'Павло Безвласний')).toEqual([
      'Павло Безвласний',
      '',
      '',
      '+380 67 123 4567',
      '0',
      '0',
      '',
      '',
    ])
  })

  it('числа сделок и их заголовки — по правому краю (тикет crm-pipedrive-look/59)', async () => {
    await renderContacts(fullPermissions(), rows())
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    const link = await within(table).findByRole('link', { name: 'Ірина Мельник' })
    const numeric = (element: HTMLElement) => element.classList.contains('ui-table__num')
    const header = (name: string) =>
      within(table)
        .getAllByRole('columnheader')
        .find((th) => (th.textContent ?? '').replace(/[↕↑↓]/g, '').trim() === name) as HTMLElement
    expect(numeric(header('Закриті угоди'))).toBe(true)
    expect(numeric(header('Відкриті угоди'))).toBe(true)
    expect(numeric(header('Email'))).toBe(false)
    const row = within(link.closest('tr') as HTMLElement)
      .getAllByRole('cell')
      .filter((td) => !within(td).queryByRole('checkbox'))
    // Пятая и шестая ячейки — «Закриті угоди» и «Відкриті угоди», остальные — слева.
    expect(row.map(numeric)).toEqual([false, false, false, false, true, true, false, false])
  })

  // Тикет crm-pipedrive-look/73: телефон — как в карточке, ссылки — как в сделках и задачах.
  it('телефон и email — ссылки tel: и mailto:; номер по группам, нестандартный — как есть, пустые — без ссылки', async () => {
    await renderContacts(fullPermissions(), [
      fakeContactRow({ firstName: 'Ірина', lastName: null, email: 'iryna@example.com' }),
      fakeContactRow({ firstName: 'Павло', lastName: null, phone: '112' }),
      fakeContactRow({ firstName: 'Закритий', lastName: null, phone: null, email: null }),
    ])
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Ірина' })
    /** Ссылки строки: текст и адрес, без ссылки на карточку. */
    const links = (name: string) => {
      const row = within(table).getByRole('link', { name }).closest('tr') as HTMLElement
      return within(row)
        .getAllByRole('link')
        .filter((link) => link.textContent !== name)
        .map((link) => [link.textContent, link.getAttribute('href')])
    }
    expect(links('Ірина')).toEqual([
      ['iryna@example.com', 'mailto:iryna@example.com'],
      ['+380 67 123 4567', 'tel:+380671234567'],
    ])
    expect(links('Павло')).toEqual([['112', 'tel:112']])
    expect(links('Закритий')).toEqual([])
    expect(cells(table, 'Закритий').slice(2, 4)).toEqual(['', ''])
  })

  // Тикет crm-pipedrive-look/84: раскладку happy-dom не считает — проверяются классы и подсказки,
  // правило — в deals/list/lists-css.test.ts, ширина на 1440 px — замером в браузере.
  it('колонки по умолчанию: имя, организация, email и владелец сжимаются, полный текст — в подсказке', async () => {
    await renderContacts(fullPermissions(), rows())
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    const link = await within(table).findByRole('link', { name: 'Ірина Мельник' })
    expect(table.classList).toContain('list-table--default')
    const shrinking = (link.closest('tr') as HTMLElement).querySelectorAll<HTMLElement>(
      '.list-shrink',
    )
    const full = ['Ірина Мельник', 'ТОВ Вигадка', 'iryna@example.test', 'Остап Тестовий']
    expect([...shrinking].map((element) => element.textContent)).toEqual(full)
    expect([...shrinking].map((element) => element.title)).toEqual(full)
  })

  it.each([
    ['часть набора по умолчанию', ['name', 'email'], true],
    ['набор со своей колонкой', ['name', 'email', 'createdAt'], false],
  ])('%s: сжатие — %o → %s', async (_title, columns, fits) => {
    await renderContacts(fullPermissions(), rows(), columns)
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await waitFor(() => expect(headers(table)).toHaveLength(columns.length))
    expect(table.classList.contains('list-table--default')).toBe(fits)
  })

  it('таблица с новыми колонками — без нарушений axe', async () => {
    await renderContacts(fullPermissions(), rows())
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Ірина Мельник' })
    expect(await axeViolations(table)).toEqual([])
  })
})

// Правка в ячейке списка контактов (тикет crm-pipedrive-look/18): тот же механизм, что у списка
// сделок (inline-cell.tsx). Стандартные поля уходят запросом изменения контакта карточки
// (ContactsApi, одно поле), свои поля — `updateRelated`; подставные клиенты меняют и строку
// подставного списка, как сервер.
describe('правка в ячейке списка контактов', () => {
  const READ_ONLY_GROUP = '00000000-0000-4000-9700-000000009998'
  const HIDDEN_GROUP = '00000000-0000-4000-9700-000000009997'
  const hobby = fieldDef({
    entity: 'contact',
    groupId: '00000000-0000-4000-9700-000000009999',
    code: 'hobby',
    nameUk: 'Хобі',
  })
  const born = fieldDef({
    entity: 'contact',
    groupId: hobby.groupId,
    code: 'born',
    type: 'date',
    nameUk: 'День народження',
  })
  const locked = fieldDef({
    entity: 'contact',
    groupId: READ_ONLY_GROUP,
    code: 'locked',
    nameUk: 'Закрите',
  })
  const secret = fieldDef({
    entity: 'contact',
    groupId: HIDDEN_GROUP,
    code: 'secret',
    nameUk: 'Таємне',
  })

  async function renderEditable(
    permissions: RolePermissions = fullPermissions(),
    extraColumns: string[] = [],
    values: ValueListsApi = fakeValueListsApi(),
  ) {
    const lists = fakeListsApi(
      {
        contacts: [
          fakeContactRow({
            id: CONTACT_ID,
            firstName: 'Ірина',
            lastName: 'Мельник',
            phone: '+380671234567',
            email: 'iryna@example.test',
            language: 'uk',
            custom: { hobby: 'Гори', locked: 'Ні' },
          }),
        ],
      },
      permissions,
    )
    lists.customFields = [hobby, born, locked, secret]
    lists.permissions.fieldGroups = {
      ...lists.permissions.fieldGroups,
      [READ_ONLY_GROUP]: 'read',
      [HIDDEN_GROUP]: 'hidden',
    }
    lists.savedColumns.contacts = [
      'name',
      'phone',
      'email',
      'organization',
      'language',
      `custom.${hobby.id}`,
      `custom.${born.id}`,
      `custom.${locked.id}`,
      `custom.${secret.id}`,
      ...extraColumns,
    ]
    const contacts = fakeContactsApi({
      contacts: [
        sampleContact({
          phones: ['+380671234567', '+380501112233'],
          emails: ['iryna@example.test', 'home@example.test'],
        }),
        sampleContact({ id: OTHER_CONTACT_ID, firstName: 'Павло', phones: ['+380935556677'] }),
      ],
    })
    // Что ушло в запрос изменения контакта; изменённый контакт — и в строке списка, как на сервере.
    // Строка заменяется новым объектом: выдача подставного списка отдаёт сами строки, и правка
    // на месте изменила бы и данные в кэше запроса, так что перечитывание не заметило бы разницы.
    const changeRow = (id: string, change: (row: ContactRow) => Partial<ContactRow>) => {
      lists.rows.contacts = lists.rows.contacts.map((item) =>
        item.id === id ? { ...item, ...change(item) } : item,
      )
    }
    const sent: ContactInput[] = []
    const update = contacts.updateContact.bind(contacts)
    contacts.updateContact = async (projectId, id, input) => {
      const saved = await update(projectId, id, input)
      sent.push(input)
      changeRow(id, () => ({
        firstName: saved.firstName,
        lastName: saved.lastName,
        phone: saved.phones[0] ?? null,
        email: saved.emails[0] ?? null,
        language: saved.language,
        jobTitle: saved.jobTitle ?? null,
        birthday: saved.birthday ?? null,
        organizationId: saved.organizationId,
        organizationName:
          saved.organizationId === MENU_ORGANIZATION.id ? MENU_ORGANIZATION.label : null,
      }))
      return saved
    }
    const related = lists.updateRelated.bind(lists)
    lists.updateRelated = async (projectId, record, id, change) => {
      const match = await related(projectId, record, id, change)
      changeRow(id, (row) => ({ custom: { ...row.custom, ...change.custom } }))
      return match
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
            <ValueListsApiProvider api={values}>
              <RouterProvider router={router} />
            </ValueListsApiProvider>
          </ContactsApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    )
    const table = await screen.findByRole('table', { name: /за фільтром/ })
    await within(table).findByRole('link', { name: 'Ірина Мельник' })
    return { lists, contacts, sent }
  }

  const table = () => screen.findByRole('table', { name: /за фільтром/ })
  /** Строка контакта — последняя строка таблицы (строка данных одна). */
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

  it('телефон: Enter сохраняет — новый номер в строке, остальные телефоны контакта на месте', async () => {
    const { contacts, sent } = await renderEditable()
    fireEvent.click(await pencil('Телефон'))
    const input = within(await row()).getByRole('textbox', { name: 'Телефон' })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: '+380509998877' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(async () => expect((await row()).textContent).toContain('+380 50 999 8877'))
    expect(contacts.calls).toEqual([`updateContact:${CONTACT_ID}`])
    expect(sent).toEqual([{ phones: ['+380509998877', '+380501112233'] }])
    expect(within(await row()).queryByRole('textbox')).toBeNull()
  })

  // Тикет crm-pipedrive-look/73: ссылка внутри ячейки не открывает правку и не выбирает строку.
  it('щелчок по ссылке телефона и email — не правка и не выбор строки; мимо ссылки — правка исходного номера', async () => {
    await renderEditable()
    await pencil('Телефон')
    // Переход по tel: и mailto: в тесте не нужен.
    const stay = (event: Event) => event.preventDefault()
    document.addEventListener('click', stay)
    try {
      for (const name of ['+380 67 123 4567', 'iryna@example.test']) {
        fireEvent.click(within(await row()).getByRole('link', { name }))
        expect(within(await row()).queryByRole('textbox'), name).toBeNull()
      }
    } finally {
      document.removeEventListener('click', stay)
    }
    for (const box of within(await row()).queryAllByRole('checkbox')) {
      expect((box as HTMLInputElement).checked).toBe(false)
    }
    const link = within(await row()).getByRole('link', { name: '+380 67 123 4567' })
    fireEvent.click(link.closest('.list-cell') as HTMLElement)
    const input = within(await row()).getByRole('textbox', { name: 'Телефон' })
    expect((input as HTMLInputElement).value).toBe('+380671234567')
  })

  it('телефон без цифр: отказ API в live-области, в ячейке — прежний номер', async () => {
    const { contacts } = await renderEditable()
    fireEvent.click(await pencil('Телефон'))
    const input = within(await row()).getByRole('textbox', { name: 'Телефон' })
    fireEvent.change(input, { target: { value: 'немає' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Телефон')
    expect(within(await row()).queryByRole('textbox')).toBeNull()
    expect((await row()).textContent).toContain('+380 67 123 4567')
    expect(contacts.calls).toEqual([])
  })

  it('номер, который есть у другого клиента, в ячейке сохраняется как введён', async () => {
    await renderEditable()
    fireEvent.click(await pencil('Телефон'))
    const input = within(await row()).getByRole('textbox', { name: 'Телефон' })
    fireEvent.change(input, { target: { value: '093 555 66 77' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('093 555 66 77'))
    expect(within(await row()).getByRole('link', { name: '093 555 66 77' })).toBeTruthy()
  })

  // Тикет crm-deals/33: те же подсказки, что в форме и карточке контакта.
  describe('подсказки о телефоне', () => {
    /** Записать `phone` в ячейке: одно нажатие Enter. */
    async function savePhone(phone: string) {
      fireEvent.click(await pencil('Телефон'))
      const input = within(await row()).getByRole('textbox', { name: 'Телефон' })
      fireEvent.change(input, { target: { value: phone } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(async () =>
        expect(within(await row()).getByRole('link', { name: phone })).toBeTruthy(),
      )
    }

    it('неполный номер: подсказка под полем, Enter сохраняет с первого раза', async () => {
      const { sent } = await renderEditable()
      fireEvent.click(await pencil('Телефон'))
      const input = within(await row()).getByRole('textbox', { name: 'Телефон' })
      expect(within(await row()).queryByRole('status')).toBeNull()
      fireEvent.change(input, { target: { value: '067 123' } })
      const hint = await within(await row()).findByRole('status')
      expect(hint.textContent).toBe('Схоже, номер неповний.')
      expect(input.getAttribute('aria-describedby')).toBe(hint.id)
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(async () =>
        expect(within(await row()).getByRole('link', { name: '067 123' })).toBeTruthy(),
      )
      expect(sent).toEqual([{ phones: ['067 123', '+380501112233'] }])
    })

    it('Enter сразу после набора: номер записан, «неповний» — под ним; полный номер подсказку убирает', async () => {
      const { sent } = await renderEditable()
      await savePhone('067 123')
      expect(within(await row()).getByRole('status').textContent).toBe('Схоже, номер неповний.')
      expect(sent).toHaveLength(1)

      await savePhone('050 999 88 77')
      expect(within(await row()).queryByRole('status')).toBeNull()
    })

    it('номер другого клиента: записан, под ним — ссылка на клиента; новый номер убирает сообщение', async () => {
      const { sent } = await renderEditable()
      await savePhone('093 555 66 77')
      const note = within(await row()).getByRole('status')
      expect(note.textContent).toMatch(/^Такий номер уже є у клієнта Павло/)
      const link = within(note).getByRole('link')
      expect(link.getAttribute('href')).toBe(`/p/alpi/contacts/${OTHER_CONTACT_ID}`)
      expect(link.getAttribute('target')).toBe('_blank')
      expect(sent).toHaveLength(1)
      expect(await axeViolations(await table())).toEqual([])
      // Нажатие на сообщение правку не открывает.
      fireEvent.click(note)
      expect(within(await row()).queryByRole('textbox')).toBeNull()

      await savePhone('050 999 88 77')
      expect(within(await row()).queryByRole('status')).toBeNull()
    })

    it('номер клиента вне доступа: назван только менеджер, ссылки нет', async () => {
      const { contacts } = await renderEditable()
      contacts.foreignPhones['+380679990011'] = 'Олена Коваль'
      await savePhone('067 999 00 11')
      const note = within(await row()).getByRole('status')
      expect(note.textContent).toBe('Такий номер уже є у клієнта, з яким працює Олена Коваль.')
      expect(within(note).queryByRole('link')).toBeNull()
    })
  })

  it('email, имя и язык: в запросе только своё поле, новое значение в строке', async () => {
    const { sent } = await renderEditable()
    fireEvent.click(await pencil('Email'))
    const email = within(await row()).getByRole('textbox', { name: 'Email' })
    fireEvent.change(email, { target: { value: 'work@example.test' } })
    fireEvent.keyDown(email, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('work@example.test'))

    fireEvent.click(await pencil("Ім'я"))
    expect(within(await row()).getByRole('textbox', { name: "Ім'я" })).toBeTruthy()
    const lastName = within(await row()).getByRole('textbox', { name: 'Прізвище' })
    fireEvent.change(lastName, { target: { value: 'Коваль' } })
    fireEvent.keyDown(lastName, { key: 'Enter' })
    expect(await within(await table()).findByRole('link', { name: 'Ірина Коваль' })).toBeTruthy()

    fireEvent.click(await pencil('Мова'))
    const language = within(await row()).getByRole('combobox', { name: 'Мова' })
    await within(language).findByRole('option', { name: 'Російська' })
    fireEvent.change(language, { target: { value: 'ru' } })
    fireEvent.keyDown(language, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('Російська'))

    expect(sent).toEqual([
      { emails: ['work@example.test', 'home@example.test'] },
      { firstName: 'Ірина', lastName: 'Коваль' },
      { language: 'ru' },
    ])
  })

  // Тикет crm-tasks/19: кнопка повтора исчезает после нажатия, и потерянный фокус сохранил бы ячейку.
  it('языки не загрузились: повтор не закрывает ячейку и не сохраняет её', async () => {
    const { api: values, fail } = slowValueListsApi()
    const { sent } = await renderEditable(fullPermissions(), [], values)
    fireEvent.click(await pencil('Мова'))
    expect(within(await row()).getByText('Завантаження…')).toBeTruthy()
    fail()
    const retry = await within(await row()).findByRole('button', { name: 'Спробувати ще раз' })
    retry.focus()
    await userEvent.keyboard('{Enter}')
    const language = within(await row()).getByRole('combobox', { name: 'Мова' })
    expect(document.activeElement).toBe(language)
    await within(language).findByRole('option', { name: 'Російська' })
    expect(sent).toEqual([])
    await userEvent.selectOptions(language, 'ru')
    fireEvent.keyDown(language, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('Російська'))
    expect(sent).toEqual([{ language: 'ru' }])
  })

  // Тикет crm-deals/23. Колонка своего поля — тоже «День народження»: нужна последняя ячейка.
  it('должность и день рождения: своё поле в запросе, день в строке — без сдвига', async () => {
    const { sent } = await renderEditable(fullPermissions(), ['jobTitle', 'birthday'])
    fireEvent.click(await pencil('Посада'))
    const jobTitle = within(await row()).getByRole('textbox', { name: 'Посада' })
    fireEvent.change(jobTitle, { target: { value: 'Методистка' } })
    fireEvent.keyDown(jobTitle, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('Методистка'))

    const pens = within(await row()).getAllByRole('button', { name: 'Змінити «День народження»' })
    fireEvent.click(pens.at(-1) as HTMLElement)
    const birthday = within(await row()).getByLabelText('День народження', { selector: 'input' })
    typeWhole(birthday, '1990-03-05')
    fireEvent.keyDown(birthday, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('05.03.1990'))
    expect(sent).toEqual([{ jobTitle: 'Методистка' }, { birthday: '1990-03-05' }])
  })

  it('пустое имя не сохраняется: запроса нет, в live-области — «неправильне значення»', async () => {
    const { contacts } = await renderEditable()
    fireEvent.click(await pencil("Ім'я"))
    const firstName = within(await row()).getByRole('textbox', { name: "Ім'я" })
    fireEvent.change(firstName, { target: { value: '  ' } })
    fireEvent.keyDown(firstName, { key: 'Enter' })

    expect((await screen.findByRole('alert')).textContent).toMatch(/неправильне значення/)
    expect(await within(await table()).findByRole('link', { name: 'Ірина Мельник' })).toBeTruthy()
    expect(contacts.calls).toEqual([])
  })

  // Тикет crm-pipedrive-look/87: сообщение ячейки снимает сама ячейка.
  it('недописанная дата: сообщение, запроса нет; дописали и сохранили — сообщения нет', async () => {
    const { lists } = await renderEditable()
    fireEvent.click(await pencil('День народження'))
    const input = within(await row()).getByLabelText('День народження', { selector: 'input' })
    typePart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect((await screen.findByRole('alert')).textContent).toContain('Введіть дату повністю')
    const sentCustom = () => lists.calls.filter((call) => call.method === 'updateRelated')
    expect(sentCustom()).toEqual([])

    typeWhole(input, '1931-07-04')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(async () => expect((await row()).textContent).toContain('04.07.1931'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(sentCustom()).toHaveLength(1)

    fireEvent.click(await pencil('День народження'))
    const again = within(await row()).getByLabelText('День народження', { selector: 'input' })
    typePart(again)
    fireEvent.blur(again)
    await screen.findByRole('alert')
    fireEvent.keyDown(again, { key: 'Escape' })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(sentCustom()).toHaveLength(1)
  })

  it('организация контакта: поиск записи в ячейке, выбор, Enter — организация в строке', async () => {
    const { sent } = await renderEditable()
    fireEvent.click(await pencil('Організація'))
    const group = within(await row()).getByRole('group', { name: 'Організація' })
    const search = within(group).getByRole('combobox')
    fireEvent.change(search, { target: { value: 'Виг' } })
    fireEvent.mouseDown(await screen.findByRole('option', { name: MENU_ORGANIZATION.label }))
    fireEvent.keyDown(search, { key: 'Enter' })

    expect(
      await within(await table()).findByRole('link', { name: MENU_ORGANIZATION.label }),
    ).toBeTruthy()
    expect(sent).toEqual([{ organizationId: MENU_ORGANIZATION.id }])
  })

  it('своё поле контакта сохраняется через updateRelated; группа «только чтение» и скрытая — без карандаша', async () => {
    const { lists } = await renderEditable()
    fireEvent.click(await pencil('Хобі'))
    const input = within(await row()).getByRole('textbox', { name: 'Хобі' })
    fireEvent.change(input, { target: { value: 'Море' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(async () => expect((await row()).textContent).toContain('Море'))
    expect(lists.calls.filter((call) => call.method === 'updateRelated')).toEqual([
      {
        method: 'updateRelated',
        entity: `contact:${CONTACT_ID}`,
        value: { custom: { hobby: 'Море' } },
      },
    ])
    expect(await pencils()).not.toContain('Змінити «Закрите»')
    expect(await pencils()).not.toContain('Змінити «Таємне»')
    // Поле скрытой группы роль не видит вовсе: колонки нет.
    expect(within(await table()).queryByRole('columnheader', { name: /Таємне/ })).toBeNull()
  })

  it('без права «контакти: змінювати» карандашей нет', async () => {
    const permissions = fullPermissions()
    permissions.actions.contacts = permissions.actions.contacts.filter(
      (action) => action !== 'edit',
    )
    await renderEditable(permissions)
    // «+ Людина» видна только после загрузки прав (общий запрос с ListView): без этого
    // ожидания карандашей не было бы и с правом.
    expect(await screen.findByRole('button', { name: '+ Людина' })).toBeTruthy()
    expect(await pencils()).toEqual([])
    // Ссылка на контакт и значения на месте — строка та же, только без правки.
    expect((await row()).textContent).toContain('+380 67 123 4567')
  })

  it('таблица с карандашами и с открытой правкой имени — без нарушений axe', async () => {
    await renderEditable()
    await pencil('Телефон')
    expect(await axeViolations(await table())).toEqual([])
    fireEvent.click(await pencil("Ім'я"))
    expect(await axeViolations(await table())).toEqual([])
  })
})
