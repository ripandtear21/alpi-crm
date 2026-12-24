import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import {
  type ContactInput,
  type ContactRecord,
  ContactsApiError,
} from '../contact-form/contacts-api.ts'
import {
  CONTACT_ID,
  type FakeContactsApi,
  fakeContactsApi,
  OTHER_CONTACT_ID,
  sampleContact,
} from '../contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from '../custom-fields/custom-fields-api.tsx'
import {
  type FakeCustomFieldsApi,
  fakeCustomFieldsApi,
  fieldDef,
  fieldGroup,
} from '../custom-fields/fake-custom-fields-api.ts'
import { typePart, typeWhole } from '../date-input/type-date.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { CurrentProjectProvider } from '../project-switcher/current-project.tsx'
import { PROJECT_ALPI } from '../project-switcher/fake-projects-api.ts'
import { fakeValueListsApi, slowValueListsApi } from '../value-lists/fake-value-lists-api.ts'
import { type ValueListsApi, ValueListsApiProvider } from '../value-lists/value-lists-api.tsx'
import { RecordFields, type RecordFieldsMode } from './record-fields.tsx'

// Поля контакта с правкой на месте (тикет crm-pipedrive-look/30): стандартные поля и свои поля
// группы, Enter сохраняет, Escape отменяет, телефон — любой, с подсказками (crm-deals/19), без
// права — без карандашей. Подставные клиенты контактов и своих полей; имена вымышленные.

const GROUP = fieldGroup({ entity: 'contact', nameUk: 'Про клієнта' })
const HOBBY = fieldDef({ entity: 'contact', groupId: GROUP.id, code: 'hobby', nameUk: 'Хобі' })

/** Экран в миниатюре: контакт в состоянии, ответ правки заменяет его. */
function Harness({
  api,
  initial,
  permissions,
  mode,
}: {
  api: FakeContactsApi
  initial: ContactRecord
  permissions: RolePermissions
  mode: RecordFieldsMode | undefined
}) {
  const [contact, setContact] = useState(() => structuredClone(initial))
  return (
    <RecordFields
      api={api}
      projectId={PROJECT_ALPI.id}
      contact={contact}
      user={{ userId: 'user-1', name: 'Власник', disabled: false }}
      permissions={permissions}
      {...(mode ? { mode } : {})}
      onSaved={setContact}
    />
  )
}

function setup({
  api = fakeContactsApi(),
  permissions = fullPermissions(),
  mode,
  values = fakeValueListsApi(),
}: {
  api?: FakeContactsApi
  permissions?: RolePermissions
  mode?: RecordFieldsMode
  /** Справочники: языки контакта. */
  values?: ValueListsApi
} = {}) {
  /** Что ушло в API правкой: поля запроса изменения контакта. */
  const inputs: ContactInput[] = []
  const update = api.updateContact.bind(api)
  api.updateContact = (projectId, id, input) => {
    inputs.push(structuredClone(input))
    return update(projectId, id, input)
  }
  // Своё поле заполнено: после тикета 28 пустые поля по умолчанию скрыты («Тільки заповнені»).
  for (const contact of api.contacts) Object.assign(contact, { custom: { hobby: 'Футбол' } })
  const fields: FakeCustomFieldsApi = fakeCustomFieldsApi({
    groups: [GROUP],
    fields: [HOBBY],
    record: (_entity, id) =>
      api.contacts.find((item) => item.id === id) as
        | (ContactRecord & { custom: Record<string, unknown> })
        | undefined,
  })
  const initial = api.contacts[0]
  if (!initial) throw new Error('нужен хотя бы один контакт')
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({
    component: () => (
      <CurrentProjectProvider projects={[PROJECT_ALPI]} code="alpi" queryClient={queryClient}>
        {/* Как на экране: поля внутри ориентира страницы (правило axe «region»). */}
        <main>
          <Harness api={api} initial={initial} permissions={permissions} mode={mode} />
        </main>
      </CurrentProjectProvider>
    ),
  })
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fields}>
          <ValueListsApiProvider api={values}>
            <RouterProvider router={router} />
          </ValueListsApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { api, fields, inputs, queryClient, user: userEvent.setup() }
}

const pencil = (field: string) => screen.findByRole('button', { name: `Змінити «${field}»` })

