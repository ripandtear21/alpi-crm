import { type Action, fullPermissions, type Resource, type RolePermissions } from '@alpi/shared'
import { QueryClient } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { fakeContactsApi } from '../components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from '../components/custom-fields/custom-fields-api.tsx'
import { fakeCustomFieldsApi } from '../components/custom-fields/fake-custom-fields-api.ts'
import { axeViolations } from '../components/filter-menu/axe.ts'
import { ContactsApiProvider } from '../components/organization-form/contacts-api-context.tsx'
import { projectQueryKey } from '../components/project-switcher/current-project.tsx'
import { fakeProjectsApi, PROJECT_ALPI } from '../components/project-switcher/fake-projects-api.ts'
import { fakeSearchApi } from '../components/search-bar/fake-search-api.ts'
import { fakeTasksApi } from '../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from '../components/timeline/fake-timeline-api.ts'
import { createI18n } from '../i18n/index.ts'
import { createAppRouter } from '../router.tsx'
import { fakeAuthApi } from '../routes/auth/fake-auth-api.ts'
import { type FakeDealsApi, fakeDealsApi } from '../routes/deals/fake-deals-api.ts'
import {
  noteEntities,
  QUICK_ADD_KEYS,
  type QuickAddKeyEvent,
  quickAddRights,
  quickAddShortcut,
} from './quick-add.tsx'

// Быстрое добавление «+» в шапке (тикет crm-pipedrive-look/21; Pipedrive — меню «+»,
// docs/research/pipedrive-screens.md §1.3): пункты с клавишами, окно каждого пункта, пункт без
// права скрыт; клавиши D, A, P, O, N и «+» на экране проекта — не в поле ввода, не с Ctrl, ⌘ и
// Alt, не при открытом диалоге. Настоящее дерево маршрутов на экране «Звіти» (заглушка раздела:
// экран не шлёт своих запросов), подставные клиенты. Имена вымышленные.

/** Права «Власника» без одного действия. */
function without(resource: Resource, action: Action): RolePermissions {
  const permissions = fullPermissions()
  return {
    ...permissions,
    actions: {
      ...permissions.actions,
      [resource]: permissions.actions[resource].filter((a) => a !== action),
    },
  }
}

/** Права без «изменять» сделки, контакты и организации: заметку добавить некуда. */
function withoutNotes(): RolePermissions {
  const permissions = fullPermissions()
  const noEdit = (resource: Resource) =>
    permissions.actions[resource].filter((action) => action !== 'edit')
  return {
    ...permissions,
    actions: {
      ...permissions.actions,
      deals: noEdit('deals'),
      contacts: noEdit('contacts'),
      organizations: noEdit('organizations'),
    },
  }
}

/** Каркас на экране «Звіти» с подставными клиентами; `deals` отдаёт права шапке. */
async function mountApp(deals: FakeDealsApi, queryClient = new QueryClient()) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/reports'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals,
    timeline: fakeTimelineApi(),
    search: fakeSearchApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <CustomFieldsApiProvider api={fakeCustomFieldsApi()}>
        <ContactsApiProvider api={fakeContactsApi()}>
          <TasksApiProvider api={fakeTasksApi()}>
            <RouterProvider router={router} />
          </TasksApiProvider>
        </ContactsApiProvider>
      </CustomFieldsApiProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1, name: 'Звіти' })
}

async function renderApp(permissions: RolePermissions = fullPermissions()) {
  const deals = fakeDealsApi()
  deals.me = { ...deals.me, permissions }
  await mountApp(deals)
  // Кнопка появляется с правами проекта: до них клавиши ничего не делают.
  const plus = await within(screen.getByRole('banner')).findByRole('button', {
    name: 'Швидке додавання',
  })
  return { plus, deals }
}

const ITEMS = ['Угода', 'Задача', 'Контакт', 'Організація', 'Нотатка']

/** Окно каждого пункта — по его заголовку. */
const DIALOGS: [item: string, key: string, dialog: string][] = [
  ['Угода', 'd', 'Нова угода'],
  ['Задача', 'a', 'Нова задача'],
  ['Контакт', 'p', 'Новий контакт'],
  ['Організація', 'o', 'Нова організація'],
  ['Нотатка', 'n', 'Нова нотатка'],
]

