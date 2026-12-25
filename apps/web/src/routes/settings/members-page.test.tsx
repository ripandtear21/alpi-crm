import { type MemberListEntry, PROJECT_HEADER } from '@alpi/shared'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
} from '../../components/project-switcher/fake-projects-api.ts'
import { tasksQueryKey } from '../../components/task-form/tasks-api-context.tsx'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { createApiKeysApi } from './api-keys-api.ts'
import { accessOf } from './fake-access.ts'
import { type FakeApiKeysApi, fakeApiKeysApi } from './fake-api-keys-api.ts'
import {
  type FakeMembersApi,
  fakeMembersApi,
  MANAGER_ROLE_ID,
  TEAMLEAD_ROLE_ID,
} from './fake-members-api.ts'
import { fakeRolesApi } from './fake-roles-api.ts'
import { type FakeHistoryApi, fakeHistoryApi } from './history/fake-history-api.ts'
import { HistoryApiProvider } from './history/history-api.tsx'
import { createMembersApi } from './members-api.ts'
import { RolesApiError } from './roles-api.ts'

// Экраны «Настройки → пользователи» и «Настройки → команды» в настоящем дереве маршрутов
// (вошедший пользователь, подставные API).

async function renderAt(
  path: '/settings/users' | '/settings/teams',
  language: Language = 'uk',
  members: FakeMembersApi = fakeMembersApi(),
  history: FakeHistoryApi = fakeHistoryApi(),
  queryClient = new QueryClient(),
  apiKeys: FakeApiKeysApi = fakeApiKeysApi(),
) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    roles: fakeRolesApi(),
    members,
    apiKeys,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={history}>
          <RouterProvider router={router} />
        </HistoryApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return members
}

