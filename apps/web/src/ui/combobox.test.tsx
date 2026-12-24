import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HintLine } from '../components/phone-field/contact-hint.tsx'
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

  // Тикет crm-deals/19: обрезается только вид. Высота строки измерена в браузере.
  it('варианты-записи: для читалки текст целый, конец подписи не обрезается', async () => {
    const long = 'Дуже довга назва угоди про курс англійської мови для дорослих'
    render(
      <Combobox
        records
        label="Угода"
        value="курс"
        onValueChange={() => {}}
        onSelect={() => {}}
        options={[
          {
            id: '1',
            label: long,
            hint: (
              <HintLine
                parts={[
                  { key: 'name', content: 'Олександра Вигадана', cut: true },
                  { key: 'phone', content: '032 212 34 56 доб. 12' },
                ]}
              />
            ),
          },
        ]}
      />,
    )
    await userEvent.setup().type(screen.getByRole('combobox', { name: 'Угода' }), 'и')
    const option = screen.getByRole('option')
    expect(option.textContent).toBe(`${long}Олександра Вигадана · 032 212 34 56 доб. 12`)
    expect(option.querySelector('.ui-popup__tail')?.textContent).toBe(' мови для дорослих')
    expect([...option.querySelectorAll('.ui-popup__keep')].map((n) => n.textContent)).toEqual([
      ' · 032 212 34 56 доб. 12',
    ])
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
  it('список — не остановка Tab, у поля с поиском на сервере тоже', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<KnownOptionsDemo openOnFocus />)
    await user.click(field())
    expect(screen.getByRole('listbox').getAttribute('tabindex')).toBe('-1')
    unmount()
    render(<SearchDemo onSelect={vi.fn()} />)
    await user.type(field(), 'о')
    expect(screen.getByRole('listbox').getAttribute('tabindex')).toBe('-1')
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

  it.each([true, false])(
    'нажатие на отступ списка не закрывает его и не забирает фокус (openOnFocus: %s)',
    async (openOnFocus) => {
      const user = userEvent.setup()
      render(<KnownOptionsDemo openOnFocus={openOnFocus} />)
      await user.type(field(), 'а')
      await user.click(screen.getByRole('listbox'))
      expect(document.activeElement).toBe(field())
      expect(shown()).toHaveLength(PEOPLE.length)
    },
  )

  it('вариантов нет — пустое поле ничего не открывает', async () => {
    const user = userEvent.setup()
    render(<KnownOptionsDemo openOnFocus options={[]} />)
    await user.click(field())
    await user.keyboard('{ArrowDown}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(field().getAttribute('aria-expanded')).toBe('false')
  })
})

// Раскладки в happy-dom нет: закрепляем, что и в каком порядке прокручено. Видимость строк в
// настоящем браузере — e2e/crm-pipedrive-look-acceptance.spec.ts (тикет crm-pipedrive-look/81).
describe('прокрутка к списку и к выделенному варианту', () => {
  let scrolled: Element[] = []
  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  beforeEach(() => {
    scrolled = []
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      expect(options).toEqual({ block: 'nearest' })
      scrolled.push(this)
    }
  })
  afterEach(() => {
    if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  })
  const option = (index: number) => screen.getAllByRole('option')[index]

  it.each([true, false])(
    'стрелка докручивает до выделенного варианта (openOnFocus: %s)',
    async (openOnFocus) => {
      const user = userEvent.setup()
      render(<KnownOptionsDemo openOnFocus={openOnFocus} />)
      await user.type(field(), 'а')
      // Вне окна открытие списка страницу не двигает.
      expect(scrolled).toEqual([])
      await user.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}')
      expect(scrolled).toEqual([option(0), option(1), option(0)])
    },
  )

  it('в окне место под список прокручивается в видимую часть один раз и остаётся после закрытия', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <dialog open>
        <SearchDemo onSelect={vi.fn()} />
      </dialog>,
    )
    const room = () => container.querySelector('.ui-combobox__room')
    // Пока список не открывали, лишней прокрутки в окне нет.
    expect(room()).toBeNull()
    await user.type(field(), 'о')
    expect(shown()).toHaveLength(2)
    expect(scrolled).toEqual([room(), field()])
    // Строк стало меньше, потом ни одной — тело окна больше не двигается.
    await user.type(field(), 'л')
    expect(shown()).toHaveLength(1)
    await user.type(field(), 'щ')
    expect(shown()).toHaveLength(0)
    expect(scrolled).toHaveLength(2)
    // Поле потеряло фокус по нажатию рядом: место держится, соседняя кнопка не уезжает.
    fireEvent.blur(field())
    expect(room()).not.toBeNull()
    expect(scrolled).toHaveLength(2)
  })
})
