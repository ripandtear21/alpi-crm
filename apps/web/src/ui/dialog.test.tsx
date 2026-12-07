import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { act, configure, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n/index.ts'
import { Button } from './button.tsx'
import { Combobox } from './combobox.tsx'
import { Dialog, DialogActions, SidePanel } from './dialog.tsx'
import { Menu } from './menu.tsx'

function DialogDemo({ side = false, children }: { side?: boolean; children?: ReactNode }) {
  const [open, setOpen] = useState(false)
  const Frame = side ? SidePanel : Dialog
  return (
    <I18nextProvider i18n={createI18n('ru')}>
      <Button onClick={() => setOpen(true)}>Передать сделки</Button>
      <Frame
        open={open}
        onClose={() => setOpen(false)}
        title="Передача сделок"
        footer={<Button onClick={() => setOpen(false)}>Готово</Button>}
      >
        <p>Выберите, кому передать сделки.</p>
        {children}
      </Frame>
    </I18nextProvider>
  )
}

function SearchInDialog() {
  const [query, setQuery] = useState('')
  return (
    <Combobox
      label="Кому"
      value={query}
      onValueChange={setQuery}
      options={[{ id: 'u1', label: 'Олеся Коваль' }]}
      onSelect={(option) => setQuery(option.label)}
    />
  )
}

async function openDialog(side = false, children?: ReactNode) {
  const user = userEvent.setup()
  render(<DialogDemo side={side}>{children}</DialogDemo>)
  await user.click(screen.getByRole('button', { name: 'Передать сделки' }))
  return { user, dialog: screen.getByRole('dialog', { name: 'Передача сделок' }) }
}

// Рамка диалога на экране: happy-dom не считает раскладку, задаём её сами.
const FRAME = { left: 600, top: 0, right: 1000, bottom: 800 }
function placeDialog(dialog: HTMLElement) {
  vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({
    ...FRAME,
    x: FRAME.left,
    y: FRAME.top,
    width: FRAME.right - FRAME.left,
    height: FRAME.bottom - FRAME.top,
    toJSON: () => FRAME,
  })
}
const INSIDE = { clientX: 800, clientY: 700 }
const OUTSIDE = { clientX: 200, clientY: 400 }

afterEach(() => {
  vi.restoreAllMocks()
  configure({ reactStrictMode: false })
})

// Приложение в разработке рендерится под <StrictMode> (main.tsx): весь набор — в обоих режимах.
describe.each([
  { mode: 'обычный рендер', strict: false },
  { mode: 'React StrictMode', strict: true },
])('диалог ($mode)', ({ strict }) => {
  beforeEach(() => {
    configure({ reactStrictMode: strict })
  })

  it('открывается по кнопке, закрывается по Esc и возвращает фокус на кнопку', async () => {
    const user = userEvent.setup()
    render(<DialogDemo />)

    const trigger = screen.getByRole('button', { name: 'Передать сделки' })
    await user.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Передача сделок' })
    expect(dialog.hasAttribute('open')).toBe(true)
    expect(dialog.contains(document.activeElement)).toBe(true)

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('кнопка «Закрыть» в заголовке тоже закрывает и возвращает фокус', async () => {
    const user = userEvent.setup()
    render(<DialogDemo />)

    const trigger = screen.getByRole('button', { name: 'Передать сделки' })
    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: 'Закрыть' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('боковая панель закрывается по Esc так же, как диалог', async () => {
    const user = userEvent.setup()
    render(<DialogDemo side />)

    const trigger = screen.getByRole('button', { name: 'Передать сделки' })
    await user.click(trigger)
    expect(screen.getByRole('dialog', { name: 'Передача сделок' }).className).toContain(
      'ui-dialog--side',
    )
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('Esc в меню внутри диалога закрывает только меню, второй Esc — диалог', async () => {
    const { user } = await openDialog(
      false,
      <Menu label="Действия" items={[{ id: 'edit', label: 'Изменить', onSelect: () => {} }]} />,
    )
    const trigger = screen.getByRole('button', { name: 'Действия' })
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menu', { name: 'Действия' })).toBeTruthy()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Передача сделок' })).toBeTruthy()
    expect(document.activeElement).toBe(trigger)

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Esc в подсказках поиска внутри диалога закрывает только подсказки', async () => {
    const { user } = await openDialog(false, <SearchInDialog />)
    const input = screen.getByRole('combobox', { name: 'Кому' })
    await user.type(input, 'о')
    expect(input.getAttribute('aria-expanded')).toBe('true')

    await user.keyboard('{Escape}')
    expect(input.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('dialog', { name: 'Передача сделок' })).toBeTruthy()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('щелчок по затемнению вне рамки закрывает', async () => {
    const { dialog } = await openDialog(true)
    placeDialog(dialog)
    fireEvent.pointerDown(dialog, OUTSIDE)
    fireEvent.click(dialog, OUTSIDE)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('щелчок по пустому месту внутри высокой боковой панели не закрывает', async () => {
    const { dialog } = await openDialog(true)
    placeDialog(dialog)
    // Пустое место панели — тоже сам <dialog>, как и затемнение; отличает их только рамка.
    fireEvent.pointerDown(dialog, INSIDE)
    fireEvent.click(dialog, INSIDE)
    expect(screen.queryByRole('dialog')).not.toBeNull()
  })

  it('выделение текста, отпущенное над затемнением, не закрывает', async () => {
    const { dialog } = await openDialog(true)
    placeDialog(dialog)
    // Нажали на тексте внутри, отпустили снаружи: браузер шлёт click общему предку — <dialog>.
    fireEvent.pointerDown(screen.getByText('Выберите, кому передать сделки.'), INSIDE)
    fireEvent.click(dialog, OUTSIDE)
    expect(screen.queryByRole('dialog')).not.toBeNull()

    // Следующий настоящий щелчок по затемнению по-прежнему закрывает.
    fireEvent.pointerDown(dialog, OUTSIDE)
    fireEvent.click(dialog, OUTSIDE)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('щелчок без нажатия на затемнении (после нажатия на затемнении раньше) не закрывает', async () => {
    const { dialog } = await openDialog(true)
    placeDialog(dialog)
    // Первый щелчок начат на затемнении, но отпущен внутри — не закрывает и не оставляет следа.
    fireEvent.pointerDown(dialog, OUTSIDE)
    fireEvent.click(dialog, INSIDE)
    expect(screen.queryByRole('dialog')).not.toBeNull()
    fireEvent.click(dialog, OUTSIDE)
    expect(screen.queryByRole('dialog')).not.toBeNull()
  })

  it('браузер закрыл диалог сам (событие close, как у <form method="dialog">): родитель узнаёт, фокус возвращается', async () => {
    const { dialog } = await openDialog()
    const trigger = screen.getByRole('button', { name: 'Передать сделки' })

    act(() => (dialog as HTMLDialogElement).close())
    // Закрытый <dialog> скрыт и для queryByRole: смотрим, что родитель убрал сам узел.
    expect(document.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('после закрытия кнопкой и повторного открытия закрытие браузером снова доходит до родителя', async () => {
    const { user } = await openDialog()
    // Закрывает очистка эффекта уже снятый со страницы узел: его close до React не доходит.
    await user.click(screen.getByRole('button', { name: 'Закрыть' }))
    expect(screen.queryByRole('dialog')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Передать сделки' }))
    const reopened = screen.getByRole('dialog', { name: 'Передача сделок' }) as HTMLDialogElement
    act(() => reopened.close())
    expect(document.querySelector('dialog')).toBeNull()
  })

  it('подвал — отдельная полоса после прокручиваемого тела, а не его часть', async () => {
    const tall = <p>{'Длинное тело окна. '.repeat(400)}</p>
    const { dialog } = await openDialog(false, tall)
    const parts = [...dialog.children].map((part) => part.className)
    expect(parts).toEqual(['ui-dialog__head', 'ui-dialog__body', 'ui-dialog__foot'])
    const done = screen.getByRole('button', { name: 'Готово' })
    expect(done.closest('.ui-dialog__foot')).not.toBeNull()
    expect(done.closest('.ui-dialog__body')).toBeNull()
  })

  it.each([
    { frame: 'окно', side: false },
    { frame: 'боковая панель', side: true },
  ])('кнопки формы из тела (DialogActions) попадают в подвал: $frame', async ({ side }) => {
    const { dialog } = await openDialog(
      side,
      <form id="demo-form">
        <DialogActions className="demo-actions">
          {(inFooter) => (
            <Button type="submit" form="demo-form">
              {inFooter ? 'Сохранить в подвале' : 'Сохранить в теле'}
            </Button>
          )}
        </DialogActions>
      </form>,
    )
    const save = within(dialog).getByRole('button', { name: 'Сохранить в подвале' })
    expect(save.closest('.ui-dialog__foot')).not.toBeNull()
    expect(save.closest('.ui-dialog__body')).toBeNull()
    // Своя кнопка подвала стоит первой, кнопки формы — за ней.
    const foot = dialog.querySelector('.ui-dialog__foot')
    expect([...(foot?.querySelectorAll('button') ?? [])].map((b) => b.textContent)).toEqual([
      'Готово',
      'Сохранить в подвале',
    ])
  })

  it('DialogActions вне окна — кнопки на месте, в своей обёртке', () => {
    render(
      <DialogActions className="demo-actions">
        {(inFooter) => <Button>{inFooter ? 'В подвале' : 'На месте'}</Button>}
      </DialogActions>,
    )
    expect(screen.getByRole('button', { name: 'На месте' }).parentElement?.className).toBe(
      'demo-actions',
    )
  })

  it('без кнопок подвал пуст — его скрывает правило :empty', () => {
    render(
      <I18nextProvider i18n={createI18n('ru')}>
        <Dialog open onClose={() => {}} title="Без подвала">
          <p>Текст</p>
        </Dialog>
      </I18nextProvider>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Без подвала' })
    expect(dialog.querySelector('.ui-dialog__foot')?.childNodes.length).toBe(0)
  })

  it('крестик закрытия — нейтральная кнопка ui-dialog__close', async () => {
    const { dialog } = await openDialog()
    const close = within(dialog).getByRole('button', { name: 'Закрыть' })
    expect(close.classList.contains('ui-dialog__close')).toBe(true)
  })

  it('открытый с первой отрисовки остаётся открытым (своё закрытие под StrictMode — не повод закрыть)', () => {
    const onClose = vi.fn()
    render(
      <I18nextProvider i18n={createI18n('ru')}>
        <Dialog open onClose={onClose} title="Сразу">
          <p>Текст</p>
        </Dialog>
      </I18nextProvider>,
    )
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Сразу' }).hasAttribute('open')).toBe(true)
  })
})

// Раскладку happy-dom не считает: что подвал виден при высоком теле, держат правила ui.css
// (тикет crm-pipedrive-look/49) — окно колонкой не выше экрана, прокручивается только тело.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/dialog\.test\.tsx$/, 'ui.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '')

function rule(selector: string): string {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').trim() === selector,
  )?.[2]
  expect(found, selector).toBeDefined()
  return found ?? ''
}

describe('раскладка окна: подвал всегда виден (ui.css)', () => {
  it('открытое окно — колонка не выше экрана без 48 px, само не прокручивается', () => {
    const open = rule('.ui-dialog[open]')
    expect(open).toMatch(/display:\s*flex;/)
    expect(open).toMatch(/flex-direction:\s*column;/)
    const frame = rule('.ui-dialog')
    expect(frame).toMatch(/max-height:\s*calc\(100dvh - 48px\);/)
    expect(frame).toMatch(/overflow:\s*hidden;/)
  })

  it('прокручивается только тело; шапка и подвал не сжимаются', () => {
    const body = rule('.ui-dialog__body')
    expect(body).toMatch(/overflow:\s*auto;/)
    expect(body).toMatch(/min-height:\s*0;/)
    expect(body).toMatch(/flex:\s*1 1 auto;/)
    const head = rule('.ui-dialog__head')
    expect(head).toMatch(/flex:\s*none;/)
    expect(head).toMatch(/align-items:\s*center;/)
    const foot = rule('.ui-dialog__foot')
    expect(foot).toMatch(/flex:\s*none;/)
    expect(foot).toMatch(/border-top:\s*1px solid var\(--line\);/)
    expect(foot).toMatch(/gap:\s*var\(--s-2\);/)
    expect(rule('.ui-dialog__foot:empty')).toMatch(/display:\s*none;/)
  })

  it('боковая панель — во всю видимую высоту экрана', () => {
    const side = rule('.ui-dialog--side')
    expect(side).toMatch(/height:\s*100dvh;/)
    expect(side).toMatch(/max-height:\s*none;/)
  })

  it('крестик нейтрально-серый, красная главная кнопка — с заливкой', () => {
    expect(rule('.ui-dialog__close')).toMatch(/color:\s*var\(--ink-3\);/)
    const solid = rule('.ui-button--danger-solid')
    expect(solid).toMatch(/background:\s*var\(--danger\);/)
    expect(solid).toMatch(/color:\s*var\(--danger-ink\);/)
  })
})
