import type { FieldDefinitionSummary, UndoPreviewField, UndoReportItem } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CustomFieldsApiProvider } from '../../components/custom-fields/custom-fields-api.tsx'
import { fakeCustomFieldsApi } from '../../components/custom-fields/fake-custom-fields-api.ts'
import { typePart, typeWhole } from '../../components/date-input/type-date.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { fakePreferencesApi } from '../../format/fake-preferences-api.ts'
import type { PreferencesApi } from '../../format/preferences-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { zoneFromOtherTab } from '../../test/other-tab.ts'
import { projectClock } from '../../test/project-clock.ts'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { type FakeApiKeysApi, fakeApiKeysApi } from './fake-api-keys-api.ts'
import { fakeFieldsApi } from './fields/fake-fields-api.ts'
import {
  type FakeHistoryApi,
  type FakeReportItem,
  fakeHistoryApi,
} from './history/fake-history-api.ts'
import { HistoryApiProvider } from './history/history-api.tsx'

// Экран «Налаштування → Ключі API» (тикет crm-api/01) в настоящем дереве маршрутов (вошедший
// пользователь, подставные API): секрет показывается один раз, перевыпуск и отзыв — с
// подтверждением, тексты uk и ru. Откат изменений ключа за период (тикет crm-history/09) — только
// администратору, через общее окно отката и подставной клиент истории.

async function renderAt(
  path: '/settings' | '/settings/api-keys',
  {
    language = 'uk',
    history = fakeHistoryApi(),
    api = fakeApiKeysApi({ history }),
    fields = [],
    preferences,
  }: {
    language?: Language
    api?: FakeApiKeysApi
    history?: FakeHistoryApi
    fields?: FieldDefinitionSummary[]
    preferences?: PreferencesApi
  } = {},
) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    apiKeys: api,
    fields: fakeFieldsApi(),
    ...(preferences ? { preferences } : {}),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={history}>
          <CustomFieldsApiProvider api={fakeCustomFieldsApi({ fields })}>
            <RouterProvider router={router} />
          </CustomFieldsApiProvider>
        </HistoryApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return api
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

