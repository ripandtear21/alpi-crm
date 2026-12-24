import { type DealLabelSummary, fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { DealLabelsApiError, DealLabelsApiProvider, useDealLabels } from './deal-labels-api.tsx'
import { dealLabel, type FakeDealLabelsApi, fakeDealLabelsApi } from './fake-deal-labels-api.ts'
import { LabelPicker, LabelSelect } from './label-picker.tsx'

// Выбор меток (тикет crm-pipedrive-look/01): поставить и снять — по одному запросу PUT / DELETE,
// отказ возвращает флажок и показывает сообщение, поиск по части названия, без права — только
// чтение, режим «до создания сделки» — без запросов; справочник — один запрос на экран.

const PROJECT_ID = '00000000-0000-4000-9500-0000000000aa'
const DEAL_ID = '00000000-0000-4000-9500-0000000000bb'

const HOT = dealLabel({ name: 'Гарячий клієнт', color: 'red', position: 1 })
const AFTER = dealLabel({ name: 'Після зустрічі', color: 'blue', position: 2 })
const VIP = dealLabel({ name: 'VIP', color: 'purple', position: 3 })
const LABELS = [HOT, AFTER, VIP]

/** Права без «угоди: змінювати» и «угоди: створювати». */
function viewOnly(): RolePermissions {
  const permissions = fullPermissions()
  permissions.actions.deals = ['view']
  return permissions
}

/** Карточка в миниатюре: метки сделки в состоянии, onChange заменяет их. */
function Harness({
  dealId,
  initial,
  permissions,
  changes,
}: {
  dealId: string | null
  initial: string[]
  permissions: RolePermissions
  changes: string[][]
}) {
  const [value, setValue] = useState(initial)
  return (
    <LabelPicker
      projectId={PROJECT_ID}
      permissions={permissions}
      dealId={dealId}
      value={value}
      onChange={(next) => {
        changes.push(next)
        setValue(next)
      }}
    />
  )
}

function setup({
  dealId = DEAL_ID,
  initial = [],
  permissions = fullPermissions(),
  labels = LABELS,
  api = fakeDealLabelsApi({ labels, deals: { [DEAL_ID]: initial } }),
}: {
  dealId?: string | null
  initial?: string[]
  permissions?: RolePermissions
  labels?: DealLabelSummary[]
  api?: FakeDealLabelsApi
} = {}) {
  const changes: string[][] = []
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nextProvider i18n={createI18n('uk')}>
        <DealLabelsApiProvider api={api}>
          <Harness dealId={dealId} initial={initial} permissions={permissions} changes={changes} />
        </DealLabelsApiProvider>
      </I18nextProvider>
    </QueryClientProvider>,
  )
  return { api, changes, user: userEvent.setup(), container: view.container }
}

const box = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name })
const checked = (name: string) => box(name).checked
const writes = (api: FakeDealLabelsApi) => api.calls.filter((call) => call.method !== 'list')

