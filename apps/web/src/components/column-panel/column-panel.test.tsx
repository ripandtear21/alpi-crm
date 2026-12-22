import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { type ColumnOption, ColumnPanel, ColumnTableFrame } from './column-panel.tsx'

// Панель «Налаштування стовпців» (тикет crm-pipedrive-look/15): поиск, флажки между «Видимі» и
// «Невидимі», порядок перетаскиванием и с клавиатуры, «Скасувати», «Стовпці за замовчуванням»,
// «Зберегти», вкладки «Невидимі» по типу записи, подвал окна, axe.

const OPTIONS: ColumnOption[] = [
  { key: 'title', label: 'Назва', group: 'deal' },
  { key: 'amount', label: 'Сума', group: 'deal' },
  { key: 'stage', label: 'Етап', group: 'deal' },
  { key: 'pipeline', label: 'Воронка', group: 'deal' },
  { key: 'person.phone', label: 'Телефон', group: 'contact' },
  { key: 'org.website', label: 'Сайт', group: 'organization' },
]

function renderPanel({
  options = OPTIONS,
  value = ['title', 'amount', 'stage'],
  defaults = ['title', 'stage'],
}: {
  options?: ColumnOption[]
  value?: string[]
  defaults?: string[]
} = {}) {
  const onSave = vi.fn<(columns: string[] | null) => void>()
  const onClose = vi.fn<() => void>()
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <ColumnPanel
        options={options}
        value={value}
        defaults={defaults}
        onSave={onSave}
        onClose={onClose}
      />
    </I18nextProvider>,
  )
  const panel = screen.getByRole('dialog', { name: 'Налаштування стовпців' })
  return { panel, onSave, onClose }
}

/** Список «Видимі (N)». */
function visibleList(panel: HTMLElement): HTMLElement {
  return within(panel).getByRole('list', { name: /^Видимі/ })
}

/** Подписи видимых колонок по порядку панели. */
function visible(panel: HTMLElement): string[] {
  return within(visibleList(panel))
    .queryAllByRole('checkbox')
    .map((box) => (box.closest('label')?.textContent ?? '').trim())
}

/** Подписи невидимых колонок, которые сейчас на экране (выбранная вкладка или поиск). */
function hidden(panel: HTMLElement): string[] {
  const list = within(panel).queryByRole('list', { name: /^Невидимі/ })
  if (!list) return []
  return within(list)
    .queryAllByRole('checkbox')
    .map((box) => (box.closest('label')?.textContent ?? '').trim())
}

/** Пункт видимой колонки `label`. */
function item(panel: HTMLElement, label: string): HTMLElement {
  return within(visibleList(panel))
    .getByRole('checkbox', { name: label })
    .closest('li') as HTMLElement
}