describe('экран ключей API', () => {
  it('в настройках есть пункт «Ключі API»; список — роль, начало секрета, срок, последний запрос', async () => {
    await renderAt('/settings')
    expect(await screen.findByRole('link', { name: 'Ключі API' })).toBeTruthy()

    await renderAt('/settings/api-keys')
    const card = await screen.findByRole('article', { name: 'n8n' })
    expect(card.textContent).toContain('Керівник')
    expect(card.textContent).toContain('alpi_n8n…')
    expect(card.textContent).toContain('безстроково')
    expect(card.textContent).toContain('запитів не було')
  })

  it('создание показывает секрет один раз: после «Готово» его нигде нет', async () => {
    const clipboard = stubClipboard()
    const api = await renderAt('/settings/api-keys')
    fireEvent.click(await screen.findByRole('button', { name: 'Створити ключ' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий ключ API' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Make' },
    })
    const role = within(dialog).getByRole('combobox', { name: /Роль/ })
    await waitFor(() => expect(within(role).getAllByRole('option').length).toBeGreaterThan(1))
    // Охват менеджера — «свои»: предупреждение, что ключ увидит только общую очередь.
    fireEvent.change(role, {
      target: {
        value: within(role).getByRole('option', { name: 'Менеджер' }).getAttribute('value'),
      },
    })
    expect(within(dialog).getByRole('status').textContent).toContain(
      'лише угоди без відповідального',
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))

    const secretDialog = await screen.findByRole('dialog', { name: 'Секрет ключа «Make»' })
    const secret = (
      within(secretDialog).getByRole('textbox', { name: 'Секрет' }) as HTMLInputElement
    ).value
    expect(secret).toMatch(/^alpi_/)
    expect(secretDialog.textContent).toContain('більше не буде показано')
    fireEvent.click(within(secretDialog).getByRole('button', { name: 'Скопіювати' }))
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith(secret))
    expect(await within(secretDialog).findByText('Скопійовано.')).toBeTruthy()

    fireEvent.click(within(secretDialog).getByRole('button', { name: 'Готово' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await screen.findByRole('article', { name: 'Make' })
    expect(document.body.innerHTML).not.toContain(secret)
    expect(api.calls).toEqual([{ method: 'create' }])
  })

  it('без названия и роли ключ не создаётся', async () => {
    const api = await renderAt('/settings/api-keys')
    fireEvent.click(await screen.findByRole('button', { name: 'Створити ключ' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий ключ API' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    expect(within(dialog).getAllByText('Обов’язкове поле.').length).toBe(2)
    expect(api.calls).toEqual([])
  })

  // Тикет crm-pipedrive-look/87: часть даты создавала бессрочный ключ, год 20265 — молчащую кнопку.
  it('«Діє до»: недописанная дата и год вне границ — ошибка у поля, ключа нет; дописали — срок на месте', async () => {
    const api = fakeApiKeysApi({ history: fakeHistoryApi() })
    const create = vi.spyOn(api, 'create')
    await renderAt('/settings/api-keys', { api })
    fireEvent.click(await screen.findByRole('button', { name: 'Створити ключ' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий ключ API' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Make' },
    })
    const role = within(dialog).getByRole('combobox', { name: /Роль/ })
    await waitFor(() => expect(within(role).getAllByRole('option').length).toBeGreaterThan(1))
    const manager = within(role).getByRole('option', { name: 'Керівник' }).getAttribute('value')
    fireEvent.change(role, { target: { value: manager } })
    const expires = within(dialog).getByLabelText(/^Діє до/)
    const submit = () => fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))

    typePart(expires)
    expect(within(dialog).queryByRole('alert')).toBeNull()
    submit()
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Введіть дату повністю або очистьте поле.',
    )
    for (const day of ['20265-12-23', '0026-12-23']) {
      typeWhole(expires, day)
      submit()
      expect(within(dialog).getByRole('alert').textContent).toBe('Рік має бути від 1800 до 2999.')
    }
    expect(expires.getAttribute('aria-invalid')).toBe('true')
    expect(create).not.toHaveBeenCalled()

    typeWhole(expires, '2027-12-23')
    expect(within(dialog).queryByRole('alert')).toBeNull()
    submit()
    await screen.findByRole('dialog', { name: 'Секрет ключа «Make»' })
    expect(create.mock.calls.map((call) => call[1])).toMatchObject([
      { name: 'Make', expiresAt: '2027-12-23T21:59:59.000Z' },
    ])
  })

  it('«Діє до» очистили целиком — ключ бессрочный', async () => {
    const api = fakeApiKeysApi({ history: fakeHistoryApi() })
    const create = vi.spyOn(api, 'create')
    await renderAt('/settings/api-keys', { api })
    fireEvent.click(await screen.findByRole('button', { name: 'Створити ключ' }))
    const dialog = await screen.findByRole('dialog', { name: 'Новий ключ API' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Make' },
    })
    const role = within(dialog).getByRole('combobox', { name: /Роль/ })
    await waitFor(() => expect(within(role).getAllByRole('option').length).toBeGreaterThan(1))
    const manager = within(role).getByRole('option', { name: 'Керівник' }).getAttribute('value')
    fireEvent.change(role, { target: { value: manager } })
    const expires = within(dialog).getByLabelText(/^Діє до/)
    typePart(expires)
    typeWhole(expires, '')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await screen.findByRole('dialog', { name: 'Секрет ключа «Make»' })
    expect(create.mock.calls.map((call) => call[1])).toMatchObject([{ expiresAt: null }])
  })

  it('отзыв — только после подтверждения; отмена ничего не делает', async () => {
    const api = await renderAt('/settings/api-keys')
    const card = await screen.findByRole('article', { name: 'n8n' })
    fireEvent.click(within(card).getByRole('button', { name: 'Відкликати' }))
    const confirm = await screen.findByRole('dialog', { name: 'Відкликати ключ «n8n»?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Скасувати' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls).toEqual([])

    fireEvent.click(within(card).getByRole('button', { name: 'Відкликати' }))
    const again = await screen.findByRole('dialog', { name: 'Відкликати ключ «n8n»?' })
    fireEvent.click(within(again).getByRole('button', { name: 'Відкликати' }))
    expect(await screen.findByText('Ключ «n8n» відкликано.')).toBeTruthy()
    expect(api.calls).toEqual([{ method: 'revoke', keyId: api.keys[0]?.id }])
    await waitFor(() =>
      expect(screen.getByRole('article', { name: 'n8n' }).textContent).toContain('відкликано'),
    )
    expect(
      within(screen.getByRole('article', { name: 'n8n' })).queryByRole('button', {
        name: 'Перевипустити',
      }),
    ).toBeNull()
  })

  it('перевыпуск — после подтверждения, новый секрет показывается один раз', async () => {
    const api = await renderAt('/settings/api-keys')
    const card = await screen.findByRole('article', { name: 'n8n' })
    fireEvent.click(within(card).getByRole('button', { name: 'Перевипустити' }))
    const confirm = await screen.findByRole('dialog', { name: 'Перевипустити ключ «n8n»?' })
    expect(confirm.textContent).toContain('Старий перестане працювати одразу')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Перевипустити' }))
    const secretDialog = await screen.findByRole('dialog', { name: 'Секрет ключа «n8n»' })
    expect(
      (within(secretDialog).getByRole('textbox', { name: 'Секрет' }) as HTMLInputElement).value,
    ).toMatch(/^alpi_/)
    expect(api.calls).toEqual([{ method: 'reissue', keyId: api.keys[0]?.id }])
  })

  it('отказ API показывается текстом', async () => {
    const api = fakeApiKeysApi()
    api.failNextWith = 'API_KEY_REVOKED'
    await renderAt('/settings/api-keys', { api })
    const card = await screen.findByRole('article', { name: 'n8n' })
    fireEvent.click(within(card).getByRole('button', { name: 'Відкликати' }))
    const confirm = await screen.findByRole('dialog', { name: 'Відкликати ключ «n8n»?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Відкликати' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Ключ уже відкликано.')
  })

  it('без права «Інтеграції» — сообщение вместо списка', async () => {
    await renderAt('/settings/api-keys', { api: fakeApiKeysApi({ deny: true }) })
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Немає права «Інтеграції» в цьому проєкті.',
    )
  })

  it('тексты на русском', async () => {
    await renderAt('/settings/api-keys', { language: 'ru' })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Ключи API')
    const card = await screen.findByRole('article', { name: 'n8n' })
    expect(within(card).getByRole('button', { name: 'Отозвать' })).toBeTruthy()
    expect(within(card).getByRole('button', { name: 'Перевыпустить' })).toBeTruthy()
    expect(card.textContent).toContain('бессрочно')
  })
})

const DEAL_A = 'a1000000-0000-4000-9100-000000000001'
const DEAL_B = 'b2000000-0000-4000-9100-000000000002'
const NOTE = 'c3000000-0000-4000-9100-000000000003'
const MERGE = 'd4000000-0000-4000-9300-000000000004'
const SURVIVOR = 'e5000000-0000-4000-9100-000000000005'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/**
 * Отчёт отката ключа: этап сделки A вернулся, сделку B после ключа менял человек, правка заметки
 * ключом не откатывается, одно слияние ключа — в разделе слияний (в числа не входит).
 */
function keyReport(): UndoReportItem[] {
  const item = (entityId: string, rest: Partial<UndoReportItem> = {}): UndoReportItem => ({
    entityType: 'deal',
    entityId,
    field: 'stageId',
    outcome: 'reverted',
    reason: null,
    detail: null,
    laterEdit: null,
    mergedIntoId: null,
    ...rest,
  })
  return [
    item(MERGE, {
      entityType: 'merge',
      field: null,
      outcome: 'skipped',
      reason: 'MERGED',
      mergedIntoId: SURVIVOR,
    }),
    item(DEAL_A),
    item(DEAL_B, {
      outcome: 'skipped',
      reason: 'CHANGED_AFTER',
      laterEdit: {
        at: '2026-11-20T15:30:00.000Z',
        actorId: 'user-1',
        apiKeyId: null,
        intakeSourceId: null,
      },
    }),
    item(NOTE, { entityType: 'note', field: null, outcome: 'skipped', reason: 'NOT_UNDOABLE' }),
  ]
}

/** Поля периода — часами проекта (тикет crm-build/35). */
const { toLocalInput, fromLocalInput } = projectClock
const momentOf = (value: string) => Date.parse(fromLocalInput(value))

async function openPeriod(name = 'Скасувати зміни за період…') {
  const card = await screen.findByRole('article', { name: 'n8n' })
  fireEvent.click(await within(card).findByRole('button', { name }))
  return screen.findByRole('dialog', { name: /«n8n»/ })
}

describe('откат изменений ключа за период (тикет crm-history/09)', () => {
  // Тикет crm-build/35: окно отката — часами проекта, срок ключа — своими.
  describe('у человека с личным поясом', () => {
    const zoneKey = 'alpi.time-zone.user-1'
    beforeEach(() => window.localStorage.setItem(zoneKey, 'America/New_York'))
    afterEach(() => window.localStorage.removeItem(zoneKey))

    it('период — часами проекта с подписью: уходит тот же последний час, а не сдвинутый', async () => {
      const api = await renderAt('/settings/api-keys')
      const period = await openPeriod()
      const from = within(period).getByLabelText('З') as HTMLInputElement
      const to = within(period).getByLabelText('По') as HTMLInputElement
      expect(within(period).getAllByText(/^Часовий пояс проєкту: Europe\/Kyiv/)).toHaveLength(2)
      const shown = { from: fromLocalInput(from.value), to: fromLocalInput(to.value) }

      fireEvent.click(within(period).getByRole('button', { name: 'Переглянути' }))
      await screen.findByRole('dialog', { name: /^Зміни ключа «n8n»/ })
      // Показано и отправлено одно и то же, и это последний час.
      expect(api.calls).toEqual([{ method: 'undoPreview', keyId: api.keys[0]?.id, period: shown }])
      expect(Math.abs(Date.parse(shown.to) - Date.now())).toBeLessThan(2 * MINUTE)
      expect(Math.abs(Date.parse(shown.from) - (Date.now() - 60 * MINUTE))).toBeLessThan(2 * MINUTE)
    })

    it('чей пояс у поля периода — по его дате: летом сдвиг другой', async () => {
      await renderAt('/settings/api-keys')
      const period = await openPeriod()
      const hints = () =>
        within(period)
          .getAllByText(/^Часовий пояс проєкту/)
          .map((hint) => hint.textContent)
      typeWhole(within(period).getByLabelText('З'), '2026-07-10T12:00')
      typeWhole(within(period).getByLabelText('По'), '2026-12-10T12:00')
      expect(hints()).toEqual([
        'Часовий пояс проєкту: Europe/Kyiv (GMT+3)',
        'Часовий пояс проєкту: Europe/Kyiv (GMT+2)',
      ])
      typePart(within(period).getByLabelText('З'))
      expect(hints()).toHaveLength(2)
    })

    it('предпросмотр: у времени задачи — сдвиг на её дату из соседней строки', async () => {
      const row = (field: string, from: string, to: string): UndoPreviewField => ({
        ...(keyReport()[1] as UndoReportItem),
        entityType: 'task',
        title: 'Дзвінок',
        field,
        change: { from, to },
      })
      const history = fakeHistoryApi([], keyReport())
      history.changes = {
        total: 2,
        rows: [row('startDate', '2026-07-01', '2026-12-10'), row('startTime', '10:00', '11:00')],
      }
      await renderAt('/settings/api-keys', { history })
      const period = await openPeriod()
      fireEvent.click(within(period).getByRole('button', { name: 'Переглянути' }))
      expect(await screen.findByText(/було: 10:00 GMT\+3, стане: 11:00 GMT\+2/)).toBeTruthy()
      expect(screen.getByText(/було: 01\.07\.2026 GMT\+3, стане: 10\.12\.2026 GMT\+2/)).toBeTruthy()
    })

    it('срок ключа — до конца своего дня; пояс сменили в другой вкладке — срок прежний', async () => {
      const preferences = fakePreferencesApi({ timeZone: 'America/New_York' })
      const api = fakeApiKeysApi({ history: fakeHistoryApi() })
      const create = vi.spyOn(api, 'create')
      await renderAt('/settings/api-keys', { api, preferences })
      fireEvent.click(await screen.findByRole('button', { name: 'Створити ключ' }))
      const dialog = await screen.findByRole('dialog', { name: 'Новий ключ API' })
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Назва' }), {
        target: { value: 'Make' },
      })
      const role = within(dialog).getByRole('combobox', { name: /Роль/ })
      const manager = await within(role).findByRole('option', { name: 'Керівник' })
      fireEvent.change(role, { target: { value: manager.getAttribute('value') } })
      fireEvent.change(within(dialog).getByLabelText(/^Діє до/), {
        target: { value: '2027-12-23' },
      })
      await zoneFromOtherTab(preferences, 'user-1', 'Asia/Tokyo')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
      await waitFor(() => expect(create).toHaveBeenCalled())
      expect(create.mock.calls[0]?.[1]).toMatchObject({ expiresAt: '2027-12-24T04:59:59.000Z' })
    })
  })

  it('администратор выбирает период, видит предпросмотр, запускает и видит отчёт с разделом слияний', async () => {
    const history = fakeHistoryApi([], keyReport())
    history.undoSteps = 0
    const api = await renderAt('/settings/api-keys', { history })
    const period = await openPeriod()
    expect(within(period).getByRole('heading').textContent).toBe('Скасувати зміни ключа «n8n»')

    // По умолчанию — последний час до текущей минуты; поле не предлагает начало раньше 30 дней.
    const from = within(period).getByLabelText('З') as HTMLInputElement
    const to = within(period).getByLabelText('По') as HTMLInputElement
    const span = momentOf(to.value) - momentOf(from.value)
    expect(span).toBeGreaterThanOrEqual(60 * MINUTE)
    expect(span).toBeLessThanOrEqual(61 * MINUTE)
    expect(Math.abs(momentOf(to.value) - Date.now())).toBeLessThan(2 * MINUTE)
    expect(Math.abs(momentOf(from.min) - (Date.now() - 30 * DAY))).toBeLessThan(2 * MINUTE)

    fireEvent.click(within(period).getByRole('button', { name: 'Переглянути' }))
    const dialog = await screen.findByRole('dialog', { name: /^Зміни ключа «n8n»/ })
    expect(await within(dialog).findByText('Повернеться записів: 1. Пропущено: 2.')).toBeTruthy()
    const chosen = { from: fromLocalInput(from.value), to: fromLocalInput(to.value) }
    expect(api.calls).toEqual([{ method: 'undoPreview', keyId: api.keys[0]?.id, period: chosen }])

    fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати операцію' }))
    expect(await within(dialog).findByText('Готово: повернули 1, пропустили 2.')).toBeTruthy()
    expect(api.calls.at(-1)).toEqual({
      method: 'undoStart',
      keyId: api.keys[0]?.id,
      period: chosen,
    })

    const reverted = within(dialog).getByRole('region', { name: 'Повернули' })
    expect(
      within(reverted)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Угода a1000000 · етап'])
    const skipped = within(dialog).getByRole('region', { name: 'Пропустили' })
    const skippedRows = within(skipped)
      .getAllByRole('listitem')
      .map((li) => li.textContent)
    expect(skippedRows).toHaveLength(2)
    expect(skippedRows[0]).toContain('Угода b2000000 · етап — Змінено після операції')
    expect(skippedRows[1]).toBe('Нотатка c3000000 — Не скасовується')
    // Слияние — не в списках, а в своём разделе с «Скасувати об'єднання».
    expect(skipped.textContent).not.toContain('d4000000')

    const merges = within(dialog).getByRole('region', { name: "Об'єднання, зроблені ключем" })
    expect(merges.textContent).toContain("Об'єднання d4000000 — залишився запис e5000000")
    fireEvent.click(within(merges).getByRole('button', { name: "Скасувати об'єднання" }))
    // Слияние откатывается только после подтверждения.
    expect(api.calls.at(-1)?.method).toBe('undoStart')
    fireEvent.click(within(merges).getByRole('button', { name: 'Так, скасувати' }))
    expect((await within(merges).findByRole('status')).textContent).toBe("Об'єднання скасовано.")
    expect(api.calls.at(-1)).toEqual({ method: 'undoMerge', mergeId: MERGE })
  })

  // Тикет crm-history/15: предпросмотр называет поля и значения.
  it.each([
    {
      language: 'uk' as const,
      open: 'Скасувати зміни за період…',
      show: 'Переглянути',
      back: 'Що повернеться',
      kept: 'Що залишиться як є',
      expected: [
        'Угода «Збій» · Назва — було: «Збій», стане: «Курс для Олени»',
        /^Угода «Збій» · Сума — було: 1.900,5, стане: 0$/,
        'Контакт «Олена Збій» · Прізвище — було: «Збій», стане: порожньо',
        "Контакт c3000000 · Ім'я — повернеться попереднє значення (його приховано)",
      ],
      skipped: [
        /^Угода «Інша» · Сума — Змінено після операції \(Власник, .+\)$/,
        'Угода «Інша» · Валюта — Відмова: в угоді є товари, суму й валюту не змінюємо',
        'Угода «Інша» · Назва — Відмова: попереднє значення з історії вже не підходить',
      ],
      more: 'Показано перші 7 полів із 250.',
    },
    {
      language: 'ru' as const,
      open: 'Отменить изменения за период…',
      show: 'Посмотреть',
      back: 'Что вернётся',
      kept: 'Что останется как есть',
      expected: [
        'Сделка «Збій» · Заголовок — было: «Збій», станет: «Курс для Олени»',
        /^Сделка «Збій» · Стоимость — было: 1.900,5, станет: 0$/,
        'Контакт «Олена Збій» · Фамилия — было: «Збій», станет: пусто',
        'Контакт c3000000 · Имя — вернётся прежнее значение (оно скрыто)',
      ],
      skipped: [
        /^Сделка «Інша» · Стоимость — Изменено после операции \(Власник, .+\)$/,
        'Сделка «Інша» · Валюта — Отказ: в сделке есть товары, сумму и валюту не меняем',
        'Сделка «Інша» · Заголовок — Отказ: прежнее значение из истории уже не подходит',
      ],
      more: 'Показаны первые 7 полей из 250.',
    },
  ])(
    'предпросмотр ($language): «было — стане» по полям, причины пропуска, скрытые значения',
    async (texts) => {
      const history = fakeHistoryApi([], keyReport())
      const row = (
        entityType: string,
        entityId: string,
        field: string,
        rest: Partial<UndoPreviewField>,
      ): UndoPreviewField => ({
        entityType,
        entityId,
        field,
        outcome: 'reverted',
        reason: null,
        detail: null,
        laterEdit: null,
        mergedIntoId: null,
        title: null,
        change: null,
        ...rest,
      })
      const kept = (field: string, rest: Partial<UndoPreviewField>) =>
        row('deal', DEAL_B, field, { title: 'Інша', outcome: 'skipped', ...rest })
      history.changes = {
        total: 250,
        rows: [
          row('deal', DEAL_A, 'title', {
            title: 'Збій',
            change: { from: 'Збій', to: 'Курс для Олени' },
          }),
          row('deal', DEAL_A, 'amount', { title: 'Збій', change: { from: 1900.5, to: 0 } }),
          row('contact', NOTE, 'lastName', {
            title: 'Олена Збій',
            change: { from: 'Збій', to: null },
          }),
          row('contact', NOTE, 'firstName', {}),
          kept('amount', {
            reason: 'CHANGED_AFTER',
            laterEdit: {
              at: '2026-11-20T15:30:00.000Z',
              actorId: 'user-1',
              apiKeyId: null,
              intakeSourceId: null,
            },
          }),
          kept('currency', { reason: 'REFUSED', detail: 'DEAL_HAS_PRODUCTS' }),
          kept('title', { reason: 'REFUSED', detail: 'INVALID_VALUE' }),
        ],
      }
      await renderAt('/settings/api-keys', { history, language: texts.language })
      const period = await openPeriod(texts.open)
      fireEvent.click(within(period).getByRole('button', { name: texts.show }))
      const back = await screen.findByRole('region', { name: texts.back })
      const lines = (region: HTMLElement) =>
        within(region)
          .getAllByRole('listitem')
          .map((li) => li.textContent)
      const matches = (text: string | RegExp) =>
        typeof text === 'string' ? text : expect.stringMatching(text)
      const skipped = screen.getByRole('region', { name: texts.kept })
      await waitFor(() => expect(skipped.textContent).toContain('Власник'))
      expect(lines(back)).toEqual(texts.expected.map(matches))
      expect(lines(skipped)).toEqual(texts.skipped.map(matches))
      expect(screen.getByText(texts.more)).toBeTruthy()
    },
  )

  it.each([
    {
      language: 'uk' as const,
      open: 'Скасувати зміни за період…',
      show: 'Переглянути',
      back: 'Що повернеться',
      others: 'Інші поля (1) у списку не названі: вони враховані лише в числах угорі.',
    },
    {
      language: 'ru' as const,
      open: 'Отменить изменения за период…',
      show: 'Посмотреть',
      back: 'Что вернётся',
      others: 'Другие поля (1) в списке не названы: они учтены только в числах вверху.',
    },
  ])(
    'предпросмотр ($language): поля, которых нет в списке, названы числом; все в списке — строки нет',
    async (texts) => {
      const title: UndoPreviewField = {
        ...(keyReport()[1] as UndoReportItem),
        field: 'title',
        title: 'Збій',
        change: { from: 'Збій', to: 'Курс' },
      }
      // В числах два поля — этапы двух сделок; в списке одно, потом оба.
      for (const total of [1, 2]) {
        const history = fakeHistoryApi([], keyReport())
        history.changes = {
          total,
          rows: [title, { ...title, entityId: DEAL_B }].slice(0, total),
        }
        await renderAt('/settings/api-keys', { history, language: texts.language })
        const period = await openPeriod(texts.open)
        fireEvent.click(within(period).getByRole('button', { name: texts.show }))
        await screen.findByRole('region', { name: texts.back })
        expect(screen.queryAllByText(texts.others)).toHaveLength(total === 1 ? 1 : 0)
        cleanup()
      }
    },
  )

  // Тикет crm-history/16.
  it.each([
    {
      language: 'uk' as const,
      open: 'Скасувати зміни за період…',
      show: 'Переглянути',
      back: 'Що повернеться',
      kept: 'Що залишиться як є',
      expected: [
        'Контакт «Олена» · Телефони — було: порожньо, стане: +380 67 111 0002, +380 67 111 0001',
        'Контакт «Олена» · Email — було: b@example.com, стане: a@example.com, b@example.com',
        'Угода «Курс» · Дата закриття — було: 01.03.2027, стане: порожньо',
        'Угода «Курс» · Організація — було: «Школа», стане: інша організація',
        'Угода «Курс» · Пакет — було: Базовий, стане: (видалено)',
        'Угода «Курс» · Учасники — було: порожньо, стане: людей: 2 («Бухгалтер»)',
        'Угода «Курс» · Внесок — було: порожньо, стане: 100,50 €',
        'Угода «Курс» · інше поле — повернеться попереднє значення (його приховано)',
        'Угода «Курс» · інше поле — повернеться попереднє значення (його приховано)',
        'Організація «Школа» · Власник — було: інший користувач, стане: Власник',
      ],
      skipped: [
        'Угода «Курс» · Пакет — Відмова: попереднє значення вже не підходить полю: змінився тип або варіанти списку',
        'Угода «Курс» · Внесок — Відмова: поле тепер обов’язкове, а раніше було порожнім',
        'Угода «Курс» · інше поле — Відмова: поле видалено, в архіві або недоступне',
        'Угода «Курс» · Організація — Відмова: колишню організацію видалено або вона недоступна',
        'Контакт «Олена» · Телефони — Відмова: телефон зараз в іншого контакту',
        'Контакт «Олена» · Email — Відмова: попередній контакт не отримає цей телефон або email, тож він залишається тут',
        'Контакт «Марія» — Видалено після операції',
      ],
      others: 'Інші поля (1) у списку не названі: вони враховані лише в числах угорі.',
    },
    {
      language: 'ru' as const,
      open: 'Отменить изменения за период…',
      show: 'Посмотреть',
      back: 'Что вернётся',
      kept: 'Что останется как есть',
      expected: [
        'Контакт «Олена» · Телефоны — было: пусто, станет: +380 67 111 0002, +380 67 111 0001',
        'Контакт «Олена» · Адрес электронной почты — было: b@example.com, станет: a@example.com, b@example.com',
        'Сделка «Курс» · Ожидаемая дата закрытия — было: 01.03.2027, станет: пусто',
        'Сделка «Курс» · Организация — было: «Школа», станет: другая организация',
        'Сделка «Курс» · Пакет — было: Базовий, станет: (удалено)',
        'Сделка «Курс» · Участники — было: пусто, станет: людей: 2 («Бухгалтер»)',
        'Сделка «Курс» · Внесок — было: пусто, станет: 100,50 €',
        'Сделка «Курс» · другое поле — вернётся прежнее значение (оно скрыто)',
        'Сделка «Курс» · другое поле — вернётся прежнее значение (оно скрыто)',
        'Организация «Школа» · Владелец — было: другой пользователь, станет: Власник',
      ],
      skipped: [
        'Сделка «Курс» · Пакет — Отказ: прежнее значение уже не подходит полю: изменился тип или варианты списка',
        'Сделка «Курс» · Внесок — Отказ: поле теперь обязательное, а раньше было пустым',
        'Сделка «Курс» · другое поле — Отказ: поле удалено, в архиве или недоступно',
        'Сделка «Курс» · Организация — Отказ: прежняя организация удалена или недоступна',
        'Контакт «Олена» · Телефоны — Отказ: телефон сейчас у другого контакта',
        'Контакт «Олена» · Адрес электронной почты — Отказ: прежний контакт не получит этот телефон или email, поэтому он остаётся здесь',
        'Контакт «Марія» — Удалено после операции',
      ],
      others: 'Другие поля (1) в списке не названы: они учтены только в числах вверху.',
    },
  ])(
    'предпросмотр ($language): телефоны, email, дата, организация и свои поля — названиями, а не кодами; скрытое своё поле — «інше поле»',
    async (texts) => {
      const field = (code: string, nameUk: string, rest: Partial<FieldDefinitionSummary>) => ({
        id: `field-${code}`,
        entity: 'deal' as const,
        groupId: 'group',
        code,
        nameUk,
        nameRu: null,
        type: 'text' as const,
        position: 1,
        pipelines: 'all' as const,
        required: { mode: 'none' as const },
        isImportant: false,
        isFrequentlyFiltered: false,
        firstValueAt: null,
        convertingTo: null,
        archivedAt: null,
        purgeRequestedAt: null,
        options: [],
        indexState: null,
        indexError: null,
        ...rest,
      })
      const fields: FieldDefinitionSummary[] = [
        field('pack', 'Пакет', {
          type: 'single_option',
          options: [
            { id: 'basic', nameUk: 'Базовий', nameRu: null, position: 1, archivedAt: null },
          ] as FieldDefinitionSummary['options'],
        }),
        field('fee', 'Внесок', { type: 'money' }),
      ]
      const SCHOOL = '00000000-0000-4000-8000-00000000aaaa'
      const history = fakeHistoryApi([], keyReport())
      history.organizations = { [SCHOOL]: 'Школа' }
      const row = (
        entityType: string,
        name: string,
        rest: Partial<UndoPreviewField>,
      ): UndoPreviewField => ({
        entityType,
        entityId: entityType === 'deal' ? DEAL_A : NOTE,
        field: name,
        outcome: 'reverted',
        reason: null,
        detail: null,
        laterEdit: null,
        mergedIntoId: null,
        title: { contact: 'Олена', deal: 'Курс', organization: 'Школа' }[entityType] ?? null,
        change: null,
        ...rest,
      })
      const change = (from: unknown, to: unknown) => ({ change: { from, to } })
      const refused = (detail: string) => ({
        outcome: 'skipped' as const,
        reason: 'REFUSED' as const,
        detail,
      })
      const rows = [
        row('contact', 'phones', change([], ['+380671110002', '+380671110001'])),
        row('contact', 'emails', change(['b@example.com'], ['a@example.com', 'b@example.com'])),
        row('deal', 'expectedCloseDate', change('2027-03-01', null)),
        row('deal', 'organizationId', change(SCHOOL, DEAL_B)),
        row('deal', 'custom.pack', change('basic', 'gone')),
        row(
          'deal',
          'participants',
          change(
            [],
            [
              { contactId: DEAL_B, role: 'Бухгалтер' },
              { contactId: NOTE, role: null },
            ],
          ),
        ),
        row('deal', 'custom.fee', change(null, { amount: 100.5, currency: 'EUR' })),
        row('deal', 'custom', {}),
        row('deal', 'custom', {}),
        row('organization', 'ownerId', change('user-404', 'user-1')),
        row('deal', 'custom.pack', refused('CUSTOM_FIELD_INVALID')),
        row('deal', 'custom.fee', refused('REQUIRED_FIELDS_MISSING')),
        row('deal', 'custom.purged', refused('CUSTOM_FIELD_UNKNOWN')),
        row('deal', 'organizationId', refused('ORGANIZATION_NOT_FOUND')),
        row('contact', 'phones', refused('PHONE_TAKEN')),
        row('contact', 'emails', refused('CONTACT_KEY_NOT_RETURNED')),
        // Запись целиком: в числе полей её нет.
        {
          ...row('contact', '', { title: 'Марія', outcome: 'skipped', reason: 'TRASHED_AFTER' }),
          field: null,
        },
      ]
      history.changes = { total: rows.length, rows }
      // Полей в числах на одно больше, чем названо в списке.
      history.report = rows.map(({ change: _change, ...item }) => item)
      history.report.push({
        ...(keyReport()[1] as FakeReportItem),
        field: 'stageId',
        outcome: 'reverted',
        reason: null,
      })
      await renderAt('/settings/api-keys', { history, language: texts.language, fields })
      const period = await openPeriod(texts.open)
      fireEvent.click(within(period).getByRole('button', { name: texts.show }))
      await screen.findByRole('region', { name: texts.back })
      // Пробелы номеров и сумм — неразрывные.
      const lines = (name: string) =>
        within(screen.getByRole('region', { name }))
          .getAllByRole('listitem')
          .map((li) => li.textContent?.replaceAll('\u00a0', ' '))
      await waitFor(() => expect(lines(texts.back)).toEqual(texts.expected))
      expect(lines(texts.kept)).toEqual(texts.skipped)
      expect(screen.getByText(texts.others)).toBeTruthy()
      expect(document.body.textContent).not.toMatch(/user-404|custom\.|gone/)
    },
  )

  // Тикет crm-integrations-api/31.
  it.each([
    {
      language: 'uk' as const,
      open: 'Скасувати зміни за період…',
      show: 'Переглянути',
      back: 'Що повернеться',
      kept: 'Що залишиться як є',
      expected: [
        'Товар каталогу «Бронь» · назва — було: «Від ключа», стане: «Бронь»',
        'Товар каталогу «Бронь» · ціна в EUR — було: 70, стане: 50,5',
        'Товар каталогу «Бронь» · ціна в PLN — було: порожньо, стане: 0',
        'Товар каталогу «Бронь» · архів — було: 01.12.2026 12:00, стане: порожньо',
        'Варіант списку «Групові» · назва українською — було: «Від ключа», стане: «Групові»',
        'Мітка «Зустріч» · колір — було: Червоний, стане: Зелений',
      ],
      skipped: [
        'Мітка «Нова» — Відмова: мітка вже стоїть в угодах, видалення зняло б її з усіх',
        'Мітка «Зустріч» · назва — Відмова: колишню назву має інша мітка',
        'Варіант списку «Групові» · назва російською — Відмова: поле цього варіанта остаточно видаляється',
      ],
    },
    {
      language: 'ru' as const,
      open: 'Отменить изменения за период…',
      show: 'Посмотреть',
      back: 'Что вернётся',
      kept: 'Что останется как есть',
      expected: [
        'Товар каталога «Бронь» · название — было: «Від ключа», станет: «Бронь»',
        'Товар каталога «Бронь» · цена в EUR — было: 70, станет: 50,5',
        'Товар каталога «Бронь» · цена в PLN — было: пусто, станет: 0',
        'Товар каталога «Бронь» · архив — было: 01.12.2026 12:00, станет: пусто',
        'Вариант списка «Групові» · название по-украински — было: «Від ключа», станет: «Групові»',
        'Метка «Зустріч» · цвет — было: Красный, станет: Зелёный',
      ],
      skipped: [
        'Метка «Нова» — Отказ: метка уже стоит у сделок, удаление сняло бы её со всех',
        'Метка «Зустріч» · название — Отказ: прежнее название занимает другая метка',
        'Вариант списка «Групові» · название по-русски — Отказ: поле этого варианта удаляется окончательно',
      ],
    },
  ])(
    'предпросмотр ($language): товар, вариант списка и метка — словами, а не кодами',
    async (texts) => {
      const row = (
        entityType: string,
        title: string,
        field: string | null,
        rest: Partial<UndoPreviewField>,
      ): UndoPreviewField => ({
        entityType,
        entityId: NOTE,
        field,
        outcome: 'reverted',
        reason: null,
        detail: null,
        laterEdit: null,
        mergedIntoId: null,
        title,
        change: null,
        ...rest,
      })
      const change = (from: unknown, to: unknown) => ({ change: { from, to } })
      const refused = (detail: string) => ({
        outcome: 'skipped' as const,
        reason: 'REFUSED' as const,
        detail,
      })
      const rows = [
        row('product', 'Бронь', 'name', change('Від ключа', 'Бронь')),
        row('product', 'Бронь', 'priceEur', change(70, 50.5)),
        row('product', 'Бронь', 'pricePln', change(null, 0)),
        row('product', 'Бронь', 'archivedAt', change('2026-12-01T10:00:00.000Z', null)),
        row('field_option', 'Групові', 'nameUk', change('Від ключа', 'Групові')),
        row('deal_label', 'Зустріч', 'color', change('red', 'green')),
        row('deal_label', 'Нова', null, refused('LABEL_IN_USE')),
        row('deal_label', 'Зустріч', 'name', refused('LABEL_NAME_TAKEN')),
        row('field_option', 'Групові', 'nameRu', refused('FIELD_PURGE_PENDING')),
      ]
      const history = fakeHistoryApi(
        [],
        rows.map(({ change: _change, ...item }) => item),
      )
      history.changes = { total: rows.length, rows }
      await renderAt('/settings/api-keys', { history, language: texts.language })
      const period = await openPeriod(texts.open)
      fireEvent.click(within(period).getByRole('button', { name: texts.show }))
      await screen.findByRole('region', { name: texts.back })
      const lines = (name: string) =>
        within(screen.getByRole('region', { name }))
          .getAllByRole('listitem')
          .map((li) => li.textContent?.replaceAll('\u00a0', ' '))
      expect(lines(texts.back)).toEqual(texts.expected)
      expect(lines(texts.kept)).toEqual(texts.skipped)
    },
  )

  it('у отозванного ключа кнопка тоже есть', async () => {
    const api = fakeApiKeysApi({ history: fakeHistoryApi() })
    const first = api.keys[0]
    if (first) first.revokedAt = '2026-11-30T10:00:00.000Z'
    await renderAt('/settings/api-keys', { api })
    const card = await screen.findByRole('article', { name: 'n8n' })
    expect(
      await within(card).findByRole('button', { name: 'Скасувати зміни за період…' }),
    ).toBeTruthy()
    expect(within(card).queryByRole('button', { name: 'Відкликати' })).toBeNull()
  })

  it('не-администратор кнопки не видит — ни у действующего, ни у отозванного ключа', async () => {
    const api = fakeApiKeysApi({ admin: false, history: fakeHistoryApi() })
    const first = api.keys[0]
    if (first) {
      api.keys.push({
        ...structuredClone(first),
        id: '00000000-0000-4000-9200-999999999999',
        name: 'old',
        revokedAt: '2026-11-30T10:00:00.000Z',
      })
    }
    await renderAt('/settings/api-keys', { api })
    await screen.findByRole('article', { name: 'old' })
    // Ответ «не администратор» уже пришёл и отрисован — кнопки так и нет.
    await waitFor(() => expect(api.adminChecks).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByRole('button', { name: 'Скасувати зміни за період…' })).toBeNull()
  })

  it('начало раньше 30 дней выбрать нельзя: ошибка у поля, запроса нет', async () => {
    const api = await renderAt('/settings/api-keys')
    const period = await openPeriod()
    fireEvent.change(within(period).getByLabelText('З'), {
      target: { value: toLocalInput(Date.now() - 31 * DAY) },
    })
    fireEvent.click(within(period).getByRole('button', { name: 'Переглянути' }))
    expect((await within(period).findByRole('alert')).textContent).toBe(
      'Початок — не раніше ніж 30 днів тому.',
    )
    // Конец раньше начала — тоже ошибка без запроса.
    fireEvent.change(within(period).getByLabelText('З'), {
      target: { value: toLocalInput(Date.now() - 2 * DAY) },
    })
    fireEvent.change(within(period).getByLabelText('По'), {
      target: { value: toLocalInput(Date.now() - 3 * DAY) },
    })
    fireEvent.click(within(period).getByRole('button', { name: 'Переглянути' }))
    expect((await within(period).findByRole('alert')).textContent).toBe(
      'Кінець має бути пізніше за початок.',
    )
    expect(api.calls).toEqual([])
  })

  // Тикет crm-pipedrive-look/87.
  it.each(['З', 'По'])(
    '«%s»: недописано, пусто, год вне границ — ошибка у поля, запроса нет',
    async (label) => {
      const api = await renderAt('/settings/api-keys')
      const period = await openPeriod()
      const input = within(period).getByLabelText(label)
      const whole = (input as HTMLInputElement).value
      const refused = async (text: string) => {
        fireEvent.click(within(period).getByRole('button', { name: 'Переглянути' }))
        await waitFor(() => expect(within(period).getByRole('alert').textContent).toBe(text))
        expect(input.getAttribute('aria-invalid')).toBe('true')
      }
      typePart(input)
      await refused('Введіть дату й час повністю.')
      typeWhole(input, '')
      await refused('Вкажіть дату й час.')
      typeWhole(input, `20265${whole.slice(4)}`)
      await refused('Рік має бути від 1800 до 2999.')
      typeWhole(input, `0026${whole.slice(4)}`)
      await refused('Рік має бути від 1800 до 2999.')
      expect(api.calls).toEqual([])

      typeWhole(input, whole)
      fireEvent.click(within(period).getByRole('button', { name: 'Переглянути' }))
      await waitFor(() => expect(api.calls.map((call) => call.method)).toEqual(['undoPreview']))
    },
  )

  it('отказ предпросмотра — текстом в окне периода, период можно поправить; тексты на русском', async () => {
    const api = fakeApiKeysApi({ history: fakeHistoryApi() })
    api.refuseUndo = { status: 409, code: 'NOTHING_TO_UNDO' }
    await renderAt('/settings/api-keys', { api, language: 'ru' })
    const period = await openPeriod('Отменить изменения за период…')
    expect(within(period).getByRole('heading').textContent).toBe('Отменить изменения ключа «n8n»')
    expect(within(period).getByLabelText('С')).toBeTruthy()
    fireEvent.click(within(period).getByRole('button', { name: 'Посмотреть' }))
    expect((await within(period).findByRole('alert')).textContent).toBe(
      'За этот период ключ не изменил ничего, что можно вернуть. Если изменения уже отменяли, поля с отказом из отчёта исправьте вручную.',
    )
    api.refuseUndo = { status: 409, code: 'UNDO_TOO_LARGE' }
    fireEvent.click(within(period).getByRole('button', { name: 'Посмотреть' }))
    await waitFor(() =>
      expect(within(period).getByRole('alert').textContent).toContain('Выберите период короче.'),
    )
    expect(screen.getByRole('dialog', { name: /«n8n»/ })).toBe(period)
  })
})