describe('выбор меток сделки', () => {
  it('поставить и снять метку — по одному запросу PUT и DELETE', async () => {
    const { api, changes, user } = setup({ initial: [AFTER.id] })
    await screen.findByRole('checkbox', { name: 'Гарячий клієнт' })
    expect(checked('Гарячий клієнт')).toBe(false)
    expect(checked('Після зустрічі')).toBe(true)

    await user.click(box('Гарячий клієнт'))
    await waitFor(() => expect(changes).toHaveLength(1))
    expect(writes(api)).toEqual([{ method: 'addToDeal', dealId: DEAL_ID, labelId: HOT.id }])
    // Ответ сервера — метки сделки в порядке справочника.
    expect(changes[0]).toEqual([HOT.id, AFTER.id])
    expect(checked('Гарячий клієнт')).toBe(true)

    await user.click(box('Після зустрічі'))
    await waitFor(() => expect(changes).toHaveLength(2))
    expect(writes(api).at(-1)).toEqual({
      method: 'removeFromDeal',
      dealId: DEAL_ID,
      labelId: AFTER.id,
    })
    expect(writes(api)).toHaveLength(2)
    expect(changes[1]).toEqual([HOT.id])
    expect(checked('Після зустрічі')).toBe(false)
    expect(api.deals.get(DEAL_ID)).toEqual([HOT.id])
  })

  it('DEAL_LABEL_LIMIT_REACHED возвращает флажок и показывает сообщение', async () => {
    const { api, changes, user } = setup()
    await screen.findByRole('checkbox', { name: 'VIP' })
    api.failNext = new DealLabelsApiError(422, 'DEAL_LABEL_LIMIT_REACHED')

    await user.click(box('VIP'))
    expect((await screen.findByRole('alert')).textContent).toContain(
      'В угоди вже 100 міток — більше поставити не можна.',
    )
    expect(checked('VIP')).toBe(false)
    expect(box('VIP').disabled).toBe(false)
    expect(changes).toEqual([])
    expect(writes(api)).toEqual([{ method: 'addToDeal', dealId: DEAL_ID, labelId: VIP.id }])
  })

  it('отказ снятия возвращает флажок', async () => {
    const { api, user } = setup({ initial: [VIP.id] })
    await screen.findByRole('checkbox', { name: 'VIP' })
    api.failNext = new DealLabelsApiError(500, '')

    await user.click(box('VIP'))
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Не вдалося зберегти мітку. Спробуйте ще раз.',
    )
    expect(checked('VIP')).toBe(true)
  })

  it('метки уже нет в справочнике — сообщение и справочник перечитывается', async () => {
    const { api, user } = setup()
    await screen.findByRole('checkbox', { name: 'VIP' })
    // Метку удалили в другой вкладке: справочник на экране старый.
    api.labels = api.labels.filter((label) => label.id !== VIP.id)

    await user.click(box('VIP'))
    expect((await screen.findByRole('alert')).textContent).toContain('Цієї мітки вже немає.')
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'VIP' })).toBeNull())
    expect(api.calls.filter((call) => call.method === 'list')).toHaveLength(2)
  })

  it('поиск находит метку по части названия без учёта регистра', async () => {
    const { user } = setup()
    await screen.findByRole('checkbox', { name: 'VIP' })

    await user.type(screen.getByRole('searchbox', { name: 'Пошук мітки' }), 'зустр')
    expect(screen.getAllByRole('checkbox')).toHaveLength(1)
    expect(box('Після зустрічі')).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: 'VIP' })).toBeNull()

    await user.clear(screen.getByRole('searchbox', { name: 'Пошук мітки' }))
    await user.type(screen.getByRole('searchbox', { name: 'Пошук мітки' }), 'ГАРЯЧ')
    expect(screen.getAllByRole('checkbox')).toHaveLength(1)
    expect(box('Гарячий клієнт')).toBeTruthy()

    await user.type(screen.getByRole('searchbox', { name: 'Пошук мітки' }), 'xyz')
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.getByText('Мітку не знайдено.')).toBeTruthy()
  })

  it('без права «угоди: змінювати» — только чтение: чипы выбранных, без флажков и поиска', async () => {
    const { api } = setup({ initial: [HOT.id, VIP.id], permissions: viewOnly() })
    const list = await screen.findByRole('list', { name: 'Мітки' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Гарячий клієнт', 'VIP'])
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(writes(api)).toEqual([])
  })

  it('без права и без меток — «Без міток»', async () => {
    setup({ permissions: viewOnly() })
    expect(await screen.findByText('Без міток')).toBeTruthy()
  })

  it('до создания сделки — выбор уходит наружу без запросов, в порядке справочника', async () => {
    const { api, changes, user } = setup({ dealId: null })
    await screen.findByRole('checkbox', { name: 'VIP' })

    await user.click(box('VIP'))
    await user.click(box('Гарячий клієнт'))
    await user.click(box('VIP'))
    expect(changes).toEqual([[VIP.id], [HOT.id, VIP.id], [HOT.id]])
    expect(checked('Гарячий клієнт')).toBe(true)
    expect(writes(api)).toEqual([])
  })

  it('до создания сделки — 101-я метка не ставится, сообщение о пределе', async () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      dealLabel({ name: `Мітка ${index + 1}`, position: index + 1 }),
    )
    const chosen = many.slice(0, 100).map((label) => label.id)
    const { api, changes, user } = setup({ dealId: null, labels: many, initial: chosen })
    // Поиском: доступные имена сотни флажков happy-dom считает долго.
    await user.type(await screen.findByRole('searchbox', { name: 'Пошук мітки' }), 'Мітка 101')

    await user.click(box('Мітка 101'))
    expect(screen.getByRole('alert').textContent).toContain(
      'В угоди вже 100 міток — більше поставити не можна.',
    )
    expect(checked('Мітка 101')).toBe(false)
    expect(changes).toEqual([])
    expect(writes(api)).toEqual([])
  })

  it('без права «угоди: створювати» окно «Нова угода» показывает выбор только для чтения', async () => {
    setup({ dealId: null, permissions: viewOnly() })
    expect(await screen.findByText('Без міток')).toBeTruthy()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })

  it('в проекте нет меток — подсказка вместо списка', async () => {
    setup({ labels: [] })
    expect(await screen.findByText('У проєкті ще немає міток.')).toBeTruthy()
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('справочник не загрузился — сообщение', async () => {
    const api = fakeDealLabelsApi({ labels: LABELS })
    api.failNext = new DealLabelsApiError(500, '')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <I18nextProvider i18n={createI18n('uk')}>
          <DealLabelsApiProvider api={api}>
            <LabelPicker
              projectId={PROJECT_ID}
              permissions={fullPermissions()}
              dealId={DEAL_ID}
              value={[]}
              onChange={() => {}}
            />
          </DealLabelsApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    )
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Не вдалося завантажити мітки.',
    )
  })

  it('axe без нарушений: выбор и только чтение', async () => {
    const edit = setup({ initial: [HOT.id] })
    await screen.findByRole('checkbox', { name: 'VIP' })
    expect(await axeViolations(edit.container)).toEqual([])
    edit.container.remove()

    const read = setup({ initial: [HOT.id], permissions: viewOnly() })
    await within(read.container).findByRole('list', { name: 'Мітки' })
    expect(await axeViolations(read.container)).toEqual([])
  })
})

