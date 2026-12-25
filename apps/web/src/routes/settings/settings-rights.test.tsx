import type {
  Action,
  ProjectAccess,
  Resource,
  RoleTemplateKey,
  StandalonePermission,
} from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { DealLabelsApiProvider } from '../../components/deal-labels/deal-labels-api.tsx'
import { fakeDealLabelsApi } from '../../components/deal-labels/fake-deal-labels-api.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { accessOf } from './fake-access.ts'
import { fakeApiKeysApi } from './fake-api-keys-api.ts'
import { fakeMembersApi, MANAGER_ROLE_ID } from './fake-members-api.ts'
import { fakePipelinesApi } from './fake-pipelines-api.ts'
import { fakeProductsApi } from './fake-products-api.ts'
import { fakeRolesApi } from './fake-roles-api.ts'
import { fakeTaskTypesApi } from './fake-task-types-api.ts'
import { fakeField, fakeFieldsApi } from './fields/fake-fields-api.ts'
import { fakeHistoryApi } from './history/fake-history-api.ts'
import { HistoryApiProvider } from './history/history-api.tsx'

// Права в настройках (тикет crm-pipedrive-look/72) в настоящем дереве маршрутов: какие плитки и
// кнопки видят менеджер, тимлид, администратор и роль со своим набором прав. Подставные клиенты
// отвечают 403 на чтение там же, где сервер: право маршрута — в таблице «Результата» тикета.

/** Права «ничего, кроме названного». */
function custom(
  actions: Partial<Record<Resource, Action[]>>,
  standalone: StandalonePermission[] = [],
): ProjectAccess {
  const access = accessOf('manager')
  for (const resource of Object.keys(access.permissions.actions) as Resource[]) {
    access.permissions.actions[resource] = actions[resource] ?? []
  }
  access.permissions.standalone = standalone
  return access
}

const ALL: Action[] = ['view', 'create', 'edit', 'delete']

function apis(access: ProjectAccess) {
  const without = (resource: Resource) => !access.permissions.actions[resource].includes('view')
  const users = without('users_roles')
  const members = fakeMembersApi({ access })
  if (users) {
    const refuse = fakeRolesApi({ deny: true }).list
    members.list = refuse as never
    members.listTeams = refuse as never
  }
  const fields = fakeFieldsApi({ permissions: access.permissions })
  fields.access = async () => structuredClone(access)
  return {
    fields,
    members,
    roles: fakeRolesApi({ deny: users, access }),
    pipelines: fakePipelinesApi({ deny: without('deals'), access }),
    taskTypes: fakeTaskTypesApi({ deny: without('tasks'), access }),
    products: fakeProductsApi({ deny: without('products'), access }),
    apiKeys: fakeApiKeysApi({ deny: without('integrations'), admin: access.isAdmin, access }),
  }
}

type Apis = ReturnType<typeof apis>

function open(path: string, access: ProjectAccess, change: (all: Apis) => void = () => {}) {
  const all = apis(access)
  change(all)
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    ...all,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={fakeHistoryApi()}>
          <DealLabelsApiProvider api={fakeDealLabelsApi()}>
            <RouterProvider router={router} />
          </DealLabelsApiProvider>
        </HistoryApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return all
}

async function tiles(): Promise<string[]> {
  const nav = await screen.findByRole('navigation', { name: 'Розділи налаштувань' })
  return within(nav)
    .getAllByRole('link')
    .map((link) => link.textContent ?? '')
}

/** Экран раздела — без шапки и меню. */
async function section(title: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { level: 1, name: title })
  return heading.closest('section') as HTMLElement
}

/** Кнопки и поля экрана: их у раздела «только смотреть» нет. */
function controls(root: HTMLElement): string[] {
  return ['button', 'textbox', 'combobox', 'spinbutton', 'checkbox', 'form'].flatMap((role) =>
    within(root)
      .queryAllByRole(role)
      .map((item) => `${role}: ${item.getAttribute('aria-label') ?? item.textContent}`),
  )
}

