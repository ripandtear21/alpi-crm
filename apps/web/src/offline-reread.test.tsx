import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DealLabelsApiError } from './components/deal-labels/deal-labels-api.tsx'
import { DealsApiError } from './routes/deals/deals-api.ts'
import { fakeDeal } from './routes/deals/fake-deals-api.ts'
import { RolesApiError } from './routes/settings/roles-api.ts'
import { goOffline, goOnline, mockNetwork, network, settled } from './test/network.ts'
import { type Apis, focusTab, renderAt, setup } from './test/offline-app.tsx'

// Перечитывание без ответа сервера (тикет crm-pipedrive-look/83): загруженное остаётся на экране с
// сообщением «не оновлено», а то, в чём сервер отказал, обрыв назад не возвращает.

const STALE = 'Дані не оновлено: показано попередні, останніх змін тут може не бути.'

mockNetwork()

const stale = () => screen.queryByText(STALE)
const cards = () => screen.queryAllByRole('article').length

const SCREENS = [
  {
    name: 'настройка',
    path: '/settings/lost-reasons',
    refuse(apis: Apis, status: number) {
      const read = apis.pipelines.listLostReasons
      apis.pipelines.listLostReasons = () =>
        Promise.reject(new RolesApiError(status, 'PERMISSION_DENIED'))
      return () => {
        apis.pipelines.listLostReasons = read
      }
    },
  },
  {
    name: 'канбан',
    path: '/p/alpi/deals',
    refuse(apis: Apis, status: number) {
      const { pipelines, stagePage } = apis.deals
      const no = () => Promise.reject(new DealsApiError(status, 'PERMISSION_DENIED'))
      apis.deals.pipelines = no
      apis.deals.stagePage = no
      return () => {
        apis.deals.pipelines = pipelines
        apis.deals.stagePage = stagePage
      }
    },
  },
]

describe.each(SCREENS)('$name: отказ в доступе, затем обрыв', ({ path, refuse }) => {
  it.each([403, 401])('%i: прежние данные вернёт только успешный ответ', async (status) => {
    const apis = setup()
    await renderAt(path, apis)
    await screen.findAllByRole('article')
    const allow = refuse(apis, status)
    await focusTab()
    await focusTab()
    expect(cards()).toBe(0)

    // Обрыв: и первое перечитывание, и следующее возвращение во вкладку.
    network.connected = false
    await focusTab()
    expect(cards()).toBe(0)
    await focusTab()
    expect(cards()).toBe(0)
    expect(stale()).toBeNull()

    network.connected = true
    allow()
    await focusTab()
    await focusTab()
    expect(cards()).toBeGreaterThan(0)
    expect(stale()).toBeNull()
  })
})

it('канбан: доступ отняли, пока шла правка, — её отказ не возвращает карточки', async () => {
  const apis = setup()
  await renderAt('/p/alpi/deals', apis)
  const card = await screen.findByRole('article', { name: 'Альфа' })
  let fail: (error: Error) => void = () => {}
  apis.deals.changeStage = () =>
    new Promise((_, no) => {
      fail = no
    })
  fireEvent.click(within(card).getByRole('button', { name: /Дії/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'На етап «Контакт»' }))
  apis.deals.stagePage = () => Promise.reject(new DealsApiError(403, 'PERMISSION_DENIED'))
  // Правка ждёт, пока тест её не отклонит.
  network.held = 1
  await focusTab()
  expect(cards()).toBe(0)
  network.held = 0
  network.connected = false
  act(() => fail(new TypeError('Failed to fetch')))
  await settled()
  expect(cards()).toBe(0)
})

describe.each(SCREENS)('$name: перечитывание оборвалось', ({ path }) => {
  it('данные на месте, сообщение с повтором; после удачного чтения его нет', async () => {
    const apis = setup()
    await renderAt(path, apis)
    const before = (await screen.findAllByRole('article')).length
    expect(stale()).toBeNull()
    network.connected = false
    await focusTab()
    expect(cards()).toBe(before)
    // Оборвались все запросы экрана, а сообщение одно.
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getByRole('alert').textContent).toContain(STALE)

    const retry = screen.getByRole('button', { name: 'Оновити' })
    fireEvent.click(retry)
    await settled()
    expect(stale()).toBeTruthy()

    network.connected = true
    fireEvent.click(screen.getByRole('button', { name: 'Оновити' }))
    await waitFor(() => expect(stale()).toBeNull())
    expect(cards()).toBe(before)
  })

  it('браузер знает, что сети нет: то же сообщение, а с сетью данные читаются сами', async () => {
    const apis = setup()
    await renderAt(path, apis)
    await screen.findAllByRole('article')
    await goOffline()
    await focusTab()
    expect(stale()).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Оновити' }).hasAttribute('disabled')).toBe(true)
    await goOnline()
    await waitFor(() => expect(stale()).toBeNull())
  })

  it('русский интерфейс', async () => {
    await renderAt(path, setup(), 'ru')
    await screen.findAllByRole('article')
    network.connected = false
    await focusTab()
    expect(screen.getByRole('alert').textContent).toBe(
      'Данные не обновлены: показаны прежние, последних изменений здесь может не быть.Обновить',
    )
  })
})