/** Два подписчика справочника на одном экране, как карточки канбана. */
function TwoReaders() {
  const first = useDealLabels(PROJECT_ID)
  const second = useDealLabels(PROJECT_ID)
  return (
    <p>
      {first.data?.length ?? '-'}/{second.data?.length ?? '-'}
    </p>
  )
}

describe('справочник меток', () => {
  it('один запрос на экран: подписчики делят кэш проекта', async () => {
    const api = fakeDealLabelsApi({ labels: LABELS })
    const client = new QueryClient()
    const tree = (
      <QueryClientProvider client={client}>
        <DealLabelsApiProvider api={api}>
          <TwoReaders />
        </DealLabelsApiProvider>
      </QueryClientProvider>
    )
    const view = render(tree)
    expect(await screen.findByText('3/3')).toBeTruthy()
    // Ещё один экранный блок подключился позже — справочник берётся из кэша.
    view.rerender(
      <QueryClientProvider client={client}>
        <DealLabelsApiProvider api={api}>
          <TwoReaders />
          <TwoReaders />
        </DealLabelsApiProvider>
      </QueryClientProvider>,
    )
    expect(await screen.findAllByText('3/3')).toHaveLength(2)
    expect(api.calls).toEqual([{ method: 'list' }])
  })
})

/** Поле «Мітки» окна «Нова угода»: видимая подпись и закрытый выбор под ней. */
function SelectField({
  initial,
  permissions,
  changes,
}: {
  initial: string[]
  permissions: RolePermissions
  changes: string[][]
}) {
  const [value, setValue] = useState(initial)
  return (
    <div>
      <span id="labels-label">Мітки</span>
      <LabelSelect
        projectId={PROJECT_ID}
        permissions={permissions}
        labelledBy="labels-label"
        value={value}
        onChange={(next) => {
          changes.push(next)
          setValue(next)
        }}
      />
      <button type="button">Поза вибором</button>
    </div>
  )
}

function setupSelect({
  initial = [],
  permissions = fullPermissions(),
}: {
  initial?: string[]
  permissions?: RolePermissions
} = {}) {
  const api = fakeDealLabelsApi({ labels: LABELS })
  const changes: string[][] = []
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nextProvider i18n={createI18n('uk')}>
        <DealLabelsApiProvider api={api}>
          <SelectField initial={initial} permissions={permissions} changes={changes} />
        </DealLabelsApiProvider>
      </I18nextProvider>
    </QueryClientProvider>,
  )
  return { api, changes, user: userEvent.setup(), container: view.container }
}

