// Стартовые фильтры проекта при переносе из Pipedrive (тикет crm-filters/29; .scratch/crm-filters/
// spec.md, «Стартовые фильтры»; решение владельца 2026-12-04). Четыре фильтра стартового набора
// (builtin_key) в нашем Pipedrive тоже есть — их назвали люди. Общий фильтр сделок Pipedrive с
// тем же названием не создаёт дубль, а обновляет стартовый фильтр проекта: условия и
// source_pipedrive_id из Pipedrive, название остаётся украинским.
//
// - Название сравнивается без учёта регистра, пробелов по краям и «е»/«ё» со списком названий
//   ключа: украинские названия владельца и русские из docs/research/pipedrive-filters.md:18.
// - Стартовый ищется, только пока его название само из списка его ключа (не переименован) и он
//   не связан с другим фильтром Pipedrive (source_pipedrive_id пуст), и пока у него нет автора
//   (в CRM его не делали личным или командным). Удалённый не ищется. Связанный стартовый с
//   автором повторный перенос не меняет (import.ts).
// - Со стартовым совпадает один фильтр Pipedrive — с наименьшим id; остальные с названием из того
//   же списка создаются отдельно (строка отчёта «то же название, что у стартового»).
// - Только общие (project) фильтры сделок: личный с тем же названием — обычный личный.

import type { Database } from '@alpi/db'
import { BUILTIN_FILTER_KEYS, type BuiltinFilterKey, type FilterEntity } from '@alpi/shared'
import type { Transaction } from 'kysely'

/**
 * Названия, под которыми стартовый фильтр ключа живёт в Pipedrive: украинские названия владельца
 * (2026-12-04) и русские из docs/research/pipedrive-filters.md:18. После пробного прогона
 * владельца (тикет 09) список сверить с отчётом.
 */
export const STARTER_FILTER_NAMES: Readonly<Record<BuiltinFilterKey, readonly string[]>> = {
  open_without_tasks: [
    'Усі відкриті без задач',
    'Все открытые сделки без задач',
    'Все открытые без задач',
  ],
  lost: ['Усі програні', 'Все проигранные'],
  stale: ['Застояні', 'Застоявшиеся'],
  older_than_3_months: ['Старші трьох місяців', 'Старше трёх месяцев'],
}

/** Название для сравнения: без пробелов по краям, в нижнем регистре, «ё» → «е». */
export function normalizeFilterName(name: string): string {
  return name.trim().toLowerCase().replaceAll('ё', 'е')
}

/** Нормализованное название → ключ стартового фильтра. */
const KEY_BY_NAME = new Map(
  BUILTIN_FILTER_KEYS.flatMap((key) =>
    STARTER_FILTER_NAMES[key].map((name) => [normalizeFilterName(name), key] as const),
  ),
)

/** Ключ стартового фильтра, в список названий которого входит `name`; нет — null. */
export function starterKeyOfName(name: string): BuiltinFilterKey | null {
  return KEY_BY_NAME.get(normalizeFilterName(name)) ?? null
}

/** Стартовый фильтр сделок проекта, чьё название ещё из списка его ключа (не переименован). */
export interface StarterRow {
  id: string
  key: BuiltinFilterKey
  name: string
  /** id фильтра Pipedrive, с которым стартовый уже связан; null — ещё не связан. */
  linkedTo: number | null
}

/**
 * Стартовые фильтры сделок проекта `projectId` без автора (общие, project), кроме
 * переименованных; запрос — с project_id.
 */
export async function loadStarters(
  trx: Transaction<Database>,
  projectId: string,
): Promise<StarterRow[]> {
  const rows = await trx
    .selectFrom('saved_filter')
    .select(['id', 'builtin_key', 'name', 'source_pipedrive_id'])
    .where('project_id', '=', projectId)
    .where('entity', '=', 'deals')
    .where('builtin_key', 'is not', null)
    // Стартовый, которому в CRM дали автора (сделали личным или командным, даже если потом
    // вернули «проект»), — уже чужой фильтр: перенос его не ищет и не меняет.
    .where('owner_id', 'is', null)
    .where('api_key_id', 'is', null)
    .where('visibility', '=', 'project')
    // Строки блокируются до конца переноса: смена видимости через API ждёт его.
    .forUpdate()
    .execute()
  const starters: StarterRow[] = []
  for (const row of rows) {
    const key = row.builtin_key
    if (key === null || starterKeyOfName(row.name) !== key) continue
    starters.push({ id: row.id, key, name: row.name, linkedTo: row.source_pipedrive_id })
  }
  return starters
}

/** Сопоставленный фильтр Pipedrive, который может совпасть со стартовым. */
export interface StarterCandidate {
  pipedriveId: number
  /** Название фильтра Pipedrive. */
  name: string
  /** Сущность CRM после сопоставления. */
  entity: FilterEntity
  visibility: 'personal' | 'project'
  /** id фильтра CRM, уже перенесённого из этого фильтра Pipedrive (source_pipedrive_id); нет — null. */
  existingId: string | null
}

/**
 * Решение по новым (ещё не перенесённым) фильтрам прогона. Фильтр, уже связанный со стартовым
 * (повторный --apply), сюда не попадает: его находит по source_pipedrive_id (`existingId`) и
 * отмечает `matched` сам import.ts.
 */
export interface StarterPlan {
  /** id фильтра Pipedrive → стартовый фильтр, который он обновит вместо создания нового. */
  matched: ReadonlyMap<number, StarterRow>
  /** id фильтров Pipedrive с названием стартового, которые создаются отдельно. */
  sameName: ReadonlySet<number>
}

/**
 * Какие фильтры Pipedrive прогона совпадают со стартовыми фильтрами проекта: по каждому ключу —
 * общий фильтр сделок с наименьшим id, если стартовый ещё не связан и этот фильтр ещё не
 * перенесён; остальные новые фильтры с названием из того же списка — `sameName`.
 */
export function planStarters(
  candidates: readonly StarterCandidate[],
  starters: readonly StarterRow[],
): StarterPlan {
  const matched = new Map<number, StarterRow>()
  const sameName = new Set<number>()
  for (const starter of starters) {
    const named = candidates
      .filter(
        (c) =>
          c.entity === 'deals' &&
          c.visibility === 'project' &&
          starterKeyOfName(c.name) === starter.key,
      )
      .sort((a, b) => a.pipedriveId - b.pipedriveId)
    const [first] = named
    for (const candidate of named) {
      if (candidate.existingId !== null) continue
      if (candidate === first && starter.linkedTo === null)
        matched.set(candidate.pipedriveId, starter)
      else sameName.add(candidate.pipedriveId)
    }
  }
  return { matched, sameName }
}
