import type { SavedFilterType } from '@alpi/shared'
import type { FilterMenuApi } from './filter-menu-api.ts'
import type { FilterSelection } from './selection.ts'

// Строка закреплённых фильтров (тикет crm-filters/07; spec.md, «Меню «Фільтр»», канбан):
// закреплённые пользователем фильтры по его порядку (`GET /v1/filter-pins`); нажатие выбирает
// фильтр, выбранный подсвечен; перетаскивание (и Ctrl + стрелка с клавиатуры) меняет порядок —
// `PUT /v1/filter-pins/order`. Подключает тикет 19.

export interface PinnedFiltersProps {
  api: FilterMenuApi
  projectId: string
  type: SavedFilterType
  selection: FilterSelection
  onSelect: (selection: FilterSelection) => void
}

export function PinnedFilters(props: PinnedFiltersProps) {
  void props
  return null
}
