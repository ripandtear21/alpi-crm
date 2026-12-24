import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { LostReasonGroupSummary } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { fakeContactsApi } from '../../components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from '../../components/custom-fields/custom-fields-api.tsx'
import { fakeCustomFieldsApi } from '../../components/custom-fields/fake-custom-fields-api.ts'
import { DealLabelsApiProvider } from '../../components/deal-labels/deal-labels-api.tsx'
import { fakeDealLabelsApi } from '../../components/deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { ContactsApiProvider } from '../../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from '../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from '../../components/timeline/fake-timeline-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { DEAL_ID, type FakeDealCardApi, fakeDealCardApi } from './$dealId/fake-deal-card-api.ts'
import { DealMergesApiProvider } from './$dealId/merge/deal-merges-api.tsx'
import { fakeDealMergesApi } from './$dealId/merge/fake-deal-merges-api.ts'
import { fakeRegistrationsApi } from './$dealId/registrations/fake-registrations-api.ts'
import { RegistrationsApiProvider } from './$dealId/registrations/registrations-api.tsx'
import type { LoseInput } from './deals-api.ts'
import { fakeDeal, fakeDealsApi } from './fake-deals-api.ts'
import { LostDialog } from './lost-dialog.tsx'

// Окно «Позначити як програну» (тикет crm-pipedrive-look/24): одно поле причины с поиском по
// «Група | Причина», свободная причина «Інша причина: …» уходит как `lostReasonText`,
// необязательный комментарий — как `lostComment`. Одно и то же окно на канбане и в карточке.
// Причину можно пропустить, если проект её не требует (тикет crm-deals/25).

const LEAD = '00000000-0000-4000-9700-000000000001'
const MONEY = '00000000-0000-4000-9700-000000000002'
const OLD = '00000000-0000-4000-9700-000000000003'
const NOT_ACTUAL = '00000000-0000-4000-9700-000000000011'
const NO_ANSWER = '00000000-0000-4000-9700-000000000012'
const STALE = '00000000-0000-4000-9700-000000000013'
const EXPENSIVE = '00000000-0000-4000-9700-000000000021'
const FORGOTTEN = '00000000-0000-4000-9700-000000000031'

const reason = (id: string, groupId: string, name: string, position: number, archived = false) => ({
  id,
  groupId,
  name,
  position,
  archivedAt: archived ? '2026-11-01T10:00:00.000Z' : null,
})

/** Справочник не по порядку: окно ставит группы и причины по `position`. */
const GROUPS: LostReasonGroupSummary[] = [
  {
    id: MONEY,
    name: 'Гроші',
    position: 2,
    archivedAt: null,
    reasons: [reason(EXPENSIVE, MONEY, 'Дорого', 1)],
  },
  {
    id: LEAD,
    name: 'Якість ліда',
    position: 1,
    archivedAt: null,
    reasons: [
      reason(NO_ANSWER, LEAD, 'Не відповідає', 2),
      reason(STALE, LEAD, 'Застаріла заявка', 3, true),
      reason(NOT_ACTUAL, LEAD, 'Не актуально', 1),
    ],
  },
  {
    id: OLD,
    name: 'Архівна група',
    position: 3,
    archivedAt: '2026-11-01T10:00:00.000Z',
    reasons: [reason(FORGOTTEN, OLD, 'Забута причина', 1)],
  },
]

function renderDialog({
  groups = GROUPS,
  language = 'uk',
  reasonRequired = true,
}: {
  groups?: LostReasonGroupSummary[]
  language?: Language
  reasonRequired?: boolean
} = {}) {
  const onSubmit = vi.fn<(input: LoseInput) => void>()
  const onClose = vi.fn()
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <LostDialog
        groups={groups}
        reasonRequired={reasonRequired}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    </I18nextProvider>,
  )
  const dialog = screen.getByRole('dialog')
  return { dialog, onSubmit, onClose }
}

function type(dialog: HTMLElement, text: string) {
  fireEvent.change(within(dialog).getByRole('combobox', { name: /^Причина програшу/ }), {
    target: { value: text },
  })
}

const offered = (dialog: HTMLElement) =>
  within(dialog)
    .queryAllByRole('option')
    .map((option) => option.textContent)

