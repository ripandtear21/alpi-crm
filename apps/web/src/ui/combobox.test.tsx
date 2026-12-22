import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { Combobox, type ComboboxOption } from './combobox.tsx'

// Выдуманные контакты для теста.
const PEOPLE: ComboboxOption[] = [
  { id: 'p1', label: 'Остап Вишня', hint: 'ТОВ «Вікна»' },
  { id: 'p2', label: 'Олеся Коваль' },
  { id: 'p3', label: 'Ірина Ткач' },
]

function SearchDemo({ onSelect }: { onSelect: (option: ComboboxOption) => void }) {
  const [query, setQuery] = useState('')
  const options = PEOPLE.filter((p) => query !== '' && p.label.toLowerCase().includes(query))
  return (
    <Combobox
      label="Контакт"
      value={query}
      onValueChange={setQuery}
      options={options}
      onSelect={(option) => {
        setQuery(option.label)
        onSelect(option)
      }}
      emptyText="Ничего не найдено"
    />
  )
}

describe('поиск с подсказками', () => {
  it('подсказки по вводу, стрелки двигают выделение, Enter выбирает', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(<SearchDemo onSelect={onSelect} />)

    const input = screen.getByRole('combobox', { name: 'Контакт' })
    await user.type(input, 'о')
    expect(input.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Остап ВишняТОВ «Вікна»',
      'Олеся Коваль',
    ])

    await user.keyboard('{ArrowDown}')
    const first = screen.getByRole('option', { name: /Остап Вишня/ })
    expect(input.getAttribute('aria-activedescendant')).toBe(first.id)
    expect(first.getAttribute('aria-selected')).toBe('true')
    await user.keyboard('{ArrowDown}{Enter}')

    expect(onSelect).toHaveBeenCalledWith(PEOPLE[1])
    expect(input.getAttribute('aria-expanded')).toBe('false')
    expect((input as HTMLInputElement).value).toBe('Олеся Коваль')
  })

  it('Esc закрывает подсказки, без совпадений виден текст «ничего не найдено»', async () => {
    const user = userEvent.setup()
    render(<SearchDemo onSelect={vi.fn()} />)

    const input = screen.getByRole('combobox', { name: 'Контакт' })
    await user.type(input, 'щ')
    expect(screen.getByText('Ничего не найдено')).toBeTruthy()

    await user.clear(input)
    await user.type(input, 'п')
    expect(screen.getByRole('listbox')).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(input.getAttribute('aria-expanded')).toBe('false')
  })
})

/** Поле в форме; варианты известны заранее, даже когда текста нет. */
function KnownOptionsDemo({
  openOnFocus,
  options = PEOPLE,
  onSelect = () => {},
  onSubmit = () => {},
}: {
  openOnFocus?: boolean
  options?: ComboboxOption[]
  onSelect?: (option: ComboboxOption) => void
  onSubmit?: () => void
}) {
  const [query, setQuery] = useState('')
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      <button type="button">До поля</button>
      <Combobox
        label="Контакт"
        value={query}
        onValueChange={setQuery}
        options={options.filter((p) => p.label.toLowerCase().includes(query.toLowerCase()))}
        onSelect={(option) => {
          setQuery(option.label)
          onSelect(option)
        }}
        {...(openOnFocus === undefined ? {} : { openOnFocus })}
      />
      <button type="submit">Сохранить</button>
    </form>
  )
}

const field = () => screen.getByRole('combobox', { name: 'Контакт' })
const shown = () => screen.queryAllByRole('option').map((option) => option.id)