describe('меню «+» в шапке', () => {
  it('кнопка с подсказкой и клавишей «+»; пункты в порядке Pipedrive, у каждого клавиша справа', async () => {
    const user = userEvent.setup()
    const { plus } = await renderApp()
    expect(plus.getAttribute('title')).toBe('Швидке додавання (клавіша +)')
    expect(plus.getAttribute('aria-keyshortcuts')).toBe('+')
    expect(plus.getAttribute('aria-haspopup')).toBe('menu')
    // Зелёная кнопка создания тикета 50 (createButtonClass), а не главная лавандовая.
    expect(plus.classList.contains('page-toolbar__create')).toBe(true)
    expect(plus.classList.contains('ui-button--primary')).toBe(false)

    await user.click(plus)
    const menu = screen.getByRole('menu', { name: 'Швидке додавання' })
    const items = within(menu).getAllByRole('menuitem')
    // Подпись клавиши — для глаз; читалке клавишу называет aria-keyshortcuts, доступное имя
    // пункта — его название.
    expect(items.map((item) => item.getAttribute('aria-keyshortcuts'))).toEqual([
      'D',
      'A',
      'P',
      'O',
      'N',
    ])
    expect(items.map((item) => within(item).getByText(/^[DAPON]$/).textContent)).toEqual([
      'D',
      'A',
      'P',
      'O',
      'N',
    ])
    for (const [index, name] of ITEMS.entries()) {
      expect(within(menu).getByRole('menuitem', { name })).toBe(items[index])
      // Иконка у каждого пункта.
      expect(items[index]?.querySelector('svg')).not.toBeNull()
    }
    expect(await axeViolations(screen.getByRole('banner'))).toEqual([])
  })

  it.each(DIALOGS)('пункт «%s» открывает своё окно', async (item, _key, dialog) => {
    const user = userEvent.setup()
    const { plus } = await renderApp()
    await user.click(plus)
    await user.click(screen.getByRole('menuitem', { name: item }))
    expect(await screen.findByRole('dialog', { name: dialog })).toBeTruthy()
  })

  it.each([
    ['Угода', 'd', 'Нова угода', without('deals', 'create')],
    ['Задача', 'a', 'Нова задача', without('tasks', 'create')],
    ['Контакт', 'p', 'Новий контакт', without('contacts', 'create')],
    ['Організація', 'o', 'Нова організація', without('organizations', 'create')],
    ['Нотатка', 'n', 'Нова нотатка', withoutNotes()],
  ] as const)(
    'без права пункт «%s» скрыт, клавиша ничего не делает',
    async (item, key, dialog, permissions) => {
      const user = userEvent.setup()
      const { plus } = await renderApp(permissions)
      await user.click(plus)
      const menu = screen.getByRole('menu', { name: 'Швидке додавання' })
      expect(within(menu).queryByRole('menuitem', { name: item })).toBeNull()
      expect(within(menu).getAllByRole('menuitem')).toHaveLength(ITEMS.length - 1)
      await user.keyboard('{Escape}')
      ;(document.activeElement as HTMLElement | null)?.blur()
      await user.keyboard(key)
      expect(screen.queryByRole('dialog', { name: dialog })).toBeNull()
    },
  )
})

// Тикет crm-pipedrive-look/79: подсказка названия «Ім'я Прізвище — » не дописана.
describe('сделка из «+»: название без тире в конце', () => {
  it('сохраняется имя контакта, сообщение показывает то же название', async () => {
    const user = userEvent.setup()
    const { deals } = await renderApp()
    await user.keyboard('d')
    const form = await screen.findByRole('form', { name: 'Нова угода' })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Контакт' }), {
      target: { value: 'Мар' },
    })
    fireEvent.mouseDown(await within(form).findByRole('option', { name: /Марко Вигаданий/ }))
    expect((within(form).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement).value).toBe(
      'Марко Вигаданий — ',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    expect(await screen.findByText('Угоду «Марко Вигаданий» створено.')).toBeTruthy()
    expect(deals.calls.find((call) => call.action === 'create')?.value).toMatchObject({
      title: 'Марко Вигаданий',
    })
  })
})