const submitButton = (dialog: HTMLElement) =>
  within(dialog).getByRole('button', { name: 'Позначити як програну' }) as HTMLButtonElement

describe('окно «Позначити як програну»', () => {
  it('заголовок, поле причины, комментарий, подпись о настройках, «Скасувати»', () => {
    const { dialog, onClose } = renderDialog()
    expect(within(dialog).getByRole('heading', { name: 'Позначити як програну' })).toBeTruthy()
    expect(within(dialog).getByRole('combobox', { name: 'Причина програшу' })).toBeTruthy()
    const comment = within(dialog).getByRole('textbox', { name: "Коментар (необов'язково)" })
    expect(comment.tagName).toBe('TEXTAREA')
    expect(
      within(dialog).getByText('Причини програшу налаштовує адміністратор у «Налаштуваннях».'),
    ).toBeTruthy()
    // Главная кнопка — красная с заливкой, как в Pipedrive; «Скасувати» — вторичная
    // (тикет crm-pipedrive-look/49). Обе в подвале окна.
    expect(submitButton(dialog).className).toBe('ui-button ui-button--danger-solid')
    const cancel = within(dialog).getByRole('button', { name: 'Скасувати' })
    expect(cancel.className).toBe('ui-button ui-button--secondary')
    expect(cancel.closest('.ui-dialog__foot')).toBe(
      submitButton(dialog).closest('.ui-dialog__foot'),
    )
    fireEvent.click(cancel)
    expect(onClose).toHaveBeenCalled()
  })

  it('поиск по части названия причины и по части названия группы; список плоский «Група | Причина» в порядке справочника', () => {
    const { dialog } = renderDialog()
    type(dialog, 'дорог')
    expect(offered(dialog)).toEqual(['Гроші | Дорого', 'Інша причина: дорог'])
    type(dialog, 'якість')
    expect(offered(dialog)).toEqual([
      'Якість ліда | Не актуально',
      'Якість ліда | Не відповідає',
      'Інша причина: якість',
    ])
    // Слова из группы и причины вместе.
    type(dialog, 'ліда відпов')
    expect(offered(dialog)[0]).toBe('Якість ліда | Не відповідає')
    expect(offered(dialog)).toHaveLength(2)
  })

  it('архивные причины и причины архивной группы не предлагаются', () => {
    const { dialog } = renderDialog()
    type(dialog, 'застаріла')
    expect(offered(dialog)).toEqual(['Інша причина: застаріла'])
    type(dialog, 'забута')
    expect(offered(dialog)).toEqual(['Інша причина: забута'])
    type(dialog, 'архівна')
    expect(offered(dialog)).toEqual(['Інша причина: архівна'])
  })

  it('проект требует причину: без неё кнопка недоступна и запрос не уходит; правка текста снимает выбор', () => {
    const { dialog, onSubmit } = renderDialog()
    const submit = submitButton(dialog)
    expect(submit.disabled).toBe(true)
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement)
    // Текст введён, но пункт не выбран — причины ещё нет.
    type(dialog, 'дорог')
    expect(submit.disabled).toBe(true)
    fireEvent.mouseDown(within(dialog).getByRole('option', { name: 'Гроші | Дорого' }))
    expect(submit.disabled).toBe(false)
    type(dialog, 'Гроші | Дорог')
    expect(submit.disabled).toBe(true)
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  describe('причину можно пропустить', () => {
    const OPTIONAL = "Причина програшу (необов'язково)"

    it('пустое окно отправляется без причины, комментарий — сам по себе', () => {
      const { dialog, onSubmit } = renderDialog({ reasonRequired: false })
      expect(within(dialog).getByRole('combobox', { name: OPTIONAL })).toBeTruthy()
      fireEvent.click(submitButton(dialog))
      expect(onSubmit).toHaveBeenLastCalledWith({})
      fireEvent.change(within(dialog).getByRole('textbox', { name: "Коментар (необов'язково)" }), {
        target: { value: 'Не відповідає' },
      })
      fireEvent.click(submitButton(dialog))
      expect(onSubmit).toHaveBeenLastCalledWith({ lostComment: 'Не відповідає' })
    })

    it('введённый, но не выбранный текст молча не пропадает: кнопка ждёт выбора или очистки', () => {
      const { dialog, onSubmit } = renderDialog({ reasonRequired: false })
      const field = within(dialog).getByRole('combobox', { name: OPTIONAL })
      fireEvent.change(field, { target: { value: 'дорог' } })
      expect(submitButton(dialog).disabled).toBe(true)
      fireEvent.submit(dialog.querySelector('form') as HTMLFormElement)
      expect(onSubmit).not.toHaveBeenCalled()
      fireEvent.mouseDown(within(dialog).getByRole('option', { name: 'Гроші | Дорого' }))
      fireEvent.click(submitButton(dialog))
      expect(onSubmit).toHaveBeenLastCalledWith({ lostReasonId: EXPENSIVE })
      fireEvent.change(field, { target: { value: '' } })
      fireEvent.click(submitButton(dialog))
      expect(onSubmit).toHaveBeenLastCalledWith({})
    })

    it('по-русски и axe', async () => {
      const { dialog } = renderDialog({ reasonRequired: false, language: 'ru' })
      expect(
        within(dialog).getByRole('combobox', { name: 'Причина проигрыша (необязательно)' }),
      ).toBeTruthy()
      expect(await axeViolations(dialog)).toEqual([])
    })
  })

  it('выбранная причина и комментарий уходят в запрос', () => {
    const { dialog, onSubmit } = renderDialog()
    type(dialog, 'не акт')
    fireEvent.mouseDown(within(dialog).getByRole('option', { name: 'Якість ліда | Не актуально' }))
    expect(
      (within(dialog).getByRole('combobox', { name: 'Причина програшу' }) as HTMLInputElement)
        .value,
    ).toBe('Якість ліда | Не актуально')
    fireEvent.change(within(dialog).getByRole('textbox', { name: "Коментар (необов'язково)" }), {
      target: { value: '  Купили курс\nу конкурента  ' },
    })
    fireEvent.click(submitButton(dialog))
    expect(onSubmit).toHaveBeenCalledWith({
      lostReasonId: NOT_ACTUAL,
      lostComment: 'Купили курс\nу конкурента',
    })
  })

  it('свободная причина уходит как lostReasonText; пустой комментарий не отправляется', () => {
    const { dialog, onSubmit } = renderDialog()
    type(dialog, '  Переїхали в інше місто ')
    fireEvent.mouseDown(
      within(dialog).getByRole('option', { name: 'Інша причина: Переїхали в інше місто' }),
    )
    fireEvent.click(submitButton(dialog))
    expect(onSubmit).toHaveBeenCalledWith({ lostReasonText: 'Переїхали в інше місто' })
  })

  describe('дата проигрыша', () => {
    const field = (dialog: HTMLElement) =>
      within(dialog).getByLabelText<HTMLInputElement>('Дата програшу')

    it('стоит «сейчас»; нетронутая и очищенная не уходит, введённая уходит моментом', () => {
      const { dialog, onSubmit } = renderDialog({ reasonRequired: false })
      expect(Math.abs(Date.now() - new Date(field(dialog).value).getTime())).toBeLessThan(120_000)
      const submit = () => fireEvent.submit(dialog.querySelector('form') as HTMLFormElement)
      submit()
      fireEvent.change(field(dialog), { target: { value: '' } })
      submit()
      fireEvent.change(field(dialog), { target: { value: '2026-11-02T12:30' } })
      submit()
      expect(onSubmit.mock.calls.map(([input]) => input)).toEqual([
        {},
        {},
        { lostAt: new Date('2026-11-02T12:30').toISOString() },
      ])
    })

    it('год вне границ — ошибка у поля, запрос не уходит', () => {
      const { dialog, onSubmit } = renderDialog({ reasonRequired: false })
      fireEvent.change(field(dialog), { target: { value: '0026-11-02T12:30' } })
      fireEvent.submit(dialog.querySelector('form') as HTMLFormElement)
      expect(within(dialog).getByText(/1800/)).toBeTruthy()
      expect(onSubmit).not.toHaveBeenCalled()
    })
  })

  it('стрелки и Enter выбирают пункт с клавиатуры', () => {
    const { dialog, onSubmit } = renderDialog()
    type(dialog, 'дорого')
    const field = within(dialog).getByRole('combobox', { name: 'Причина програшу' })
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    fireEvent.keyDown(field, { key: 'Enter' })
    fireEvent.click(submitButton(dialog))
    expect(onSubmit).toHaveBeenCalledWith({ lostReasonId: EXPENSIVE })
  })

  it('текст совпал с причиной из списка — «Інша причина» не предлагается', () => {
    const { dialog } = renderDialog()
    type(dialog, 'дорого')
    expect(offered(dialog)).toEqual(['Гроші | Дорого'])
    type(dialog, 'гроші | дорого')
    expect(offered(dialog)).toEqual(['Гроші | Дорого'])
  })

  // Все действующие причины без ввода текста (тикет crm-pipedrive-look/69).
  const ALL_REASONS = [
    'Якість ліда | Не актуально',
    'Якість ліда | Не відповідає',
    'Гроші | Дорого',
  ]

  it('щелчок по пустому полю показывает все действующие причины; ввод сужает, очистка возвращает все', async () => {
    const user = userEvent.setup()
    const { dialog } = renderDialog()
    expect(offered(dialog)).toEqual([])
    const field = within(dialog).getByRole('combobox', { name: 'Причина програшу' })
    await user.click(field)
    expect(offered(dialog)).toEqual(ALL_REASONS)
    await user.type(field, 'відпов')
    expect(offered(dialog)).toEqual(['Якість ліда | Не відповідає', 'Інша причина: відпов'])
    await user.clear(field)
    expect(offered(dialog)).toEqual(ALL_REASONS)
  })

  it('только клавиатура: фокус открывает список, стрелка и Enter выбирают причину, форма не уходит', async () => {
    const user = userEvent.setup()
    const { dialog, onSubmit } = renderDialog()
    const field = within(dialog).getByRole('combobox', { name: 'Причина програшу' })
    within(dialog).getByRole('button', { name: 'Закрити' }).focus()
    await user.tab()
    expect(document.activeElement).toBe(field)
    expect(offered(dialog)).toEqual(ALL_REASONS)
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect((field as HTMLInputElement).value).toBe('Якість ліда | Не відповідає')
    expect(offered(dialog)).toEqual([])
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.click(submitButton(dialog))
    expect(onSubmit).toHaveBeenCalledWith({ lostReasonId: NO_ANSWER })
  })

  it('причина уже выбрана: список снова показывает все, Enter без выделения форму не отправляет', async () => {
    const user = userEvent.setup()
    const { dialog, onSubmit } = renderDialog()
    const field = within(dialog).getByRole('combobox', { name: 'Причина програшу' })
    await user.click(field)
    await user.keyboard('{ArrowDown}{Enter}')
    await user.click(field)
    expect(offered(dialog)).toEqual(ALL_REASONS)
    await user.keyboard('{Enter}')
    expect(onSubmit).not.toHaveBeenCalled()
    // Выбор на месте, пока не выбран другой пункт.
    expect(submitButton(dialog).disabled).toBe(false)
    await user.click(within(dialog).getByRole('option', { name: 'Гроші | Дорого' }))
    fireEvent.click(submitButton(dialog))
    expect(onSubmit).toHaveBeenCalledWith({ lostReasonId: EXPENSIVE })
  })

  it('причина выбрана, менеджер ушёл в другое окно и вернулся: список не закрывает комментарий', async () => {
    const user = userEvent.setup()
    const { dialog } = renderDialog()
    const field = within(dialog).getByRole('combobox', { name: 'Причина програшу' })
    await user.click(field)
    await user.keyboard('{ArrowDown}{Enter}')
    // Фокус потерял документ, а не поле.
    fireEvent.blur(field)
    expect(document.activeElement).toBe(field)
    fireEvent.focus(field)
    expect(offered(dialog)).toEqual([])
    expect((field as HTMLInputElement).value).toBe('Якість ліда | Не актуально')
  })

  it('Esc закрывает список, но не окно; второй Esc закрывает окно', async () => {
    const user = userEvent.setup()
    const { dialog, onClose } = renderDialog()
    await user.click(within(dialog).getByRole('combobox', { name: 'Причина програшу' }))
    await user.keyboard('{Escape}')
    expect(offered(dialog)).toEqual([])
    expect(onClose).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('причин в проекте нет — пустое поле ничего не открывает, Esc закрывает окно', async () => {
    const user = userEvent.setup()
    const { dialog, onClose } = renderDialog({ groups: [] })
    const field = within(dialog).getByRole('combobox', { name: 'Причина програшу' })
    await user.click(field)
    await user.keyboard('{ArrowDown}')
    expect(field.getAttribute('aria-expanded')).toBe('false')
    expect(within(dialog).queryByRole('status')).toBeNull()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('справочник пуст — свободная причина всё равно доступна', () => {
    const { dialog, onSubmit } = renderDialog({ groups: [] })
    type(dialog, 'Інше')
    fireEvent.mouseDown(within(dialog).getByRole('option', { name: 'Інша причина: Інше' }))
    fireEvent.click(submitButton(dialog))
    expect(onSubmit).toHaveBeenCalledWith({ lostReasonText: 'Інше' })
  })

  it('свободная причина длиннее 200 символов не предлагается', () => {
    const { dialog } = renderDialog()
    type(dialog, 'я'.repeat(201))
    expect(offered(dialog)).toEqual([])
    expect(within(dialog).getByRole('status').textContent).toBe('Причина — не довше 200 символів.')
  })

  it('по-русски: заголовок и «Другая причина»', () => {
    const { dialog } = renderDialog({ language: 'ru' })
    expect(within(dialog).getByRole('heading', { name: 'Пометить как проигранную' })).toBeTruthy()
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Причина проигрыша' }), {
      target: { value: 'Переезд' },
    })
    expect(offered(dialog)).toEqual(['Другая причина: Переезд'])
  })

  it('axe: нарушений нет — пустое окно и окно с открытым списком', async () => {
    const { dialog } = renderDialog()
    expect(await axeViolations(dialog)).toEqual([])
    type(dialog, 'якість')
    expect(await axeViolations(dialog)).toEqual([])
    type(dialog, '')
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'ArrowDown' })
    expect(offered(dialog)).toEqual(ALL_REASONS)
    expect(await axeViolations(dialog)).toEqual([])
  })
})

// Тело окна обрезает всё ниже своего края. happy-dom раскладку не считает, поэтому проверяются
// правила файла; само место списка на экране — скриншоты тикета crm-pipedrive-look/69.
it('список причин ограничен пятью строками и высотой экрана, под ним — место поля комментария', () => {
  const file = (path: string) =>
    readFileSync(
      fileURLToPath(import.meta.url).replace(/routes\/deals\/lost-dialog\.test\.tsx$/, path),
      'utf8',
    )
  const rule = (css: string, selector: string) =>
    css.split(`\n${selector} {`)[1]?.split('}')[0]?.replace(/\s+/g, ' ')
  const kanban = file('routes/deals/kanban.css')
  expect(rule(kanban, '.lost-dialog')).toContain('--popup-rows: 5;')
  expect(rule(kanban, '.lost-dialog .ui-textarea')).toContain('min-height: 136px;')
  // Высота списка в любом окне — общая (тикет crm-pipedrive-look/81).
  const ui = file('ui/ui.css')
  expect(ui.replace(/\s+/g, ' ')).toContain(
    '--dialog-list-h: min( calc(var(--popup-row) * var(--popup-rows, 8) + 12px), max(calc(100dvh - 300px), calc(var(--popup-row) * 2)) );',
  )
  expect(rule(ui, '.ui-dialog .ui-combobox .ui-popup')).toContain(
    'max-height: var(--dialog-list-h);',
  )
})

function providers(children: ReactNode, cards: FakeDealCardApi) {
  return (
    <I18nextProvider i18n={createI18n('uk')}>
      <CustomFieldsApiProvider api={fakeCustomFieldsApi()}>
        <ContactsApiProvider api={fakeContactsApi()}>
          <DealMergesApiProvider api={fakeDealMergesApi({ cards })}>
            <RegistrationsApiProvider api={fakeRegistrationsApi()}>
              <TasksApiProvider api={fakeTasksApi()}>
                <DealLabelsApiProvider api={fakeDealLabelsApi()}>{children}</DealLabelsApiProvider>
              </TasksApiProvider>
            </RegistrationsApiProvider>
          </DealMergesApiProvider>
        </ContactsApiProvider>
      </CustomFieldsApiProvider>
    </I18nextProvider>
  )
}

function renderAt(path: string, cards = fakeDealCardApi(), kanban = fakeDealsApi()) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: kanban,
    dealCard: cards,
    timeline: fakeTimelineApi(),
    queryClient,
  })
  render(
    providers(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
      cards,
    ),
  )
  return { cards, kanban }
}

