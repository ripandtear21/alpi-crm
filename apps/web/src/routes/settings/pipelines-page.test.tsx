import { REQUIRABLE_SYSTEM_FIELDS } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { fieldDef } from '../../components/custom-fields/fake-custom-fields-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { accessOf } from './fake-access.ts'
import { type FakePipelinesApi, fakePipelinesApi } from './fake-pipelines-api.ts'
import { fakeFieldsApi } from './fields/fake-fields-api.ts'
import { RolesApiError } from './roles-api.ts'

// Экраны «Настройки → Воронки» и «Настройки → Причины проигрыша» в настоящем дереве маршрутов
// (вошедший пользователь, подставные API).

async function renderAt(
  path: '/settings' | '/settings/pipelines' | '/settings/lost-reasons',
  {
    language = 'uk',
    api = fakePipelinesApi(),
  }: { language?: Language; api?: FakePipelinesApi } = {},
) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    pipelines: api,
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

function stageNames(pipeline: string): string[] {
  const list = screen.getByRole('table', { name: `Етапи воронки ${pipeline}` })
  return within(list)
    .getAllByRole('textbox')
    .map((input) => (input as HTMLInputElement).value)
}

describe('экран воронок', () => {
  it('воронка с этапами по порядку; этап двигается кнопками', async () => {
    const api = await renderAt('/settings/pipelines')
    await screen.findByRole('table', { name: 'Етапи воронки ALPI' })
    expect(stageNames('ALPI')).toEqual(['Новий лід', 'Передано в роботу', 'Був на вебінарі'])

    fireEvent.click(screen.getByRole('button', { name: 'Нижче: Новий лід' }))
    await waitFor(() =>
      expect(stageNames('ALPI')).toEqual(['Передано в роботу', 'Новий лід', 'Був на вебінарі']),
    )
    expect(api.pipelines[0]?.stages.map((s) => s.name)).toEqual([
      'Передано в роботу',
      'Новий лід',
      'Був на вебінарі',
    ])
    expect(
      (screen.getByRole('button', { name: 'Вище: Передано в роботу' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
  })

  it('создание воронки и этапа, переименование этапа', async () => {
    const api = await renderAt('/settings/pipelines')
    const form = await screen.findByRole('form', { name: 'Нова воронка' })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Автовебінари' },
    })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Код (латиницею)' }), {
      target: { value: 'autowebinars' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Створити воронку' }))
    // У новой воронки этапов нет: таблицы ещё нет, есть её карточка.
    await screen.findByRole('article', { name: 'Автовебінари' })
    expect(api.pipelines.map((p) => p.code)).toEqual(['alpi', 'autowebinars'])

    const newStage = screen.getByRole('textbox', { name: 'Новий етап воронки Автовебінари' })
    fireEvent.change(newStage, { target: { value: 'Новий лід' } })
    fireEvent.click(
      within(newStage.closest('form') as HTMLElement).getByRole('button', { name: 'Додати' }),
    )
    await waitFor(() => expect(stageNames('Автовебінари')).toEqual(['Новий лід']))

    const stageInput = screen.getByRole('textbox', { name: 'Назва етапу «Передано в роботу»' })
    fireEvent.change(stageInput, { target: { value: 'В роботі' } })
    fireEvent.click(
      within(stageInput.closest('form') as HTMLElement).getByRole('button', {
        name: 'Перейменувати',
      }),
    )
    await waitFor(() => expect(api.pipelines[0]?.stages[1]?.name).toBe('В роботі'))
  })

  it('удаление этапа — после подтверждения; отказ «есть открытые сделки» показан', async () => {
    const api = await renderAt('/settings/pipelines')
    await screen.findByRole('table', { name: 'Етапи воронки ALPI' })

    api.failNextWith = 'STAGE_HAS_OPEN_DEALS'
    fireEvent.click(screen.getByRole('button', { name: 'Видалити етап «Був на вебінарі»' }))
    fireEvent.click(screen.getByRole('button', { name: 'Так, видалити «Був на вебінарі»' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/відкриті угоди/)
    expect(stageNames('ALPI')).toContain('Був на вебінарі')

    fireEvent.click(screen.getByRole('button', { name: 'Видалити етап «Був на вебінарі»' }))
    fireEvent.click(screen.getByRole('button', { name: 'Так, видалити «Був на вебінарі»' }))
    await waitFor(() => expect(stageNames('ALPI')).toEqual(['Новий лід', 'Передано в роботу']))
  })

  it('отказ 409 при создании воронки не стирает введённое; после успеха форма очищается', async () => {
    const api = await renderAt('/settings/pipelines')
    const form = await screen.findByRole('form', { name: 'Нова воронка' })
    const name = within(form).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement
    const code = within(form).getByRole('textbox', { name: 'Код (латиницею)' }) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Дубль' } })
    fireEvent.change(code, { target: { value: 'alpi' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Створити воронку' }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Воронка з таким кодом у проєкті вже є.',
    )
    expect([name.value, code.value]).toEqual(['Дубль', 'alpi'])

    fireEvent.change(code, { target: { value: 'dubl' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Створити воронку' }))
    await screen.findByRole('article', { name: 'Дубль' })
    expect(api.pipelines.map((p) => p.code)).toEqual(['alpi', 'dubl'])
    expect([name.value, code.value]).toEqual(['', ''])
  })

  it('отказ при добавлении этапа не стирает введённое название', async () => {
    const api = await renderAt('/settings/pipelines')
    const input = (await screen.findByRole('textbox', {
      name: 'Новий етап воронки ALPI',
    })) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Сплатив бронювання' } })
    api.failNextWith = 'INVALID_ORDER'
    fireEvent.click(
      within(input.closest('form') as HTMLElement).getByRole('button', { name: 'Додати' }),
    )
    await screen.findByRole('alert')
    expect(input.value).toBe('Сплатив бронювання')
    fireEvent.click(
      within(input.closest('form') as HTMLElement).getByRole('button', { name: 'Додати' }),
    )
    await waitFor(() => expect(stageNames('ALPI')).toContain('Сплатив бронювання'))
    expect(input.value).toBe('')
  })

  it('архив воронки и отметка «воронка допродажу»', async () => {
    const api = await renderAt('/settings/pipelines')
    const settings = await screen.findByRole('form', { name: 'Налаштування воронки ALPI' })
    fireEvent.click(within(settings).getByRole('checkbox', { name: 'Воронка допродажу' }))
    fireEvent.click(within(settings).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.pipelines[0]?.isUpsell).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'В архів' }))
    await screen.findByRole('button', { name: 'Повернути з архіву' })
    expect(api.pipelines[0]?.archivedAt).not.toBeNull()
    expect(screen.getByText(/в архіві/)).toBeTruthy()
  })

  it('поле «Неактивна (днів)» сохраняет срок этапа и выключает его (тикет crm-filters/14)', async () => {
    const api = await renderAt('/settings/pipelines')
    const form = await screen.findByRole('form', { name: 'Неактивність етапу «Новий лід»' })
    const days = within(form).getByRole('spinbutton', {
      name: 'Неактивна (днів)',
    }) as HTMLInputElement
    const off = within(form).getByRole('checkbox', { name: 'вимкнено' }) as HTMLInputElement
    // Стартовые этапы — без срока: переключатель «вимкнено», поле недоступно.
    expect([off.checked, days.disabled]).toEqual([true, true])

    fireEvent.click(off)
    expect(days.disabled).toBe(false)
    fireEvent.change(days, { target: { value: '7' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.pipelines[0]?.stages[0]?.rottingDays).toBe(7))
    // Остальные этапы не тронуты; после перечитывания поле показывает сохранённый срок.
    expect(api.pipelines[0]?.stages.slice(1).map((s) => s.rottingDays)).toEqual([null, null])
    await waitFor(() => {
      const saved = screen.getByRole('form', { name: 'Неактивність етапу «Новий лід»' })
      expect(
        (within(saved).getByRole('spinbutton', { name: 'Неактивна (днів)' }) as HTMLInputElement)
          .value,
      ).toBe('7')
    })

    const saved = screen.getByRole('form', { name: 'Неактивність етапу «Новий лід»' })
    fireEvent.click(within(saved).getByRole('checkbox', { name: 'вимкнено' }))
    fireEvent.click(within(saved).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.pipelines[0]?.stages[0]?.rottingDays).toBeNull())
  })

  it('поле «Неактивна (днів)» каждого этапа находится по роли и имени, и выключенное (crm-filters/38)', async () => {
    // Приёмка видела в дереве доступности безымянное поле; имя даёт `<label>` вокруг поля.
    await renderAt('/settings/pipelines')
    for (const name of ['Новий лід', 'Передано в роботу', 'Був на вебінарі']) {
      const form = await screen.findByRole('form', { name: `Неактивність етапу «${name}»` })
      const days = within(form).getByRole('spinbutton', { name: 'Неактивна (днів)' })
      expect((days as HTMLInputElement).disabled).toBe(true)
    }
  })

  it('этапы — таблица с одной строкой заголовков; у полей строк свои имена, «Видалити етап» — значок (crm-pipedrive-look/64)', async () => {
    await renderAt('/settings/pipelines')
    const table = await screen.findByRole('table', { name: 'Етапи воронки ALPI' })
    const rows = within(table).getAllByRole('row')
    // Подписи — один раз, в строке заголовков; у строк этапов подписей над полями нет.
    const headerRows = rows.filter((row) => within(row).queryAllByRole('columnheader').length > 0)
    expect(headerRows).toHaveLength(1)
    expect(
      within(headerRows[0] as HTMLElement)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['№', 'Назва', 'Неактивна (днів)', 'Порядок', 'Дії'])
    expect(within(table).queryByText('Неактивна (днів)', { selector: 'label' })).toBeNull()

    const stage = (
      within(table).getByRole('textbox', { name: 'Назва етапу «Новий лід»' }) as HTMLElement
    ).closest('tr') as HTMLElement
    // Подпись ушла в заголовок, но доступное имя у каждого поля строки осталось.
    const rotting = within(stage).getByRole('form', { name: 'Неактивність етапу «Новий лід»' })
    expect(within(rotting).getByRole('spinbutton', { name: 'Неактивна (днів)' })).toBeTruthy()
    expect(within(rotting).getByRole('checkbox', { name: 'вимкнено' })).toBeTruthy()
    expect(within(stage).getByRole('button', { name: 'Вище: Новий лід' })).toBeTruthy()
    // «Видалити етап» — кнопка-значок в последней ячейке строки, имя — в aria-label.
    const remove = within(stage).getByRole('button', { name: 'Видалити етап «Новий лід»' })
    expect(remove.textContent).toBe('')
    expect(remove.querySelector('svg')).not.toBeNull()
    expect(remove.closest('td')).toBe(stage.lastElementChild)
  })

  it('подтверждение удаления этапа — строкой под этапом, таблица не ломается', async () => {
    await renderAt('/settings/pipelines')
    const table = await screen.findByRole('table', { name: 'Етапи воронки ALPI' })
    fireEvent.click(within(table).getByRole('button', { name: 'Видалити етап «Новий лід»' }))
    const confirm = within(table).getByRole('button', { name: 'Так, видалити «Новий лід»' })
    const confirmRow = confirm.closest('tr') as HTMLElement
    expect(confirmRow.textContent).toMatch(/Етап зникне з канбану/)
    const stageRow = confirmRow.previousElementSibling as HTMLElement
    expect(within(stageRow).getByRole('textbox', { name: 'Назва етапу «Новий лід»' })).toBeTruthy()
    fireEvent.click(within(confirmRow).getByRole('button', { name: 'Скасувати' }))
    expect(within(table).queryByRole('button', { name: 'Так, видалити «Новий лід»' })).toBeNull()
  })

  it('axe: экран воронок — без нарушений', async () => {
    await renderAt('/settings/pipelines')
    const table = await screen.findByRole('table', { name: 'Етапи воронки ALPI' })
    const section = table.closest('section') as Element
    expect(await axeViolations(section)).toEqual([])
  })

  it('без права «сделки: смотреть» — сообщение; русский язык', async () => {
    await renderAt('/settings/pipelines', { language: 'ru', api: fakePipelinesApi({ deny: true }) })
    expect(await screen.findByText('Нет права «Сделки: смотреть» в этом проекте.')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Воронки')
  })
})

describe('поля на карточке канбана в настройках воронки', () => {
  const field = (id: string, code: string, pipelines: 'all' | string[] = 'all') =>
    ({
      id,
      entity: 'deal',
      groupId: '00000000-0000-4000-9700-000000009999',
      code,
      type: 'text',
      nameUk: `Поле ${code}`,
      nameRu: null,
      position: 1,
      pipelines,
      required: { mode: 'none' },
      isImportant: false,
      isFrequentlyFiltered: false,
      firstValueAt: null,
      convertingTo: null,
      archivedAt: null,
      purgeRequestedAt: null,
      options: [],
    }) as unknown as FakePipelinesApi['dealFieldList'][number]

  it('до семи полей, видимых в воронке; выбор сохраняется у воронки', async () => {
    const api = fakePipelinesApi()
    const alpi = api.pipelines[0]?.id ?? ''
    api.dealFieldList = [
      field('00000000-0000-4000-9700-000000000001', 'city'),
      field('00000000-0000-4000-9700-000000000002', 'vip'),
      field('00000000-0000-4000-9700-000000000003', 'other', [
        '00000000-0000-4000-9700-00000000ffff',
      ]),
    ]
    api.cardFieldIds = { [alpi]: ['00000000-0000-4000-9700-000000000002'] }
    await renderAt('/settings/pipelines', { api })
    const form = await screen.findByRole('form', { name: 'Поля на картці канбану: ALPI' })
    const slots = within(form).getAllByRole('combobox') as HTMLSelectElement[]
    expect(slots).toHaveLength(7)
    expect(within(form).getByText(/до 7\./)).toBeTruthy()
    expect(slots[0]?.value).toBe('00000000-0000-4000-9700-000000000002')
    // Поле другой воронки не предлагается.
    expect(
      within(slots[1] as HTMLElement)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['— немає —', 'Поле city', 'Поле vip'])
    fireEvent.change(slots[1] as HTMLElement, {
      target: { value: '00000000-0000-4000-9700-000000000001' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти поля картки' }))
    // После сохранения поля перечитываются и слоты пересоздаются — сообщение должно остаться
    // в новой форме (раньше пропадало вместе со старой).
    await waitFor(() => expect(form.isConnected).toBe(false))
    const saved = screen.getByRole('form', { name: 'Поля на картці канбану: ALPI' })
    expect(await within(saved).findByText('Поля картки збережено.')).toBeTruthy()
    expect(api.cardFieldIds[alpi]).toEqual([
      '00000000-0000-4000-9700-000000000002',
      '00000000-0000-4000-9700-000000000001',
    ])
  })

  it('семь полей сохраняются по порядку', async () => {
    const api = fakePipelinesApi()
    const alpi = api.pipelines[0]?.id ?? ''
    const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-9700-00000000001${i}`)
    api.dealFieldList = ids.map((id, i) => field(id, `f${i + 1}`))
    await renderAt('/settings/pipelines', { api })
    const form = await screen.findByRole('form', { name: 'Поля на картці канбану: ALPI' })
    const slots = within(form).getAllByRole('combobox')
    for (const [i, slot] of slots.entries()) {
      fireEvent.change(slot, { target: { value: ids[i] } })
    }
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти поля картки' }))
    await waitFor(() => expect(api.cardFieldIds[alpi]).toEqual(ids))
  })

  it('отказ API показан сообщением', async () => {
    const api = fakePipelinesApi()
    api.dealFieldList = [field('00000000-0000-4000-9700-000000000001', 'city')]
    await renderAt('/settings/pipelines', { api })
    const form = await screen.findByRole('form', { name: 'Поля на картці канбану: ALPI' })
    api.dealFieldList = []
    const [slot] = within(form).getAllByRole('combobox')
    fireEvent.change(slot as HTMLElement, {
      target: { value: '00000000-0000-4000-9700-000000000001' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти поля картки' }))
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Поле недоступне в цій воронці або приховане від вас.',
    )
  })
})

// Тикет crm-fields/11: обязательные системные поля сделки.
describe('обязательные поля угоди в настройке воронки', () => {
  const NAME = 'Обов’язкові поля угоди: ALPI'
  const formReady = () => screen.findByRole('form', { name: NAME })

  it('по умолчанию ни одно не обязательно; этап и «лише при виграші» сохраняются', async () => {
    const api = await renderAt('/settings/pipelines')
    const pipeline = api.pipelines[0]
    if (!pipeline) throw new Error('нет воронки')
    const form = await formReady()
    const lists = within(form).getAllByRole('combobox') as HTMLSelectElement[]
    expect(lists).toHaveLength(REQUIRABLE_SYSTEM_FIELDS.length)
    expect(lists.map((list) => list.value)).toEqual(lists.map(() => ''))
    expect(
      within(lists[0] as HTMLElement)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([
      'не обов’язкове',
      'з етапу «Новий лід»',
      'з етапу «Передано в роботу»',
      'з етапу «Був на вебінарі»',
      'лише при виграші',
    ])
    const second = pipeline.stages[1]?.id ?? ''
    fireEvent.change(within(form).getByLabelText('Сума'), { target: { value: second } })
    fireEvent.change(within(form).getByLabelText('Телефон контакту'), { target: { value: 'won' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти обов’язкові поля' }))
    await waitFor(() => expect(form.isConnected).toBe(false))
    const saved = await formReady()
    expect(await within(saved).findByText('Обов’язкові поля збережено.')).toBeTruthy()
    expect(api.requiredFieldRules[pipeline.id]).toEqual([
      { field: 'amount', stageId: second },
      { field: 'contactPhone', stageId: null },
    ])

    fireEvent.change(within(saved).getByLabelText('Сума'), { target: { value: '' } })
    api.failNextWith = 'INVALID_INPUT'
    fireEvent.click(within(saved).getByRole('button', { name: 'Зберегти обов’язкові поля' }))
    expect((await within(saved).findByRole('alert')).textContent).toContain('Не вдалося зберегти')
    expect(api.requiredFieldRules[pipeline.id]).toHaveLength(2)
  })

  it('без права «воронки и этапы» — строкой, без формы', async () => {
    const api = fakePipelinesApi({ access: accessOf('manager') })
    const pipeline = api.pipelines[0]
    if (!pipeline) throw new Error('нет воронки')
    api.requiredFieldRules[pipeline.id] = [
      { field: 'amount', stageId: pipeline.stages[2]?.id ?? '' },
      { field: 'products', stageId: null },
    ]
    await renderAt('/settings/pipelines', { api })
    expect(
      await screen.findByText(
        'Обов’язкові поля угоди: Сума (з етапу «Був на вебінарі»), Товари (лише при виграші)',
      ),
    ).toBeTruthy()
    expect(screen.queryByRole('form', { name: NAME })).toBeNull()
  })

  // Тикет crm-fields/12.
  const club = fieldDef({ groupId: 'g', entity: 'contact', code: 'club', nameUk: 'Клуб' })
  const size = fieldDef({ groupId: 'g', entity: 'organization', code: 'size', nameUk: 'Штат' })

  it('поля контакта и организации, свои тоже: выбираются и снимаются', async () => {
    const api = fakePipelinesApi()
    api.recordFieldList = {
      contact: [club, { ...club, id: 'archived', nameUk: 'Старе', archivedAt: '2026-12-01' }],
      organization: [size],
    }
    const pipeline = api.pipelines[0]
    if (!pipeline) throw new Error('нет воронки')
    await renderAt('/settings/pipelines', { api })
    const form = await formReady()
    const contact = within(within(form).getByRole('group', { name: 'Основний контакт' }))
    expect(contact.queryByLabelText('Старе')).toBeNull()
    fireEvent.change(contact.getByLabelText('Клуб'), { target: { value: 'won' } })
    fireEvent.change(contact.getByLabelText('Посада контакту'), { target: { value: 'won' } })
    fireEvent.change(within(form).getByLabelText('Мітки'), { target: { value: 'won' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти обов’язкові поля' }))
    await waitFor(() => expect(form.isConnected).toBe(false))
    expect(api.requiredFieldRules[pipeline.id]).toEqual([
      { field: 'labels', stageId: null },
      { field: 'contactJobTitle', stageId: null },
    ])
    expect(api.recordRules[pipeline.id]).toMatchObject([{ fieldId: club.id, stageId: null }])

    const saved = await formReady()
    fireEvent.change(within(saved).getByLabelText('Клуб'), { target: { value: '' } })
    fireEvent.click(within(saved).getByRole('button', { name: 'Зберегти обов’язкові поля' }))
    await waitFor(() => expect(api.recordRules[pipeline.id]).toEqual([]))
  })

  it('свои поля не прочитаны: правила на них форма не показывает и не снимает', async () => {
    const api = fakePipelinesApi()
    const pipeline = api.pipelines[0]
    if (!pipeline) throw new Error('нет воронки')
    const kept = {
      fieldId: club.id,
      entity: 'contact' as const,
      ...{ code: 'club', nameUk: 'Клуб', nameRu: null, stageId: null },
    }
    api.recordRules[pipeline.id] = [kept]
    api.failRecordFields = true
    await renderAt('/settings/pipelines', { api })
    const form = await formReady()
    expect(within(form).getByRole('alert').textContent).toContain('власні поля контакту')
    fireEvent.change(within(form).getByLabelText('Сума'), { target: { value: 'won' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти обов’язкові поля' }))
    await waitFor(() => expect(api.requiredFieldRules[pipeline.id]).toHaveLength(1))
    expect(api.recordRules[pipeline.id]).toEqual([kept])
  })

  it('поля закрытых для роли разделов не названы: сказано, сколько на них требований', async () => {
    const access = accessOf('admin')
    access.permissions.actions.contacts = []
    const api = fakePipelinesApi({ access })
    api.recordFieldList.contact = [club]
    const pipeline = api.pipelines[0]
    if (!pipeline) throw new Error('нет воронки')
    api.hiddenStages[pipeline.id] = [null, null]
    await renderAt('/settings/pipelines', { api })
    const form = await formReady()
    expect(within(form).getByText('Ще 2 вимоги — на поля, недоступні вашій ролі.')).toBeTruthy()
    for (const name of ['Клуб', 'Учасники', 'Посада контакту']) {
      expect(within(form).queryByLabelText(name)).toBeNull()
    }
    // Телефон и email названы и без права на контакты, как в тикете 11.
    expect(within(form).getByLabelText('Телефон контакту')).toBeTruthy()
    expect(within(form).getByLabelText('Адреса організації')).toBeTruthy()
  })
})

describe('экран причин проигрыша', () => {
  it('«Вимагати причину програшу» (тикет crm-deals/25): выключено по умолчанию, меняется сразу; отказ — сообщением', async () => {
    const api = await renderAt('/settings/lost-reasons')
    const toggle = await screen.findByRole('switch', { name: 'Вимагати причину програшу' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
    expect(api.reasonRequired).toBe(true)
    expect(screen.getByText(/ні в CRM, ні через API/)).toBeTruthy()

    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false))
    api.failNextWith = 'PERMISSION_DENIED'
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('настройка не загрузилась — сообщение, а не «выключено»; причины на месте', async () => {
    const api = fakePipelinesApi()
    api.lostReasonRequired = async () => {
      throw new RolesApiError(500, 'INTERNAL')
    }
    await renderAt('/settings/lost-reasons', { api })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Вимагати причину програшу/)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.getByRole('list', { name: 'Причини групи Якість ліда' })).toBeTruthy()
  })

  it('группа с причинами; новая причина; архив причины; порядок групп', async () => {
    const api = await renderAt('/settings/lost-reasons')
    const reasons = await screen.findByRole('list', { name: 'Причини групи Якість ліда' })
    expect(
      within(reasons)
        .getAllByRole('textbox')
        .map((input) => (input as HTMLInputElement).value),
    ).toEqual(['Не дозвон', 'Не актуально'])

    const newReason = screen.getByRole('textbox', { name: 'Нова причина групи Якість ліда' })
    fireEvent.change(newReason, { target: { value: 'Пенсіонер' } })
    fireEvent.click(
      within(newReason.closest('form') as HTMLElement).getByRole('button', { name: 'Додати' }),
    )
    await waitFor(() => expect(api.groups[0]?.reasons.map((r) => r.name)).toContain('Пенсіонер'))

    const row = (await screen.findByRole('textbox', { name: 'Назва причини «Не дозвон»' })).closest(
      'li',
    ) as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'В архів' }))
    await waitFor(() => expect(api.groups[0]?.reasons[0]?.archivedAt).not.toBeNull())
    await within(row).findByRole('button', { name: 'Повернути з архіву' })

    const groupForm = screen.getByRole('form', { name: 'Нова група' })
    fireEvent.change(within(groupForm).getByRole('textbox', { name: 'Назва групи' }), {
      target: { value: 'Інше' },
    })
    fireEvent.click(within(groupForm).getByRole('button', { name: 'Створити групу' }))
    await screen.findByRole('list', { name: 'Причини групи Інше' })
    fireEvent.click(screen.getByRole('button', { name: 'Вище: Інше' }))
    await waitFor(() => expect(api.groups.map((g) => g.name)).toEqual(['Інше', 'Якість ліда']))
  })

  it('отказ 409 при создании группы не стирает введённое название', async () => {
    const api = await renderAt('/settings/lost-reasons')
    const form = await screen.findByRole('form', { name: 'Нова група' })
    const input = within(form).getByRole('textbox', { name: 'Назва групи' }) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Якість ліда' } })
    api.failNextWith = 'LOST_REASON_GROUP_NAME_TAKEN'
    fireEvent.click(within(form).getByRole('button', { name: 'Створити групу' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Група з такою назвою вже є.')
    expect(input.value).toBe('Якість ліда')
  })

  it('разделы настроек ведут на оба экрана', async () => {
    await renderAt('/settings')
    const nav = await screen.findByRole('navigation', { name: 'Розділи налаштувань' })
    expect(within(nav).getByRole('link', { name: 'Воронки' }).getAttribute('href')).toBe(
      '/p/alpi/settings/pipelines',
    )
    expect(within(nav).getByRole('link', { name: 'Причини програшу' }).getAttribute('href')).toBe(
      '/p/alpi/settings/lost-reasons',
    )
  })

  it('плитки разделов — значок и описание; имя ссылки — только название (crm-pipedrive-look/64)', async () => {
    await renderAt('/settings')
    const nav = await screen.findByRole('navigation', { name: 'Розділи налаштувань' })
    const link = within(nav).getByRole('link', { name: 'Воронки' })
    const tile = link.closest('li') as HTMLElement
    expect(tile.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    // Описание читается как описание ссылки, а не входит в её имя.
    const describedBy = link.getAttribute('aria-describedby') ?? ''
    expect(document.getElementById(describedBy)?.textContent).toBe(
      'Етапи угод, неактивність етапів і поля на картці канбану.',
    )
    for (const item of within(nav).getAllByRole('link')) {
      const id = item.getAttribute('aria-describedby') ?? ''
      expect(document.getElementById(id)?.textContent, item.textContent ?? '').toBeTruthy()
    }
    expect(await axeViolations(nav)).toEqual([])
  })
})
