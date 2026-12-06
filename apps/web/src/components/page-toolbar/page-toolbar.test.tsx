import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../filter-menu/axe.ts'
import { CreateButton, createButtonClass, PageToolbar, ToolbarRow } from './page-toolbar.tsx'

// Общая панель раздела (тикет crm-pipedrive-look/50): строки со слотами «слева» и «справа»,
// зелёная кнопка создания. Раскладку (одна ось, 36 px, края) happy-dom не считает — правила
// файла стилей проверяет page-toolbar-css.test.ts.

describe('панель раздела', () => {
  it('строки по порядку, в каждой слоты «слева» и «справа»; пустой слот не выводится', () => {
    const { container } = render(
      <PageToolbar className="kanban-toolbar">
        <ToolbarRow start={<button type="button">Ліворуч</button>} end={<span>Праворуч</span>} />
        <ToolbarRow start={<span>Тільки ліворуч</span>} />
      </PageToolbar>,
    )
    const toolbar = container.querySelector('.page-toolbar.kanban-toolbar') as Element
    const rows = [...toolbar.querySelectorAll(':scope > .page-toolbar__row')]
    expect(rows).toHaveLength(2)
    expect(rows[0]?.querySelector('.page-toolbar__start')?.textContent).toBe('Ліворуч')
    expect(rows[0]?.querySelector('.page-toolbar__end')?.textContent).toBe('Праворуч')
    expect(rows[1]?.querySelector('.page-toolbar__end')).toBeNull()
  })

  it('кнопка создания — свой вариант, не главная кнопка дизайн-системы; нажатие работает', () => {
    const onClick = vi.fn()
    render(<CreateButton onClick={onClick}>+ Угода</CreateButton>)
    const button = screen.getByRole('button', { name: '+ Угода' })
    expect(button.getAttribute('type')).toBe('button')
    expect(button.classList.contains('page-toolbar__create')).toBe(true)
    expect(button.classList.contains('ui-button')).toBe(true)
    expect(button.classList.contains('ui-button--primary')).toBe(false)
    button.click()
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('класс кнопки создания — и для ссылки', () => {
    expect(createButtonClass('extra')).toBe('ui-button page-toolbar__create extra')
  })

  it('axe: панель без нарушений', async () => {
    const { container } = render(
      <PageToolbar>
        <ToolbarRow start={<CreateButton>+ Угода</CreateButton>} end={<span>2 угоди</span>} />
      </PageToolbar>,
    )
    expect(await axeViolations(container)).toEqual([])
  })
})
