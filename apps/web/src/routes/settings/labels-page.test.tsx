import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import {
  DealLabelsApiError,
  DealLabelsApiProvider,
} from '../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  type FakeDealLabelsApi,
  fakeDealLabelsApi,
} from '../../components/deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeFieldsApi } from './fields/fake-fields-api.ts'

// Экран «Налаштування → Мітки» (тикет crm-pipedrive-look/25) в настоящем дереве маршрутов:
// вошедший пользователь, подставной справочник меток (тикет 01) и права из `GET /project/access`.

const HOT = dealLabel({ name: 'Гаряча', color: 'red', position: 1 })
const VIP = dealLabel({ name: 'VIP', color: 'purple', position: 2 })
const WAIT = dealLabel({ name: 'Чекає', color: 'gray', position: 3 })

function labelsApi(): FakeDealLabelsApi {
  return fakeDealLabelsApi({
    labels: [HOT, VIP, WAIT],
    deals: { d1: [HOT.id, VIP.id], d2: [HOT.id], d3: [VIP.id] },
  })
}

/** Права без «воронок»: как у роли «Керівник». */
function withoutPipelines(): RolePermissions {
  const permissions = fullPermissions()
  permissions.actions.pipelines = []
  return permissions
}

async function renderAt(
  path: '/settings' | '/settings/labels',
  {
    language = 'uk',
    api = labelsApi(),
    permissions = fullPermissions(),
  }: { language?: Language; api?: FakeDealLabelsApi; permissions?: RolePermissions } = {},
) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    fields: fakeFieldsApi({ permissions }),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <DealLabelsApiProvider api={api}>
          <RouterProvider router={router} />
        </DealLabelsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return api
}

/** Список меток экрана. */
async function list(): Promise<HTMLElement> {
  return screen.findByRole('list', { name: 'Мітки угод' })
}

/** Названия меток в списке — по порядку. */
async function shownNames(): Promise<string[]> {
  return within(await list())
    .getAllByRole('listitem')
    .map((item) => item.getAttribute('aria-label') ?? '')
}

async function row(name: string): Promise<HTMLElement> {
  return within(await list()).findByRole('listitem', { name })
}

/** Текст под полем (aria-describedby). */
function noteOf(control: HTMLElement): string {
  const id = control.getAttribute('aria-describedby') ?? ''
  return id === '' ? '' : (document.getElementById(id)?.textContent ?? '')
}

function addForm() {
  return within(screen.getByRole('form', { name: 'Нова мітка' }))
}

