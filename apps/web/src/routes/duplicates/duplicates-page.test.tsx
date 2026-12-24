import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
} from '../../components/project-switcher/fake-projects-api.ts'
import { tasksQueryKey } from '../../components/task-form/tasks-api-context.tsx'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { setViewportWidth } from '../../test/viewport.ts'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import type { MergeableDeals } from '../contacts/merge/merges-api.tsx'
import type { DuplicateGroup } from './duplicates-api.ts'
import { createFakeDuplicatesApi, type FakeDuplicatesApi } from './fake-duplicates-api.ts'

// Экран «Дублі» и счётчик в шапке (тикет crm-intake/05) в настоящем дереве маршрутов (вошедший
// пользователь, подставные API): группы с причинами и предпросмотром, «Об'єднати» —
// последовательные слияния в выбранную запись с откатом каждого, «Не дубль», тексты uk и ru,
// 375 px.

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`

const contact = (n: number, firstName: string, createdAt: string, phones = ['+380671234567']) => ({
  id: ID(n),
  firstName,
  lastName: 'Коваленко',
  phones,
  emails: [],
  createdAt,
})

/** Три контакта: 1–2 по телефону, 2–3 по отметке «можливий дубль». */
const THREE: DuplicateGroup = {
  id: ID(1),
  recordIds: [ID(1), ID(2), ID(3)],
  reasons: ['mark', 'phone'],
  pairs: [
    { aId: ID(1), bId: ID(2), reasons: ['phone'] },
    { aId: ID(2), bId: ID(3), reasons: ['mark'] },
  ],
  foundAt: '2026-11-20T10:00:00.000Z',
  records: [
    contact(1, 'Олена', '2026-01-01T00:00:00.000Z'),
    contact(2, 'Олена', '2025-06-01T00:00:00.000Z'),
    contact(3, 'Олена К.', '2026-03-01T00:00:00.000Z', []),
  ],
}

/** Два контакта по email. */
const TWO: DuplicateGroup = {
  id: ID(7),
  recordIds: [ID(7), ID(8)],
  reasons: ['email'],
  pairs: [{ aId: ID(7), bId: ID(8), reasons: ['email'] }],
  foundAt: '2026-11-21T10:00:00.000Z',
  records: [
    contact(7, 'Ігор', '2026-01-01T00:00:00.000Z'),
    contact(8, 'Ігор М.', '2026-02-01T00:00:00.000Z', []),
  ],
}

async function renderAt(
  path: string,
  {
    language = 'uk',
    api = createFakeDuplicatesApi([THREE, TWO]),
    queryClient = new QueryClient(),
  }: { language?: Language; api?: FakeDuplicatesApi; queryClient?: QueryClient } = {},
) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    duplicates: api,
    duplicatesCounter: api,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return api
}

afterEach(() => {
  setViewportWidth(1280)
})

describe('экран «Дублі»', () => {
  it('группы с причинами, записями и парами; счётчик в шапке и пункт меню ведут на экран', async () => {
    await renderAt('/duplicates')
    const counter = await screen.findByRole('link', { name: 'Дублів: 2' })
    expect(counter.getAttribute('href')).toBe('/p/alpi/duplicates')
    expect(screen.getByRole('link', { name: 'Дублі' }).getAttribute('href')).toBe(
      '/p/alpi/duplicates',
    )

    expect(await screen.findByRole('heading', { level: 1, name: 'Дублі' })).toBeTruthy()
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    // Причина — меткой группы и у своей пары.
    expect(within(group).getAllByText('Однаковий телефон')).toHaveLength(2)
    expect(within(group).getAllByText('Позначка «можливий дубль»')).toHaveLength(2)
    expect(within(group).getAllByRole('link', { name: /Олена/ })).toHaveLength(3)
    expect(within(group).getAllByRole('button', { name: /^Не дубль/ })).toHaveLength(2)

    // Дубли бывают только у контактов: вкладок нет (тикет crm-deals/17).
    expect(screen.queryByRole('tab')).toBeNull()
  })

  // Тикет crm-deals/31.
  it.each([
    ['имени', 'Ігор'],
    ['части номера', '123 45'],
    ['email', 'ihor@'],
  ])('поиск по %s: остаётся группа, где подходит запись', async (_label, q) => {
    const ihor = {
      ...TWO,
      records: TWO.records.map((record, n) => ({
        ...record,
        phones: n === 0 ? ['050 123 45 67'] : [],
        emails: n === 0 ? ['ihor@example.com'] : [],
      })),
    }
    const olena = {
      ...THREE,
      records: THREE.records.map((record) => ({ ...record, phones: ['044 555 01 02'] })),
    }
    await renderAt('/duplicates', { api: createFakeDuplicatesApi([olena, ihor]) })
    await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Знайти клієнта' }), {
      target: { value: q },
    })
    await waitFor(() =>
      expect(screen.queryByRole('article', { name: 'Група схожих записів: 3' })).toBeNull(),
    )
    expect(await screen.findByRole('article', { name: 'Група схожих записів: 2' })).toBeTruthy()
  })

  it('поиск: ничего не нашлось — своё сообщение; одна буква и очищенное поле — весь список', async () => {
    const api = await renderAt('/duplicates')
    const search = await screen.findByRole('searchbox', { name: 'Знайти клієнта' })
    fireEvent.change(search, { target: { value: 'Немає такого' } })
    expect(await screen.findByText('Нічого не знайдено')).toBeTruthy()
    expect(screen.getByRole('searchbox')).toBe(search)
    // Счётчик в шапке поиск не меняет.
    expect(screen.getByRole('link', { name: 'Дублів: 2' })).toBeTruthy()
    fireEvent.change(search, { target: { value: 'О' } })
    await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.change(search, { target: { value: '' } })
    expect(await screen.findAllByRole('article')).toHaveLength(2)
    expect(api.calls).toEqual(['search Немає такого'])
  })

  // Тикет crm-build/19: номер целиком на одной строке, перенос — между номерами и email.
  it('телефоны записи — в элементах без переноса, в группе и в окне слияния', async () => {
    const records = [
      { ...contact(1, 'Олена', '2026-01-01T00:00:00.000Z'), emails: ['olena@example.com'] },
      // Номер без «+» — как введён (тикет crm-deals/19).
      contact(2, 'Олена', '2025-06-01T00:00:00.000Z', ['+380671234567', '050 111-22-33']),
    ]
    const pair: DuplicateGroup = {
      ...THREE,
      recordIds: [ID(1), ID(2)],
      reasons: ['phone'],
      pairs: [{ aId: ID(1), bId: ID(2), reasons: ['phone'] }],
      records,
    }
    await renderAt('/duplicates', { api: createFakeDuplicatesApi([pair]) })
    const shown = (root: HTMLElement) =>
      [...root.querySelectorAll('.duplicates__meta')].map((meta) => ({
        text: meta.textContent,
        phones: [...meta.querySelectorAll('.whitespace-nowrap')].map((n) => n.textContent),
      }))
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 2' })
    expect(shown(group).slice(0, 2)).toEqual([
      { text: '+380671234567 · olena@example.com', phones: ['+380671234567'] },
      { text: '+380671234567 · 050 111-22-33', phones: ['+380671234567', '050 111-22-33'] },
    ])

    fireEvent.click(within(group).getAllByRole('button', { name: /^Об'єднати/ })[0] as HTMLElement)
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати записи" })
    const kept = shown(dialog).slice(0, 2)
    expect(kept.map((record) => record.phones)).toEqual([
      ['+380671234567'],
      ['+380671234567', '050 111-22-33'],
    ])
    expect(kept[0]?.text).toMatch(/ · \+380671234567 · olena@example\.com$/)
    expect(kept[1]?.text).toMatch(/ · \+380671234567 · 050 111-22-33$/)
  })

  it("«Об'єднати» группу из трёх: предпросмотр, два слияния в выбранную, откат каждого", async () => {
    const api = await renderAt('/duplicates')
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.click(within(group).getByRole('button', { name: "Об'єднати всі (3)" }))
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати записи" })
    // По умолчанию остаётся самая старая запись (2); выбираем первую.
    const keep = within(dialog).getAllByRole('radio') as HTMLInputElement[]
    expect(keep.map((radio) => radio.checked)).toEqual([false, true, false])
    fireEvent.click(keep[0] as HTMLInputElement)
    await within(dialog).findAllByText('угоди: 2')
    expect(api.calls).toContain(`preview ${ID(1)} ${ID(2)}`)
    expect(api.calls).toContain(`preview ${ID(1)} ${ID(3)}`)

    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати (2)" }))
    await within(dialog).findByText("«Олена К. Коваленко» об'єднано в «Олена Коваленко».")
    expect(api.calls.filter((call) => call.startsWith('merge'))).toEqual([
      `merge ${ID(1)} ${ID(2)}`,
      `merge ${ID(1)} ${ID(3)}`,
    ])
    const undo = within(dialog).getAllByRole('button', { name: "Скасувати об'єднання" })
    expect(undo).toHaveLength(2)
    // Кнопки отката доступны, когда слияния закончились и группы перечитаны.
    await waitFor(() => expect((undo[1] as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(undo[1] as HTMLElement)
    await waitFor(() => expect(api.calls).toContain('undo merge-2'))
    expect(api.calls).not.toContain('undo merge-1')
    await waitFor(() =>
      expect(within(dialog).getAllByRole('button', { name: "Скасувати об'єднання" })).toHaveLength(
        1,
      ),
    )
  })

  // Тикет crm-pipedrive-look/88: задачи переходят вместе с заметками и файлами.
  it('задачи: число в предпросмотре, после слияния и отката прежний список из кэша забыт', async () => {
    const queryClient = new QueryClient()
    const list = [...tasksQueryKey(PROJECT_ALPI.id), 'list', 'прежний экран']
    queryClient.setQueryData(list, ['задача'])
    const api = await renderAt('/duplicates', { queryClient })
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.click(within(group).getByRole('button', { name: "Об'єднати всі (3)" }))
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати записи" })
    expect(await within(dialog).findAllByText('задачі: 4')).toHaveLength(2)
    expect(within(dialog).queryByText(/поза вашим доступом/)).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати (2)" }))
    const undo = await within(dialog).findAllByRole('button', { name: "Скасувати об'єднання" })
    await waitFor(() => expect((undo[0] as HTMLButtonElement).disabled).toBe(false))
    expect(queryClient.getQueryData(list)).toBeUndefined()

    queryClient.setQueryData(list, ['задача'])
    fireEvent.click(undo[0] as HTMLElement)
    await waitFor(() => expect(api.calls).toContain('undo merge-1'))
    await waitFor(() => expect(queryClient.getQueryData(list)).toBeUndefined())
  })

  // Тикет crm-pipedrive-look/70: предпросмотр уже слитой пары API отвечает 404 CONTACT_MERGED.
  it('после слияния, отката и закрытия окна предпросмотр слитой пары не запрашивается', async () => {
    const api = await renderAt('/duplicates')
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.click(within(group).getByRole('button', { name: "Об'єднати всі (3)" }))
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати записи" })
    await within(dialog).findAllByText('угоди: 2')
    const previews = () => api.calls.filter((call) => call.startsWith('preview'))
    expect(previews()).toHaveLength(2)

    const undoButtons = () =>
      within(dialog).getAllByRole('button', {
        name: "Скасувати об'єднання",
      }) as HTMLButtonElement[]
    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати (2)" }))
    // Кнопки отката доступны, когда слияния закончились и группы перечитаны.
    await waitFor(() => expect(undoButtons().map((b) => b.disabled)).toEqual([false, false]))
    expect(previews()).toHaveLength(2)

    fireEvent.click(undoButtons()[1] as HTMLButtonElement)
    await waitFor(() => expect(undoButtons().map((b) => b.disabled)).toEqual([false]))
    expect(previews()).toHaveLength(2)

    fireEvent.click(
      within(dialog).getAllByRole('button', { name: 'Закрити' }).at(-1) as HTMLElement,
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // Список групп после закрытия перечитан: лишние запросы ушли бы вместе с ним.
    await waitFor(() =>
      expect(screen.queryByRole('article', { name: 'Група схожих записів: 3' })).toBeNull(),
    )
    expect(previews()).toHaveLength(2)
  })

  it('отказ в слиянии: ни одна пара не слита — предпросмотр перечитывается', async () => {
    const api = await renderAt('/duplicates')
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.click(within(group).getByRole('button', { name: "Об'єднати всі (3)" }))
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати записи" })
    await within(dialog).findAllByText('угоди: 2')
    const previews = () => api.calls.filter((call) => call.startsWith('preview'))
    api.failNext('MERGE_RETRY')
    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати (2)" }))
    await within(dialog).findByRole('alert')
    await waitFor(() => expect(previews()).toHaveLength(4))
  })

  // Тикет crm-deals/17: по умолчанию открытые сделки в одной воронке остаются открытыми.
  describe('открытые сделки контактов в одной воронке', () => {
    const dealOf = (id: string) => ({
      id,
      title: `Угода ${id}`,
      amount: 100,
      currency: 'UAH',
      createdAt: '2026-03-12T10:00:00.000Z',
    })
    const dealsOf = (survivor: string, hidden: string) => ({
      pipeline: { id: 'pipeline-1', name: 'Продажі' },
      survivorDeals: [dealOf(survivor)],
      mergedDeals: [dealOf(hidden)],
    })

    const DROPPED =
      "Список угод змінився, і пари з угодами, яких у ньому вже немає, не об'єднуються. Перевірте вибір і об'єднайте ще раз."
    /** Человек вернулся на вкладку: предпросмотры в окне перечитываются сами. */
    const comeBack = () => fireEvent(window, new Event('visibilitychange'))

    /** Остаётся контакт 2 (самый старый) со сделкой `k`; у контакта 1 — сделка `a`, у 3 — `c`. */
    async function openPairs() {
      /** Что ответит предпросмотр; тест меняет, пока окно открыто. */
      const deals: Record<string, MergeableDeals[]> = {
        [ID(1)]: [dealsOf('k', 'a')],
        [ID(3)]: [dealsOf('k', 'c')],
      }
      const api = createFakeDuplicatesApi([THREE], undefined, deals)
      await renderAt('/duplicates', { api })
      const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
      fireEvent.click(within(group).getByRole('button', { name: "Об'єднати всі (3)" }))
      const dialog = await screen.findByRole('dialog', { name: "Об'єднати записи" })
      await waitFor(() =>
        expect(
          within(dialog).getAllByRole('region', { name: 'Відкриті угоди в одній воронці' }),
        ).toHaveLength(2),
      )
      const choice = (hidden: string) =>
        within(dialog).getByRole('combobox', {
          name: new RegExp(`^Що зробити з угодою «Угода ${hidden}» \\(100.*12\\.03\\.2026\\)$`),
        }) as HTMLSelectElement
      const pair = (hidden: string) => fireEvent.change(choice(hidden), { target: { value: 'k' } })
      const swap = (hidden: string) =>
        fireEvent.click(
          within(dialog).getByRole('button', {
            name: new RegExp(
              `^Поміняти, яка угода залишиться: «Угода k» \\(.+\\) чи «Угода ${hidden}» \\(.+\\)$`,
            ),
          }),
        )
      const click = () =>
        fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати (2)" }))
      const merged = () => api.calls.filter((call) => call.startsWith('merge'))
      const confirm = async () => {
        click()
        await waitFor(() => expect(merged()).toHaveLength(2))
        return merged()
      }
      /** Сообщения рядом с кнопками окна: подвал виден при любой прокрутке списка. */
      const messages = () =>
        [...dialog.querySelectorAll('.ui-dialog__foot [role="alert"]')].map((n) => n.textContent)
      return { api, deals, dialog, choice, pair, swap, confirm, click, merged, messages }
    }

    it('пары не выбраны — слияния уходят без них', async () => {
      const { confirm } = await openPairs()
      expect(await confirm()).toEqual([`merge ${ID(2)} ${ID(1)}`, `merge ${ID(2)} ${ID(3)}`])
    })

    it('одна сделка остаётся в двух парах подряд — обе уходят', async () => {
      const { pair, confirm } = await openPairs()
      pair('a')
      pair('c')
      expect(await confirm()).toEqual([
        `merge ${ID(2)} ${ID(1)} pairs=k<a`,
        `merge ${ID(2)} ${ID(3)} pairs=k<c`,
      ])
    })

    it('сделку скрывает пара другой записи — её пары сняты и недоступны', async () => {
      const { choice, pair, swap, confirm } = await openPairs()
      pair('c')
      pair('a')
      swap('a')
      expect(choice('c').value).toBe('')
      const [, hidden] = choice('c').options
      expect(hidden?.disabled).toBe(true)
      expect(hidden?.textContent).toMatch(/^Уже в іншій парі: «Угода k»/)
      expect(await confirm()).toEqual([
        `merge ${ID(2)} ${ID(1)} pairs=a<k`,
        `merge ${ID(2)} ${ID(3)}`,
      ])
    })

    it('сделку пары закрыли, сервер отказал — сообщение у кнопок до повтора, сделка снова свободна, повтор уходит без пары', async () => {
      const { api, deals, dialog, choice, pair, swap, click, merged, messages } = await openPairs()
      pair('a')
      swap('a')
      expect(choice('c').options[1]?.disabled).toBe(true)
      // Сделку `a` закрыли; у контакта 1 осталась другая.
      deals[ID(1)] = [dealsOf('k', 'b')]
      api.failNext('MERGE_DEAL_PAIR_INVALID', 422)
      click()
      await waitFor(() => expect(choice('b').value).toBe(''))
      expect(choice('c').options[1]?.disabled).toBe(false)
      expect(choice('c').options[1]?.textContent).toMatch(/^Об'єднати з «Угода k»/)
      expect(messages()).toEqual([DROPPED])
      expect(within(dialog).getAllByText(/^Список угод змінився/)).toHaveLength(1)

      click()
      await waitFor(() =>
        expect(merged()).toEqual([
          `merge ${ID(2)} ${ID(1)} pairs=a<k`,
          `merge ${ID(2)} ${ID(1)}`,
          `merge ${ID(2)} ${ID(3)}`,
        ]),
      )
    })

    it('список обновился сам: первое нажатие не сливает, а говорит о снятой паре, второе уходит без неё', async () => {
      const { deals, choice, pair, click, merged, messages } = await openPairs()
      pair('a')
      pair('c')
      deals[ID(1)] = [dealsOf('k', 'b')]
      comeBack()
      await waitFor(() => expect(choice('b').value).toBe(''))
      click()
      expect(merged()).toEqual([])
      expect(messages()).toEqual([DROPPED])
      expect(choice('c').value).toBe('k')
      click()
      await waitFor(() =>
        expect(merged()).toEqual([`merge ${ID(2)} ${ID(1)}`, `merge ${ID(2)} ${ID(3)} pairs=k<c`]),
      )
    })

    it('отказ по другой причине, а пара снялась — следующее нажатие сначала говорит о ней', async () => {
      const { api, deals, choice, pair, click, merged, messages } = await openPairs()
      pair('a')
      deals[ID(1)] = [dealsOf('k', 'b')]
      api.failNext('MERGE_RETRY')
      click()
      await waitFor(() => expect(choice('b').value).toBe(''))
      expect(messages()).not.toEqual([DROPPED])
      click()
      expect(merged()).toHaveLength(1)
      expect(messages()).toEqual([DROPPED])
      click()
      await waitFor(() =>
        expect(merged().slice(1)).toEqual([`merge ${ID(2)} ${ID(1)}`, `merge ${ID(2)} ${ID(3)}`]),
      )
    })

    it('снятая пара не забыта, если до нажатия изменили сделку другой записи', async () => {
      const { deals, choice, pair, click, merged, messages } = await openPairs()
      pair('a')
      deals[ID(1)] = [dealsOf('k', 'b')]
      comeBack()
      await waitFor(() => expect(choice('b').value).toBe(''))
      pair('c')
      click()
      expect(merged()).toEqual([])
      expect(messages()).toEqual([DROPPED])
      click()
      await waitFor(() =>
        expect(merged()).toEqual([`merge ${ID(2)} ${ID(1)}`, `merge ${ID(2)} ${ID(3)} pairs=k<c`]),
      )
    })
  })

  it('отказ сервера в предпросмотре и слиянии показывается как пришёл', async () => {
    const api = createFakeDuplicatesApi([THREE])
    api.failNext('MERGE_DEAL_FORBIDDEN', 403)
    await renderAt('/duplicates', { api })
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.click(within(group).getByRole('button', { name: "Об'єднати всі (3)" }))
    const dialog = await screen.findByRole('dialog')
    expect(
      await within(dialog).findByText(
        "Немає права змінювати угоди, які було об'єднано разом із контактами.",
      ),
    ).toBeTruthy()
  })

  it('«Не дубль» на паре: пара пропадает, с ней группа из двух записей', async () => {
    const api = await renderAt('/duplicates', {
      api: createFakeDuplicatesApi([{ ...THREE, pairs: [THREE.pairs[0] as never] }]),
    })
    const group = await screen.findByRole('article')
    fireEvent.click(
      within(group).getByRole('button', { name: 'Не дубль: Олена Коваленко і Олена Коваленко' }),
    )
    await waitFor(() => expect(screen.queryByRole('article')).toBeNull())
    expect(api.calls).toEqual([`not-duplicate ${ID(1)} ${ID(2)}`])
    expect(await screen.findByText('Схожих контактів немає.')).toBeTruthy()
  })

  it("«Не дубль» и «Об'єднати» — в строке своей пары; пара из двух записей — без кнопки группы (crm-pipedrive-look/64)", async () => {
    await renderAt('/duplicates')
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    const pairs = within(within(group).getByRole('list', { name: 'Пари' })).getAllByRole('listitem')
    expect(pairs).toHaveLength(2)
    const [first, second] = pairs as [HTMLElement, HTMLElement]
    // Обе кнопки — внутри элемента своей пары, с именами записей этой пары.
    expect(
      within(first).getByRole('button', { name: 'Не дубль: Олена Коваленко і Олена Коваленко' }),
    ).toBeTruthy()
    expect(
      within(first).getByRole('button', { name: "Об'єднати: Олена Коваленко і Олена Коваленко" }),
    ).toBeTruthy()
    expect(
      within(second).getByRole('button', {
        name: 'Не дубль: Олена Коваленко і Олена К. Коваленко',
      }),
    ).toBeTruthy()
    expect(
      within(second).getByRole('button', {
        name: "Об'єднати: Олена Коваленко і Олена К. Коваленко",
      }),
    ).toBeTruthy()
    // Группа из трёх записей сохраняет слияние всех сразу — отдельной кнопкой группы.
    expect(within(group).getByRole('button', { name: "Об'єднати всі (3)" })).toBeTruthy()
  })

  it("группа из двух записей: одна пара с «Не дубль» и «Об'єднати», кнопки группы нет", async () => {
    await renderAt('/duplicates', {
      api: createFakeDuplicatesApi([TWO]),
    })
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 2' })
    const pair = within(within(group).getByRole('list', { name: 'Пари' })).getByRole('listitem')
    expect(
      within(pair).getByRole('button', { name: "Об'єднати: Ігор Коваленко і Ігор М. Коваленко" }),
    ).toBeTruthy()
    expect(
      within(pair).getByRole('button', { name: 'Не дубль: Ігор Коваленко і Ігор М. Коваленко' }),
    ).toBeTruthy()
    expect(within(group).getAllByRole('button', { name: /^Об'єднати/ })).toHaveLength(1)
  })

  it("«Об'єднати» пары открывает окно только с её двумя записями", async () => {
    const api = await renderAt('/duplicates')
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.click(
      within(group).getByRole('button', {
        name: "Об'єднати: Олена Коваленко і Олена К. Коваленко",
      }),
    )
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати записи" })
    // Пара 2–3: по умолчанию остаётся самая старая — запись 2.
    const keep = within(dialog).getAllByRole('radio') as HTMLInputElement[]
    expect(keep).toHaveLength(2)
    expect(keep.map((radio) => radio.checked)).toEqual([true, false])
    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати (1)" }))
    await waitFor(() =>
      expect(api.calls.filter((call) => call.startsWith('merge'))).toEqual([
        `merge ${ID(2)} ${ID(3)}`,
      ]),
    )
  })

  it('axe: группы дублей — без нарушений', async () => {
    await renderAt('/duplicates')
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    expect(await axeViolations(group)).toEqual([])
  })

  it('без права «контакти: змінювати» — нет счётчика, пункта меню и экрана', async () => {
    await renderAt('/duplicates', { api: createFakeDuplicatesApi([THREE], null) })
    expect(await screen.findByRole('heading', { name: 'Немає доступу' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Дублів/ })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Дублі' })).toBeNull()
  })

  it('тексты на русском', async () => {
    await renderAt('/duplicates', { language: 'ru' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Дубли' })).toBeTruthy()
    expect(await screen.findByRole('link', { name: 'Дублей: 2' })).toBeTruthy()
    const group = await screen.findByRole('article', { name: 'Группа похожих записей: 3' })
    expect(within(group).getByRole('button', { name: 'Объединить все (3)' })).toBeTruthy()
    expect(within(group).getAllByText('Одинаковый телефон')).toHaveLength(2)
  })

  it('на 375 px: счётчик в шапке, экран и окно объединения работают', async () => {
    setViewportWidth(375)
    await renderAt('/duplicates')
    expect(await screen.findByRole('link', { name: 'Дублів: 2' })).toBeTruthy()
    const group = await screen.findByRole('article', { name: 'Група схожих записів: 3' })
    fireEvent.click(within(group).getByRole('button', { name: "Об'єднати всі (3)" }))
    expect(await screen.findByRole('dialog', { name: "Об'єднати записи" })).toBeTruthy()
  })
})