it('настройка: ответ 500 — «не вдалося» вместо данных, сообщения «не оновлено» нет', async () => {
  const apis = setup()
  await renderAt('/settings/lost-reasons', apis)
  await screen.findAllByRole('article')
  apis.pipelines.listLostReasons = () => Promise.reject(new RolesApiError(500, 'INTERNAL'))
  await focusTab()
  expect(cards()).toBe(0)
  expect(screen.getByRole('alert').textContent).toBe('Не вдалося виконати дію. Спробуйте ще раз.')
})

it('настройка: дополнительный запрос не прочитан ни разу — это не «не оновлено»', async () => {
  const apis = setup()
  let asked = 0
  apis.pipelines.dealFields = () => {
    asked += 1
    return Promise.reject(new TypeError('Failed to fetch'))
  }
  await renderAt('/settings/pipelines', apis)
  await screen.findAllByRole('article')
  await waitFor(() => expect(asked).toBeGreaterThan(0))
  await settled()
  expect(stale()).toBeNull()
})

it('настройка: сохранено, но перечитывание оборвалось — рядом со «Збережено.» сказано, что данные прежние', async () => {
  const apis = setup()
  await renderAt('/settings/lost-reasons', apis)
  const card = (await screen.findAllByRole('article'))[0] as HTMLElement
  const update = apis.pipelines.updateGroup
  apis.pipelines.updateGroup = async (...args) => {
    const saved = await update(...args)
    network.connected = false
    return saved
  }
  const input = within(card).getAllByRole('textbox')[0] as HTMLInputElement
  fireEvent.change(input, { target: { value: 'Нова назва' } })
  fireEvent.submit(input.closest('form') as HTMLFormElement)
  expect(await screen.findByText('Збережено.')).toBeTruthy()
  expect(await screen.findByText(STALE)).toBeTruthy()

  network.connected = true
  fireEvent.click(screen.getByRole('button', { name: 'Оновити' }))
  expect(await screen.findByRole('article', { name: /Нова назва/ })).toBeTruthy()
  expect(stale()).toBeNull()
})

it('канбан: сделка перенесена, но перечитывание оборвалось — сообщение рядом с «перенесено»', async () => {
  const apis = setup()
  await renderAt('/p/alpi/deals', apis)
  const card = await screen.findByRole('article', { name: 'Альфа' })
  const change = apis.deals.changeStage
  apis.deals.changeStage = async (...args) => {
    const answer = await change(...args)
    network.connected = false
    return answer
  }
  fireEvent.click(within(card).getByRole('button', { name: /Дії/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'На етап «Контакт»' }))
  expect(await screen.findByText(STALE)).toBeTruthy()
  expect(screen.getByText(/«Альфа»/, { selector: '[role=status]' })).toBeTruthy()
})

it.each(['products', 'task-types', 'pipelines', 'api-keys', 'webhooks', 'intake-sources'])(
  'настройка %s: перечитывание оборвалось — то же сообщение',
  async (section) => {
    await renderAt(`/settings/${section}`, setup())
    await settled()
    const text = screen.getByRole('main').textContent
    network.connected = false
    await focusTab()
    expect(stale()).toBeTruthy()
    // Загруженное не изменилось: добавилось только сообщение.
    expect(screen.getByRole('main').textContent?.replace(`${STALE}Оновити`, '')).toBe(text)
    network.connected = true
    await focusTab()
    expect(stale()).toBeNull()
  },
)

/** Новое название метки «Гаряча». */
async function renameLabel(value: string) {
  const row = await screen.findByRole('listitem', { name: 'Гаряча' })
  const input = within(row).getByRole('textbox', { name: 'Назва мітки «Гаряча»' })
  fireEvent.change(input, { target: { value } })
  fireEvent.click(within(row).getByRole('button', { name: 'Перейменувати' }))
}

