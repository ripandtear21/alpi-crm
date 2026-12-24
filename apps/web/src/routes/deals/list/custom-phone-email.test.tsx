import type { FieldEntity } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { fieldDef } from '../../../components/custom-fields/fake-custom-fields-api.ts'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import { MENU_ORGANIZATION } from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import {
  type FakeListsApi,
  fakeContactRow,
  fakeDealRow,
  fakeListsApi,
  fakeOrganizationRow,
} from './fake-lists-api.ts'

// Колонки своих полей «телефон» и «email» в списках (тикет crm-pipedrive-look/76): вид, ссылка,
// копирование и правка — как у стандартных колонок (тикет crm-pipedrive-look/73). Настоящее дерево
// маршрутов, подставные API; номера и адреса вымышленные.

const GROUP = '00000000-0000-4000-9700-000000009999'
/** Запись строки `index`; правят первую. */
const recordId = (index: number) => `00000000-0000-4000-9701-00000000000${index + 1}`
const RECORD_ID = recordId(0)
/** Название записи: строки находят по нему, порядок выдачи у списков разный. */
const nameOf = (index: number) => `Запис ${index}`

type Values = Record<string, unknown>

interface ListCase {
  name: string
  path: string
  /** Чьё поле: запись списка или контакт и организация сделки. */
  entity: FieldEntity
  prefix: string
  suffix: string
  rows: (values: readonly Values[]) => Parameters<typeof fakeListsApi>[0]
  list: 'deals' | 'contacts' | 'organizations'
  /** Запрос правки: метод и запись. */
  update: { method: string; entity: string }
}

const LISTS: ListCase[] = [
  {
    name: 'сделки, поле сделки',
    path: '/deals/list',
    entity: 'deal',
    prefix: 'custom.',
    suffix: '',
    rows: (values) => ({
      deals: values.map((custom, i) => fakeDealRow({ id: recordId(i), title: nameOf(i), custom })),
    }),
    list: 'deals',
    update: { method: 'updateDeal', entity: RECORD_ID },
  },
  {
    name: 'сделки, поле контакта',
    path: '/deals/list',
    entity: 'contact',
    prefix: 'contact.custom.',
    suffix: ' (Контакт)',
    rows: (values) => ({
      deals: values.map((contactCustom, i) =>
        fakeDealRow({ title: nameOf(i), primaryContactId: recordId(i), contactCustom }),
      ),
    }),
    list: 'deals',
    update: { method: 'updateRelated', entity: `contact:${RECORD_ID}` },
  },
  {
    name: 'сделки, поле организации',
    path: '/deals/list',
    entity: 'organization',
    prefix: 'organization.custom.',
    suffix: ' (Організація)',
    rows: (values) => ({
      deals: values.map((organizationCustom, i) =>
        fakeDealRow({
          title: nameOf(i),
          organizationId: MENU_ORGANIZATION.id,
          organizationName: MENU_ORGANIZATION.label,
          organizationCustom,
        }),
      ),
    }),
    list: 'deals',
    update: { method: 'updateRelated', entity: `organization:${MENU_ORGANIZATION.id}` },
  },
  {
    name: 'контакты',
    path: '/p/alpi/contacts',
    entity: 'contact',
    prefix: 'custom.',
    suffix: '',
    rows: (values) => ({
      contacts: values.map((custom, i) =>
        fakeContactRow({ id: recordId(i), firstName: nameOf(i), lastName: null, custom }),
      ),
    }),
    list: 'contacts',
    update: { method: 'updateRelated', entity: `contact:${RECORD_ID}` },
  },
  {
    name: 'организации',
    path: '/p/alpi/organizations',
    entity: 'organization',
    prefix: 'custom.',
    suffix: '',
    rows: (values) => ({
      organizations: values.map((custom, i) =>
        fakeOrganizationRow({ id: recordId(i), name: nameOf(i), custom }),
      ),
    }),
    list: 'organizations',
    update: { method: 'updateRelated', entity: `organization:${RECORD_ID}` },
  },
]

const PHONE = 'Робочий телефон'
const EMAIL = 'Робоча пошта'

const table = () => screen.findByRole('table', { name: /за фільтром/ })