describe('список открывается без ввода (openOnFocus)', () => {
  it('без openOnFocus пустое поле списка не открывает: ни щелчком, ни фокусом, ни стрелкой', async () => {
    const user = userEvent.setup()
    render(<KnownOptionsDemo />)
    await user.click(field())
    await user.keyboard('{ArrowDown}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(field().getAttribute('aria-expanded')).toBe('false')
    expect(field().getAttribute('aria-activedescendant')).toBeNull()
  })

  it('фокус с клавиатуры открывает все варианты, ни один не выделен; Tab дальше закрывает', async () => {
    const user = userEvent.setup()
    render(<KnownOptionsDemo openOnFocus />)
    await user.tab()
    expect(screen.queryByRole('listbox')).toBeNull()
    await user.tab()
    expect(document.activeElement).toBe(field())
    const list = screen.getByRole('listbox', { name: 'Контакт' })
    expect(shown()).toHaveLength(PEOPLE.length)
    expect(field().getAttribute('aria-expanded')).toBe('true')
    expect(field().getAttribute('aria-controls')).toBe(list.id)
    expect(field().getAttribute('aria-activedescendant')).toBeNull()
    await user.tab()
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('после Esc список снова открывают щелчок и стрелка вниз', async () => {
    const user = userEvent.setup()
    render(<KnownOptionsDemo openOnFocus />)
    await user.click(field())
    expect(shown()).toHaveLength(PEOPLE.length)
    await user.keyboard('{Escape}')
    expect(shown()).toEqual([])
    await user.click(field())
    expect(shown()).toHaveLength(PEOPLE.length)
    await user.keyboard('{Escape}{ArrowDown}')
    expect(field().getAttribute('aria-activedescendant')).toBe(shown()[0])
  })

  it('возврат фокуса открывает список без старого выделения', async () => {
    const user = userEvent.setup()
    render(<KnownOptionsDemo openOnFocus />)
    await user.click(field())
    await user.keyboard('{ArrowDown}{ArrowDown}')
    expect(field().getAttribute('aria-activedescendant')).toBe(shown()[1])
    await user.tab()
    await user.tab({ shift: true })
    expect(shown()).toHaveLength(PEOPLE.length)
    expect(field().getAttribute('aria-activedescendant')).toBeNull()
  })

  // Прокручиваемый список без tabindex браузер сам делает остановкой Tab: по Tab фокус уходил на
  // список, список исчезал, и фокус терялся. Раскладки в happy-dom нет — закрепляем атрибут.
  it('список — не остановка Tab; у поля с поиском на сервере атрибута нет', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<KnownOptionsDemo openOnFocus />)
    await user.click(field())
    expect(screen.getByRole('listbox').getAttribute('tabindex')).toBe('-1')
    unmount()
    render(<SearchDemo onSelect={vi.fn()} />)
    await user.type(field(), 'о')
    expect(screen.getByRole('listbox').getAttribute('tabindex')).toBeNull()
  })

  it('возврат в окно браузера список не открывает; щелчок, стрелка и Tab после него — открывают', async () => {
    const user = userEvent.setup()
    render(<KnownOptionsDemo openOnFocus />)
    // Фокус потерял документ: событие blur пришло, но поле осталось document.activeElement.
    const leaveAndReturn = () => {
      fireEvent.blur(field())
      expect(document.activeElement).toBe(field())
      expect(shown()).toEqual([])
      fireEvent.focus(field())
    }
    await user.click(field())
    expect(shown()).toHaveLength(PEOPLE.length)
    leaveAndReturn()
    expect(shown()).toEqual([])
    await user.click(field())
    expect(shown()).toHaveLength(PEOPLE.length)
    leaveAndReturn()
    await user.keyboard('{ArrowDown}')
    expect(field().getAttribute('aria-activedescendant')).toBe(shown()[0])
    leaveAndReturn()
    expect(shown()).toEqual([])
    await user.tab()
    await user.tab({ shift: true })
    expect(shown()).toHaveLength(PEOPLE.length)
  })

  it('Enter при открытом списке форму не отправляет: выбирает выделенный; при закрытом — отправляет', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onSubmit = vi.fn()
    render(<KnownOptionsDemo openOnFocus onSelect={onSelect} onSubmit={onSubmit} />)
    await user.click(field())
    await user.keyboard('{Enter}')
    expect(onSelect).not.toHaveBeenCalled()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith(PEOPLE[0])
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox')).toBeNull()
    await user.keyboard('{Enter}')
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('нажатие на отступ списка не закрывает его и не забирает фокус', async () => {
    const user = userEvent.setup()
    render(<KnownOptionsDemo openOnFocus />)
    await user.click(field())
    await user.click(screen.getByRole('listbox'))
    expect(document.activeElement).toBe(field())
    expect(shown()).toHaveLength(PEOPLE.length)
  })

  it('вариантов нет — пустое поле ничего не открывает', async () => {
    const user = userEvent.setup()
    render(<KnownOptionsDemo openOnFocus options={[]} />)
    await user.click(field())
    await user.keyboard('{ArrowDown}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(field().getAttribute('aria-expanded')).toBe('false')
  })

  it('стрелка докручивает длинный список до выделенного варианта', async () => {
    const scrolled: { id: string; options: unknown }[] = []
    // Подменяем на время теста и запоминаем, что прокрутили.
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      scrolled.push({ id: this.id, options })
    }
    try {
      const user = userEvent.setup()
      render(<KnownOptionsDemo openOnFocus />)
      await user.click(field())
      expect(scrolled).toEqual([])
      await user.keyboard('{ArrowDown}{ArrowDown}')
      const [first, second] = shown()
      expect(scrolled).toEqual([
        { id: first, options: { block: 'nearest' } },
        { id: second, options: { block: 'nearest' } },
      ])
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    }
  })
})