// Тикет crm-pipedrive-look/58: метки окна «Нова угода» — закрытый выбор с чипами выбранных, список
// с поиском и флажками (LabelPicker в режиме «до создания сделки») открывается под ним.
describe('закрытый выбор меток (LabelSelect)', () => {
  const control = () => screen.getByRole('button', { name: /^Мітки/ })

  it('закрыт: чипы выбранных в порядке справочника; открыт — флажки, выбор уходит наружу без запросов', async () => {
    const { api, changes, user } = setupSelect({ initial: [VIP.id, HOT.id] })
    // Имя кнопки — подпись поля и видимый текст чипов (подпись в имени, WCAG 2.5.3).
    await screen.findByRole('button', { name: 'Мітки Гарячий клієнт VIP' })
    expect(control().getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('checkbox')).toBeNull()

    await user.click(control())
    expect(control().getAttribute('aria-expanded')).toBe('true')
    // Фокус — в поиске списка: можно сразу набирать.
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Пошук мітки' }))
    await user.click(box('Після зустрічі'))
    expect(changes.at(-1)).toEqual([HOT.id, AFTER.id, VIP.id])
    const chips = () =>
      Array.from(control().querySelectorAll('.deal-label-chip'), (chip) => chip.textContent)
    expect(chips()).toEqual(['Гарячий клієнт', 'Після зустрічі', 'VIP'])
    await user.click(box('Гарячий клієнт'))
    expect(changes.at(-1)).toEqual([AFTER.id, VIP.id])
    expect(writes(api)).toEqual([])
  })

  it('без выбранных — «Без міток»; Escape закрывает список, не окно вокруг, и возвращает фокус', async () => {
    const { user } = setupSelect()
    expect((await screen.findByRole('button', { name: 'Мітки Без міток' })).tagName).toBe('BUTTON')
    const outer: KeyboardEvent[] = []
    const listen = (event: KeyboardEvent) => outer.push(event)
    document.addEventListener('keydown', listen)
    await user.click(control())
    await user.keyboard('{Escape}')
    document.removeEventListener('keydown', listen)
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(outer.at(-1)?.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(control())
  })

  it('щелчок вне выбора закрывает список', async () => {
    const { user } = setupSelect()
    await user.click(await screen.findByRole('button', { name: /^Мітки/ }))
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
    await user.click(screen.getByRole('button', { name: 'Поза вибором' }))
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('без права «угоди: створювати» — чипы только для чтения, без кнопки', async () => {
    setupSelect({ initial: [HOT.id], permissions: viewOnly() })
    expect(await screen.findByRole('list', { name: 'Мітки' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Мітки/ })).toBeNull()
  })

  // Тикет crm-pipedrive-look/66: в окне «Нова угода» открытый список уходил под нижнюю панель
  // окна — при открытии он прокручивается в видимую область тела окна.
  it('при открытии список прокручивается в видимую область', async () => {
    const { user } = setupSelect()
    const calls: { element: Element; options: unknown }[] = []
    // В jsdom scrollIntoView нет: подменяем на время теста и запоминаем, кого прокрутили.
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      calls.push({ element: this, options })
    }
    try {
      await user.click(await screen.findByRole('button', { name: /^Мітки/ }))
      const popup = document.getElementById(control().getAttribute('aria-controls') ?? '')
      expect(popup).not.toBeNull()
      expect(calls).toEqual([{ element: popup, options: { block: 'nearest' } }])
      // Фокус по-прежнему в поиске списка.
      const search = screen.getByRole('searchbox', { name: 'Пошук мітки' })
      expect(document.activeElement).toBe(search)
      // Пока идёт анимация появления, панель меньше: в её конце — ещё раз. Анимации внутри
      // панели не в счёт.
      fireEvent.animationEnd(search)
      expect(calls).toHaveLength(1)
      fireEvent.animationEnd(popup as HTMLElement)
      expect(calls).toEqual([
        { element: popup, options: { block: 'nearest' } },
        { element: popup, options: { block: 'nearest' } },
      ])
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    }
  })

  it('axe без нарушений: закрытый и открытый', async () => {
    const { user, container } = setupSelect({ initial: [HOT.id] })
    await screen.findByRole('button', { name: 'Мітки Гарячий клієнт' })
    expect(await axeViolations(container)).toEqual([])
    await user.click(control())
    expect(await axeViolations(container)).toEqual([])
  })
})
