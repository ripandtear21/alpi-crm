import type { SavedFilterVisibility } from '@alpi/shared'

// Форма «Зберегти» фильтра: название и видимость — только доступные по правам
// (allowedVisibilities). Общая у редактора условий и строки «Додати умову».

export interface SaveFilterFormProps {
  initialName?: string
  initialVisibility?: SavedFilterVisibility
  /** Видимости, которые можно выбрать; «Тільки я» есть всегда. */
  visibilities: readonly SavedFilterVisibility[]
  onSubmit: (input: { name: string; visibility: SavedFilterVisibility }) => Promise<void>
  onCancel: () => void
}

export function SaveFilterForm(props: SaveFilterFormProps) {
  void props
  return null
}