describe('клавиши быстрого добавления', () => {
  it.each(DIALOGS)(
    'пункт «%s»: клавиша %s открывает окно «%s» сразу',
    async (_item, key, dialog) => {
      const user = userEvent.setup()
      await renderApp()
      await user.keyboard(key)
      expect(await screen.findByRole('dialog', { name: dialog })).toBeTruthy()
    },
  )

  it('«+» открывает меню, фокус — на первом пункте', async () => {
    const user = userEvent.setup()
    await renderApp()
    fireEvent.keyDown(document.body, { key: '+', code: 'Equal', shiftKey: true })
    const menu = await screen.findByRole('menu', { name: 'Швидке додавання' })
    await waitFor(() =>
      expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Угода' })),
    )
    // Из меню клавиша пункта тоже работает, как в Pipedrive.
    await user.keyboard('o')
    expect(await screen.findByRole('dialog', { name: 'Нова організація' })).toBeTruthy()
  })

  it('кириллическая раскладка: клавиша D («в») открывает окно сделки', async () => {
    await renderApp()
    fireEvent.keyDown(document.body, { key: 'в', code: 'KeyD' })
    expect(await screen.findByRole('dialog', { name: 'Нова угода' })).toBeTruthy()
  })

  it('в поле ввода «d» печатается, окна нет', async () => {
    const user = userEvent.setup()
    await renderApp()
    const search = screen.getByRole('combobox', { name: 'Швидкий пошук' })
    await user.click(search)
    await user.keyboard('d')
    expect((search as HTMLInputElement).value).toBe('d')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([
    ['Ctrl', '{Control>}d{/Control}'],
    ['⌘', '{Meta>}d{/Meta}'],
    ['Alt', '{Alt>}d{/Alt}'],
  ])('с %s — ничего', async (_name, keys) => {
    const user = userEvent.setup()
    await renderApp()
    await user.keyboard(keys)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('при открытом диалоге клавиши не срабатывают', async () => {
    const user = userEvent.setup()
    await renderApp()
    await user.keyboard('o')
    const dialog = await screen.findByRole('dialog', { name: 'Нова організація' })
    // Фокус — не в поле: на кнопке окна.
    within(dialog).getByRole('button', { name: 'Скасувати' }).focus()
    await user.keyboard('a')
    expect(screen.queryByRole('dialog', { name: 'Нова задача' })).toBeNull()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })
})

describe('quickAddShortcut', () => {
  const body = () => document.body
  const press = (fields: Partial<QuickAddKeyEvent>): QuickAddKeyEvent => ({
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target: body(),
    ...fields,
  })

  it('буквы — по физической клавише; «+» — меню; остальное — ничего', () => {
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD' }), document)).toBe('deal')
    expect(quickAddShortcut(press({ key: 'ф', code: 'KeyA' }), document)).toBe('task')
    expect(quickAddShortcut(press({ key: 'p', code: 'KeyP' }), document)).toBe('contact')
    expect(quickAddShortcut(press({ key: 'o', code: 'KeyO' }), document)).toBe('organization')
    expect(quickAddShortcut(press({ key: 'n', code: 'KeyN' }), document)).toBe('note')
    expect(quickAddShortcut(press({ key: '+', code: 'Equal', shiftKey: true }), document)).toBe(
      'menu',
    )
    expect(quickAddShortcut(press({ key: '+', code: 'NumpadAdd' }), document)).toBe('menu')
    expect(quickAddShortcut(press({ key: 'l', code: 'KeyL' }), document)).toBeNull()
    expect(quickAddShortcut(press({ key: 'r', code: 'KeyR' }), document)).toBeNull()
  })

  it('с Ctrl, ⌘, Alt — ничего; в поле, списке выбора и редакторе — ничего', () => {
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD', ctrlKey: true }), document)).toBeNull()
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD', metaKey: true }), document)).toBeNull()
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD', altKey: true }), document)).toBeNull()
    for (const html of ['<input>', '<textarea></textarea>', '<select></select>']) {
      const holder = document.createElement('div')
      holder.innerHTML = html
      document.body.append(holder)
      const target = holder.firstElementChild
      expect(quickAddShortcut(press({ key: 'd', code: 'KeyD', target }), document)).toBeNull()
      holder.remove()
    }
    const editor = document.createElement('div')
    editor.contentEditable = 'true'
    document.body.append(editor)
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD', target: editor }), document)).toBeNull()
    editor.remove()
  })

  it('открыт диалог — ничего', () => {
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.append(dialog)
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD' }), document)).toBeNull()
    dialog.remove()
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD' }), document)).toBe('deal')
  })

  it('открыт немодальный слой role="dialog" (боковая панель сделки, колокольчик) — ничего', () => {
    // Как routes/deals/deal-panel.tsx: <section role="dialog" aria-modal="false">.
    const panel = document.createElement('section')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-modal', 'false')
    document.body.append(panel)
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD' }), document)).toBeNull()
    expect(quickAddShortcut(press({ key: '+', code: 'NumpadAdd' }), document)).toBeNull()
    // Скрытый слой и закрытый <dialog> в разметке клавиши не глушат.
    panel.hidden = true
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD' }), document)).toBe('deal')
    panel.remove()
    const closed = document.createElement('dialog')
    document.body.append(closed)
    expect(quickAddShortcut(press({ key: 'd', code: 'KeyD' }), document)).toBe('deal')
    closed.remove()
  })
})

describe('права пунктов', () => {
  it('пункт — по праву «создавать»; заметка — по праву «изменять» хоть одного вида записи', () => {
    expect(quickAddRights(fullPermissions())).toEqual({
      deal: true,
      task: true,
      contact: true,
      organization: true,
      note: true,
    })
    expect(quickAddRights(without('tasks', 'create')).task).toBe(false)
    expect(noteEntities(fullPermissions())).toEqual(['deals', 'contacts', 'organizations'])
    expect(noteEntities(without('contacts', 'edit'))).toEqual(['deals', 'organizations'])
    expect(Object.keys(QUICK_ADD_KEYS)).toEqual(['deal', 'task', 'contact', 'organization', 'note'])
  })
})

describe('права «+» и права экрана', () => {
  // Регрессия (CI PR #271): шапка спрашивала права под ключом кэша экранов
  // `projectQueryKey(id, 'access')`, но своим клиентом сделок. В тестах экранов клиент сделок —
  // настоящий, и его запрос не получает ответа (test/setup.ts): экран, читавший права под тем же
  // ключом, ждал этот зависший запрос и не показывался; где клиент сделок подставной — экран
  // видел права шапки вместо своих.
  it('зависший запрос прав шапки не держит запрос прав экрана, и права экрана — его собственные', async () => {
    const deals = fakeDealsApi()
    let asked = 0
    deals.access = () => {
      asked += 1
      return new Promise(() => {})
    }
    const queryClient = new QueryClient()
    await mountApp(deals, queryClient)
    await waitFor(() => expect(asked).toBe(1))
    // Шапка ждёт права — кнопки нет.
    expect(
      within(screen.getByRole('banner')).queryByRole('button', { name: 'Швидке додавання' }),
    ).toBeNull()

    const own = { ...deals.me, permissions: withoutNotes() }
    const answer = await Promise.race([
      queryClient.fetchQuery({
        queryKey: projectQueryKey(PROJECT_ALPI.id, 'access'),
        queryFn: async () => own,
      }),
      new Promise((resolve) => setTimeout(() => resolve('завис'), 1000)),
    ])
    expect(answer).toEqual(own)
  })

  it('зависшие запросы воронок и ответственных окна «Нова угода» не держат запросы экрана', async () => {
    const deals = fakeDealsApi()
    let asked = 0
    const hang = () => {
      asked += 1
      return new Promise<never>(() => {})
    }
    deals.pipelines = hang
    deals.owners = hang
    const queryClient = new QueryClient()
    await mountApp(deals, queryClient)
    await within(screen.getByRole('banner')).findByRole('button', { name: 'Швидке додавання' })
    // D — окно сделки просит воронки и ответственных; ответа нет, окна ещё нет.
    fireEvent.keyDown(document.body, { key: 'd', code: 'KeyD' })
    await waitFor(() => expect(asked).toBe(2))

    const settle = (queryKey: readonly unknown[]) =>
      Promise.race([
        queryClient.fetchQuery({ queryKey, queryFn: async () => 'своє' }),
        new Promise((resolve) => setTimeout(() => resolve('завис'), 1000)),
      ])
    expect(await settle(projectQueryKey(PROJECT_ALPI.id, 'pipelines'))).toBe('своє')
    expect(await settle(projectQueryKey(PROJECT_ALPI.id, 'deals', 'owners'))).toBe('своє')
  })
})