const button = (root: HTMLElement, name: string | RegExp) =>
  within(root).queryByRole('button', { name })

const EVERYONE = ['Історія операцій']
const VIEW_ONLY = [
  'Історія операцій',
  'Воронки',
  'Причини програшу',
  'Типи задач',
  'Списки значень',
  'Товари',
]

describe('плитки настроек', () => {
  it.each<[RoleTemplateKey, string[]]>([
    ['manager', VIEW_ONLY],
    ['teamlead', VIEW_ONLY],
    ['head', [...VIEW_ONLY, 'Кошик']],
    [
      'admin',
      [
        'Ролі та права',
        'Журнал дій',
        'Історія операцій',
        'Користувачі',
        'Команди',
        'Воронки',
        'Причини програшу',
        'Мітки',
        'Типи задач',
        'Списки значень',
        'Валюти',
        'Товари',
        'Ключі API',
        'Вебхуки',
        'Джерела',
        'Поля',
        'Синхронізація з Pipedrive',
        'Кошик',
      ],
    ],
  ])('роль %s видит только то, что может открыть', async (role, expected) => {
    open('/settings', accessOf(role))
    await waitFor(async () => expect(await tiles()).toEqual(expected))
  })

  it('свой набор прав: ровно разделы этих прав', async () => {
    open('/settings', custom({ integrations: ['view'], trash: ['view'] }, ['project_settings']))
    await waitFor(async () =>
      expect(await tiles()).toEqual([
        'Журнал дій',
        'Історія операцій',
        'Причини програшу',
        'Валюти',
        'Ключі API',
        'Вебхуки',
        'Джерела',
        'Кошик',
      ]),
    )
  })

  it('право менять воронки без права видеть сделки: справочники сделок закрыты', async () => {
    open('/settings', custom({ pipelines: ALL, tasks: ['view'] }))
    await waitFor(async () =>
      expect(await tiles()).toEqual([...EVERYONE, 'Типи задач', 'Списки значень']),
    )
  })

  it('пока права грузятся — только открытое всем, личные настройки доступны', async () => {
    let answer: (access: ProjectAccess) => void = () => {}
    open('/settings', accessOf('admin'), ({ fields }) => {
      fields.access = () => new Promise((resolve) => (answer = resolve))
    })
    expect(await tiles()).toEqual(EVERYONE)
    expect(screen.queryByRole('alert')).toBeNull()
    await openProfileMenu()

    answer(accessOf('manager'))
    await waitFor(async () => expect(await tiles()).toEqual(VIEW_ONLY))
  })

  it('запрос прав отказал — сообщение, закрытое не показано, личные настройки доступны', async () => {
    open('/settings', accessOf('admin'), ({ fields }) => {
      fields.access = async () => {
        throw new Error('нет ответа')
      }
    })
    expect((await screen.findByRole('alert')).textContent).toMatch(/перевірити ваші права/)
    expect(await tiles()).toEqual(EVERYONE)
    await openProfileMenu()
  })
})

/** Личные настройки — в меню аватара, от прав роли не зависят. */
async function openProfileMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'Профіль' }))
  expect(await screen.findByRole('menuitem', { name: 'Особисті налаштування' })).toBeTruthy()
}

