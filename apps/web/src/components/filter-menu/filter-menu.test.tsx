import type { SavedFilterResponse, SavedFilterType } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from './axe.ts'
import {
  type FakeFilterMenuApi,
  fakeFilter,
  fakeFilterMenuApi,
  MENU_COLLEAGUE,
  MENU_ME,
  MENU_OWNERS,
  MENU_TEAM,
  MENU_TEAM_ALPI,
} from './fake-filter-menu-api.ts'
import { FilterMenu } from './filter-menu.tsx'
import { createFilterMenuApi, type OwnerDirectory } from './filter-menu-api.ts'
import type { FilterSelection } from './selection.ts'

// Меню «Фільтр» (тикет crm-filters/07): поиск, «Обране», «Власники», «Фільтри», звёздочка,
// булавка, один выбор, клавиатура и axe. Подставной API в памяти; имена вымышленные.
// Стартовые фильтры проекта — обычные общие (решение владельца 2026-12-04): «Усі програні»
// здесь — общий фильтр коллеги, который менять нельзя (`canEdit: false`).

const LOST = fakeFilter({
  name: 'Усі програні',
  visibility: 'project',
  ownerId: 'user-2',
  canEdit: false,
})
const HOT = fakeFilter({ name: 'Гарячі ліди', visibility: 'team' })
const BIG = fakeFilter({ name: 'Великі угоди', visibility: 'project', unavailableConditions: 1 })

function setup({
  filters = [HOT, BIG, LOST],
  type = 'deals',
  owners = MENU_OWNERS,
  initial = { kind: 'all' },
}: {
  filters?: SavedFilterResponse[]
  type?: SavedFilterType
  owners?: OwnerDirectory | null
  initial?: FilterSelection
} = {}) {
  const api: FakeFilterMenuApi = fakeFilterMenuApi(filters, owners ?? MENU_OWNERS)
  const selections: FilterSelection[] = []
  const onCreate = vi.fn()
  const onEdit = vi.fn()
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <Harness
          api={api}
          type={type}
          owners={owners}
          initial={initial}
          selections={selections}
          onCreate={onCreate}
          onEdit={onEdit}
        />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { api, selections, onCreate, onEdit, user: userEvent.setup() }
}

/** Меню с выбором в состоянии, как у экрана; каждый выбор пишется в `selections`. */
function Harness({
  api,
  type,
  owners,
  initial,
  selections,
  onCreate,
  onEdit,
}: {
  api: FakeFilterMenuApi
  type: SavedFilterType
  owners: OwnerDirectory | null
  initial: FilterSelection
  selections: FilterSelection[]
  onCreate: () => void
  onEdit: (filter: SavedFilterResponse) => void
}) {
  const [selection, setSelection] = useState<FilterSelection>(initial)
  return (
    <FilterMenu
      api={api}
      projectId="project-1"
      type={type}
      selection={selection}
      onSelect={(next) => {
        selections.push(next)
        setSelection(next)
      }}
      {...(owners ? { owners } : {})}
      userId={MENU_ME.id}
      onCreate={onCreate}
      onEdit={onEdit}
    />
  )
}

const trigger = (name = 'Усі угоди') => screen.getByRole('button', { name: `Фільтр: ${name}` })
const popup = () => screen.getByRole('dialog', { name: 'Фільтр' })
const row = (name: string) => within(popup()).findByRole('menuitemradio', { name })
const rowNames = () =>
  within(popup())
    .queryAllByRole('menuitemradio')
    .map((item) => item.textContent?.trim())

async function openTab(user: ReturnType<typeof userEvent.setup>, tab: string) {
  await user.click(within(popup()).getByRole('tab', { name: tab }))
}

