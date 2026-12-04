// Сопоставление одного фильтра Pipedrive с языком фильтров CRM (тикет crm-filters/09;
// .scratch/crm-filters/spec.md, «Перенос фильтров из Pipedrive»). Чистая функция: выгрузка
// (source.ts) и справочники проекта (target.ts) — на входе, дерево условий или причины отказа —
// на выходе; базу не трогает.
//
// Порядок проверок: сущность → проект (по воронкам и этапам условий) → видимость и владелец →
// условия. Фильтр создаётся, только если сопоставлены все его условия и дерево принял parseFilter;
// иначе — причины, по одной на несопоставленное условие.

import type { FilterEntity, FilterGroup } from '@alpi/shared'
import type { PdFilter, PdSource } from './source.ts'
import type { TargetCatalog } from './target.ts'

/** Почему фильтр не перенесён (spec.md: «сколько нет и почему»). */
export const SKIP_REASONS = [
  /** Владелец фильтра или пользователь в условии — не участник проекта с тем же email. */
  'no_user',
  /** Поля нет в CRM-проекте (неизвестное, пользовательское не заведено, тип не совпадает). */
  'no_field',
  /** Варианта, воронки, этапа, причины, товара с таким названием в проекте нет. */
  'no_option',
  /** Код оператора или относительной даты, которого нет в таблице (codes.ts). */
  'unknown_operator',
  /** Поле есть в Pipedrive, но не в модели CRM (письма, метка, вероятность…). */
  'not_in_crm',
  /** Сущность фильтра не переносится (товары, лиды; задачи — до тикета 17). */
  'entity_not_migrated',
  /** Условия по воронкам обоих проектов. */
  'both_projects',
  /** Воронки и этапы условий — другого проекта: фильтр переносится туда. */
  'other_project',
  /** Больше 50 условий. */
  'too_many_conditions',
  /** Видимость Pipedrive, у которой нет пары в CRM. */
  'unknown_visibility',
  /** Значение условия не той формы (дата, число, пустой список). */
  'bad_value',
  /** Дерево не принял parseFilter. */
  'invalid_filter',
] as const
export type SkipReason = (typeof SKIP_REASONS)[number]

/** Несопоставленное условие: причина и пояснение — без имён, email и значений условий. */
export interface Problem {
  reason: SkipReason
  detail: string
}

export type MapResult =
  | {
      ok: true
      entity: FilterEntity
      visibility: 'personal' | 'project'
      /** Владелец фильтра — id пользователя CRM. */
      ownerId: string
      filter: FilterGroup
    }
  | {
      ok: false
      /** Владелец, если найден в проекте; иначе null. */
      ownerId: string | null
      problems: Problem[]
    }

/** Сопоставляет фильтр `filter` выгрузки `source` с проектом `target`. */
export function mapFilter(_filter: PdFilter, _source: PdSource, _target: TargetCatalog): MapResult {
  throw new Error('not implemented')
}
