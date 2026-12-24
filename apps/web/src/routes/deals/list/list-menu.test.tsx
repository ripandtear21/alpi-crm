import {
  fullPermissions,
  ROLE_TEMPLATES,
  type RolePermissions,
  type RoleTemplateKey,
} from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeFilter } from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeHistoryApi } from '../../settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../../settings/history/history-api.tsx'
import { fakeDealsApi } from '../fake-deals-api.ts'
import {
  type FakeListsApi,
  fakeContactRow,
  fakeDealRow,
  fakeListsApi,
  fakeOrganizationRow,
  LIST_COLLEAGUE,
  LIST_PIPELINE,
  LIST_TEAM,
} from './fake-lists-api.ts'

// Меню «Фільтр» в списках сделок, контактов и организаций (тикет crm-filters/08): выбор меню,
// воронка, быстрые условия и счётчик; выбор в адресе и в памяти браузера; «все по фильтру» —
// весь выбор одним деревом; удалённый фильтр в адресе. Настоящее дерево маршрутов, подставные
// API; имена вымышленные.

type AppRouter = ReturnType<typeof createAppRouter>

async function renderAt(path: string, api: FakeListsApi, onRouter?: (router: AppRouter) => void) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: api,
    deals: fakeDealsApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={fakeHistoryApi()}>
          <RouterProvider router={router} />
        </HistoryApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  onRouter?.(router)
  await screen.findByRole('heading', { level: 1 })
  return api
}

const table = () => screen.findByRole('table', { name: /за фільтром/ })

/** Названия строк (первая ячейка после флажка выбора; у контактов флажка нет). */
async function titles(column = 1): Promise<string[]> {
  const rows = within(await table())
    .getAllByRole('row')
    .slice(1)
  return rows.map((row) => within(row).getAllByRole('cell')[column]?.textContent ?? '')
}

