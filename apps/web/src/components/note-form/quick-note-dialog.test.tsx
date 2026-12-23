import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { fakeSearchApi } from '../search-bar/fake-search-api.ts'
import { fakeTimelineApi } from '../timeline/fake-timeline-api.ts'
import { TimelineApiError, type TimelineEntity } from '../timeline/timeline-api.ts'
import { QuickNoteDialog, type QuickNoteRecord } from './quick-note-dialog.tsx'

// Окно «Нова нотатка» быстрого добавления (тикет crm-pipedrive-look/21): запись — поиском шапки,
// текст — редактором заметки тикета 45; сохранение — заметка в ленте выбранной записи. Имена
// вымышленные.

const PROJECT = '00000000-0000-4000-8000-00000000000a'
const DEAL = '00000000-0000-4000-9300-000000000101'
const CONTACT = '00000000-0000-4000-9300-000000000102'
const ORGANIZATION = '00000000-0000-4000-9300-000000000103'

function renderDialog(
  entities: readonly TimelineEntity[] = ['deals', 'contacts', 'organizations'],
) {
  const search = fakeSearchApi({
    deals: [
      {
        id: DEAL,
        title: 'Альфа: курс англійської',
        status: 'open',
        archivedAt: null,
        ownerId: null,
      },
    ],
    contacts: [{ id: CONTACT, firstName: 'Альфія', lastName: 'Вигадана', phones: [] }],
    organizations: [{ id: ORGANIZATION, name: 'Альфа Лінгва' }],
  })
  const timeline = fakeTimelineApi()
  const onSaved = vi.fn<(record: QuickNoteRecord) => void>()
  const onClose = vi.fn()
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={new QueryClient()}>
        <QuickNoteDialog
          projectId={PROJECT}
          search={search}
          timeline={timeline}
          entities={entities}
          onClose={onClose}
          onSaved={onSaved}
        />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { timeline, onSaved, onClose }
}

async function dialog() {
  return screen.findByRole('dialog', { name: 'Нова нотатка' })
}

function write(scope: HTMLElement, html: string) {
  const editor = within(scope).getByRole('textbox', { name: 'Текст нотатки' })
  editor.innerHTML = html
  fireEvent.input(editor)
}