describe('поля контакта: правка на месте', () => {
  it('имя: карандаш открывает поле, Enter сохраняет только имя', async () => {
    const { api, inputs, user } = setup()
    await user.click(await pencil("Ім'я"))
    const form = await screen.findByRole('form', { name: "Ім'я" })
    const input = within(form).getByLabelText("Ім'я")
    await user.clear(input)
    await user.type(input, 'Олена{Enter}')

    await waitFor(() => expect(screen.queryByRole('form', { name: "Ім'я" })).toBeNull())
    expect((await pencil("Ім'я")).textContent).toContain('Олена')
    expect(inputs).toEqual([{ firstName: 'Олена' }])
    expect(api.contacts[0]?.firstName).toBe('Олена')
  })

  it('доступ к организации закрыли: название из кэша скрыто и в строке, и в правке', async () => {
    const { api, queryClient, user } = setup()
    await screen.findByRole('link', { name: 'ТОВ Вигадана' })
    api.organization = async () => {
      throw new ContactsApiError(403, 'PERMISSION_DENIED')
    }
    void queryClient.invalidateQueries()
    await waitFor(() => expect(screen.queryByText('ТОВ Вигадана')).toBeNull())
    await user.click(await pencil('Організація'))
    await screen.findByRole('form', { name: 'Організація' })
    expect(screen.queryByText('ТОВ Вигадана')).toBeNull()
  })

  it('пустое имя не уходит: ошибка у поля', async () => {
    const { inputs, user } = setup()
    await user.click(await pencil("Ім'я"))
    const form = await screen.findByRole('form', { name: "Ім'я" })
    await user.clear(within(form).getByLabelText("Ім'я"))
    await user.click(within(form).getByRole('button', { name: 'Зберегти' }))

    expect(await within(form).findByText("Вкажіть ім'я.")).toBeTruthy()
    expect(inputs).toEqual([])
  })

  it('телефон: «067 123 45 67» сохраняется и показывается как введён; набирается с кодом', async () => {
    const { api, inputs, user } = setup()
    await user.click(await pencil('Телефон'))
    const form = await screen.findByRole('form', { name: 'Телефон' })
    await user.type(within(form).getByLabelText('Телефон (основний)'), '067 123 45 67{Enter}')

    const link = await screen.findByRole('link', { name: '067 123 45 67' })
    expect(link.getAttribute('href')).toBe('tel:+380671234567')
    expect(inputs).toEqual([{ phones: ['067 123 45 67'] }])
    expect(api.contacts[0]?.phones).toEqual(['067 123 45 67'])
  })

  // Тикет crm-deals/19: номер — какой сказал клиент; подсказка не мешает сохранить.
  it.each([
    ['иностранный', '612 345 678', null],
    ['короткий', '12-34', 'Схоже, номер неповний.'],
    ['с добавочным', '032 212 34 56 доб. 12', null],
    ['без одной цифры', '067 123 45 6', 'Схоже, номер неповний.'],
  ])('телефон %s сохраняется одним нажатием', async (_label, phone, hint) => {
    const { inputs, user } = setup()
    await user.click(await pencil('Телефон'))
    const form = await screen.findByRole('form', { name: 'Телефон' })
    const input = within(form).getByLabelText('Телефон (основний)')
    await user.type(input, phone)
    if (hint) expect((await within(form).findByRole('status')).textContent).toBe(hint)
    expect(input.getAttribute('aria-invalid')).toBeNull()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('link', { name: phone })).toBeTruthy()
    expect(inputs).toEqual([{ phones: [phone] }])
  })

  it('номера с подписями; номер у нескольких клиентов — пометка', async () => {
    const api = fakeContactsApi({
      contacts: [
        sampleContact({ phones: ['+380671234567', '032 212 34 56', '12-34'] }),
        sampleContact({ id: OTHER_CONTACT_ID, firstName: 'Петро', phones: ['0322123456'] }),
      ],
    })
    api.phoneLabels['032 212 34 56'] = 'робочий'
    const [contact] = api.contacts
    if (!contact) throw new Error('нет контакта')
    api.contacts[0] = await api.contact(PROJECT_ALPI.id, contact.id)
    setup({ api })
    const link = await screen.findByRole('link', { name: '032 212 34 56' })
    const list = link.closest('.record-field__list')
    expect([...(list?.children ?? [])].map((item) => item.textContent)).toEqual([
      '+380 67 123 4567основний',
      '032 212 34 56робочий',
      'Номер є в кількох клієнтів',
      '12-34',
    ])
  })

  it('форму открыли и сохранили без правок — запроса нет, номер не переписан', async () => {
    const { inputs, user } = setup({
      api: fakeContactsApi({ contacts: [sampleContact({ phones: ['+380671234567'] })] }),
    })
    await user.click(await pencil('Телефон'))
    const form = await screen.findByRole('form', { name: 'Телефон' })
    await user.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Телефон' })).toBeNull())
    expect(inputs).toEqual([])
  })

  it('второй телефон можно сделать основным: он уходит первым', async () => {
    const { api, user } = setup({
      api: fakeContactsApi({ contacts: [sampleContact({ phones: ['+380671234567'] })] }),
    })
    await user.click(await pencil('Телефон'))
    const form = await screen.findByRole('form', { name: 'Телефон' })
    await user.click(within(form).getByRole('button', { name: '+ Телефон' }))
    await user.type(within(form).getByLabelText('Телефон'), '0501112233')
    await user.click(within(form).getByRole('button', { name: 'Зробити основним' }))
    await user.click(within(form).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(api.contacts[0]?.phones).toEqual(['0501112233', '+380671234567']))
  })

  it('телефон без цифр — причина у своего поля, запрос не уходит', async () => {
    const { inputs, user } = setup()
    await user.click(await pencil('Телефон'))
    const form = await screen.findByRole('form', { name: 'Телефон' })
    const input = within(form).getByLabelText('Телефон (основний)')
    await user.type(input, 'немає{Enter}')

    expect(
      await within(form).findByText(
        'У номері має бути хоча б одна цифра, а весь текст — не довший за 100 знаків.',
      ),
    ).toBeTruthy()
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(inputs).toEqual([])
  })

  it('номер есть у другого клиента: подсказка со ссылкой, правка сохраняется, подсказка остаётся у номера', async () => {
    const { api, user } = setup({
      api: fakeContactsApi({
        contacts: [
          sampleContact(),
          sampleContact({ id: OTHER_CONTACT_ID, firstName: 'Петро', phones: ['+380671234567'] }),
        ],
      }),
    })
    await user.click(await pencil('Телефон'))
    const form = await screen.findByRole('form', { name: 'Телефон' })
    await user.type(within(form).getByLabelText('Телефон (основний)'), '(067) 123-45-67')

    const hint = await within(form).findByRole('status')
    expect(hint.textContent).toBe('Такий номер уже є у клієнта Петро Мельник.')
    const link = within(hint).getByRole('link', { name: 'Петро Мельник' })
    expect(link.getAttribute('href')).toBe(`/p/alpi/contacts/${OTHER_CONTACT_ID}`)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(await axeViolations(form)).toEqual([])

    await user.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Телефон' })).toBeNull())
    expect(api.contacts[0]?.phones).toEqual(['(067) 123-45-67'])
    expect(screen.getByRole('status').textContent).toBe(
      'Такий номер уже є у клієнта Петро Мельник.',
    )
  })

  it.each([
    ['Олена Коваль', 'Такий номер уже є у клієнта, з яким працює Олена Коваль.'],
    [null, 'Такий номер уже є у клієнта поза вашим доступом.'],
  ])(
    'клиент вне доступа (менеджер %s) — без ссылки и данных, номер сохраняется',
    async (manager, text) => {
      const api = fakeContactsApi()
      api.foreignPhones['+380679990011'] = manager
      const { user } = setup({ api })
      await user.click(await pencil('Телефон'))
      const form = await screen.findByRole('form', { name: 'Телефон' })
      await user.type(within(form).getByLabelText('Телефон (основний)'), '0679990011')

      const hint = await within(form).findByRole('status')
      expect(hint.textContent).toBe(text)
      expect(within(hint).queryByRole('link')).toBeNull()
      await user.keyboard('{Enter}')
      await waitFor(() => expect(api.contacts[0]?.phones).toEqual(['0679990011']))
    },
  )

  it('свой же номер контакта — не «другой клиент»; номер ещё дописывают — прежней подсказки нет', async () => {
    const { user } = setup({
      api: fakeContactsApi({
        contacts: [
          sampleContact({ phones: ['+380671234567'] }),
          sampleContact({ id: OTHER_CONTACT_ID, firstName: 'Петро', phones: ['+380501112233'] }),
        ],
      }),
    })
    await user.click(await pencil('Телефон'))
    const form = await screen.findByRole('form', { name: 'Телефон' })
    const input = within(form).getByLabelText('Телефон (основний)')
    await new Promise((done) => setTimeout(done, 400))
    expect(within(form).queryByRole('status')).toBeNull()
    fireEvent.change(input, { target: { value: '050 111 22 33' } })
    expect((await within(form).findByRole('status')).textContent).toContain('Петро')
    fireEvent.change(input, { target: { value: '050 111 22 34' } })
    expect(within(form).queryByRole('status')).toBeNull()
  })

  it('email: второй email добавляется к списку', async () => {
    const { inputs, user } = setup()
    await user.click(await pencil('Email'))
    const form = await screen.findByRole('form', { name: 'Email' })
    await user.click(within(form).getByRole('button', { name: '+ Email' }))
    await user.type(within(form).getByLabelText('Email'), 'second@example.test{Enter}')

    expect(await screen.findByRole('link', { name: 'second@example.test' })).toBeTruthy()
    expect(inputs).toEqual([{ emails: ['iryna@example.test', 'second@example.test'] }])
  })

  it('язык общения выбирается из списка', async () => {
    const { inputs, user } = setup()
    await user.click(await pencil('Мова спілкування'))
    const form = await screen.findByRole('form', { name: 'Мова спілкування' })
    await within(form).findByRole('option', { name: 'Російська' })
    await user.selectOptions(within(form).getByLabelText('Мова спілкування'), 'Російська')
    await user.click(within(form).getByRole('button', { name: 'Зберегти' }))

    expect((await pencil('Мова спілкування')).textContent).toContain('Російська')
    expect(inputs).toEqual([{ language: 'ru' }])
  })

  it('языки загружаются — сказано под полем; отказ — ошибка и повтор, черновик на месте', async () => {
    const { api: values, fail } = slowValueListsApi()
    const { inputs, user } = setup({ values })
    await user.click(await pencil('Мова спілкування'))
    const form = await screen.findByRole('form', { name: 'Мова спілкування' })
    expect(within(form).getByRole('status').textContent).toBe('Завантаження…')

    fail()
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Не вдалося завантажити список значень.',
    )
    expect(within(form).queryByRole('status')).toBeNull()

    await user.click(within(form).getByRole('button', { name: 'Спробувати ще раз' }))
    await within(form).findByRole('option', { name: 'Російська' })
    expect(within(form).queryByRole('alert')).toBeNull()
    await user.selectOptions(within(form).getByLabelText('Мова спілкування'), 'Російська')
    await user.click(within(form).getByRole('button', { name: 'Зберегти' }))
    expect((await pencil('Мова спілкування')).textContent).toContain('Російська')
    expect(inputs).toEqual([{ language: 'ru' }])
  })

  it('организация: прежнюю убрать, новую создать; ссылка ведёт в её карточку', async () => {
    const { api, inputs, user } = setup()
    expect(await screen.findByRole('link', { name: 'ТОВ Вигадана' })).toBeTruthy()
    await user.click(await pencil('Організація'))
    const form = await screen.findByRole('form', { name: 'Організація' })
    await user.click(within(form).getByRole('button', { name: 'Прибрати організацію' }))
    await user.type(
      within(form).getByRole('combobox', { name: 'Знайти організацію' }),
      'Нова Фірма',
    )
    await user.click(
      await within(form).findByRole('option', { name: 'Створити організацію «Нова Фірма»' }),
    )
    await user.click(within(form).getByRole('button', { name: 'Зберегти' }))

    const created = api.organizations.find((org) => org.name === 'Нова Фірма')
    const link = await screen.findByRole('link', { name: 'Нова Фірма' })
    expect(link.getAttribute('href')).toBe(`/p/alpi/organizations/${created?.id}`)
    expect(inputs).toEqual([{ organizationId: created?.id }])
  })

  it('своё поле группы правится на месте и уходит запросом своих полей контакта', async () => {
    const { fields, user } = setup()
    await user.click(await pencil('Хобі'))
    const form = await screen.findByRole('form', { name: 'Хобі' })
    await user.clear(within(form).getByLabelText('Хобі'))
    await user.type(within(form).getByLabelText('Хобі'), 'Шахи{Enter}')

    await waitFor(() =>
      expect(fields.saves).toEqual([
        { entity: 'contact', id: CONTACT_ID, custom: { hobby: 'Шахи' } },
      ]),
    )
    expect((await pencil('Хобі')).textContent).toBe('Шахи')
  })
})

