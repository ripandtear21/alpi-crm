import type { FilterGroup } from '../filters/index.ts'
import type { BuiltinFilterKey } from './index.ts'

// Стартовые фильтры сделок (тикеты crm-filters/06, 29; .scratch/crm-filters/spec.md, «Стартовые
// фильтры»): CRM создаёт их в каждом новом проекте — триггер базы after insert on project
// (packages/db/migrations/0042_builtin_filters.ts). Дальше это обычные общие фильтры проекта:
// меняются и удаляются по праву «общие фильтры» и администратором, удалённый не возвращается
// (решение владельца 2026-12-04). Ключ (builtin_key) — только отметка «из стартового набора».
//
// Условия — как в нашем Pipedrive (ответ владельца 2): относительными значениями, а не датой на
// момент создания, и без условия по владельцу — его выбирают вкладкой «Власники» поверх фильтра.
// Миграция хранит снимок этих условий (она не импортирует packages/shared); совпадение снимка с
// константами проверяет тест apps/api/src/filters/builtin.test.ts. Изменить условия нового
// проекта — новой миграцией, которая обновит функцию триггера (фильтры существующих проектов
// уже принадлежат проектам: их меняют люди).

/** Стартовый фильтр: ключ, название и дерево условий. */
export interface BuiltinFilter {
  key: BuiltinFilterKey
  /** Сущность — только сделки. */
  type: 'deals'
  /** Название — одно, украинское, без перевода (решение владельца 2026-12-04). */
  name: string
  /** Условия языка фильтров (packages/shared/src/filters), проходят parseFilter('deals'). */
  conditions: FilterGroup
}

/** Четыре стартовых фильтра в порядке BUILTIN_FILTER_KEYS. */
export const BUILTIN_FILTERS: readonly BuiltinFilter[] = [
  {
    key: 'open_without_tasks',
    type: 'deals',
    name: 'Усі відкриті без задач',
    // Без невыполненных задач: «следующая задача» пуста.
    conditions: {
      and: [
        { field: 'status', op: 'eq', value: 'open' },
        { field: 'nextTaskDate', op: 'empty' },
      ],
    },
  },
  {
    key: 'lost',
    type: 'deals',
    name: 'Усі програні',
    conditions: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
  },
  {
    key: 'stale',
    type: 'deals',
    name: 'Застояні',
    // «Час оновлення раніше за час неактивності»: у сделки этапа без срока условие ложно.
    conditions: {
      and: [
        { field: 'status', op: 'eq', value: 'open' },
        { field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } },
      ],
    },
  },
  {
    key: 'older_than_3_months',
    type: 'deals',
    name: 'Старші трьох місяців',
    // Создана раньше дня «3 місяці тому» в поясе проекта.
    conditions: {
      and: [
        { field: 'status', op: 'eq', value: 'open' },
        { field: 'createdAt', op: 'lt', value: { relative: 'months_ago', n: 3 } },
      ],
    },
  },
]
