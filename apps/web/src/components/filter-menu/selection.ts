import {
  ACTIONS,
  can,
  type FilterCondition,
  type FilterGroup,
  type FilterNode,
  hasStandalone,
  RESOURCES,
  type RolePermissions,
  type SavedFilterVisibility,
  SCOPED_RESOURCES,
  STANDALONE_PERMISSIONS,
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

/** Условие владельца или команды выбора; у «Усі» и фильтра — нет. */
function ownerCondition(selection: FilterSelection, ownerField: string): FilterCondition | null {
  if (selection.kind === 'owner') return { field: ownerField, op: 'eq', value: selection.userId }
  if (selection.kind === 'team')
    return { field: ownerField, op: 'in_team', value: selection.teamId }
  return null
}

/**
 * Выбор меню → параметры запроса. Владелец — условие `<ownerField> eq`, команда —
 * `<ownerField> in_team` (spec.md, «Операторы по типам полей»); быстрые условия — следом.
 * `ownerField` — поле ответственного списка (у сделок и задач — `owner`).
 */
export function selectionQuery(value: FilterMenuValue, ownerField = 'owner'): SelectionQuery {
  const owner = ownerCondition(value.selection, ownerField)
  const items: FilterNode[] = [...(owner ? [owner] : []), ...value.quick]
  return {
    filterId: value.selection.kind === 'filter' ? value.selection.id : null,
    filter: items.length === 0 ? null : { and: items },
  }
}

/**
 * Весь выбор одним деревом: условия сохранённого фильтра (из `filters` по id), владелец или
 * команда и быстрые условия через «І». Корневая группа «І» сохранённого фильтра раскрывается в
 * общую: иначе фильтр предельной вложенности (FILTER_LIMITS.depth) с быстрым условием стал бы
 * на уровень глубже и не прошёл бы parseFilter. null — выбранного фильтра нет среди `filters`
 * (удалён или стал невидим).
 */
export function selectionTree(
  value: FilterMenuValue,
  filters: readonly { id: string; conditions: FilterGroup }[],
  ownerField = 'owner',
): FilterGroup | null {
  const { selection } = value
  let base: FilterNode[] = []
  if (selection.kind === 'filter') {
    const found = filters.find((filter) => filter.id === selection.id)
    if (!found) return null
    const { conditions } = found
    base = 'and' in conditions ? conditions.and : [conditions]
  }
  const owner = ownerCondition(selection, ownerField)
  const items = [...base, ...(owner ? [owner] : []), ...value.quick]
  // Один корень «АБО» без добавок — как есть, без лишней обёртки.
  const [only] = items
  if (items.length === 1 && only && 'or' in only && base.length === 1) return only
  return { and: items }
}

/**
 * Администратор ли роль: сервер отдаёт администратору все права (fullPermissions,
 * apps/api/src/roles/access.ts), а признака «администратор» в `GET /project/access` нет.
 * shortcut: роль, которой вручную включили все права, сочтётся администратором — форма предложит
 * ей «Увесь проєкт», а сервер ответит 403; переделать, когда `GET /project/access` отдаст признак
 * администратора.
 */
function hasAllPermissions(permissions: RolePermissions): boolean {
  return (
    STANDALONE_PERMISSIONS.every((p) => hasStandalone(permissions, p)) &&
    SCOPED_RESOURCES.every((r) => {
      const scope = permissions.scopes[r]
      return scope.read === 'all' && scope.write === 'all'
    }) &&
    RESOURCES.every((r) => ACTIONS.every((a) => can(permissions, r, a)))
  )
}

/**
 * Видимости, с которыми пользователь может сохранить фильтр (как проверяет API,
 * apps/api/src/saved-filters/service.ts): «Тільки я» — всегда; «Моя команда» — с правом «общие
 * фильтры» и своей командой (`teamId` из `GET /project/access`; тикет crm-filters/31 — список
 * команд проекта менеджеру и тимлиду не отдаётся); «Увесь проєкт» — только администратору
 * (тикет crm-filters/41, решение владельца 2026-12-05).
 */
export function allowedVisibilities(
  permissions: RolePermissions,
  teamId: string | null,
): SavedFilterVisibility[] {
  if (!hasStandalone(permissions, 'shared_filters')) return ['personal']
  return [
    'personal',
    ...(teamId !== null ? (['team'] as const) : []),
    ...(hasAllPermissions(permissions) ? (['project'] as const) : []),
  ]
}
