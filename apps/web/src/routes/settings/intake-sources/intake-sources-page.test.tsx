import { fullPermissions, instantOf, type RolePermissions, wallClockIn } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { typePart, typeWhole } from '../../../components/date-input/type-date.ts'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { fakePreferencesApi } from '../../../format/fake-preferences-api.ts'
import type { PreferencesApi } from '../../../format/preferences-api.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { resources } from '../../../i18n/resources.ts'
import { createAppRouter } from '../../../router.tsx'
import { zoneFromOtherTab } from '../../../test/other-tab.ts'
import { projectClock } from '../../../test/project-clock.ts'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeFieldsApi } from '../fields/fake-fields-api.ts'
import { RolesApiError } from '../roles-api.ts'
import { type FakeIntakeSourcesApi, fakeIntakeSourcesApi } from './fake-intake-sources-api.ts'

// Экран «Налаштування → Джерела» (тикет crm-intake/07) в настоящем дереве маршрутов (вошедший
// пользователь, подставные API): право «інтеграції», ключ один раз, смена ключа, отключение и
// включение, журнал входящих с фильтром и сырым телом, «провести заново» только администратору,
// тексты uk и ru.

/** Кэш TanStack Query последнего renderAt: проверка, что ключа нет и в кэше мутаций. */
let lastQueryClient: QueryClient

async function renderAt(
  path: '/settings' | '/settings/intake-sources',
  {
    language = 'uk',
    permissions = fullPermissions(),
    api = fakeIntakeSourcesApi({ permissions }),
    preferences,
  }: {
    language?: Language
    permissions?: RolePermissions
    api?: FakeIntakeSourcesApi
    preferences?: PreferencesApi
  } = {},
) {
  const queryClient = new QueryClient()
  lastQueryClient = queryClient
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    fields: fakeFieldsApi({ permissions }),
    intakeSources: api,
    ...(preferences ? { preferences } : {}),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return api
}

/** Права администратора без части действий «інтеграції». */
function integrations(...actions: ('view' | 'create' | 'edit' | 'delete')[]): RolePermissions {
  const permissions = fullPermissions()
  permissions.actions.integrations = actions
  return permissions
}

const original = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard')
afterEach(() => {
  if (original) Object.defineProperty(window.navigator, 'clipboard', original)
  else Reflect.deleteProperty(window.navigator, 'clipboard')
})

function stubClipboard() {
  const spy = vi.fn(async (_text: string) => {})
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: spy },
    configurable: true,
  })
  return spy
}

const DAY = 24 * 60 * 60 * 1000

/** Сколько мутаций в кэше TanStack Query ещё держат `text` в ответе. */
function cachedMutationsWith(text: string): number {
  return lastQueryClient
    .getMutationCache()
    .getAll()
    .filter((mutation) => JSON.stringify(mutation.state.data ?? null).includes(text)).length
}

async function openJournal(name = 'Лендинг вебінару') {
  const card = await screen.findByRole('article', { name })
  fireEvent.click(within(card).getByRole('button', { name: 'Журнал вхідних' }))
  return within(card).findByRole('region', { name: 'Журнал вхідних' })
}

describe('экран источников: права', () => {
  it('с правом «інтеграції» в настройках есть пункт «Джерела»', async () => {
    await renderAt('/settings')
    expect(await screen.findByRole('link', { name: 'Джерела' })).toBeTruthy()
  })

  it('без права «інтеграції» пункта «Джерела» нет', async () => {
    await renderAt('/settings', { permissions: integrations() })
    await screen.findByRole('link', { name: 'Ролі та права' })
    // Даём правам прийти: с правом ссылка к этому времени уже есть (тест выше).
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('link', { name: 'Джерела' })).toBeNull()
  })

  it('без права прямая ссылка — «немає доступу», источники не запрашиваются', async () => {
    const api = fakeIntakeSourcesApi({ permissions: integrations() })
    const list = vi.spyOn(api, 'list')
    await renderAt('/settings/intake-sources', { permissions: integrations(), api })
    expect(await screen.findByRole('heading', { name: 'Немає доступу' })).toBeTruthy()
    expect(list).not.toHaveBeenCalled()
  })

  it('только «смотреть» — список и журнал без кнопок создания, смены ключа и отключения', async () => {
    await renderAt('/settings/intake-sources', { permissions: integrations('view') })
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    expect(screen.queryByRole('button', { name: 'Створити джерело' })).toBeNull()
    // Куда идёт регистрация — видно всем, кто видит источник; меняет только «змінювати».
    expect(card.textContent).toContain('У відкриту угоду клієнта')
    for (const name of ['Налаштувати', 'Поля угоди', 'Змінити ключ', 'Вимкнути']) {
      expect(within(card).queryByRole('button', { name })).toBeNull()
    }
    expect(within(card).getByRole('button', { name: 'Журнал вхідних' })).toBeTruthy()
  })
})

describe('экран источников: список', () => {
  it('источник — название, воронка, начало ключа, кто и когда создал, последний запрос, отключён ли', async () => {
    const api = await renderAt('/settings/intake-sources')
    const [webinar, tilda] = api.sources
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    expect(card.textContent).toContain('Продажі')
    expect(card.textContent).toContain(`${webinar?.keyPrefix}…`)
    expect(webinar?.keyPrefix).toHaveLength(12)
    expect(card.textContent).toContain('Ірина Тестова')
    expect(card.textContent).toContain('увімкнене')
    expect(card.textContent).not.toContain('запитів не було')
    const off = screen.getByRole('article', { name: tilda?.name ?? '' })
    expect(off.textContent).toContain('вимкнене')
    expect(off.textContent).toContain('запитів не було')
    expect(within(off).getByRole('button', { name: 'Увімкнути' })).toBeTruthy()
  })
})

