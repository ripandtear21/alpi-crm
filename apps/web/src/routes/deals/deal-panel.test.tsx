import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { CustomFieldsApiProvider } from '../../components/custom-fields/custom-fields-api.tsx'
import { fakeCustomFieldsApi } from '../../components/custom-fields/fake-custom-fields-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from '../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from '../../components/timeline/fake-timeline-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { type FakeDealCardApi, fakeDealCardApi, sampleDeal } from './$dealId/fake-deal-card-api.ts'
import { DealMergesApiProvider } from './$dealId/merge/deal-merges-api.tsx'
import { fakeDealMergesApi } from './$dealId/merge/fake-deal-merges-api.ts'
import { fakeRegistrationsApi } from './$dealId/registrations/fake-registrations-api.ts'
import { RegistrationsApiProvider } from './$dealId/registrations/registrations-api.tsx'
import type { BoardDeal } from './deals-api.ts'
import {
  type FakeDealsApi,
  fakeDeal,
  fakeDealsApi,
  STAGE_CONTACT,
  STAGE_NEW,
} from './fake-deals-api.ts'

// Боковая панель сделки на канбане (тикет crm-pipedrive-look/09): канбан в настоящем дереве
// маршрутов, подставные клиенты канбана и карточки сделки над одними и теми же сделками.

/** Колонка «Новий лід»: порядок канбана по умолчанию — «Створено», новые сверху. */
const deals = (): BoardDeal[] => [
  fakeDeal({ title: 'Перша', createdAt: '2026-11-23T10:00:00.000Z' }),
  fakeDeal({ title: 'Друга', createdAt: '2026-11-22T10:00:00.000Z' }),
  fakeDeal({ title: 'Третя', createdAt: '2026-11-21T10:00:00.000Z' }),
  fakeDeal({ title: 'Інша колонка', stageId: STAGE_CONTACT }),
]

/**
 * Клиент карточки сделки над сделками канбана: та же воронка и этапы; смена этапа, выигрыш и
 * проигрыш в карточке видны выдаче канбана, как у одного API.
 */
async function cardApiOver(board: FakeDealsApi): Promise<FakeDealCardApi> {
  const card = fakeDealCardApi({
    deals: board.deals.map((deal) =>
      sampleDeal({
        id: deal.id,
        title: deal.title,
        pipelineId: deal.pipelineId,
        stageId: deal.stageId,
        status: deal.status,
      }),
    ),
  })
  card.pipelineList = await board.pipelines('')
  const sync =
    <A extends unknown[]>(
      run: (...args: A) => Promise<Awaited<ReturnType<FakeDealCardApi['deal']>>>,
    ) =>
    async (...args: A) => {
      const changed = await run(...args)
      const shown = board.deals.find((deal) => deal.id === changed.id)
      if (shown) Object.assign(shown, { stageId: changed.stageId, status: changed.status })
      return changed
    }
  card.changeStage = sync(card.changeStage.bind(card))
  card.win = sync(card.win.bind(card))
  card.lose = sync(card.lose.bind(card))
  return card
}

async function renderBoard({
  board = fakeDealsApi(deals()),
  path = '/p/alpi/deals',
  language = 'uk',
}: {
  board?: FakeDealsApi
  path?: string
  language?: Language
} = {}) {
  const card = await cardApiOver(board)
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: board,
    dealCard: card,
    timeline: fakeTimelineApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fakeCustomFieldsApi()}>
          <DealMergesApiProvider api={fakeDealMergesApi({ cards: card })}>
            <RegistrationsApiProvider api={fakeRegistrationsApi()}>
              <TasksApiProvider api={fakeTasksApi()}>
                <RouterProvider router={router} />
              </TasksApiProvider>
            </RegistrationsApiProvider>
          </DealMergesApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('region', { name: /^(Етап|Этап) Новий лід$/ })
  return { board, card, router }
}

const idOf = (board: FakeDealsApi, title: string) => {
  const deal = board.deals.find((d) => d.title === title)
  if (!deal) throw new Error(`нет сделки ${title}`)
  return deal.id
}

async function cardIn(columnName: string, title: string) {
  const region = await screen.findByRole('region', { name: `Етап ${columnName}` })
  return within(region).findByRole('article', { name: title })
}