describe('настройка labels: справочник сам повторяет запрос', () => {
  it('первая попытка оборвалась — сообщение сразу, не после всех повторов', async () => {
    const apis = setup()
    await renderAt('/settings/labels', apis)
    const update = apis.labels.update
    apis.labels.update = async (...args) => {
      const saved = await update(...args)
      network.connected = false
      return saved
    }
    await renameLabel('Тепла')
    expect(await screen.findByText(STALE)).toBeTruthy()
    network.connected = true
    // Повтор через секунду уже удачный.
    expect(await screen.findByRole('listitem', { name: 'Тепла' }, { timeout: 5000 })).toBeTruthy()
    expect(stale()).toBeNull()
  })

  it('403, а повтор оборвался — прежние метки не возвращаются', async () => {
    const apis = setup()
    await renderAt('/settings/labels', apis)
    await screen.findByRole('listitem', { name: 'Гаряча' })
    apis.labels.list = async () => {
      network.connected = false
      throw new DealLabelsApiError(403, 'PERMISSION_DENIED')
    }
    await renameLabel('Тепла')
    await waitFor(() => expect(network.connected).toBe(false))
    // Повтор — через секунду после отказа; ждём его самого.
    await waitFor(() => expect(network.lost).toBeGreaterThan(0), { timeout: 10_000 })
    await settled()
    expect(screen.queryByRole('listitem', { name: 'Гаряча' })).toBeNull()
    expect(stale()).toBeNull()
  })
})

/** Метка прокрутки всё время на виду: браузер сообщает об этом сразу, как за ней начали следить. */
class AlwaysVisible {
  private live = true
  private readonly seen: IntersectionObserverCallback
  constructor(seen: IntersectionObserverCallback) {
    this.seen = seen
  }
  observe() {
    setTimeout(() => {
      if (!this.live) return
      this.seen([{ isIntersecting: true } as IntersectionObserverEntry], this as never)
    }, 0)
  }
  disconnect() {
    this.live = false
  }
}

describe('канбан: следующая страница колонки не пришла', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['обрыв', new TypeError('Failed to fetch')],
    ['ответ 500', new DealsApiError(500, 'INTERNAL')],
  ])('%s: метка на виду не повторяет запрос, повторяет кнопка', async (_name, failure) => {
    vi.stubGlobal('IntersectionObserver', AlwaysVisible)
    const apis = setup()
    apis.deals.pageSize = 1
    apis.deals.deals.push(fakeDeal({ title: 'Бета' }))
    let asked = 0
    let broken = true
    const page = apis.deals.stagePage
    apis.deals.stagePage = async (projectId, query) => {
      if (query.cursor === undefined) return page(projectId, query)
      asked += 1
      await new Promise((done) => setTimeout(done, 10))
      if (broken) throw failure
      return page(projectId, query)
    }
    await renderAt('/p/alpi/deals', apis)
    expect(await screen.findByText('Не вдалося завантажити ще угоди.')).toBeTruthy()
    // Метка на виду сообщает о себе сразу: повтор запроса успел бы начаться.
    await settled()
    expect(asked).toBe(1)
    // Загруженная карточка на месте; о перечитывании речи нет — его не было.
    expect(cards()).toBe(1)
    expect(stale()).toBeNull()

    broken = false
    fireEvent.click(screen.getByRole('button', { name: 'Завантажити ще' }))
    await waitFor(() => expect(cards()).toBe(2))
    expect(screen.queryByText('Не вдалося завантажити ще угоди.')).toBeNull()
    expect(asked).toBe(2)
  })

  it('после ответа 500 обычное перечитывание карточек не прячет, а его отказ прячет', async () => {
    vi.stubGlobal('IntersectionObserver', AlwaysVisible)
    const apis = setup()
    apis.deals.pageSize = 1
    apis.deals.deals.push(fakeDeal({ title: 'Бета' }))
    let broken = false
    const page = apis.deals.stagePage
    apis.deals.stagePage = async (projectId, query) => {
      await new Promise((done) => setTimeout(done, 10))
      if (broken || query.cursor !== undefined) throw new DealsApiError(500, 'INTERNAL')
      return page(projectId, query)
    }
    await renderAt('/p/alpi/deals', apis)
    expect(await screen.findByText('Не вдалося завантажити ще угоди.')).toBeTruthy()

    let least = cards()
    const watch = new MutationObserver(() => {
      least = Math.min(least, cards())
    })
    watch.observe(document.body, { childList: true, subtree: true })
    await focusTab()
    watch.disconnect()
    expect(least).toBe(1)
    expect(await screen.findByText('Не вдалося завантажити ще угоди.')).toBeTruthy()

    broken = true
    await focusTab()
    expect(cards()).toBe(0)
  })
})