describe('экран источников: ключ', () => {
  it('ключ сменён, а перечитать список не вышло — окно с ключом остаётся: второй раз его не показать', async () => {
    const api = await renderAt('/settings/intake-sources')
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    api.list = async () => {
      throw new RolesApiError(500, 'INTERNAL')
    }
    fireEvent.click(within(card).getByRole('button', { name: 'Змінити ключ' }))
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Змінити ключ' }),
    )
    const dialog = await screen.findByRole('dialog', { name: 'Ключ джерела «Лендинг вебінару»' })
    expect(await screen.findByText(LOAD_FAILED)).toBeTruthy()
    const key = within(dialog).getByRole('textbox', { name: 'Ключ джерела' }) as HTMLInputElement
    expect(key.value).toBe(api.issuedKeys.at(-1))
    expect(document.body.contains(dialog)).toBe(true)
  })

  it('создание показывает ключ один раз, пример curl и ссылку на API; после закрытия ключа нигде нет', async () => {
    const clipboard = stubClipboard()
    const api = await renderAt('/settings/intake-sources')
    fireEvent.click(await screen.findByRole('button', { name: 'Створити джерело' }))
    let dialog = await screen.findByRole('dialog', { name: 'Нове джерело' })
    // Без названия и воронки не создаётся; архивной воронки в выборе нет.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await waitFor(() => expect(within(dialog).getAllByText('Заповніть поле')).toHaveLength(2))
    const select = within(dialog).getByRole('combobox', { name: 'Воронка' })
    await waitFor(() =>
      expect(within(select).getByRole('option', { name: 'Продажі' })).toBeTruthy(),
    )
    expect(within(select).queryByRole('option', { name: 'Стара воронка' })).toBeNull()
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Назва/ }), {
      target: { value: 'n8n: Tilda' },
    })
    fireEvent.change(select, {
      target: {
        value: (within(select).getByRole('option', { name: 'Продажі' }) as HTMLOptionElement).value,
      },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))

    dialog = await screen.findByRole('dialog', { name: 'Ключ джерела «n8n: Tilda»' })
    const key = (within(dialog).getByRole('textbox', { name: 'Ключ джерела' }) as HTMLInputElement)
      .value
    expect(key).toBe(api.issuedKeys.at(-1))
    expect(key).toMatch(/^alpi_src_/)
    expect(dialog.textContent).toContain('більше не буде показано')
    expect(dialog.textContent).toContain('curl -X POST')
    expect(dialog.textContent).toContain('/api/intake/registrations')
    expect(dialog.textContent).toContain('$ALPI_SOURCE_KEY')
    const docs = within(dialog).getByRole('link', { name: /Опис API/ })
    expect(docs.getAttribute('href')).toBe('/api/v1/docs')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Скопіювати' }))
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith(key))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Готово' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const card = await screen.findByRole('article', { name: 'n8n: Tilda' })
    expect(card.textContent).toContain(`${key.slice(0, 12)}…`)
    expect(document.body.innerHTML).not.toContain(key)
    await waitFor(() => expect(cachedMutationsWith(key)).toBe(0))
    expect(api.calls.filter((c) => c.method === 'create')).toHaveLength(1)
  })

  it('занятое название — причина в окне создания', async () => {
    await renderAt('/settings/intake-sources')
    fireEvent.click(await screen.findByRole('button', { name: 'Створити джерело' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нове джерело' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Назва/ }), {
      target: { value: 'Лендинг вебінару' },
    })
    const select = within(dialog).getByRole('combobox', { name: 'Воронка' })
    const option = (await within(select).findByRole('option', {
      name: 'Продажі',
    })) as HTMLOptionElement
    fireEvent.change(select, { target: { value: option.value } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    expect(await within(dialog).findByText('Джерело з такою назвою вже є.')).toBeTruthy()
  })

  it('смена ключа — подтверждение «старий ключ перестане працювати одразу», затем окно нового ключа', async () => {
    const api = await renderAt('/settings/intake-sources')
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    const before = api.sources[0]?.keyPrefix ?? ''
    fireEvent.click(within(card).getByRole('button', { name: 'Змінити ключ' }))
    const confirm = await screen.findByRole('dialog', {
      name: 'Змінити ключ джерела «Лендинг вебінару»?',
    })
    expect(confirm.textContent).toContain('Старий ключ перестане працювати одразу')
    expect(api.calls.some((c) => c.method === 'reissueKey')).toBe(false)
    fireEvent.click(within(confirm).getByRole('button', { name: 'Змінити ключ' }))

    const dialog = await screen.findByRole('dialog', { name: 'Ключ джерела «Лендинг вебінару»' })
    const key = (within(dialog).getByRole('textbox', { name: 'Ключ джерела' }) as HTMLInputElement)
      .value
    expect(key).toBe(api.issuedKeys.at(-1))
    expect(dialog.textContent).toContain('Старий ключ уже не працює')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Готово' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(card.textContent).toContain(`${key.slice(0, 12)}…`))
    expect(key.slice(0, 12)).not.toBe(before)
    expect(document.body.innerHTML).not.toContain(key)
    await waitFor(() => expect(cachedMutationsWith(key)).toBe(0))
  })
})

/** Список источников не загрузился: сервер ответил ошибкой. */
const LOAD_FAILED = 'Не вдалося завантажити джерела. Оновіть сторінку.'

describe('экран источников: куда идёт регистрация (тикет crm-intake/13)', () => {
  const OPEN = 'Налаштувати'
  const DEAL_MODE = { name: 'Угода для реєстрації' }

  it('выбор меняется в окне источника: карточка показывает новый, API получает его один раз', async () => {
    const api = await renderAt('/settings/intake-sources')
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    fireEvent.click(within(card).getByRole('button', { name: OPEN }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Налаштування джерела «Лендинг вебінару»',
    })
    const select = within(dialog).getByRole('combobox', DEAL_MODE)
    expect((select as HTMLSelectElement).value).toBe('open_deal')
    expect(dialog.textContent).toContain('якщо їх кілька — до останньої зміненої')
    fireEvent.change(select, { target: { value: 'new_deal' } })
    expect(dialog.textContent).toContain('навіть якщо в клієнта вже є відкрита')
    expect(api.calls.some((c) => c.method === 'update')).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))

    expect(
      await screen.findByText('Налаштування джерела «Лендинг вебінару» збережено.'),
    ).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(card.textContent).toContain('Завжди нова угода'))
    expect(api.calls.filter((c) => c.method === 'update')).toEqual([
      { method: 'update', sourceId: api.sources[0]?.id, input: { dealMode: 'new_deal' } },
    ])
  })

  it('отказ API — причина в окне, выбор не потерян', async () => {
    const api = fakeIntakeSourcesApi()
    api.update = async () => {
      throw new RolesApiError(403, 'PERMISSION_DENIED')
    }
    await renderAt('/settings/intake-sources', { api })
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    fireEvent.click(within(card).getByRole('button', { name: OPEN }))
    const dialog = await screen.findByRole('dialog')
    const select = within(dialog).getByRole('combobox', DEAL_MODE) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'new_deal' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    expect(await within(dialog).findByText('Немає права на цю дію.')).toBeTruthy()
    expect(select.value).toBe('new_deal')
    expect(card.textContent).toContain('У відкриту угоду клієнта')
  })

  it('сервер отказал и правке, и перечитыванию списка — окно и выбор на месте, список сказал о сбое; повтор сохраняет', async () => {
    const api = fakeIntakeSourcesApi()
    const { list, update } = api
    await renderAt('/settings/intake-sources', { api })
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    fireEvent.click(within(card).getByRole('button', { name: OPEN }))
    const dialog = await screen.findByRole('dialog')
    const select = within(dialog).getByRole('combobox', DEAL_MODE) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'new_deal' } })
    const broken = async () => {
      throw new RolesApiError(500, 'INTERNAL')
    }
    api.update = broken
    api.list = broken
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    expect(await screen.findByText(LOAD_FAILED)).toBeTruthy()
    expect(
      await within(dialog).findByText('Не вдалося виконати дію. Спробуйте ще раз.'),
    ).toBeTruthy()
    // То же самое окно, а не открытое заново.
    expect(screen.getByRole('dialog')).toBe(dialog)
    expect(select.value).toBe('new_deal')

    Object.assign(api, { list, update })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const again = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    expect(again.textContent).toContain('Завжди нова угода')
  })

  it('новый источник: по умолчанию — в открытую сделку, можно выбрать «всегда новая»', async () => {
    const api = await renderAt('/settings/intake-sources')
    fireEvent.click(await screen.findByRole('button', { name: 'Створити джерело' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нове джерело' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Назва/ }), {
      target: { value: 'Консультації' },
    })
    const pipelines = within(dialog).getByRole('combobox', { name: 'Воронка' })
    const option = (await within(pipelines).findByRole('option', {
      name: 'Продажі',
    })) as HTMLOptionElement
    fireEvent.change(pipelines, { target: { value: option.value } })
    const select = within(dialog).getByRole('combobox', DEAL_MODE)
    expect((select as HTMLSelectElement).value).toBe('open_deal')
    fireEvent.change(select, { target: { value: 'new_deal' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await screen.findByRole('dialog', { name: 'Ключ джерела «Консультації»' })
    expect(api.calls.filter((c) => c.method === 'create')).toEqual([
      {
        method: 'create',
        input: { name: 'Консультації', pipelineId: option.value, dealMode: 'new_deal' },
      },
    ])
    const card = await screen.findByRole('article', { name: 'Консультації', hidden: true })
    expect(card.textContent).toContain('Завжди нова угода')
  })

  it('тексты на русском', async () => {
    await renderAt('/settings/intake-sources', { language: 'ru' })
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    expect(card.textContent).toContain('Сделка для регистрацииВ открытую сделку клиента')
    fireEvent.click(within(card).getByRole('button', { name: 'Настроить' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('option', { name: 'Всегда новая сделка' })).toBeTruthy()
  })
})

describe('экран источников: настройка (тикет crm-intake/16)', () => {
  const pick = (box: HTMLElement, name: string) =>
    fireEvent.change(box, {
      target: {
        value: (within(box).getByRole('option', { name }) as HTMLOptionElement).value,
      },
    })
  const openDialog = async (button: string) => {
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    fireEvent.click(within(card).getByRole('button', { name: button }))
    return { card, dialog: await screen.findByRole('dialog') }
  }
  const save = (dialog: HTMLElement) =>
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
  const updates = (api: FakeIntakeSourcesApi) =>
    api.calls.filter((c) => c.method === 'update').map((c) => c.input)

  it('название, воронка и этап меняются; уходит только изменённое, карточка показывает новое', async () => {
    const api = await renderAt('/settings/intake-sources')
    const { dialog } = await openDialog('Налаштувати')
    const pipeline = within(dialog).getByRole('combobox', { name: 'Воронка' })
    await within(pipeline).findByRole('option', { name: 'Заходи' })
    // Архивной воронки в выборе нет: источник стоит не в ней.
    expect(within(pipeline).queryByRole('option', { name: /Стара воронка/ })).toBeNull()
    const stage = within(dialog).getByRole('combobox', { name: 'Етап нової угоди' })
    pick(stage, 'Зателефонувати')
    // Другая воронка — свои этапы, прежний выбор сброшен на первый.
    pick(pipeline, 'Заходи')
    expect((stage as HTMLSelectElement).value).toBe('')
    expect(within(stage).queryByRole('option', { name: 'Зателефонувати' })).toBeNull()
    pick(stage, 'Підтверджено')
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Назва/ }), {
      target: { value: 'Лендинг заходу' },
    })
    save(dialog)
    const card = await screen.findByRole('article', { name: 'Лендинг заходу' })
    expect(card.textContent).toContain('ВоронкаЗаходи')
    expect(card.textContent).toContain('Етап нової угодиПідтверджено')
    const events = api.pipelineList[1]
    expect(updates(api)).toEqual([
      { name: 'Лендинг заходу', pipelineId: events?.id, stageId: events?.stages[1]?.id },
    ])
  })

  it('другая воронка без выбора этапа — её первый этап, прежний этап с ней не уходит', async () => {
    const api = fakeIntakeSourcesApi()
    const [source] = api.sources
    const [sales, events] = api.pipelineList
    const chosen = sales?.stages[1]
    if (!source || !chosen) throw new Error('нет этапа')
    source.stage = { id: chosen.id, name: chosen.name, deleted: false }
    await renderAt('/settings/intake-sources', { api })
    const { dialog } = await openDialog('Налаштувати')
    const pipeline = within(dialog).getByRole('combobox', { name: 'Воронка' })
    await within(pipeline).findByRole('option', { name: 'Заходи' })
    pick(pipeline, 'Заходи')
    save(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updates(api)).toEqual([{ pipelineId: events?.id, stageId: null }])
  })

  it('ничего не изменили — запроса нет; пустое название — причина у поля', async () => {
    const api = await renderAt('/settings/intake-sources')
    const { dialog } = await openDialog('Налаштувати')
    const name = within(dialog).getByRole('textbox', { name: /Назва/ })
    fireEvent.change(name, { target: { value: ' ' } })
    save(dialog)
    expect(await within(dialog).findByText('Заповніть поле')).toBeTruthy()
    fireEvent.change(name, { target: { value: 'Лендинг вебінару' } })
    save(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updates(api)).toEqual([])
  })

  it('этап удалён, воронка в архиве — видно в карточке и окне; название меняется без них', async () => {
    const api = fakeIntakeSourcesApi()
    const [source] = api.sources
    const archived = api.pipelineList[2]
    if (!source || !archived) throw new Error('нет источника')
    source.pipeline = { id: archived.id, name: archived.name }
    source.stage = { id: '00000000-0000-4000-9701-999999999999', name: 'Дзвінок', deleted: true }
    await renderAt('/settings/intake-sources', { api })
    const { card, dialog } = await openDialog('Налаштувати')
    expect(card.textContent).toContain('Перший етап воронки «Дзвінок» видалено')
    expect(
      await within(dialog).findByRole('option', { name: /Стара воронка \(в архіві\)/ }),
    ).toBeTruthy()
    expect(dialog.textContent).toContain('Цей етап видалено')
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Назва/ }), {
      target: { value: 'Стара форма' },
    })
    save(dialog)
    await screen.findByRole('article', { name: 'Стара форма' })
    expect(updates(api)).toEqual([{ name: 'Стара форма' }])
  })

  it('соответствие добавляется: ключи-подсказки, архивного поля нет, пустая строка — причина', async () => {
    const api = await renderAt('/settings/intake-sources')
    const { dialog } = await openDialog('Поля угоди')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Додати поле' }))
    const row = within(dialog).getByRole('listitem', { name: 'Відповідність 1' })
    save(dialog)
    expect(await within(row).findAllByText('Заповніть поле')).toHaveLength(2)
    const key = within(row).getByRole('combobox', { name: /Ключ у реєстрації/ }) as HTMLInputElement
    await waitFor(() => {
      const hints = [...(key.list?.options ?? [])].map((option) => option.value)
      expect(hints.slice(0, 2)).toEqual(['course', 'utm_source'])
      expect(hints).toContain('webinar')
      expect(hints.filter((hint) => hint === 'utm_source')).toHaveLength(1)
    })
    fireEvent.change(key, { target: { value: 'budget ' } })
    const field = within(row).getByRole('combobox', { name: /Поле угоди/ })
    expect(within(field).queryByRole('option', { name: 'Старе поле' })).toBeNull()
    pick(field, 'Бюджет')
    // Поле не из воронки источника — подсказка, не запрет.
    expect(row.textContent).toContain('У воронці джерела це поле не показується.')
    save(dialog)
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    await waitFor(() => expect(card.textContent).toContain('budget  → Бюджет'))
    expect(updates(api)).toEqual([
      { fieldsBefore: [], fields: [{ key: 'budget ', fieldId: api.fields[1]?.id }] },
    ])
  })

  it('сломанное и скрытое соответствия: отмечены, нетронутые уходят по id, убранного нет', async () => {
    const api = fakeIntakeSourcesApi()
    const [source] = api.sources
    const [city, , old] = api.fields
    if (!source || !city || !old) throw new Error('нет полей')
    source.fields = [
      { id: 'map-1', key: 'old', field: old, hidden: false, problem: 'field_archived' },
      { id: 'map-2', key: 'secret', field: null, hidden: true, problem: null },
      { id: 'map-3', key: 'city', field: city, hidden: false, problem: null },
    ]
    await renderAt('/settings/intake-sources', { api })
    const { card, dialog } = await openDialog('Поля угоди')
    expect(card.textContent).toContain('old → Старе полене працює: поле в архіві')
    expect(card.textContent).toContain('secret → поле, якого ваша роль не бачить')
    const [broken, hidden] = within(dialog).getAllByRole('listitem') as [HTMLElement, HTMLElement]
    expect(broken.textContent).toContain('Поле «Старе поле» в архіві')
    expect(
      (within(broken).getByRole('combobox', { name: /Поле угоди/ }) as HTMLSelectElement).value,
    ).toBe('')
    expect(within(hidden).queryByRole('combobox', { name: /Поле угоди/ })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Прибрати «city»' }))
    save(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updates(api)).toEqual([
      { fieldsBefore: ['map-1', 'map-2', 'map-3'], fields: [{ id: 'map-1' }, { id: 'map-2' }] },
    ])
  })

  it('у поля сменился тип — поле надо выбрать ещё раз, тогда соответствие уходит новым', async () => {
    const api = fakeIntakeSourcesApi()
    const [source] = api.sources
    const [city] = api.fields
    if (!source || !city) throw new Error('нет поля')
    source.fields = [
      { id: 'map-1', key: 'city', field: city, hidden: false, problem: 'field_type_changed' },
    ]
    await renderAt('/settings/intake-sources', { api })
    const { dialog } = await openDialog('Поля угоди')
    const field = within(dialog).getByRole('combobox', { name: /Поле угоди/ })
    await within(field).findByRole('option', { name: 'Місто' })
    expect((field as HTMLSelectElement).value).toBe('')
    expect(dialog.textContent).toContain('Поле «Місто» змінило тип')
    pick(field, 'Місто')
    save(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updates(api)).toEqual([
      { fieldsBefore: ['map-1'], fields: [{ key: 'city', fieldId: city.id }] },
    ])
  })

  it('соответствия успел изменить другой — причина в окне, введённое на месте, чужая правка цела', async () => {
    const api = fakeIntakeSourcesApi()
    const [source] = api.sources
    const [city] = api.fields
    if (!source || !city) throw new Error('нет поля')
    await renderAt('/settings/intake-sources', { api })
    const { dialog } = await openDialog('Поля угоди')
    const theirs = { id: 'map-9', key: 'theirs', field: city, hidden: false, problem: null }
    source.fields = [theirs]
    fireEvent.click(within(dialog).getByRole('button', { name: 'Додати поле' }))
    const key = within(dialog).getByRole('combobox', { name: /Ключ у реєстрації/ })
    fireEvent.change(key, { target: { value: 'mine' } })
    const field = within(dialog).getByRole('combobox', { name: /Поле угоди/ })
    await within(field).findByRole('option', { name: 'Місто' })
    pick(field, 'Місто')
    save(dialog)
    expect(await within(dialog).findByText(/тим часом змінив хтось інший/)).toBeTruthy()
    expect((key as HTMLInputElement).value).toBe('mine')
    expect((field as HTMLSelectElement).value).toBe(city.id)
    expect(source.fields).toEqual([theirs])
  })

  it('поле из группы «только чтение» не предлагается, ключ к нему не правится', async () => {
    const permissions = fullPermissions()
    const api = fakeIntakeSourcesApi({ permissions })
    const [source] = api.sources
    const [city, budget] = api.fields
    if (!source || !city || !budget) throw new Error('нет полей')
    budget.groupId = '00000000-0000-4000-9704-000000000001'
    permissions.fieldGroups[city.groupId] = 'read'
    permissions.fieldGroups[budget.groupId] = 'edit'
    source.fields = [{ id: 'map-1', key: 'city', field: city, hidden: false, problem: null }]
    await renderAt('/settings/intake-sources', { permissions, api })
    const { dialog } = await openDialog('Поля угоди')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Додати поле' }))
    const [first, field] = within(dialog).getAllByRole('combobox', { name: /Поле угоди/ })
    if (!first || !field) throw new Error('нет строк')
    await within(field).findByRole('option', { name: 'Бюджет' })
    expect(within(field).queryByRole('option', { name: 'Місто' })).toBeNull()
    expect((first as HTMLSelectElement).value).toBe(city.id)
    const keys = within(dialog).getAllByRole('combobox', { name: /Ключ у реєстрації/ })
    expect(keys.map((key) => (key as HTMLInputElement).readOnly)).toEqual([true, false])
  })

  it('роли без «сделки: изменять» поля не предлагаются, даже если группа ей открыта', async () => {
    const permissions = fullPermissions()
    permissions.actions.deals = ['view']
    const api = fakeIntakeSourcesApi({ permissions })
    const [source] = api.sources
    const [city] = api.fields
    if (!source || !city) throw new Error('нет поля')
    permissions.fieldGroups[city.groupId] = 'edit'
    source.fields = [{ id: 'map-1', key: 'city', field: city, hidden: false, problem: null }]
    await renderAt('/settings/intake-sources', { permissions, api })
    const { dialog } = await openDialog('Поля угоди')
    const key = within(dialog).getByRole('combobox', { name: /Ключ у реєстрації/ })
    await waitFor(() => expect((key as HTMLInputElement).readOnly).toBe(true))
    const field = within(dialog).getByRole('combobox', { name: /Поле угоди/ })
    expect(within(field).getAllByRole('option')).toHaveLength(2)
  })

  it('поля самой сделки (тикет crm-intake/18): сумма с валютой, дата, метки, организация — уходят своими именами', async () => {
    const api = await renderAt('/settings/intake-sources')
    const { dialog } = await openDialog('Поля угоди')
    const add = (n: number, key: string, target: string) => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Додати поле' }))
      const row = within(dialog).getByRole('listitem', { name: `Відповідність ${n}` })
      fireEvent.change(within(row).getByRole('combobox', { name: /Ключ у реєстрації/ }), {
        target: { value: key },
      })
      pick(within(row).getByRole('combobox', { name: 'Поле угоди' }), target)
      return row
    }
    const sum = add(1, 'budget', 'Сума')
    const currency = within(sum).getByRole('combobox', { name: 'Валюта' }) as HTMLSelectElement
    // Валюта по умолчанию приходит со списком валют проекта.
    await waitFor(() => expect(currency.value).toBe('EUR'))
    expect(sum.textContent).toContain('Якщо в угоді вже є сума або товари, вона не зміниться.')
    pick(currency, 'UAH')
    const day = add(2, 'start', 'Очікувана дата закриття')
    // Валюта — только у суммы.
    expect(within(day).queryByRole('combobox', { name: 'Валюта' })).toBeNull()
    expect(add(3, 'tags', 'Мітки').textContent).toContain('Нових міток CRM не створює')
    expect(add(4, 'company', 'Організація').textContent).toContain('CRM її створить')
    save(dialog)
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    await waitFor(() => expect(card.textContent).toContain('budget → Сума (UAH)'))
    expect(card.textContent).toContain('start → Очікувана дата закриття')
    expect(card.textContent).toContain('tags → Мітки')
    expect(card.textContent).toContain('company → Організація')
    expect(updates(api)).toEqual([
      {
        fieldsBefore: [],
        fields: [
          { key: 'budget', target: 'amount', currency: 'UAH' },
          { key: 'start', target: 'expectedCloseDate' },
          { key: 'tags', target: 'labelIds' },
          { key: 'company', target: 'organizationId' },
        ],
      },
    ])
  })

  it('сохранённая сумма: без правки уходит по id, со сменой валюты — новым соответствием', async () => {
    const api = fakeIntakeSourcesApi()
    const [source] = api.sources
    if (!source) throw new Error('нет источника')
    const kept = { field: null, hidden: false, problem: null }
    source.fields = [
      { id: 'map-1', key: 'budget', target: 'amount', currency: 'USD', ...kept },
      { id: 'map-2', key: 'tags', target: 'labelIds', ...kept },
    ]
    await renderAt('/settings/intake-sources', { api })
    const { dialog } = await openDialog('Поля угоди')
    const boxes = within(dialog).getAllByRole('combobox', { name: 'Поле угоди' })
    expect(boxes.map((box) => (box as HTMLSelectElement).value)).toEqual(['amount', 'labelIds'])
    const currency = within(dialog).getByRole('combobox', { name: 'Валюта' }) as HTMLSelectElement
    expect(currency.value).toBe('USD')
    await within(currency).findByRole('option', { name: 'EUR' })
    pick(currency, 'EUR')
    save(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updates(api)).toEqual([
      {
        fieldsBefore: ['map-1', 'map-2'],
        fields: [{ key: 'budget', target: 'amount', currency: 'EUR' }, { id: 'map-2' }],
      },
    ])
  })

  it('своё денежное поле (тикет crm-build/42): валюта — по желанию, у других полей её нет', async () => {
    const api = await renderAt('/settings/intake-sources')
    const [, budget, , fee] = api.fields
    const { dialog } = await openDialog('Поля угоди')
    const add = (n: number, key: string, field: string) => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Додати поле' }))
      const row = within(dialog).getByRole('listitem', { name: `Відповідність ${n}` })
      fireEvent.change(within(row).getByRole('combobox', { name: /Ключ у реєстрації/ }), {
        target: { value: key },
      })
      pick(within(row).getByRole('combobox', { name: 'Поле угоди' }), field)
      return row
    }
    const currencyIn = (row: HTMLElement) =>
      within(row).queryByRole('combobox', { name: 'Валюта' }) as HTMLSelectElement | null
    fireEvent.click(within(dialog).getByRole('button', { name: 'Додати поле' }))
    await within(dialog).findByRole('option', { name: 'Внесок' })
    fireEvent.click(within(dialog).getByRole('button', { name: /Прибрати/ }))

    const chosen = add(1, 'fee', 'Внесок')
    const currency = currencyIn(chosen)
    if (!currency) throw new Error('нет выбора валюты')
    await within(currency).findByRole('option', { name: 'UAH' })
    expect(currency.selectedOptions[0]?.textContent).toBe('Не вибрано')
    expect(chosen.textContent).toContain('Без вибору таке число не записується.')
    pick(currency, 'UAH')
    const plain = add(2, 'fee2', 'Внесок')
    expect(currencyIn(plain)?.value).toBe('')
    expect(currencyIn(add(3, 'budget', 'Бюджет'))).toBeNull()
    save(dialog)
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    await waitFor(() => expect(card.textContent).toContain('fee → Внесок (UAH)'))
    expect(card.textContent).not.toContain('fee2 → Внесок (')
    expect(updates(api)).toEqual([
      {
        fieldsBefore: [],
        fields: [
          { key: 'fee', fieldId: fee?.id, currency: 'UAH' },
          { key: 'fee2', fieldId: fee?.id },
          { key: 'budget', fieldId: budget?.id },
        ],
      },
    ])
  })

  it('сохранённая валюта своего поля: правка ключа её не теряет, к другому полю она не переходит, снять можно', async () => {
    const api = fakeIntakeSourcesApi()
    const [source] = api.sources
    const [, , , fee] = api.fields
    if (!source || !fee) throw new Error('нет поля')
    const kept = { field: fee, currency: 'USD', hidden: false, problem: null }
    source.fields = [
      { id: 'map-1', key: 'a', ...kept },
      { id: 'map-2', key: 'b', ...kept },
      { id: 'map-3', key: 'c', ...kept },
    ]
    await renderAt('/settings/intake-sources', { api })
    const { dialog } = await openDialog('Поля угоди')
    const rows = within(dialog).getAllByRole('listitem')
    const inRow = (n: number, name: string | RegExp) =>
      within(rows[n] as HTMLElement).getByRole('combobox', { name }) as HTMLSelectElement
    await within(inRow(1, 'Поле угоди')).findByRole('option', { name: 'Сума' })
    await within(inRow(2, 'Валюта')).findByRole('option', { name: 'EUR' })
    expect(inRow(0, 'Валюта').value).toBe('USD')
    fireEvent.change(inRow(0, /Ключ у реєстрації/), { target: { value: 'a2' } })
    expect(inRow(0, 'Валюта').value).toBe('USD')
    // У суммы — валюта проекта по умолчанию, а не выбранная для другого поля.
    pick(inRow(1, 'Поле угоди'), 'Сума')
    expect(inRow(1, 'Валюта').value).toBe('EUR')
    pick(inRow(2, 'Валюта'), 'Не вибрано')
    save(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updates(api)).toEqual([
      {
        fieldsBefore: ['map-1', 'map-2', 'map-3'],
        fields: [
          { key: 'a2', fieldId: fee.id, currency: 'USD' },
          { key: 'b', target: 'amount', currency: 'EUR' },
          { key: 'c', fieldId: fee.id },
        ],
      },
    ])
  })

  it('денежное поле, которое роль не меняет: валюта видна, но не выбирается', async () => {
    const permissions = fullPermissions()
    const api = fakeIntakeSourcesApi({ permissions })
    const [source] = api.sources
    const [, , , fee] = api.fields
    if (!source || !fee) throw new Error('нет поля')
    permissions.fieldGroups[fee.groupId] = 'read'
    source.fields = [
      { id: 'map-1', key: 'fee', field: fee, currency: 'USD', hidden: false, problem: null },
    ]
    await renderAt('/settings/intake-sources', { permissions, api })
    const { dialog } = await openDialog('Поля угоди')
    const currency = within(dialog).getByRole('combobox', { name: 'Валюта' }) as HTMLSelectElement
    await waitFor(() => expect(currency.disabled).toBe(true))
    expect(currency.value).toBe('USD')
  })

  it('роль без «організації: створювати» организацию не направляет, прежнее соответствие видит, но не правит', async () => {
    const permissions = fullPermissions()
    permissions.actions.organizations = ['view', 'edit']
    const api = fakeIntakeSourcesApi({ permissions })
    const [source] = api.sources
    if (!source) throw new Error('нет источника')
    source.fields = [
      {
        id: 'map-1',
        key: 'company',
        field: null,
        target: 'organizationId',
        hidden: false,
        problem: null,
      },
    ]
    await renderAt('/settings/intake-sources', { permissions, api })
    const { dialog } = await openDialog('Поля угоди')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Додати поле' }))
    const [first, added] = within(dialog).getAllByRole('combobox', { name: 'Поле угоди' })
    if (!first || !added) throw new Error('нет строк')
    expect((first as HTMLSelectElement).selectedOptions[0]?.textContent).toBe('Організація')
    expect(within(added).getByRole('option', { name: 'Мітки' })).toBeTruthy()
    expect(within(added).queryByRole('option', { name: 'Організація' })).toBeNull()
    const keys = within(dialog).getAllByRole('combobox', { name: /Ключ у реєстрації/ })
    expect(keys.map((key) => (key as HTMLInputElement).readOnly)).toEqual([true, false])
  })

  it('журнал: поле самой сделки — своим названием и причиной', async () => {
    const api = fakeIntakeSourcesApi()
    const row = api.journal.get(api.sources[0]?.id ?? '')?.[1]
    if (!row) throw new Error('нет строки')
    row.warnings = ['DEAL_FIELDS_SKIPPED']
    row.fieldIssues = [
      { key: 'budget', field: null, target: 'amount', reason: 'type' },
      { key: 'tags', field: null, target: 'labelIds', reason: 'unknown_label' },
      { key: 'tags', field: null, target: 'labelIds', reason: 'label_limit' },
      { key: 'company', field: null, target: 'organizationId', reason: 'several_organizations' },
    ]
    await renderAt('/settings/intake-sources', { api })
    const log = await openJournal()
    const list = await within(log).findByRole('list', { name: 'Не записано в поля угоди' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      'budget → Сума: значення не того типу',
      'tags → Мітки: такої мітки немає в проєкті',
      'tags → Мітки: в угоді вже найбільша кількість міток',
      'company → Організація: кілька організацій із такою назвою',
    ])
  })

  it('журнал: каждое незаполненное поле — с причиной, скрытое — без названия', async () => {
    const api = fakeIntakeSourcesApi()
    const row = api.journal.get(api.sources[0]?.id ?? '')?.[1]
    const [city] = api.fields
    if (!row || !city) throw new Error('нет строки')
    row.warnings = ['STAGE_DELETED', 'DEAL_FIELDS_SKIPPED']
    row.fieldIssues = [
      { key: 'city', field: city, reason: 'unknown_option' },
      { key: 'gone', field: null, reason: 'field_deleted' },
      { key: 'secret', field: null, reason: null },
    ]
    await renderAt('/settings/intake-sources', { api })
    const log = await openJournal()
    const list = await within(log).findByRole('list', { name: 'Не записано в поля угоди' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      'city → Місто: такого варіанта немає в списку',
      'gone → поле видалено',
      'secret → не записано в поле, якого ваша роль не бачить',
    ])
    expect(log.textContent).toContain('етап джерела видалено')
    expect(log.textContent).toContain('не всі поля угоди заповнено')
  })
})

