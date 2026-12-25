import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { fieldDef } from '../../components/custom-fields/fake-custom-fields-api.ts'
import { DealLabelsApiProvider } from '../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  type FakeDealLabelsApi,
  fakeDealLabelsApi,
} from '../../components/deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { fakeFilter, fakeFilterMenuApi } from '../../components/filter-menu/fake-filter-menu-api.ts'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
} from '../../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from '../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { fakePreferencesApi } from '../../format/fake-preferences-api.ts'
import { createFormat } from '../../format/format.ts'
import type { PreferencesApi } from '../../format/preferences-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { setViewportWidth } from '../../test/viewport.ts'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { type BoardDeal, DealsApiError } from './deals-api.ts'
import {
  FAKE_COLLEAGUE,
  FAKE_ME,
  type FakeDealsApi,
  fakeDeal,
  fakeDealsApi,
  PIPELINE_ID,
  REASON_EXPENSIVE,
  STAGE_CONTACT,
  STAGE_NEW,
  STAGE_PAYMENT,
} from './fake-deals-api.ts'
import { type FakeViewSettingsApi, fakeViewSettingsApi } from './fake-view-settings-api.ts'
import { ViewSettingsApiProvider } from './view-settings-api.ts'

// Канбан «Угоди» в настоящем дереве маршрутов (вошедший пользователь, подставные API).

async function renderKanban({
  deals = [],
  language = 'uk',
  api = fakeDealsApi(deals),
  path = '/p/alpi/deals',
  onRouter,
  preferences,
  viewSettings = fakeViewSettingsApi(),
  labels = fakeDealLabelsApi(),
}: {
  deals?: BoardDeal[]
  language?: Language
  api?: FakeDealsApi
  path?: string
  onRouter?: (router: ReturnType<typeof createAppRouter>) => void
  /** Личные настройки формата (тикет crm-pipedrive-look/05); по умолчанию — dmy и 24h. */
  preferences?: PreferencesApi
  /** Справочник меток для полосок карточек (тикет crm-pipedrive-look/10). */
  labels?: FakeDealLabelsApi
  /** Настройки вида пользователя «на сервере» (тикеты crm-filters/24, crm-pipedrive-look/13). */
  viewSettings?: FakeViewSettingsApi
} = {}) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: api,
    ...(preferences ? { preferences } : {}),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <TasksApiProvider api={fakeTasksApi()}>
          <DealLabelsApiProvider api={labels}>
            <ViewSettingsApiProvider api={viewSettings}>
              <RouterProvider router={router} />
            </ViewSettingsApiProvider>
          </DealLabelsApiProvider>
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  onRouter?.(router)
  await screen.findByRole('heading', { level: 1 })
  return api
}

const column = (name: string) => screen.getByRole('region', { name: `Етап ${name}` })

async function cardIn(columnName: string, title: string) {
  const region = await screen.findByRole('region', { name: `Етап ${columnName}` })
  return within(region).findByRole('article', { name: title })
}

function drag(card: HTMLElement, target: HTMLElement) {
  fireEvent.dragStart(card)
  fireEvent.dragOver(target)
  fireEvent.drop(target)
  fireEvent.dragEnd(card)
}