describe('раздел «только смотреть»', () => {
  const SECTIONS: [string, string, string[]][] = [
    ['/settings/pipelines', 'Воронки', ['ALPI', 'Новий лід', 'Передано в роботу', 'вимкнено']],
    [
      '/settings/lost-reasons',
      'Причини програшу',
      ['Якість ліда', 'Не дозвон', 'Вимагати причину програшу: вимкнено'],
    ],
    ['/settings/task-types', 'Типи задач', ['Дзвінок', 'Звонок 📞', 'Дожим', 'в архіві']],
    ['/settings/products', 'Товари', ['Курс', '100', '4 000', 'Вебінар']],
  ]

  for (const role of ['manager', 'teamlead'] as const) {
    it.each(SECTIONS)(
      `${role}, %s: данные есть, кнопок и полей нет`,
      async (path, title, texts) => {
        open(path, accessOf(role))
        const root = await section(title)
        for (const text of texts) expect(root.textContent).toContain(text)
        expect(controls(root)).toEqual([])
      },
    )
  }

  it.each(SECTIONS)('администратор, %s: правка и создание на месте', async (path, title) => {
    open(path, accessOf('admin'))
    const root = await section(title)
    const create = within(root).getAllByRole('button', { name: /^(Створити|Додати)/ })
    expect(create.length).toBeGreaterThan(0)
    expect(within(root).getAllByRole('button', { name: 'В архів' }).length).toBeGreaterThan(0)
  })

  it('поля карточки канбана — названиями, без выбора', async () => {
    const field = fakeField({ id: '00000000-0000-4000-8000-000000000777', nameUk: 'Рівень' })
    open('/settings/pipelines', accessOf('manager'), ({ pipelines }) => {
      pipelines.dealFieldList = [field]
      pipelines.cardFieldIds = { [pipelines.pipelines[0]?.id ?? '']: [field.id] }
    })
    expect((await screen.findByText(/^Поля на картці канбану/)).textContent).toBe(
      'Поля на картці канбану: Рівень',
    )
    expect(controls(await section('Воронки'))).toEqual([])
  })

  it('права не пришли: данные есть, кнопок нет, сообщение объясняет почему', async () => {
    open('/settings/products', accessOf('admin'), ({ products }) => {
      products.access = async () => {
        throw new Error('нет ответа')
      }
    })
    const root = await section('Товари')
    expect(within(root).getByRole('alert').textContent).toMatch(/перевірити ваші права/)
    expect(root.textContent).toContain('Курс')
    expect(controls(root)).toEqual([])
  })

  it.each([
    ...SECTIONS.map(([path, title]) => [path, title]),
    ['/settings/roles', 'Ролі та права'],
    ['/settings/users', 'Користувачі'],
    ['/settings/teams', 'Команди'],
    ['/settings/api-keys', 'Ключі API'],
  ] as [string, string][])(
    'пока права грузятся, %s ещё загружается, а не показан без кнопок',
    async (path, title) => {
      let answer: (access: ProjectAccess) => void = () => {}
      const waiting = new Promise<ProjectAccess>((resolve) => (answer = resolve))
      open(path, accessOf('admin'), (all) => {
        for (const api of Object.values(all)) api.access = () => waiting
      })
      expect(await screen.findByText(/^Завантаження/)).toBeTruthy()
      // Данные раздела к этому времени уже пришли: ждём только права.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
      answer(accessOf('admin'))
      const root = await section(title)
      expect(within(root).getAllByRole('button').length).toBeGreaterThan(0)
    },
  )
})