/** Выбрать пункт меню «Фільтр» на вкладке `tab`. */
async function choose(tab: 'Обране' | 'Власники' | 'Фільтри', name: string) {
  fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
  const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
  fireEvent.click(within(popup).getByRole('tab', { name: tab }))
  fireEvent.click(await within(popup).findByRole('menuitemradio', { name }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Фільтр' })).toBeNull())
}

const ALL_LOST = () =>
  fakeFilter({
    name: 'Усі програні',
    visibility: 'project',
    ownerId: LIST_COLLEAGUE.id,
    canEdit: false,
    conditions: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
  })

function dealsApi() {
  const api = fakeListsApi({
    deals: [
      fakeDealRow({ title: 'Відкрита моя' }),
      fakeDealRow({ title: 'Виграна моя', status: 'won' }),
      fakeDealRow({ title: 'Програна моя', status: 'lost' }),
      fakeDealRow({
        title: 'Програна колеги',
        status: 'lost',
        ownerId: LIST_COLLEAGUE.id,
        ownerName: LIST_COLLEAGUE.name,
      }),
    ],
  })
  const lost = ALL_LOST()
  api.menu.saved.push(lost)
  return { api, lost }
}

/** Записи выбора списка в памяти браузера. */
const storedSelections = () =>
  Object.keys(window.localStorage).filter((key) => key.startsWith('alpi.list.filter.'))

afterEach(() => {
  window.localStorage.clear()
})

describe('список сделок: меню «Фільтр»', () => {
  it('по умолчанию открытые (тикет crm-pipedrive-look/37); «Усі програні» — только проигранные; счётчик равен числу строк; команда — сделки её участников', async () => {
    const { api, lost } = dealsApi()
    await renderAt('/p/alpi/deals/list', api)
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита моя']))
    expect(screen.getByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    expect(await screen.findByText('1 угода', { selector: '.list-count' })).toBeTruthy()
    // Старых кнопок нет: «Фільтр (N)» и «Збережені фільтри» заменило меню.
    expect(screen.queryByRole('button', { name: 'Збережені фільтри' })).toBeNull()

    await choose('Фільтри', 'Усі програні')
    await waitFor(async () =>
      expect((await titles()).sort()).toEqual(['Програна колеги', 'Програна моя']),
    )
    expect(await screen.findByText('2 угоди', { selector: '.list-count' })).toBeTruthy()
    expect(api.calls.filter((c) => c.method === 'page').at(-1)?.value).toMatchObject({
      filterId: lost.id,
      filter: { and: [] },
    })

    // У команды только проигранная сделка: она — с «Показати закриті угоди».
    fireEvent.click(screen.getByRole('button', { name: 'Показати закриті угоди' }))
    await choose('Власники', 'Франч')
    await waitFor(async () => expect(await titles()).toEqual(['Програна колеги']))
    expect(await screen.findByText('1 угода', { selector: '.list-count' })).toBeTruthy()
    const last = api.calls.filter((c) => c.method === 'page').at(-1)?.value as {
      filterId?: string
    }
    expect(last).toMatchObject({
      filter: { and: [{ field: 'owner', op: 'in_team', value: LIST_TEAM }] },
      closed: true,
    })
    expect(last.filterId).toBeUndefined()
  }, 15_000)

  it('выбор воронки: «Усі воронки» или одна — условие выдачи', async () => {
    const { api } = dealsApi()
    await renderAt('/p/alpi/deals/list', api)
    const select = await screen.findByRole('combobox', { name: 'Воронка' })
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Усі воронки', 'ALPI'])
    fireEvent.change(select, { target: { value: LIST_PIPELINE } })
    await waitFor(() =>
      expect(api.calls.filter((c) => c.method === 'page').at(-1)?.value).toMatchObject({
        filter: { and: [{ field: 'pipeline', op: 'eq', value: LIST_PIPELINE }] },
      }),
    )
  })

  it('выбор меню — в адресе без новой записи истории и в памяти браузера; адрес без параметров открывает последний выбор', async () => {
    const { api, lost } = dealsApi()
    let router: AppRouter | undefined
    await renderAt('/p/alpi/deals/list', api, (r) => {
      router = r
    })
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита моя']))
    const entries = router?.history.length
    await choose('Фільтри', 'Усі програні')
    fireEvent.change(await screen.findByRole('combobox', { name: 'Воронка' }), {
      target: { value: LIST_PIPELINE },
    })
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({
        filter_id: lost.id,
        pipeline: LIST_PIPELINE,
      }),
    )
    expect(router?.history.length).toBe(entries)

    // Вид «Воронка» переключателя (тикет crm-pipedrive-look/12) несёт тот же выбор.
    const link = await screen.findByRole('link', { name: 'Воронка' })
    const href = new URL(link.getAttribute('href') ?? '', 'http://x')
    expect(href.searchParams.get('filter_id')).toBe(lost.id)
    expect(href.searchParams.get('pipeline')).toBe(LIST_PIPELINE)

    // Возврат из карточки сделки «назад» — тот же выбор.
    await router?.navigate({ to: '/p/$code/deals/$dealId', params: { code: 'alpi', dealId: 'd1' } })
    router?.history.back()
    expect(await screen.findByRole('button', { name: 'Фільтр: Усі програні' })).toBeTruthy()
    await waitFor(async () =>
      expect((await titles()).sort()).toEqual(['Програна колеги', 'Програна моя']),
    )

    // Переход по «Угоди → список» без параметров — выбор из памяти браузера.
    await router?.navigate({ to: '/p/$code/deals/list', params: { code: 'alpi' }, search: {} })
    expect(await screen.findByRole('button', { name: 'Фільтр: Усі програні' })).toBeTruthy()
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({
        filter_id: lost.id,
        pipeline: LIST_PIPELINE,
      }),
    )
  }, 15_000)

  it('команда и быстрое условие из адреса восстанавливаются', async () => {
    const { api } = dealsApi()
    const quick = [{ field: 'status', op: 'eq', value: 'lost' }]
    await renderAt(
      `/p/alpi/deals/list?team=${LIST_TEAM}&q=${encodeURIComponent(JSON.stringify(quick))}`,
      api,
    )
    expect(await screen.findByRole('button', { name: 'Фільтр: Франч' })).toBeTruthy()
    await waitFor(async () => expect(await titles()).toEqual(['Програна колеги']))
    expect(
      within(screen.getByRole('group', { name: 'Швидкі умови' })).getByLabelText('Поле'),
    ).toBeTruthy()
  })

  it('удалённый фильтр в адресе — «Усі угоди» с сообщением, без ошибки', async () => {
    const { api } = dealsApi()
    let router: AppRouter | undefined
    await renderAt(
      '/p/alpi/deals/list?filter_id=00000000-0000-4000-9700-00000000dead',
      api,
      (r) => {
        router = r
      },
    )
    expect(
      await screen.findByText(
        'Фільтр більше недоступний: його видалили або приховали. Показано «Усі угоди».',
      ),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита моя']))
    expect(screen.queryByText('Не вдалося завантажити список. Оновіть сторінку.')).toBeNull()
    await waitFor(() => expect(router?.state.location.search).toEqual({}))
    // Память браузера тоже очищена: следующий заход без адреса не вернёт удалённый фильтр.
    expect(storedSelections()).toEqual([])
  })

  it('«все по фильтру»: сохранённый фильтр, команда и воронка — одно дерево, сделки — ровно счётчика; пустое быстрое условие не уходит', async () => {
    const { api, lost } = dealsApi()
    // Сделок фильтра больше, чем строк на странице: на странице одна из двух. Открытая сделка
    // коллеги подходит под команду, но не под фильтр: потеря условий фильтра её бы захватила.
    api.pageSize = 1
    api.rows.deals.push(
      fakeDealRow({
        title: 'Ще програна колеги',
        status: 'lost',
        ownerId: LIST_COLLEAGUE.id,
        ownerName: LIST_COLLEAGUE.name,
      }),
      fakeDealRow({
        title: 'Відкрита колеги',
        ownerId: LIST_COLLEAGUE.id,
        ownerName: LIST_COLLEAGUE.name,
      }),
    )
    const team = { field: 'owner', op: 'in_team', value: LIST_TEAM }
    await renderAt(
      `/p/alpi/deals/list?filter_id=${lost.id}&pipeline=${LIST_PIPELINE}&q=${encodeURIComponent(JSON.stringify([team]))}`,
      api,
    )
    expect(await screen.findByText('2 угоди', { selector: '.list-count' })).toBeTruthy()
    // Пустое быстрое условие: строка добавлена, значение не заполнено.
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Швидкі умови' })).getByRole('button', {
        name: 'Додати умову',
      }),
    )

    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Вибрати всі 2 за фільтром' }))
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    await within(dialog).findByText('Готово: оброблено 2, з помилкою 0.', {}, { timeout: 5000 })

    const started = api.calls.find((c) => c.method === 'startBulk')?.value as {
      selection: { filter: unknown }
    }
    expect(started.selection).toEqual({
      filter: {
        and: [
          { field: 'pipeline', op: 'eq', value: LIST_PIPELINE },
          { field: 'status', op: 'eq', value: 'lost' },
          team,
        ],
      },
    })
    expect(
      api.rows.deals
        .filter((d) => d.archivedAt !== null)
        .map((d) => d.title)
        .sort(),
    ).toEqual(['Програна колеги', 'Ще програна колеги'])
  }, 15_000)

  it('«+ Новий фільтр» → «Застосувати»: незбережений фільтр в адресе; «Зберегти» — новый фильтр выбран', async () => {
    const { api } = dealsApi()
    let router: AppRouter | undefined
    await renderAt('/p/alpi/deals/list', api, (r) => {
      router = r
    })
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита моя']))
    fireEvent.click(screen.getByRole('button', { name: 'Фільтр: Усі угоди' }))
    fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
    const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))

    await waitFor(async () => expect(await titles()).toEqual(['Виграна моя']))
    const won = { and: [{ field: 'status', op: 'eq', value: 'won' }] }
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({ filter: JSON.stringify(won) }),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Незбережений фільтр (1)' }))
    const again = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    // Название — прямо в окне; «Зберегти» окна сохраняет новый фильтр.
    fireEvent.change(within(again).getByLabelText('Назва фільтра'), {
      target: { value: 'Виграні' },
    })
    fireEvent.click(within(again).getByRole('button', { name: 'Зберегти' }))
    expect(await screen.findByRole('button', { name: 'Фільтр: Виграні' })).toBeTruthy()
    const created = api.menu.saved.find((f) => f.name === 'Виграні')
    expect(created?.conditions).toEqual(won)
    await waitFor(() => expect(router?.state.location.search).toEqual({ filter_id: created?.id }))
    expect(screen.queryByRole('button', { name: /Незбережений фільтр/ })).toBeNull()
  }, 15_000)

  it('«Фільтр «…» збережено.» исчезает через 5 секунд и при выборе другого пункта меню (crm-filters/38)', async () => {
    // Часы идут сами (запросы подставного API), `advanceTimersByTime` — перемотка до 5 секунд.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { api } = dealsApi()
      await renderAt('/p/alpi/deals/list', api)
      await waitFor(async () => expect(await titles()).toEqual(['Відкрита моя']))
      async function saveNew(name: string) {
        fireEvent.click(screen.getByRole('button', { name: /^Фільтр: / }))
        fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
        const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
        fireEvent.click(
          within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
        )
        fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
        fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
        fireEvent.change(within(panel).getByLabelText('Назва фільтра'), {
          target: { value: name },
        })
        fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
        return screen.findByText(`Фільтр «${name}» збережено.`)
      }

      expect((await saveNew('Виграні')).getAttribute('role')).toBe('status')
      act(() => vi.advanceTimersByTime(4_000))
      expect(screen.queryByText('Фільтр «Виграні» збережено.')).not.toBeNull()
      act(() => vi.advanceTimersByTime(1_000))
      expect(screen.queryByText('Фільтр «Виграні» збережено.')).toBeNull()

      await saveNew('Виграні 2')
      await choose('Фільтри', 'Усі програні')
      expect(screen.queryByText('Фільтр «Виграні 2» збережено.')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  }, 20_000)
  it('«Застосувати» в редакторе сохранённого фильтра (карандаш): меню — «Усі угоди», незбережений фильтр — все условия отредактированного', async () => {
    const { api } = dealsApi()
    const mine = fakeFilter({
      name: 'Мої програні',
      conditions: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
    })
    api.menu.saved.push(mine)
    let router: AppRouter | undefined
    await renderAt(`/p/alpi/deals/list?filter_id=${mine.id}`, api, (r) => {
      router = r
    })
    expect(await screen.findByRole('button', { name: 'Фільтр: Мої програні' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Фільтр: Мої програні' }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('tab', { name: 'Фільтри' }))
    fireEvent.click(await within(popup).findByRole('menuitem', { name: 'Змінити «Мої програні»' }))
    const panel = await screen.findByRole('dialog', { name: 'Редагувати фільтр «Мої програні»' })
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getAllByLabelText('Поле').at(-1) as HTMLElement, {
      target: { value: 'owner' },
    })
    fireEvent.change(within(panel).getAllByLabelText('Значення').at(-1) as HTMLElement, {
      target: { value: LIST_COLLEAGUE.id },
    })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))

    expect(await screen.findByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Незбережений фільтр (2)' })).toBeTruthy()
    await waitFor(async () => expect(await titles()).toEqual(['Програна колеги']))
    const edited = {
      and: [
        { field: 'status', op: 'eq', value: 'lost' },
        { field: 'owner', op: 'eq', value: LIST_COLLEAGUE.id },
      ],
    }
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({ filter: JSON.stringify(edited) }),
    )
    const last = api.calls.filter((c) => c.method === 'page').at(-1)?.value as {
      filterId?: string
    }
    expect(last.filterId).toBeUndefined()
    // Сам фильтр не изменился: «Застосувати» не сохраняет.
    expect(mine.conditions).toEqual({ and: [{ field: 'status', op: 'eq', value: 'lost' }] })
  })

  it('выбор пункта меню снимает незбережений фильтр', async () => {
    const { api, lost } = dealsApi()
    let router: AppRouter | undefined
    const won = { and: [{ field: 'status', op: 'eq', value: 'won' }] }
    await renderAt(
      `/p/alpi/deals/list?filter=${encodeURIComponent(JSON.stringify(won))}`,
      api,
      (r) => {
        router = r
      },
    )
    expect(await screen.findByRole('button', { name: 'Незбережений фільтр (1)' })).toBeTruthy()
    await waitFor(async () => expect(await titles()).toEqual(['Виграна моя']))

    await choose('Фільтри', 'Усі програні')
    expect(screen.queryByRole('button', { name: /Незбережений фільтр/ })).toBeNull()
    await waitFor(async () =>
      expect((await titles()).sort()).toEqual(['Програна колеги', 'Програна моя']),
    )
    await waitFor(() => expect(router?.state.location.search).toEqual({ filter_id: lost.id }))

    // Команда — тоже пункт меню: незбережений фильтр снимается и при её выборе.
    cleanup()
    await renderAt(
      `/p/alpi/deals/list?filter=${encodeURIComponent(JSON.stringify(won))}`,
      dealsApi().api,
      (r) => {
        router = r
      },
    )
    await screen.findByRole('button', { name: 'Незбережений фільтр (1)' })
    await choose('Власники', 'Франч')
    expect(screen.queryByRole('button', { name: /Незбережений фільтр/ })).toBeNull()
    await waitFor(() => expect(router?.state.location.search).toEqual({ team: LIST_TEAM }))
  }, 15_000)
})