describe('поля контакта: Escape отменяет', () => {
  it('стандартное поле: Escape закрывает правку, значение прежнее, запроса нет', async () => {
    const { inputs, user } = setup()
    await user.click(await pencil("Ім'я"))
    const form = await screen.findByRole('form', { name: "Ім'я" })
    await user.type(within(form).getByLabelText("Ім'я"), 'на{Escape}')

    await waitFor(() => expect(screen.queryByRole('form', { name: "Ім'я" })).toBeNull())
    expect((await pencil("Ім'я")).textContent).toContain('Ірина')
    expect(inputs).toEqual([])
  })

  it('своё поле: Escape закрывает правку, запроса нет', async () => {
    const { fields, user } = setup()
    await user.click(await pencil('Хобі'))
    const form = await screen.findByRole('form', { name: 'Хобі' })
    await user.clear(within(form).getByLabelText('Хобі'))
    await user.type(within(form).getByLabelText('Хобі'), 'Шахи{Escape}')

    await waitFor(() => expect(screen.queryByRole('form', { name: 'Хобі' })).toBeNull())
    expect((await pencil('Хобі')).textContent).toBe('Футбол')
    expect(fields.saves).toEqual([])
  })

  it('Escape в открытом списке организаций закрывает только список', async () => {
    const { user } = setup({
      api: fakeContactsApi({ contacts: [sampleContact({ organizationId: null })] }),
    })
    await user.click(await pencil('Організація'))
    const form = await screen.findByRole('form', { name: 'Організація' })
    await user.type(within(form).getByRole('combobox', { name: 'Знайти організацію' }), 'ТОВ')
    await within(form).findByRole('option', { name: 'ТОВ Вигадана' })
    await user.keyboard('{Escape}')

    expect(within(form).queryByRole('option')).toBeNull()
    expect(screen.getByRole('form', { name: 'Організація' })).toBeTruthy()
  })
})