describe('панель «Налаштування стовпців»', () => {
  it('видимые — по порядку значения, флажки отмечены; невидимые — во вкладке «Угода»', () => {
    const { panel } = renderPanel()
    expect(within(panel).getByText('Видимі (3)')).toBeTruthy()
    expect(visible(panel)).toEqual(['Назва', 'Сума', 'Етап'])
    for (const box of within(visibleList(panel)).getAllByRole('checkbox') as HTMLInputElement[]) {
      expect(box.checked).toBe(true)
    }
    const tabs = within(panel).getByRole('tablist', { name: /Невидимі/ })
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['Угода', 'Контакт', 'Організація'])
    expect(hidden(panel)).toEqual(['Воронка'])
    fireEvent.click(within(tabs).getByRole('tab', { name: 'Контакт' }))
    expect(hidden(panel)).toEqual(['Телефон'])
  })

  it('вкладки — только тех типов, чьи колонки есть: до тикета 16 у сделок одна «Угода»', () => {
    const { panel } = renderPanel({ options: OPTIONS.filter((o) => o.group === 'deal') })
    const tabs = within(panel).getByRole('tablist', { name: /Невидимі/ })
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['Угода'])
  })

  it('поиск находит колонку по части названия без учёта регистра — и среди видимых, и во всех вкладках невидимых', async () => {
    const { panel } = renderPanel()
    const search = within(panel).getByRole('searchbox', { name: 'Пошук стовпця' })
    await userEvent.type(search, 'ТЕЛ')
    expect(visible(panel)).toEqual([])
    // «Телефон» — во вкладке «Контакт», а выбрана «Угода»: поиск идёт по всем вкладкам.
    expect(hidden(panel)).toEqual(['Телефон'])
    await userEvent.clear(search)
    await userEvent.type(search, 'ум')
    expect(visible(panel)).toEqual(['Сума'])
    expect(hidden(panel)).toEqual([])
    await userEvent.clear(search)
    await userEvent.type(search, 'жодної')
    expect(within(panel).getByText('Нічого не знайдено')).toBeTruthy()
    await userEvent.clear(search)
    expect(visible(panel)).toEqual(['Назва', 'Сума', 'Етап'])
  })

  it('флажок переносит колонку между «Видимі» и «Невидимі»: снятая — во вкладку своего типа, отмеченная — в конец видимых', () => {
    const { panel } = renderPanel()
    fireEvent.click(within(visibleList(panel)).getByRole('checkbox', { name: 'Сума' }))
    expect(visible(panel)).toEqual(['Назва', 'Етап'])
    expect(within(panel).getByText('Видимі (2)')).toBeTruthy()
    expect(hidden(panel)).toEqual(['Сума', 'Воронка'])

    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Воронка' }))
    expect(visible(panel)).toEqual(['Назва', 'Етап', 'Воронка'])
    expect(hidden(panel)).toEqual(['Сума'])

    fireEvent.click(within(panel).getByRole('tab', { name: 'Контакт' }))
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Телефон' }))
    expect(visible(panel)).toEqual(['Назва', 'Етап', 'Воронка', 'Телефон'])
  })

  it('перетаскивание меняет порядок: вверх — перед колонкой, вниз — после неё', () => {
    const { panel } = renderPanel()
    expect(item(panel, 'Етап').getAttribute('draggable')).toBe('true')

    fireEvent.dragStart(item(panel, 'Етап'))
    fireEvent.dragOver(item(panel, 'Назва'))
    fireEvent.drop(item(panel, 'Назва'))
    fireEvent.dragEnd(item(panel, 'Етап'))
    expect(visible(panel)).toEqual(['Етап', 'Назва', 'Сума'])

    fireEvent.dragStart(item(panel, 'Етап'))
    fireEvent.dragOver(item(panel, 'Сума'))
    fireEvent.drop(item(panel, 'Сума'))
    fireEvent.dragEnd(item(panel, 'Етап'))
    expect(visible(panel)).toEqual(['Назва', 'Сума', 'Етап'])
  })

  it('с клавиатуры: кнопки «вище / нижче» и Alt + ↑ / ↓ на флажке; новое место объявляет live-область, фокус остаётся на колонке', async () => {
    const { panel } = renderPanel()
    const status = within(panel).getByRole('status')
    // У первой нет «вище», у последней — «нижче».
    expect(
      (within(panel).getByRole('button', { name: 'Перемістити «Назва» вище' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (within(panel).getByRole('button', { name: 'Перемістити «Етап» нижче' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    await userEvent.click(within(panel).getByRole('button', { name: 'Перемістити «Сума» вище' }))
    expect(visible(panel)).toEqual(['Сума', 'Назва', 'Етап'])
    expect(status.textContent).toBe('«Сума»: позиція 1 з 3')

    const title = within(visibleList(panel)).getByRole('checkbox', { name: 'Назва' })
    title.focus()
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(visible(panel)).toEqual(['Сума', 'Етап', 'Назва'])
    expect(status.textContent).toBe('«Назва»: позиція 3 з 3')
    expect(document.activeElement).toBe(
      within(visibleList(panel)).getByRole('checkbox', { name: 'Назва' }),
    )

    // Без модификатора стрелки порядок не меняют.
    await userEvent.keyboard('{ArrowUp}')
    expect(visible(panel)).toEqual(['Сума', 'Етап', 'Назва'])
  })

  it('«Скасувати» закрывает без сохранения: изменения черновика никуда не уходят', () => {
    const { panel, onSave, onClose } = renderPanel()
    fireEvent.click(within(visibleList(panel)).getByRole('checkbox', { name: 'Сума' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Перемістити «Етап» вище' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Скасувати' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onSave).not.toHaveBeenCalled()
  })

  it('«Зберегти» отдаёт видимые колонки в порядке панели', () => {
    const { panel, onSave } = renderPanel()
    fireEvent.click(within(panel).getByRole('button', { name: 'Перемістити «Етап» вище' }))
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Воронка' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
    expect(onSave).toHaveBeenCalledWith(['title', 'stage', 'amount', 'pipeline'])
  })

  it('«Стовпці за замовчуванням» возвращает набор и порядок по умолчанию; «Зберегти» тогда сбрасывает выбор (null)', () => {
    const { panel, onSave } = renderPanel({ value: ['amount', 'pipeline', 'title'] })
    fireEvent.click(within(panel).getByRole('button', { name: 'Стовпці за замовчуванням' }))
    expect(visible(panel)).toEqual(['Назва', 'Етап'])
    expect(hidden(panel)).toEqual(['Сума', 'Воронка'])
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
    expect(onSave).toHaveBeenCalledWith(null)
  })

  it('тот же набор по умолчанию в другом порядке сохраняется массивом, а не сбросом', () => {
    const { panel, onSave } = renderPanel({ value: ['title', 'stage'] })
    fireEvent.click(within(panel).getByRole('button', { name: 'Перемістити «Етап» вище' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
    expect(onSave).toHaveBeenCalledWith(['stage', 'title'])
  })

  it('без видимых колонок «Зберегти» недоступна', () => {
    const { panel } = renderPanel({ value: ['title'] })
    fireEvent.click(within(visibleList(panel)).getByRole('checkbox', { name: 'Назва' }))
    expect(
      (within(panel).getByRole('button', { name: 'Зберегти' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('кнопки — в подвале окна, он прилипает к низу (тикет crm-pipedrive-look/49)', () => {
    const { panel } = renderPanel()
    expect(panel.classList.contains('ui-dialog--side')).toBe(true)
    for (const name of ['Стовпці за замовчуванням', 'Скасувати', 'Зберегти']) {
      expect(
        within(panel).getByRole('button', { name }).closest('.ui-dialog__foot'),
        name,
      ).not.toBeNull()
    }
  })

  it('без нарушений axe — и в обычном виде, и при поиске', async () => {
    const { panel } = renderPanel()
    expect(await axeViolations(panel)).toEqual([])
    await userEvent.type(within(panel).getByRole('searchbox', { name: 'Пошук стовпця' }), 'а')
    expect(await axeViolations(panel)).toEqual([])
  })
})

describe('шестерёнка в шапке таблицы', () => {
  it('кнопка «Налаштування стовпців» стоит перед таблицей и открывает панель', async () => {
    const onOpen = vi.fn<() => void>()
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <ColumnTableFrame onOpen={onOpen}>
          <table>
            <caption>Таблиця</caption>
            <tbody>
              <tr>
                <td>1</td>
              </tr>
            </tbody>
          </table>
        </ColumnTableFrame>
      </I18nextProvider>,
    )
    const gear = screen.getByRole('button', { name: 'Налаштування стовпців' })
    expect(
      gear.compareDocumentPosition(screen.getByRole('table')) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    await userEvent.click(gear)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  // Тикет crm-pipedrive-look/73. happy-dom страницу не раскладывает, поэтому проверяются правила
  // файла; что заголовки не закрыты при любой прокрутке, видно на скриншотах тикета.
  it('стоит в своей полосе справа от области прокрутки, а не поверх заголовков', () => {
    const css = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), 'column-panel.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    const body = (selector: string) =>
      [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
        (match) => (match[1] ?? '').replace(/\s+/g, ' ').trim() === selector,
      )?.[2] ?? ''
    // Таблица сжимается до ширины экрана (minmax(0, …)) и прокручивается в своей колонке сетки.
    expect(body('.column-frame')).toContain('display: grid;')
    expect(body('.column-frame')).toContain('grid-template-columns: minmax(0, 1fr) auto;')
    expect(body('.column-frame > .ui-table-wrap')).toContain('grid-area: 1 / 1;')
    expect(body('.column-frame > .column-frame__gear.ui-button')).toContain('grid-area: 1 / 2;')
    expect(body('.column-frame > .column-frame__gear.ui-button')).not.toContain('position:')
  })
})
