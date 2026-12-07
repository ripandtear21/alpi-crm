// Для тестов: панель задач строками «слева / справа» (тикет crm-pipedrive-look/52). Тесты списка и
// календаря сравнивают свою панель с одной и той же ожидаемой формой — так проверяется, что панель
// одна: переключатель видов и «+ Задача» на тех же местах и в том же порядке.

/** Строка панели: элементы слотов «слева» и «справа» по порядку. */
export interface ToolbarRowShape {
  start: string[]
  end: string[]
}

/** Короткое описание элемента слота: тег и доступное имя; текущий вид отмечен «*». */
function describeElement(element: Element): string {
  if (element.matches('nav')) {
    const views = [...element.querySelectorAll('a')].map(
      (link) => `${link.textContent}${link.getAttribute('aria-current') === 'page' ? '*' : ''}`,
    )
    return `nav «${element.getAttribute('aria-label')}»: ${views.join(' | ')}`
  }
  if (element.matches('h1')) return `h1 «${element.textContent}»`
  if (element.matches('button')) return `button «${element.getAttribute('aria-label')}»`
  const legend = element.matches('fieldset') && element.querySelector(':scope > legend')
  if (legend) return `group «${legend.textContent}»`
  return element.className
}

/** Строки панели задач внутри `root`. */
export function toolbarShape(root: Element): ToolbarRowShape[] {
  const toolbar = root.querySelector('.page-toolbar.tasks-toolbar')
  if (!toolbar) throw new Error('нет панели задач')
  const slot = (row: Element, name: 'start' | 'end') => [
    ...(row.querySelector(`:scope > .page-toolbar__${name}`)?.children ?? []),
  ]
  return [...toolbar.querySelectorAll(':scope > .page-toolbar__row')].map((row) => ({
    start: slot(row, 'start').map(describeElement),
    end: slot(row, 'end').map(describeElement),
  }))
}

/**
 * Две первые строки панели — одни на списке и в календаре; меняется только отмеченный вид:
 * «Список | Календар», заголовок и «+ Задача» | счётчик и фильтр; типы | период.
 */
export function expectedToolbarRows(current: 'list' | 'calendar'): ToolbarRowShape[] {
  const views = current === 'list' ? 'Список* | Календар' : 'Список | Календар*'
  return [
    {
      start: [`nav «Вигляд»: ${views}`, 'h1 «Задачі»', 'button «Нова задача»'],
      end: ['tasks-count', 'tasks-filters'],
    },
    { start: ['group «Типи задач»'], end: ['tasks-period'] },
  ]
}