// Тикет crm-deals/23: должность и день рождения — рядом с основными полями, и в блоке сделки тоже.
describe('поля контакта: должность и день рождения', () => {
  const filled = () =>
    fakeContactsApi({
      contacts: [sampleContact({ jobTitle: 'Директорка школи', birthday: '1990-03-05' })],
    })

  it.each(['contact', 'deal'] as const)('видны в режиме «%s», день — без сдвига', async (mode) => {
    setup({ api: filled(), mode })
    expect((await pencil('Посада')).textContent).toContain('Директорка школи')
    expect((await pencil('День народження')).textContent).toContain('05.03.1990')
  })

  it('пустые — как остальные пустые; записываются и очищаются по одному полю', async () => {
    const { inputs, user } = setup()
    expect((await pencil('Посада')).textContent).toContain('—')
    await user.click(await pencil('Посада'))
    await user.type(screen.getByRole('textbox', { name: 'Посада' }), ' Методистка {Enter}')
    await waitFor(() => expect(inputs).toEqual([{ jobTitle: 'Методистка' }]))
    await user.click(await pencil('День народження'))
    typeWhole(screen.getByLabelText('День народження', { selector: 'input' }), '1988-02-29')
    await user.click(screen.getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(inputs.at(-1)).toEqual({ birthday: '1988-02-29' }))
    expect((await pencil('День народження')).textContent).toContain('29.02.1988')
    await user.click(await pencil('День народження'))
    typeWhole(screen.getByLabelText('День народження', { selector: 'input' }), '')
    await user.click(screen.getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(inputs.at(-1)).toEqual({ birthday: null }))
  })

  it('недописанная дата прежнюю не стирает: ошибка у поля, запроса нет', async () => {
    const { inputs, user } = setup({ api: filled() })
    await user.click(await pencil('День народження'))
    const input = screen.getByLabelText('День народження', { selector: 'input' })
    typePart(input)
    await user.click(screen.getByRole('button', { name: 'Зберегти' }))
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(inputs).toEqual([])
  })
})