describe('окно «Нова нотатка»', () => {
  // Тикет crm-pipedrive-look/81.
  it('«Нічого не знайдено» — только после ответа сервера', async () => {
    const user = userEvent.setup()
    renderDialog()
    const box = await dialog()
    await user.type(within(box).getByRole('combobox', { name: 'Пошук запису' }), 'Щось')
    expect(within(box).queryByText('Нічого не знайдено.')).toBeNull()
    expect(await within(box).findByText('Нічого не знайдено.')).toBeTruthy()
  })

  // Тикет crm-pipedrive-look/86: прежний пустой ответ относился к прежнему тексту.
  it('после пустого ответа новый поиск не говорит «Нічого не знайдено» до своего', async () => {
    renderDialog()
    const box = await dialog()
    const field = within(box).getByRole('combobox', { name: 'Пошук запису' })
    fireEvent.change(field, { target: { value: 'Щось' } })
    expect(await within(box).findByText('Нічого не знайдено.')).toBeTruthy()
    fireEvent.change(field, { target: { value: 'Щось інше' } })
    expect(within(box).queryByText('Нічого не знайдено.')).toBeNull()
    expect(await within(box).findByText('Нічого не знайдено.')).toBeTruthy()
  })

  it('выбрать сделку поиском, написать текст, сохранить — заметка в её ленте', async () => {
    const user = userEvent.setup()
    const { timeline, onSaved } = renderDialog()
    const addNote = vi.spyOn(timeline, 'addNote')
    const box = await dialog()
    const save = within(box).getByRole('button', { name: 'Зберегти нотатку' })
    // Без записи и текста сохранять нечего.
    expect(save.hasAttribute('disabled')).toBe(true)

    await user.type(within(box).getByRole('combobox', { name: 'Пошук запису' }), 'Альф')
    const option = await within(box).findByRole('option', { name: /Альфа: курс англійської/ })
    // Вид записи — подсказкой рядом с названием.
    expect(option.textContent).toContain('Угода')
    expect(within(box).getByRole('option', { name: /Альфія Вигадана/ }).textContent).toContain(
      'Контакт',
    )
    expect(within(box).getByRole('option', { name: /Альфа Лінгва/ }).textContent).toContain(
      'Організація',
    )
    fireEvent.mouseDown(option)
    // Выбранная запись — плашкой с кнопкой «Прибрати», поиска больше нет.
    expect(
      within(box).getByRole('button', { name: 'Прибрати «Альфа: курс англійської»' }),
    ).toBeTruthy()
    expect(within(box).queryByRole('combobox', { name: 'Пошук запису' })).toBeNull()
    expect(save.hasAttribute('disabled')).toBe(true)

    write(box, '<p>Домовились про <b>пробний урок</b></p>')
    expect(save.hasAttribute('disabled')).toBe(false)
    expect(await axeViolations(box)).toEqual([])
    await user.click(save)

    await waitFor(() =>
      expect(addNote).toHaveBeenCalledWith(
        PROJECT,
        'deals',
        DEAL,
        '<p>Домовились про <b>пробний урок</b></p>',
      ),
    )
    await waitFor(() =>
      expect(onSaved).toHaveBeenCalledWith({
        entity: 'deals',
        id: DEAL,
        name: 'Альфа: курс англійської',
      }),
    )
    const feed = await timeline.page(PROJECT, 'deals', DEAL)
    expect(feed.items.map((item) => item.note?.text)).toEqual([
      '<p>Домовились про <b>пробний урок</b></p>',
    ])
  })

  it('«Прибрати» возвращает поиск; заметку к контакту', async () => {
    const user = userEvent.setup()
    const { timeline, onSaved } = renderDialog()
    const addNote = vi.spyOn(timeline, 'addNote')
    const box = await dialog()
    await user.type(within(box).getByRole('combobox', { name: 'Пошук запису' }), 'Альф')
    fireEvent.mouseDown(await within(box).findByRole('option', { name: /Альфа Лінгва/ }))
    await user.click(within(box).getByRole('button', { name: 'Прибрати «Альфа Лінгва»' }))
    await user.type(within(box).getByRole('combobox', { name: 'Пошук запису' }), 'Альфія')
    fireEvent.mouseDown(await within(box).findByRole('option', { name: /Альфія Вигадана/ }))
    write(box, '<p>Передзвонити</p>')
    await user.click(within(box).getByRole('button', { name: 'Зберегти нотатку' }))
    await waitFor(() =>
      expect(addNote).toHaveBeenCalledWith(PROJECT, 'contacts', CONTACT, '<p>Передзвонити</p>'),
    )
    expect(onSaved).toHaveBeenCalledWith({
      entity: 'contacts',
      id: CONTACT,
      name: 'Альфія Вигадана',
    })
  })

  it('поиск предлагает только записи, к которым роль может добавить заметку', async () => {
    const user = userEvent.setup()
    renderDialog(['contacts'])
    const box = await dialog()
    await user.type(within(box).getByRole('combobox', { name: 'Пошук запису' }), 'Альф')
    await within(box).findByRole('option', { name: /Альфія Вигадана/ })
    expect(within(box).getAllByRole('option')).toHaveLength(1)
  })

  it('отказ API — сообщение в окне, окно не закрывается', async () => {
    const user = userEvent.setup()
    const { timeline, onSaved } = renderDialog()
    timeline.addNote = async () => {
      throw new TimelineApiError(403, 'PERMISSION_DENIED')
    }
    const box = await dialog()
    await user.type(within(box).getByRole('combobox', { name: 'Пошук запису' }), 'Альф')
    fireEvent.mouseDown(await within(box).findByRole('option', { name: /Альфа Лінгва/ }))
    write(box, '<p>Текст</p>')
    await user.click(within(box).getByRole('button', { name: 'Зберегти нотатку' }))
    expect(await within(box).findByText('Немає права на цю дію.')).toBeTruthy()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('текст без записи не сохраняется: «Зберегти нотатку» недоступна, пока запись не выбрана', async () => {
    const user = userEvent.setup()
    const { timeline } = renderDialog()
    const addNote = vi.spyOn(timeline, 'addNote')
    const box = await dialog()
    const save = within(box).getByRole('button', { name: 'Зберегти нотатку' })
    write(box, '<p>Без запису</p>')
    expect(save.hasAttribute('disabled')).toBe(true)
    await user.type(within(box).getByRole('combobox', { name: 'Пошук запису' }), 'Альф')
    fireEvent.mouseDown(await within(box).findByRole('option', { name: /Альфа Лінгва/ }))
    expect(save.hasAttribute('disabled')).toBe(false)
    // Запись убрали — снова недоступна.
    await user.click(within(box).getByRole('button', { name: 'Прибрати «Альфа Лінгва»' }))
    expect(save.hasAttribute('disabled')).toBe(true)
    expect(addNote).not.toHaveBeenCalled()
  })

  it('«Скасувати» закрывает окно', async () => {
    const user = userEvent.setup()
    const { onClose } = renderDialog()
    const box = await dialog()
    await user.click(within(box).getByRole('button', { name: 'Скасувати' }))
    expect(onClose).toHaveBeenCalled()
  })
})
