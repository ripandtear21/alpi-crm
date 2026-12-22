import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { type FakeTaskTypesApi, fakeTaskTypesApi } from './fake-task-types-api.ts'
import { fakeFieldsApi } from './fields/fake-fields-api.ts'

// Экран «Налаштування → Типи задач» (тикет crm-tasks/02) в настоящем дереве маршрутов
// (вошедший пользователь, подставные API).

async function renderAt(
  path: '/settings' | '/settings/task-types',
  {
    language = 'uk',
    api = fakeTaskTypesApi(),
  }: { language?: Language; api?: FakeTaskTypesApi } = {},
) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    taskTypes: api,
    fields: fakeFieldsApi(),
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

/** Строки типов в таблице экрана (без строки заголовков) — по порядку. */
async function typeRows(): Promise<HTMLElement[]> {
  const table = await screen.findByRole('table', { name: 'Типи задач' })
  const [, body] = within(table).getAllByRole('rowgroup')
  return within(body as HTMLElement).getAllByRole('row')
}

/** Названия типов в таблице экрана — по порядку. */
async function shownNames(): Promise<string[]> {
  return (await typeRows()).map((row) => row.getAttribute('aria-label') ?? '')
}

function iconSelect(item: HTMLElement): HTMLSelectElement {
  return within(item).getByRole('combobox', { name: /^Значок/ }) as HTMLSelectElement
}

describe('экран типов задач', () => {
  it('список по порядку со значками; архивный — с отметкой', async () => {
    await renderAt('/settings/task-types')
    expect(await shownNames()).toEqual(['Звонок 📞', 'Встреча ✅', 'Дожим'])
    const call = screen.getByRole('row', { name: 'Звонок 📞' })
    expect(iconSelect(call).value).toBe('call')
    expect(call.querySelector('svg[data-icon="call"]')).not.toBeNull()
    const archived = screen.getByRole('row', { name: 'Дожим' })
    expect(within(archived).getByText('в архіві')).toBeTruthy()
    expect(within(archived).getByRole('button', { name: 'Повернути з архіву' })).toBeTruthy()
  })

  it('компактная таблица: одна строка на тип — значок, название, «↑ ↓» и «В архів» (тикет crm-tasks/15)', async () => {
    await renderAt('/settings/task-types')
    const table = await screen.findByRole('table', { name: 'Типи задач' })
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Значок', 'Назва', 'Дії'])
    const rows = await typeRows()
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      const name = row.getAttribute('aria-label') ?? ''
      expect(within(row).getAllByRole('cell')).toHaveLength(3)
      expect(row.querySelector('svg[data-icon]')).not.toBeNull()
      expect(within(row).getByRole('combobox', { name: `Значок типу «${name}»` })).toBeTruthy()
      expect(within(row).getByRole('textbox', { name: `Назва типу «${name}»` })).toBeTruthy()
      expect(within(row).getByRole('button', { name: `Вище: ${name}` })).toBeTruthy()
      expect(within(row).getByRole('button', { name: `Нижче: ${name}` })).toBeTruthy()
      expect(
        within(row).getByRole('button', { name: /^(В архів|Повернути з архіву)$/ }),
      ).toBeTruthy()
    }
  })

  it('добавление типа со значком: в конце списка, поле очищается', async () => {
    const api = await renderAt('/settings/task-types')
    const form = await screen.findByRole('form', { name: 'Новий тип' })
    const name = within(form).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Обід з клієнтом' } })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Значок' }), {
      target: { value: 'lunch' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Додати тип' }))
    await screen.findByRole('row', { name: 'Обід з клієнтом' })
    expect(api.types.find((t) => t.name === 'Обід з клієнтом')).toMatchObject({ icon: 'lunch' })
    expect(await shownNames()).toEqual(['Звонок 📞', 'Встреча ✅', 'Дожим', 'Обід з клієнтом'])
    expect(screen.getByRole('status').textContent).toBe('Збережено.')
    expect(name.value).toBe('')
  })

  it('смена значка и переименование', async () => {
    const api = await renderAt('/settings/task-types')
    const meeting = await screen.findByRole('row', { name: 'Встреча ✅' })
    fireEvent.change(iconSelect(meeting), { target: { value: 'bell' } })
    await waitFor(() => expect(api.types.find((t) => t.name === 'Встреча ✅')?.icon).toBe('bell'))

    fireEvent.change(within(meeting).getByRole('textbox', { name: 'Назва типу «Встреча ✅»' }), {
      target: { value: 'Зустріч ✅' },
    })
    fireEvent.click(within(meeting).getByRole('button', { name: 'Перейменувати' }))
    await screen.findByRole('row', { name: 'Зустріч ✅' })
    expect(api.types.some((t) => t.name === 'Зустріч ✅' && t.icon === 'bell')).toBe(true)
  })

  it('перестановка кнопками «вище / нижче»', async () => {
    const api = await renderAt('/settings/task-types')
    const first = await screen.findByRole('row', { name: 'Звонок 📞' })
    expect(
      (within(first).getByRole('button', { name: 'Вище: Звонок 📞' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    fireEvent.click(within(first).getByRole('button', { name: 'Нижче: Звонок 📞' }))
    await waitFor(async () =>
      expect(await shownNames()).toEqual(['Встреча ✅', 'Звонок 📞', 'Дожим']),
    )
    expect([...api.types].sort((a, b) => a.position - b.position).map((t) => t.name)).toEqual([
      'Встреча ✅',
      'Звонок 📞',
      'Дожим',
    ])
  })

  it('архив и возврат из архива', async () => {
    const api = await renderAt('/settings/task-types')
    const call = await screen.findByRole('row', { name: 'Звонок 📞' })
    fireEvent.click(within(call).getByRole('button', { name: 'В архів' }))
    await within(call).findByText('в архіві')
    expect(api.types.find((t) => t.name === 'Звонок 📞')?.archivedAt).not.toBeNull()
    fireEvent.click(within(call).getByRole('button', { name: 'Повернути з архіву' }))
    await waitFor(() =>
      expect(api.types.find((t) => t.name === 'Звонок 📞')?.archivedAt).toBeNull(),
    )
  })

  it('дубль названия и отказ в праве — сообщение, введённое остаётся', async () => {
    const api = await renderAt('/settings/task-types')
    const form = await screen.findByRole('form', { name: 'Новий тип' })
    const name = within(form).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'звонок 📞' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Додати тип' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Тип задачі з такою назвою вже є.')
    expect(name.value).toBe('звонок 📞')

    api.failNextWith = 'PERMISSION_DENIED'
    fireEvent.change(name, { target: { value: 'Новий' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Додати тип' }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'Немає права «Воронки та етапи» в цьому проєкті.',
      ),
    )
    expect(name.value).toBe('Новий')
  })

  it('без права «Задачі: бачити» — сообщение вместо списка', async () => {
    await renderAt('/settings/task-types', { api: fakeTaskTypesApi({ deny: true }) })
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Немає права «Задачі: бачити» в цьому проєкті.',
    )
  })

  it('по-русски; ссылка из настроек', async () => {
    await renderAt('/settings', { language: 'ru' })
    fireEvent.click(await screen.findByRole('link', { name: 'Типы задач' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Типы задач' })).toBeTruthy()
    const form = await screen.findByRole('form', { name: 'Новый тип' })
    expect(within(form).getByRole('option', { name: 'Звонок' })).toBeTruthy()
  })
})
