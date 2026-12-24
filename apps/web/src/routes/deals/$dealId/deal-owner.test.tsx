import { type MemberSummary, parseFilter } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import {
  CustomFieldsApiProvider,
  createCustomFieldsApi,
} from '../../../components/custom-fields/custom-fields-api.tsx'
import {
  fakeCustomFieldsApi,
  fieldDef,
  fieldGroup,
} from '../../../components/custom-fields/fake-custom-fields-api.ts'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
  PROJECT_FRANCH,
} from '../../../components/project-switcher/fake-projects-api.ts'
import { fakeTimelineApi } from '../../../components/timeline/fake-timeline-api.ts'
import type { TimelineItem } from '../../../components/timeline/timeline-api.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeDealsApi } from '../fake-deals-api.ts'
import { createDealCardApi, DealCardApiError } from './deal-card-api.ts'
import {
  DEAL_ID,
  type FakeDealCardApi,
  fakeDealCardApi,
  OTHER_USER_ID,
  sampleDeal,
  USER_ID,
} from './fake-deal-card-api.ts'

// Ответственный в карточке сделки без права «користувачі і ролі» (тикет crm-pipedrive-look/68):
// имена и кандидаты на передачу — из `GET /v1/deals/owners`, как у ячейки «Відповідальний»
// списка; имя того, кого там нет, — из строки списка сделок; `/members` не запрашивается.
// Вошедший пользователь — user-1 «Власник». Имена вымышленные.

const THIRD_USER_ID = 'user-3'
const GONE_USER_ID = 'user-4'
const TEAM = [
  { id: USER_ID, name: 'Власник' },
  { id: THIRD_USER_ID, name: 'Богдана Вигадана' },
  { id: OTHER_USER_ID, name: 'Олена Коваль' },
]

async function renderCard(
  api: FakeDealCardApi,
  {
    fields = fakeCustomFieldsApi({ members: null }),
    items = [] as TimelineItem[],
    language = 'uk' as Language,
  } = {},
) {
  const members = vi.spyOn(api, 'members')
  const fieldMembers = vi.spyOn(fields, 'members')
  const ownerName = vi.spyOn(api, 'ownerName')
  const queryClient = new QueryClient()
  const timeline = fakeTimelineApi(items)
  const timelineItems = vi.spyOn(timeline, 'page')
  const focus = vi.spyOn(timeline, 'openTasks')
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [`/p/alpi/deals/${DEAL_ID}`] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: fakeDealsApi(),
    dealCard: api,
    timeline,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fields}>
          <RouterProvider router={router} />
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return { router, members, fieldMembers, ownerName, queryClient, items: timelineItems, focus }
}

function teamlead(ownerId: string | null, role: 'teamlead' | 'admin' | 'manager' = 'teamlead') {
  const api = fakeDealCardApi({ role, deals: [sampleDeal({ ownerId })] })
  api.ownerList = TEAM
  return api
}

/** Участник для ответа `/members`. */
const memberOf = (person: { id: string; name: string }, disabled = false): MemberSummary => ({
  userId: person.id,
  email: `${person.id}@example.com`,
  name: person.name,
  roleId: 'role-1',
  teamId: null,
  teamIds: [],
  acceptsNewDeals: true,
  disabled,
})

const ownerButton = (name: string) =>
  screen.findByRole('button', { name: `${name} — змінити відповідального` })

/** Открыть меню ответственного: подписи пунктов и недоступность. */
async function openOwners(name: string) {
  fireEvent.click(await ownerButton(name))
  const menu = await screen.findByRole('menu', { name: `${name} — змінити відповідального` })
  const items = within(menu)
    .getAllByRole('menuitem')
    .map((item) => [item.textContent, item.getAttribute('aria-disabled')])
  return { menu, items }
}

