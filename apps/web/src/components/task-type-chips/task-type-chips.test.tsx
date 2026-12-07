import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { type ChipType, MAX_CHIPS, TaskTypeChips, visibleChipCount } from './task-type-chips.tsx'

// Чипы типов задач (тикет crm-pipedrive-look/35): «Усі», чипы-значки с мультивыбором, лишние
// типы — в «▾» со списком и флажками, клавиатура и axe. Ширину в happy-dom не посчитать:
// ширину ряда тесты задают подменой clientWidth.

const TYPES: ChipType[] = [
  { id: 'call', name: 'Дзвінок', icon: 'call' },
  { id: 'meeting', name: 'Зустріч', icon: 'meeting' },
  { id: 'email', name: 'Лист', icon: 'email' },
  { id: 'lunch', name: 'Обід', icon: 'lunch' },
]

afterEach(() => {
  vi.restoreAllMocks()
})

/** Ширина ряда чипов, px; остальные элементы — нулевой ширины, как в happy-dom. */
function rowWidth(width: number) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('task-type-chips') ? width : 0
  })
}

/** Ряд с выбором в состоянии, как на экране; каждое onChange — в `changes`. */
function Harness({
  initial,
  changes,
  types,
}: {
  initial: string[]
  changes: string[][]
  types: ChipType[]
}) {
  const [value, setValue] = useState(initial)
  return (
    <TaskTypeChips
      types={types}
      value={value}
      onChange={(next) => {
        changes.push(next)
        setValue(next)
      }}
    />
  )
}

function setup(initial: string[] = [], types: ChipType[] = TYPES) {
  const changes: string[][] = []
  const view = render(
    <I18nextProvider i18n={createI18n('uk')}>
      <Harness initial={initial} changes={changes} types={types} />
    </I18nextProvider>,
  )
  return { changes, user: userEvent.setup(), container: view.container }
}

const group = () => screen.getByRole('group', { name: 'Типи задач' })
const chip = (name: string) => within(group()).getByRole('button', { name })
const pressed = (element: HTMLElement) => element.getAttribute('aria-pressed')