/** Список с двумя своими полями; строки — по одной на каждое значение `values`. */
async function renderList(list: ListCase, values: readonly Values[]): Promise<FakeListsApi> {
  const phone = fieldDef({
    entity: list.entity,
    groupId: GROUP,
    code: 'work_phone',
    type: 'phone',
    nameUk: PHONE,
  })
  const email = fieldDef({
    entity: list.entity,
    groupId: GROUP,
    code: 'work_email',
    type: 'email',
    nameUk: EMAIL,
  })
  const api = fakeListsApi(list.rows(values))
  api.customFields = [phone, email]
  api.savedColumns[list.list] = [
    list.list === 'deals' ? 'title' : 'name',
    `${list.prefix}${phone.id}`,
    `${list.prefix}${email.id}`,
  ]
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [list.path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: api,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await within(await table()).findByRole('columnheader', {
    name: new RegExp(`^${EMAIL}`),
  })
  await waitFor(async () =>
    expect(within(await table()).getAllByRole('row')).toHaveLength(values.length + 1),
  )
  return api
}

/** Ячейки колонки `name` в порядке значений, а не выдачи. */
async function column(name: string): Promise<HTMLElement[]> {
  const [header, ...rows] = within(await table()).getAllByRole('row')
  const index = within(header as HTMLElement)
    .getAllByRole('columnheader')
    .findIndex((cell) => cell.textContent?.includes(name))
  const rowName = (row: HTMLElement) => /Запис \d/.exec(row.textContent ?? '')?.[0] ?? ''
  return rows
    .sort((a, b) => rowName(a).localeCompare(rowName(b)))
    .map((row) => row.querySelectorAll('td').item(index))
}

const first = async (name: string) => (await column(name))[0] as HTMLElement

/** Текст ячейки и адрес ссылки в ней; ссылки нет — null. */
const shown = (cell: HTMLElement) => [
  cell.textContent,
  cell.querySelector('a')?.getAttribute('href') ?? null,
]

const STORED = { work_phone: '+380671234567', work_email: 'olena@example.com' }

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

describe.each(LISTS)('свои поля «телефон» и «email» в списке: $name', (list) => {
  it('номер по группам и email — ссылки tel: и mailto:; пустое, закрытое и непохожее — без ссылки, как есть', async () => {
    await renderList(list, [
      STORED,
      // Пустое и закрытое сервером значение: в ответе null или нет ключа.
      { work_phone: null, work_email: null },
      {},
      // Старые данные: номер со словами и не адрес.
      { work_phone: '0671234567 доб. 12', work_email: 'olena@' },
      { work_phone: 'javascript:0671234567', work_email: 'javascript:alert(1)' },
      { work_phone: '112', work_email: 'a@example.com?bcc=b@example.com' },
      // Номер и адрес, записанные с лишними пробелами, — всё же номер и адрес.
      { work_phone: '067 123 45 67', work_email: ' olena@example.com ' },
    ])
    expect((await column(PHONE)).map(shown)).toEqual([
      ['+380 67 123 4567', 'tel:+380671234567'],
      ['', null],
      ['', null],
      // Номер — любой текст с цифрой (тикет crm-deals/19); набираются только цифры номера.
      ['0671234567 доб. 12', 'tel:+380671234567'],
      ['javascript:0671234567', 'tel:+380671234567'],
      ['112', 'tel:112'],
      // Номер без «+» — как записан: в международный вид он не переводится (тикет crm-deals/18).
      ['067 123 45 67', 'tel:+380671234567'],
    ])
    expect((await column(EMAIL)).map(shown)).toEqual([
      ['olena@example.com', 'mailto:olena@example.com'],
      ['', null],
      ['', null],
      ['olena@', null],
      ['javascript:alert(1)', null],
      ['a@example.com?bcc=b@example.com', null],
      ['olena@example.com', 'mailto:olena@example.com'],
    ])
  }, 15_000)

  it('щелчок по ссылке не открывает правку; мимо ссылки — правка исходного значения, Enter сохраняет', async () => {
    const api = await renderList(list, [STORED])
    const label = (name: string) => `${name}${list.suffix}`
    await within(await first(PHONE)).findByRole('button', { name: `Змінити «${label(PHONE)}»` })
    // Переход по tel: и mailto: в тесте не нужен.
    const stay = (event: Event) => event.preventDefault()
    document.addEventListener('click', stay)
    try {
      for (const name of [PHONE, EMAIL]) {
        fireEvent.click(within(await first(name)).getByRole('link'))
        expect(within(await table()).queryByRole('textbox'), name).toBeNull()
      }
    } finally {
      document.removeEventListener('click', stay)
    }
    expect(await axeViolations(await table())).toEqual([])

    const edits = [
      [PHONE, STORED.work_phone, '050 111 22 33', { work_phone: '050 111 22 33' }],
      [EMAIL, STORED.work_email, 'Nova@Example.com', { work_email: 'nova@example.com' }],
    ] as const
    for (const [name, before, typed, custom] of edits) {
      const link = within(await first(name)).getByRole('link')
      fireEvent.click(link.closest('.list-cell') as HTMLElement)
      const input = within(await first(name)).getByRole<HTMLInputElement>('textbox', {
        name: label(name),
      })
      expect(input.value).toBe(before)
      fireEvent.change(input, { target: { value: typed } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() =>
        expect(api.calls.filter((call) => call.method === list.update.method).at(-1)).toEqual({
          ...list.update,
          value: { custom },
        }),
      )
      await waitFor(async () =>
        expect(within(await table()).queryByRole('textbox', { name: label(name) })).toBeNull(),
      )
    }
  }, 15_000)
})