describe('меню «Фільтр»', () => {
  it('кнопка показывает выбор; «Фільтри» — в порядке API, со значком видимости', async () => {
    const { user, onEdit } = setup()
    await user.click(trigger())
    await openTab(user, 'Фільтри')
    await row('Усі програні')
    // Порядок — как отдал API (подставной — как задан в тесте), меню его не пересортировывает.
    expect(rowNames()).toEqual(['Гарячі ліди', 'Великі угоди', 'Усі програні'])

    const foreign = within(popup()).getByRole('group', { name: 'Усі програні' })
    expect(within(foreign).getByText('Увесь проєкт')).toBeTruthy()
    // Без canEdit — вместо карандаша просмотр.
    expect(within(foreign).queryByRole('menuitem', { name: 'Змінити «Усі програні»' })).toBeNull()
    await user.click(within(foreign).getByRole('menuitem', { name: 'Переглянути «Усі програні»' }))
    expect(onEdit).toHaveBeenLastCalledWith(expect.objectContaining({ id: LOST.id }))
    await user.click(trigger())
    await openTab(user, 'Фільтри')
    await row('Усі програні')

    const big = within(popup()).getByRole('group', { name: 'Великі угоди' })
    expect(within(big).getByText('Увесь проєкт')).toBeTruthy()
    expect(within(big).getByText('умова недоступна')).toBeTruthy()

    await user.click(within(popup()).getByRole('menuitem', { name: 'Змінити «Гарячі ліди»' }))
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: HOT.id }))
  })

  it('администратор: командные фильтры обеих команд — «Моя команда» и название команды (crm-filters/31)', async () => {
    const ofFranch = fakeFilter({ name: 'Ліди Франч', visibility: 'team', teamId: MENU_TEAM.id })
    const ofAlpi = fakeFilter({
      name: 'Ліди Alpi',
      visibility: 'team',
      teamId: MENU_TEAM_ALPI.id,
      ownerId: MENU_COLLEAGUE.id,
    })
    const { user } = setup({ filters: [ofFranch, ofAlpi, BIG] })
    await user.click(trigger())
    await openTab(user, 'Фільтри')
    await row('Ліди Alpi')
    for (const [name, team] of [
      ['Ліди Франч', MENU_TEAM.name],
      ['Ліди Alpi', MENU_TEAM_ALPI.name],
    ] as const) {
      const group = within(popup()).getByRole('group', { name })
      expect(within(group).getByText('Моя команда')).toBeTruthy()
      expect(within(group).getByText(team).getAttribute('title')).toBe(`Команда «${team}»`)
    }
    // У фильтра проекта названия команды нет.
    const big = within(popup()).getByRole('group', { name: 'Великі угоди' })
    expect(within(big).queryByTitle(/^Команда/)).toBeNull()
  })

  it('поиск находит фильтр, человека и команду по части названия', async () => {
    const { user } = setup()
    await user.click(trigger())
    const search = within(popup()).getByRole('searchbox', {
      name: 'Пошук фільтрів, людей і команд',
    })

    await user.type(search, 'гаряч')
    expect(await row('Гарячі ліди')).toBeTruthy()
    expect(rowNames()).toEqual(['Гарячі ліди'])

    await user.clear(search)
    await user.type(search, 'тестов')
    expect(await row(MENU_COLLEAGUE.name)).toBeTruthy()
    expect(rowNames()).toEqual([MENU_COLLEAGUE.name])

    await user.clear(search)
    await user.type(search, 'фран')
    expect(await row(MENU_TEAM.name)).toBeTruthy()
    expect(rowNames()).toEqual([MENU_TEAM.name])

    await user.clear(search)
    await user.type(search, 'нічого такого')
    expect(await within(popup()).findByText('Нічого не знайдено.')).toBeTruthy()
  })

  it('звёздочка переносит человека во «Обране» и обратно', async () => {
    const { user, api } = setup()
    await user.click(trigger())
    await openTab(user, 'Власники')
    await user.click(
      within(popup()).getByRole('menuitemcheckbox', {
        name: `Додати «${MENU_COLLEAGUE.name}» до обраного`,
      }),
    )
    expect(api.calls).toEqual([
      { method: 'PUT', path: `/filter-favorites/users/${MENU_COLLEAGUE.id}` },
    ])
    await openTab(user, 'Обране')
    await waitFor(() => expect(rowNames()).toEqual([MENU_COLLEAGUE.name]))
    await user.click(
      within(popup()).getByRole('menuitemcheckbox', {
        name: `Прибрати «${MENU_COLLEAGUE.name}» з обраного`,
      }),
    )
    expect(api.calls.at(-1)).toEqual({
      method: 'DELETE',
      path: `/filter-favorites/users/${MENU_COLLEAGUE.id}`,
    })
    expect(
      await within(popup()).findByText(
        "Позначте зірочкою фільтр, людину або команду — вони з'являться тут.",
      ),
    ).toBeTruthy()
  })

  it('звёздочка у «Я» — «Обране» человека с id пользователя; во «Обране» строка «Я» выбирает «Я» (crm-filters/38)', async () => {
    const { user, api, selections } = setup()
    await user.click(trigger())
    await openTab(user, 'Власники')
    const me = within(popup()).getByRole('group', { name: 'Я' })
    await user.click(within(me).getByRole('menuitemcheckbox', { name: 'Додати «Я» до обраного' }))
    expect(api.calls).toEqual([{ method: 'PUT', path: `/filter-favorites/users/${MENU_ME.id}` }])
    // Тот же человек в «Люди» — тоже отмечен: это одна запись «Обране».
    await waitFor(() =>
      expect(
        within(popup())
          .getByRole('menuitemcheckbox', { name: `Прибрати «${MENU_ME.name}» з обраного` })
          .getAttribute('aria-checked'),
      ).toBe('true'),
    )

    await openTab(user, 'Обране')
    await waitFor(() => expect(rowNames()).toEqual(['Я']))
    await user.click(await row('Я'))
    expect(selections.at(-1)).toEqual({ kind: 'owner', userId: 'me' })
    expect(trigger('Я')).toBeTruthy()

    await user.click(trigger('Я'))
    await openTab(user, 'Обране')
    expect((await row('Я')).getAttribute('aria-checked')).toBe('true')
    await user.click(
      within(popup()).getByRole('menuitemcheckbox', { name: 'Прибрати «Я» з обраного' }),
    )
    expect(api.calls.at(-1)).toEqual({
      method: 'DELETE',
      path: `/filter-favorites/users/${MENU_ME.id}`,
    })
  })

  it('звёздочка у «Усі» — «Усі» во «Обране»; выбор оттуда — как «Усі» во «Власники» (crm-filters/40)', async () => {
    const { user, api, selections } = setup({ initial: { kind: 'owner', userId: 'me' } })
    await user.click(trigger('Я'))
    await openTab(user, 'Власники')
    const all = within(popup()).getByRole('group', { name: 'Усі' })
    const star = within(all).getByRole('menuitemcheckbox', { name: 'Додати «Усі» до обраного' })
    expect(star.getAttribute('aria-checked')).toBe('false')
    await user.click(star)
    expect(api.calls).toEqual([{ method: 'PUT', path: '/filter-favorites/all' }])
    await waitFor(() =>
      expect(
        within(within(popup()).getByRole('group', { name: 'Усі' }))
          .getByRole('menuitemcheckbox', { name: 'Прибрати «Усі» з обраного' })
          .getAttribute('aria-checked'),
      ).toBe('true'),
    )

    await openTab(user, 'Обране')
    await waitFor(() => expect(rowNames()).toEqual(['Усі']))
    await user.click(await row('Усі'))
    expect(selections.at(-1)).toEqual({ kind: 'all' })
    expect(trigger('Усі угоди')).toBeTruthy()

    await user.click(trigger('Усі угоди'))
    await openTab(user, 'Обране')
    const chosen = await row('Усі')
    expect(chosen.getAttribute('aria-checked')).toBe('true')
    // Заливку выбранного пункта и тень прокрутки списка дают общие правила ui.css (тикет
    // crm-pipedrive-look/57; menu.test.tsx).
    expect(chosen.classList.contains('ui-popup__item')).toBe(true)
    expect(within(popup()).getByRole('menu').classList.contains('ui-scroll-shadow')).toBe(true)
    await user.click(
      within(popup()).getByRole('menuitemcheckbox', { name: 'Прибрати «Усі» з обраного' }),
    )
    expect(api.calls.at(-1)).toEqual({ method: 'DELETE', path: '/filter-favorites/all' })
    expect(
      await within(popup()).findByText(
        "Позначте зірочкою фільтр, людину або команду — вони з'являться тут.",
      ),
    ).toBeTruthy()
  })

  it('«Усі» во «Обране» — только в меню с «Власники»: у контактов строки нет (crm-filters/40)', async () => {
    const { user, api } = setup({ type: 'contacts', owners: null })
    await api.setFavorite('project-1', { kind: 'all' }, true)
    await user.click(trigger('Усі контакти'))
    await openTab(user, 'Обране')
    expect(
      await within(popup()).findByText(
        "Позначте зірочкою фільтр, людину або команду — вони з'являться тут.",
      ),
    ).toBeTruthy()
    expect(rowNames()).toEqual([])
  })

  it('люди и команды — по украинскому алфавиту во «Власники», «Обране» и поиске (crm-filters/38)', async () => {
    const people = [
      { id: 'user-ira', name: 'Ірина Остапчук' },
      { id: 'user-admin', name: 'Адміністратор' },
      { id: 'user-ihor', name: 'Ігор Бондар' },
      { id: 'user-yar', name: 'Ярослав Іванов' },
      { id: 'user-yegor', name: 'Єгор Литвин' },
    ]
    const teams = [
      { id: 'team-z', name: 'Західна' },
      { id: 'team-a', name: 'Alpi' },
      { id: 'team-b', name: 'Бровари' },
    ]
    const { user } = setup({ owners: { users: people, teams } })
    await user.click(trigger())
    await openTab(user, 'Власники')
    const names = (group: string) =>
      within(within(popup()).getByRole('group', { name: group }))
        .getAllByRole('menuitemradio')
        .map((item) => item.textContent?.trim())
    const alphabet = [
      'Адміністратор',
      'Єгор Литвин',
      'Ігор Бондар',
      'Ірина Остапчук',
      'Ярослав Іванов',
    ]
    await waitFor(() => expect(names('Люди')).toEqual(alphabet))
    // Кириллица — перед латиницей, как в украинском алфавитном порядке.
    expect(names('Команди')).toEqual(['Бровари', 'Західна', 'Alpi'])

    for (const name of ['Ірина Остапчук', 'Адміністратор', 'Західна', 'Бровари']) {
      await user.click(
        within(popup()).getByRole('menuitemcheckbox', { name: `Додати «${name}» до обраного` }),
      )
    }
    await openTab(user, 'Обране')
    await waitFor(() =>
      expect(rowNames()).toEqual(['Бровари', 'Західна', 'Адміністратор', 'Ірина Остапчук']),
    )

    await user.type(
      within(popup()).getByRole('searchbox', { name: 'Пошук фільтрів, людей і команд' }),
      'ор',
    )
    await waitFor(() =>
      expect(names('Люди')).toEqual(['Адміністратор', 'Єгор Литвин', 'Ігор Бондар']),
    )
  })

  it('звёздочка переносит фильтр и команду во «Обране» и обратно', async () => {
    const { user, api } = setup()
    await user.click(trigger())
    await openTab(user, 'Обране')
    expect(
      await within(popup()).findByText(
        "Позначте зірочкою фільтр, людину або команду — вони з'являться тут.",
      ),
    ).toBeTruthy()

    await openTab(user, 'Фільтри')
    const star = await within(popup()).findByRole('menuitemcheckbox', {
      name: 'Додати «Гарячі ліди» до обраного',
    })
    expect(star.getAttribute('aria-checked')).toBe('false')
    await user.click(star)
    await openTab(user, 'Власники')
    await user.click(
      await within(popup()).findByRole('menuitemcheckbox', { name: 'Додати «Франч» до обраного' }),
    )
    expect(api.calls).toEqual([
      { method: 'PUT', path: `/filters/${HOT.id}/favorite` },
      { method: 'PUT', path: `/filter-favorites/teams/${MENU_TEAM.id}` },
    ])

    await openTab(user, 'Обране')
    await waitFor(() => expect(rowNames()).toEqual(['Гарячі ліди', 'Франч']))

    await user.click(
      within(popup()).getByRole('menuitemcheckbox', { name: 'Прибрати «Гарячі ліди» з обраного' }),
    )
    expect(api.calls.at(-1)).toEqual({ method: 'DELETE', path: `/filters/${HOT.id}/favorite` })
    await waitFor(() => expect(rowNames()).toEqual(['Франч']))
  })

  it('булавка закрепляет и открепляет фильтр', async () => {
    const { user, api } = setup()
    await user.click(trigger())
    await openTab(user, 'Фільтри')
    await user.click(
      await within(popup()).findByRole('menuitemcheckbox', { name: 'Закріпити «Великі угоди»' }),
    )
    expect(api.calls).toEqual([{ method: 'PUT', path: `/filters/${BIG.id}/pin` }])
    expect(api.pinIds).toEqual([BIG.id])
    const unpin = await within(popup()).findByRole('menuitemcheckbox', {
      name: 'Відкріпити «Великі угоди»',
    })
    expect(unpin.getAttribute('aria-checked')).toBe('true')
    await user.click(unpin)
    expect(api.calls.at(-1)).toEqual({ method: 'DELETE', path: `/filters/${BIG.id}/pin` })
    expect(api.pinIds).toEqual([])
  })

  it('выбор владельца снимает выбранный фильтр, выбор фильтра — владельца', async () => {
    const { user, selections } = setup()
    await user.click(trigger())
    await openTab(user, 'Фільтри')
    await user.click(await row('Гарячі ліди'))
    expect(selections.at(-1)).toEqual({ kind: 'filter', id: HOT.id })
    expect(screen.queryByRole('dialog', { name: 'Фільтр' })).toBeNull()

    await user.click(trigger('Гарячі ліди'))
    await openTab(user, 'Власники')
    expect(rowNames()).toEqual(['Усі', 'Я', 'Франч', 'Alpi', 'Власник', 'Остап Тестовий'])
    await user.click(await row('Франч'))
    expect(selections.at(-1)).toEqual({ kind: 'team', teamId: MENU_TEAM.id })

    await user.click(trigger('Франч'))
    await openTab(user, 'Фільтри')
    expect((await row('Гарячі ліди')).getAttribute('aria-checked')).toBe('false')
    await openTab(user, 'Власники')
    expect((await row('Франч')).getAttribute('aria-checked')).toBe('true')
    await user.click(await row('Я'))
    expect(selections.at(-1)).toEqual({ kind: 'owner', userId: 'me' })
    expect(trigger('Я')).toBeTruthy()

    await user.click(trigger('Я'))
    await openTab(user, 'Власники')
    await user.click(await row('Усі'))
    expect(selections.at(-1)).toEqual({ kind: 'all' })
    expect(trigger()).toBeTruthy()
  })

  it('менеджер и тимлид: команды из `GET /v1/teams` без состава — во «Власники», выбор — название на кнопке, звёздочка — во «Обране»', async () => {
    // Тикет crm-filters/33: сессии без «пользователи и роли: смотреть» справочник команд отдаёт
    // только id и название (apps/api/src/members/directory.ts). Настоящий клиент меню читает
    // такой ответ; выбор команды в адресе (`team=`) — list-selection.test.ts.
    const directory = [
      { id: '00000000-0000-4000-9700-0000000000c1', name: 'Команда 1' },
      { id: '00000000-0000-4000-9700-0000000000c2', name: 'Команда 2' },
    ]
    const requested: string[] = []
    const client = createFilterMenuApi(async (input) => {
      requested.push(String(input))
      return new Response(JSON.stringify(directory), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const teams = await client.teams('project-1')
    expect(requested).toEqual(['/api/v1/teams'])
    expect(teams).toEqual(directory)

    const { user, api, selections } = setup({ owners: { ...MENU_OWNERS, teams } })
    await user.click(trigger())
    await openTab(user, 'Власники')
    const section = await within(popup()).findByRole('group', { name: 'Команди' })
    expect(
      within(section)
        .getAllByRole('menuitemradio')
        .map((item) => item.textContent?.trim()),
    ).toEqual(['Команда 1', 'Команда 2'])

    await user.click(
      within(section).getByRole('menuitemcheckbox', { name: 'Додати «Команда 1» до обраного' }),
    )
    expect(api.calls).toEqual([
      { method: 'PUT', path: `/filter-favorites/teams/${directory[0]?.id}` },
    ])
    await openTab(user, 'Обране')
    await waitFor(() => expect(rowNames()).toEqual(['Команда 1']))

    // Выбор из «Обране» — та же команда; кнопка пишет её название, не «Фільтр».
    await user.click(await row('Команда 1'))
    expect(selections.at(-1)).toEqual({ kind: 'team', teamId: directory[0]?.id })
    expect(trigger('Команда 1')).toBeTruthy()
  })

  it('команда выбрана до загрузки меню (адрес, «Обране»): кнопка — название команды', async () => {
    const team = { id: '00000000-0000-4000-9700-0000000000c1', name: 'Команда 1' }
    setup({ owners: { ...MENU_OWNERS, teams: [team] }, initial: { kind: 'team', teamId: team.id } })
    expect(trigger('Команда 1')).toBeTruthy()
  })

  it('отключённый, за которым есть записи, — в списке людей с пометкой, выбирается (тикет crm-build/28)', async () => {
    const gone = { id: 'user-gone', name: 'Колишній', disabled: true } as const
    const { user, selections } = setup({
      owners: { ...MENU_OWNERS, users: [...MENU_OWNERS.users, gone] },
    })
    await user.click(trigger())
    await user.click(within(popup()).getByRole('tab', { name: 'Власники' }))
    await user.click(
      await within(popup()).findByRole('menuitemradio', { name: 'Колишній (вимкнений)' }),
    )
    expect(selections).toEqual([{ kind: 'owner', userId: 'user-gone' }])
    expect(trigger('Колишній (вимкнений)')).toBeTruthy()
  })

  it('контакты: без вкладки «Власники», кнопка — «Усі контакти»', async () => {
    const contactsFilter = fakeFilter({ name: 'Київ', type: 'contacts' })
    const { user } = setup({ filters: [contactsFilter, HOT], type: 'contacts', owners: null })
    await user.click(trigger('Усі контакти'))
    const tabs = within(popup())
      .getAllByRole('tab')
      .map((tab) => tab.textContent)
    expect(tabs).toEqual(['Обране', 'Фільтри'])
    await openTab(user, 'Фільтри')
    await row('Київ')
    expect(rowNames()).toEqual(['Київ'])
  })

  it('«+ Новий фільтр» открывает редактор', async () => {
    const { user, onCreate } = setup()
    await user.click(trigger())
    await user.click(within(popup()).getByRole('button', { name: '+ Новий фільтр' }))
    expect(onCreate).toHaveBeenCalledOnce()
  })

  it('клавиатура: открыть, стрелки по строкам и действиям, Enter выбирает, Esc закрывает', async () => {
    const { user, selections } = setup()
    const button = trigger()
    expect(button.getAttribute('aria-haspopup')).toBe('dialog')
    button.focus()
    await user.keyboard('{ArrowDown}')
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const search = within(popup()).getByRole('searchbox')
    expect(document.activeElement).toBe(search)

    // Tab — на выбранную вкладку; стрелки переключают вкладки.
    await user.tab()
    expect(document.activeElement).toBe(within(popup()).getByRole('tab', { selected: true }))
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(within(popup()).getByRole('tab', { name: 'Фільтри' }))
    await row('Усі програні')

    // Из поиска стрелка вниз — на первую строку списка, дальше — по строкам.
    search.focus()
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(await row('Гарячі ліди'))
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(await row('Великі угоди'))
    // Вправо — по действиям строки: звёздочка, булавка, карандаш.
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(
      within(popup()).getByRole('menuitemcheckbox', { name: 'Додати «Великі угоди» до обраного' }),
    )
    await user.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(await row('Великі угоди'))
    await user.keyboard('{End}')
    expect(document.activeElement).toBe(await row('Усі програні'))
    await user.keyboard('{Enter}')
    expect(selections.at(-1)).toEqual({ kind: 'filter', id: LOST.id })
    expect(screen.queryByRole('dialog', { name: 'Фільтр' })).toBeNull()
    expect(document.activeElement).toBe(trigger('Усі програні'))

    await user.keyboard('{Enter}')
    expect(popup()).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Фільтр' })).toBeNull()
    expect(document.activeElement).toBe(trigger('Усі програні'))
  })

  it('axe: открытое меню на каждой вкладке и с поиском — без нарушений', async () => {
    const { user } = setup({ initial: { kind: 'filter', id: HOT.id } })
    // Сначала меню должно быть открыто: пустая страница прошла бы axe и так.
    await user.click(await screen.findByRole('button', { name: 'Фільтр: Гарячі ліди' }))
    await openTab(user, 'Фільтри')
    await user.click(
      await within(popup()).findByRole('menuitemcheckbox', {
        name: 'Додати «Гарячі ліди» до обраного',
      }),
    )
    expect(await axeViolations(popup())).toEqual([])

    await openTab(user, 'Обране')
    await row('Гарячі ліди')
    expect(await axeViolations(popup())).toEqual([])

    await openTab(user, 'Власники')
    await row('Остап Тестовий')
    expect(await axeViolations(popup().parentElement as Element)).toEqual([])

    await user.type(within(popup()).getByRole('searchbox'), 'і')
    await row('Великі угоди')
    expect(await axeViolations(popup())).toEqual([])
  })

  it('ошибка звёздочки — сообщение, список прежний', async () => {
    const { user, api } = setup()
    await user.click(trigger())
    await openTab(user, 'Фільтри')
    api.failNext('FILTER_NOT_FOUND')
    await user.click(
      await within(popup()).findByRole('menuitemcheckbox', {
        name: 'Додати «Гарячі ліди» до обраного',
      }),
    )
    expect(await within(popup()).findByText('Не вдалося зберегти зміну.')).toBeTruthy()
    expect(api.favoriteRefs).toEqual([])
  })

  it('значки действий — одноцветные SVG цвета текста, эмодзи в меню нет', async () => {
    const { user } = setup()
    await user.click(trigger())
    await openTab(user, 'Фільтри')
    await row('Усі програні')
    await user.click(
      within(popup()).getByRole('menuitemcheckbox', { name: 'Закріпити «Великі угоди»' }),
    )
    const pinned = await within(popup()).findByRole('menuitemcheckbox', {
      name: 'Відкріпити «Великі угоди»',
    })
    const actions = [
      ...within(popup()).getAllByRole('menuitemcheckbox'),
      ...within(popup()).getAllByRole('menuitem'),
    ]
    // Звёздочка и булавка у трёх фильтров, карандаш или глаз у каждого.
    expect(actions).toHaveLength(9)
    for (const action of actions) {
      expect(action.textContent?.trim()).toBe('')
      const icon = action.querySelector('svg')
      expect(icon?.getAttribute('aria-hidden')).toBe('true')
      expect(icon?.getAttribute('stroke')).toBe('currentColor')
      expect(['none', 'currentColor']).toContain(icon?.getAttribute('fill'))
    }
    // Закреплённый — залитая булавка того же цвета, что текст кнопки (акцент через color).
    expect(pinned.querySelector('svg')?.getAttribute('fill')).toBe('currentColor')
    expect(popup().textContent ?? '').not.toMatch(
      /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]|\u{FE0F}/u,
    )
  })
})