describe('канбан воронки', () => {
  it('колонки этапов: число и суммы по валютам из агрегатов, карточка с контактом и суммой', async () => {
    await renderKanban({
      deals: [
        fakeDeal({ title: 'Ірина — вебінар', amount: 100, currency: 'EUR' }),
        fakeDeal({
          title: 'Марко — курс',
          amount: 250,
          currency: 'UAH',
          ownerId: null,
          ownerName: null,
        }),
        fakeDeal({ title: 'Оля — контакт', stageId: STAGE_CONTACT }),
      ],
    })
    const card = await cardIn('Новий лід', 'Ірина — вебінар')
    expect(
      within(card).getByRole('link', { name: 'Ірина — вебінар' }).getAttribute('href'),
    ).toMatch(/^\/p\/alpi\/deals\/[0-9a-f-]{36}$/)
    expect(within(card).getByText('Ірина Вигадана')).toBeTruthy()
    expect(within(card).getByText('Власник')).toBeTruthy()
    expect(within(card).getByText(/100/).textContent).toMatch(/€/)
    const head = column('Новий лід').querySelector('header') as HTMLElement
    await waitFor(() => expect(head.textContent).toMatch(/Новий лід.*2 угоди/))
    expect(head.textContent).toMatch(/100[^0-9]*€/)
    expect(head.textContent).toMatch(/250[^0-9]*₴/)
    const queued = await cardIn('Новий лід', 'Марко — курс')
    expect(within(queued).getByText('без відповідального')).toBeTruthy()
    expect(within(column('Оплата')).getByText('Угод немає.')).toBeTruthy()
  })

  describe('итог колонки в гривнах (тикет crm-rates/02)', () => {
    const deals = () => [
      fakeDeal({ title: 'Євро', amount: 100, currency: 'EUR' }),
      fakeDeal({ title: 'Долар', amount: 20, currency: 'USD' }),
      fakeDeal({ title: 'Гривня', amount: 250, currency: 'UAH' }),
      fakeDeal({ title: 'Контакт євро', amount: 10, currency: 'EUR', stageId: STAGE_CONTACT }),
    ]
    const head = (name: string) => column(name).querySelector('header') as HTMLElement

    it('шапка: «≈ N ₴», подсказка — суммы по валютам и дата курса НБУ', async () => {
      const api = fakeDealsApi(deals())
      api.rates = { date: '2026-11-27', EUR: 45.5, USD: 41.25 }
      await renderKanban({ api })
      // 100 × 45.5 + 20 × 41.25 + 250 = 5625.
      await waitFor(() => expect(head('Новий лід').textContent).toMatch(/≈\s*5\s625\s*₴/))
      const total = within(head('Новий лід')).getByTitle(/курс НБУ на 27\.11\.2026/)
      expect(total.textContent).toMatch(/≈\s*5\s625\s*₴/)
      expect(total.getAttribute('title')).toMatch(/100\s*€/)
      expect(total.getAttribute('title')).toMatch(/20\s*\$/)
      expect(total.getAttribute('title')).toMatch(/250\s*₴/)
      expect(head('Новий лід').textContent).not.toMatch(/недоступний/)
      // 10 × 45.5 = 455.
      expect(head('Контакт').textContent).toMatch(/≈\s*455\s*₴/)
      expect(head('Оплата').textContent).toMatch(/0\s*₴ · 0 угод/)
    })

    it('без курса: суммы по валютам и пометка «курс НБУ недоступний»', async () => {
      await renderKanban({ deals: deals() })
      await waitFor(() => expect(head('Новий лід').textContent).toMatch(/Новий лід.*3 угоди/))
      const text = head('Новий лід').textContent ?? ''
      expect(text).toMatch(/100[^0-9]*€/)
      expect(text).toMatch(/20[^0-9]*\$/)
      expect(text).toMatch(/250[^0-9]*₴/)
      expect(text).toMatch(/курс НБУ недоступний/)
      expect(text).not.toMatch(/≈/)
    })

    it('по-русски: подсказка и пометка переведены', async () => {
      const api = fakeDealsApi(deals())
      api.rates = { date: '2026-11-27', EUR: 45.5, USD: 41.25 }
      await renderKanban({ api, language: 'ru' })
      const region = await screen.findByRole('region', { name: 'Этап Новий лід' })
      const header = region.querySelector('header') as HTMLElement
      await waitFor(() =>
        expect(within(header).getByTitle(/курс НБУ на 27\.11\.2026/)).toBeTruthy(),
      )
      cleanup()
      await renderKanban({ deals: deals(), language: 'ru' })
      const bare = await screen.findByRole('region', { name: 'Этап Новий лід' })
      await waitFor(() =>
        expect(bare.querySelector('header')?.textContent).toMatch(/курс НБУ недоступен/),
      )
    })
  })

  it('метка следующей задачи — в слоте карточки, цвет по состоянию (тикет crm-tasks/07)', async () => {
    await renderKanban({
      deals: [
        fakeDeal({ title: 'Без задач', nextTask: { state: 'none' } }),
        fakeDeal({
          title: 'Прострочена',
          nextTask: {
            state: 'overdue',
            taskId: '00000000-0000-4000-9400-000000000099',
            startDate: '2026-12-01',
            startTime: null,
            typeId: '00000000-0000-4000-9400-000000000001',
          },
        }),
      ],
    })
    const slotOf = async (title: string) =>
      (await cardIn('Новий лід', title)).querySelector('[data-slot="next-task"]') as HTMLElement
    const empty = within(await slotOf('Без задач')).getByRole('button', {
      name: 'Наступна задача: немає задач',
    })
    expect(empty.getAttribute('data-tone')).toBe('warn')
    const overdue = within(await slotOf('Прострочена')).getByRole('button', {
      name: 'Наступна задача: прострочена',
    })
    expect(overdue.getAttribute('data-tone')).toBe('danger')
  })

  describe('застоявшаяся сделка (тикет crm-filters/14)', () => {
    const HOUR = 3_600_000
    const DAY = 24 * HOUR
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
    // Этап со сроком 7 днів: сделка без обновления 8 дней застоялась сутки назад.
    const stale = fakeDeal({
      title: 'Застояла',
      updatedAt: ago(8 * DAY + HOUR),
      rottenSince: ago(DAY + HOUR),
    })
    const fresh = fakeDeal({ title: 'Свіжа', updatedAt: ago(DAY), rottenSince: null })
    const wrapperOf = async (title: string) =>
      (await cardIn('Новий лід', title)).closest('.kanban-card') as HTMLElement

    it('у застоявшейся карточки красная отметка и подсказка «Неактивна 8 днів»; у остальных нет', async () => {
      await renderKanban({ deals: [stale, fresh] })
      const rotten = await wrapperOf('Застояла')
      expect(rotten.classList.contains('kanban-card--rotten')).toBe(true)
      const mark = within(rotten).getByRole('img', { name: 'Неактивна 8 днів' })
      expect(mark.getAttribute('title')).toBe('Неактивна 8 днів')

      const plain = await wrapperOf('Свіжа')
      expect(plain.classList.contains('kanban-card--rotten')).toBe(false)
      expect(within(plain).queryByRole('img', { name: /Неактивна/ })).toBeNull()
    })

    it('по-русски: «Неактивна 8 дней»; 1 и 3 дня — по правилам числа', async () => {
      await renderKanban({
        language: 'ru',
        // Этап со сроком 1 день: rottenSince — «Час оновлення» плюс сутки. N в подсказке
        // считается только от updatedAt, rottenSince решает лишь, ставить ли отметку.
        deals: [
          fakeDeal({
            title: 'Застояла',
            updatedAt: ago(8 * DAY + HOUR),
            rottenSince: ago(7 * DAY + HOUR),
          }),
          fakeDeal({ title: 'Один', updatedAt: ago(DAY + HOUR), rottenSince: ago(HOUR) }),
          fakeDeal({
            title: 'Три',
            updatedAt: ago(3 * DAY + HOUR),
            rottenSince: ago(2 * DAY + HOUR),
          }),
        ],
      })
      const markOf = async (title: string) =>
        within(
          (await screen.findByRole('article', { name: title })).closest(
            '.kanban-card',
          ) as HTMLElement,
        ).getByRole('img', { name: /^Неактивна/ })
      expect((await markOf('Застояла')).getAttribute('title')).toBe('Неактивна 8 дней')
      expect((await markOf('Один')).getAttribute('title')).toBe('Неактивна 1 день')
      expect((await markOf('Три')).getAttribute('title')).toBe('Неактивна 3 дня')
    })
  })

  it('перетаскивание в другую колонку вызывает смену этапа', async () => {
    const deal = fakeDeal({ title: 'Ірина — вебінар' })
    const api = await renderKanban({ deals: [deal] })
    drag(await cardIn('Новий лід', 'Ірина — вебінар'), column('Контакт'))
    await cardIn('Контакт', 'Ірина — вебінар')
    expect(api.calls).toEqual([{ action: 'changeStage', dealId: deal.id, value: STAGE_CONTACT }])
    expect(
      await screen.findByText('Угоду «Ірина — вебінар» перенесено на етап «Контакт».'),
    ).toBeTruthy()
    expect(within(column('Новий лід')).queryByRole('article')).toBeNull()
  })

  // Обязательные поля этапа (тикет crm-fields/04): отказ 422 открывает форму заполнения.
  describe('обязательные поля этапа', () => {
    const budget = fieldDef({
      groupId: 'group-1',
      code: 'budget',
      nameUk: 'Бюджет',
      required: { mode: 'stages', stages: [{ pipelineId: PIPELINE_ID, stageId: STAGE_CONTACT }] },
    })
    const refusal = () =>
      new DealsApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
        fields: ['budget'],
        names: [{ code: 'budget', nameUk: 'Бюджет', nameRu: null }],
        hiddenCount: 0,
      })

    it('перенос на этап X открывает форму; отмена возвращает карточку; «Зберегти» с значением переводит сделку', async () => {
      const deal = fakeDeal({ title: 'Ірина — вебінар' })
      const api = fakeDealsApi([deal])
      api.customFields = [budget]
      api.failNext = refusal()
      await renderKanban({ api })

      drag(await cardIn('Новий лід', 'Ірина — вебінар'), column('Контакт'))
      const dialog = await screen.findByRole('dialog', {
        name: 'Заповніть поля для етапу «Контакт»',
      })
      await cardIn('Новий лід', 'Ірина — вебінар')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      await cardIn('Новий лід', 'Ірина — вебінар')
      expect(within(column('Контакт')).queryByRole('article')).toBeNull()
      expect(api.calls).toEqual([{ action: 'changeStage', dealId: deal.id, value: STAGE_CONTACT }])
      expect(api.deals[0]?.stageId).toBe(STAGE_NEW)

      api.failNext = refusal()
      drag(await cardIn('Новий лід', 'Ірина — вебінар'), column('Контакт'))
      const again = await screen.findByRole('dialog', {
        name: 'Заповніть поля для етапу «Контакт»',
      })
      // Пустое поле не отправляется.
      fireEvent.click(within(again).getByRole('button', { name: 'Зберегти' }))
      expect(await within(again).findByText('Заповніть поле.')).toBeTruthy()
      expect(api.calls).toHaveLength(2)

      fireEvent.change(within(again).getByRole('textbox', { name: 'Бюджет' }), {
        target: { value: '1000 €' },
      })
      fireEvent.click(within(again).getByRole('button', { name: 'Зберегти' }))
      await cardIn('Контакт', 'Ірина — вебінар')
      expect(api.calls[2]).toEqual({
        action: 'changeStage',
        dealId: deal.id,
        value: STAGE_CONTACT,
        custom: { budget: '1000 €' },
      })
      // Карточка уже на этапе, а форма закрывается с ответом сервера.
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('выигрыш с незаполненным полем открывает форму; поле скрытой группы — только числом', async () => {
      const deal = fakeDeal({ title: 'Виграшна' })
      const api = fakeDealsApi([deal])
      api.customFields = [budget]
      api.failNext = new DealsApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
        fields: ['budget'],
        names: [{ code: 'budget', nameUk: 'Бюджет', nameRu: null }],
        hiddenCount: 2,
      })
      await renderKanban({ api })
      fireEvent.dragStart(await cardIn('Новий лід', 'Виграшна'))
      fireEvent.drop(screen.getByText('Виграно'))
      const dialog = await screen.findByRole('dialog', {
        name: 'Заповніть поля, щоб виграти угоду',
      })
      expect(within(dialog).getByText('Ще 2 поля, недоступні вашій ролі.')).toBeTruthy()
      await cardIn('Новий лід', 'Виграшна')
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Бюджет' }), {
        target: { value: '5' },
      })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(() =>
        expect(api.calls[1]).toEqual({ action: 'win', dealId: deal.id, custom: { budget: '5' } }),
      )
    })

    it('поле группы «только чтение» — без правки, с пояснением; его значение не отправляется', async () => {
      const deal = fakeDeal({ title: 'Лише перегляд' })
      const api = fakeDealsApi([deal])
      api.customFields = [
        budget,
        fieldDef({ groupId: 'group-ro', code: 'contract', nameUk: 'Договір', position: 2 }),
      ]
      api.me.permissions.fieldGroups['group-ro'] = 'read'
      api.failNext = new DealsApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
        fields: ['budget', 'contract'],
        names: [
          { code: 'budget', nameUk: 'Бюджет', nameRu: null },
          { code: 'contract', nameUk: 'Договір', nameRu: null },
        ],
        hiddenCount: 0,
      })
      await renderKanban({ api })
      drag(await cardIn('Новий лід', 'Лише перегляд'), column('Контакт'))
      const dialog = await screen.findByRole('dialog', {
        name: 'Заповніть поля для етапу «Контакт»',
      })
      expect(
        within(dialog).getByText(
          'Ваша роль може лише переглядати: Договір. Попросіть заповнити того, хто має право їх змінювати.',
        ),
      ).toBeTruthy()
      expect(within(dialog).queryByRole('textbox', { name: 'Договір' })).toBeNull()
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Бюджет' }), {
        target: { value: '7' },
      })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(() =>
        expect(api.calls[1]).toEqual({
          action: 'changeStage',
          dealId: deal.id,
          value: STAGE_CONTACT,
          custom: { budget: '7' },
        }),
      )
    })

    // Тикет crm-fields/11: системные поля — в той же форме; отказ о значении формы не закрывает.
    it('системное поле сделки: отказ о значении — в форме, введённое остаётся', async () => {
      const deal = fakeDeal({ title: 'Без суми', amount: 0 })
      const api = fakeDealsApi([deal])
      api.failNext = new DealsApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
        fields: [],
        names: [],
        hiddenCount: 0,
        system: [{ code: 'amount', fillable: true }],
      })
      await renderKanban({ api })
      drag(await cardIn('Новий лід', 'Без суми'), column('Контакт'))
      const dialog = await screen.findByRole('dialog', {
        name: 'Заповніть поля для етапу «Контакт»',
      })
      const amount = within(dialog).getByLabelText(/^Сума \*/) as HTMLInputElement
      fireEvent.change(amount, { target: { value: '99' } })
      api.failNext = new DealsApiError(400, 'INVALID_DEAL', { path: 'fill.amount' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      expect(
        await within(dialog).findByText('Перевірте поле «Сума»: таке значення не підходить.'),
      ).toBeTruthy()
      expect(amount.value).toBe('99')
      expect(api.deals[0]?.stageId).toBe(STAGE_NEW)

      for (const [status, code, text] of [
        [503, 'RECORDS_BUSY', 'Записи саме змінював хтось інший. Спробуйте ще раз.'],
        [
          409,
          'CONTACT_IS_PARTICIPANT',
          'Цей контакт — учасник угоди; спершу приберіть його з учасників.',
        ],
        [404, 'CONTACT_NOT_FOUND', 'Контакт не знайдено.'],
      ] as const) {
        api.failNext = new DealsApiError(status, code)
        fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
        expect(await within(dialog).findByText(text)).toBeTruthy()
        expect(amount.value).toBe('99')
      }

      // Сервер всё записал, а ответ потерялся: повтор с тем же ключом второй раз ничего не пишет.
      const before = api.calls.length
      api.idempotency.loseNext = true
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(() => expect(api.calls).toHaveLength(before + 1))
      await within(dialog).findByText('Не вдалося зберегти. Спробуйте ще раз.')

      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await cardIn('Контакт', 'Без суми')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.calls).toHaveLength(before + 1)
      expect(api.calls.at(-1)).toEqual({
        action: 'changeStage',
        dealId: deal.id,
        value: STAGE_CONTACT,
        custom: {},
        fill: { amount: 99 },
      })
    })
  })

  it('ответственный из формы полей сделки не увидит — уведомление (тикет crm-build/33)', async () => {
    const deal = fakeDeal({ title: 'Черга', ownerId: null })
    const api = fakeDealsApi([deal])
    api.failNext = new DealsApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
      fields: [],
      names: [],
      hiddenCount: 0,
      system: [{ code: 'ownerId', fillable: true }],
    })
    const change = api.changeStage.bind(api)
    api.changeStage = async (...args) => ({
      ...(await change(...args)),
      warnings: ['OWNER_PIPELINE_HIDDEN'],
    })
    await renderKanban({ api })
    fireEvent.click(within(await cardIn('Новий лід', 'Черга')).getByRole('button', { name: /Дії/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'На етап «Контакт»' }))
    const dialog = await screen.findByRole('dialog', { name: 'Заповніть поля для етапу «Контакт»' })
    const owner = within(dialog).getByLabelText(/^Відповідальний \*/) as HTMLSelectElement
    await waitFor(() => expect(owner.options.length).toBeGreaterThan(1))
    const chosen = [...owner.options].find((option) => option.value !== '')
    fireEvent.change(owner, { target: { value: chosen?.value } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    expect(
      await screen.findByText(/Воронку закрито для ролі цього учасника: угоди він не побачить\./),
    ).toBeTruthy()
    expect(api.calls.at(-1)).toMatchObject({ fill: { ownerId: chosen?.value } })
  })

  it('«Програно» без причины (тикет crm-deals/25): окно отправляется пустым, карточка уходит', async () => {
    const lost = fakeDeal({ title: 'Програшна' })
    const api = await renderKanban({ deals: [lost] })
    fireEvent.dragStart(await cardIn('Новий лід', 'Програшна'))
    fireEvent.drop(screen.getByText('Програно'))
    const dialog = await screen.findByRole('dialog', { name: 'Позначити як програну' })
    await within(dialog).findByRole('combobox', { name: "Причина програшу (необов'язково)" })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Позначити як програну' }))
    await waitFor(() => expect(api.calls).toEqual([{ action: 'lose', dealId: lost.id, value: {} }]))
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Програшна' })).toBeNull())
  })

  describe('«Програно»: окно ждёт ответа', () => {
    /** Окно с набранным комментарием; `answer` отвечает на запрос о проигрыше. */
    async function sent() {
      const api = await renderKanban({ deals: [fakeDeal({ title: 'Програшна' })] })
      // Настройка неизвестна: окно считает причину необязательной, решает API.
      const setting = { answers: false }
      api.lostReasonRequired = async () => {
        if (!setting.answers) throw new Error('нет ответа')
        return true
      }
      let answer: (error?: Error) => void = () => {}
      api.lose = () =>
        new Promise((resolve, reject) => {
          answer = (error) => (error ? reject(error) : resolve())
        })
      fireEvent.dragStart(await cardIn('Новий лід', 'Програшна'))
      fireEvent.drop(screen.getByText('Програно'))
      const dialog = await screen.findByRole('dialog', { name: 'Позначити як програну' })
      const comment = (await within(dialog).findByRole('textbox', {
        name: "Коментар (необов'язково)",
      })) as HTMLTextAreaElement
      fireEvent.change(comment, { target: { value: 'Обрали інший курс' } })
      const submit = within(dialog).getByRole('button', {
        name: 'Позначити як програну',
      }) as HTMLButtonElement
      fireEvent.click(submit)
      // Карточка ушла сразу, окно на месте, кнопка занята.
      await waitFor(() => expect(within(column('Новий лід')).queryByText('Програшна')).toBeNull())
      expect(submit.disabled).toBe(true)
      return { setting, dialog, comment, submit, answer: (error?: Error) => answer(error) }
    }
    const refusal = () => new DealsApiError(422, 'LOST_REASON_REQUIRED')

    it('отказ — в окне, комментарий на месте, карточка вернулась; повтор закрывает окно', async () => {
      const { setting, dialog, comment, submit, answer } = await sent()
      setting.answers = true
      answer(refusal())
      expect((await within(dialog).findByRole('alert')).textContent).toBe(
        'Виберіть причину програшу.',
      )
      expect(comment.value).toBe('Обрали інший курс')
      await cardIn('Новий лід', 'Програшна')
      // Настройка перечитана: теперь окно само требует причину.
      const reason = await within(dialog).findByRole('combobox', { name: 'Причина програшу' })
      expect(submit.disabled).toBe(true)
      fireEvent.change(reason, { target: { value: 'дорого' } })
      fireEvent.mouseDown(within(dialog).getByRole('option', { name: 'Якість ліда | Дорого' }))
      fireEvent.click(submit)
      await waitFor(() => expect(submit.disabled).toBe(true))
      answer()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('окно закрыли до ответа — отказ сообщением над доской', async () => {
      const { dialog, answer } = await sent()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      answer(refusal())
      expect((await screen.findByRole('alert')).textContent).toBe('Виберіть причину програшу.')
      await cardIn('Новий лід', 'Програшна')
    })
  })

  it('«Виграно» — выигрыш; проект требует причину: «Програно» без неё не отправляется, с причиной — проигрыш', async () => {
    const won = fakeDeal({ title: 'Виграшна' })
    const lost = fakeDeal({ title: 'Програшна' })
    const api = await renderKanban({ deals: [won, lost] })
    api.reasonRequired = true

    fireEvent.dragStart(await cardIn('Новий лід', 'Виграшна'))
    fireEvent.drop(screen.getByText('Виграно'))
    await waitFor(() => expect(api.calls).toEqual([{ action: 'win', dealId: won.id }]))
    await waitFor(() =>
      expect(within(column('Новий лід')).queryByRole('article', { name: 'Виграшна' })).toBeNull(),
    )

    fireEvent.dragStart(await cardIn('Новий лід', 'Програшна'))
    fireEvent.drop(screen.getByText('Програно'))
    // Окно «Позначити як програну» (тикет crm-pipedrive-look/24); его поиск, свободную причину и
    // комментарий проверяет lost-dialog.test.tsx.
    const dialog = await screen.findByRole('dialog', { name: 'Позначити як програну' })
    const submit = within(dialog).getByRole('button', {
      name: 'Позначити як програну',
    }) as HTMLButtonElement
    const reason = await within(dialog).findByRole('combobox', { name: 'Причина програшу' })
    expect(submit.disabled).toBe(true)
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement)
    expect(api.calls.filter((c) => c.action === 'lose')).toEqual([])

    fireEvent.change(reason, { target: { value: 'дорого' } })
    fireEvent.mouseDown(within(dialog).getByRole('option', { name: 'Якість ліда | Дорого' }))
    expect(submit.disabled).toBe(false)
    fireEvent.click(submit)
    await waitFor(() =>
      expect(api.calls.at(-1)).toEqual({
        action: 'lose',
        dealId: lost.id,
        value: { lostReasonId: REASON_EXPENSIVE },
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('на 375 px: одна колонка, этапы вкладками с числом, без перетаскивания; этап — в меню карточки', async () => {
    setViewportWidth(375)
    const deal = fakeDeal({ title: 'Ірина — вебінар' })
    const api = await renderKanban({ deals: [deal, fakeDeal({ stageId: STAGE_CONTACT })] })
    const tablist = await screen.findByRole('tablist', { name: 'Етапи' })
    await waitFor(() =>
      expect(
        within(tablist)
          .getAllByRole('tab')
          .map((tab) => tab.textContent),
      ).toEqual(['Новий лід 1', 'Контакт 1', 'Оплата 0']),
    )
    const card = await cardIn('Новий лід', 'Ірина — вебінар')
    expect(screen.getAllByRole('region', { name: /^Етап / })).toHaveLength(1)
    expect(card.getAttribute('draggable')).toBeNull()

    fireEvent.click(within(card).getByRole('button', { name: 'Дії з угодою «Ірина — вебінар»' }))
    const menu = within(card).getByRole('menu')
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['На етап «Контакт»', 'На етап «Оплата»', 'Виграти', 'Програти'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'На етап «Контакт»' }))
    await waitFor(() =>
      expect(api.calls).toEqual([{ action: 'changeStage', dealId: deal.id, value: STAGE_CONTACT }]),
    )
    fireEvent.click(screen.getByRole('tab', { name: /^Контакт/ }))
    await cardIn('Контакт', 'Ірина — вебінар')
  })

  it('«Взяти в роботу» ставит ответственным текущего пользователя', async () => {
    const deal = fakeDeal({ title: 'З черги', ownerId: null, ownerName: null })
    const api = await renderKanban({ deals: [deal] })
    const card = await cardIn('Новий лід', 'З черги')
    fireEvent.click(within(card).getByRole('button', { name: 'Взяти в роботу' }))
    await waitFor(() => expect(api.calls).toEqual([{ action: 'take', dealId: deal.id }]))
    expect(api.deals[0]?.ownerId).toBe(FAKE_ME.id)
    await waitFor(async () =>
      expect(within(await cardIn('Новий лід', 'З черги')).getByText('Власник')).toBeTruthy(),
    )
    expect(
      within(await cardIn('Новий лід', 'З черги')).queryByRole('button', {
        name: 'Взяти в роботу',
      }),
    ).toBeNull()
  })

  it('«Взяти в роботу» на 409 — «угоду вже взяли»', async () => {
    const api = fakeDealsApi([fakeDeal({ title: 'З черги', ownerId: null, ownerName: null })])
    api.failNext = new DealsApiError(409, 'DEAL_ALREADY_TAKEN')
    await renderKanban({ api })
    const card = await cardIn('Новий лід', 'З черги')
    fireEvent.click(within(card).getByRole('button', { name: 'Взяти в роботу' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Угоду вже взяли.')
  })

  it('колонка грузит 50 карточек и подгружает следующую страницу', async () => {
    const deals = Array.from({ length: 60 }, (_, i) => fakeDeal({ title: `Угода №${i + 1}` }))
    await renderKanban({ deals })
    await cardIn('Новий лід', 'Угода №50')
    expect(within(column('Новий лід')).getAllByRole('article')).toHaveLength(50)
    fireEvent.click(within(column('Новий лід')).getByRole('button', { name: 'Завантажити ще' }))
    await cardIn('Новий лід', 'Угода №60')
    expect(within(column('Новий лід')).getAllByRole('article')).toHaveLength(60)
    expect(within(column('Новий лід')).queryByRole('button', { name: 'Завантажити ще' })).toBeNull()
    // 60 карточек вида Pipedrive (тикет crm-pipedrive-look/10) и поиск по ролям среди них — на
    // нагруженной машине дольше 5 секунд по умолчанию.
  }, 15_000)

  it('старая закладка с owner=none — общая очередь', async () => {
    await renderKanban({
      deals: [
        fakeDeal({ title: 'Моя' }),
        fakeDeal({ title: 'Нічия', ownerId: null, ownerName: null }),
      ],
      path: '/p/alpi/deals?owner=none',
    })
    await cardIn('Новий лід', 'Нічия')
    await waitFor(() =>
      expect(
        within(column('Новий лід'))
          .getAllByRole('article')
          .map((a) => a.getAttribute('aria-label')),
      ).toEqual(['Нічия']),
    )
  })

  it('выбор воронки запоминается', async () => {
    await renderKanban()
    await screen.findByRole('region', { name: 'Етап Новий лід' })
    expect((screen.getByRole('combobox', { name: 'Воронка' }) as HTMLSelectElement).value).toBe(
      PIPELINE_ID,
    )
    fireEvent.change(screen.getByRole('combobox', { name: 'Воронка' }), {
      target: { value: PIPELINE_ID },
    })
    expect(window.localStorage.getItem(`alpi.kanban.pipeline.${PROJECT_ALPI.id}`)).toBe(PIPELINE_ID)
  })

  it('воронка — в адресе: без неё или с чужой адрес получает показанную воронку', async () => {
    for (const path of ['/p/alpi/deals', '/p/alpi/deals?pipeline=unknown']) {
      let router: ReturnType<typeof createAppRouter> | undefined
      await renderKanban({ path, onRouter: (r) => (router = r) })
      await screen.findByRole('region', { name: 'Етап Новий лід' })
      await waitFor(() => expect(router?.state.location.search).toEqual({ pipeline: PIPELINE_ID }))
      cleanup()
    }
  })

  it('ссылка на канбан с воронкой открывает эту воронку; смена воронки меняет адрес', async () => {
    const second = '00000000-0000-4000-9200-0000000000f2'
    const api = fakeDealsApi()
    const [first] = await api.pipelines(PROJECT_ALPI.id)
    if (!first) throw new Error('у подставного API нет воронки')
    api.pipelines = async () => [first, { ...first, id: second, name: 'Друга воронка' }]
    // В прошлый раз смотрели первую — ссылка всё равно открывает свою.
    window.localStorage.setItem(`alpi.kanban.pipeline.${PROJECT_ALPI.id}`, first.id)
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderKanban({
      api,
      path: `/p/alpi/deals?pipeline=${second}`,
      onRouter: (r) => (router = r),
    })
    const select = (await screen.findByRole('combobox', { name: 'Воронка' })) as HTMLSelectElement
    expect(select.value).toBe(second)

    fireEvent.change(select, { target: { value: first.id } })

    await waitFor(() => expect(router?.state.location.search).toEqual({ pipeline: first.id }))
    expect(select.value).toBe(first.id)
  })
})

/** Выбрать пункт меню «Фільтр» на вкладке `tab`. */
async function choose(tab: 'Обране' | 'Власники' | 'Фільтри', name: string) {
  fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
  const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
  fireEvent.click(within(popup).getByRole('tab', { name: tab }))
  fireEvent.click(await within(popup).findByRole('menuitemradio', { name }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Фільтр' })).toBeNull())
}

/** Названия карточек колонки по порядку. */
const titlesIn = (name: string) =>
  within(column(name))
    .queryAllByRole('article')
    .map((a) => a.getAttribute('aria-label'))

/** «N угод» панели канбана. */
const counter = () => screen.getByRole('status', { name: 'Угод на канбані' }).textContent

/** Сумма чисел в шапках колонок. */
const columnsTotal = () =>
  screen
    .getAllByRole('region', { name: /^Етап / })
    .reduce(
      (sum, region) => sum + Number(region.querySelector('.kanban-col__count')?.textContent),
      0,
    )

describe('выбор канбана — меню «Фільтр», в адресе и в памяти браузера (тикеты crm-filters/12, 19)', () => {
  const big = { and: [{ field: 'amount', op: 'gt', value: 500 }] }

  /** «+ Новий фільтр» меню → условие «Сума > 500» → «Застосувати» (незбережений фильтр). */
  async function applyAmountFilter() {
    fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('button', { name: '+ Новий фільтр' }))
    const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'amount' } })
    fireEvent.change(within(panel).getByLabelText('Умова'), { target: { value: 'gt' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: '500' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    await screen.findByRole('button', { name: 'Незбережений фільтр (1)' })
  }

  // Колонка — «Створено», новые сверху: порядок карточек — порядок списка.
  const deals = () => [
    fakeDeal({ title: 'Мала', amount: 100, createdAt: '2026-11-03T10:00:00.000Z' }),
    fakeDeal({ title: 'Велика', amount: 900, createdAt: '2026-11-02T10:00:00.000Z' }),
    fakeDeal({
      title: 'Нічия велика',
      amount: 800,
      ownerId: null,
      ownerName: null,
      createdAt: '2026-11-01T10:00:00.000Z',
    }),
  ]

  const shown = () => titlesIn('Новий лід')

  it('незбережений фильтр и «Власники → Я» пишутся в адрес без новой записи истории; пункт меню снимает фильтр', async () => {
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderKanban({ deals: deals(), onRouter: (r) => (router = r) })
    await cardIn('Новий лід', 'Мала')
    await waitFor(() => expect(router?.state.location.search).toEqual({ pipeline: PIPELINE_ID }))
    const entries = router?.history.length

    await applyAmountFilter()
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({
        pipeline: PIPELINE_ID,
        filter: JSON.stringify(big),
      }),
    )
    await waitFor(() => expect(shown()).toEqual(['Велика', 'Нічия велика']))

    // В меню выбран один пункт: «Власники → Я» снимает незбережений фильтр и в адресе.
    await choose('Власники', 'Я')
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({ pipeline: PIPELINE_ID, owner: 'me' }),
    )
    expect(router?.history.length).toBe(entries)
    await waitFor(() => expect(shown()).toEqual(['Мала', 'Велика']))
    expect(screen.getByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
  })

  it('адрес с фильтром и ответственным (закладка тикета 12) открывает канбан с ними', async () => {
    const filter = encodeURIComponent(JSON.stringify(big))
    const api = await renderKanban({
      deals: deals(),
      path: `/p/alpi/deals?pipeline=${PIPELINE_ID}&filter=${filter}&owner=none`,
    })
    await waitFor(() => expect(shown()).toEqual(['Нічия велика']))
    // Ответственный, уступивший место незбереженому фильтру, — быстрым условием.
    expect(api.calls.find((c) => c.action === 'stagePage')?.value).toEqual({
      and: [...big.and, { field: 'owner', op: 'empty' }],
    })
    expect(screen.getByRole('button', { name: 'Незбережений фільтр (1)' })).toBeTruthy()
  })

  it('«Угоди» без параметров восстанавливает последний выбор; параметры адреса важнее', async () => {
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderKanban({ deals: deals() })
    await cardIn('Новий лід', 'Мала')
    await applyAmountFilter()
    fireEvent.click(screen.getByRole('button', { name: 'Показати закриті угоди' }))
    await waitFor(() => expect(shown()).toEqual(['Велика', 'Нічия велика']))
    cleanup()

    await renderKanban({ deals: deals(), onRouter: (r) => (router = r) })
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({
        pipeline: PIPELINE_ID,
        filter: JSON.stringify(big),
        closed: '1',
      }),
    )
    await waitFor(() => expect(shown()).toEqual(['Велика', 'Нічия велика']))
    expect(screen.getByRole('button', { name: 'Незбережений фільтр (1)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Сховати закриті угоди' })).toBeTruthy()
    cleanup()

    // В адресе свой выбор — сохранённый не подмешивается.
    await renderKanban({ deals: deals(), path: '/p/alpi/deals?owner=me' })
    await cardIn('Новий лід', 'Мала')
    expect(screen.getByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Незбережений фільтр/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Показати закриті угоди' })).toBeTruthy()
  }, 15_000)

  /** Агрегаты колонок отказывают (422) любому фильтру с условием по сумме — фильтр устарел. */
  function rejectingFilters(api: FakeDealsApi): FakeDealsApi & { rejected: number } {
    const aggregates = api.aggregates
    const result = Object.assign(api, { rejected: 0 })
    result.aggregates = (projectId, pipelineId, scope) => {
      if (!JSON.stringify(scope.filter ?? {}).includes('amount')) {
        return aggregates(projectId, pipelineId, scope)
      }
      result.rejected += 1
      return Promise.reject(new DealsApiError(422, 'CUSTOM_FIELD_UNKNOWN'))
    }
    return result
  }

  it('устаревший выбор из памяти (сервер отказал 422) молча сбрасывается', async () => {
    await renderKanban({
      deals: deals(),
      path: `/p/alpi/deals?filter=${encodeURIComponent(JSON.stringify(big))}`,
    })
    await waitFor(() => expect(shown()).toEqual(['Велика', 'Нічия велика']))
    cleanup()

    let router: ReturnType<typeof createAppRouter> | undefined
    const api = rejectingFilters(fakeDealsApi(deals()))
    await renderKanban({ api, onRouter: (r) => (router = r) })
    await waitFor(() => expect(api.rejected).toBeGreaterThan(0))
    await waitFor(() => expect(shown()).toEqual(['Мала', 'Велика', 'Нічия велика']))
    expect(screen.getByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    await waitFor(() => expect(router?.state.location.search).toEqual({ pipeline: PIPELINE_ID }))
  }, 15_000)

  it('выбор пользователя на экране при отказе сервера не сбрасывается', async () => {
    const api = rejectingFilters(fakeDealsApi(deals()))
    await renderKanban({ api })
    await cardIn('Новий лід', 'Мала')
    await applyAmountFilter()
    await waitFor(() => expect(api.rejected).toBeGreaterThan(0))
    // Отказ дошёл до экрана (запрос отклонён, эффекты отработали); выбор пользователя остаётся.
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)))
    await waitFor(() => expect(shown()).toEqual(['Велика', 'Нічия велика']))
    expect(screen.getByRole('button', { name: 'Незбережений фільтр (1)' })).toBeTruthy()
  })

  it('негодный фильтр в адресе — молча без фильтра', async () => {
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderKanban({
      deals: deals(),
      path: `/p/alpi/deals?filter=${encodeURIComponent('{"and":[{"field":"nope"}]}')}`,
      onRouter: (r) => (router = r),
    })
    await cardIn('Новий лід', 'Мала')
    expect(screen.getByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    await waitFor(() => expect(router?.state.location.search).toEqual({ pipeline: PIPELINE_ID }))
  })

  it('удалённый сохранённый фильтр в адресе — «Усі угоди» с сообщением', async () => {
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderKanban({
      deals: deals(),
      path: '/p/alpi/deals?filter_id=00000000-0000-4000-9700-00000000dead',
      onRouter: (r) => (router = r),
    })
    expect(await screen.findByText(/Фільтр більше недоступний/)).toBeTruthy()
    await waitFor(() => expect(shown()).toEqual(['Мала', 'Велика', 'Нічия велика']))
    await waitFor(() => expect(router?.state.location.search).toEqual({ pipeline: PIPELINE_ID }))
  })
})

describe('воронка и выбор канбана за пользователем на сервере (тикет crm-pipedrive-look/13)', () => {
  const SECOND = '00000000-0000-4000-9200-0000000000f2'

  /** Подставной API с двумя воронками: первая — PIPELINE_ID, вторая — SECOND. */
  async function twoPipelines(): Promise<FakeDealsApi> {
    const api = fakeDealsApi([fakeDeal({ title: 'Моя' })])
    const [first] = await api.pipelines(PROJECT_ALPI.id)
    if (!first) throw new Error('у подставного API нет воронки')
    api.pipelines = async () => [first, { ...first, id: SECOND, name: 'Друга воронка' }]
    return api
  }

  const pipelineShown = async () =>
    ((await screen.findByRole('combobox', { name: 'Воронка' })) as HTMLSelectElement).value
  const saves = (server: FakeViewSettingsApi) =>
    server.calls.flatMap((call) => (call.method === 'save' ? [call.change] : []))
  const pipelineKey = `alpi.kanban.pipeline.${PROJECT_ALPI.id}`
  const viewKey = `alpi.kanban.view.${FAKE_ME.id}.${PROJECT_ALPI.id}`

  it('воронка и фильтр — те же после перезагрузки и в новом браузерном контексте; запись — раз на изменение', async () => {
    const server = fakeViewSettingsApi()
    await renderKanban({ api: await twoPipelines(), viewSettings: server })
    await cardIn('Новий лід', 'Моя')
    // Открытие без выбора ничего не пишет.
    expect(saves(server)).toEqual([])

    fireEvent.change(await screen.findByRole('combobox', { name: 'Воронка' }), {
      target: { value: SECOND },
    })
    await waitFor(() => expect(saves(server)).toEqual([{ kanbanPipelineId: SECOND }]))
    await choose('Власники', 'Я')
    fireEvent.click(screen.getByRole('button', { name: 'Показати закриті угоди' }))
    await waitFor(() =>
      expect(saves(server)).toEqual([
        { kanbanPipelineId: SECOND },
        { kanbanSelection: { owner: 'me' } },
        { kanbanSelection: { owner: 'me', closed: '1' } },
      ]),
    )
    cleanup()

    // Перезагрузка: тот же канбан, без новых записей.
    await renderKanban({ api: await twoPipelines(), viewSettings: server })
    await waitFor(async () => expect(await pipelineShown()).toBe(SECOND))
    expect(await screen.findByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Сховати закриті угоди' })).toBeTruthy()
    cleanup()

    // Новый браузерный контекст того же пользователя: памяти браузера нет — всё с сервера.
    window.localStorage.clear()
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderKanban({
      api: await twoPipelines(),
      viewSettings: server,
      onRouter: (r) => (router = r),
    })
    await waitFor(async () => expect(await pipelineShown()).toBe(SECOND))
    expect(await screen.findByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Сховати закриті угоди' })).toBeTruthy()
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({
        pipeline: SECOND,
        owner: 'me',
        closed: '1',
      }),
    )
    expect(saves(server)).toHaveLength(3)
  }, 20_000)

  it('адрес главнее настройки: воронка и выбор из адреса, показанное записывается на сервер', async () => {
    const server = fakeViewSettingsApi({
      kanbanPipelineId: SECOND,
      kanbanSelection: { owner: 'me' },
    })
    await renderKanban({
      api: await twoPipelines(),
      viewSettings: server,
      path: `/p/alpi/deals?pipeline=${PIPELINE_ID}&closed=1`,
    })
    await waitFor(async () => expect(await pipelineShown()).toBe(PIPELINE_ID))
    expect(await screen.findByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Сховати закриті угоди' })).toBeTruthy()
    await waitFor(() =>
      expect(server.settings).toMatchObject({
        kanbanPipelineId: PIPELINE_ID,
        kanbanSelection: { closed: '1' },
      }),
    )
    cleanup()

    // В адресе только воронка — выбор меню с сервера.
    await renderKanban({
      api: await twoPipelines(),
      viewSettings: fakeViewSettingsApi({
        kanbanPipelineId: PIPELINE_ID,
        kanbanSelection: { owner: 'me' },
      }),
      path: `/p/alpi/deals?pipeline=${SECOND}`,
    })
    await waitFor(async () => expect(await pipelineShown()).toBe(SECOND))
    expect(await screen.findByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
  })

  it('настройка на сервере главнее памяти браузера', async () => {
    window.localStorage.setItem(pipelineKey, PIPELINE_ID)
    window.localStorage.setItem(viewKey, JSON.stringify({ owner: 'none' }))
    const server = fakeViewSettingsApi({
      kanbanPipelineId: SECOND,
      kanbanSelection: { owner: 'me' },
    })
    await renderKanban({ api: await twoPipelines(), viewSettings: server })
    await waitFor(async () => expect(await pipelineShown()).toBe(SECOND))
    expect(await screen.findByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
    expect(saves(server)).toEqual([])
  })

  it('сервер не отдал настройки или воронки нет среди действующих — память браузера, затем первая', async () => {
    window.localStorage.setItem(pipelineKey, SECOND)
    window.localStorage.setItem(viewKey, JSON.stringify({ owner: 'me' }))
    const failing = fakeViewSettingsApi()
    failing.failGet = new Error('сеть')
    await renderKanban({ api: await twoPipelines(), viewSettings: failing })
    await waitFor(async () => expect(await pipelineShown()).toBe(SECOND))
    expect(await screen.findByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
    cleanup()

    // Воронки сервера нет в списке (удалили между запросами) — память браузера.
    await renderKanban({
      api: await twoPipelines(),
      viewSettings: fakeViewSettingsApi({
        kanbanPipelineId: '00000000-0000-4000-9200-00000000dead',
      }),
    })
    await waitFor(async () => expect(await pipelineShown()).toBe(SECOND))
    cleanup()

    // Ни сервера, ни памяти — первая воронка.
    window.localStorage.clear()
    await renderKanban({
      api: await twoPipelines(),
      viewSettings: fakeViewSettingsApi({
        kanbanPipelineId: '00000000-0000-4000-9200-00000000dead',
      }),
    })
    await waitFor(async () => expect(await pipelineShown()).toBe(PIPELINE_ID))
  })

  it('сохранённый фильтр с сервера стал невидим — «Усі угоди» с сообщением, на сервер — новый выбор', async () => {
    const server = fakeViewSettingsApi({
      kanbanSelection: { filter_id: '00000000-0000-4000-9700-00000000dead', closed: '1' },
    })
    await renderKanban({ api: await twoPipelines(), viewSettings: server })
    expect(await screen.findByText(/Фільтр більше недоступний/)).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    // «Закриті» остаются, как у фильтра в адресе.
    await waitFor(() => expect(server.settings?.kanbanSelection).toEqual({ closed: '1' }))
  })
})

describe('панель канбана как в Pipedrive (тикет crm-filters/19)', () => {
  const statuses = () => [
    fakeDeal({ title: 'Відкрита', amount: 100 }),
    fakeDeal({ title: 'Виграна', amount: 200, status: 'won', nextTask: null }),
    fakeDeal({ title: 'Програна', amount: 300, status: 'lost', nextTask: null }),
    fakeDeal({ title: 'Відкрита на контакті', stageId: STAGE_CONTACT }),
  ]

  it('по умолчанию только открытые; «Показати закриті угоди» — и выигранные, и проигранные; повторное нажатие прячет; счётчик — сумма колонок', async () => {
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderKanban({ deals: statuses(), onRouter: (r) => (router = r) })
    await cardIn('Новий лід', 'Відкрита')
    expect(titlesIn('Новий лід')).toEqual(['Відкрита'])
    await waitFor(() => expect(counter()).toBe('2 угоди'))
    expect(columnsTotal()).toBe(2)

    fireEvent.click(screen.getByRole('button', { name: 'Показати закриті угоди' }))
    await waitFor(() =>
      expect(titlesIn('Новий лід').sort()).toEqual(['Виграна', 'Відкрита', 'Програна']),
    )
    await waitFor(() => expect(counter()).toBe('4 угоди'))
    expect(columnsTotal()).toBe(4)
    // У закрытых — плашка статуса на самой карточке (тикет crm-pipedrive-look/10).
    const won = await cardIn('Новий лід', 'Виграна')
    expect(within(won).getByText('Виграно')).toBeTruthy()
    const lost = await cardIn('Новий лід', 'Програна')
    expect(within(lost).getByText('Програно')).toBeTruthy()
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({ pipeline: PIPELINE_ID, closed: '1' }),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Сховати закриті угоди' }))
    await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Відкрита']))
    await waitFor(() => expect(counter()).toBe('2 угоди'))
    await waitFor(() => expect(router?.state.location.search).toEqual({ pipeline: PIPELINE_ID }))
  })

  it('быстрое условие «Статус = Програно» — только проигранные, без «закритих»', async () => {
    await renderKanban({ deals: statuses() })
    await cardIn('Новий лід', 'Відкрита')
    const bar = screen.getByRole('group', { name: 'Швидкі умови' })
    fireEvent.click(within(bar).getByRole('button', { name: 'Додати умову' }))
    const row = bar.querySelector('fieldset.filter-condition') as HTMLElement
    fireEvent.change(within(row).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(row).getByLabelText('Значення'), { target: { value: 'lost' } })
    await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Програна']))
    expect(titlesIn('Контакт')).toEqual([])
    await waitFor(() => expect(counter()).toBe('1 угода'))
    expect(screen.getByRole('button', { name: 'Показати закриті угоди' })).toBeTruthy()
  })

  it('«Власники → Я» — только мои', async () => {
    await renderKanban({
      deals: [
        fakeDeal({ title: 'Моя' }),
        fakeDeal({
          title: 'Колеги',
          ownerId: FAKE_COLLEAGUE.id,
          ownerName: FAKE_COLLEAGUE.name,
        }),
        fakeDeal({ title: 'Моя на оплаті', stageId: STAGE_PAYMENT }),
      ],
    })
    await cardIn('Новий лід', 'Колеги')
    await choose('Власники', 'Я')
    await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Моя']))
    expect(titlesIn('Оплата')).toEqual(['Моя на оплаті'])
    await waitFor(() => expect(counter()).toBe('2 угоди'))
    expect(columnsTotal()).toBe(2)
  })

  it('закреплённый фильтр — в строке над канбаном; нажатие выбирает его и пишет filter_id в адрес', async () => {
    const pinned = fakeFilter({
      name: 'Великі',
      conditions: { and: [{ field: 'amount', op: 'gt', value: 500 }] },
      pinned: true,
    })
    const other = fakeFilter({ name: 'Не закріплений' })
    const api = fakeDealsApi([
      fakeDeal({ title: 'Мала', amount: 100 }),
      fakeDeal({ title: 'Велика', amount: 900 }),
    ])
    api.menu = fakeFilterMenuApi([pinned, other])
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderKanban({ api, onRouter: (r) => (router = r) })
    await cardIn('Новий лід', 'Мала')
    const bar = await screen.findByRole('toolbar', { name: 'Закріплені фільтри' })
    expect(
      within(bar)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Великі'])
    const button = within(bar).getByRole('button', { name: 'Великі' })
    expect(button.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(button)

    await waitFor(() =>
      expect(router?.state.location.search).toEqual({
        pipeline: PIPELINE_ID,
        filter_id: pinned.id,
      }),
    )
    await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Велика']))
    expect(button.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Фільтр: Великі' })).toBeTruthy()
  })

  describe('«Сортувати за»', () => {
    const dated = () => [
      fakeDeal({ title: 'Стара', amount: 300, createdAt: '2026-11-01T10:00:00.000Z' }),
      fakeDeal({ title: 'Нова', amount: 100, createdAt: '2026-11-25T10:00:00.000Z' }),
      fakeDeal({ title: 'Середня', amount: 900, createdAt: '2026-11-10T10:00:00.000Z' }),
    ]

    it('без выбора — «Створено», новые сверху; «Сума» и стрелка — по сумме в обе стороны; выбор — за пользователем', async () => {
      const api = fakeDealsApi(dated())
      const server = fakeViewSettingsApi()
      let router: ReturnType<typeof createAppRouter> | undefined
      await renderKanban({ api, viewSettings: server, onRouter: (r) => (router = r) })
      await cardIn('Новий лід', 'Нова')
      expect(titlesIn('Новий лід')).toEqual(['Нова', 'Середня', 'Стара'])
      expect(screen.getByRole('button', { name: 'Сортувати за: Створено' })).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: 'Сортувати за: Створено' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Сума' }))
      await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Середня', 'Стара', 'Нова']))
      expect(screen.getByRole('button', { name: 'Сортувати за: Сума' })).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: 'За спаданням' }))
      await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Нова', 'Стара', 'Середня']))
      expect(screen.getByRole('button', { name: 'За зростанням' })).toBeTruthy()
      await waitFor(() =>
        expect(server.settings?.dealKanbanSort).toEqual({ column: 'amount', direction: 'asc' }),
      )
      await waitFor(() =>
        expect(router?.state.location.search).toEqual({
          pipeline: PIPELINE_ID,
          sort: 'amount:asc',
        }),
      )
      cleanup()

      // Перезагрузка с тем же адресом — тот же выбор.
      await renderKanban({
        api,
        viewSettings: server,
        path: `/p/alpi/deals?pipeline=${PIPELINE_ID}&sort=amount:asc`,
      })
      await cardIn('Новий лід', 'Нова')
      expect(titlesIn('Новий лід')).toEqual(['Нова', 'Стара', 'Середня'])
      cleanup()

      // Новый браузерный контекст того же пользователя: памяти браузера нет — выбор с сервера.
      window.localStorage.clear()
      await renderKanban({ api, viewSettings: server })
      await cardIn('Новий лід', 'Нова')
      expect(titlesIn('Новий лід')).toEqual(['Нова', 'Стара', 'Середня'])
      expect(screen.getByRole('button', { name: 'Сортувати за: Сума' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'За зростанням' })).toBeTruthy()
    }, 15_000)

    it('настройка пользователя главнее памяти браузера', async () => {
      const api = fakeDealsApi(dated())
      const server = fakeViewSettingsApi({ dealKanbanSort: { column: 'title', direction: 'asc' } })
      window.localStorage.setItem(
        `alpi.kanban.view.${FAKE_ME.id}.${PROJECT_ALPI.id}`,
        JSON.stringify({ sort: 'amount:desc' }),
      )
      await renderKanban({ api, viewSettings: server })
      await cardIn('Новий лід', 'Нова')
      expect(titlesIn('Новий лід')).toEqual(['Нова', 'Середня', 'Стара'])
      expect(screen.getByRole('button', { name: 'Сортувати за: Назва' })).toBeTruthy()
    })

    it('по-русски: «Сортировать по: Сделка создана»', async () => {
      await renderKanban({ deals: dated(), language: 'ru' })
      expect(
        await screen.findByRole('button', { name: 'Сортировать по: Сделка создана' }),
      ).toBeTruthy()
      expect(screen.getByRole('button', { name: 'По убыванию' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Показать закрытые сделки' })).toBeTruthy()
    })
  })

  it('выигранную карточку нельзя перетащить в другую колонку', async () => {
    const api = fakeDealsApi(statuses())
    await renderKanban({ api, path: `/p/alpi/deals?pipeline=${PIPELINE_ID}&closed=1` })
    const won = await cardIn('Новий лід', 'Виграна')
    expect(won.getAttribute('draggable')).toBeNull()
    drag(won, column('Контакт'))
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(api.calls.filter((c) => c.action === 'changeStage')).toEqual([])
    expect(screen.queryByText('Виграно', { selector: '.kanban-dropzone' })).toBeNull()
    expect(titlesIn('Контакт')).toEqual(['Відкрита на контакті'])
    // Открытая рядом — перетаскивается.
    expect((await cardIn('Новий лід', 'Відкрита')).getAttribute('draggable')).toBe('true')
  })
})

describe('форма «+ Угода»', () => {
  async function openForm(api = fakeDealsApi()) {
    await renderKanban({ api })
    fireEvent.click(await screen.findByRole('button', { name: '+ Угода' }))
    return screen.findByRole('form', { name: 'Нова угода' })
  }

  it('ответственные — люди доски без отключённых, своего запроса за ними нет (crm-build/28)', async () => {
    const api = fakeDealsApi()
    const people = vi
      .spyOn(api.menu, 'dealOwners')
      .mockResolvedValue([FAKE_ME, { id: 'user-gone', name: 'Колишній', disabled: true }])
    const own = vi.spyOn(api, 'owners')
    await renderKanban({ api })
    const open = await screen.findByRole('button', { name: '+ Угода' })
    expect(people).toHaveBeenCalledTimes(1)
    fireEvent.click(open)
    const form = await screen.findByRole('form', { name: 'Нова угода' })
    const owner = within(form).getByRole('combobox', { name: 'Відповідальний' })
    expect(within(owner).queryByRole('option', { name: /Колишній/ })).toBeNull()
    expect(own).not.toHaveBeenCalled()
  })

  it("новый контакт: название предзаполнено «Ім'я Прізвище — », ответственный по умолчанию я", async () => {
    const api = fakeDealsApi()
    const form = await openForm(api)
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Ірина' },
    })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Прізвище' }), {
      target: { value: 'Вигадана' },
    })
    const title = within(form).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement
    expect(title.value).toBe('Ірина Вигадана — ')
    fireEvent.change(title, { target: { value: 'Ірина Вигадана — вебінар' } })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Сума' }), {
      target: { value: '120,5' },
    })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Телефон' }), {
      target: { value: '067 123 45 67' },
    })
    expect(
      (within(form).getByRole('combobox', { name: 'Відповідальний' }) as HTMLSelectElement).value,
    ).toBe(FAKE_ME.id)
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls).toEqual([
      {
        action: 'create',
        value: {
          title: 'Ірина Вигадана — вебінар',
          pipelineId: PIPELINE_ID,
          stageId: STAGE_NEW,
          amount: 120.5,
          currency: 'EUR',
          ownerId: FAKE_ME.id,
          contact: { firstName: 'Ірина', lastName: 'Вигадана', phones: ['067 123 45 67'] },
        },
      },
    ])
    await cardIn('Новий лід', 'Ірина Вигадана — вебінар')
  })

  // Обязательные поля (тикет crm-fields/04): «всегда» и с выбранного этапа — сразу в форме.
  it('поля «всегда» и обязательные на выбранном этапе — в форме; без значений запрос не уходит', async () => {
    const api = fakeDealsApi()
    api.customFields = [
      fieldDef({ groupId: 'g', code: 'source', nameUk: 'Джерело', required: { mode: 'always' } }),
      fieldDef({
        groupId: 'g',
        code: 'budget',
        nameUk: 'Бюджет',
        position: 2,
        required: {
          mode: 'stages',
          stages: [{ pipelineId: PIPELINE_ID, stageId: STAGE_CONTACT }],
        },
      }),
      fieldDef({ groupId: 'g', code: 'note', nameUk: 'Нотатка', position: 3 }),
    ]
    const form = await openForm(api)
    expect(await within(form).findByRole('textbox', { name: 'Джерело' })).toBeTruthy()
    expect(within(form).queryByRole('textbox', { name: 'Бюджет' })).toBeNull()
    fireEvent.change(within(form).getByRole('combobox', { name: 'Етап' }), {
      target: { value: STAGE_CONTACT },
    })
    expect(within(form).getByRole('textbox', { name: 'Бюджет' })).toBeTruthy()
    expect(within(form).queryByRole('textbox', { name: 'Нотатка' })).toBeNull()

    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Ірина' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    expect((await within(form).findAllByText('Заповніть поле.')).length).toBe(2)
    expect(api.calls).toEqual([])

    fireEvent.change(within(form).getByRole('textbox', { name: 'Джерело' }), {
      target: { value: 'Instagram' },
    })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Бюджет' }), {
      target: { value: '900' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({
      stageId: STAGE_CONTACT,
      custom: { source: 'Instagram', budget: '900' },
    })
  })

  it('новый контакт: его поля «всегда» — в форме; без значения не уходит, значение уходит с контактом', async () => {
    const api = fakeDealsApi()
    api.contactCustomFields = [
      fieldDef({
        groupId: 'contact-group',
        entity: 'contact',
        code: 'city',
        nameUk: 'Місто',
        required: { mode: 'always' },
      }),
      fieldDef({ groupId: 'contact-group', entity: 'contact', code: 'hobby', nameUk: 'Хобі' }),
    ]
    const form = await openForm(api)
    // Существующему контакту поля нового не нужны.
    expect(within(form).queryByRole('textbox', { name: 'Місто' })).toBeNull()
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    const city = await within(form).findByRole('textbox', { name: 'Місто' })
    expect(within(form).queryByRole('textbox', { name: 'Хобі' })).toBeNull()
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Ірина' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    expect(await within(form).findByText('Заповніть поле.')).toBeTruthy()
    expect(api.calls).toEqual([])

    fireEvent.change(city, { target: { value: 'Львів' } })
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({
      contact: { firstName: 'Ірина', lastName: null, phones: [], custom: { city: 'Львів' } },
    })
    expect(api.calls[0]?.value).not.toHaveProperty('custom')
  })

  it('существующий контакт из поиска, у него уже есть открытая сделка: подсказка, сделка создаётся сразу', async () => {
    const markoId = '00000000-0000-4000-9400-000000000002'
    const existing = fakeDeal({ title: 'Марко — вебінар', primaryContactId: markoId })
    const api = fakeDealsApi([existing])
    const form = await openForm(api)
    fireEvent.change(within(form).getByRole('combobox', { name: 'Контакт' }), {
      target: { value: 'Мар' },
    })
    fireEvent.mouseDown(await within(form).findByRole('option', { name: /Марко Вигаданий/ }))
    expect((within(form).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement).value).toBe(
      'Марко Вигаданий — ',
    )
    const link = await within(form).findByRole('link', { name: 'Марко — вебінар' })
    expect(link.getAttribute('href')).toBe(`/p/alpi/deals/${existing.id}`)
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({ contactId: markoId })
    expect(api.deals.filter((deal) => deal.primaryContactId === markoId)).toHaveLength(2)
  })

  it('без названия не отправляется; отказ API — текстом в форме', async () => {
    const api = fakeDealsApi()
    const form = await openForm(api)
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    expect((await within(form).findByRole('alert')).textContent).toBe('Введіть назву угоди.')
    expect(api.calls).toEqual([])

    api.failNext = new DealsApiError(403, 'PERMISSION_DENIED')
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Петро' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    await waitFor(() =>
      expect(within(form).getByRole('alert').textContent).toBe('Немає права на цю дію з угодою.'),
    )
  })

  it('по-русски', async () => {
    await renderKanban({ language: 'ru', deals: [fakeDeal({ title: 'Сделка' })] })
    expect(screen.getByRole('heading', { level: 1, name: 'Сделки' })).toBeTruthy()
    expect(await screen.findByRole('region', { name: 'Этап Новий лід' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '+ Сделка' })).toBeTruthy()
  })
})

describe('канбан: формат дат и денег по личным настройкам (тикет crm-pipedrive-look/05)', () => {
  // Карточка: сумма, поля «дата» и «время» на карточке воронки.
  function board() {
    const api = fakeDealsApi([
      fakeDeal({ title: 'Формат', amount: 10455, custom: { due: '2026-12-04', call: '15:13' } }),
    ])
    const due = fieldDef({ groupId: 'g', code: 'due', type: 'date', nameUk: 'Дедлайн' })
    const call = fieldDef({ groupId: 'g', code: 'call', type: 'time', nameUk: 'Дзвінок' })
    api.customFields = [due, call]
    api.cardFieldIds = { [PIPELINE_ID]: [due.id, call.id] }
    return api
  }
  const cardText = async () =>
    ((await cardIn('Новий лід', 'Формат')).parentElement as HTMLElement).textContent ?? ''

  it('dmy и 24h (по умолчанию): 10 455 €, 04.12.2026, 15:13', async () => {
    await renderKanban({ api: board() })
    await waitFor(async () => expect(await cardText()).toContain('04.12.2026'))
    const text = await cardText()
    expect(text).toContain('10\u00a0455\u00a0€')
    expect(text).toContain('15:13')
  })

  it('us и 12h: €10,455, Dec 4, 2026, 3:13 PM', async () => {
    const preferences = fakePreferencesApi({ language: 'uk', dateFormat: 'us', timeFormat: '12h' })
    await renderKanban({ api: board(), preferences })
    await waitFor(async () => expect(await cardText()).toContain('Dec 4, 2026'))
    const text = await cardText()
    expect(text).toContain('€10,455')
    expect(text).toContain('3:13\u00a0PM')
  })
})

describe('карточка канбана как в Pipedrive (тикет crm-pipedrive-look/10)', () => {
  // Моменты — в поясе проекта (тикет crm-pipedrive-look/48).
  const format = createFormat({
    language: 'uk',
    dateFormat: 'dmy',
    timeFormat: '24h',
    timeZone: PROJECT_ALPI.timezone,
  })
  const CREATED = '2026-11-02T09:00:00.000Z'
  const UPDATED = '2026-12-05T15:30:00.000Z'

  function pipedriveDeals() {
    const meeting = dealLabel({ name: 'Після зустрічі', color: 'green', position: 1 })
    const hot = dealLabel({ name: 'Гаряча', color: 'red', position: 2 })
    const deals = [
      fakeDeal({
        title: 'З міткою',
        organizationName: 'ТОВ Альпі',
        ownerId: FAKE_COLLEAGUE.id,
        ownerName: FAKE_COLLEAGUE.name,
        createdAt: CREATED,
        updatedAt: UPDATED,
        labelIds: [meeting.id],
      }),
      fakeDeal({
        title: 'Без організації',
        stageId: STAGE_CONTACT,
        createdAt: CREATED,
        updatedAt: UPDATED,
        labelIds: [hot.id, meeting.id],
      }),
    ]
    return { deals, labels: fakeDealLabelsApi({ labels: [meeting, hot] }) }
  }

  it('полоска метки, организация, «Створено» и инициалы ответственного; справочник меток — один запрос на канбан', async () => {
    const { deals, labels } = pipedriveDeals()
    await renderKanban({ deals, labels })
    const card = await cardIn('Новий лід', 'З міткою')
    expect(await within(card).findByRole('img', { name: 'Після зустрічі' })).toBeTruthy()
    expect(within(card).getByText('ТОВ Альпі')).toBeTruthy()
    expect(within(card).getByText(format.formatDate(CREATED))).toBeTruthy()
    expect(within(card).queryByText(format.formatDateTime(UPDATED))).toBeNull()
    expect(within(card).getByText('ОТ').closest('[title]')?.getAttribute('title')).toBe(
      FAKE_COLLEAGUE.name,
    )

    const other = await cardIn('Контакт', 'Без організації')
    expect(await within(other).findByRole('img', { name: 'Після зустрічі, Гаряча' })).toBeTruthy()
    expect(other.querySelector('.deal-card__org')).toBeNull()
    // Две колонки с метками — а справочник запрошен один раз.
    expect(labels.calls.filter((call) => call.method === 'list')).toHaveLength(1)
  })

  it('сортировка по «Час оновлення» — на карточке время обновления вместо даты создания', async () => {
    const { deals, labels } = pipedriveDeals()
    await renderKanban({
      deals,
      labels,
      path: `/p/alpi/deals?pipeline=${PIPELINE_ID}&sort=updatedAt:desc`,
    })
    const card = await cardIn('Новий лід', 'З міткою')
    expect(within(card).getByText(format.formatDateTime(UPDATED))).toBeTruthy()
    expect(within(card).queryByText(format.formatDate(CREATED))).toBeNull()
    expect(within(card).getByText('Час оновлення:')).toBeTruthy()
  })

  it('axe: колонка с карточками без нарушений', async () => {
    const { deals, labels } = pipedriveDeals()
    await renderKanban({ deals, labels })
    const card = await cardIn('Новий лід', 'З міткою')
    await within(card).findByRole('img', { name: 'Після зустрічі' })
    expect(await axeViolations(column('Новий лід'))).toEqual([])
  })
})

describe('панель и колонки канбана как в Pipedrive (тикет crm-pipedrive-look/11)', () => {
  const RATES = { date: '2026-11-27', EUR: 45.5, USD: 41.25 }
  const head = (name: string) => column(name).querySelector('header') as HTMLElement
  /** Строка итога под названием этапа: «≈ N ₴ · M угод». */
  const summary = (name: string) => head(name).querySelector('.kanban-col__sums') as HTMLElement
  /** Видимый текст строки итога — без скрытой подсказки для читалки. */
  function visibleSummary(name: string) {
    const copy = summary(name).cloneNode(true) as HTMLElement
    for (const hidden of copy.querySelectorAll('.visually-hidden')) hidden.remove()
    return (copy.textContent ?? '').replace(/\s+/g, ' ').trim()
  }

  it('переключатель видов слева на панели; «Список» ведёт на список той же воронки', async () => {
    await renderKanban()
    const views = await screen.findByRole('navigation', { name: 'Вид угод' })
    const pipeline = within(views).getByRole('link', { name: 'Воронка' })
    expect(pipeline.getAttribute('aria-current')).toBe('page')
    const list = within(views).getByRole('link', { name: 'Список' })
    expect(list.getAttribute('aria-current')).toBeNull()
    const href = new URL(list.getAttribute('href') ?? '', 'http://test')
    expect(href.pathname).toBe('/p/alpi/deals/list')
    expect(href.searchParams.get('pipeline')).toBe(PIPELINE_ID)
    // Слева: раньше заголовка и выбора воронки; прежней кнопки «Список» на панели нет.
    const title = screen.getByRole('heading', { level: 1 })
    expect(views.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getAllByRole('link', { name: 'Список' })).toEqual([list])
  })

  it('шапка: название с подсказкой и одна строка «≈ N ₴ · M угод» со склонением; подсказка — суммы по валютам', async () => {
    const api = fakeDealsApi([
      fakeDeal({ title: 'Євро', amount: 100, currency: 'EUR' }),
      fakeDeal({ title: 'Гривня', amount: 250, currency: 'UAH', stageId: STAGE_CONTACT }),
      fakeDeal({ title: 'Долар', amount: 20, currency: 'USD', stageId: STAGE_CONTACT }),
    ])
    api.rates = RATES
    await renderKanban({ api })
    // 100 × 45.5 = 4550.
    await waitFor(() => expect(visibleSummary('Новий лід')).toMatch(/^≈ 4\s550\s₴ · 1 угода$/))
    // 250 + 20 × 41.25 = 1075.
    expect(visibleSummary('Контакт')).toMatch(/^≈ 1\s075\s₴ · 2 угоди$/)
    const name = within(head('Новий лід')).getByRole('heading', { level: 2, name: 'Новий лід' })
    expect(name.getAttribute('title')).toBe('Новий лід')
    const hint = within(head('Контакт')).getByTitle(/курс НБУ на 27\.11\.2026/)
    expect(hint.getAttribute('title')).toMatch(/250\s*₴/)
    expect(hint.getAttribute('title')).toMatch(/20\s*\$/)
    // Пустая колонка — в том же формате «≈ N ₴ · M угод» (тикет crm-pipedrive-look/61), без подсказки.
    expect(visibleSummary('Оплата')).toMatch(/^≈ 0\s₴ · 0 угод$/)
    expect(summary('Оплата').querySelector('[title]')).toBeNull()
  })

  it('итог пустого этапа «≈ 0 ₴ · 0 угод» — в том же формате, что у непустого, и без курса (тикет crm-pipedrive-look/61)', async () => {
    const api = fakeDealsApi([fakeDeal({ title: 'Гривня', amount: 250, currency: 'UAH' })])
    api.rates = RATES
    await renderKanban({ api })
    await waitFor(() => expect(visibleSummary('Новий лід')).toMatch(/^≈ 250\s₴ · 1 угода$/))
    // Тот же вид строки: «≈», сумма с ₴, «·», число и слово — и та же разметка суммы.
    const shape = /^≈ [\d\s]+\s₴ · \d+ угод[аи]?$/
    for (const name of ['Новий лід', 'Контакт', 'Оплата'])
      expect(visibleSummary(name)).toMatch(shape)
    expect(visibleSummary('Контакт')).toBe(visibleSummary('Оплата'))
    expect(visibleSummary('Оплата')).toMatch(/^≈ 0\s₴ · 0 угод$/)
    for (const name of ['Новий лід', 'Оплата']) {
      expect(summary(name).querySelector('.uah-total'), name).not.toBeNull()
    }
    cleanup()

    // Без курса НБУ у пустого этапа — тоже «≈ 0 ₴»: ноль в любой валюте — ноль.
    await renderKanban({ deals: [fakeDeal({ title: 'Євро', amount: 100, currency: 'EUR' })] })
    await waitFor(() => expect(visibleSummary('Новий лід')).toMatch(/ · 1 угода$/))
    expect(visibleSummary('Оплата')).toMatch(/^≈ 0\s₴ · 0 угод$/)
  })

  it('пустой этап: бледная подпись «Угод немає.» без своего блока, у колонки нет пустых карточек', async () => {
    await renderKanban({ deals: [fakeDeal({ title: 'Євро' })] })
    await cardIn('Новий лід', 'Євро')
    const empty = within(column('Оплата')).getByText('Угод немає.')
    // Подпись — прямо в колонке карточек, не в отдельном блоке с рамкой.
    expect(empty.parentElement?.classList.contains('kanban-col__cards')).toBe(true)
    expect(column('Оплата').querySelectorAll('article')).toHaveLength(0)
  })

  it('без курса: суммы по валютам одной строкой, «курс НБУ недоступний» — в подсказке', async () => {
    await renderKanban({
      deals: [
        fakeDeal({ title: 'Євро', amount: 100, currency: 'EUR' }),
        fakeDeal({ title: 'Гривня', amount: 250, currency: 'UAH' }),
      ],
    })
    await waitFor(() => expect(visibleSummary('Новий лід')).toMatch(/ · 2 угоди$/))
    expect(visibleSummary('Новий лід')).toMatch(/^100\s€ · 250\s₴ · 2 угоди$/)
    const hint = within(summary('Новий лід')).getByTitle(/курс НБУ недоступний/)
    expect(hint.getAttribute('title')).toMatch(/100\s*€/)
  })

  it('валюта без курса: итог по остальным, а её сумма — своей строкой под ним (тикет crm-build/40)', async () => {
    const deals = [
      fakeDeal({ title: 'Євро', amount: 100, currency: 'EUR' }),
      fakeDeal({ title: 'Злоті', amount: 1200, currency: 'PLN' }),
      fakeDeal({ title: 'Єни', amount: 150.5, currency: 'JPY' }),
      fakeDeal({ title: 'Лише злоті', amount: 300, currency: 'PLN', stageId: STAGE_CONTACT }),
      fakeDeal({ title: 'Гривня', amount: 250, currency: 'UAH', stageId: STAGE_PAYMENT }),
    ]
    const marks = (name: string) =>
      [...head(name).querySelectorAll('.kanban-col__unrated .uah-total__unrated')].map((mark) =>
        mark.textContent?.replace(/\s/g, ' '),
      )
    const api = fakeDealsApi(deals)
    api.rates = RATES
    await renderKanban({ api })
    await waitFor(() => expect(visibleSummary('Новий лід')).toBe('≈ 4 550 ₴ · 3 угоди'))
    expect(marks('Новий лід')).toEqual(['без курсу: 1 200 PLN', 'без курсу: 150,50 JPY'])
    // Все деньги этапа — без курса: ни «≈ 0 ₴», ни «курс НБУ недоступний».
    expect(visibleSummary('Контакт')).toBe('1 угода')
    expect(marks('Контакт')).toEqual(['без курсу: 300 PLN'])
    expect(head('Контакт').textContent).not.toMatch(/недоступний/)
    expect(visibleSummary('Оплата')).toBe('≈ 250 ₴ · 1 угода')
    expect(marks('Оплата')).toEqual([])
    expect(await axeViolations(head('Новий лід'))).toEqual([])
    cleanup()

    const russian = fakeDealsApi(deals)
    russian.rates = RATES
    await renderKanban({ api: russian, language: 'ru' })
    const region = await screen.findByRole('region', { name: 'Этап Контакт' })
    await waitFor(() =>
      expect(region.querySelector('.kanban-col__unrated')?.textContent).toMatch(/^без курса: 300/),
    )
  })

  it('склонение для 5 и 21 сделки', async () => {
    const many = (count: number, stageId: string) =>
      Array.from({ length: count }, (_, index) =>
        fakeDeal({ title: `Угода ${index}`, amount: 1, currency: 'UAH', stageId }),
      )
    const api = fakeDealsApi([...many(21, STAGE_NEW), ...many(5, STAGE_PAYMENT)])
    api.rates = RATES
    await renderKanban({ api })
    await waitFor(() => expect(visibleSummary('Новий лід')).toMatch(/ · 21 угода$/))
    expect(visibleSummary('Оплата')).toMatch(/ · 5 угод$/)
  })

  it('по-русски: «сделка» со склонением и имена видов', async () => {
    const api = fakeDealsApi([fakeDeal({ title: 'Євро', amount: 100, currency: 'EUR' })])
    api.rates = RATES
    await renderKanban({ api, language: 'ru' })
    const views = await screen.findByRole('navigation', { name: 'Вид сделок' })
    expect(within(views).getByRole('link', { name: 'Воронка' })).toBeTruthy()
    const region = await screen.findByRole('region', { name: 'Этап Новий лід' })
    await waitFor(() =>
      expect(region.querySelector('.kanban-col__sums')?.textContent).toMatch(/· 1 сделка$/),
    )
  })

  it('axe: панель и шапки колонок без нарушений', async () => {
    const api = fakeDealsApi([fakeDeal({ title: 'Євро', amount: 100, currency: 'EUR' })])
    api.rates = RATES
    await renderKanban({ api })
    await waitFor(() => expect(visibleSummary('Новий лід')).toMatch(/1 угода$/))
    expect(await axeViolations(document.querySelector('.page-toolbar') as Element)).toEqual([])
    expect(await axeViolations(head('Новий лід'))).toEqual([])
    expect(await axeViolations(head('Оплата'))).toEqual([])
  })
})

describe('панель над канбаном: три строки как в Pipedrive (тикет crm-pipedrive-look/50)', () => {
  /** Контролы слота по порядку: имя для читалки (aria-label или текст); меню и окна не в счёт. */
  function controls(slot: Element | null | undefined): string[] {
    if (!slot) return []
    return [...slot.querySelectorAll('a, button, select, [role="status"]')]
      .filter((element) => !element.closest('.ui-popup'))
      .map((element) => element.getAttribute('aria-label') ?? element.textContent?.trim() ?? '')
  }

  /** Канбан с закреплённым фильтром; строки панели — контролы слотов «слева» и «справа». */
  async function renderPanel() {
    const pinned = fakeFilter({
      name: 'Великі',
      conditions: { and: [{ field: 'amount', op: 'gt', value: 500 }] },
      pinned: true,
    })
    const api = fakeDealsApi([fakeDeal({ title: 'Мала', amount: 100 })])
    api.menu = fakeFilterMenuApi([pinned])
    await renderKanban({ api })
    await cardIn('Новий лід', 'Мала')
    await screen.findByRole('toolbar', { name: 'Закріплені фільтри' })
    await waitFor(() => expect(counter()).toBe('1 угода'))
    // Обёртка условий на широком экране раскладки не имеет (display: contents), на телефоне это
    // блок за «Ще»: свёрнутый строк не показывает.
    const visible =
      '.page-toolbar > .page-toolbar__row, .page-toolbar > .kanban-more:not([hidden]) > .page-toolbar__row'
    return [...document.querySelectorAll(visible)].map((row) => ({
      start: controls(row.querySelector(':scope > .page-toolbar__start')),
      end: controls(row.querySelector(':scope > .page-toolbar__end')),
    }))
  }

  it('порядок §2.1: виды и «+ Угода» | счётчик, воронка, фильтр; закреплённые | сортировка; «Додати умову» | закрытые', async () => {
    expect(await renderPanel()).toEqual([
      {
        start: ['Воронка', 'Список', '+ Угода'],
        end: ['Угод на канбані', 'Воронка', expect.stringMatching(/^Фільтр: /)],
      },
      { start: ['Великі'], end: ['За спаданням', 'Сортувати за: Створено'] },
      { start: ['Додати умову', 'Показати закриті угоди'], end: [] },
    ])
    // «Показати закриті угоди» — справа в строке «Додати умову». happy-dom не раскладывает
    // страницу, поэтому проверяется разметка, на которую опираются правила: слот aside — последний
    // в строке кнопок (margin-left: auto, filter-menu.css), а fieldset «Додати умову» — прямой
    // потомок «слева» (`.page-toolbar__start > .quick-conditions` растягивает его на всю строку;
    // правила — page-toolbar/page-toolbar-css.test.ts).
    const closed = screen.getByRole('button', { name: 'Показати закриті угоди' })
    const aside = closed.closest('.quick-conditions__aside')
    expect(aside).not.toBeNull()
    expect(aside?.parentElement?.classList.contains('quick-conditions__actions')).toBe(true)
    expect(aside?.nextElementSibling).toBeNull()
    const quick = screen.getByRole('group', { name: 'Швидкі умови' })
    expect(quick.classList.contains('quick-conditions')).toBe(true)
    expect(quick.parentElement?.classList.contains('page-toolbar__start')).toBe(true)
  })

  // Тикет crm-pipedrive-look/74: на 390 px фильтры занимали почти весь первый экран.
  it('телефон: быстрые фильтры — одна строка, остальное за «Ще»; там же число включённого', async () => {
    setViewportWidth(390)
    const rows = await renderPanel()
    expect(rows).toHaveLength(2)
    const more = screen.getByRole('button', { name: 'Ще: сортування, умови, закриті угоди' })
    expect(rows[1]).toEqual({ start: ['Великі'], end: [more.getAttribute('aria-label')] })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Додати умову' })).toBeNull()

    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    const opened = document.getElementById(more.getAttribute('aria-controls') ?? '')
    expect(controls(opened)).toEqual([
      'За спаданням',
      'Сортувати за: Створено',
      'Додати умову',
      'Показати закриті угоди',
    ])
    expect(await axeViolations(document.querySelector('.page-toolbar') as Element)).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Показати закриті угоди' }))
    fireEvent.click(more)
    expect(screen.queryByRole('button', { name: 'Сховати закриті угоди' })).toBeNull()
    expect(more.getAttribute('aria-label')).toMatch(/увімкнено — 1$/)
  })

  // Тикет crm-pipedrive-look/86: строка «Додати умову» создавалась заново, и начатое пропадало.
  it('поворот телефона не стирает начатое условие без значения', async () => {
    await renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Додати умову' }))
    const row = document.querySelector('.quick-conditions .filter-condition') as HTMLElement
    const field = within(row).getByLabelText('Поле') as HTMLSelectElement
    fireEvent.change(field, { target: { value: 'amount' } })

    const started = () => {
      expect(row.isConnected).toBe(true)
      expect(field.value).toBe('amount')
      expect((within(row).getByLabelText('Значення') as HTMLInputElement).value).toBe('')
    }
    act(() => setViewportWidth(390))
    fireEvent.click(screen.getByRole('button', { name: 'Ще: сортування, умови, закриті угоди' }))
    started()
    act(() => setViewportWidth(844))
    started()
    expect(screen.queryByRole('button', { name: /^Ще:/ })).toBeNull()
    expect(screen.getAllByRole('button', { name: /^Сортувати за:/ })).toHaveLength(1)
  })

  it('у выбора воронки нет видимой подписи, доступное имя — «Воронка»', async () => {
    await renderPanel()
    const select = screen.getByRole('combobox', { name: 'Воронка' })
    expect(select.getAttribute('aria-label')).toBe('Воронка')
    expect(document.querySelector('.page-toolbar label')).toBeNull()
  })

  it('закреплённые фильтры — кнопки-чипы, а не ссылки', async () => {
    await renderPanel()
    const bar = screen.getByRole('toolbar', { name: 'Закріплені фільтри' })
    const chip = within(bar).getByRole('button', { name: 'Великі' })
    expect(chip.tagName).toBe('BUTTON')
    expect(chip.classList.contains('pinned-filters__item')).toBe(true)
    expect(chip.classList.contains('ui-button--quiet')).toBe(false)
  })

  it('«+ Угода» — зелёная кнопка создания, а не главная лавандовая', async () => {
    await renderPanel()
    const create = screen.getByRole('button', { name: '+ Угода' })
    expect(create.classList.contains('page-toolbar__create')).toBe(true)
    expect(create.classList.contains('ui-button--primary')).toBe(false)
  })

  it('axe: панель с закреплёнными фильтрами без нарушений', async () => {
    await renderPanel()
    expect(await axeViolations(document.querySelector('.page-toolbar') as Element)).toEqual([])
  })
})
