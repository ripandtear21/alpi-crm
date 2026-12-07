import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Menu, popupShift } from './menu.tsx'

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

// Панель в пределах экрана (тикет crm-pipedrive-look/57): меню «Фільтр» у правого края панели
// раздела уходило за экран на 20 px (e2e/crm-rates-acceptance, п. 7). happy-dom страницу не
// раскладывает — место и ширина панели подставляются.
describe('всплывающая панель в пределах экрана', () => {
  it.each([
    ['помещается — на месте', 100, 300, 1280, 0],
    ['у правого края — влево до поля 16 px', 1100, 300, 1280, -136],
    ['380 px от кнопки на 1280 px — влево', 920, 380, 1265, -51],
    ['узкий экран: поле меньше 16 px, панель по центру', 16, 288, 305, -7.5],
    ['шире экрана — от левого края', 40, 400, 320, -40],
    ['левее поля — вправо', 4, 200, 1280, 12],
  ])('%s', (_name, left, width, viewport, shift) => {
    expect(popupShift(left, width, viewport)).toBe(shift)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    // offsetParent в happy-dom нет: его задаёт тест ниже.
    Reflect.deleteProperty(HTMLElement.prototype, 'offsetParent')
  })

  it('меню у правого края сдвигается при открытии и при смене ширины окна', async () => {
    let anchorLeft = 1100
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get(this: HTMLElement) {
        return this.parentElement
      },
    })
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockReturnValue(0)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ left: anchorLeft }) as DOMRect,
    )
    const user = userEvent.setup()
    const { trigger } = renderMenu()

    await user.click(trigger)
    const popup = screen.getByRole('menu', { name: 'Действия' })
    expect(popup.style.translate).toBe('-136px 0')

    anchorLeft = 200
    fireEvent(window, new Event('resize'))
    expect(popup.style.translate).toBe('')
  })
})

// Вид панелей и плашек (тикет crm-pipedrive-look/57): happy-dom стили не считает, поэтому
// проверяются правила ui.css, как в dialog.test.tsx.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/menu\.test\.tsx$/, 'ui.css'),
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

describe('всплывающая панель и плашки (ui.css)', () => {
  it('панель — не выше восьми строк, прокручивается сама', () => {
    const popup = rule('.ui-popup')
    expect(popup).toMatch(/--popup-row:\s*36px;/)
    expect(popup).toMatch(/max-height:\s*calc\(var\(--popup-row\) \* 8 \+ 12px\);/)
    expect(popup).toMatch(/overflow-y:\s*auto;/)
    // Строка — ровно --popup-row: высота панели кратна строке.
    const item = rule('.ui-popup__item')
    expect(item).toMatch(/min-height:\s*var\(--popup-row\);/)
    expect(item).toMatch(/padding:\s*calc\(\(var\(--popup-row\) - 20px\) \/ 2\) 10px;/)
    expect(item).toMatch(/line-height:\s*20px;/)
  })

  it('фон непрозрачный, тень снизу — пока есть что прокручивать', () => {
    const background = rule('.ui-popup, .ui-scroll-shadow')
    // Последний слой — сплошной цвет панели: сквозь неё ничего не видно.
    expect(background).toMatch(/var\(--surface\);\s*$/)
    // Заглушка в конце содержимого (local) закрывает тень у края окна (scroll).
    expect(background).toMatch(/var\(--surface\) 50%\) 0 100% \/ 100% 28px no-repeat local/)
    expect(background).toMatch(
      /var\(--line-2\), transparent\) 0 100% \/ 100% 14px no-repeat scroll/,
    )
  })

  it('выбранный пункт залит целиком, без полоски слева', () => {
    const checked = rule('.ui-popup__item[aria-checked="true"]')
    expect(checked).toMatch(/background:\s*var\(--nav-on\);/)
    expect(checked).toMatch(/color:\s*var\(--nav-on-ink\);/)
    // Полоски слева у пунктов панели больше нет — ни у выбранного, ни у выделенного стрелками.
    const itemRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) =>
      (match[1] ?? '').includes('.ui-popup__item'),
    )
    for (const match of itemRules) expect(match[2], match[1]).not.toContain('inset 2px')
  })

  it('плашки — одна высота и один вид, тон меняет только цвета', () => {
    const badge = rule('.ui-badge')
    expect(badge).toMatch(/height:\s*20px;/)
    expect(badge).toMatch(/background:/)
    expect(badge).not.toContain('box-shadow')
    for (const tone of ['accent', 'win', 'danger', 'ask']) {
      const declarations = rule(`.ui-badge--${tone}`)
        .split(';')
        .map((line) => line.trim().split(':')[0])
        .filter(Boolean)
      expect(declarations, tone).toEqual(['color', 'background'])
    }
  })
})
