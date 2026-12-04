import type { SavedFilterResponse, SavedFilterType } from '@alpi/shared'
import type { FilterMenuApi, OwnerDirectory } from './filter-menu-api.ts'
import type { FilterSelection } from './selection.ts'

// Меню «Фільтр» (тикет crm-filters/07; .scratch/crm-filters/spec.md, «Меню «Фільтр»»): кнопка
// с текущим выбором и всплывающая панель — поиск, вкладки «Обране», «Власники», «Фільтри» и
// «+ Новий фільтр». К экранам меню подключают тикеты 08 (списки), 19 (канбан) и 18 (задачи).

export interface FilterMenuProps {
  api: FilterMenuApi
  projectId: string
  type: SavedFilterType
  /** Текущий выбор: один пункт меню. */
  selection: FilterSelection
  onSelect: (selection: FilterSelection) => void
  /**
   * Люди и команды вкладки «Власники»; нет — вкладки нет (контакты, организации). Источник —
   * у экрана: у сделок `GET /v1/deals/owners`, у задач — владельцы задач (тикет 18).
   */
  owners?: OwnerDirectory
  /** «+ Новий фільтр»: экран открывает редактор условий. */
  onCreate: () => void
  /** Карандаш (или просмотр у фильтра, который менять нельзя): экран открывает редактор. */
  onEdit: (filter: SavedFilterResponse) => void
}

export function FilterMenu(props: FilterMenuProps) {
  void props
  return null
}