describe('экран меток сделок', () => {
  it('пункт «Мітки» в настройках — только с правом «воронки»', async () => {
    await renderAt('/settings')
    const link = await screen.findByRole('link', { name: 'Мітки' })
    expect(link.getAttribute('href')).toMatch(/\/settings\/labels$/)
  })

  it('без права «воронки» пункта в настройках нет', async () => {
    await renderAt('/settings', { permissions: withoutPipelines() })
    // Права приходят запросом: «Поля» показываются по ним же — после ответа «Міток» всё нет.
    await screen.findByRole('link', { name: 'Поля' })
    expect(screen.queryByRole('link', { name: 'Мітки' })).toBeNull()
  })

  it('без права «воронки» экран — «немає доступу», справочник не запрашивается', async () => {
    const api = await renderAt('/settings/labels', { permissions: withoutPipelines() })
    expect(await screen.findByRole('heading', { name: 'Немає доступу' })).toBeTruthy()
    expect(api.calls).toEqual([])
  })

  it('список по порядку: строка — точка цвета и поле названия, название не повторяется', async () => {
    await renderAt('/settings/labels')
    expect(await shownNames()).toEqual(['Гаряча', 'VIP', 'Чекає'])
    const hot = await row('Гаряча')
    expect(hot.querySelector('.labels__dot.deal-label--red')).not.toBeNull()
    // Название — только в поле правки: чипа с тем же текстом рядом нет.
    expect(hot.querySelector('.deal-label-chip')).toBeNull()
    expect(within(hot).queryByText('Гаряча')).toBeNull()
    expect(
      (within(hot).getByRole('textbox', { name: 'Назва мітки «Гаряча»' }) as HTMLInputElement)
        .value,
    ).toBe('Гаряча')
    // Поле, цвет и «Перейменувати» — в одной форме строки, у которой узкий список цвета (labels.css).
    const select = within(hot).getByRole('combobox', { name: 'Колір мітки «Гаряча»' })
    expect((select as HTMLSelectElement).value).toBe('red')
    expect(select.closest('form')?.classList.contains('labels__rename')).toBe(true)
  })

  it('без права правки: точка с названием, поля правки и стрелок нет', async () => {
    const permissions = fullPermissions()
    permissions.actions.pipelines = ['view', 'delete']
    await renderAt('/settings/labels', { permissions })
    const hot = await row('Гаряча')
    expect(hot.querySelector('.deal-label-chip--dot.deal-label--red')?.textContent).toBe('Гаряча')
    expect(hot.querySelector('.labels__dot')).toBeNull()
    expect(within(hot).queryByRole('textbox')).toBeNull()
    expect(within(hot).queryByRole('combobox')).toBeNull()
    expect(within(hot).getByRole('button', { name: 'Видалити мітку «Гаряча»' })).toBeTruthy()
  })

  it('добавление: название и цвет, метка в конце списка, поле очищается', async () => {
    const api = await renderAt('/settings/labels')
    await list()
    const name = addForm().getByRole('textbox', { name: 'Назва' }) as HTMLInputElement
    expect(name.maxLength).toBe(50)
    fireEvent.change(name, { target: { value: 'Тендер' } })
    fireEvent.change(addForm().getByRole('combobox', { name: 'Колір' }), {
      target: { value: 'blue' },
    })
    fireEvent.click(addForm().getByRole('button', { name: 'Додати мітку' }))
    await row('Тендер')
    expect(api.labels.find((label) => label.name === 'Тендер')).toMatchObject({ color: 'blue' })
    expect(await shownNames()).toEqual(['Гаряча', 'VIP', 'Чекає', 'Тендер'])
    expect(screen.getByRole('status').textContent).toBe('Збережено.')
    expect(name.value).toBe('')
  })

  it('список — в карточке; «Нова мітка» — строкой той же сетки под списком (crm-pipedrive-look/64)', async () => {
    await renderAt('/settings/labels')
    const card = (await list()).closest('.labels__card') as HTMLElement
    expect(card.classList.contains('directory__card')).toBe(true)
    const form = screen.getByRole('form', { name: 'Нова мітка' })
    expect(card.contains(form)).toBe(true)
    // Строка добавления — точка цвета, поле, список цвета и кнопка, как у строки метки.
    expect(form.classList.contains('labels__new')).toBe(true)
    expect(form.querySelector('.labels__dot.deal-label--green')).not.toBeNull()
    fireEvent.change(addForm().getByRole('combobox', { name: 'Колір' }), {
      target: { value: 'blue' },
    })
    expect(form.querySelector('.labels__dot.deal-label--blue')).not.toBeNull()
  })

  it('повтор названия при добавлении — ошибка у поля, введённое остаётся', async () => {
    await renderAt('/settings/labels')
    await list()
    const name = addForm().getByRole('textbox', { name: 'Назва' }) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'vip' } })
    fireEvent.click(addForm().getByRole('button', { name: 'Додати мітку' }))
    await waitFor(() => expect(noteOf(name)).toBe('Мітка з такою назвою вже є.'))
    expect(name.getAttribute('aria-invalid')).toBe('true')
    expect(name.value).toBe('vip')
    expect(await shownNames()).toEqual(['Гаряча', 'VIP', 'Чекає'])
  })

  it('предел меток — сообщение LABEL_LIMIT_REACHED', async () => {
    // Сотня строк в happy-dom рисуется дольше предела теста: отказ сервера — через failNext.
    const api = await renderAt('/settings/labels')
    await list()
    api.failNext = new DealLabelsApiError(422, 'LABEL_LIMIT_REACHED')
    fireEvent.change(addForm().getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Ще одна' },
    })
    fireEvent.click(addForm().getByRole('button', { name: 'Додати мітку' }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'У проєкті вже 1000 міток — більше додати не можна.',
    )
  })

  it('больше 20 меток — поиск по названию; номер строки — место в справочнике, порядок в поиске не меняется', async () => {
    const many = Array.from({ length: 21 }, (_, i) =>
      dealLabel({ name: `Мітка ${i + 1}`, position: i + 1 }),
    )
    await renderAt('/settings/labels', { api: fakeDealLabelsApi({ labels: many }) })
    await list()
    const search = screen.getByRole('searchbox', { name: 'Пошук мітки' })
    fireEvent.change(search, { target: { value: 'мітка 21' } })
    await waitFor(async () => expect(await shownNames()).toEqual(['Мітка 21']))
    const found = await row('Мітка 21')
    expect(found.style.counterSet).toBe('item 21')
    expect(found.getAttribute('draggable')).toBe('false')
    expect(within(found).queryByRole('button', { name: /Вище|Нижче/ })).toBeNull()
    expect(within(found).getByRole('button', { name: 'Видалити мітку «Мітка 21»' })).toBeTruthy()

    fireEvent.change(search, { target: { value: 'xyz' } })
    expect(await screen.findByText('Мітку не знайдено.')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Мітки угод' })).toBeNull()
  })

  it('метка удалена во время поиска, осталось двадцать — поле поиска не исчезает, пока в нём текст', async () => {
    const many = Array.from({ length: 21 }, (_, i) =>
      dealLabel({ name: `Мітка ${i + 1}`, position: i + 1 }),
    )
    await renderAt('/settings/labels', { api: fakeDealLabelsApi({ labels: many }) })
    await list()
    const search = screen.getByRole('searchbox', { name: 'Пошук мітки' })
    fireEvent.change(search, { target: { value: 'мітка 2' } })
    await waitFor(async () =>
      expect(await shownNames()).toEqual(['Мітка 2', 'Мітка 20', 'Мітка 21']),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Видалити мітку «Мітка 21»' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Видалити' }))
    await waitFor(async () => expect(await shownNames()).toEqual(['Мітка 2', 'Мітка 20']))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Пошук мітки' }), {
      target: { value: '' },
    })
    await waitFor(async () => expect(await shownNames()).toHaveLength(20))
    expect(screen.queryByRole('searchbox', { name: 'Пошук мітки' })).toBeNull()
  })

  it('длинный справочник рисуется по сто строк; «Показати ще» добавляет остальные', async () => {
    const many = Array.from({ length: 103 }, (_, i) =>
      dealLabel({ name: `Мітка ${i + 1}`, position: i + 1 }),
    )
    const permissions = fullPermissions()
    // Без правки строки легче: сотня полей с выбором цвета в happy-dom рисуется слишком долго.
    permissions.actions.pipelines = ['delete']
    await renderAt('/settings/labels', { api: fakeDealLabelsApi({ labels: many }), permissions })
    const rows = (await list()).children
    expect(rows).toHaveLength(100)
    fireEvent.click(screen.getByText('Показати ще 3'))
    expect(rows).toHaveLength(103)
    expect(screen.queryByText(/^Показати ще/)).toBeNull()
  })

  it('«Нижче» на сотой строке: показано больше строк, метка и фокус на месте', async () => {
    const many = Array.from({ length: 102 }, (_, i) =>
      dealLabel({ name: `Мітка ${i + 1}`, position: i + 1 }),
    )
    const permissions = fullPermissions()
    permissions.actions.pipelines = ['edit']
    const api = await renderAt('/settings/labels', {
      api: fakeDealLabelsApi({ labels: many }),
      permissions,
    })
    const rows = (await list()).children
    expect(rows).toHaveLength(100)
    const down = within(rows[99] as HTMLElement).getByRole('button', { name: 'Нижче: Мітка 100' })
    // Запрос порядка держим: браузер снимает фокус с кнопки, которую отключили на время запроса.
    let answer = () => {}
    const asked = new Promise<void>((resolve) => {
      answer = resolve
    })
    const reorder = api.reorder
    let requests = 0
    api.reorder = async (...args) => {
      requests++
      await asked
      return reorder(...args)
    }
    down.focus()
    fireEvent.click(down)
    const save = within(rows[0] as HTMLElement).getByRole('button', { name: 'Перейменувати' })
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(true))
    expect((down as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(down)
    answer()
    await waitFor(() => expect(rows[100]?.getAttribute('aria-label')).toBe('Мітка 100'))
    expect(requests).toBe(1)
    expect(rows[99]?.getAttribute('aria-label')).toBe('Мітка 101')
    expect(down.isConnected).toBe(true)
    expect(document.activeElement).toBe(down)
  })

  it('три метки — без поиска', async () => {
    await renderAt('/settings/labels')
    await list()
    expect(screen.queryByRole('searchbox', { name: 'Пошук мітки' })).toBeNull()
  })

  it('переименование; повтор названия — ошибка у поля строки', async () => {
    const api = await renderAt('/settings/labels')
    const hot = await row('Гаряча')
    const name = within(hot).getByRole('textbox', { name: 'Назва мітки «Гаряча»' })
    fireEvent.change(name, { target: { value: 'чекає' } })
    fireEvent.click(within(hot).getByRole('button', { name: 'Перейменувати' }))
    await waitFor(() => expect(noteOf(name)).toBe('Мітка з такою назвою вже є.'))
    expect(name.getAttribute('aria-invalid')).toBe('true')

    fireEvent.change(name, { target: { value: 'Гаряча 🔥' } })
    fireEvent.click(within(hot).getByRole('button', { name: 'Перейменувати' }))
    await row('Гаряча 🔥')
    expect(api.labels.find((label) => label.id === HOT.id)?.name).toBe('Гаряча 🔥')
    expect(await shownNames()).toEqual(['Гаряча 🔥', 'VIP', 'Чекає'])
  })

  it('перекраска — запрос с одним цветом', async () => {
    const api = await renderAt('/settings/labels')
    const vip = await row('VIP')
    fireEvent.change(within(vip).getByRole('combobox', { name: 'Колір мітки «VIP»' }), {
      target: { value: 'orange' },
    })
    await waitFor(() =>
      expect(api.labels.find((label) => label.id === VIP.id)?.color).toBe('orange'),
    )
    await waitFor(async () =>
      expect((await row('VIP')).querySelector('.deal-label--orange')).not.toBeNull(),
    )
    expect(api.labels.find((label) => label.id === VIP.id)?.name).toBe('VIP')
  })

  it('порядок с клавиатуры: кнопки «Вище» и «Нижче»', async () => {
    const api = await renderAt('/settings/labels')
    const hot = await row('Гаряча')
    expect(
      (within(hot).getByRole('button', { name: 'Вище: Гаряча' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    fireEvent.click(within(hot).getByRole('button', { name: 'Нижче: Гаряча' }))
    await waitFor(async () => expect(await shownNames()).toEqual(['VIP', 'Гаряча', 'Чекає']))
    expect(api.calls.filter((call) => call.method === 'reorder')).toHaveLength(1)
  })

  it('порядок перетаскиванием: метка встаёт на место той, на которую её бросили', async () => {
    const api = await renderAt('/settings/labels')
    const wait = await row('Чекає')
    expect(wait.getAttribute('draggable')).toBe('true')
    fireEvent.dragStart(wait)
    fireEvent.dragOver(await row('Гаряча'))
    fireEvent.drop(await row('Гаряча'))
    fireEvent.dragEnd(wait)
    await waitFor(async () => expect(await shownNames()).toEqual(['Чекає', 'Гаряча', 'VIP']))
    expect([...api.labels].sort((a, b) => a.position - b.position).map((l) => l.name)).toEqual([
      'Чекає',
      'Гаряча',
      'VIP',
    ])
  })

  it('удаление с подтверждением: метка снята со сделок, сообщение с их числом', async () => {
    const api = await renderAt('/settings/labels')
    const vip = await row('VIP')
    fireEvent.click(within(vip).getByRole('button', { name: 'Видалити мітку «VIP»' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText('Мітку буде знято з усіх угод.')).toBeTruthy()
    expect(api.calls.some((call) => call.method === 'remove')).toBe(false)
    fireEvent.click(dialog.getByRole('button', { name: 'Видалити' }))
    expect((await screen.findByRole('status')).textContent).toBe(
      'Мітку «VIP» видалено й знято з 2 угод.',
    )
    expect(await shownNames()).toEqual(['Гаряча', 'Чекає'])
    expect(api.labels.some((label) => label.id === VIP.id)).toBe(false)
    expect(api.deals.get('d1')).toEqual([HOT.id])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('удаление метки без сделок — своё сообщение; «Скасувати» ничего не удаляет', async () => {
    const api = await renderAt('/settings/labels')
    const wait = await row('Чекає')
    fireEvent.click(within(wait).getByRole('button', { name: 'Видалити мітку «Чекає»' }))
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Скасувати' }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.labels).toHaveLength(3)

    fireEvent.click(within(wait).getByRole('button', { name: 'Видалити мітку «Чекає»' }))
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Видалити' }),
    )
    expect((await screen.findByRole('status')).textContent).toBe(
      'Мітку «Чекає» видалено. На угодах її не було.',
    )
  })

  it('связи нет: отказ виден сразу, а не после повторов запроса списка (тикет crm-pipedrive-look/77)', async () => {
    const api = await renderAt('/settings/labels')
    const hot = await row('Гаряча')
    const refused = async (): Promise<never> => {
      throw new TypeError('Failed to fetch')
    }
    api.update = refused
    api.list = refused
    const name = within(hot).getByRole('textbox', { name: 'Назва мітки «Гаряча»' })
    fireEvent.change(name, { target: { value: 'Тепла' } })
    fireEvent.click(within(hot).getByRole('button', { name: 'Перейменувати' }))
    // Рядом с отказом — «Дані не оновлено»: список тоже не перечитан.
    const refusal = 'Не вдалося зберегти мітку. Спробуйте ще раз.'
    expect(await screen.findByText(refusal, {}, { timeout: 700 })).toBeTruthy()
  })

  it('русский интерфейс', async () => {
    await renderAt('/settings/labels', { language: 'ru' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Метки' })).toBeTruthy()
    expect(await screen.findByRole('list', { name: 'Метки сделок' })).toBeTruthy()
  })

  it('axe: экран со списком — без нарушений', async () => {
    await renderAt('/settings/labels')
    const section = (await list()).closest('section') as Element
    expect(await axeViolations(section)).toEqual([])
  })
})