describe('чипы типов задач', () => {
  it('два типа — оба выбраны; «Усі» снимает выбор', async () => {
    const { changes, user } = setup()
    expect(pressed(chip('Усі'))).toBe('true')
    expect(pressed(chip('Дзвінок'))).toBe('false')

    await user.click(chip('Дзвінок'))
    await user.click(chip('Зустріч'))
    expect(changes.at(-1)).toEqual(['call', 'meeting'])
    expect(pressed(chip('Дзвінок'))).toBe('true')
    expect(pressed(chip('Зустріч'))).toBe('true')
    expect(pressed(chip('Усі'))).toBe('false')

    // Повторное нажатие снимает один тип.
    await user.click(chip('Дзвінок'))
    expect(changes.at(-1)).toEqual(['meeting'])

    await user.click(chip('Усі'))
    expect(changes.at(-1)).toEqual([])
    expect(pressed(chip('Усі'))).toBe('true')
    expect(pressed(chip('Зустріч'))).toBe('false')
  })

  it('подсказка и доступное имя чипа — название типа, значок внутри', () => {
    setup()
    const call = chip('Дзвінок')
    expect(call.getAttribute('title')).toBe('Дзвінок')
    expect(call.querySelector('svg[data-icon="call"]')).not.toBeNull()
  })

  it('без ширины (ряд ещё не размечен) — все типы чипами, без «▾»', () => {
    setup()
    for (const type of TYPES) expect(chip(type.name)).toBeTruthy()
    expect(within(group()).queryByRole('button', { name: /^Інші типи/ })).toBeNull()
  })

  it('все влезают — все чипами, без «▾»', () => {
    rowWidth(1000)
    setup()
    for (const type of TYPES) expect(chip(type.name)).toBeTruthy()
    expect(within(group()).queryByRole('button', { name: /^Інші типи/ })).toBeNull()
  })

  // Тикет crm-pipedrive-look/52 (spec эпика, «Задачи»; Pipedrive §5.1): 22 значка одним рядом не
  // читаются — сверх MAX_CHIPS типы уходят в «▾», даже если ряд шире.
  it(`типов больше ${MAX_CHIPS} — в ряду ${MAX_CHIPS} чипов, остальные в «▾», и на широком ряду, и до разметки`, async () => {
    const many: ChipType[] = Array.from({ length: 22 }, (_, index) => ({
      id: `type-${index + 1}`,
      name: `Тип ${index + 1}`,
      icon: 'task' as const,
    }))
    expect(MAX_CHIPS).toBeLessThanOrEqual(14)
    expect(MAX_CHIPS).toBeGreaterThanOrEqual(12)
    for (const width of [0, 4000]) {
      vi.restoreAllMocks()
      if (width > 0) rowWidth(width)
      const { user } = setup([], many)
      const chips = within(group())
        .getAllByRole('button')
        .filter((button) => /^Тип \d+$/.test(button.getAttribute('aria-label') ?? ''))
      expect(chips.map((button) => button.getAttribute('aria-label'))).toEqual(
        many.slice(0, MAX_CHIPS).map((type) => type.name),
      )
      await user.click(chip('Інші типи'))
      expect(
        within(screen.getByRole('group', { name: 'Інші типи' }))
          .getAllByRole('checkbox')
          .map((box) => box.closest('label')?.textContent),
      ).toEqual(many.slice(MAX_CHIPS).map((type) => type.name))
      cleanup()
    }
  })

  it('лишние типы — в «▾» со списком и флажками; выбор там складывается с чипами', async () => {
    // 120 px: «Усі» (0 в happy-dom) + зазор, два чипа по 30 px с зазорами и «▾» 30 px.
    rowWidth(120)
    const { changes, user } = setup()
    expect(chip('Дзвінок')).toBeTruthy()
    expect(chip('Зустріч')).toBeTruthy()
    expect(within(group()).queryByRole('button', { name: 'Лист' })).toBeNull()

    await user.click(chip('Дзвінок'))
    const more = chip('Інші типи')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    await user.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    const list = screen.getByRole('group', { name: 'Інші типи' })
    expect(
      within(list)
        .getAllByRole('checkbox')
        .map((box) => box.closest('label')?.textContent),
    ).toEqual(['Лист', 'Обід'])

    await user.click(within(list).getByRole('checkbox', { name: 'Обід' }))
    expect(changes.at(-1)).toEqual(['call', 'lunch'])
    // Список закрывается выбором, как остальные списки экрана (тикет crm-tasks/15); на «▾» —
    // сколько выбрано в нём.
    expect(screen.queryByRole('group', { name: 'Інші типи' })).toBeNull()
    expect(chip('Інші типи, вибрано: 1')).toBeTruthy()

    await user.click(chip('Інші типи, вибрано: 1'))
    expect(
      within(screen.getByRole('group', { name: 'Інші типи' })).getByRole('checkbox', {
        name: 'Обід',
      }),
    ).toHaveProperty('checked', true)

    // Щелчок вне списка закрывает его.
    await user.click(document.body)
    expect(screen.queryByRole('group', { name: 'Інші типи' })).toBeNull()
  }, 15_000)

  it('клавиатура: Tab по чипам, пробел и Enter выбирают; «▾» — Enter, Escape возвращает фокус', async () => {
    rowWidth(120)
    const { changes, user } = setup()
    await user.tab()
    expect(document.activeElement).toBe(chip('Усі'))
    await user.tab()
    expect(document.activeElement).toBe(chip('Дзвінок'))
    await user.keyboard(' ')
    expect(changes.at(-1)).toEqual(['call'])
    await user.tab()
    await user.keyboard('{Enter}')
    expect(changes.at(-1)).toEqual(['call', 'meeting'])

    await user.tab()
    const more = chip('Інші типи')
    expect(document.activeElement).toBe(more)
    await user.keyboard('{Enter}')
    expect(more.getAttribute('aria-expanded')).toBe('true')
    await user.tab()
    expect(document.activeElement).toBe(
      within(screen.getByRole('group', { name: 'Інші типи' })).getByRole('checkbox', {
        name: 'Лист',
      }),
    )
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('group', { name: 'Інші типи' })).toBeNull()
    expect(document.activeElement).toBe(more)

    await user.keyboard('{Enter}')
    await user.tab()
    await user.keyboard(' ')
    expect(changes.at(-1)).toEqual(['call', 'meeting', 'email'])
    expect(document.activeElement).toBe(chip('Інші типи, вибрано: 1'))
  })

  it('axe: ряд с выбранными чипами и открытым «▾» — без нарушений', async () => {
    rowWidth(120)
    const { user, container } = setup(['meeting'])
    await user.click(chip('Інші типи'))
    expect(screen.getByRole('group', { name: 'Інші типи' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })
})

/** Ряд формы задачи: один тип, видимая подпись «Тип», без «Усі». */
function Single({
  initial,
  changes,
  types,
}: {
  initial: string
  changes: string[][]
  types: ChipType[]
}) {
  const [value, setValue] = useState([initial])
  return (
    <TaskTypeChips
      single
      legend="Тип"
      legendClassName="task-form__label"
      types={types}
      value={value}
      onChange={(next) => {
        changes.push(next)
        setValue(next)
      }}
    />
  )
}

function setupSingle(initial: string, types: ChipType[] = TYPES) {
  const changes: string[][] = []
  const view = render(
    <I18nextProvider i18n={createI18n('uk')}>
      <Single initial={initial} changes={changes} types={types} />
    </I18nextProvider>,
  )
  return { changes, user: userEvent.setup(), container: view.container }
}

// Тикет crm-pipedrive-look/58: тип в форме задачи — тот же ряд чипов (Pipedrive §5.3: около 14
// значков и «▾»), но выбор одного типа.
describe('чипы типов задач: один тип (форма задачи)', () => {
  const single = () => screen.getByRole('group', { name: 'Тип' })
  const singleChip = (name: string) => within(single()).getByRole('button', { name })

  it('без «Усі» нет и зазора перед первым чипом: 98 px — два чипа и «▾», с «Усі» — один', () => {
    // 2 × 30 + 2 × 4 + «▾» 30 = 98.
    expect(visibleChipCount(4, 98, 0)).toBe(2)
    // «Усі» шириной 1 px + зазор 4 px — места уже на один чип.
    expect(visibleChipCount(4, 98, 1)).toBe(1)
  })

  it('видимая подпись, без «Усі»; щелчок выбирает один тип, повторный не снимает', async () => {
    const { changes, user } = setupSingle('call')
    const legend = single().querySelector('legend')
    expect(legend?.className).toBe('task-form__label')
    expect(within(single()).queryByRole('button', { name: 'Усі' })).toBeNull()
    expect(pressed(singleChip('Дзвінок'))).toBe('true')

    await user.click(singleChip('Зустріч'))
    expect(changes.at(-1)).toEqual(['meeting'])
    expect(pressed(singleChip('Дзвінок'))).toBe('false')
    expect(pressed(singleChip('Зустріч'))).toBe('true')

    await user.click(singleChip('Зустріч'))
    expect(changes.at(-1)).toEqual(['meeting'])
  })

  it('выбранный тип из «▾» встаёт последним чипом ряда; выбор в списке — один тип', async () => {
    // Два чипа и «▾»: «Усі» в ряду формы нет.
    rowWidth(110)
    const { changes, user } = setupSingle('lunch')
    const labels = () =>
      within(single())
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label'))
    expect(labels()).toEqual(['Дзвінок', 'Обід', 'Інші типи'])
    expect(pressed(singleChip('Обід'))).toBe('true')

    await user.click(singleChip('Інші типи'))
    const list = screen.getByRole('group', { name: 'Інші типи' })
    await user.click(within(list).getByRole('checkbox', { name: 'Лист' }))
    expect(changes.at(-1)).toEqual(['email'])
    expect(labels()).toEqual(['Дзвінок', 'Лист', 'Інші типи'])
  })

  it('Escape в списке «▾» не закрывает окно вокруг: событие отменено', async () => {
    rowWidth(110)
    const { user } = setupSingle('call')
    const outer: KeyboardEvent[] = []
    const listen = (event: KeyboardEvent) => outer.push(event)
    document.addEventListener('keydown', listen)
    await user.click(singleChip('Інші типи'))
    await user.tab()
    await user.keyboard('{Escape}')
    document.removeEventListener('keydown', listen)
    expect(screen.queryByRole('group', { name: 'Інші типи' })).toBeNull()
    expect(outer.at(-1)?.defaultPrevented).toBe(true)
  })

  it('axe: ряд формы с открытым «▾» — без нарушений', async () => {
    rowWidth(110)
    const { user, container } = setupSingle('call')
    await user.click(singleChip('Інші типи'))
    expect(await axeViolations(container)).toEqual([])
  })
})