describe('экран источников: отключение и включение', () => {
  it('«Вимкнути» и «Увімкнути» с подтверждением меняют состояние в списке', async () => {
    const api = await renderAt('/settings/intake-sources')
    const card = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    fireEvent.click(within(card).getByRole('button', { name: 'Вимкнути' }))
    let confirm = await screen.findByRole('dialog', {
      name: 'Вимкнути джерело «Лендинг вебінару»?',
    })
    // Отмена ничего не меняет.
    fireEvent.click(within(confirm).getByRole('button', { name: 'Скасувати' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls.some((c) => c.method === 'disable')).toBe(false)
    expect(card.textContent).toContain('увімкнене')

    fireEvent.click(within(card).getByRole('button', { name: 'Вимкнути' }))
    confirm = await screen.findByRole('dialog', { name: 'Вимкнути джерело «Лендинг вебінару»?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Вимкнути' }))
    expect(await screen.findByText('Джерело «Лендинг вебінару» вимкнено.')).toBeTruthy()
    const disabled = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    await waitFor(() => expect(disabled.textContent).toContain('вимкнене'))

    fireEvent.click(await within(disabled).findByRole('button', { name: 'Увімкнути' }))
    confirm = await screen.findByRole('dialog', { name: 'Увімкнути джерело «Лендинг вебінару»?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Увімкнути' }))
    expect(await screen.findByText('Джерело «Лендинг вебінару» увімкнено.')).toBeTruthy()
    const enabled = await screen.findByRole('article', { name: 'Лендинг вебінару' })
    await waitFor(() => expect(enabled.textContent).toContain('увімкнене'))
    expect(
      api.calls
        .filter((c) => !['requests', 'replayStatus'].includes(c.method))
        .map((c) => c.method),
    ).toEqual(['disable', 'enable'])
  })
})