describe('поля контакта: права и режим', () => {
  it('без права «змінювати» — значения видны, карандашей нет', async () => {
    const permissions = fullPermissions()
    permissions.actions.contacts = ['view']
    setup({ permissions })

    expect(await screen.findByRole('link', { name: 'iryna@example.test' })).toBeTruthy()
    expect(await screen.findByText('Ірина')).toBeTruthy()
    expect(await screen.findByText('Хобі')).toBeTruthy()
    expect(screen.getByText('Футбол')).toBeTruthy()
    expect(screen.queryAllByRole('button', { name: /^Змінити/ })).toEqual([])
  })

  it('режим сделки — без строк имени и фамилии', async () => {
    setup({ mode: 'deal' })
    expect(await pencil('Телефон')).toBeTruthy()
    expect(screen.queryByRole('button', { name: "Змінити «Ім'я»" })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Змінити «Прізвище»' })).toBeNull()
  })

  it('axe: поля и открытая правка телефона — без нарушений', async () => {
    const { user } = setup({
      api: fakeContactsApi({ contacts: [sampleContact({ phones: ['+380671234567'] })] }),
    })
    await pencil('Хобі')
    expect(await axeViolations(document.body)).toEqual([])

    await user.click(await pencil('Телефон'))
    await screen.findByRole('form', { name: 'Телефон' })
    expect(await axeViolations(document.body)).toEqual([])
  })
})