describe('кнопки — по каждому действию отдельно', () => {
  it('воронки: только «змінювати»', async () => {
    open('/settings/pipelines', custom({ deals: ['view'], pipelines: ['view', 'edit'] }))
    const root = await section('Воронки')
    expect(within(root).getAllByRole('button', { name: 'Перейменувати' })).toHaveLength(3)
    expect(button(root, 'Нижче: Новий лід')).toBeTruthy()
    expect(button(root, 'Додати')).toBeNull()
    expect(button(root, 'Створити воронку')).toBeNull()
    expect(button(root, /^Видалити етап/)).toBeNull()
  })

  it('воронки: только «видаляти» — подтверждение на ширину таблицы', async () => {
    open('/settings/pipelines', custom({ deals: ['view'], pipelines: ['view', 'delete'] }))
    const root = await section('Воронки')
    expect(button(root, 'Перейменувати')).toBeNull()
    expect(within(root).getAllByRole('columnheader')).toHaveLength(4)
    fireEvent.click(button(root, 'Видалити етап «Новий лід»') as HTMLElement)
    const row = button(root, 'Так, видалити «Новий лід»')?.closest('tr') as HTMLTableRowElement
    expect([...row.cells].reduce((sum, cell) => sum + cell.colSpan, 0)).toBe(4)
  })

  it('товары: только «створювати»', async () => {
    open('/settings/products', custom({ products: ['view', 'create'] }))
    const root = await section('Товари')
    expect(button(root, 'Створити товар')).toBeTruthy()
    expect(button(root, 'Зберегти')).toBeNull()
    expect(button(root, 'В архів')).toBeNull()
  })

  it('роли: смотреть — матрица выключена, кнопок правки нет', async () => {
    open('/settings/roles', custom({ users_roles: ['view'] }))
    const root = await section('Ролі та права')
    fireEvent.click(within(root).getByRole('button', { name: /^Менеджер/ }))
    const boxes = within(root).getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes.every((box) => box.disabled)).toBe(true)
    expect(button(root, /^(Нова роль|Копіювати|Зберегти|Видалити)/)).toBeNull()
    // Пояснение об администраторе — только у его роли.
    expect(root.textContent).not.toContain('має всі права')
  })

  it('роли: создать можно, изменить чужую — нет', async () => {
    open('/settings/roles', custom({ users_roles: ['view', 'create'] }))
    const root = await section('Ролі та права')
    fireEvent.click(within(root).getByRole('button', { name: /^Менеджер/ }))
    expect(button(root, 'Зберегти')).toBeNull()
    fireEvent.click(button(root, 'Нова роль') as HTMLElement)
    expect(button(root, 'Зберегти')).toBeTruthy()
    expect((within(root).getAllByRole('checkbox')[0] as HTMLInputElement).disabled).toBe(false)
  })

  it('пользователи: смотреть — роль и команда текстом, кнопок нет', async () => {
    open('/settings/users', custom({ users_roles: ['view'] }))
    const root = await section('Користувачі')
    const row = within(root).getByRole('row', { name: /Олена/ })
    expect(row.textContent).toContain('Менеджер')
    expect(row.textContent).toContain('Без команди')
    expect(within(root).queryByRole('button')).toBeNull()
    expect(within(root).queryByRole('combobox')).toBeNull()
    expect(within(root).queryByRole('form')).toBeNull()
    for (const box of within(root).getAllByRole('checkbox') as HTMLInputElement[]) {
      expect(box.disabled).toBe(true)
    }
  })

  it('пользователи: ключи API отключённого — только с правом «інтеграції» (тикет crm-build/29)', async () => {
    const disableOlena = ({ members }: Apis) => {
      const olena = members.members[1]
      if (olena) olena.disabled = true
    }
    open('/settings/users', custom({ users_roles: ALL }), disableOlena)
    const root = await section('Користувачі')
    expect(button(root, 'Увімкнути Олена')).toBeTruthy()
    expect(button(root, 'Ключі API: Олена')).toBeNull()
    cleanup()

    // Смотреть можно, отозвать — нет.
    open('/settings/users', custom({ users_roles: ALL, integrations: ['view'] }), (all) => {
      disableOlena(all)
      for (const key of all.apiKeys.keys) key.createdBy = { id: 'user-2', name: 'Олена' }
    })
    const allowed = await section('Користувачі')
    expect(button(allowed, 'Ключі API: Власник')).toBeNull()
    fireEvent.click(button(allowed, 'Ключі API: Олена') as HTMLElement)
    const dialog = within(await screen.findByRole('dialog', { name: 'Ключі API: Олена' }))
    expect(await dialog.findByText('n8n')).toBeTruthy()
    expect(dialog.queryByRole('button', { name: /^Відкликати/ })).toBeNull()
  })

  it('пользователи: не администратор не меняет себя, администратора и команды', async () => {
    const access = { ...custom({ users_roles: ALL }), userId: 'user-3' }
    const { members } = open('/settings/users', access, ({ members }) => {
      const olena = members.members[1]
      if (olena) members.members.push({ ...olena, userId: 'user-3', name: 'Кадровик' })
    })
    const root = await section('Користувачі')
    expect(within(root).getByRole('combobox', { name: 'Роль: Олена' })).toBeTruthy()
    expect(within(root).queryByRole('combobox', { name: 'Роль: Власник' })).toBeNull()
    expect(within(root).queryByRole('combobox', { name: 'Роль: Кадровик' })).toBeNull()
    expect(button(root, 'Вимкнути Олена')).toBeTruthy()
    expect(button(root, 'Вимкнути Власник')).toBeNull()
    expect(within(root).queryByRole('combobox', { name: /^Команда/ })).toBeNull()

    // Без списка команд участник добавляется без команды, а не с командой «null».
    const form = within(root).getByRole('form')
    fireEvent.change(within(form).getByRole('textbox', { name: /mail/i }), {
      target: { value: 'nova@example.test' },
    })
    fireEvent.submit(form)
    await waitFor(() =>
      expect(members.calls).toContainEqual({
        method: 'addExisting',
        args: [{ email: 'nova@example.test', name: null, roleId: MANAGER_ROLE_ID, teamIds: [] }],
      }),
    )
  })

  const RECORDS = { deals: 2, tasks: 1, contacts: 1, organizations: 1 }

  it.each<[string, ProjectAccess, string[]]>([
    [
      'все права на записи',
      custom({ users_roles: ALL, deals: ALL, tasks: ALL, contacts: ALL, organizations: ALL }, [
        'transfer_deals',
      ]),
      ['Відкриті угоди', 'Інші відкриті задачі', 'Контакти', 'Організації'],
    ],
    [
      '«Угоди: змінювати» без transfer_deals',
      custom({ users_roles: ALL, deals: ALL, contacts: ALL }),
      ['Контакти'],
    ],
  ])('пользователи: передаются виды записей по правам — %s', async (_name, access, expected) => {
    open('/settings/users', { ...access, userId: 'user-3' }, ({ members }) => {
      members.records = { 'user-2': RECORDS }
    })
    const root = await section('Користувачі')
    fireEvent.click(button(root, 'Передати записи: Олена') as HTMLElement)
    const dialog = await screen.findByRole('dialog', { name: 'Передати записи: Олена' })
    const what = within(dialog).getByRole('group', { name: 'Що передати' })
    const kinds = within(what)
      .getAllByRole('checkbox')
      .map((box) => box.parentElement?.textContent ?? '')
    expect(kinds).toHaveLength(expected.length)
    for (const [index, text] of expected.entries()) expect(kinds[index]).toContain(text)
  })

  it.each([
    ['с правом «масові операції»', ['bulk_operations', 'transfer_deals'], true],
    ['без него', ['transfer_deals'], false],
  ] as const)('пользователи, после передачи: отмена %s', async (_name, standalone, undo) => {
    const access = custom({ users_roles: ALL, deals: ALL }, [...standalone])
    open('/settings/users', { ...access, userId: 'user-3' }, ({ members }) => {
      members.records = { 'user-2': RECORDS }
    })
    const root = await section('Користувачі')
    fireEvent.click(button(root, 'Передати записи: Олена') as HTMLElement)
    const dialog = await screen.findByRole('dialog', { name: 'Передати записи: Олена' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Власник' }))
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement)
    await within(dialog).findByText(/^Готово: передано/)
    expect(button(dialog, 'Скасувати') !== null).toBe(undo)
  })

  it.each([
    [
      '«Користувачі та ролі» — лише перегляд',
      custom({ users_roles: ['view'], deals: ALL, contacts: ALL }, ['transfer_deals']),
    ],
    ['права на записи нет', custom({ users_roles: ALL }, ['transfer_deals'])],
  ])('пользователи: %s — передачи нет', async (_name, access) => {
    open('/settings/users', access, ({ members }) => {
      members.records = { 'user-2': RECORDS }
    })
    expect(button(await section('Користувачі'), /^Передати записи/)).toBeNull()
  })

  it('команды меняет только администратор: остальным — состав без кнопок', async () => {
    const team = {
      id: '00000000-0000-4000-8000-000000000500',
      name: 'Північ',
      leadUserId: 'user-1',
      memberUserIds: ['user-1', 'user-2'],
    }
    open('/settings/teams', custom({ users_roles: ALL }), ({ members }) => {
      members.teams = [team]
    })
    const root = await section('Команди')
    const card = within(root).getByRole('article', { name: 'Північ' })
    expect(within(card).getByRole('heading', { name: 'Північ' })).toBeTruthy()
    expect(card.textContent).toContain('Олена')
    expect(card.textContent).toContain('тімлід')
    expect(controls(root)).toEqual([])
  })

  it.each([
    ['только смотреть', custom({ integrations: ['view'], users_roles: ALL }), []],
    ['без права выдавать роли', custom({ integrations: ALL, users_roles: ['view'] }), []],
    [
      'выпускать, но не отзывать',
      custom({ integrations: ['view', 'create', 'edit'], users_roles: ALL }),
      ['Створити ключ', 'Перевипустити'],
    ],
    [
      'всё, кроме администратора',
      custom({ integrations: ALL, users_roles: ALL }),
      ['Створити ключ', 'Перевипустити', 'Відкликати'],
    ],
  ])('ключи API: %s', async (_name, access, expected) => {
    open('/settings/api-keys', access)
    const root = await section('Ключі API')
    expect(within(root).getByRole('article', { name: 'n8n' })).toBeTruthy()
    expect(
      within(root)
        .queryAllByRole('button')
        .map((item) => item.textContent),
    ).toEqual(expected)
  })

  it('поля: доступ ролей к группе — только с правом менять роли', async () => {
    open('/settings/fields', custom({ deals: ['view'], fields: ALL, users_roles: ['view'] }))
    expect(await screen.findByRole('button', { name: /^Перейменувати/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Доступ/ })).toBeNull()
  })
})

