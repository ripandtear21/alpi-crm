import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { type View, ViewSwitcher } from './view-switcher.tsx'

// Переключатель видов «Воронка / Список» (тикет crm-pipedrive-look/11): две иконки-ссылки с
// доступными именами, выбранный вид отмечен aria-current, переход — с клавиатуры.

const HREFS = { pipeline: '/p/alpi/deals?pipeline=p1', list: '/p/alpi/deals/list?pipeline=p1' }

function renderSwitcher(current: View, language: Language = 'uk') {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <ViewSwitcher current={current} hrefs={HREFS} />
    </I18nextProvider>,
  )
  return screen.getByRole('navigation', { name: language === 'uk' ? 'Вид угод' : 'Вид сделок' })
}

describe('переключатель видов', () => {
  it('две иконки-ссылки с именами; выбранный вид отмечен, другой — нет', () => {
    const group = renderSwitcher('pipeline')
    const pipeline = within(group).getByRole('link', { name: 'Воронка' })
    const list = within(group).getByRole('link', { name: 'Список' })
    expect(pipeline.getAttribute('aria-current')).toBe('page')
    expect(list.getAttribute('aria-current')).toBeNull()
    expect(pipeline.getAttribute('href')).toBe(HREFS.pipeline)
    expect(list.getAttribute('href')).toBe(HREFS.list)
    // Подсказка мышью — то же имя; иконки — декоративные.
    expect(list.getAttribute('title')).toBe('Список')
    expect(group.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(2)
  })

  it('список выбран — отмечен «Список»', () => {
    const group = renderSwitcher('list')
    expect(within(group).getByRole('link', { name: 'Список' }).getAttribute('aria-current')).toBe(
      'page',
    )
    expect(
      within(group).getByRole('link', { name: 'Воронка' }).getAttribute('aria-current'),
    ).toBeNull()
  })

  it('с клавиатуры: Tab проходит оба вида по порядку, Enter открывает выбранный', async () => {
    const user = userEvent.setup()
    const group = renderSwitcher('pipeline')
    const opened: string[] = []
    group.addEventListener('click', (event) => {
      // Переход happy-dom не делает: запоминаем адрес и гасим навигацию.
      event.preventDefault()
      opened.push((event.target as Element).closest('a')?.getAttribute('href') ?? '')
    })
    await user.tab()
    expect(document.activeElement).toBe(within(group).getByRole('link', { name: 'Воронка' }))
    await user.tab()
    expect(document.activeElement).toBe(within(group).getByRole('link', { name: 'Список' }))
    await user.keyboard('{Enter}')
    expect(opened).toEqual([HREFS.list])
  })

  it('по-русски', () => {
    const group = renderSwitcher('pipeline', 'ru')
    expect(within(group).getByRole('link', { name: 'Воронка' })).toBeTruthy()
    expect(within(group).getByRole('link', { name: 'Список' })).toBeTruthy()
  })

  it('axe без нарушений', async () => {
    expect(await axeViolations(renderSwitcher('pipeline'))).toEqual([])
  })
})