describe('экран источников: журнал входящих', () => {
  it('принятый запрос, повтор и ошибка — с итогом, кодом и event_id; ссылки на контакт и сделку', async () => {
    await renderAt('/settings/intake-sources')
    const log = await openJournal()
    const rows = await within(log).findAllByRole('listitem')
    expect(rows).toHaveLength(5)
    const [replayed, marked, error, repeat, accepted] = rows as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ]
    // Время запроса — модулем формата, с секундами (тикет crm-pipedrive-look/40).
    expect(accepted.getAttribute('aria-label')).toMatch(/^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2} · /)
    expect(accepted.textContent).toContain('прийнято')
    expect(accepted.textContent).toContain('код 201')
    expect(accepted.textContent).toContain('form-0001')
    expect(accepted.textContent).toContain('відповідального не знайдено')
    expect(accepted.textContent).toContain('Реєстрація 00000000')
    expect(within(accepted).getByRole('link', { name: 'Контакт' }).getAttribute('href')).toMatch(
      /\/contacts\/00000000-0000-4000-9a00-000000000002$/,
    )
    expect(within(accepted).getByRole('link', { name: 'Угода' }).getAttribute('href')).toMatch(
      /\/deals\/00000000-0000-4000-9a00-000000000003$/,
    )
    expect(repeat.textContent).toContain('повтор')
    expect(repeat.textContent).toContain('код 200')
    expect(error.textContent).toContain('помилка')
    expect(error.textContent).toContain('код 400')
    expect(error.textContent).toContain('INVALID_EVENT_ID')
    // Предупреждения заявки — словами, незнакомое странице — кодом (тикет crm-intake/15).
    expect(marked.textContent).toContain('номер неповний')
    expect(marked.textContent).toContain('без контактів')
    expect(marked.textContent).toContain('email з помилкою')
    expect(marked.textContent).not.toMatch(/PHONE_INVALID|EMAIL_INVALID/)
    expect(marked.textContent).toContain('NEWER_WARNING')
    // Проведённая заново строка ссылается на исходную.
    expect(replayed.textContent).toContain('Проведено заново')
    const link = within(replayed).getByRole('link', { name: 'вихідний запит' })
    expect(link.getAttribute('href')).toBe(`#${accepted.id}`)
  })

  it('фильтр по итогу — только строки с этим итогом', async () => {
    const api = await renderAt('/settings/intake-sources')
    const log = await openJournal()
    await within(log).findAllByRole('listitem')
    fireEvent.change(within(log).getByRole('combobox', { name: 'Підсумок' }), {
      target: { value: 'error' },
    })
    await waitFor(() => expect(within(log).getAllByRole('listitem')).toHaveLength(1))
    expect(within(log).getByRole('listitem').textContent).toContain('INVALID_EVENT_ID')
    expect(api.calls.at(-1)).toMatchObject({ method: 'requests', input: { outcome: 'error' } })
    fireEvent.change(within(log).getByRole('combobox', { name: 'Підсумок' }), {
      target: { value: 'repeat' },
    })
    await waitFor(() => expect(within(log).getAllByRole('listitem')).toHaveLength(2))
  })

  it('раскрытая строка показывает сырое тело как пришло', async () => {
    const api = await renderAt('/settings/intake-sources')
    const log = await openJournal()
    const rows = await within(log).findAllByRole('listitem')
    const error = rows[1] as HTMLElement
    const raw = api.journal.get(api.sources[0]?.id ?? '')?.[1]?.body ?? ''
    expect(error.textContent).not.toContain(raw)
    fireEvent.click(within(error).getByRole('button', { name: 'Тіло запиту' }))
    const body = (await within(error).findByRole('region', { name: 'Тіло запиту' })).querySelector(
      'pre',
    )
    expect(body?.textContent).toBe(raw)
  })

  it('пустой журнал — «Запитів немає»', async () => {
    await renderAt('/settings/intake-sources')
    const log = await openJournal('Tilda: старі форми')
    expect(await within(log).findByText('Запитів немає.')).toBeTruthy()
  })
})