describe('ответственный сделки без права «користувачі і ролі»', () => {
  it('тимлид видит имя ответственного своей команды и передаёт сделку другому участнику', async () => {
    const api = teamlead(OTHER_USER_ID)
    const { members, fieldMembers, ownerName } = await renderCard(api)
    const { menu, items } = await openOwners('Олена Коваль')
    // Ровно `/v1/deals/owners` и общая очередь; нынешний ответственный не выбирается.
    expect(items).toEqual([
      ['Власник', null],
      ['Богдана Вигадана', null],
      ['Олена Коваль', 'true'],
      ['Загальна черга', null],
    ])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Богдана Вигадана' }))
    await waitFor(() => expect(api.deals[0]?.ownerId).toBe(THIRD_USER_ID))
    expect(await ownerButton('Богдана Вигадана')).toBeTruthy()
    expect(members).not.toHaveBeenCalled()
    expect(fieldMembers).not.toHaveBeenCalled()
    expect(ownerName).not.toHaveBeenCalled()
  })

  it('роли нового ответственного воронка закрыта — уведомление, сделка передана', async () => {
    const api = teamlead(OTHER_USER_ID)
    const update = api.update.bind(api)
    api.update = async (...args) => ({
      ...(await update(...args)),
      warnings: ['OWNER_PIPELINE_HIDDEN'],
    })
    await renderCard(api, { language: 'ru' })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Олена Коваль — передать право собственности' }),
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Богдана Вигадана' }))
    expect(
      await screen.findByText(
        'Ответственный — Богдана Вигадана. Воронка закрыта для роли этого участника: сделки он не увидит.',
      ),
    ).toBeTruthy()
    expect(api.deals[0]?.ownerId).toBe(THIRD_USER_ID)
  })

  it('отключённый ответственный: имя — из списка сделок, передачу ему не предлагает', async () => {
    const api = teamlead(GONE_USER_ID)
    api.ownerNames = { [GONE_USER_ID]: 'Колишня Учасниця' }
    const { members } = await renderCard(api)
    const { menu, items } = await openOwners('Колишня Учасниця')
    expect(items).toEqual([
      ['Власник', null],
      ['Богдана Вигадана', null],
      ['Олена Коваль', null],
      ['Колишня Учасниця', 'true'],
      ['Загальна черга', null],
    ])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Власник' }))
    await waitFor(() => expect(api.deals[0]?.ownerId).toBe(USER_ID))
    const after = await openOwners('Власник')
    expect(after.items.map(([label]) => label)).not.toContain('Колишня Учасниця')
    expect(members).not.toHaveBeenCalled()
  })

  it('имени сервер не отдал — нейтральная подпись, а не id', async () => {
    const { ownerName } = await renderCard(teamlead(GONE_USER_ID))
    expect(await ownerButton('Інший менеджер')).toBeTruthy()
    await waitFor(() => expect(ownerName).toHaveBeenCalledWith(PROJECT_ALPI.id, GONE_USER_ID))
    expect(document.body.textContent).not.toContain(GONE_USER_ID)
  })

  it('сделка общей очереди: можно передать себе, имя никто не ищет', async () => {
    const api = teamlead(null)
    const { ownerName } = await renderCard(api)
    const { menu, items } = await openOwners('Загальна черга')
    expect(items.at(-1)).toEqual(['Загальна черга', 'true'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Власник' }))
    await waitFor(() => expect(api.deals[0]?.ownerId).toBe(USER_ID))
    expect(ownerName).not.toHaveBeenCalled()
  })

  it('отказ сервера — текстом под шапкой, ответственный прежний', async () => {
    const api = teamlead(OTHER_USER_ID)
    api.update = async () => {
      throw new DealCardApiError(422, 'OWNER_NOT_MEMBER')
    }
    await renderCard(api)
    const { menu } = await openOwners('Олена Коваль')
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Богдана Вигадана' }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Цей користувач не працює в проєкті.',
    )
    expect(await ownerButton('Олена Коваль')).toBeTruthy()
  })

  it.each([
    ['uk', 'Записи саме змінював хтось інший. Спробуйте ще раз.'],
    ['ru', 'Записи в это время менял кто-то ещё. Попробуйте снова.'],
  ] as const)(
    'сделку всё время меняет кто-то ещё (503 RECORDS_BUSY), %s: просьба повторить (тикет crm-build/27)',
    async (language, message) => {
      const api = teamlead(OTHER_USER_ID)
      api.update = async () => {
        throw new DealCardApiError(503, 'RECORDS_BUSY')
      }
      await renderCard(api, { language })
      const name = createI18n(language).getFixedT(language, 'deal-card')('owner.change', {
        name: 'Олена Коваль',
      })
      fireEvent.click(await screen.findByRole('button', { name }))
      const menu = await screen.findByRole('menu', { name })
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Богдана Вигадана' }))
      expect((await screen.findByRole('alert')).textContent).toBe(message)
    },
  )

  it('список людей недоступен — остаются сам пользователь и общая очередь', async () => {
    const api = teamlead(OTHER_USER_ID)
    api.ownerList = null
    await renderCard(api)
    const { items } = await openOwners('Інший менеджер')
    expect(items).toEqual([
      ['Власник', null],
      ['Інший менеджер', 'true'],
      ['Загальна черга', null],
    ])
  })

  it('после смены проекта — люди нового проекта', async () => {
    const api = teamlead(OTHER_USER_ID)
    api.owners = async (projectId) =>
      projectId === PROJECT_FRANCH.id ? [{ id: OTHER_USER_ID, name: 'Франчайзі Вигаданий' }] : TEAM
    const { router } = await renderCard(api)
    await ownerButton('Олена Коваль')
    await router.navigate({
      to: '/p/$code/deals/$dealId',
      params: { code: 'franch', dealId: DEAL_ID },
    })
    const { items } = await openOwners('Франчайзі Вигаданий')
    expect(items).toEqual([
      ['Франчайзі Вигаданий', 'true'],
      ['Загальна черга', null],
    ])
  })
})

describe('ответственный передаёт свою сделку (тикет crm-pipedrive-look/78)', () => {
  const OUTSIDER = { id: 'user-7', name: 'Дарина Стороння' }

  /** Менеджер: `/v1/deals/owners` отдаёт только его, передать свою можно всем. */
  function manager(ownerId: string | null = USER_ID) {
    const api = teamlead(ownerId, 'manager')
    api.ownerList = [{ id: USER_ID, name: 'Власник' }]
    api.transferList = [...TEAM, OUTSIDER]
    return api
  }

  /** Как API: сделка с другим ответственным уходит из охвата — перечитать её нельзя. */
  function leavesScope(api: FakeDealCardApi) {
    const update = api.update.bind(api)
    api.update = async (...args) => {
      const changed = await update(...args)
      api.deals = api.deals.filter((deal) => deal.ownerId === USER_ID)
      return changed
    }
    return api
  }

  /**
   * Задачи, открытые раньше: список со счётчиком, календарь, сама задача, подпись её сделки и
   * «Фокус» организации. Открытые задачи сделки ушли с ней (тикет crm-pipedrive-look/85).
   */
  const TASK_CACHE = [
    projectQueryKey(PROJECT_ALPI.id, 'tasks', 'screen', {}),
    projectQueryKey(PROJECT_ALPI.id, 'tasks', 'calendar', {}),
    projectQueryKey(PROJECT_ALPI.id, 'tasks', 'task', 'task-1'),
    projectQueryKey(PROJECT_ALPI.id, 'task-link-name', 'deal', DEAL_ID),
    projectQueryKey(PROJECT_ALPI.id, 'timeline', 'organizations', 'organization-1', 'focus'),
  ]

  /** Контакты, чьи данные есть в кэше. */
  const cachedContacts = (queryClient: QueryClient) =>
    queryClient
      .getQueriesData({ queryKey: projectQueryKey(PROJECT_ALPI.id, 'contact') })
      .filter(([, data]) => data !== undefined)

  it('менеджер: в меню своей сделки — все действующие участники, без общей очереди', async () => {
    await renderCard(manager())
    await waitFor(async () => {
      const { menu, items } = await openOwners('Власник')
      fireEvent.keyDown(menu, { key: 'Escape' })
      expect(items).toEqual([
        ['Власник', 'true'],
        ['Богдана Вигадана', null],
        ['Олена Коваль', null],
        ['Дарина Стороння', null],
      ])
    })
  })

  it('менеджер: у чужой сделки и у сделки общей очереди меню нет, список участников не запрошен', async () => {
    for (const ownerId of [OTHER_USER_ID, null]) {
      const api = manager(ownerId)
      // Охват изменения «все» без «передачи сделок»: править можно, передать — нет.
      api.me.permissions.scopes.deals = { read: 'all', write: 'all' }
      const everyone = vi.spyOn(api, 'transferOwners')
      await renderCard(api)
      expect(screen.queryByRole('button', { name: /змінити відповідального/ })).toBeNull()
      expect(everyone).not.toHaveBeenCalled()
      cleanup()
    }
  })

  it('без права «угоди: змінювати» меню нет и у своей сделки', async () => {
    const api = manager()
    api.me.permissions.actions.deals = ['view']
    await renderCard(api)
    expect(screen.queryByRole('button', { name: /змінити відповідального/ })).toBeNull()
  })

  it('тимлид: свою — всем и в очередь, сделку подчинённого — только команде', async () => {
    const own = teamlead(USER_ID)
    own.transferList = [...TEAM, OUTSIDER]
    await renderCard(own)
    await waitFor(async () => {
      const { menu, items } = await openOwners('Власник')
      fireEvent.keyDown(menu, { key: 'Escape' })
      const labels = items.map(([label]) => label)
      expect(labels).toEqual([...TEAM.map((o) => o.name), OUTSIDER.name, 'Загальна черга'])
    })
    cleanup()
    const mates = teamlead(OTHER_USER_ID)
    mates.transferList = [...TEAM, OUTSIDER]
    await renderCard(mates)
    const { items } = await openOwners('Олена Коваль')
    expect(items.map(([label]) => label)).toEqual([...TEAM.map((o) => o.name), 'Загальна черга'])
  })

  it.each([
    [
      'uk',
      'Угоду передано',
      'Новий відповідальний — Дарина Стороння. Угода більше не входить до доступних вам, тому картку закрито.',
      'До угод',
    ],
    [
      'ru',
      'Сделка передана',
      'Новый ответственный — Дарина Стороння. Сделка больше не входит в доступные вам, поэтому карточка закрыта.',
      'К сделкам',
    ],
  ] as const)(
    'сделка ушла из охвата (%s): сообщение вместо карточки, без ошибки и данных в кэше',
    async (language, title, text, back) => {
      const api = leavesScope(manager())
      const { queryClient } = await renderCard(api, { language })
      await waitFor(() => expect(cachedContacts(queryClient)).toHaveLength(2))
      // Экраны, открытые раньше: «назад» не должно показать их прежние данные.
      const seen = [
        projectQueryKey(PROJECT_ALPI.id, 'lists', 'contacts', 'rows'),
        projectQueryKey(PROJECT_ALPI.id, 'contact-deals', 'contact-1'),
        projectQueryKey(PROJECT_ALPI.id, 'organization-deals', 'organization-1'),
        projectQueryKey(PROJECT_ALPI.id, 'timeline', 'contacts', 'contact-1', 'all'),
        ...TASK_CACHE,
      ]
      for (const queryKey of seen) queryClient.setQueryData(queryKey, 'прежние данные')
      fireEvent.click(await screen.findByRole('button', { name: /^Власник — / }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Дарина Стороння' }))
      const heading = await screen.findByRole('heading', { level: 1, name: title })
      expect(screen.getByText(text)).toBeTruthy()
      expect(document.activeElement).toBe(heading)
      await waitFor(() =>
        expect(
          queryClient.getQueryData(projectQueryKey(PROJECT_ALPI.id, 'deal', DEAL_ID)),
        ).toBeUndefined(),
      )
      // Контакты — и основной, и участники.
      expect(cachedContacts(queryClient)).toEqual([])
      expect(seen.filter((queryKey) => queryClient.getQueryData(queryKey) !== undefined)).toEqual(
        [],
      )
      expect(screen.getByRole('heading', { level: 1, name: title })).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(document.body.textContent).not.toContain('Ірина Мельник')
      fireEvent.click(screen.getByRole('link', { name: back }))
      await waitFor(() => expect(screen.queryByText(text)).toBeNull())
    },
  )

  it('после передачи перечитать не удалось: карточка открыта; следующий ответ 404 — то же сообщение', async () => {
    const api = leavesScope(manager())
    const read = api.deal.bind(api)
    const { queryClient } = await renderCard(api)
    api.deal = async () => {
      throw new TypeError('Failed to fetch')
    }
    fireEvent.click(await ownerButton('Власник'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Дарина Стороння' }))
    await waitFor(() =>
      expect(document.querySelector('.deal-card__owner-name')?.textContent).toBe('Інший менеджер'),
    )
    expect(screen.queryByRole('alert')).toBeNull()
    api.deal = read
    await queryClient.invalidateQueries({
      queryKey: projectQueryKey(PROJECT_ALPI.id, 'deal', DEAL_ID),
    })
    expect(await screen.findByRole('heading', { level: 1, name: 'Угоду передано' })).toBeTruthy()
    expect(document.body.textContent).not.toContain('Ірина Мельник')
    await waitFor(() =>
      expect(
        queryClient.getQueryData(projectQueryKey(PROJECT_ALPI.id, 'deal', DEAL_ID)),
      ).toBeUndefined(),
    )
    expect(cachedContacts(queryClient)).toEqual([])
    expect(screen.getByRole('heading', { level: 1, name: 'Угоду передано' })).toBeTruthy()
  })

  /** Передана, но перечитать сделку не удалось: карточка открыта. Возвращает чтение сделки. */
  async function handOverUnread(api: FakeDealCardApi) {
    const read = api.deal.bind(api)
    const { queryClient } = await renderCard(api)
    api.deal = async () => {
      throw new TypeError('Failed to fetch')
    }
    fireEvent.click(await ownerButton('Власник'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Дарина Стороння' }))
    await waitFor(() =>
      expect(document.querySelector('.deal-card__owner-name')?.textContent).toBe('Інший менеджер'),
    )
    api.deal = read
    return () =>
      queryClient.invalidateQueries({
        queryKey: projectQueryKey(PROJECT_ALPI.id, 'deal', DEAL_ID),
      })
  }

  it('перечитать не удалось, потом сделка прочитана: следующий 404 — уже не «передано»', async () => {
    const api = manager()
    const reread = await handOverUnread(api)
    // Сделка видна и после передачи; потом она исчезла по другой причине.
    await reread()
    api.deals = []
    await reread()
    expect(await screen.findByRole('heading', { level: 1, name: 'Немає доступу' })).toBeTruthy()
    expect(screen.queryByText('Угоду передано')).toBeNull()
  })

  const MERGED = {
    merged_into_id: '00000000-0000-4000-9200-000000000002',
    merge_id: null,
    undo_until: null,
  }

  it('перечитать не удалось, потом сделку слили: сообщение о слиянии, а не о передаче', async () => {
    const api = manager()
    const reread = await handOverUnread(api)
    api.mergedInto[DEAL_ID] = MERGED
    await reread()
    expect(await screen.findByText("Цю угоду об'єднано з іншою:")).toBeTruthy()
    expect(screen.queryByText('Угоду передано')).toBeNull()
  })

  it('сделку слили сразу после передачи: сообщение о слиянии, а не о передаче', async () => {
    const api = manager()
    const update = api.update.bind(api)
    api.update = async (...args) => {
      const changed = await update(...args)
      api.mergedInto[DEAL_ID] = MERGED
      return changed
    }
    await renderCard(api)
    fireEvent.click(await ownerButton('Власник'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Дарина Стороння' }))
    expect(await screen.findByText("Цю угоду об'єднано з іншою:")).toBeTruthy()
    expect(screen.queryByText('Угоду передано')).toBeNull()
  })

  it('действие закончилось, лента и сделка больше не запрашиваются: 404 на них не приходит', async () => {
    const api = leavesScope(manager())
    const read = vi.spyOn(api, 'deal')
    const { items } = await renderCard(api)
    const before = read.mock.calls.length
    items.mockClear()
    fireEvent.click(await ownerButton('Власник'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Дарина Стороння' }))
    await screen.findByRole('heading', { level: 1, name: 'Угоду передано' })
    await new Promise((done) => setTimeout(done, 50))
    // Одно перечитывание — проверка, видна ли ещё сделка.
    expect(read.mock.calls.length - before).toBe(1)
    expect(items).not.toHaveBeenCalled()
  })

  it('сделка осталась в охвате — карточка с новым ответственным, прежних задач в кэше нет', async () => {
    const { queryClient, focus } = await renderCard(manager())
    for (const queryKey of TASK_CACHE) queryClient.setQueryData(queryKey, 'прежние данные')
    await waitFor(() => expect(focus).toHaveBeenCalled())
    focus.mockClear()
    fireEvent.click(await ownerButton('Власник'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Олена Коваль' }))
    await waitFor(() =>
      expect(document.querySelector('.deal-card__owner-name')?.textContent).toBe('Інший менеджер'),
    )
    expect(screen.queryByText('Угоду передано')).toBeNull()
    await waitFor(() =>
      expect(
        TASK_CACHE.filter((queryKey) => queryClient.getQueryData(queryKey) !== undefined),
      ).toEqual([]),
    )
    // «Фокус» открытой карточки перечитан: задачи в нём — уже нового ответственного.
    expect(focus).toHaveBeenCalled()
  })

  it('сделку уже передали другому: отказ — под шапкой, сообщения о передаче нет', async () => {
    const api = manager()
    api.update = async () => {
      throw new DealCardApiError(404, 'DEAL_NOT_FOUND')
    }
    await renderCard(api)
    fireEvent.click(await ownerButton('Власник'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Олена Коваль' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Угоду не знайдено.')
    expect(screen.queryByText('Угоду передано')).toBeNull()
  })
})

describe('ответственный сделки с правом «користувачі і ролі»', () => {
  it('администратор: имена — из `/members`, вместе с отключёнными; отключённому не передать', async () => {
    const api = teamlead(GONE_USER_ID, 'admin')
    api.memberList = [...TEAM, { id: GONE_USER_ID, name: 'Колишня Учасниця' }].map((person) =>
      memberOf(person, person.id === GONE_USER_ID),
    )
    const { members, ownerName } = await renderCard(api)
    const { items } = await openOwners('Колишня Учасниця')
    expect(items).toEqual([
      ['Власник', null],
      ['Богдана Вигадана', null],
      ['Олена Коваль', null],
      ['Колишня Учасниця', 'true'],
      ['Загальна черга', null],
    ])
    expect(members).toHaveBeenCalled()
    expect(ownerName).not.toHaveBeenCalled()
  })

  it('охват сделок «команда»: участник вне охвата виден в `/members`, но передать ему нельзя', async () => {
    const api = teamlead(OTHER_USER_ID)
    api.me.permissions.actions.users_roles = ['view']
    api.memberList = [...TEAM, { id: 'user-5', name: 'Чужа Вигадана' }].map((person) =>
      memberOf(person),
    )
    const { members } = await renderCard(api)
    await waitFor(() => expect(members).toHaveBeenCalled())
    const { items } = await openOwners('Олена Коваль')
    expect(items.map(([label]) => label)).toEqual([
      'Власник',
      'Богдана Вигадана',
      'Олена Коваль',
      'Загальна черга',
    ])
  })
})

describe('поле «користувач» и его история без права «користувачі і ролі»', () => {
  it('имена в поле, в «Заповніть» и в ленте — без запроса `/members`', async () => {
    const group = fieldGroup({ nameUk: 'Супровід' })
    const fields = fakeCustomFieldsApi({
      members: null,
      groups: [group],
      fields: [
        fieldDef({ groupId: group.id, code: 'curator', nameUk: 'Куратор', type: 'user' }),
        fieldDef({
          groupId: group.id,
          code: 'mentor',
          nameUk: 'Наставник',
          type: 'user',
          isImportant: true,
        }),
      ],
    })
    fields.ownerList = TEAM
    const api = teamlead(USER_ID)
    for (const deal of api.deals) deal.custom = { curator: OTHER_USER_ID }
    const { members, fieldMembers } = await renderCard(api, {
      fields,
      items: [
        {
          kind: 'change',
          id: '00000000-0000-4000-9300-200000000001',
          occurredAt: '2026-11-02T10:00:00.000Z',
          actorId: USER_ID,
          actorName: 'Власник',
          change: { field: 'custom.curator', before: THIRD_USER_ID, after: OTHER_USER_ID },
        },
      ],
    })
    const block = await screen.findByRole('region', { name: 'Супровід' })
    expect(await within(block).findByText('Олена Коваль')).toBeTruthy()
    const history = await screen.findByRole('list', { name: 'Історія' })
    await waitFor(() =>
      expect(history.textContent).toContain('Куратор: Богдана Вигадана → Олена Коваль'),
    )
    expect(members).not.toHaveBeenCalled()
    expect(fieldMembers).not.toHaveBeenCalled()
  })
})

describe('запросы имён и кандидатов', () => {
  /** fetch, который запоминает пути и отдаёт одну и ту же строку списка. */
  function recording(rows: unknown[]) {
    const urls: URL[] = []
    const fetchImpl = (async (input: string) => {
      urls.push(new URL(input, 'http://localhost'))
      return Response.json(input.includes('/owners') ? TEAM : { data: rows, next_cursor: null })
    }) as unknown as typeof fetch
    return { urls, fetchImpl }
  }

  it('карточка сделки: кандидаты — путь ячейки списка, имя — строка списка сделок', async () => {
    const { urls, fetchImpl } = recording([{ ownerName: 'Олена Коваль' }])
    const api = createDealCardApi(fetchImpl)
    expect(await api.owners(PROJECT_ALPI.id)).toEqual(TEAM)
    expect(await api.ownerName(PROJECT_ALPI.id, OTHER_USER_ID)).toBe('Олена Коваль')
    // Кому передать свою сделку — отдельный список, фильтры его не берут.
    expect(await api.transferOwners(PROJECT_ALPI.id)).toEqual(TEAM)
    expect(`${urls[2]?.pathname}${urls[2]?.search}`).toBe('/api/v1/deals/owners?for=write')
    expect(urls[0]?.pathname).toBe('/api/v1/deals/owners')
    expect(urls[1]?.pathname).toBe('/api/v1/deals')
    // Любой статус и архив: карточка открывает и закрытые, и архивные сделки.
    expect(Object.fromEntries(urls[1]?.searchParams ?? [])).toEqual({
      owner: OTHER_USER_ID,
      status: 'any',
      archived: 'any',
      limit: '1',
    })
  })

  it('контакт и организация: имя — строка своего списка с условием по владельцу', async () => {
    const { urls, fetchImpl } = recording([])
    const api = createCustomFieldsApi(fetchImpl)
    expect(await api.owners(PROJECT_ALPI.id)).toEqual(TEAM)
    // Строки нет — имени нет.
    expect(await api.ownerName(PROJECT_ALPI.id, 'contact', OTHER_USER_ID)).toBeNull()
    expect(await api.ownerName(PROJECT_ALPI.id, 'organization', OTHER_USER_ID)).toBeNull()
    expect(urls.map((url) => url.pathname)).toEqual([
      '/api/v1/deals/owners',
      '/api/v1/contacts/list',
      '/api/v1/organizations/list',
    ])
    const filter = { and: [{ field: 'owner', op: 'eq', value: OTHER_USER_ID }] }
    for (const [url, entity] of [
      [urls[1], 'contacts'],
      [urls[2], 'organizations'],
    ] as const) {
      expect(url?.searchParams.get('limit')).toBe('1')
      const sent = JSON.parse(url?.searchParams.get('filter') ?? 'null')
      expect(sent).toEqual(filter)
      // Условие принимает та же проверка, что и сервер.
      expect(parseFilter(entity, sent, []).ok).toBe(true)
    }
  })
})
