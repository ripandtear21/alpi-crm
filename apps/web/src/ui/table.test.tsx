import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Table } from './table.tsx'

type Deal = { id: string; title: string; amount: number }

// Выдуманные сделки для теста.
const DEALS: Deal[] = [
  { id: 'd1', title: 'Окна для склада', amount: 1200 },
  { id: 'd2', title: 'Арка в гостиной', amount: 300 },
  { id: 'd3', title: 'Балконный блок', amount: 800 },
]

function renderTable(onRowActivate = vi.fn()) {
  render(
    <Table
      caption="Сделки"
      rows={DEALS}
      rowKey={(deal) => deal.id}
      rowLabel={(deal) => deal.title}
      onRowActivate={onRowActivate}
      columns={[
        { key: 'title', header: 'Название', cell: (deal) => deal.title, sortValue: (d) => d.title },
        {
          key: 'amount',
          header: 'Сумма',
          cell: (deal) => deal.amount,
          sortValue: (deal) => deal.amount,
          numeric: true,
        },
      ]}
    />,
  )
  return onRowActivate
}

function titles() {
  const body = screen.getAllByRole('rowgroup')[1]
  if (!body) throw new Error('нет тела таблицы')
  return within(body)
    .getAllByRole('row')
    .map((row) => within(row).getAllByRole('cell')[0]?.textContent)
}

describe('таблица', () => {
  it('сортировка по столбцу с клавиатуры: Enter и пробел на заголовке', async () => {
    const user = userEvent.setup()
    renderTable()
    const amount = screen.getByRole('columnheader', { name: /Сумма/ })
    expect(amount.getAttribute('aria-sort')).toBe('none')

    within(amount).getByRole('button').focus()
    await user.keyboard('{Enter}')
    expect(amount.getAttribute('aria-sort')).toBe('ascending')
    expect(titles()).toEqual(['Арка в гостиной', 'Балконный блок', 'Окна для склада'])

    await user.keyboard(' ')
    expect(amount.getAttribute('aria-sort')).toBe('descending')
    expect(titles()).toEqual(['Окна для склада', 'Балконный блок', 'Арка в гостиной'])
  })

  it('строка открывается Enter, стрелки вверх и вниз переходят между строками', async () => {
    const user = userEvent.setup()
    const onRowActivate = renderTable()

    const first = screen.getByRole('button', { name: 'Окна для склада' })
    first.focus()
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Арка в гостиной' }))
    await user.keyboard('{ArrowDown}{ArrowDown}')
    // На последней строке стрелка вниз фокус не теряет.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Балконный блок' }))
    await user.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Арка в гостиной' }))

    await user.keyboard('{Enter}')
    expect(onRowActivate).toHaveBeenCalledWith(DEALS[1])
  })

  it('пустая таблица показывает текст вместо строк', () => {
    render(
      <Table
        caption="Сделки"
        rows={[] as Deal[]}
        rowKey={(deal) => deal.id}
        columns={[{ key: 'title', header: 'Название', cell: (deal) => deal.title }]}
        empty="Сделок пока нет"
      />,
    )
    expect(screen.getByRole('cell', { name: 'Сделок пока нет' })).toBeTruthy()
  })
})

// Таблицы как в Pipedrive (тикет crm-pipedrive-look/59): числовая колонка помечена классом и в
// заголовке, и в ячейках; happy-dom стили не считает, поэтому вид проверяется по правилам ui.css,
// как в menu.test.tsx.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/table\.test\.tsx$/, 'ui.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '')

/** Тело правила с селектором ровно `selector` (первое такое). */
function rule(selector: string): string {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').trim().replace(/\s+/g, ' ') === selector,
  )?.[2]
  expect(found, selector).toBeDefined()
  return found ?? ''
}

describe('таблица: числа, шапка и высота строки', () => {
  it('числовая колонка помечена выравниванием вправо и в заголовке, и в ячейках', () => {
    renderTable()
    const amount = screen.getByRole('columnheader', { name: /Сумма/ })
    expect(amount.classList.contains('ui-table__num')).toBe(true)
    const title = screen.getByRole('columnheader', { name: /Название/ })
    expect(title.classList.contains('ui-table__num')).toBe(false)
    const cells = screen.getAllByRole('cell').filter((cell) => cell.textContent === '1200')
    expect(cells).toHaveLength(1)
    expect(cells[0]?.classList.contains('ui-table__num')).toBe(true)
  })

  it('числа — вправо вместе с заголовком, основным шрифтом обычной жирности', () => {
    // Селектор сильнее `.ui-table th { text-align: left }`: заголовок тоже уходит вправо.
    const num = rule('.ui-table :is(td, th).ui-table__num')
    expect(num).toMatch(/text-align:\s*right;/)
    expect(num).toMatch(/font-family:\s*var\(--ff-text\);/)
    expect(num).toMatch(/font-weight:\s*400;/)
    // Не tabular-nums: у Fixel Text это моноширинные цифры с перечёркнутым нулём.
    expect(num).toMatch(/font-variant-numeric:\s*normal;/)
    expect(css).not.toMatch(/\.ui-table__num\s*\{[^}]*--ff-meta/)
  })

  it('шапка на одной оси, строка не выше 36 px', () => {
    expect(rule('.ui-table th')).toMatch(/vertical-align:\s*middle;/)
    // 6 + 6 px отступа, строка текста 14 px (≈22 px) и линия 1 px — около 35 px.
    expect(rule('.ui-table td')).toMatch(/padding:\s*6px var\(--s-3\);/)
  })
})
