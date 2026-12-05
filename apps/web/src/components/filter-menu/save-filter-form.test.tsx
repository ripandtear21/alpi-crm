import type { SavedFilterVisibility } from '@alpi/shared'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { SaveFilterForm, type SaveFilterInput } from './save-filter-form.tsx'

// Форма «Зберегти» фильтра: выбор видимости (тикет crm-filters/41 — видимость фильтра проекта
// ставит и снимает только администратор).

function setup(
  initialVisibility: SavedFilterVisibility,
  visibilities: readonly SavedFilterVisibility[],
) {
  const onSubmit = vi.fn<(input: SaveFilterInput) => Promise<void>>(async () => {})
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <SaveFilterForm
        initialName="Гарячі ліди"
        initialVisibility={initialVisibility}
        visibilities={visibilities}
        onSubmit={onSubmit}
        onCancel={() => {}}
      />
    </I18nextProvider>,
  )
  const form = screen.getByRole('form', { name: 'Зберегти фільтр' })
  const select = within(form).getByLabelText('Хто бачить') as HTMLSelectElement
  const options = Array.from(select.options, (o) => o.textContent)
  return { form, select, options, onSubmit }
}

describe('форма «Зберегти»: видимость', () => {
  it('неадминистратор у фильтра проекта видит «Увесь проєкт», но сменить не может; сохраняет с ней', async () => {
    const { form, select, onSubmit } = setup('project', ['personal', 'team'])
    expect(select.value).toBe('project')
    expect(select.disabled).toBe(true)
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]).toEqual({ name: 'Гарячі ліди', visibility: 'project' })
  })

  it('администратор меняет видимость фильтра проекта', () => {
    const { select, options } = setup('project', ['personal', 'team', 'project'])
    expect(select.disabled).toBe(false)
    expect(options).toEqual(['Тільки я', 'Моя команда', 'Увесь проєкт'])
    fireEvent.change(select, { target: { value: 'personal' } })
    expect(select.value).toBe('personal')
  })

  it('неадминистратор у своего фильтра — выбор без «Увесь проєкт»', () => {
    const { select, options } = setup('personal', ['personal', 'team'])
    expect(select.disabled).toBe(false)
    expect(options).toEqual(['Тільки я', 'Моя команда'])
  })
})