describe('список сделок: «Видимість» окна фильтра по своей команде (crm-filters/31)', () => {
  /** Права роли-шаблона проекта. */
  const role = (key: RoleTemplateKey): RolePermissions => {
    const found = ROLE_TEMPLATES.find((item) => item.key === key)
    if (!found) throw new Error(`нет шаблона ${key}`)
    return structuredClone(found.permissions)
  }

  /** Варианты «Видимість» окна нового фильтра. */
  async function newFilterVisibilities(api: FakeListsApi): Promise<(string | null)[]> {
    await renderAt('/p/alpi/deals/list', api)
    fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
    const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
    return within(within(panel).getByLabelText('Видимість'))
      .getAllByRole('option')
      .map((o) => o.textContent)
  }

  it('тимлид со своей командой — «Команда»; с «общими фильтрами» без команды — нет; менеджер без права — только «Особистий»', async () => {
    const teamlead = fakeListsApi({ deals: [fakeDealRow()] }, role('teamlead'))
    expect(await newFilterVisibilities(teamlead)).toEqual(['Особистий', 'Команда'])
    cleanup()

    const noTeam = fakeListsApi({ deals: [fakeDealRow()] }, role('teamlead'))
    noTeam.teams = []
    expect(await newFilterVisibilities(noTeam)).toEqual(['Особистий'])
    cleanup()

    const manager = fakeListsApi({ deals: [fakeDealRow()] }, role('manager'))
    expect(await newFilterVisibilities(manager)).toEqual(['Особистий'])
  }, 20_000)

  it('своих команд две — в выборе обе по названию (тикет crm-build/30)', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow()] }, role('teamlead'))
    api.teams.push({ id: 'team-2', name: 'Південь' })
    expect(await newFilterVisibilities(api)).toEqual([
      'Особистий',
      'Команда «Франч»',
      'Команда «Південь»',
    ])
  }, 20_000)

  it('роль со всеми правами, но не администратор — «Загальний фільтр» нет; администратор — есть (crm-filters/42)', async () => {
    const member = fakeListsApi({ deals: [fakeDealRow()] }, fullPermissions())
    expect(member.isAdmin).toBe(false)
    expect(await newFilterVisibilities(member)).toEqual(['Особистий', 'Команда'])
    cleanup()

    const admin = fakeListsApi({ deals: [fakeDealRow()] })
    expect(admin.isAdmin).toBe(true)
    expect(await newFilterVisibilities(admin)).toEqual(['Особистий', 'Команда', 'Загальний фільтр'])
  }, 20_000)

  it('тимлид сохраняет стартовый фильтр проекта из редактора без ошибки: видимость прежняя, название и условия новые', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow()] }, role('teamlead'))
    // Как сервер после crm-filters/31: тимлид задаёт только «Особистий» и «Команда»;
    // прежняя видимость «Загальний фільтр» в PATCH — не смена.
    api.menu.visibilities = ['personal', 'team']
    const starter = fakeFilter({
      name: 'Усі відкриті без задач',
      visibility: 'project',
      ownerId: null,
      canEdit: true,
    })
    api.menu.saved.push(starter)
    await renderAt(`/p/alpi/deals/list?filter_id=${starter.id}`, api)
    fireEvent.click(await screen.findByRole('button', { name: 'Фільтр: Усі відкриті без задач' }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('tab', { name: 'Фільтри' }))
    fireEvent.click(
      await within(popup).findByRole('menuitem', { name: 'Змінити «Усі відкриті без задач»' }),
    )
    const panel = await screen.findByRole('dialog', {
      name: 'Редагувати фільтр «Усі відкриті без задач»',
    })
    // Видимость — прямо в окне: прежняя «Загальний фільтр».
    const visibility = within(panel).getByLabelText('Видимість') as HTMLSelectElement
    expect(visibility.value).toBe('project')
    expect(
      within(visibility)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Особистий', 'Команда', 'Загальний фільтр'])
    fireEvent.change(within(panel).getByLabelText('Назва фільтра'), {
      target: { value: 'Відкриті без задач' },
    })
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))

    expect(await screen.findByRole('button', { name: 'Фільтр: Відкриті без задач' })).toBeTruthy()
    expect(screen.queryByText('Не вдалося зберегти фільтр.')).toBeNull()
    const patch = api.menu.calls.find((c) => c.method === 'PATCH')
    expect(patch).toMatchObject({
      path: `/filters/${starter.id}`,
      body: { name: 'Відкриті без задач', visibility: 'project' },
    })
    expect(api.menu.saved.find((f) => f.id === starter.id)).toMatchObject({
      name: 'Відкриті без задач',
      visibility: 'project',
    })
  }, 15_000)

  it('подставной API как сервер: смена видимости на недоступную — 403 PERMISSION_DENIED, фильтр прежний', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow()] }, role('teamlead'))
    api.menu.visibilities = ['personal', 'team']
    const ofTeam = fakeFilter({ name: 'Команда Франч', visibility: 'team', teamId: LIST_TEAM })
    api.menu.saved.push(ofTeam)
    await expect(
      api.menu.updateFilter('project-1', ofTeam.id, { visibility: 'project' }),
    ).rejects.toMatchObject({ status: 403, code: 'PERMISSION_DENIED' })
    expect(ofTeam.visibility).toBe('team')
  })
})

