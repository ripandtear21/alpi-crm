import type {
  FilterCondition,
  FilterGroup,
  RolePermissions,
  SavedFilterVisibility,
} from '@alpi/shared'

// Значение меню «Фільтр» (тикет crm-filters/07; .scratch/crm-filters/spec.md, «Меню «Фільтр»»):
// в меню выбран ровно один пункт — все записи, сохранённый фильтр, владелец («я» или человек)
// или команда (решение владельца 2026-12-03: выбор владельца заменяет фильтр и наоборот), а
// поверх него — быстрые условия строки «Додати умову». Здесь же — перевод выбора в параметры
// запроса списка (`filter_id` и `filter=`) и в одно дерево условий (массовые операции «все по
// фильтру», «Зберегти як фільтр»).

/** Один выбор меню. `userId: 'me'` — тот, кто смотрит список. */
export type FilterSelection =
  | { kind: 'all' }
  | { kind: 'filter'; id: string }
  | { kind: 'owner'; userId: string }
  | { kind: 'team'; teamId: string }

/** Выбор меню и быстрые условия поверх него (складываются через «І»). */
export interface FilterMenuValue {
  selection: FilterSelection
  quick: readonly FilterCondition[]
}

export const ALL_SELECTION: FilterSelection = { kind: 'all' }

/** Параметры запроса списка: `filter_id` сохранённого фильтра и дерево `filter=`. */
export interface SelectionQuery {
  /** id выбранного сохранённого фильтра; null — фильтр не выбран. */
  filterId: string | null
  /** Владелец, команда и быстрые условия через «І»; null — условий нет, `filter=` не нужен. */
  filter: FilterGroup | null
}

/**
 * Выбор меню → параметры запроса. Владелец — условие `<ownerField> eq`, команда —
 * `<ownerField> in_team` (spec.md, «Операторы по типам полей»); быстрые условия — следом.
 * `ownerField` — поле ответственного списка (у сделок и задач — `owner`).
 */
export function selectionQuery(value: FilterMenuValue, ownerField = 'owner'): SelectionQuery {
  void value
  void ownerField
  throw new Error('не реализовано')
}

/**
 * Весь выбор одним деревом: условия сохранённого фильтра (из `filters` по id), владелец или
 * команда и быстрые условия через «І». null — выбранного фильтра нет среди `filters` (удалён или
 * стал невидим).
 */
export function selectionTree(
  value: FilterMenuValue,
  filters: readonly { id: string; conditions: FilterGroup }[],
  ownerField = 'owner',
): FilterGroup | null {
  void value
  void filters
  void ownerField
  throw new Error('не реализовано')
}

/**
 * Видимости, с которыми пользователь может сохранить фильтр (как проверяет API,
 * apps/api/src/saved-filters/store.ts): «Тільки я» — всегда; «Моя команда» — с правом «общие
 * фильтры» и командой; «Увесь проєкт» — с правом «общие фильтры» и охватом чтения сделок «все».
 */
export function allowedVisibilities(
  permissions: RolePermissions,
  hasTeam: boolean,
): SavedFilterVisibility[] {
  void permissions
  void hasTeam
  throw new Error('не реализовано')
}
