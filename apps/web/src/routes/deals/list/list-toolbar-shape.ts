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
