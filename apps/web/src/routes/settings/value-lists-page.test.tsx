import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import {
  type FakeValueListsApi,
  fakeValueListsApi,
  listValue,
} from '../../components/value-lists/fake-value-lists-api.ts'
import {
  createValueListsApi,
  ValueListsApiProvider,
} from '../../components/value-lists/value-lists-api.tsx'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeFieldsApi } from './fields/fake-fields-api.ts'

// Экран «Налаштування → Списки значень» (тикет crm-tasks/19) в настоящем дереве маршрутов:
// подставные справочники и права из `GET /project/access`.

const languages = () => [
  listValue({ code: 'uk', nameUk: 'Українська', nameRu: 'Украинский', position: 1, used: true }),
  listValue({ code: 'ru', nameUk: 'Російська', nameRu: 'Русский', position: 2 }),
]

async function open({
  permissions = fullPermissions(),
  language = 'uk',
}: {
  permissions?: RolePermissions
  language?: Language
} = {}): Promise<FakeValueListsApi> {
  const api = fakeValueListsApi({ contactLanguages: languages() })
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/settings/value-lists'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    fields: fakeFieldsApi({ permissions }),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <ValueListsApiProvider api={api}>
          <RouterProvider router={router} />
        </ValueListsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return api
}

/** Строки справочника языков. */
async function rows(): Promise<HTMLElement[]> {
  const list = await screen.findByRole('list', { name: 'Мови спілкування' })
  return within(list).getAllByRole('listitem')
}

const names = async () =>
  (await rows()).map((row) => (within(row).getByRole('textbox') as HTMLInputElement).value)

const click = (row: HTMLElement | undefined, name: string | RegExp) =>
  fireEvent.click(within(row as HTMLElement).getByRole('button', { name }))

describe('экран «Списки значень»', () => {
  it('два справочника; удалить можно только неиспользованное', async () => {
    const api = await open()
    expect(await screen.findByRole('list', { name: 'Результати задач' })).toBeTruthy()
    expect(await names()).toEqual(['Українська', 'Російська'])
    const [uk, ru] = await rows()
    expect(within(uk as HTMLElement).queryByRole('button', { name: /^Видалити/ })).toBeNull()
    click(ru, 'Видалити «Російська»')
    await waitFor(async () => expect(await names()).toEqual(['Українська']))
    expect(api.calls).toEqual([['remove', 'contactLanguages', 'ru']])
  })

  it('добавить, переименовать (одно название на оба языка), переставить, в архив и вернуть', async () => {
    const api = await open()
    await rows()
    const added = screen.getByRole('textbox', { name: 'Нова мова' })
    fireEvent.change(added, { target: { value: 'Польська' } })
    fireEvent.submit(added.closest('form') as HTMLFormElement)
    await waitFor(async () => expect(await names()).toHaveLength(3))

    const input = screen.getByRole('textbox', { name: 'Назва «Українська»' })
    fireEvent.change(input, { target: { value: 'Мова А' } })
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    await waitFor(async () => expect((await names())[0]).toBe('Мова А'))

    click((await rows())[0], 'Нижче: Мова А')
    await waitFor(async () => expect(await names()).toEqual(['Російська', 'Мова А', 'Польська']))
    click((await rows())[0], 'В архів')
    await waitFor(async () => expect((await rows())[0]?.textContent).toContain('в архіві'))
    click((await rows())[0], 'Повернути з архіву')
    await waitFor(async () => expect((await rows())[0]?.textContent).not.toContain('в архіві'))

    expect(api.calls).toEqual([
      ['create', 'contactLanguages', 'Польська'],
      ['update', 'contactLanguages', 'uk', { nameUk: 'Мова А', nameRu: null }],
      ['reorder', 'contactLanguages', ['ru', 'uk', 'value_3']],
      ['update', 'contactLanguages', 'ru', { archived: true }],
      ['update', 'contactLanguages', 'ru', { archived: false }],
    ])
  })

  it('отказ сервера — сообщением, введённое остаётся', async () => {
    const api = await open()
    const [, ru] = await rows()
    const value = api.values.contactLanguages.find((item) => item.code === 'ru')
    // Значение успели использовать, пока экран открыт.
    if (value) value.used = true
    click(ru, 'Видалити «Російська»')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Це значення вже використовували: його можна лише прибрати в архів.',
    )
    expect(await names()).toEqual(['Українська', 'Російська'])
  })

  it('без права «налаштування проєкту» — названия без кнопок; виден только справочник своих записей', async () => {
    const permissions = fullPermissions()
    permissions.standalone = []
    permissions.actions.tasks = []
    await open({ permissions })
    expect((await rows()).map((row) => row.textContent)).toEqual(['Українська', 'Російська'])
    expect(screen.queryByRole('list', { name: 'Результати задач' })).toBeNull()
    const section = screen.getByRole('heading', { level: 1 }).closest('section') as HTMLElement
    expect(within(section).queryAllByRole('button')).toEqual([])
    expect(within(section).queryAllByRole('textbox')).toEqual([])
  })

  it('без права видеть задачи и контакты — «немає доступу»', async () => {
    const permissions = fullPermissions()
    permissions.actions.tasks = []
    permissions.actions.contacts = []
    await open({ permissions })
    expect(await screen.findByRole('heading', { name: 'Немає доступу' })).toBeTruthy()
  })

  it('русский интерфейс: русские названия начальных значений', async () => {
    await open({ language: 'ru' })
    const list = await screen.findByRole('list', { name: 'Языки общения' })
    expect(
      within(list)
        .getAllByRole('textbox')
        .map((input) => (input as HTMLInputElement).value),
    ).toEqual(['Украинский', 'Русский'])
  })

  it('axe — без нарушений', async () => {
    await open()
    const section = (await rows())[0]?.closest('.directory') as Element
    expect(await axeViolations(section)).toEqual([])
  })
})

describe('клиент справочников', () => {
  it('адреса и методы — как у API: правка и порядок — PUT', async () => {
    const sent: string[] = []
    const api = createValueListsApi(async (input, init) => {
      sent.push(`${init?.method} ${String(input)} ${init?.body ?? ''}`.trim())
      return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json([])
    })
    await api.list('p1', 'taskResults')
    await api.create('p1', 'taskResults', 'Нове')
    await api.update('p1', 'contactLanguages', 'v1', { archived: true })
    await api.reorder('p1', 'taskResults', ['v1'])
    await api.remove('p1', 'contactLanguages', 'v1')
    expect(sent).toEqual([
      'GET /api/v1/task-results?archived=true',
      'POST /api/v1/task-results {"nameUk":"Нове"}',
      'PUT /api/v1/contact-languages/v1 {"archived":true}',
      'PUT /api/v1/task-results/order {"ids":["v1"]}',
      'DELETE /api/v1/contact-languages/v1',
    ])
  })
})