function select(name: string): HTMLSelectElement {
  return screen.getByRole('combobox', { name }) as HTMLSelectElement
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('экран пользователей', () => {
  it('участники с ролью и командой; смена роли уходит в API', async () => {
    const api = await renderAt('/settings/users')
    const table = await screen.findByRole('table', { name: 'Учасники проєкту' })
    expect(within(table).getByText('Олена')).toBeTruthy()
    expect(select('Роль: Олена').value).toBe(MANAGER_ROLE_ID)
    // Шаблоны ролей — переведённые названия.
    expect(within(select('Роль: Олена')).getByRole('option', { name: 'Тімлід' })).toBeTruthy()
    fireEvent.change(select('Роль: Олена'), { target: { value: TEAMLEAD_ROLE_ID } })
    await waitFor(() =>
      expect(api.calls).toContainEqual({
        method: 'setRole',
        args: ['user-2', { roleId: TEAMLEAD_ROLE_ID }],
      }),
    )
  })

  it.each([
    [
      'uk',
      'Приймає нові угоди: Олена',
      /Позначку читають зовнішні сервіси.*Сама CRM за нею нічого/,
    ],
    [
      'ru',
      'Принимает новые сделки: Олена',
      /Отметку читают внешние сервисы.*Сама CRM по ней ничего/,
    ],
  ] as const)(
    '%s: у галочки «Приймає нові угоди» — пояснение, что её читают внешние сервисы (тикет crm-integrations-api/31)',
    async (language, name, text) => {
      await renderAt('/settings/users', language)
      const checkbox = await screen.findByRole('checkbox', { name })
      const hint = document.getElementById(checkbox.getAttribute('aria-describedby') ?? '')
      expect(hint?.textContent).toMatch(text)
    },
  )

  it('новый пользователь: временный пароль показан один раз, копируется', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    const api = await renderAt('/settings/users')
    const form = await screen.findByRole('form', { name: 'Додати користувача' })
    fireEvent.click(within(form).getByRole('checkbox'))
    fireEvent.change(within(form).getByLabelText('Email'), {
      target: { value: 'new@example.test' },
    })
    fireEvent.change(within(form).getByLabelText('Ім’я'), { target: { value: 'Новенький' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Створити' }))

    const shown = await screen.findByRole('region', { name: 'Тимчасовий пароль' })
    expect(shown.textContent).toContain('Tmp-Pass-1234567')
    expect(api.calls[0]).toEqual({
      method: 'create',
      args: [
        { email: 'new@example.test', name: 'Новенький', roleId: MANAGER_ROLE_ID, teamIds: [] },
      ],
    })
    fireEvent.click(within(shown).getByRole('button', { name: 'Копіювати пароль' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Tmp-Pass-1234567'))
    fireEvent.click(within(shown).getByRole('button', { name: 'Готово, пароль передано' }))
    expect(screen.queryByText('Tmp-Pass-1234567')).toBeNull()
  })

  /** Подставной API с перенесёнными из Pipedrive участниками без пароля: включённым и отключённым. */
  function withTransferred(): FakeMembersApi {
    const api = fakeMembersApi()
    const transferred = {
      roleId: MANAGER_ROLE_ID,
      teamId: null,
      teamIds: [],
      acceptsNewDeals: true,
      hasPassword: false,
      systemOwner: false,
    }
    api.members.push(
      {
        ...transferred,
        userId: 'user-pd',
        email: 'pd@example.test',
        name: 'Перенесений',
        disabled: false,
      },
      {
        ...transferred,
        userId: 'user-pd-off',
        email: 'pd-off@example.test',
        name: 'Вимкнений',
        disabled: true,
      },
    )
    return api
  }

  it('перенесённый участник без пароля: «Видати тимчасовий пароль», пароль показан один раз (тикет crm-pipedrive-sync/06)', async () => {
    const api = await renderAt('/settings/users', 'uk', withTransferred())
    const issue = await screen.findByRole('button', {
      name: 'Видати тимчасовий пароль: Перенесений',
    })
    expect(issue.textContent).toBe('Видати тимчасовий пароль')
    // У участника с паролем и у отключённого кнопки нет.
    for (const name of ['Олена', 'Власник', 'Вимкнений']) {
      expect(screen.queryByRole('button', { name: `Видати тимчасовий пароль: ${name}` })).toBeNull()
    }

    fireEvent.click(issue)
    const shown = await screen.findByRole('region', { name: 'Тимчасовий пароль' })
    expect(shown.textContent).toContain('Tmp-Pass-7654321')
    expect(shown.textContent).toContain('pd@example.test')
    expect(api.calls).toContainEqual({ method: 'issueTemporaryPassword', args: ['user-pd'] })
    // Пароль выдан — кнопки больше нет.
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Видати тимчасовий пароль: Перенесений' }),
      ).toBeNull(),
    )
    fireEvent.click(within(shown).getByRole('button', { name: 'Готово, пароль передано' }))
    expect(screen.queryByText('Tmp-Pass-7654321')).toBeNull()
  })

  it('отказ выдачи временного пароля — текст отказа API, пароля нет (ru)', async () => {
    const api = withTransferred()
    api.failNextWith = 'MEMBER_IN_OTHER_PROJECTS'
    await renderAt('/settings/users', 'ru', api)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Выдать временный пароль: Перенесений' }),
    )
    expect((await screen.findByRole('status')).textContent).toBe(
      'Пользователь есть и в других проектах, где у вас нет права менять его. Учётная запись общая для всех проектов — изменить её может администратор всех этих проектов.',
    )
    expect(screen.queryByRole('region', { name: 'Временный пароль' })).toBeNull()
  })

  it('учётная запись заблокирована (отключена в Pipedrive) — текст отказа API, пароля нет (uk)', async () => {
    const api = withTransferred()
    api.failNextWith = 'MEMBER_BANNED'
    await renderAt('/settings/users', 'uk', api)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Видати тимчасовий пароль: Перенесений' }),
    )
    expect((await screen.findByRole('status')).textContent).toBe(
      'Користувача заблоковано — наприклад, вимкнено в Pipedrive, — і він не зможе увійти. Увімкніть його в Pipedrive і дочекайтеся синхронізації, потім видайте пароль.',
    )
    expect(screen.queryByRole('region', { name: 'Тимчасовий пароль' })).toBeNull()
  })

  /** Подставной API, где за «Олена» числятся записи. */
  function withRecords(records: FakeMembersApi['records'][string] = { deals: 3, contacts: 4 }) {
    const api = fakeMembersApi()
    api.records['user-2'] = records
    return api
  }

  /** Открыть окно передачи записей «Олена» (uk). */
  async function openTransfer() {
    fireEvent.click(await screen.findByRole('button', { name: 'Передати записи: Олена' }))
    return within(await screen.findByRole('dialog', { name: 'Передати записи: Олена' }))
  }

  it('отключение — сразу, и с открытыми записями: окно передачи открывается само, счётчик остаётся (ru, тикет crm-build/28)', async () => {
    const api = withRecords()
    await renderAt('/settings/users', 'ru', api)
    fireEvent.click(await screen.findByRole('button', { name: 'Отключить Олена' }))
    const dialog = await screen.findByRole('dialog', { name: 'Передать записи: Олена' })
    expect(api.members.find((m) => m.userId === 'user-2')?.disabled).toBe(true)
    // Окно можно закрыть и вернуться: записи видны в строке, «Передать» остаётся.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const row = await screen.findByRole('row', { name: /Олена/ })
    expect(row.textContent).toContain('Ещё за пользователем: сделки — 3, контакты — 4')
    expect(within(row).getByRole('button', { name: 'Включить Олена' })).toBeTruthy()
    expect(within(row).getByRole('button', { name: 'Передать записи: Олена' })).toBeTruthy()
  })

  it('отключён без записей: окна передачи и кнопки «Передати» нет', async () => {
    const api = await renderAt('/settings/users')
    fireEvent.click(await screen.findByRole('button', { name: 'Вимкнути Олена' }))
    expect(await screen.findByRole('button', { name: 'Увімкнути Олена' })).toBeTruthy()
    expect(api.members.find((m) => m.userId === 'user-2')?.disabled).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Передати записи/ })).toBeNull()
  })

  it('отключённый тимлид: команда без тимлида, окно предлагает назначить другого', async () => {
    const api = fakeMembersApi()
    api.teams = [
      { id: 'team-9', name: 'Бета', leadUserId: 'user-2', memberUserIds: ['user-1', 'user-2'] },
    ]
    await renderAt('/settings/users', 'uk', api)
    fireEvent.click(await screen.findByRole('button', { name: 'Вимкнути Олена' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Передати записи: Олена' }))
    expect(await dialog.findByText('Команда «Бета» залишилася без тімліда.')).toBeTruthy()
    const lead = dialog.getByRole('combobox', { name: 'Новий тімлід' }) as HTMLSelectElement
    expect([...lead.options].map((option) => option.text)).toEqual(['—', 'Власник'])
    fireEvent.change(lead, { target: { value: 'user-1' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Призначити тімліда' }))
    expect(await dialog.findByText('Команді «Бета» призначено нового тімліда.')).toBeTruthy()
    expect(api.teams[0]?.leadUserId).toBe('user-1')
  })

  it('передача нескольким поровну: виды выбираются отдельно, ход, оставшееся можно передать следом', async () => {
    const api = withRecords()
    const [, olena] = api.members
    if (olena) api.members.push({ ...olena, userId: 'user-3', name: 'Остап' })
    if (olena) api.members.push({ ...olena, userId: 'user-4', name: 'Колишній', disabled: true })
    await renderAt('/settings/users', 'uk', api)
    const dialog = await openTransfer()
    // Получатели — действующие участники, кроме самого пользователя; никто не выбран заранее.
    expect(dialog.getAllByRole('checkbox').map((box) => box.parentElement?.textContent)).toEqual([
      'Відкриті угоди разом із їхніми задачами: 3',
      'Контакти: 4',
      'Власник',
      'Остап',
    ])
    const submit = dialog.getByRole('button', { name: 'Передати' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Контакти: 4' }))
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Власник' }))
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Остап' }))
    fireEvent.click(submit)
    expect(await dialog.findByText('Готово: передано 3 з 3.')).toBeTruthy()
    expect(api.calls.find((c) => c.method === 'transfer')?.args).toEqual([
      'user-2',
      { kinds: ['deals'], toUserIds: ['user-1', 'user-3'] },
    ])

    fireEvent.click(await dialog.findByRole('button', { name: 'Передати інші записи' }))
    expect(dialog.queryByRole('checkbox', { name: /^Відкриті угоди/ })).toBeNull()
    expect(dialog.getByRole('checkbox', { name: 'Контакти: 4' })).toBeTruthy()
  })

  it('без ответственного: задачи в очередь не уходят', async () => {
    const api = withRecords({ deals: 1, tasks: 2, organizations: 1 })
    await renderAt('/settings/users', 'uk', api)
    const dialog = await openTransfer()
    fireEvent.click(dialog.getByRole('radio', { name: 'У загальну чергу (без відповідального)' }))
    const tasks = dialog.getByRole('checkbox', {
      name: 'Інші відкриті задачі: 2',
    }) as HTMLInputElement
    expect(tasks.checked).toBe(false)
    expect(tasks.disabled).toBe(true)
    expect(dialog.getByText(/^Задача завжди має відповідального/)).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: 'Передати' }))
    expect(await dialog.findByText('Готово: передано 2 з 2.')).toBeTruthy()
    expect(api.calls.find((c) => c.method === 'transfer')?.args).toEqual([
      'user-2',
      { kinds: ['deals', 'organizations'], toUserIds: [] },
    ])
  })

  describe('закрытые сделки и выполненные задачи (тикет crm-build/36)', () => {
    const LABEL = {
      uk: 'Також закриті угоди: 5, виконані задачі: 8',
      ru: 'Также закрытые сделки: 5, выполненные задачи: 8',
    }
    function withClosed(closed: FakeMembersApi['closedRecords'][string] = { deals: 5, tasks: 8 }) {
      const api = withRecords()
      api.closedRecords['user-2'] = closed
      return api
    }
    const box = (dialog: ReturnType<typeof within>, name: string) =>
      dialog.getByRole('checkbox', { name }) as HTMLInputElement
    const sent = (api: FakeMembersApi) => api.calls.find((c) => c.method === 'transfer')?.args[1]

    it('галочка снята: запрос прежний', async () => {
      const api = withClosed()
      await renderAt('/settings/users', 'uk', api)
      const dialog = await openTransfer()
      expect(box(dialog, LABEL.uk).checked).toBe(false)
      fireEvent.click(box(dialog, 'Власник'))
      fireEvent.click(dialog.getByRole('button', { name: 'Передати' }))
      expect(await dialog.findByText('Готово: передано 7 з 7.')).toBeTruthy()
      expect(sent(api)).toEqual({ kinds: ['deals', 'contacts'], toUserIds: ['user-1'] })
      // Закрытое осталось: его можно передать следом.
      fireEvent.click(await dialog.findByRole('button', { name: 'Передати інші записи' }))
      expect(box(dialog, LABEL.uk).checked).toBe(false)
    })

    it.each([
      [
        'uk',
        'Передати записи: Олена',
        'Передати',
        'Без позначки вони залишаться за користувачем. З нею зміниться лише відповідальний: статус, дати й суми ті самі. Відкриті задачі закритої угоди підуть разом із нею.',
      ],
      [
        'ru',
        'Передать записи: Олена',
        'Передать',
        'Без отметки они останутся за пользователем. С ней сменится только ответственный: статус, даты и суммы те же. Открытые задачи закрытой сделки уйдут вместе с ней.',
      ],
    ] as const)(
      '%s: с галочкой уходит и закрытое; у неё — число и пояснение',
      async (language, title, send, hint) => {
        const api = withClosed()
        await renderAt('/settings/users', language, api)
        fireEvent.click(await screen.findByRole('button', { name: title }))
        const dialog = within(await screen.findByRole('dialog', { name: title }))
        const closed = box(dialog, LABEL[language])
        const note = document.getElementById(closed.getAttribute('aria-describedby') ?? '')
        expect(note?.textContent).toBe(hint)
        fireEvent.click(closed)
        fireEvent.click(box(dialog, 'Власник'))
        fireEvent.click(dialog.getByRole('button', { name: send }))
        await waitFor(() =>
          expect(sent(api)).toEqual({
            kinds: ['deals', 'contacts'],
            closedKinds: ['deals', 'tasks'],
            toUserIds: ['user-1'],
          }),
        )
        expect(await dialog.findByText(/20/)).toBeTruthy()
      },
    )

    it('в общую очередь — только закрытые сделки, без задач', async () => {
      const api = withClosed()
      await renderAt('/settings/users', 'uk', api)
      const dialog = await openTransfer()
      fireEvent.click(box(dialog, LABEL.uk))
      fireEvent.click(dialog.getByRole('radio', { name: /^У загальну чергу/ }))
      expect(box(dialog, 'Також закриті угоди: 5').checked).toBe(true)
      expect(dialog.getByText(/^Задача завжди має відповідального/)).toBeTruthy()
      expect(dialog.queryByText(/Відкриті задачі закритої угоди/)).toBeNull()
      fireEvent.click(dialog.getByRole('button', { name: 'Передати' }))
      await waitFor(() =>
        expect(sent(api)).toEqual({
          kinds: ['deals', 'contacts'],
          closedKinds: ['deals'],
          toUserIds: [],
        }),
      )
    })

    it('одни выполненные задачи: в очередь нельзя, людям можно', async () => {
      const api = withClosed({ tasks: 8 })
      api.records['user-2'] = {}
      await renderAt('/settings/users', 'uk', api)
      const dialog = await openTransfer()
      const label = 'Також виконані задачі: 8'
      fireEvent.click(box(dialog, label))
      fireEvent.click(dialog.getByRole('radio', { name: /^У загальну чергу/ }))
      expect([box(dialog, label).checked, box(dialog, label).disabled]).toEqual([false, true])
      const submit = dialog.getByRole('button', { name: 'Передати' }) as HTMLButtonElement
      expect(submit.disabled).toBe(true)
      fireEvent.click(dialog.getByRole('radio', { name: /^Учасникам/ }))
      fireEvent.click(box(dialog, 'Власник'))
      fireEvent.click(submit)
      expect(await dialog.findByText('Готово: передано 8 з 8.')).toBeTruthy()
      expect(sent(api)).toEqual({ kinds: [], closedKinds: ['tasks'], toUserIds: ['user-1'] })
    })

    it('осталось только закрытое: после отключения окно само не открывается, кнопка есть', async () => {
      const api = withClosed()
      api.records['user-2'] = {}
      await renderAt('/settings/users', 'uk', api)
      fireEvent.click(await screen.findByRole('button', { name: 'Вимкнути Олена' }))
      expect(await screen.findByRole('button', { name: 'Увімкнути Олена' })).toBeTruthy()
      expect(screen.queryByRole('dialog')).toBeNull()
      const dialog = await openTransfer()
      expect(box(dialog, LABEL.uk).checked).toBe(false)
    })

    it('вида, который роль не передаёт, в галочке нет; закрытого нет — нет и галочки', async () => {
      const access = accessOf('admin')
      access.permissions.actions.tasks = ['view']
      const api = fakeMembersApi({ access })
      api.records['user-2'] = { deals: 3 }
      api.closedRecords['user-2'] = { deals: 5, tasks: 8 }
      api.records['user-1'] = { deals: 1 }
      await renderAt('/settings/users', 'uk', api)
      const dialog = await openTransfer()
      expect(box(dialog, 'Також закриті угоди: 5')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Передати записи: Власник' }))
      const other = within(await screen.findByRole('dialog', { name: 'Передати записи: Власник' }))
      expect(other.queryByRole('checkbox', { name: /^Також/ })).toBeNull()
    })
  })

  it('отказ передачи — текстом в окне, выбор остаётся', async () => {
    const api = withRecords()
    await renderAt('/settings/users', 'uk', api)
    const dialog = await openTransfer()
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Власник' }))
    api.failNextWith = 'PROJECT_MIRROR_READ_ONLY'
    fireEvent.click(dialog.getByRole('button', { name: 'Передати' }))
    expect((await dialog.findByRole('status')).textContent).toContain('дзеркало Pipedrive')
    expect((dialog.getByRole('checkbox', { name: 'Власник' }) as HTMLInputElement).checked).toBe(
      true,
    )
  })

  it('передача уже идёт: кнопка открывает её ход', async () => {
    const api = withRecords()
    const [, olena] = api.members
    if (olena) olena.transferJobId = 'job-running'
    api.jobs.set('job-running', {
      id: 'job-running',
      status: 'running',
      total: 7,
      processed: 5,
      failed: 0,
      failure: null,
    })
    await renderAt('/settings/users', 'uk', api)
    fireEvent.click(await screen.findByRole('button', { name: 'Хід передачі: Олена' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Передати записи: Олена' }))
    expect(await dialog.findByText('Оброблено 5 з 7…')).toBeTruthy()
    expect(dialog.getByText(/^Вікно можна закрити/)).toBeTruthy()
    expect(dialog.queryByRole('button', { name: 'Передати' })).toBeNull()
  })

  it('после передачи — «Скасувати»: окно отката передачи (тикет crm-history/07)', async () => {
    const history = fakeHistoryApi()
    await renderAt('/settings/users', 'uk', withRecords(), history)
    const dialog = await openTransfer()
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Власник' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Передати' }))
    expect(await dialog.findByText('Готово: передано 7 з 7.')).toBeTruthy()

    fireEvent.click(dialog.getByRole('button', { name: 'Скасувати' }))
    const undo = await screen.findByRole('dialog', { name: /Передача записів користувача/ })
    expect(await within(undo).findByText(/^Повернеться записів:/)).toBeTruthy()
    expect(history.calls.find((c) => c.method === 'operationOfJob')?.args).toEqual([
      expect.any(String),
      'job-1',
    ])
  })

  it('после передачи и после её отмены «Задачі» не показывают прежнее из кэша (тикет crm-pipedrive-look/85)', async () => {
    const history = fakeHistoryApi()
    history.report = [
      {
        entityType: 'deal',
        entityId: 'a1000000-0000-4000-9100-000000000001',
        field: 'ownerId',
        outcome: 'reverted',
        reason: null,
        detail: null,
        laterEdit: null,
        mergedIntoId: null,
      },
    ]
    const cache = new QueryClient()
    await renderAt('/settings/users', 'uk', withRecords(), history, cache)
    // Список «Задач», открытый раньше: экран закрыт, ответ лежит в кэше.
    const tasks = tasksQueryKey(PROJECT_ALPI.id, 'list')
    cache.setQueryData(tasks, ['до передачі'])
    const dialog = await openTransfer()
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Власник' }))
    expect(cache.getQueryData(tasks)).toEqual(['до передачі'])
    fireEvent.click(dialog.getByRole('button', { name: 'Передати' }))
    expect(await dialog.findByText('Готово: передано 7 з 7.')).toBeTruthy()
    await waitFor(() => expect(cache.getQueryData(tasks)).toBeUndefined())

    cache.setQueryData(tasks, ['до скасування'])
    fireEvent.click(dialog.getByRole('button', { name: 'Скасувати' }))
    const undo = await screen.findByRole('dialog', { name: /Передача записів користувача/ })
    const confirm = await within(undo).findByRole('button', { name: 'Скасувати операцію' })
    expect(cache.getQueryData(tasks)).toEqual(['до скасування'])
    fireEvent.click(confirm)
    expect(
      await within(undo).findByText(/^Готово: повернули 1/, {}, { timeout: 5000 }),
    ).toBeTruthy()
    await waitFor(() => expect(cache.getQueryData(tasks)).toBeUndefined())
  }, 15000)

  it('диалог передачи модальный; Escape (событие close) закрывает его', async () => {
    const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal')
    try {
      await renderAt('/settings/users', 'ru', withRecords())
      fireEvent.click(await screen.findByRole('button', { name: 'Передать записи: Олена' }))
      const dialog = await screen.findByRole('dialog', { name: 'Передать записи: Олена' })
      expect(showModal).toHaveBeenCalledTimes(1)
      expect(showModal.mock.contexts[0]).toBe(dialog)
      // Escape модального диалога браузер закрывает сам и шлёт close.
      fireEvent(dialog, new Event('close'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    } finally {
      showModal.mockRestore()
    }
  })

  it('другой участник — новый диалог: ход прежнего не переходит', async () => {
    const api = withRecords()
    api.records['user-1'] = { deals: 2 }
    await renderAt('/settings/users', 'uk', api)
    const first = await openTransfer()
    fireEvent.click(first.getByRole('checkbox', { name: 'Власник' }))
    fireEvent.click(first.getByRole('button', { name: 'Передати' }))
    expect(await first.findByText('Готово: передано 7 з 7.')).toBeTruthy()

    // В браузере страница за модальным диалогом недоступна; здесь кнопку строки нажимаем прямо.
    fireEvent.click(screen.getByRole('button', { name: 'Передати записи: Власник' }))
    const second = within(await screen.findByRole('dialog', { name: 'Передати записи: Власник' }))
    expect(second.getByRole('checkbox', { name: /^Відкриті угоди.*2$/ })).toBeTruthy()
    expect(second.queryByText('Готово: передано 7 з 7.')).toBeNull()
  })
})

/** Две команды: «Північ» ведёт Олена, «Південь» — Власник; Тарас — в «Північ». */
function withTwoTeams(): FakeMembersApi {
  const api = fakeMembersApi()
  const [owner, olena] = api.members as [MemberListEntry, MemberListEntry]
  api.members.push({ ...olena, userId: 'user-3', name: 'Тарас', email: 'taras@example.test' })
  const taras = api.members[2] as MemberListEntry
  owner.teamIds = ['south']
  olena.teamIds = ['north']
  taras.teamIds = ['north']
  api.teams = [
    { id: 'north', name: 'Північ', leadUserId: 'user-2', memberUserIds: ['user-2', 'user-3'] },
    { id: 'south', name: 'Південь', leadUserId: 'user-1', memberUserIds: ['user-1'] },
  ]
  return api
}

const WARNING = /^Користувач буде в кількох командах/

describe('ключи API отключённого сотрудника (тикет crm-build/29)', () => {
  const LIST = 'Активні ключі API, які створив користувач'

  /** Два действующих ключа Олены, её отозванный и ключ владельца. */
  function withKeys(): FakeApiKeysApi {
    const api = fakeApiKeysApi()
    const [sample] = api.keys
    if (!sample) throw new Error('нет ключа-образца')
    const createdBy = { id: 'user-2', name: 'Олена' }
    api.keys = [
      { ...sample, id: 'key-site', name: 'Сайт', createdBy },
      {
        ...sample,
        id: 'key-n8n',
        name: 'n8n',
        createdBy,
        lastUsedAt: '2026-12-20T09:30:00.000Z',
      },
      {
        ...sample,
        id: 'key-old',
        name: 'Старий',
        createdBy,
        revokedAt: '2026-12-01T00:00:00.000Z',
      },
      { ...sample, id: 'key-owner', name: 'Ключ власника' },
    ]
    return api
  }

  const open = (
    apiKeys: FakeApiKeysApi,
    { members = fakeMembersApi(), language = 'uk' as Language } = {},
  ) => renderAt('/settings/users', language, members, fakeHistoryApi(), undefined, apiKeys)

  async function disableOlena(title = 'Ключі API: Олена') {
    fireEvent.click(await screen.findByRole('button', { name: 'Вимкнути Олена' }))
    return within(await screen.findByRole('dialog', { name: title }))
  }

  it('отключение без отзыва: в окне только действующие ключи, ничего не отозвано; список доступен и потом', async () => {
    const keys = withKeys()
    const members = await open(keys)
    const dialog = await disableOlena()
    const list = within(await dialog.findByRole('region', { name: LIST }))
    const rows = list.getAllByRole('listitem').map((row) => row.textContent)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('СайтЩе не використовувався')
    expect(rows[1]).toMatch(/^n8nОстаннє використання: .*2026/)
    expect(list.getByText(/замініть його/)).toBeTruthy()
    // Начала секрета в окне нет.
    expect(list.queryByText(/alpi_/)).toBeNull()

    fireEvent.click(dialog.getByRole('button', { name: 'Закрити' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(members.members.find((m) => m.userId === 'user-2')?.disabled).toBe(true)
    expect(keys.calls).toEqual([])

    // Тот же список — кнопкой у отключённого; у действующего кнопки нет.
    expect(screen.queryByRole('button', { name: 'Ключі API: Власник' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Ключі API: Олена' }))
    const again = within(await screen.findByRole('dialog', { name: 'Ключі API: Олена' }))
    expect(within(await again.findByRole('region', { name: LIST })).getByText('n8n')).toBeTruthy()
  })

  it('отзыв одного ключа — после подтверждения; другой остаётся', async () => {
    const keys = withKeys()
    await open(keys)
    const dialog = await disableOlena()
    const revoke = await dialog.findByRole('button', { name: 'Відкликати ключ «Сайт»' })

    // Отмена подтверждения ничего не отзывает и окно ключей не закрывает.
    fireEvent.click(revoke)
    const confirm = () => screen.findByRole('dialog', { name: 'Відкликати ключ «Сайт»?' })
    fireEvent.click(within(await confirm()).getByRole('button', { name: 'Скасувати' }))
    expect(keys.calls).toEqual([])
    expect(screen.getByRole('dialog', { name: 'Ключі API: Олена' })).toBeTruthy()

    fireEvent.click(revoke)
    fireEvent.click(within(await confirm()).getByRole('button', { name: 'Відкликати' }))
    expect(await dialog.findByText('Ключ «Сайт» відкликано.')).toBeTruthy()
    expect(keys.calls).toEqual([{ method: 'revoke', keyId: 'key-site' }])
    await waitFor(() => expect(dialog.queryByText('Сайт')).toBeNull())
    expect(dialog.getByText('n8n')).toBeTruthy()
  })

  it('отказ отзыва — текстом в окне, список перечитан', async () => {
    const keys = withKeys()
    await open(keys)
    const dialog = await disableOlena()
    fireEvent.click(await dialog.findByRole('button', { name: 'Відкликати ключ «Сайт»' }))
    // Тем временем ключ отозвал другой администратор.
    keys.failNextWith = 'API_KEY_REVOKED'
    for (const key of keys.keys) if (key.id === 'key-site') key.revokedAt = '2026-12-24T00:00:00Z'
    const confirm = within(await screen.findByRole('dialog', { name: 'Відкликати ключ «Сайт»?' }))
    fireEvent.click(confirm.getByRole('button', { name: 'Відкликати' }))
    expect((await dialog.findByRole('alert')).textContent).toBe('Ключ уже відкликано.')
    await waitFor(() => expect(dialog.queryByText('Сайт')).toBeNull())
  })

  it('есть и записи, и ключи: ключи — в окне передачи, передать можно не отзывая', async () => {
    const keys = withKeys()
    const members = fakeMembersApi()
    members.records['user-2'] = { deals: 1, tasks: 0, contacts: 0, organizations: 0 }
    await open(keys, { members })
    const dialog = await disableOlena('Передати записи: Олена')
    expect(await dialog.findByRole('region', { name: LIST })).toBeTruthy()
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Власник' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Передати' }))
    expect(await dialog.findByText('Готово: передано 1 з 1.')).toBeTruthy()
    expect(keys.calls).toEqual([])
  })

  it('ключей нет: в окне передачи раздела нет; по кнопке окно говорит, что ключей нет (ru)', async () => {
    const members = fakeMembersApi()
    members.records['user-2'] = { deals: 1, tasks: 0, contacts: 0, organizations: 0 }
    const keys = fakeApiKeysApi()
    const asked = vi.spyOn(keys, 'activeOf')
    await open(keys, { members, language: 'ru' })
    fireEvent.click(await screen.findByRole('button', { name: 'Отключить Олена' }))
    const transfer = within(await screen.findByRole('dialog', { name: 'Передать записи: Олена' }))
    await waitFor(() => expect(asked).toHaveBeenCalled())
    await waitFor(() => expect(transfer.queryByText(/ключ(?!ён)/i)).toBeNull())
    fireEvent.click(transfer.getByRole('button', { name: 'Закрыть' }))

    fireEvent.click(await screen.findByRole('button', { name: 'Ключи API: Олена' }))
    const own = within(await screen.findByRole('dialog', { name: 'Ключи API: Олена' }))
    expect(
      await own.findByText('Активных ключей API, которые создал этот пользователь, нет.'),
    ).toBeTruthy()
    expect(own.queryByRole('listitem')).toBeNull()
  })

  it.each([true, false])(
    'нет права на ключи: окно одинаково отсылает к администратору, есть ключи (%s) или нет',
    async (has) => {
      const keys = has ? withKeys() : fakeApiKeysApi()
      const asked = vi.spyOn(keys, 'activeOf')
      const access = { ...accessOf('admin'), isAdmin: false, userId: 'user-3' }
      access.permissions.actions.integrations = []
      await open(keys, { members: fakeMembersApi({ access }) })
      const dialog = await disableOlena()
      expect(
        dialog.getByText(
          'Чи залишилися ключі API, які створив цей користувач, перевіряє адміністратор проєкту.',
        ),
      ).toBeTruthy()
      expect(dialog.queryByRole('listitem')).toBeNull()
      expect(dialog.queryByText(/n8n|Сайт/)).toBeNull()
      expect(asked).not.toHaveBeenCalled()
      fireEvent.click(dialog.getByRole('button', { name: 'Закрити' }))
      expect(await screen.findByRole('button', { name: 'Увімкнути Олена' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Ключі API: Олена' })).toBeNull()
    },
  )

  it('список ключей не пришёл: сотрудник отключён, окно говорит об ошибке и повторяет запрос', async () => {
    const keys = withKeys()
    const answer = keys.activeOf
    keys.activeOf = async () => {
      throw new RolesApiError(500, 'INTERNAL')
    }
    const members = await open(keys)
    const dialog = await disableOlena()
    const alert = await dialog.findByRole('alert')
    expect(members.members.find((m) => m.userId === 'user-2')?.disabled).toBe(true)
    keys.activeOf = answer
    fireEvent.click(within(alert).getByRole('button', { name: 'Спробувати ще раз' }))
    expect(await dialog.findByText('n8n')).toBeTruthy()
  })

  it('список ключей ещё идёт — отключение уже закончено, кнопки доступны (тикет crm-build/31)', async () => {
    const keys = withKeys()
    let answer = () => {}
    const list = await keys.activeOf(PROJECT_ALPI.id, 'user-2')
    keys.activeOf = () => new Promise((resolve) => (answer = () => resolve(list)))
    await open(keys)
    fireEvent.click(await screen.findByRole('button', { name: 'Вимкнути Олена' }))
    const enable = await screen.findByRole('button', { name: 'Увімкнути Олена' })
    await waitFor(() => expect(enable).toHaveProperty('disabled', false))
    expect(screen.queryByRole('dialog')).toBeNull()
    answer()
    expect(await screen.findByRole('dialog', { name: 'Ключі API: Олена' })).toBeTruthy()
  })

  it('сеть пропала сразу после отключения: строка не зависает, окно ключей говорит об ошибке (тикет crm-build/31)', async () => {
    const keys = withKeys()
    keys.activeOf = async () => {
      throw new TypeError('Failed to fetch')
    }
    const members = fakeMembersApi()
    const disable = members.disable
    members.disable = async (projectId, userId) => {
      const disabled = await disable(projectId, userId)
      onlineManager.setOnline(false)
      return disabled
    }
    try {
      await open(keys, { members })
      const dialog = await disableOlena()
      expect(await dialog.findByRole('alert')).toBeTruthy()
      fireEvent.click(dialog.getByRole('button', { name: 'Закрити' }))
      await waitFor(() =>
        expect(screen.getByRole('checkbox', { name: 'Приймає нові угоди: Олена' })).toHaveProperty(
          'disabled',
          false,
        ),
      )
    } finally {
      onlineManager.setOnline(true)
    }
  })

  it.each([
    ['інтеграції: видаляти', 'users_roles'],
    ['користувачі: змінювати', 'integrations'],
  ] as const)(
    'из двух прав на отзыв есть только «%s» — список виден, кнопки отзыва нет (тикет crm-build/31)',
    async (_right, missing) => {
      const access = { ...accessOf('admin'), isAdmin: false, userId: 'user-3' }
      access.permissions.actions[missing] = ['view']
      const members = fakeMembersApi({ access })
      const olena = members.members.find((m) => m.userId === 'user-2')
      if (olena) olena.disabled = true
      await open(withKeys(), { members })
      fireEvent.click(await screen.findByRole('button', { name: 'Ключі API: Олена' }))
      const dialog = within(await screen.findByRole('dialog', { name: 'Ключі API: Олена' }))
      expect(await dialog.findByText('n8n')).toBeTruthy()
      expect(dialog.queryByRole('button', { name: /^Відкликати/ })).toBeNull()
    },
  )

  it('клиент спрашивает ключи только этого сотрудника в текущем проекте', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json([]))
    await createApiKeysApi(fetchImpl).activeOf(PROJECT_ALPI.id, 'user/2')
    const [url, init] = fetchImpl.mock.calls[0] ?? []
    expect(url).toBe('/api/v1/api-keys?activeOf=user%2F2')
    expect(new Headers(init?.headers).get(PROJECT_HEADER)).toBe(PROJECT_ALPI.id)
  })
})

describe('сброс входа, имя и email (тикет crm-build/31)', () => {
  const CODE = 'Ваш код підтвердження'

  async function openDialog(name: string) {
    const button = await screen.findByRole('button', { name })
    button.focus()
    fireEvent.click(button)
    return within(await screen.findByRole('dialog', { name }))
  }

  const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })

  it('сброс: предупреждение и свой код; временный пароль показан один раз, фокус на нём', async () => {
    const api = await renderAt('/settings/users')
    const dialog = await openDialog('Скинути вхід: Олена')
    expect(
      dialog.getByText(/двофакторна автентифікація користувача перестануть діяти/),
    ).toBeTruthy()
    type(dialog.getByLabelText(CODE), '123456')
    fireEvent.click(dialog.getByRole('button', { name: 'Скинути вхід' }))

    const shown = await screen.findByRole('region', { name: 'Тимчасовий пароль' })
    expect(shown.textContent).toContain('Tmp-Pass-Reset-31')
    expect(shown.textContent).toContain('olena@example.test')
    expect(document.activeElement).toBe(shown)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.calls).toEqual([{ method: 'resetSignIn', args: ['user-2', '123456'] }])
    fireEvent.click(within(shown).getByRole('button', { name: 'Готово, пароль передано' }))
    expect(screen.queryByText('Tmp-Pass-Reset-31')).toBeNull()
  })

  it.each([
    ['SECOND_FACTOR_INVALID', 'Неверный код. Введите код, который приложение показывает сейчас.'],
    [
      'SECOND_FACTOR_USED',
      'Этот код уже использован. Дождитесь следующего в приложении и введите его.',
    ],
    [
      'TOO_MANY_ATTEMPTS',
      'Слишком много неверных кодов. Попробуйте чуть позже — самое большее через 15 минут.',
    ],
    ['SYSTEM_OWNER', 'Учётную запись владельца системы здесь изменить нельзя.'],
  ])('отказ %s — текстом в том же окне, пароля нет (ru)', async (code, text) => {
    const api = fakeMembersApi()
    api.failNextWith = code
    await renderAt('/settings/users', 'ru', api)
    const dialog = await openDialog('Сбросить вход: Олена')
    type(dialog.getByLabelText('Ваш код подтверждения'), '000000')
    fireEvent.click(dialog.getByRole('button', { name: 'Сбросить вход' }))
    expect((await dialog.findByRole('alert')).textContent).toBe(text)
    expect(screen.queryByRole('region', { name: 'Временный пароль' })).toBeNull()
    // Окно на месте: код можно ввести ещё раз.
    type(dialog.getByLabelText('Ваш код подтверждения'), '123456')
    fireEvent.click(dialog.getByRole('button', { name: 'Сбросить вход' }))
    expect(await screen.findByRole('region', { name: 'Временный пароль' })).toBeTruthy()
  })

  it('Esc закрывает окно без сброса и возвращает фокус; пока идёт сброс — не закрывает', async () => {
    const api = fakeMembersApi()
    let answer = () => {}
    const reset = api.resetSignIn
    api.resetSignIn = async (...args) => {
      await new Promise<void>((resolve) => (answer = resolve))
      return reset(...args)
    }
    await renderAt('/settings/users', 'uk', api)
    await openDialog('Скинути вхід: Олена')
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Скинути вхід: Олена' }))
    expect(api.calls).toEqual([])

    const dialog = await openDialog('Скинути вхід: Олена')
    type(dialog.getByLabelText(CODE), '123456')
    fireEvent.click(dialog.getByRole('button', { name: 'Скинути вхід' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    answer()
    expect(await screen.findByRole('region', { name: 'Тимчасовий пароль' })).toBeTruthy()
  })

  it('имя меняется без кода', async () => {
    const api = await renderAt('/settings/users')
    const dialog = await openDialog('Ім’я та email: Олена')
    const save = dialog.getByRole('button', { name: 'Зберегти' })
    expect(save).toHaveProperty('disabled', true)
    type(dialog.getByLabelText('Ім’я'), ' Олена Вигадана ')
    expect(dialog.queryByLabelText(CODE)).toBeNull()
    fireEvent.click(save)
    expect(await screen.findByRole('row', { name: /Олена Вигадана/ })).toBeTruthy()
    expect(api.calls).toEqual([
      { method: 'updateProfile', args: ['user-2', { name: 'Олена Вигадана' }] },
    ])
  })

  it('новый email: предупреждение и код; занятый — отказ в окне, набранное остаётся; другой регистр — не смена', async () => {
    const api = fakeMembersApi()
    api.failNextWith = 'EMAIL_TAKEN'
    await renderAt('/settings/users', 'uk', api)
    const dialog = await openDialog('Ім’я та email: Олена')
    const email = dialog.getByLabelText('Email')
    type(email, 'Olena@Example.test')
    expect(dialog.queryByLabelText(CODE)).toBeNull()
    expect(dialog.getByRole('button', { name: 'Зберегти' })).toHaveProperty('disabled', true)

    type(email, 'olena.new@example.test')
    expect(dialog.getByText(/на всіх його пристроях потрібно буде увійти знову/)).toBeTruthy()
    type(dialog.getByLabelText(CODE), '123456')
    fireEvent.click(dialog.getByRole('button', { name: 'Зберегти' }))
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'Обліковий запис з таким email уже є. Вкажіть інший email.',
    )
    expect(email).toHaveProperty('value', 'olena.new@example.test')
    fireEvent.click(dialog.getByRole('button', { name: 'Зберегти' }))
    expect(await screen.findByText('olena.new@example.test')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.calls.at(-1)).toEqual({
      method: 'updateProfile',
      args: ['user-2', { email: 'olena.new@example.test', code: '123456' }],
    })
  })

  it('кнопок нет: у себя и у владельца системы; сброса — у отключённого и у того, кто ещё без пароля', async () => {
    const api = fakeMembersApi()
    const [me, olena] = api.members
    if (!me || !olena) throw new Error('нет участников')
    me.systemOwner = false
    api.members.push(
      { ...olena, userId: 'user-off', name: 'Вимкнений', disabled: true },
      { ...olena, userId: 'user-pd', name: 'Перенесений', hasPassword: false },
      { ...olena, userId: 'user-boss', name: 'Засновниця', systemOwner: true },
    )
    await renderAt('/settings/users', 'uk', api)
    await screen.findByRole('button', { name: 'Скинути вхід: Олена' })
    const names = (start: RegExp) =>
      screen.queryAllByRole('button', { name: start }).map((b) => b.getAttribute('aria-label'))
    expect(names(/^Скинути вхід/)).toEqual(['Скинути вхід: Олена'])
    expect(names(/^Ім’я та email/)).toEqual([
      'Ім’я та email: Олена',
      'Ім’я та email: Вимкнений',
      'Ім’я та email: Перенесений',
    ])
    // Роль и участие владельца системы меняются, как и раньше.
    const boss = within(screen.getByRole('row', { name: /Засновниця/ }))
    expect(boss.getAllByRole('button').map((b) => b.textContent)).toEqual(['Змінити', 'Вимкнути'])
  })

  it('не администратор меняет только имя: email, сброса и временного пароля на экране нет', async () => {
    const access = { ...accessOf('admin'), isAdmin: false, userId: 'user-3' }
    const api = fakeMembersApi({ access })
    const [, olena] = api.members
    if (!olena) throw new Error('нет Олены')
    api.members.push(
      { ...olena, userId: 'user-pd', name: 'Перенесений', hasPassword: false },
      { ...olena, userId: 'user-boss', name: 'Засновниця', systemOwner: true },
    )
    await renderAt('/settings/users', 'uk', api)
    const dialog = await openDialog('Ім’я: Олена')
    expect(screen.queryByRole('button', { name: 'Ім’я: Засновниця', hidden: true })).toBeNull()
    expect(
      screen.queryByRole('button', {
        name: /^(Скинути вхід|Ім’я та email|Видати тимчасовий пароль)/,
      }),
    ).toBeNull()
    expect(dialog.queryByLabelText('Email')).toBeNull()
    type(dialog.getByLabelText('Ім’я'), 'Олена Вигадана')
    fireEvent.click(dialog.getByRole('button', { name: 'Зберегти' }))
    expect(await screen.findByRole('row', { name: /Олена Вигадана/ })).toBeTruthy()
    expect(api.calls).toEqual([
      { method: 'updateProfile', args: ['user-2', { name: 'Олена Вигадана' }] },
    ])
  })

  it('права менять пользователей нет — кнопок нет', async () => {
    const access = { ...accessOf('admin'), isAdmin: false, userId: 'user-3' }
    access.permissions.actions.users_roles = ['view']
    await renderAt('/settings/users', 'uk', fakeMembersApi({ access }))
    await screen.findByRole('row', { name: /Олена/ })
    expect(screen.queryByRole('button', { name: /^(Скинути вхід|Ім’я)/ })).toBeNull()
  })

  it('клиент: код — в теле запроса, не в адресе', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}))
    const client = createMembersApi(fetchImpl)
    await client.resetSignIn(PROJECT_ALPI.id, 'user/2', '123456')
    await client.updateProfile(PROJECT_ALPI.id, 'user/2', { name: 'Олена' })
    expect(fetchImpl.mock.calls.map(([url, init]) => [init?.method, url, init?.body])).toEqual([
      ['POST', '/api/members/user%2F2/reset-sign-in', '{"code":"123456"}'],
      ['PATCH', '/api/members/user%2F2', '{"name":"Олена"}'],
    ])
  })
})

describe('несколько команд у сотрудника (тикет crm-build/30)', () => {
  it('пользователи: окно выбора команд предупреждает о видимости, сохраняет разницу; в строке обе команды', async () => {
    const api = await renderAt('/settings/users', 'uk', withTwoTeams())
    const row = await screen.findByRole('row', { name: /Тарас/ })
    fireEvent.click(within(row).getByRole('button', { name: 'Команди користувача: Тарас' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Команди користувача: Тарас' }))
    expect(dialog.queryByText(WARNING)).toBeNull()
    expect(dialog.getByRole('button', { name: 'Зберегти' })).toHaveProperty('disabled', true)
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Південь' }))
    // Кто чьи записи увидит — до сохранения.
    expect(dialog.getByText(WARNING).textContent).toBe(
      'Користувач буде в кількох командах, додаємо: «Південь». З охопленням «своєї команди» Тарас бачитиме угоди, задачі й клієнтів усіх їхніх учасників, а учасники з таким охопленням — угоди, задачі й клієнтів цього користувача.',
    )
    expect(api.calls).toEqual([])
    fireEvent.click(dialog.getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(api.calls).toEqual([
        { method: 'changeTeams', args: ['user-3', { add: ['south'], remove: [] }] },
      ]),
    )
    const teams = await screen.findByRole('list', { name: 'Команди: Тарас' })
    await waitFor(() =>
      expect(
        within(teams)
          .getAllByRole('listitem')
          .map((li) => li.textContent),
      ).toEqual(['Північ', 'Південь']),
    )
  })

  it('перевод в другую команду — без предупреждения; команду, которую ведёт, не снять', async () => {
    const api = await renderAt('/settings/users', 'uk', withTwoTeams())
    fireEvent.click(await screen.findByRole('button', { name: 'Команди користувача: Олена' }))
    let dialog = within(await screen.findByRole('dialog', { name: 'Команди користувача: Олена' }))
    expect(dialog.getByRole('checkbox', { name: 'Північ — тімлід' })).toHaveProperty(
      'disabled',
      true,
    )
    fireEvent.click(dialog.getByRole('button', { name: 'Скасувати' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Команди користувача: Тарас' }))
    dialog = within(await screen.findByRole('dialog', { name: 'Команди користувача: Тарас' }))
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Північ' }))
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Південь' }))
    expect(dialog.queryByText(WARNING)).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(api.calls).toEqual([
        { method: 'changeTeams', args: ['user-3', { add: ['south'], remove: ['north'] }] },
      ]),
    )
  })

  it('пока окно открыто, команду добавил другой администратор — сохранение её не снимает', async () => {
    const api = withTwoTeams()
    api.teams.push({ id: 'west', name: 'Захід', leadUserId: null, memberUserIds: [] })
    const queryClient = new QueryClient()
    await renderAt('/settings/users', 'uk', api, fakeHistoryApi(), queryClient)
    fireEvent.click(await screen.findByRole('button', { name: 'Команди користувача: Тарас' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Команди користувача: Тарас' }))
    const taras = api.members[2] as MemberListEntry
    taras.teamIds = ['north', 'west']
    void queryClient.invalidateQueries({ queryKey: projectQueryKey(PROJECT_ALPI.id, 'members') })
    await waitFor(() =>
      expect(
        screen.getByRole('list', { name: 'Команди: Тарас', hidden: true }).textContent,
      ).toContain('Захід'),
    )
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Південь' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(api.calls).toEqual([
        { method: 'changeTeams', args: ['user-3', { add: ['south'], remove: [] }] },
      ]),
    )
    expect(taras.teamIds).toEqual(['north', 'west', 'south'])
  })

  it('новый пользователь сразу в двух командах: предупреждение в форме, обе уходят в запрос', async () => {
    const api = await renderAt('/settings/users', 'uk', withTwoTeams())
    const form = within(await screen.findByRole('form', { name: 'Додати користувача' }))
    fireEvent.change(form.getByLabelText('Email'), { target: { value: 'nova@example.test' } })
    fireEvent.click(form.getByRole('checkbox', { name: 'Північ' }))
    expect(form.queryByText(WARNING)).toBeNull()
    fireEvent.click(form.getByRole('checkbox', { name: 'Південь' }))
    expect(form.getByText(WARNING)).toBeTruthy()
    fireEvent.click(form.getByRole('button', { name: 'Додати' }))
    await waitFor(() =>
      expect(api.calls[0]?.args).toEqual([
        {
          email: 'nova@example.test',
          name: null,
          roleId: MANAGER_ROLE_ID,
          teamIds: ['north', 'south'],
        },
      ]),
    )
  })

  it('команды: человек из другой команды добавляется после предупреждения; отмена ничего не меняет; выход — только из этой', async () => {
    const api = await renderAt('/settings/teams', 'uk', withTwoTeams())
    const south = within(await screen.findByRole('article', { name: 'Південь' }))
    const add = () => {
      fireEvent.change(
        south.getByRole('combobox', { name: 'Додати учасника до команди Південь' }),
        { target: { value: 'user-3' } },
      )
      fireEvent.click(south.getByRole('button', { name: 'Додати' }))
    }
    add()
    const title = 'Ще одна команда: Тарас → Південь'
    let dialog = within(await screen.findByRole('dialog', { name: title }))
    expect(dialog.getByText(WARNING)).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: 'Скасувати' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls).toEqual([])

    add()
    dialog = within(await screen.findByRole('dialog', { name: title }))
    fireEvent.click(dialog.getByRole('button', { name: 'Додати до команди' }))
    const list = await screen.findByRole('list', { name: 'Учасники команди Південь' })
    await waitFor(() => expect(list.textContent).toContain('Тарас — також «Північ»'))
    expect(api.members[2]?.teamIds).toEqual(['north', 'south'])

    fireEvent.click(within(list).getByRole('button', { name: 'Прибрати Тарас' }))
    await waitFor(() => expect(api.members[2]?.teamIds).toEqual(['north']))
  })

  it('команды: ведущий одну команду назначается и во вторую — после предупреждения', async () => {
    const api = await renderAt('/settings/teams', 'uk', withTwoTeams())
    await screen.findByRole('article', { name: 'Південь' })
    fireEvent.change(select('Тімлід команди Південь'), { target: { value: 'user-2' } })
    const dialog = within(
      await screen.findByRole('dialog', { name: 'Ще одна команда: Олена → Південь' }),
    )
    expect(api.calls).toEqual([])
    fireEvent.click(dialog.getByRole('button', { name: 'Додати до команди' }))
    await waitFor(() => expect(select('Тімлід команди Південь').value).toBe('user-2'))
    expect(api.members[1]?.teamIds).toEqual(['north', 'south'])

    // Новая команда — тоже можно вести ещё одну; предупреждение прямо в форме.
    const form = within(screen.getByRole('form', { name: 'Нова команда' }))
    fireEvent.change(form.getByLabelText('Назва'), { target: { value: 'Захід' } })
    fireEvent.change(form.getByLabelText('Тімлід'), { target: { value: 'user-3' } })
    expect(form.getByText(WARNING).textContent).toContain('«Захід»')
  })

  it('отключён тимлид двух команд — окно предлагает нового тимлида каждой', async () => {
    const api = withTwoTeams()
    for (const team of api.teams) team.leadUserId = 'user-2'
    await renderAt('/settings/users', 'uk', api)
    fireEvent.click(await screen.findByRole('button', { name: 'Вимкнути Олена' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Передати записи: Олена' }))
    expect(await dialog.findByText('Команда «Північ» залишилася без тімліда.')).toBeTruthy()
    expect(dialog.getByText('Команда «Південь» залишилася без тімліда.')).toBeTruthy()
    // Тарас — в «Північ»: «Південь» ему — ещё одна команда.
    const leads = dialog.getAllByRole('combobox', { name: 'Новий тімлід' })
    fireEvent.change(leads[0] as HTMLElement, { target: { value: 'user-3' } })
    expect(dialog.queryByText(WARNING)).toBeNull()
    fireEvent.change(leads[1] as HTMLElement, { target: { value: 'user-3' } })
    expect(dialog.getByText(WARNING)).toBeTruthy()
  })
})

describe('экран команд', () => {
  it('создать команду с тимлидом и добавить участника', async () => {
    const api = await renderAt('/settings/teams')
    expect(await screen.findByText('Команд ще немає.')).toBeTruthy()
    const form = screen.getByRole('form', { name: 'Нова команда' })
    fireEvent.change(within(form).getByLabelText('Назва'), { target: { value: 'Альфа' } })
    fireEvent.change(within(form).getByLabelText('Тімлід'), { target: { value: 'user-2' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Створити команду' }))
    const team = await screen.findByRole('article', { name: 'Альфа' })
    expect(api.calls[0]).toEqual({
      method: 'createTeam',
      args: [{ name: 'Альфа', leadUserId: 'user-2' }],
    })
    expect(
      within(screen.getByRole('list', { name: 'Учасники команди Альфа' })).getByText(/Олена/),
    ).toBeTruthy()

    fireEvent.change(
      within(team).getByRole('combobox', { name: 'Додати учасника до команди Альфа' }),
      {
        target: { value: 'user-1' },
      },
    )
    fireEvent.click(within(team).getByRole('button', { name: 'Додати' }))
    await waitFor(() =>
      expect(api.calls).toContainEqual({
        method: 'changeTeams',
        args: ['user-1', { add: ['team-1'], remove: [] }],
      }),
    )
    // Тимлида не убрать из команды кнопкой — только других участников.
    expect(await screen.findByRole('button', { name: 'Прибрати Власник' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Прибрати Олена' })).toBeNull()
  })

  it('число записей экран не просит: счёт нужен только «Користувачам» (тикет crm-build/28)', async () => {
    const api = fakeMembersApi()
    const counted = vi.spyOn(api, 'listWithRecords')
    await renderAt('/settings/teams', 'uk', api)
    expect(await screen.findByText('Команд ще немає.')).toBeTruthy()
    expect(counted).not.toHaveBeenCalled()
  })

  it('отключённый участник в составе команды помечен', async () => {
    const api = fakeMembersApi()
    api.teams = [
      { id: 'team-9', name: 'Бета', leadUserId: 'user-1', memberUserIds: ['user-1', 'user-2'] },
    ]
    const olena = api.members.find((m) => m.userId === 'user-2')
    if (olena) olena.disabled = true
    await renderAt('/settings/teams', 'uk', api)
    const list = await screen.findByRole('list', { name: 'Учасники команди Бета' })
    const items = within(list)
      .getAllByRole('listitem')
      .map((li) => li.textContent ?? '')
    expect(items[0]).not.toContain('вимкнений')
    expect(items[1]).toContain('Олена — вимкнений')
  })

  it('команда без тимлида — с пометкой; новый назначается в списке (тикет crm-build/28)', async () => {
    const api = fakeMembersApi()
    api.teams = [{ id: 'team-9', name: 'Бета', leadUserId: null, memberUserIds: ['user-1'] }]
    await renderAt('/settings/teams', 'uk', api)
    expect(await screen.findByText(/^Команда без тімліда/)).toBeTruthy()
    const lead = select('Тімлід команди Бета')
    expect(lead.selectedOptions[0]?.text).toBe('Без тімліда')
    fireEvent.change(lead, { target: { value: 'user-1' } })
    await waitFor(() => expect(screen.queryByText(/^Команда без тімліда/)).toBeNull())
    expect(api.teams[0]?.leadUserId).toBe('user-1')
  })

  it('заголовок по-русски', async () => {
    await renderAt('/settings/teams', 'ru')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Команды')
  })
})