describe('прямой переход в закрытый раздел', () => {
  it.each([
    ['/settings/roles', /Немає права «Користувачі та ролі»/],
    ['/settings/users', /Немає права «Користувачі та ролі»/],
    ['/settings/teams', /Немає права «Користувачі та ролі»/],
    ['/settings/api-keys', /Немає права «Інтеграції»/],
  ])('менеджер, %s — понятный отказ', async (path, text) => {
    open(path, accessOf('manager'))
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
  })

  it.each([
    ['/settings/pipelines', /Немає права «Угоди: бачити»/],
    ['/settings/lost-reasons', /Немає права «Угоди: бачити»/],
    ['/settings/task-types', /Немає права «Задачі: бачити»/],
    ['/settings/products', /Немає права «Товари: бачити»/],
  ])('роль без права чтения, %s — понятный отказ', async (path, text) => {
    open(path, custom({}))
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
  })

  it('причини програшу: право «налаштування проєкту» без «Угоди: бачити» — переключатель есть, справочник закрыт', async () => {
    open('/settings/lost-reasons', custom({}, ['project_settings']))
    const toggle = await screen.findByRole('switch', { name: 'Вимагати причину програшу' })
    expect(screen.getByRole('alert').textContent).toMatch(/Немає права «Угоди: бачити»/)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    expect((await screen.findByRole('status')).textContent).toBe('Збережено.')
    expect(
      screen
        .getByRole('switch', { name: 'Вимагати причину програшу' })
        .getAttribute('aria-checked'),
    ).toBe('true')
  })

  it('мітки: право менять воронки без «Угоди: бачити» — нет доступа', async () => {
    open('/settings/labels', custom({ pipelines: ALL }))
    expect(await screen.findByRole('heading', { name: 'Немає доступу' })).toBeTruthy()
  })
})