/** Признаки окна: заголовок, поле причины, поле комментария, кнопка. */
async function anatomy(dialog: HTMLElement) {
  await within(dialog).findByRole('combobox', { name: "Причина програшу (необов'язково)" })
  return {
    className: dialog.className,
    title: within(dialog).getByRole('heading').textContent,
    fields: [
      within(dialog).getByRole('combobox').closest('label')?.textContent,
      within(dialog).getByRole('textbox', { name: "Коментар (необов'язково)" }).tagName,
    ],
    buttons: within(dialog)
      .getAllByRole('button')
      .map((button) => button.textContent)
      .filter((text) => text !== ''),
  }
}

describe('одно окно на канбане и в карточке сделки', { timeout: 20_000 }, () => {
  it('на канбане и в карточке щелчок по пустому полю сразу показывает причины', async () => {
    const user = userEvent.setup()
    const deal = fakeDeal({ title: 'Програшна' })
    renderAt('/p/alpi/deals', fakeDealCardApi(), fakeDealsApi([deal]))
    const card = await screen.findByRole('article', { name: 'Програшна' }, { timeout: 5000 })
    fireEvent.dragStart(card)
    fireEvent.drop(screen.getByText('Програно'))
    const onBoard = await screen.findByRole('dialog', { name: 'Позначити як програну' })
    await user.click(await within(onBoard).findByRole('combobox', { name: /^Причина програшу/ }))
    expect(offered(onBoard)).toEqual(['Якість ліда | Дорого'])
    cleanup()

    renderAt(`/p/alpi/deals/${DEAL_ID}`)
    await screen.findByRole('heading', { level: 1 }, { timeout: 5000 })
    await user.click(screen.getByRole('button', { name: 'Програно' }))
    const inCard = await screen.findByRole('dialog', { name: 'Позначити як програну' })
    await user.click(await within(inCard).findByRole('combobox', { name: /^Причина програшу/ }))
    expect(offered(inCard)).toEqual(['Гроші | Дорого'])
  })

  it('канбан и карточка открывают одно и то же окно; из карточки свободная причина и комментарий доходят до шапки', async () => {
    const deal = fakeDeal({ title: 'Програшна' })
    renderAt('/p/alpi/deals', fakeDealCardApi(), fakeDealsApi([deal]))
    const card = await screen.findByRole('article', { name: 'Програшна' }, { timeout: 5000 })
    fireEvent.dragStart(card)
    fireEvent.drop(screen.getByText('Програно'))
    const onBoard = await anatomy(
      await screen.findByRole('dialog', { name: 'Позначити як програну' }),
    )
    cleanup()

    const { cards } = renderAt(`/p/alpi/deals/${DEAL_ID}`)
    await screen.findByRole('heading', { level: 1 }, { timeout: 5000 })
    fireEvent.click(screen.getByRole('button', { name: 'Програно' }))
    const dialog = await screen.findByRole('dialog', { name: 'Позначити як програну' })
    expect(await anatomy(dialog)).toEqual(onBoard)
    expect(onBoard.className).toContain('lost-dialog')

    type(dialog, 'Переїхали')
    fireEvent.mouseDown(within(dialog).getByRole('option', { name: 'Інша причина: Переїхали' }))
    fireEvent.change(within(dialog).getByRole('textbox', { name: "Коментар (необов'язково)" }), {
      target: { value: 'Повернуться навесні' },
    })
    fireEvent.click(submitButton(dialog))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const saved = cards.deals.find((item) => item.id === DEAL_ID)
    expect(saved).toMatchObject({
      status: 'lost',
      lostReasonId: null,
      lostReasonText: 'Переїхали',
      lostComment: 'Повернуться навесні',
    })
    expect(await screen.findByText('Програно: Переїхали')).toBeTruthy()
    expect(screen.getByText('Коментар до програшу: Повернуться навесні')).toBeTruthy()
  })
})
