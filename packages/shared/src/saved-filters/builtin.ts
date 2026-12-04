import type { FilterGroup } from '../filters/index.ts'
import type { BuiltinFilterKey } from './index.ts'

// Встроенные фильтры сделок (тикет crm-filters/06; .scratch/crm-filters/spec.md, «Встроенные
// фильтры»): CRM создаёт их в каждом проекте сама — триггер базы after insert on project и разовая
// вставка в существующие проекты (packages/db/migrations/0042_builtin_filters.ts). Видимость —
// «проект», владельца нет (builtin_key), не меняются и не удаляются.
//
// Условия — как в нашем Pipedrive (ответ владельца 2): относительными значениями, а не датой на
// момент создания, и без условия по владельцу — его выбирают вкладкой «Власники» поверх фильтра.
// Миграция хранит снимок этих условий (она не импортирует packages/shared); совпадение снимка с
// константами проверяет тест apps/api/src/filters/builtin.test.ts. Изменить условия — новой
// миграцией, которая обновит строки встроенных фильтров и функцию триггера.

/**
 * Язык интерфейса клиента. API отдаёт хранимое украинское название и ключ `builtin`; название на
 * языке интерфейса выбирает клиент через builtinFilterName.
 */
export type BuiltinFilterLanguage = 'uk' | 'ru'

/** Встроенный фильтр: ключ, название на языках интерфейса и дерево условий. */
export interface BuiltinFilter {
  key: BuiltinFilterKey
  /** Сущность — только сделки. */
  type: 'deals'
  /** Названия; в базе (`saved_filter.name`) хранится украинское. */
  name: Readonly<Record<BuiltinFilterLanguage, string>>
  /** Условия языка фильтров (packages/shared/src/filters), проходят parseFilter('deals'). */
  conditions: FilterGroup
}

/** Четыре встроенных фильтра в порядке BUILTIN_FILTER_KEYS. */
export const BUILTIN_FILTERS: readonly BuiltinFilter[] = [
  {
    key: 'open_without_tasks',
    type: 'deals',
    name: { uk: 'Усі відкриті без задач', ru: 'Все открытые без задач' },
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
    name: { uk: 'Усі програні', ru: 'Все проигранные' },
    conditions: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
  },
  {
    key: 'stale',
    type: 'deals',
    name: { uk: 'Застояні', ru: 'Застоявшиеся' },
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
    name: { uk: 'Старші трьох місяців', ru: 'Старше трёх месяцев' },
    // Создана раньше дня «3 місяці тому» в поясе проекта.
    conditions: {
      and: [
        { field: 'status', op: 'eq', value: 'open' },
        { field: 'createdAt', op: 'lt', value: { relative: 'months_ago', n: 3 } },
      ],
    },
  },
]

/** Название встроенного фильтра `key` на языке интерфейса `language`. */
export function builtinFilterName(key: BuiltinFilterKey, language: BuiltinFilterLanguage): string {
  const filter = BUILTIN_FILTERS.find((item) => item.key === key)
  if (!filter) throw new Error(`неизвестный встроенный фильтр: ${key}`)
  return filter.name[language]
}
