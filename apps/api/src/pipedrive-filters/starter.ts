// Стартовые фильтры проекта при переносе из Pipedrive (тикет crm-filters/29; .scratch/crm-filters/
// spec.md, «Стартовые фильтры»; решение владельца 2026-12-04). Четыре фильтра стартового набора
// (builtin_key) в нашем Pipedrive тоже есть — их назвали люди. Общий фильтр сделок Pipedrive с
// тем же названием не создаёт дубль, а обновляет стартовый фильтр проекта: условия и
// source_pipedrive_id из Pipedrive, название остаётся украинским.
//
// - Название сравнивается без учёта регистра, пробелов по краям и «е»/«ё» со списком названий
//   ключа: украинские названия владельца и русские из docs/research/pipedrive-filters.md:18.
// - Стартовый ищется, только пока его название само из списка его ключа (не переименован) и он
//   не связан с другим фильтром Pipedrive (source_pipedrive_id пуст). Удалённый не ищется.
// - Со стартовым совпадает один фильтр Pipedrive — с наименьшим id; остальные с названием из того
//   же списка создаются отдельно (строка отчёта «то же название, что у стартового»).
// - Только общие (project) фильтры сделок: личный с тем же названием — обычный личный.

import type { Database } from '@alpi/db'
import type { BuiltinFilterKey } from '@alpi/shared'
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

/** Ключ стартового фильтра, в список названий которого входит `name`; нет — null. */
export function starterKeyOfName(name: string): BuiltinFilterKey | null {
  throw new Error(`не реализовано: starterKeyOfName(${name})`)
}

/** Стартовый фильтр сделок проекта, чьё название ещё из списка его ключа (не переименован). */
export interface StarterRow {
  id: string
  key: BuiltinFilterKey
  name: string
  /** id фильтра Pipedrive, с которым стартовый уже связан; null — ещё не связан. */
  linkedTo: number | null
}

/** Стартовые фильтры сделок проекта `projectId`, кроме переименованных; запрос — с project_id. */
export async function loadStarters(
  trx: Transaction<Database>,
  projectId: string,
): Promise<StarterRow[]> {
  void trx
  throw new Error(`не реализовано: loadStarters(${projectId})`)
}

/** Сопоставленный фильтр Pipedrive, который может совпасть со стартовым. */
export interface StarterCandidate {
  pipedriveId: number
  /** Название фильтра Pipedrive. */
  name: string
  /** Сущность CRM после сопоставления. */
  entity: string
  visibility: 'personal' | 'project'
  /** id фильтра CRM, уже перенесённого из этого фильтра Pipedrive (source_pipedrive_id); нет — null. */
  existingId: string | null
}

export interface StarterPlan {
  /** id фильтра Pipedrive → стартовый фильтр, который он обновит вместо создания нового. */
  matched: ReadonlyMap<number, StarterRow>
  /** id фильтров Pipedrive с названием стартового, которые создаются отдельно. */
  sameName: ReadonlySet<number>
}

/**
 * Какие фильтры Pipedrive прогона совпадают со стартовыми фильтрами проекта: по каждому ключу —
 * общий фильтр сделок с наименьшим id, если стартовый ещё не связан; остальные новые фильтры с
 * названием из того же списка — `sameName`.
 */
export function planStarters(
  candidates: readonly StarterCandidate[],
  starters: readonly StarterRow[],
): StarterPlan {
  throw new Error(`не реализовано: planStarters(${candidates.length}, ${starters.length})`)
}
