import type {
  FieldDefinitionSummary,
  FilterCondition,
  FilterEntity,
  SavedFilterResponse,
  SavedFilterVisibility,
} from '@alpi/shared'
import type { FilterOptions } from '../../routes/deals/list/filter-editor.tsx'
import type { FilterMenuApi } from './filter-menu-api.ts'
import type { FilterMenuValue } from './selection.ts'

// Строка «Додати умову» (тикет crm-filters/07; spec.md, «Меню «Фільтр»»): одно или несколько
// быстрых условий поверх выбора меню — складываются с ним через «І» (selectionQuery). «Зберегти
// як фільтр» сохраняет весь выбор одним деревом (selectionTree) новым фильтром.

export interface QuickConditionsProps {
  api: FilterMenuApi
  projectId: string
  entity: FilterEntity
  /** Выбор меню и текущие быстрые условия. */
  value: FilterMenuValue
  /** Быстрые условия, заполненные полностью (их принимает parseFilter). */
  onChange: (quick: FilterCondition[]) => void
  options: FilterOptions
  customFields?: readonly FieldDefinitionSummary[]
  fieldLabels?: Partial<Record<string, string>>
  /** Видимости для «Зберегти як фільтр» (allowedVisibilities). */
  visibilities: readonly SavedFilterVisibility[]
  /** Фильтр сохранён: экран выбирает его и снимает быстрые условия. */
  onSaved: (filter: SavedFilterResponse) => void
}

export function QuickConditions(props: QuickConditionsProps) {
  void props
  return null
}
