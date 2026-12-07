import { expect } from 'vitest'

// Для тестов: панель списков сделок, контактов и организаций на общем компоненте page-toolbar
// (тикеты crm-pipedrive-look/50, 51) — строки «слева / справа» и порядок элементов в них.

/** Панель списка (общий компонент page-toolbar, тикет crm-pipedrive-look/50) и её строки. */
export function toolbarOf(element: Element) {
  const panel = element.closest<HTMLElement>('.page-toolbar')
  if (!panel) throw new Error('элемент не в панели списка')
  const rows = [...panel.querySelectorAll<HTMLElement>(':scope > .page-toolbar__row')]
  const slot = (row: HTMLElement | undefined, name: 'start' | 'end') => {
    const found = row?.querySelector<HTMLElement>(`:scope > .page-toolbar__${name}`)
    if (!found) throw new Error(`в строке панели нет слота «${name}»`)
    return found
  }
  return { panel, rows, slot }
}

/** Узлы стоят в документе в этом порядке. */
export function expectInOrder(...nodes: Element[]) {
  for (const [index, node] of nodes.entries()) {
    const next = nodes[index + 1]
    if (!next) break
    expect(node.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  }
}

/**
 * Вторая строка панели — «Додати умову» слева и `aside` справа, как на канбане (тикет 50).
 * happy-dom не раскладывает страницу, поэтому проверяется разметка, на которую опираются правила:
 * fieldset «Швидкі умови» — прямой потомок «слева» (`.page-toolbar__start > .quick-conditions`
 * растягивает его на всю строку, page-toolbar.css), а слот aside — последний в строке кнопок
 * (margin-left: auto, filter-menu.css).
 */
export function expectConditionsRow(row: HTMLElement, aside?: Element) {
  const quick = row.querySelector(':scope > .page-toolbar__start > fieldset.quick-conditions')
  expect(quick, 'fieldset «Швидкі умови» — прямой потомок «слева» второй строки').not.toBeNull()
  expect(quick?.getAttribute('aria-label')).toBe('Швидкі умови')
  if (!aside) return
  const slot = aside.closest('.quick-conditions__aside')
  expect(slot, 'кнопка — в слоте aside строки «Додати умову»').not.toBeNull()
  expect(slot?.parentElement?.classList.contains('quick-conditions__actions')).toBe(true)
  expect(slot?.parentElement?.parentElement).toBe(quick)
  expect(slot?.nextElementSibling).toBeNull()
}

/** Панель списка, в которой стоит `element`; нет — тест падает с понятным сообщением. */
export function panelOf(element: Element): HTMLElement {
  const panel = element.closest<HTMLElement>('.page-toolbar')
  expect(panel, 'элемент стоит в панели списка (.page-toolbar)').not.toBeNull()
  if (!panel) throw new Error('элемент не в панели списка')
  return panel
}
