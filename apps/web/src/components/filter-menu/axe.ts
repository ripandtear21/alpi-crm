import axe from 'axe-core'

// Проверка доступности для тестов меню «Фільтр» (тикет crm-filters/07): axe-core на узле
// страницы. Контраст цветов в happy-dom не посчитать (нет раскладки и стилей) — его правило
// выключено; остальные правила axe — как есть.

/** Нарушения axe на узле `node`: «правило: селекторы узлов»; пустой список — нарушений нет. */
export async function axeViolations(node: Element): Promise<string[]> {
  const result = await axe.run(node, { rules: { 'color-contrast': { enabled: false } } })
  return result.violations.map(
    (violation) => `${violation.id}: ${violation.nodes.map((n) => n.target.join(' ')).join(', ')}`,
  )
}