describe('экран источников: провести заново', () => {
  const region = () => screen.findByRole('region', { name: 'Провести заново вхідні' })

  it('не администратору проекта раздела и кнопки нет', async () => {
    const api = fakeIntakeSourcesApi({ isAdmin: false })
    const status = vi.spyOn(api, 'replayStatus')
    await renderAt('/settings/intake-sources', { api })
    await screen.findByRole('article', { name: 'Лендинг вебінару' })
    await waitFor(() => expect(status).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('region', { name: 'Провести заново вхідні' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Провести заново вхідні з моменту…' })).toBeNull()
  })

  it('дата старше 30 дней не принимается: запрос не уходит', async () => {
    const api = await renderAt('/settings/intake-sources')
    const section = await region()
    fireEvent.click(
      within(section).getByRole('button', { name: 'Провести заново вхідні з моменту…' }),
    )
    expect(await within(section).findByText('Вкажіть дату й час.')).toBeTruthy()
    fireEvent.change(within(section).getByLabelText('З моменту'), {
      target: { value: projectClock.toLocalInput(Date.now() - 31 * DAY) },
    })
    fireEvent.click(
      within(section).getByRole('button', { name: 'Провести заново вхідні з моменту…' }),
    )
    expect(
      await within(section).findByText('Момент має бути не давніше ніж 30 днів тому.'),
    ).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.calls.some((c) => c.method === 'replay')).toBe(false)
  })

  // Тикет crm-pipedrive-look/87.
  it('недописанный момент и год вне границ — свой текст у поля, подтверждения нет; дописали — есть', async () => {
    const api = await renderAt('/settings/intake-sources')
    const section = await region()
    const input = within(section).getByLabelText('З моменту')
    const submit = () =>
      fireEvent.click(
        within(section).getByRole('button', { name: 'Провести заново вхідні з моменту…' }),
      )
    typePart(input)
    submit()
    expect(await within(section).findByText('Введіть дату й час повністю.')).toBeTruthy()
    const moment = projectClock.toLocalInput(Date.now() - DAY)
    for (const year of ['20265', '0026']) {
      typeWhole(input, `${year}${moment.slice(4)}`)
      expect(within(section).queryByRole('alert')).toBeNull()
      submit()
      expect(await within(section).findByText('Рік має бути від 1800 до 2999.')).toBeTruthy()
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.calls.some((c) => c.method === 'replay')).toBe(false)

    typeWhole(input, moment)
    submit()
    expect(await screen.findByRole('dialog', { name: /^Провести заново вхідні з / })).toBeTruthy()
  })

  // Тикет crm-build/35: поле стоит на экране постоянно, а не открывается окном.
  it('момент — своими часами; пояс сменили в другой вкладке — введённый момент прежний', async () => {
    const mine = 'America/New_York'
    const preferences = fakePreferencesApi({ timeZone: mine })
    const api = await renderAt('/settings/intake-sources', { preferences })
    const section = await region()
    const { date } = wallClockIn(mine, new Date(Date.now() - 2 * DAY))
    fireEvent.change(within(section).getByLabelText('З моменту'), {
      target: { value: `${date}T09:15` },
    })
    expect(within(section).queryByText(/^Часовий пояс цього поля/)).toBeNull()
    await zoneFromOtherTab(preferences, 'user-1', 'Asia/Tokyo')
    // На экране уже другой пояс — у поля сказано, чьими часами введено.
    expect(within(section).getByText(/^Часовий пояс цього поля: America\/New York/)).toBeTruthy()
    fireEvent.click(
      within(section).getByRole('button', { name: 'Провести заново вхідні з моменту…' }),
    )
    // Подтверждают то же время, что введено.
    const confirm = await screen.findByRole('dialog', { name: /^Провести заново вхідні з .*09:15/ })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Провести заново' }))
    await waitFor(() => expect(api.calls.some((c) => c.method === 'replay')).toBe(true))
    expect(api.calls.find((c) => c.method === 'replay')?.input).toBe(
      instantOf({ date, time: '09:15' }, mine).toISOString(),
    )
  })

  it('подтверждение с пояснением, ход, затем итог', async () => {
    const api = fakeIntakeSourcesApi({ replayRunningPolls: 1 })
    await renderAt('/settings/intake-sources', { api })
    const section = await region()
    const since = projectClock.toLocalInput(Date.now() - 2 * DAY)
    fireEvent.change(within(section).getByLabelText('З моменту'), { target: { value: since } })
    fireEvent.click(
      within(section).getByRole('button', { name: 'Провести заново вхідні з моменту…' }),
    )
    const confirm = await screen.findByRole('dialog', { name: /^Провести заново вхідні з / })
    expect(confirm.textContent).toContain(
      'Повтор безпечний: вже прийняті реєстрації не задвояться.',
    )
    fireEvent.click(within(confirm).getByRole('button', { name: 'Провести заново' }))
    expect(await within(section).findByText(/^Виконується: вхідні з /)).toBeTruthy()
    expect(api.calls.filter((c) => c.method === 'replay')).toEqual([
      {
        method: 'replay',
        input: projectClock.fromLocalInput(since),
      },
    ])
    // Ход перечитывается сам, пока не придёт итог.
    expect(
      await within(section).findByText(
        /^Готово: вхідні з .*прийнято: 1, повторів: 3, помилок: 1$/,
        undefined,
        { timeout: 5000 },
      ),
    ).toBeTruthy()
  })
})

describe('экран источников: провести заново — сбои', () => {
  const region = () => screen.findByRole('region', { name: 'Провести заново вхідні' })

  it('задача не завершилась — «Не завершилося», ход больше не перечитывается', async () => {
    const api = fakeIntakeSourcesApi({ replayFails: true })
    await renderAt('/settings/intake-sources', { api })
    const section = await region()
    fireEvent.change(within(section).getByLabelText('З моменту'), {
      target: { value: projectClock.toLocalInput(Date.now() - DAY) },
    })
    fireEvent.click(
      within(section).getByRole('button', { name: 'Провести заново вхідні з моменту…' }),
    )
    const confirm = await screen.findByRole('dialog', { name: /^Провести заново вхідні з / })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Провести заново' }))
    expect(await within(section).findByText(/^Не завершилося: вхідні з /)).toBeTruthy()
    expect(within(section).queryByText(/^Виконується/)).toBeNull()
    const polls = api.calls.filter((c) => c.method === 'replayStatus').length
    await new Promise((resolve) => setTimeout(resolve, 3500))
    expect(api.calls.filter((c) => c.method === 'replayStatus').length).toBe(polls)
  }, 10_000)

  it('сбой запроса хода (не 403) — раздел с сообщением, а не пропавшая кнопка', async () => {
    await renderAt('/settings/intake-sources', {
      api: fakeIntakeSourcesApi({ replayStatusError: 500 }),
    })
    const section = await region()
    expect(await within(section).findByRole('alert')).toBeTruthy()
    expect(section.textContent).toContain('Не вдалося дізнатися стан повторного проведення.')
  })
})

describe('экран источников: языки', () => {
  it('тексты на русском', async () => {
    await renderAt('/settings/intake-sources', { language: 'ru' })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Источники')
    const card = await screen.findByRole('article', { name: 'Tilda: старі форми' })
    expect(card.textContent).toContain('отключён')
    expect(within(card).getByRole('button', { name: 'Включить' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Создать источник' })).toBeTruthy()
    expect(
      await screen.findByRole('button', { name: 'Провести заново входящие с момента…' }),
    ).toBeTruthy()
  })

  it('все строки экрана есть в uk и ru и не пустые', () => {
    function entries(value: unknown, prefix = ''): [string, unknown][] {
      if (typeof value !== 'object' || value === null) return [[prefix, value]]
      return Object.entries(value).flatMap(([key, nested]) =>
        entries(nested, prefix ? `${prefix}.${key}` : key),
      )
    }
    const uk = entries(resources.uk['intake-sources'])
    const ru = entries(resources.ru['intake-sources'])
    expect(ru.map(([key]) => key).sort()).toEqual(uk.map(([key]) => key).sort())
    for (const [key, value] of [...uk, ...ru]) {
      expect(typeof value === 'string' && value.trim() !== '', key).toBe(true)
    }
  })
})

describe('просмотры вебинара без клиента (тикет crm-intake/17)', () => {
  it('над журналом источника: вебинар, телефон и email как пришли, время и минуты; пусто — сказано', async () => {
    const api = fakeIntakeSourcesApi()
    api.unlinked.set(api.sources[0]?.id ?? '', [
      {
        id: '00000000-0000-4000-9b00-000000000001',
        receivedAt: '2026-12-01T12:05:00.000Z',
        webinar: 'Продажі 2027',
        startedAt: '2026-12-01T10:00:00.000Z',
        finishedAt: null,
        minutes: 58,
        phone: '067 000 00 00',
        dialCode: '+380',
        email: 'olena@example.com',
        eventId: 'view-1',
      },
    ])
    await renderAt('/settings/intake-sources', { api })
    await openJournal()
    const views = await screen.findByRole('region', { name: 'Перегляди без клієнта' })
    const row = await within(views).findByRole('listitem')
    expect(row.textContent).toContain('Продажі 2027')
    expect(row.textContent).toContain('+380 067 000 00 00')
    expect(row.textContent).toContain('olena@example.com')
    expect(row.textContent).toContain('Переглянуто: 58 хв')
    expect(row.textContent).not.toContain('Вийшов')

    const empty = await screen.findByRole('article', { name: 'Tilda: старі форми' })
    fireEvent.click(within(empty).getByRole('button', { name: 'Журнал вхідних' }))
    expect(await within(empty).findByText('Таких переглядів немає.')).toBeTruthy()
  })
})