describe('списки контактов и организаций: меню «Фільтр»', () => {
  it('контакты: меню без «Власники» и без воронки; фильтр контактов меняет строки', async () => {
    const api = fakeListsApi({
      contacts: [
        fakeContactRow({ firstName: 'Анна', lastName: 'Українська', language: 'uk' }),
        fakeContactRow({ firstName: 'Борис', lastName: 'Російський', language: 'ru' }),
      ],
    })
    const uk = fakeFilter({
      type: 'contacts',
      name: 'Українською',
      conditions: { and: [{ field: 'language', op: 'eq', value: 'uk' }] },
    })
    api.menu.saved.push(uk)
    await renderAt('/p/alpi/contacts', api)
    await waitFor(async () => expect(await titles(0)).toHaveLength(2))
    expect(screen.queryByRole('combobox', { name: 'Воронка' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Фільтр: Усі контакти' }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    expect(
      within(popup)
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['Обране', 'Фільтри'])
    fireEvent.click(within(popup).getByRole('tab', { name: 'Фільтри' }))
    fireEvent.click(await within(popup).findByRole('menuitemradio', { name: 'Українською' }))
    await waitFor(async () => expect(await titles(0)).toEqual(['Анна Українська']))
    expect(api.calls.filter((c) => c.method === 'page').at(-1)).toMatchObject({
      entity: 'contacts',
      value: { filterId: uk.id },
    })
    expect(await screen.findByText('Знайдено: 1')).toBeTruthy()
  })

  it('организации: меню без «Власники», «Усі організації»', async () => {
    await renderAt(
      '/p/alpi/organizations',
      fakeListsApi({ organizations: [fakeOrganizationRow()] }),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Фільтр: Усі організації' }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    expect(within(popup).queryByRole('tab', { name: 'Власники' })).toBeNull()
  })
})
