import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { Menu } from './menu.tsx'

function renderMenu() {
  const onEdit = vi.fn()
  const onArchive = vi.fn()
  render(
    <Menu
      label="Действия"
      items={[
        { id: 'edit', label: 'Изменить', onSelect: onEdit },
        { id: 'copy', label: 'Копировать', onSelect: vi.fn(), disabled: true },
        { id: 'archive', label: 'В архив', onSelect: onArchive, danger: true },
      ]}
    />,
  )
  return { onEdit, onArchive, trigger: screen.getByRole('button', { name: 'Действия' }) }
}

/** Меню, которым управляет родитель: `controlled.open()` открывает его снаружи. */
const controlled: { open: () => void; changes: boolean[] } = { open: () => {}, changes: [] }

function Controlled() {
  const [open, setOpen] = useState(false)
  controlled.open = () => setOpen(true)
  return (
    <Menu
      label="Действия"
      open={open}
      onOpenChange={(next) => {
        controlled.changes.push(next)
        setOpen(next)
      }}
      items={[
        { id: 'copy', label: 'Копировать', onSelect: vi.fn(), disabled: true },
        { id: 'edit', label: 'Изменить', onSelect: vi.fn() },
        { id: 'archive', label: 'В архив', onSelect: vi.fn() },
      ]}
    />
  )
}

describe('всплывающее меню', () => {
  it('открывается с клавиатуры, стрелки двигают фокус, пропуская недоступный пункт', async () => {
    const user = userEvent.setup()
    const { trigger } = renderMenu()
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')

    trigger.focus()
    await user.keyboard('{ArrowDown}')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('menu', { name: 'Действия' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Изменить' }))

    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'В архив' }))

    // По кругу: после последнего — снова первый; вверх с первого — последний.
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Изменить' }))
    await user.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'В архив' }))
    await user.keyboard('{Home}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Изменить' }))
    await user.keyboard('{End}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'В архив' }))
  })

  it('Enter выбирает пункт, меню закрывается, фокус возвращается на кнопку', async () => {
    const user = userEvent.setup()
    const { trigger, onArchive } = renderMenu()

    trigger.focus()
    await user.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'В архив' }))
    await user.keyboard('{Enter}')

    expect(onArchive).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('Esc закрывает меню без выбора и возвращает фокус', async () => {
    const user = userEvent.setup()
    const { trigger, onEdit } = renderMenu()

    await user.click(trigger)
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Изменить' }))
    await user.keyboard('{Escape}')

    expect(onEdit).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
  })

  it('щелчок вне меню закрывает его', async () => {
    const user = userEvent.setup()
    const { trigger } = renderMenu()

    await user.click(trigger)
    await user.click(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('подсказка и клавиша кнопки и пунктов — для читалки (aria-keyshortcuts)', async () => {
    const user = userEvent.setup()
    render(
      <Menu
        label="Додати"
        icon={<span aria-hidden="true">+</span>}
        title="Додати (клавіша +)"
        keyshortcuts="+"
        items={[{ id: 'deal', label: 'Угода', onSelect: vi.fn(), keyshortcuts: 'D' }]}
      />,
    )
    const trigger = screen.getByRole('button', { name: 'Додати' })
    expect(trigger.getAttribute('title')).toBe('Додати (клавіша +)')
    expect(trigger.getAttribute('aria-keyshortcuts')).toBe('+')
    await user.click(trigger)
    expect(screen.getByRole('menuitem', { name: 'Угода' }).getAttribute('aria-keyshortcuts')).toBe(
      'D',
    )
  })

  it('buttonClassName заменяет классы вида variant/size; без него — как раньше', () => {
    render(
      <>
        <Menu label="Створити" buttonClassName="ui-button my-create" variant="primary" items={[]} />
        <Menu label="Дії" variant="quiet" size="sm" items={[]} />
      </>,
    )
    expect(screen.getByRole('button', { name: 'Створити' }).className).toBe('ui-button my-create')
    expect(screen.getByRole('button', { name: 'Дії' }).className).toBe(
      'ui-button ui-button--quiet ui-button--sm',
    )
  })

  it('без title у кнопки-значка подсказка — её label, как раньше', () => {
    render(<Menu label="Дії" icon={<span aria-hidden="true">⋯</span>} items={[]} />)
    const trigger = screen.getByRole('button', { name: 'Дії' })
    expect(trigger.getAttribute('title')).toBe('Дії')
    expect(trigger.hasAttribute('aria-keyshortcuts')).toBe(false)
  })

  it('открытое родителем (open) меню — фокус на первом доступном пункте; закрытия идут в onOpenChange', async () => {
    const user = userEvent.setup()
    const changes: boolean[] = []
    controlled.changes = changes
    render(<Controlled />)
    const trigger = screen.getByRole('button', { name: 'Действия' })

    act(() => controlled.open())
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Изменить' }))
    expect(changes).toEqual([])

    // Ушли на последний пункт, закрыли Esc — следующее открытие снаружи снова с первого.
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'В архив' }))
    await user.keyboard('{Escape}')
    expect(changes).toEqual([false])
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    act(() => controlled.open())
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Изменить' }))

    // Щелчок мимо — тоже через onOpenChange; стрелка вверх на кнопке открывает на последнем.
    await user.click(document.body)
    expect(changes).toEqual([false, false])
    expect(screen.queryByRole('menu')).toBeNull()
    trigger.focus()
    await user.keyboard('{ArrowUp}')
    expect(changes).toEqual([false, false, true])
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'В архив' }))
  })
})