async function titleLink(title: string, columnName = 'Новий лід') {
  return within(await cardIn(columnName, title)).getByRole('link', { name: title })
}

/** Открыть панель обычным нажатием на заголовок карточки. */
async function openPanel(title: string, columnName = 'Новий лід') {
  fireEvent.click(await titleLink(title, columnName))
  return screen.findByRole('dialog', { name: 'Панель угоди' })
}

/** Заголовок сделки в панели — когда карточка сделки загрузилась. */
const panelTitle = async (panel: HTMLElement, title: string) =>
  within(panel).findByRole('heading', { level: 1, name: title })

const arrow = (panel: HTMLElement, name: 'Попередня угода' | 'Наступна угода') =>
  within(panel).getByRole('button', { name }) as HTMLButtonElement

// Каждый тест грузит канбан и полный экран сделки (лента, «Фокус», поля), стрелки — по экрану на
// сделку: под нагрузкой параллельного прогона это дольше 5 секунд по умолчанию.
describe('боковая панель сделки на канбане (тикет crm-pipedrive-look/09)', {
  timeout: 20_000,
}, () => {
  it('нажатие на карточку открывает панель с этой сделкой, пишет deal в адрес, фокус — на заголовок', async () => {
    const { board, router } = await renderBoard()
    const panel = await openPanel('Друга')

    const heading = await panelTitle(panel, 'Друга')
    await waitFor(() => expect(document.activeElement).toBe(heading))
    expect(router.state.location.search).toMatchObject({ deal: idOf(board, 'Друга') })
    // Канбан слева виден: колонки на месте; открытая карточка отмечена.
    expect(screen.getByRole('region', { name: 'Етап Новий лід' })).toBeTruthy()
    expect((await cardIn('Новий лід', 'Друга')).getAttribute('aria-current')).toBe('true')
    expect((await cardIn('Новий лід', 'Перша')).getAttribute('aria-current')).toBeNull()
    // «Відкрити в новій вкладці» — страница сделки.
    const external = within(panel).getByRole('link', { name: 'Відкрити в новій вкладці' })
    expect(external.getAttribute('href')).toBe(`/p/alpi/deals/${idOf(board, 'Друга')}`)
    expect(external.getAttribute('target')).toBe('_blank')
  })

  it('нажатие на свободное место карточки тоже открывает панель', async () => {
    const { board, router } = await renderBoard()
    fireEvent.click(await cardIn('Новий лід', 'Третя'))
    const panel = await screen.findByRole('dialog', { name: 'Панель угоди' })
    await panelTitle(panel, 'Третя')
    expect(router.state.location.search).toMatchObject({ deal: idOf(board, 'Третя') })
  })

  it('кнопки внутри карточки («Взяти в роботу», «⋯») панель не открывают', async () => {
    const board = fakeDealsApi([
      fakeDeal({ title: 'Без власника', ownerId: null, ownerName: null }),
      ...deals(),
    ])
    const { router } = await renderBoard({ board })
    const queued = await cardIn('Новий лід', 'Без власника')
    fireEvent.click(within(queued).getByRole('button', { name: 'Взяти в роботу' }))
    fireEvent.click(within(queued).getByRole('button', { name: 'Дії з угодою «Без власника»' }))
    await act(async () => {})
    expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull()
    expect(router.state.location.search).not.toHaveProperty('deal')
  })

  it('«⌄» и «⌃» идут по колонке; на первой и последней кнопка недоступна', async () => {
    const { board, router } = await renderBoard()
    const panel = await openPanel('Перша')
    await panelTitle(panel, 'Перша')
    expect(arrow(panel, 'Попередня угода').disabled).toBe(true)
    expect(arrow(panel, 'Наступна угода').disabled).toBe(false)

    fireEvent.click(arrow(panel, 'Наступна угода'))
    await panelTitle(panel, 'Друга')
    expect(router.state.location.search).toMatchObject({ deal: idOf(board, 'Друга') })
    fireEvent.click(arrow(panel, 'Наступна угода'))
    await panelTitle(panel, 'Третя')
    // Последняя в колонке: дальше — не в другую колонку.
    expect(arrow(panel, 'Наступна угода').disabled).toBe(true)
    expect(arrow(panel, 'Попередня угода').disabled).toBe(false)

    fireEvent.click(arrow(panel, 'Попередня угода'))
    await panelTitle(panel, 'Друга')
    expect((await cardIn('Новий лід', 'Друга')).getAttribute('aria-current')).toBe('true')
    expect((await cardIn('Новий лід', 'Третя')).getAttribute('aria-current')).toBeNull()
  })

  it('на краю загруженной части «⌄» подгружает следующую страницу колонки', async () => {
    const board = fakeDealsApi(deals())
    board.pageSize = 2
    await renderBoard({ board })
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')
    // «Третя» ещё не загружена, но колонка не кончилась.
    expect(screen.queryByRole('article', { name: 'Третя' })).toBeNull()
    expect(arrow(panel, 'Наступна угода').disabled).toBe(false)

    fireEvent.click(arrow(panel, 'Наступна угода'))
    await panelTitle(panel, 'Третя')
    expect(await cardIn('Новий лід', 'Третя')).toBeTruthy()
    await waitFor(() => expect(arrow(panel, 'Наступна угода').disabled).toBe(true))
  })

  it('Escape закрывает панель и возвращает фокус на карточку; deal уходит из адреса', async () => {
    const { router } = await renderBoard()
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull())
    expect(router.state.location.search).not.toHaveProperty('deal')
    await waitFor(async () => expect(document.activeElement).toBe(await titleLink('Друга')))
  })

  it('«×» закрывает панель и возвращает фокус на карточку открытой сделки', async () => {
    await renderBoard()
    const panel = await openPanel('Перша')
    await panelTitle(panel, 'Перша')
    fireEvent.click(arrow(panel, 'Наступна угода'))
    await panelTitle(panel, 'Друга')

    fireEvent.click(within(panel).getByRole('button', { name: 'Закрити' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull())
    await waitFor(async () => expect(document.activeElement).toBe(await titleLink('Друга')))
  })

  it('панель, открытая нажатием, закрывается шагом назад: в истории не остаётся лишней записи', async () => {
    const { router } = await renderBoard()
    await waitFor(() => expect(router.state.location.search).toHaveProperty('pipeline'))
    const index = () => (router.history.location.state as { __TSR_index?: number }).__TSR_index
    const before = index()
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')
    expect(index()).toBe((before ?? 0) + 1)

    fireEvent.click(within(panel).getByRole('button', { name: 'Закрити' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull())
    // Запись с deal снята, а не заменена записью канбана: история на том же месте, что до открытия.
    expect(index()).toBe(before)
    expect(router.state.location.search).not.toHaveProperty('deal')
  })

  it('Escape в диалоге внутри панели закрывает только диалог', async () => {
    await renderBoard()
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')
    fireEvent.click(within(panel).getByRole('button', { name: 'Програно' }))
    const dialog = await screen.findByRole('dialog', { name: 'Позначити як програну' })

    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Позначити як програну' })).toBeNull(),
    )
    expect(screen.getByRole('dialog', { name: 'Панель угоди' })).toBeTruthy()
  })

  it('Escape в поле названия сделки отменяет правку, панель остаётся', async () => {
    await renderBoard()
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')
    fireEvent.click(within(panel).getByRole('button', { name: 'Змінити назву' }))
    const input = within(panel).getByRole('textbox', { name: 'Назва угоди' })

    fireEvent.keyDown(input, { key: 'Escape' })

    await panelTitle(panel, 'Друга')
    expect(within(panel).queryByRole('textbox', { name: 'Назва угоди' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Панель угоди' })).toBe(panel)
  })

  it('Ctrl, ⌘, Shift и средняя кнопка на заголовке не открывают панель — это ссылка на страницу', async () => {
    const { router } = await renderBoard()
    const link = await titleLink('Друга')
    expect(link.getAttribute('href')).toMatch(/^\/p\/alpi\/deals\/[0-9a-f-]{36}$/)
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, ...init })
      link.dispatchEvent(click)
      // Браузер сам откроет ссылку в новой вкладке: экран нажатие не перехватывает.
      expect(click.defaultPrevented).toBe(false)
    }
    await act(async () => {})
    expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull()
    expect(router.state.location.search).not.toHaveProperty('deal')
  })

  it('смена этапа в панели переносит карточку в другую колонку; панель открыта, стрелки — по прежней колонке', async () => {
    const { board, card } = await renderBoard()
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')

    const path = within(panel).getByRole('list', { name: 'Етапи воронки' })
    fireEvent.click(within(path).getByRole('button', { name: 'Контакт' }))

    expect(await cardIn('Контакт', 'Друга')).toBeTruthy()
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Етап Новий лід' })).queryByRole('article', {
          name: 'Друга',
        }),
      ).toBeNull(),
    )
    expect(card.calls).toEqual(['stage'])
    expect(board.deals.find((d) => d.title === 'Друга')?.stageId).not.toBe(STAGE_NEW)
    // Панель осталась на этой сделке; соседи — по колонке «Новий лід», где она была.
    expect(screen.getByRole('dialog', { name: 'Панель угоди' })).toBe(panel)
    await panelTitle(panel, 'Друга')
    fireEvent.click(arrow(panel, 'Наступна угода'))
    await panelTitle(panel, 'Третя')
    fireEvent.click(arrow(panel, 'Попередня угода'))
    await panelTitle(panel, 'Перша')
  })

  it('выигрыш в панели убирает карточку из колонки, панель остаётся', async () => {
    await renderBoard()
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')
    fireEvent.click(within(panel).getByRole('button', { name: 'Виграно' }))

    // Карточка ушла из колонки канбана (в панели — своя статья сделки с тем же именем).
    const column = screen.getByRole('region', { name: 'Етап Новий лід' })
    await waitFor(() => expect(within(column).queryByRole('article', { name: 'Друга' })).toBeNull())
    expect(screen.getByRole('dialog', { name: 'Панель угоди' })).toBeTruthy()
    expect(arrow(panel, 'Наступна угода').disabled).toBe(false)
  })

  it('передали свою сделку, она ушла из охвата: карточки в колонке нет, в панели — сообщение (тикет 78)', async () => {
    const { board, card, router } = await renderBoard()
    const id = idOf(board, 'Друга')
    card.transferList = [{ id: 'user-7', name: 'Дарина Стороння' }]
    const update = card.update.bind(card)
    card.update = async (...args) => {
      const changed = await update(...args)
      card.deals = card.deals.filter((deal) => deal.id !== id)
      board.deals = board.deals.filter((deal) => deal.id !== id)
      return changed
    }
    const panel = await openPanel('Друга')
    fireEvent.click(await within(panel).findByRole('button', { name: /змінити відповідального/ }))
    fireEvent.click(await within(panel).findByRole('menuitem', { name: 'Дарина Стороння' }))
    expect(
      await within(panel).findByRole('heading', { level: 1, name: 'Угоду передано' }),
    ).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Друга' })).toBeNull())
    await cardIn('Новий лід', 'Перша')
    expect(screen.queryByRole('alert')).toBeNull()
    // «До угод» закрывает панель: остаётся канбан без сделки в адресе.
    fireEvent.click(within(panel).getByRole('link', { name: 'До угод' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(router.state.location.search).not.toHaveProperty('deal')
  })

  it('ссылка с ?deal=<id> открывает канбан с панелью; «назад» после открытия закрывает панель', async () => {
    const board = fakeDealsApi(deals())
    const id = idOf(board, 'Третя')
    const { router } = await renderBoard({ board, path: `/p/alpi/deals?deal=${id}` })
    const panel = await screen.findByRole('dialog', { name: 'Панель угоди' })
    await panelTitle(panel, 'Третя')
    // Воронка дописалась в адрес, сделка осталась.
    await waitFor(() => expect(router.state.location.search).toMatchObject({ deal: id }))
    expect(router.state.location.search).toHaveProperty('pipeline')
    expect(arrow(panel, 'Попередня угода').disabled).toBe(false)
    expect(arrow(panel, 'Наступна угода').disabled).toBe(true)

    // Закрыть и открыть другую нажатием: «назад» закрывает её, стрелки не копят историю.
    fireEvent.click(within(panel).getByRole('button', { name: 'Закрити' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull())
    const again = await openPanel('Перша')
    await panelTitle(again, 'Перша')
    fireEvent.click(arrow(again, 'Наступна угода'))
    await panelTitle(again, 'Друга')
    act(() => router.history.back())
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull())
    expect(router.state.location.search).not.toHaveProperty('deal')
    expect(screen.getByRole('region', { name: 'Етап Новий лід' })).toBeTruthy()
  })

  // Тикет crm-pipedrive-look/86: окно стояло рядом с канбаном и переживало закрытую панель.
  it('«назад» закрывает панель вместе с окном задачи, открытым из неё; снова открытая — без окна', async () => {
    const { router } = await renderBoard()
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')
    fireEvent.click(await within(panel).findByRole('button', { name: '+ Заплануй задачу' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова задача' })
    // Перерисовка канбана окно не закрывает: сделка панели та же.
    fireEvent.change(await within(dialog).findByLabelText('Тема'), {
      target: { value: 'Чернетка' },
    })
    expect(dialog.isConnected).toBe(true)

    act(() => router.history.back())
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull())
    expect(screen.queryByRole('dialog', { name: 'Нова задача' })).toBeNull()

    await panelTitle(await openPanel('Друга'), 'Друга')
    expect(screen.queryByRole('dialog', { name: 'Нова задача' })).toBeNull()
  })

  it('«назад» не трогает окно, открытое с самого канбана', async () => {
    const { router } = await renderBoard()
    await panelTitle(await openPanel('Друга'), 'Друга')
    const add = screen.getAllByRole('button', { name: '+ Угода' })[0] as HTMLElement
    fireEvent.click(add)
    await screen.findByRole('dialog', { name: 'Нова угода' })
    act(() => router.history.back())
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Панель угоди' })).toBeNull())
    expect(screen.getByRole('dialog', { name: 'Нова угода' })).toBeTruthy()
  })

  // Классы `.deal-card` и `.deal-card__title` есть и у карточки канбана, и у экрана сделки:
  // правила карточки канбана не должны ложиться на экран сделки в панели (раунд 1 тикета).
  it('стили карточки канбана не ложатся на экран сделки в панели', async () => {
    const style = document.createElement('style')
    // Путь — переменной: строку в `new URL(…, import.meta.url)` Vite заменяет адресом ресурса.
    const path = '../../components/deal-card/deal-card.css'
    style.textContent = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    document.head.append(style)
    try {
      await renderBoard()
      const panel = await openPanel('Друга')
      const heading = await panelTitle(panel, 'Друга')
      // Правило карточки канбана дотягивается до карточек — проверка не пустая.
      const boardCard = await cardIn('Новий лід', 'Перша')
      expect(getComputedStyle(boardCard).paddingTop).toBe('11px')
      expect(getComputedStyle(within(boardCard).getByRole('link')).fontWeight).toBe('600')
      const screenArticle = within(panel).getByRole('article', { name: 'Друга' })
      expect(getComputedStyle(screenArticle).paddingTop).not.toBe('11px')
      expect(getComputedStyle(screenArticle).display).not.toBe('grid')
      expect(getComputedStyle(heading).fontWeight).not.toBe('600')
    } finally {
      style.remove()
    }
  })

  it('axe: канбан с открытой панелью — без нарушений', async () => {
    await renderBoard()
    const panel = await openPanel('Друга')
    await panelTitle(panel, 'Друга')
    expect(await axeViolations(panel)).toEqual([])
  })

  it('по-русски: подписи панели', async () => {
    await renderBoard({ language: 'ru' })
    const region = await screen.findByRole('region', { name: 'Этап Новий лід' })
    fireEvent.click(within(region).getByRole('link', { name: 'Друга' }))
    const panel = await screen.findByRole('dialog', { name: 'Панель сделки' })
    expect(within(panel).getByRole('button', { name: 'Закрыть' })).toBeTruthy()
    expect(within(panel).getByRole('link', { name: 'Открыть в новой вкладке' })).toBeTruthy()
    expect(within(panel).getByRole('button', { name: 'Предыдущая сделка' })).toBeTruthy()
    expect(within(panel).getByRole('button', { name: 'Следующая сделка' })).toBeTruthy()
  })
})
